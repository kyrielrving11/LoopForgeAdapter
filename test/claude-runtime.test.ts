import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCodeDriver, type PtyFactory, type PtyProcess } from "../src/hosts/claude.js";
import { callClaudeLifecycleHook, claudePromptHash, claudeSubmittedPromptHash, type ClaudeHookEndpoint, type ClaudeHookInput } from "../src/hosts/claude-lifecycle.js";
import { releaseExitedConpty, windowsPtyNeedsPaste } from "../src/hosts/windows-pty.js";

class HookPty implements PtyProcess {
  readonly pid = 4567;
  readonly writes: string[] = [];
  private readonly exits: Array<(event: { exitCode: number }) => void> = [];
  constructor(private readonly onWrite: (data: string) => void) {}
  write(data: string): void { this.writes.push(data); this.onWrite(data); }
  kill(): void { for (const exit of this.exits) exit({ exitCode: 0 }); }
  onData(): { dispose(): void } { return { dispose() {} }; }
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } { this.exits.push(listener); return { dispose() {} }; }
}

test("ConPTY cleanup requires a matching exited native process and closed output", () => {
  const released: string[] = [];
  const terminal = Object.assign(new HookPty(() => {}), { _agent: {
    _useConpty: true, innerPid: 4567, exitCode: undefined as number | undefined,
    inSocket: { destroy() { released.push("input"); } }, outSocket: { destroyed: false },
    _conoutSocketWorker: { dispose() { released.push("worker"); } },
  } });
  assert.equal(releaseExitedConpty(terminal), false);
  terminal._agent.exitCode = 0;
  assert.equal(releaseExitedConpty(terminal), false);
  terminal._agent.outSocket.destroyed = true;
  terminal._agent.innerPid++;
  assert.equal(releaseExitedConpty(terminal), false);
  assert.deepEqual(released, []);
  terminal._agent.innerPid--;
  assert.equal(releaseExitedConpty(terminal), true);
  assert.deepEqual(released, ["input", "worker"]);
});

test("an exited Windows PTY releases its worker without polling the old PID", { skip: process.platform !== "win32" }, async () => {
  // An independent Node process must drain its event loop without process.exit().
  const helper = new URL("../src/hosts/windows-pty.js", import.meta.url);
  const program = `
    import { releaseExitedConpty } from ${JSON.stringify(helper.href)};
    import { createRequire } from "node:module";
    const pty = createRequire(${JSON.stringify(helper.href)})("node-pty");
    const child = pty.spawn(process.execPath, ["-e", "setTimeout(() => {}, 150)"], { useConpty: true });
    child.onData(() => {});
    child.onExit(() => {
      if (!releaseExitedConpty(child)) throw Error("Unrecognized node-pty resource layout");
      console.log("released");
    });
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", program],
    { timeout: 15000, windowsHide: true });
  assert.equal(stdout.trim(), "released");
  assert.doesNotMatch(stderr, /AttachConsole|conpty_console_list_agent/);
});

test("Windows preflight matches the installed node-pty escaping at the CreateProcessW boundary", () => {
  // Compare with the dependency only in tests. Runtime must not import private package paths.
  const { argsToCommandLine } = createRequire(import.meta.url)("node-pty/lib/windowsPtyAgent.js") as {
    argsToCommandLine(file: string, args: string[]): string;
  };
  const executable = "C:\\Program Files\\Claude 测试\\claude.exe";
  const args = ["--setting-sources", "", "--settings", "C:\\a b\\", "--resume", "abcd", '"already quoted"'];
  for (const tail of ["plain", "引号 \"你好\" 🚀\n", "path with spaces\\\\", "\t\\\\\"", "\"enclosed x\""]) {
    const base = argsToCommandLine(executable, [...args, "x" + tail]).length;
    const exact = "x".repeat(32_767 - base) + tail;
    assert.equal(argsToCommandLine(executable, [...args, exact]).length, 32_766);
    assert.equal(windowsPtyNeedsPaste(executable, args, exact), false);
    assert.equal(windowsPtyNeedsPaste(executable, args, "x" + exact), true);
  }
  assert.throws(() => windowsPtyNeedsPaste(executable, ["x".repeat(32_767)], "short"), /launch options exceed/);
});

const longPrompt = "## 工作目标\n" + '记录 🚀 "路径" C:\\a b\\\n'.repeat(6_000);

for (const [platform, source] of [["win32", "startup"], ["win32", "resume"], ["linux", "startup"], ["linux", "resume"]] as const)
test(`${platform} ${source} waits for the bridge, pastes once and requires an exact receipt`, async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-long-start-"));
  // The resume example exceeds the limit only after argument escaping.
  const prompt = platform === "linux" ? "short process selector test" :
    source === "startup" ? longPrompt : 'x"'.repeat(12_000) + "\n";
  let notifySpawn!: (args: Parameters<PtyFactory>) => void;
  const spawned = new Promise<Parameters<PtyFactory>>((resolve) => { notifySpawn = resolve; });
  let submitted!: () => void;
  const enter = new Promise<void>((resolve) => { submitted = resolve; });
  const pty = new HookPty((data) => { if (data === "\r") submitted(); });
  const driver = new ClaudeCodeDriver({ executable: "claude.exe", platform, omitPromptFromArgs: platform === "linux", lifecycleTimeoutMs: 2000,
    ptyFactory: (...args) => { notifySpawn(args); return pty; }, stopProcessTree: async () => pty.kill() });
  const sessionId = "native-1";
  const started = driver.startInvocation({
    workspace, prompt, metadata: { contextMode: source === "startup" ? "fresh_invocation" : "same_invocation", contextReason: source === "startup" ? "first_round" : "agent_continuation" },
    ...(source === "resume" ? { resumeSessionId: sessionId } : {}),
    env: { CLAUDE_CONFIG_DIR: workspace },
    bridge: { serverName: "loopforge-adapter", command: process.execPath, args: [], env: {} },
  });
  const beforeReady = <T>(step: Promise<T>) =>
    Promise.race([step, started.then(() => assert.fail("ready before confirmed paste"))]);
  try {
    const [, args, options] = await beforeReady(spawned);
    assert.equal(args.includes("--resume"), source === "resume");
    assert.ok(args.join(" ").length < 32_766);
    assert.ok(!args.includes(prompt));
    const endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
    const event = (hook_event_name: string, rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint,
      { hook_event_name, session_id: sessionId, cwd: workspace, ...rest });
    const config = args.find((arg) => arg.startsWith("--mcp-config="))!.slice("--mcp-config=".length);
    const bridge = JSON.parse(readFileSync(config, "utf8")).mcpServers["loopforge-adapter"].env;
    const waiting = event("SessionStart", { source });
    assert.equal((await event("UserPromptSubmit", { promptHash: claudePromptHash(prompt) })).decision, "block");
    assert.deepEqual(pty.writes, []);
    const client = createConnection(bridge.LOOPFORGE_LIST_ENDPOINT as string);
    const closed = once(client, "close");
    client.end(JSON.stringify({ listToken: bridge.LOOPFORGE_LIST_TOKEN }) + "\n");
    await closed;
    assert.ok((await waiting).hookSpecificOutput);
    await beforeReady(enter);
    assert.deepEqual(pty.writes, [`\x1b[200~${prompt}\x1b[201~`, "\r"]);
    assert.match(JSON.stringify(await event("PreToolUse", { tool_name: "Read" })), /deny/);
    const submittedText = `\n\n<pasted_content id="39e6">\n${prompt}</pasted_content id="39e6">\n`;
    assert.deepEqual(await event("UserPromptSubmit", { promptHash: claudeSubmittedPromptHash(submittedText) }), {});
    const handle = await started;
    assert.equal(handle.sessionId, sessionId);
    assert.equal(pty.writes.length, 2);
    try {
      driver.setCompactReader(handle, async () => "verified position");
      const compact = await event("SessionStart", { source: "compact" });
      const notice = (compact.hookSpecificOutput as { additionalContext: string }).additionalContext;
      assert.ok(notice.endsWith("verified position"));
      assert.ok(!notice.includes(prompt));
    } finally {
      await driver.stopInvocation(handle, "terminal");
    }
    assert.equal(existsSync(config), false);
  } finally {
    pty.kill();
    await started.catch(() => undefined);
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const fault of ["wrong hash", "missing receipt", "exit", "delimiter"] as const) test(`long Windows paste fails closed on ${fault}`, async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-long-failure-"));
  let endpoint!: ClaudeHookEndpoint;
  let settings = "";
  const event = (hook_event_name: string, rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint,
    { hook_event_name, session_id: "native", cwd: workspace, ...rest });
  const pty = new HookPty((data) => {
    if (data === "\r") return;
    if (fault === "exit") pty.kill();
    if (fault === "wrong hash") void event("UserPromptSubmit", { promptHash: claudePromptHash(longPrompt + "\n") });
  });
  let starts = 0;
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 500,
    ptyFactory: (_file, args, options) => {
      starts++;
      settings = args[args.indexOf("--settings") + 1]!;
      endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void event("SessionStart", { source: "startup" }); });
      return pty;
    }, stopProcessTree: async () => pty.kill(),
  });
  try {
    const prompt = fault === "delimiter" ? longPrompt + "\x1b[201~" : longPrompt;
    const expected = {
      "wrong hash": /does not match/, "missing receipt": /delivery confirmation timed out/,
      exit: /exited before prompt delivery/, delimiter: /paste delimiter/,
    };
    await assert.rejects(driver.startInvocation({ workspace, prompt, env: { CLAUDE_CONFIG_DIR: workspace },
      metadata: { contextMode: "fresh_invocation", contextReason: "first_round" } }), expected[fault]);
    assert.equal(starts, 1);
    assert.equal(pty.writes.filter((input) => input.startsWith("\x1b[200~")).length, fault === "delimiter" ? 0 : 1);
    assert.equal(pty.writes.includes("\r"), fault === "missing receipt");
    assert.equal(existsSync(settings), false);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("native turn end is observable without declaring completion, clearing tools or trusting stale/child events", async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-turn-end-"));
  let endpoint!: ClaudeHookEndpoint;
  const event = (hook_event_name: string, session_id = "native", rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint,
    { hook_event_name, session_id, cwd: workspace, ...rest });
  const pty = new HookPty(() => {});
  const driver = new ClaudeCodeDriver({ executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 2000,
    ptyFactory: (_file, args, options) => {
      const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
      assert.ok(settings.hooks.Stop && settings.hooks.StopFailure);
      endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void (async () => {
        await event("SessionStart", "native", { source: "startup" });
        await event("Stop"); // Initial delivery has not been confirmed yet.
        await event("UserPromptSubmit", "native", { promptHash: claudePromptHash(args.at(-1)!) });
      })(); });
      return pty;
    }, stopProcessTree: async () => pty.kill(),
  });
  const invocation = await driver.startInvocation({ prompt: "current", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace });
  try {
    await event("PreToolUse", "native", { tool_use_id: "still-running", tool_name: "Read" });
    await event("Stop", "stale");
    await event("Stop", "native", { agent_id: "child" });
    await event("Stop");
    // Stop must not erase an in-flight tool merely because the model ended.
    await assert.rejects(driver.replaceInvocation(invocation, { prompt: "next", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace }), /not drained/);
    await event("PostToolUse", "native", { tool_use_id: "still-running", tool_name: "Read" });
    await event("PreToolUse", "native", { tool_use_id: "async", tool_name: "Bash" });
    await event("PostToolUse", "native", { tool_use_id: "async", tool_name: "Bash", background: true, backgroundTaskId: "job" });
    await event("Stop");
    await event("TaskCompleted", "native", { backgroundTaskId: "job" });
    await event("BackgroundTaskTerminal", "stale", { backgroundTaskId: "job", launchToolUseId: "async" });
    await event("BackgroundTaskTerminal", "native", { backgroundTaskId: "job", launchToolUseId: "other" });
    await assert.rejects(driver.replaceInvocation(invocation, { prompt: "next", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace }), /not drained/);
    await event("BackgroundTaskTerminal", "native", { backgroundTaskId: "job", launchToolUseId: "async" });
    await event("BackgroundTaskTerminal", "native", { backgroundTaskId: "job", launchToolUseId: "async" });
    await event("SubagentStart", "native", { agent_id: "child" });
    await event("Stop");
    // A new user turn invalidates the old Stop, even if the child finishes later.
    await event("UserPromptSubmit");
    await event("SubagentStop", "native", { agent_id: "child" });
    await event("StopFailure");
    await event("SubagentStart", "native", { agent_id: "late" });
    await event("SubagentStop", "native", { agent_id: "late" });
    invocation.write("operator continuation");
    await driver.stopInvocation(invocation, "user_interrupt");
    const events = [];
    for await (const event of invocation) events.push(event);
    assert.deepEqual(events.filter(e => e.type.startsWith("turn_")).map(e => e.type),
      ["turn_waiting", "turn_ended", "turn_waiting", "turn_ended", "turn_waiting", "turn_ended", "turn_waiting", "turn_ended"]);
    assert.deepEqual(events.filter(e => e.type === "turn_ended").map(e => e.reason),
      ["response_completed", "response_completed", "api_error", "api_error"]);
    const stops = events.filter(e => e.type === "turn_ended");
    assert.equal(invocation.isCurrentTurnEnd!(stops.at(-2)!), false);
    assert.ok(!events.some((event) => event.type === "stopping" && event.reason === "terminal"));
  } finally { await driver.stopInvocation(invocation, "adapter_error").catch(() => undefined); rmSync(workspace, { recursive: true, force: true }); }
});

test("reused Claude confirms a new session, replaces private metadata and keeps it out of model context", async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-warm-test-"));
  let endpoint!: ClaudeHookEndpoint;
  let settings = "";
  let starts = 0;
  let oldGate: Record<string, unknown> | undefined;
  let nextMetadata: Record<string, unknown> | undefined;
  let firstCompact: Record<string, unknown> | undefined;
  let nextCompact: Record<string, unknown> | undefined;
  const event = (hook_event_name: string, session_id: string, rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint, { hook_event_name, session_id, cwd: workspace, ...rest });
  const pty = new HookPty((data) => {
    if (data.startsWith("\x1b[200~")) {
      void event("UserPromptSubmit", "session-new", { promptHash: claudePromptHash(data.slice(6, -6)) });
      return;
    }
    if (data !== "/clear") return;
    void (async () => {
      oldGate = await event("PreToolUse", "session-old");
      await event("SessionEnd", "session-old", { reason: "clear" });
      assert.equal((await event("SessionStart", "session-old", { source: "clear" })).continue, false);
      nextMetadata = await event("SessionStart", "session-new", { source: "clear" });
    })();
  });
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 2000, reuseProcess: true,
    ptyFactory: ((_file, args, options) => {
      starts++;
      settings = args[args.indexOf("--settings") + 1]!;
      assert.ok(!args.includes("--append-system-prompt"));
      assert.equal(args.at(-1), "first exact prompt");
      assert.ok(!readFileSync(settings, "utf8").includes("old-handle"));
      endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void (async () => {
        await event("SessionStart", "session-old", { source: "startup" });
        await event("UserPromptSubmit", "session-old", { promptHash: claudePromptHash(args.at(-1)!) });
      })(); });
      return pty;
    }) as PtyFactory,
    stopProcessTree: async () => pty.kill(),
  });
  let active: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
  try {
    const first = await driver.startInvocation({ prompt: "first exact prompt", metadata: { contextMode: "fresh_invocation", contextReason: "first_round", submissionHandle: "old-handle" }, workspace });
    active = first;
    driver.setCompactReader(first, async () => "first position");
    firstCompact = await event("SessionStart", "session-old", { source: "compact" });
    const second = await driver.replaceInvocation(first, { prompt: "second exact prompt\nwith newline", metadata: { contextMode: "fresh_invocation", contextReason: "agent_requested", submissionHandle: "new-handle" }, workspace });
    active = second;
    const notBound = await event("SessionStart", "session-new", { source: "compact" });
    assert.equal(notBound.continue, false);
    driver.setCompactReader(second, async () => "second position");
    nextCompact = await event("SessionStart", "session-new", { source: "compact" });
    assert.equal(starts, 1);
    assert.equal(first.pid, second.pid);
    assert.notEqual(first.sessionId, second.sessionId);
    assert.notEqual(first.invocationId, second.invocationId);
    assert.match(JSON.stringify(oldGate), /deny/);
    const context = ((nextMetadata?.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext as string | undefined) ?? "";
    assert.match(context, /"authority":"current_prompt_and_live_mcp_schema"/);
    assert.match(context, /"workspace":"continues_across_invocations"/);
    assert.match(context, /Initial delivery contains prompt text only/);
    assert.doesNotMatch(context, /loopforge_status/);
    assert.ok(!context.includes("contextReason"));
    assert.ok(!context.includes("submissionHandle"));
    assert.ok(!context.includes("new-handle"));
    assert.ok(!context.includes("old-handle"));
    const compactContext = (response: Record<string, unknown> | undefined) =>
      (((response?.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext as string | undefined) ?? "");
    assert.match(compactContext(firstCompact), /first position/);
    assert.match(compactContext(nextCompact), /second position/);
    assert.doesNotMatch(compactContext(nextCompact), /first position|exact prompt/);
    assert.ok(!compactContext(nextCompact).includes("new-handle"));
    assert.ok(pty.writes.includes("\x1b[200~second exact prompt\nwith newline\x1b[201~"));
    assert.throws(() => first.write("old input"), /ended/);
    assert.deepEqual(await event("PreToolUse", "session-new", { tool_name: "Read", tool_use_id: "read-1" }), {});
    assert.match(JSON.stringify(await event("PreToolUse", "session-old")), /deny/);
    await assert.rejects(() => driver.stopInvocation(first, "terminal"), /inactive/);
    await assert.rejects(() => driver.replaceInvocation(first, { prompt: "stale", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace }), /cannot be replaced/);
    const events = [];
    for await (const item of first) events.push(item);
    assert.deepEqual(events.at(-2), { type: "stopping", reason: "fresh_invocation" });
    await driver.stopInvocation(second, "terminal");
    assert.throws(() => readFileSync(settings, "utf8"));
  } finally {
    if (active) await driver.stopInvocation(active, "adapter_error").catch(() => undefined);
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("controlled delivery fences receipts across compaction even when diagnostics are disabled", async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "lf-live-"));
  const prompt = "full controlled prompt";
  let endpoint!: ClaudeHookEndpoint;
  const event = (hook_event_name: string, rest: Partial<ClaudeHookInput> = {}) =>
    callClaudeLifecycleHook(endpoint, { hook_event_name, session_id: "live", cwd: workspace, ...rest });
  const pty = new HookPty(() => {});
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", bridgeServerName: "lf", lifecycleTimeoutMs: 3000,
    ptyFactory: (_file, args, options) => {
      const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
      assert.ok(settings.hooks.PostCompact);
      endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void event("SessionStart", { source: "startup" })
        .then(() => event("UserPromptSubmit", { promptHash: claudePromptHash(prompt) })); });
      return pty;
    }, stopProcessTree: async () => pty.kill(),
  });
  let invocation: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
  try {
    invocation = await driver.startInvocation({ workspace, prompt, metadata: { contextMode: "fresh_invocation", contextReason: "first_round" },
      onDelivered: async () => { await event("PostCompact"); } });
    assert.equal(invocation.takeRetainedPrompt!(), undefined);
    driver.setCompactReader(invocation, async () => "live index");
    for (const id of ["late", "valid", "before-restore"]) {
      const tool = { tool_name: "mcp__lf__loopforge_next", tool_use_id: id };
      const admission = (await event("PreToolUse", tool)).adapterAdmission as string;
      driver.beginToolCall(invocation, "loopforge_next", admission)();
      if (id === "late") await event("PostCompact");
      const resultDigest = claudePromptHash(id);
      await event("PostToolUse", { ...tool, resultDigest });
      if (id === "before-restore") {
        const response = await event("SessionStart", { source: "compact" });
        assert.match(JSON.stringify(response), /live index/);
      }
      assert.equal(invocation.takeRetainedPrompt!(), id === "valid" ? resultDigest : undefined);
    }
  } finally {
    if (invocation) await driver.stopInvocation(invocation, "terminal");
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("compact SessionStart requires a live reader and never replays the initial prompt", async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-compact-recovery-"));
  let endpoint!: ClaudeHookEndpoint;
  const event = (hook_event_name: string, session_id: string, rest: Partial<ClaudeHookInput> = {}) =>
    callClaudeLifecycleHook(endpoint, { hook_event_name, session_id, cwd: workspace, ...rest });
  const pty = new HookPty(() => {});
  const driver = new ClaudeCodeDriver({
    observeCompaction: true,
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 2000,
    ptyFactory: (_file, args, options) => {
      const settings = JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8"));
      assert.ok(settings.hooks.PostCompact);
      assert.equal(settings.hooks.PreCompact, undefined);
      endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      setImmediate(() => { void (async () => {
        await event("SessionStart", "native", { source: "startup" });
        await event("UserPromptSubmit", "native", { promptHash: claudePromptHash(args.at(-1)!) });
      })(); });
      return pty;
    }, stopProcessTree: async () => pty.kill(),
  });
  let invocation: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
  try {
    const prompt = "held LoopForge prompt\nLoop Memory: durable note";
    invocation = await driver.startInvocation({ prompt, metadata: { contextMode: "same_invocation", contextReason: "agent_continuation", loopId: "private-loop-id", submissionHandle: "current-handle" }, workspace });
    for (const compactTrigger of ["auto", "manual"] as const) {
      await event("PostCompact", "stale", { compactTrigger });
      await event("PostCompact", "native", { compactTrigger, agent_id: "child" });
      await event("PostCompact", "native", { compactTrigger });
    }
    const unavailable = await event("SessionStart", "native", { source: "compact" });
    assert.equal(unavailable.continue, false);
    assert.equal(unavailable.hookSpecificOutput, undefined);
    driver.setCompactReader(invocation, async () => "work index");
    const compact = await event("SessionStart", "native", { source: "compact" });
    const context = ((compact.hookSpecificOutput as Record<string, unknown> | undefined)?.additionalContext as string | undefined) ?? "";
    assert.ok(!context.includes(prompt));
    assert.ok(context.includes("work index"));
    assert.match(context, /view=handle/);
    assert.ok(!context.includes("private-loop-id"));
    let reads = 0;
    driver.setCompactReader(invocation, async () => { reads++; return "current Dream revision"; });
    assert.equal(reads, 0);
    for (let i = 0; i < 2; i++) {
      const reply = await event("SessionStart", "native", { source: "compact" });
      const text = (reply.hookSpecificOutput as { additionalContext: string }).additionalContext;
      assert.ok(text.endsWith("current Dream revision"));
      assert.ok(!text.includes(prompt));
    }
    assert.equal(reads, 2);
    driver.setCompactReader(invocation, async () => { throw new Error("changed"); });
    const failed = await event("SessionStart", "native", { source: "compact" });
    assert.equal(failed.continue, false);
    assert.equal(failed.hookSpecificOutput, undefined);
    await event("SessionStart", "old", { source: "compact" });
    await event("SessionEnd", "native", { reason: "exit" });
    driver.setCompactReader(invocation, async () => "retired context");
    const stale = await event("SessionStart", "native", { source: "compact" });
    assert.equal(stale.continue, false);
    await driver.stopInvocation(invocation, "terminal");
    const events: Array<Record<string, unknown>> = [];
    const notified: string[] = [];
    for await (const entry of invocation) {
      if (entry.type === "compaction") notified.push(entry.trigger);
      if (entry.type === "compact") events.push(entry);
    }
    assert.deepEqual(notified, ["auto", "manual"]);
    assert.deepEqual(events.map(e => e.phase), ["observed", "blocked", "observed", "prepared", "observed", "prepared",
      "observed", "prepared", "observed", "blocked"]);
    assert.ok(!JSON.stringify(events).includes("Dream"));
    assert.equal(events[3]?.contextUtf8Bytes, Buffer.byteLength(context));
  } finally {
    if (invocation) await driver.stopInvocation(invocation, "terminal").catch(() => undefined);
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const change of ["unchanged", "edited", "deleted"] as const) test(`fixed background ${change}: reuse only current sources and retire stale snapshots before replacement`, async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-capability-runtime-"));
  const source = path.join(workspace, "SKILL.md");
  const original = "ORIGINAL_CAPABILITY\r\n中文 🧪\r\n  exact text \r\n";
  writeFileSync(source, original);
  const processes: HookPty[] = [];
  const snapshots: string[] = [];
  const order: string[] = [];
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 2000, reuseProcess: true, capabilityFiles: [source],
    ptyFactory: (_file, args, options) => {
      const index = processes.length;
      order.push(`start-${index}`);
      const snapshot = args[args.indexOf("--append-system-prompt-file") + 1]!;
      snapshots.push(snapshot);
      const text = readFileSync(snapshot, "utf8");
      assert.ok(text.includes(index === 0 ? original : "UPDATED_CAPABILITY"));
      assert.ok(!text.includes("round-private"));
      if (index > 0) assert.equal(existsSync(snapshots[0]!), false, "old snapshot must be removed before restarting");
      const endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      const event = (hook_event_name: string, session_id: string, rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint, { hook_event_name, session_id, cwd: workspace, ...rest });
      const pty = new HookPty((data) => {
        if (data === "/clear") void (async () => {
          await event("SessionEnd", "session-0", { reason: "clear" });
          await event("SessionStart", "session-cleared", { source: "clear" });
        })();
        if (data.startsWith("\x1b[200~")) void event("UserPromptSubmit", "session-cleared", { promptHash: claudePromptHash(data.slice(6, -6)) });
      });
      processes.push(pty);
      setImmediate(() => { void (async () => {
        await event("SessionStart", `session-${index}`, { source: "startup" });
        await event("UserPromptSubmit", `session-${index}`, { promptHash: claudePromptHash(args.at(-1)!) });
      })(); });
      assert.equal(args.at(-1), index === 0 ? "round-private-first" : "round-private-second");
      return pty;
    },
    stopProcessTree: async () => { order.push("stop"); processes.at(-1)!.kill(); },
  });
  let current: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
  try {
    const first = await driver.startInvocation({ prompt: "round-private-first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace });
    current = first;
    if (change === "edited") writeFileSync(source, "UPDATED_CAPABILITY\n");
    if (change === "deleted") rmSync(source);
    const replace = () => driver.replaceInvocation(first, { prompt: "round-private-second", metadata: { contextMode: "fresh_invocation", contextReason: "agent_requested" }, workspace });
    if (change === "deleted") {
      await assert.rejects(replace(), /ENOENT/);
      current = undefined;
      assert.deepEqual(order, ["start-0", "stop"]);
      assert.equal(existsSync(snapshots[0]!), false);
    } else {
      current = await replace();
      assert.deepEqual(order, change === "unchanged" ? ["start-0"] : ["start-0", "stop", "start-1"]);
      assert.notEqual(first.sessionId, current.sessionId);
      assert.ok(readFileSync(snapshots.at(-1)!, "utf8").includes(change === "unchanged" ? original : "UPDATED_CAPABILITY"));
    }
    if (change !== "unchanged") assert.ok(!processes[0]!.writes.some((data) => data.includes("round-private-second")));
    assert.throws(() => first.write("late"), /ended/);
  } finally {
    if (current) await driver.stopInvocation(current, "terminal");
    for (const snapshot of snapshots) assert.equal(existsSync(snapshot), false);
    rmSync(workspace, { recursive: true, force: true });
  }
});

for (const mode of ["short", "long"] as const) test(`missing clear acknowledgement kills the old process before delivering a ${mode} replacement prompt`, async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-warm-timeout-"));
  const prompt = mode === "long" ? longPrompt : "replacement-private";
  const processes: HookPty[] = [];
  const order: string[] = [];
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 350, reuseProcess: true,
    ptyFactory: ((_file, args, options) => {
      const index = processes.length;
      order.push(`start-${index}`);
      const endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      const paste = index > 0 && mode === "long";
      const submit = (text: string) => callClaudeLifecycleHook(endpoint, {
        hook_event_name: "UserPromptSubmit", session_id: `session-${index}`, cwd: workspace, promptHash: claudePromptHash(text),
      });
      const pty = new HookPty((data) => {
        if (paste && data === "\r") void submit(pty.writes[0]!.slice(6, -6));
      });
      processes.push(pty);
      setImmediate(() => { void (async () => {
        await callClaudeLifecycleHook(endpoint, { hook_event_name: "SessionStart", source: "startup", session_id: `session-${index}`, cwd: workspace });
        if (!paste) await submit(args.at(-1)!);
      })(); });
      if (index > 0) assert.equal(args.includes(prompt), !paste);
      return pty;
    }) as PtyFactory,
    stopProcessTree: async () => { order.push("kill-old"); processes.at(-1)!.kill(); },
  });
  try {
    const first = await driver.startInvocation({ prompt: "first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace });
    const replacement = await driver.replaceInvocation(first, { prompt, metadata: { contextMode: "fresh_invocation", contextReason: "agent_requested" }, workspace });
    assert.deepEqual(order, ["start-0", "kill-old", "start-1"]);
    assert.ok(!processes[0]!.writes.some((data) => data.includes(prompt)));
    assert.deepEqual(processes[1]!.writes, mode === "long" ? [`\x1b[200~${prompt}\x1b[201~`, "\r"] : []);
    await driver.stopInvocation(replacement, "terminal");
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

for (const failure of ["missing", "mismatch", "extra newline"]) test(`a ${failure} replacement prompt receipt drains no tools and restarts only after confirmed exit`, async () => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-delivery-fallback-"));
  const processes: HookPty[] = [];
  const order: string[] = [];
  let staleReceipt: Record<string, unknown> | undefined;
  let blockedTool: Record<string, unknown> | undefined;
  let inputFailure: Record<string, unknown> | undefined;
  const driver = new ClaudeCodeDriver({
    executable: "claude.exe", platform: "win32", lifecycleTimeoutMs: 500, reuseProcess: true,
    ptyFactory: (_file, args, options) => {
      const index = processes.length;
      order.push(`start-${index}`);
      const endpoint = { address: options.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT!, token: options.env.LOOPFORGE_CLAUDE_HOOK_TOKEN! };
      const event = (hook_event_name: string, session_id: string, rest: Partial<ClaudeHookInput> = {}) => callClaudeLifecycleHook(endpoint, { hook_event_name, session_id, cwd: workspace, ...rest });
      const pty = new HookPty((data) => {
        if (data === "/clear") void (async () => {
          await event("SessionEnd", "session-0", { reason: "clear" });
          await event("SessionStart", "session-cleared", { source: "clear" });
        })();
        if (data.startsWith("\x1b[200~")) void (async () => {
          staleReceipt = await event("UserPromptSubmit", "session-0", { promptHash: claudePromptHash("replacement") });
          blockedTool = await event("PreToolUse", "session-cleared", { tool_name: "mcp__loopforge-adapter__loopforge_next", tool_use_id: "must-not-run" });
          if (failure !== "missing") inputFailure = await event("UserPromptSubmit", "session-cleared", {
            promptHash: claudePromptHash(failure === "extra newline" ? "replacement\n" : "replacement "),
          });
        })();
      });
      processes.push(pty);
      setImmediate(() => { void (async () => {
        await event("SessionStart", `session-${index}`, { source: "startup" });
        await event("UserPromptSubmit", `session-${index}`, { promptHash: claudePromptHash(args.at(-1)!) });
      })(); });
      return pty;
    },
    stopProcessTree: async () => { order.push("kill-old"); processes.at(-1)!.kill(); },
  });
  try {
    const first = await driver.startInvocation({ prompt: "first", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace });
    const next = await driver.replaceInvocation(first, { prompt: "replacement", metadata: { contextMode: "fresh_invocation", contextReason: "agent_requested" }, workspace });
    assert.deepEqual(order, ["start-0", "kill-old", "start-1"]);
    assert.equal(staleReceipt?.decision, "block");
    assert.match(JSON.stringify(blockedTool), /deny/);
    assert.equal(blockedTool?.adapterAdmission, undefined);
    if (failure !== "missing") assert.equal(inputFailure?.decision, "block");
    assert.equal(next.sessionId, "session-1");
    assert.throws(() => first.write("old input"), /ended/);
    await driver.stopInvocation(next, "terminal");
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
