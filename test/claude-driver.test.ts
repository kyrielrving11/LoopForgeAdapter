import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeDriver, type PtyFactory, type PtyProcess } from "../src/hosts/claude.js";
import { createConnection } from "node:net";
import { once } from "node:events";
import { callClaudeLifecycleHook, claudePromptHash, type ClaudeHookEndpoint } from "../src/hosts/claude-lifecycle.js";

class FakePty implements PtyProcess {
  readonly pid = 4321;
  readonly writes: string[] = [];
  readonly exits: Array<(event: { exitCode: number }) => void> = [];
  readonly listeners: Array<(data: string) => void> = [];
  emitExit = true;
  destroyed = false;
  exitsEmitted = 0;
  write(data: string): void { this.writes.push(data); }
  kill(): void {
    if (!this.emitExit) return;
    this.exitsEmitted++;
    for (const listener of this.exits) listener({ exitCode: 0 });
  }
  destroy(): void { this.destroyed = true; }
  onData(listener: (data: string) => void) { this.listeners.push(listener); return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number }) => void) { this.exits.push(listener); return { dispose() {} }; }
}

async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "loopforge-cold-test-"));
  try { await run(directory); } finally { rmSync(directory, { recursive: true, force: true }); }
}

function startup(
  options: Parameters<PtyFactory>[2],
  workspace: string,
  prompt: string,
  session = "native-first",
  onSessionStart?: (response: Record<string, unknown>) => void,
): void {
  const endpoint: ClaudeHookEndpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
  setImmediate(() => { void (async () => {
    const response = await callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "startup", session_id: session, cwd: workspace });
    onSessionStart?.(response);
    await callClaudeLifecycleHook(endpoint, { hook_event_name: "UserPromptSubmit", session_id: session, cwd: workspace, promptHash: claudePromptHash(prompt) });
  })(); });
}

test("restart Claude confirms native startup, preserves exact prompt, isolates configuration and removes temporary files", async () => fixture(async (directory) => {
  const config = path.join(directory, "config");
  mkdirSync(config);
  writeFileSync(path.join(config, "settings.json"), JSON.stringify({ env: { ANTHROPIC_MODEL: "deepseek-flash[1m]", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }, hooks: { SessionStart: [] } }));
  const pty = new FakePty();
  let spawned!: Parameters<PtyFactory>;
  let startupContext = "";
  const driver = new ClaudeCodeDriver({ reuseProcess: false, executable: "claude", ptyFactory: (...args) => {
    spawned = args;
    startup(args[2], directory, args[1].at(-1)!, "native-first", (response) => {
      const output = response.hookSpecificOutput as { additionalContext?: string } | undefined;
      startupContext = output?.additionalContext ?? "";
    });
    return pty;
  }, stopProcessTree: async () => pty.kill() });
  const handle = await driver.startInvocation({ prompt: "exact prompt\nwith newline", metadata: { contextMode: "fresh_invocation", contextReason: "first_round", submissionHandle: "private-handle" }, workspace: directory, env: { CLAUDE_CONFIG_DIR: config } });
  try {
    assert.equal(spawned[1].at(-1), "exact prompt\nwith newline");
    assert.ok(!spawned[1].includes("--print"));
    assert.ok(!spawned[1].includes("--resume"));
    assert.ok(!spawned[1].includes("--append-system-prompt"));
    const settingsPath = spawned[1][spawned[1].indexOf("--settings") + 1]!;
    const settings = readFileSync(settingsPath, "utf8");
    assert.ok(!settings.includes("private-handle"));
    assert.ok(settings.includes("PostToolUseFailure"));
    assert.match(startupContext, /"authority":"current_prompt_and_live_mcp_schema"/);
    assert.match(startupContext, /"priorConversation":"not_available"/);
    assert.match(startupContext, /"workspace":"continues_across_invocations"/);
    assert.match(startupContext, /Initial delivery contains prompt text only/);
    assert.doesNotMatch(startupContext, /loopforge_status/);
    assert.ok(!startupContext.includes("private-handle"));
    assert.equal(spawned[2].env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.equal(spawned[2].env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, undefined);
    assert.ok(!spawned[1].includes("--disallowedTools=Monitor,CronCreate"));
    assert.equal(spawned[2].env.ANTHROPIC_MODEL, "deepseek-flash[1m]");
    await driver.stopInvocation(handle, "terminal");
    assert.throws(() => readFileSync(settingsPath, "utf8"));
    assert.throws(() => handle.write("late input"), /ended/);
  } finally {
    await driver.stopInvocation(handle, "adapter_error").catch(() => undefined);
    pty.kill();
  }
}));

test("Claude resumes the requested native session and confirms its identity and exact prompt", async () => fixture(async (directory) => {
  const pty = new FakePty();
  let spawned!: Parameters<PtyFactory>;
  let endpoint!: ClaudeHookEndpoint;
  let startupContext = "";
  const sessionId = "saved-claude-session";
  const driver = new ClaudeCodeDriver({ executable: "claude", lifecycleTimeoutMs: 1000,
    ptyFactory: (...args) => {
      spawned = args;
      endpoint = { address: args[2].env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: args[2].env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void (async () => {
        const response = await callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "resume", session_id: sessionId, cwd: directory });
        startupContext = ((response.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext as string | undefined) ?? "";
        await callClaudeLifecycleHook(endpoint, { hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: directory,
          promptHash: claudePromptHash(args[1].at(-1)!) });
      })(); });
      return pty;
    },
    stopProcessTree: async () => pty.kill(),
  });
  const invocation = await driver.startInvocation({
    prompt: "continued L1 prompt",
    metadata: { contextMode: "same_invocation", contextReason: "agent_continuation", level: "l1" },
    workspace: directory,
    resumeSessionId: sessionId,
  });
  try {
    assert.equal(spawned[1][0], "--resume");
    assert.equal(spawned[1][1], sessionId);
    assert.ok(!spawned[1].includes("--session-id"));
    assert.equal(spawned[1].at(-1), "continued L1 prompt");
    assert.equal(invocation.sessionId, sessionId);
    assert.match(startupContext, /"priorConversation":"available"/);
    await driver.stopInvocation(invocation, "terminal");
    const events = [];
    for await (const event of invocation) events.push(event);
    assert.ok(events.some((event) => event.type === "started" && event.resumed === true));
  } finally { pty.kill(); }
}));

test("restart Claude stops the old host before a replacement starts", async () => fixture(async (directory) => {
  const processes: FakePty[] = [];
  const order: string[] = [];
  const driver = new ClaudeCodeDriver({ reuseProcess: false, executable: "claude", ptyFactory: (_file, args, options) => {
    order.push(`start:${args.at(-1)}`);
    const pty = new FakePty(); processes.push(pty); startup(options, directory, args.at(-1)!, `native-${processes.length}`); return pty;
  }, stopProcessTree: async () => { order.push("stop"); processes.at(-1)!.kill(); } });
  const first = await driver.startInvocation({ prompt: "first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  const second = await driver.replaceInvocation(first, { prompt: "second", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  assert.deepEqual(order, ["start:first", "stop", "start:second"]);
  assert.notEqual(first.sessionId, second.sessionId);
  await assert.rejects(driver.stopInvocation(first, "terminal"), /inactive/);
  await driver.stopInvocation(second, "terminal");
}));

test("Windows waits for the PTY exit event after a partial tree stop without killing an exited PID again",
  async () => fixture(async directory => {
    const events: string[] = [];
    const pty = Object.assign(new FakePty(), { _agent: {
      _useConpty: true, innerPid: 4321, exitCode: undefined as number | undefined,
      outSocket: { destroyed: false }, inSocket: { destroy: () => events.push("input") },
      _conoutSocketWorker: { dispose: () => events.push("worker") },
    } });
    const exit = pty.kill.bind(pty);
    pty.kill = () => { events.push("repeated kill"); exit(); };
    const driver = new ClaudeCodeDriver({ platform: "win32", executable: "claude.exe", reuseProcess: false,
      ptyFactory: (_file, args, options) => { startup(options, directory, args.at(-1)!); return pty; },
      stopProcessTree: async () => {
        pty._agent.exitCode = 1;
        events.push("native exit");
        setImmediate(() => {
          events.push("output closed");
          pty._agent.outSocket.destroyed = true;
          exit();
        });
        throw new Error("a child exited during taskkill");
      },
    });
    const first = await driver.startInvocation({ prompt: "first", workspace: directory,
      metadata: { contextMode: "fresh_invocation", contextReason: "first_round" } });
    await driver.stopInvocation(first, "terminal");
    assert.deepEqual(events, ["native exit", "output closed", "input", "worker"]);
    assert.equal(pty.destroyed, false);
  }));

test("Claude missing exit confirmation never authorizes replacement or fabricates an exited event", async () => fixture(async (directory) => {
  const pty = new FakePty();
  let starts = 0;
  const driver = new ClaudeCodeDriver({ reuseProcess: false, executable: "claude", ptyFactory: (_file, args, options) => { starts++; startup(options, directory, args.at(-1)!); return pty; }, stopProcessTree: async () => {} });
  const first = await driver.startInvocation({ prompt: "first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  pty.emitExit = false;
  await assert.rejects(driver.replaceInvocation(first, { prompt: "never delivered", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory }), /termination could not be confirmed/);
  assert.equal(starts, 1);
  pty.emitExit = true;
  pty.kill();
  await driver.stopInvocation(first, "terminal");
  // A terminal event is emitted only after the actual callback above.
  const events = [];
  for await (const event of first) events.push(event);
  assert.equal(events.filter((event) => event.type === "exited").length, 1);
}));

test("Claude keeps external MCP and waits for this runtime's private tool list before confirming input", async () => fixture(async (directory) => {
  const base = path.join(directory, "mcp.json");
  writeFileSync(base, JSON.stringify({ mcpServers: { external: { command: "external" } } }));
  const pty = new FakePty();
  let configPath = "";
  let endpoint!: ClaudeHookEndpoint;
  let spawned!: () => void;
  const spawnReady = new Promise<void>((resolve) => { spawned = resolve; });
  const driver = new ClaudeCodeDriver({ executable: "claude", ptyFactory: (_file, args, options) => {
    configPath = args.find((arg) => arg.startsWith("--mcp-config="))!.slice("--mcp-config=".length);
    endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    spawned();
    return pty;
  }, stopProcessTree: async () => pty.kill() });
  const starting = driver.startInvocation({ prompt: "first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory, mcpConfigPath: base,
    bridge: { serverName: "loopforge-adapter", command: process.execPath, args: ["bridge"], env: { PRIVATE_ENDPOINT: "local" } } });
  void starting.catch(() => undefined);
  try {
    await Promise.race([spawnReady, starting.then(() => assert.fail("startup confirmed before publication"))]);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(config.mcpServers.external.command, "external");
    assert.equal(config.mcpServers.external.env, undefined);
    const bridge = config.mcpServers["loopforge-adapter"];
    assert.equal(bridge.command, process.execPath);
    const token = bridge.env.LOOPFORGE_LIST_TOKEN;
    assert.notEqual(token, endpoint.token);
    const notify = async (listToken: string) => {
      const client = createConnection(bridge.env.LOOPFORGE_LIST_ENDPOINT as string);
      const closed = once(client, "close");
      client.end(JSON.stringify({ listToken }) + "\n");
      await closed;
    };
    const event = { session_id: "native", cwd: directory };
    const session = callClaudeLifecycleHook(endpoint, { ...event, hook_event_name: "SessionStart", source: "startup" });
    await notify("stale-token");
    const blocked = await callClaudeLifecycleHook(endpoint, { ...event, hook_event_name: "PreToolUse", tool_name: "Read" });
    assert.equal((blocked.hookSpecificOutput as Record<string, unknown>).permissionDecision, "deny");
    const submit = { ...event, hook_event_name: "UserPromptSubmit", promptHash: claudePromptHash("first") };
    assert.equal((await callClaudeLifecycleHook(endpoint, submit)).decision, "block");
    await notify(token);
    assert.ok((await session).hookSpecificOutput);
    assert.deepEqual(await callClaudeLifecycleHook(endpoint, submit), {});
    await driver.stopInvocation(await starting, "terminal");
    assert.throws(() => readFileSync(configPath, "utf8"));
  } finally { pty.kill(); }
}));

test("Claude never confirms a resume with an unpublished bridge list and cleans the host", async () => fixture(async (directory) => {
  const pty = new FakePty();
  let pending!: Promise<unknown>;
  const driver = new ClaudeCodeDriver({ executable: "claude", lifecycleTimeoutMs: 150, ptyFactory: (_file, _args, options) => {
    const endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    pending = callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "resume", session_id: "old", cwd: directory }).catch(() => null);
    return pty;
  }, stopProcessTree: async () => pty.kill() });
  await assert.rejects(driver.startInvocation({ workspace: directory, resumeSessionId: "old", prompt: "resume",
    metadata: { contextMode: "same_invocation", contextReason: "agent_continuation" },
    bridge: { serverName: "loopforge-adapter", command: process.execPath, args: ["bridge"], env: {} } }), /resume session confirmation timed out/);
  assert.equal(await pending, null);
  assert.equal(pty.exitsEmitted, 1);
  assert.equal(pty.destroyed, true);
  assert.deepEqual(pty.writes, []);
}));

test("Claude capability probe requires lifecycle configuration flags in both modes", async () => {
  for (const reuseProcess of [true, false]) {
    const supported = new ClaudeCodeDriver({ reuseProcess, executable: "claude", readCliVersion: async () => "2.1.323 (Claude Code)", readCliHelp: async () => "--session-id --mcp-config --settings --setting-sources --strict-mcp-config --disallowedTools --plugin-dir" });
    assert.equal((await supported.probe()).toolResultInterception, true);
    assert.equal((await supported.probe()).promptDeliveryConfirmation, true);
    const missing = new ClaudeCodeDriver({ reuseProcess, executable: "claude", readCliVersion: async () => "2.1.323 (Claude Code)", readCliHelp: async () => "--session-id --mcp-config" });
    assert.equal((await missing.probe()).cleanConversation, false);
    assert.equal((await missing.probe()).promptDeliveryConfirmation, false);
    const old = new ClaudeCodeDriver({ reuseProcess, executable: "claude", readCliVersion: async () => "2.1.1 (Claude Code)", readCliHelp: async () => "--session-id --mcp-config --settings --setting-sources --strict-mcp-config --disallowedTools --plugin-dir" });
    assert.equal((await old.probe()).cleanConversation, false);
  }
});

test("Claude refuses session resume when the installed CLI does not advertise --resume", async () => fixture(async (directory) => {
  let spawned = false;
  const driver = new ClaudeCodeDriver({ executable: "claude", readCliVersion: async () => "2.1.323 (Claude Code)",
    readCliHelp: async () => "--session-id --mcp-config --settings --setting-sources --strict-mcp-config --disallowedTools --plugin-dir",
    ptyFactory: () => { spawned = true; return new FakePty(); },
  });
  await driver.probe();
  await assert.rejects(driver.startInvocation({
    prompt: "continued prompt", metadata: { contextMode: "same_invocation", contextReason: "agent_continuation" },
    workspace: directory, resumeSessionId: "saved-session",
  }), /does not support --resume/);
  assert.equal(spawned, false);
}));

test("configured capability files require a readable source and native append-file support before a host starts", async () => fixture(async (directory) => {
  const source = path.join(directory, "SKILL.md");
  const options = { executable: "claude", capabilityFiles: [source], readCliVersion: async () => "2.1.323 (Claude Code)",
    readCliHelp: async () => "--session-id --mcp-config --settings --setting-sources --strict-mcp-config --disallowedTools --plugin-dir" };
  await assert.rejects(new ClaudeCodeDriver(options).probe(), /ENOENT/);
  writeFileSync(source, "Selected original reference.\n");
  await assert.rejects(new ClaudeCodeDriver(options).probe(), /append-system-prompt-file support/);
  for (const spelling of ["--append-system-prompt-file", "--append-system-prompt[-file]"]) {
    const driver = new ClaudeCodeDriver({ ...options, readCliHelp: async () => await options.readCliHelp() + " " + spelling });
    assert.equal((await driver.probe()).cleanConversation, true);
  }
}));

test("native session readiness alone permits no tools; only the current session's exact prompt receipt completes startup", async () => fixture(async (directory) => {
  const pty = new FakePty();
  let endpoint!: ClaudeHookEndpoint;
  let spawned!: () => void;
  const spawnReady = new Promise<void>((resolve) => { spawned = resolve; });
  const driver = new ClaudeCodeDriver({ executable: "claude", ptyFactory: (_file, _args, options) => {
    endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    spawned(); return pty;
  }, stopProcessTree: async () => pty.kill() });
  const prompt = "中文与 emoji 🧪\n  exact indentation\r\ntrailing space ";
  const starting = driver.startInvocation({ prompt, metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  let ready = false;
  void starting.then(() => { ready = true; }, () => {});
  await spawnReady;
  const event = (hook_event_name: string, session_id = "current", rest = {}) => callClaudeLifecycleHook(endpoint, { hook_event_name, session_id, cwd: directory, ...rest });
  try {
    await event("SessionStart", "current", { source: "startup" });
    assert.equal(ready, false);
    for (const tool_name of ["Read", "mcp__loopforge-adapter__loopforge_next"]) {
      const result = await event("PreToolUse", "current", { tool_name, tool_use_id: tool_name });
      assert.match(JSON.stringify(result), /deny/);
      assert.equal(result.adapterAdmission, undefined);
    }
    assert.equal((await event("UserPromptSubmit", "stale", { promptHash: claudePromptHash(prompt) })).decision, "block");
    assert.equal(ready, false);
    assert.deepEqual(await event("UserPromptSubmit", "current", { promptHash: claudePromptHash(prompt) }), {});
    const handle = await starting;
    assert.equal(handle.sessionId, "current");
    // Ordinary operator messages remain possible after initial delivery.
    assert.deepEqual(await event("UserPromptSubmit", "current", { promptHash: claudePromptHash("operator follow-up") }), {});
    assert.deepEqual(await event("PreToolUse", "current", { tool_name: "Read", tool_use_id: "allowed" }), {});
    await driver.stopInvocation(handle, "terminal");
  } finally { pty.kill(); await starting.catch(() => undefined); }
}));

for (const received of [undefined, "expected prompt "]) test(`a ${received === undefined ? "missing" : "different"} prompt digest blocks startup and cleans the host without tool admission`, async () => fixture(async (directory) => {
  const pty = new FakePty();
  let endpoint!: ClaudeHookEndpoint;
  let spawned!: () => void;
  const spawnReady = new Promise<void>((resolve) => { spawned = resolve; });
  const driver = new ClaudeCodeDriver({ executable: "claude", ptyFactory: (_file, _args, options) => {
    endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    spawned(); return pty;
  }, stopProcessTree: async () => pty.kill() });
  const starting = driver.startInvocation({ prompt: "expected prompt", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  void starting.catch(() => undefined);
  await spawnReady;
  await callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "startup", session_id: "native", cwd: directory });
  const result = await callClaudeLifecycleHook(endpoint, { hook_event_name: "UserPromptSubmit", session_id: "native", cwd: directory,
    ...(received === undefined ? {} : { promptHash: claudePromptHash(received) }) });
  assert.equal(result.decision, "block");
  await assert.rejects(starting, /does not match/);
  assert.equal(pty.exitsEmitted, 1);
  assert.equal(pty.destroyed, true);
  assert.deepEqual(pty.writes, []);
}));

for (const cause of ["timeout", "exit"]) test(`prompt delivery ${cause} never reports startup success`, async () => fixture(async (directory) => {
  const pty = new FakePty();
  let endpoint!: ClaudeHookEndpoint;
  let spawned!: () => void;
  const spawnReady = new Promise<void>((resolve) => { spawned = resolve; });
  const driver = new ClaudeCodeDriver({ executable: "claude", lifecycleTimeoutMs: 100, ptyFactory: (_file, _args, options) => {
    endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    spawned(); return pty;
  }, stopProcessTree: async () => pty.kill() });
  const starting = driver.startInvocation({ prompt: "not confirmed", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace: directory });
  void starting.catch(() => undefined);
  await spawnReady;
  await callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "startup", session_id: "native", cwd: directory });
  if (cause === "exit") pty.kill();
  await assert.rejects(starting, cause === "exit" ? /exited before prompt delivery confirmation/ : /prompt delivery confirmation timed out/);
  assert.equal(pty.exitsEmitted, 1);
  assert.equal(pty.destroyed, true);
}));
