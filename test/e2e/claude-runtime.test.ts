import { nativeWorkspace } from "../fixtures/native-workspace.js";
import { controlPeer } from "../fixtures/control-peer.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ClaudeCodeDriver, type PtyFactory } from "../../src/hosts/claude.js";
import { LoopForgeSupervisor } from "../../src/supervisor.js";
import type { LoopForgeMcpClient } from "../../src/mcp/bridge.js";

const enabled = process.env.CLAUDE_RUNTIME_E2E === "1";
const require = createRequire(import.meta.url);

for (const reuseProcess of [true, false]) test(`real Claude ${reuseProcess ? "clear" : "restart"} preserves fixed source references in the first request without carrying old tool results`, { skip: !enabled, timeout: 60000 }, async () => {
  const { root: directory, cleanup } = nativeWorkspace("loopforge-fixed-capability-");
  const workspace = path.join(directory, "workspace");
  const config = path.join(directory, "config");
  mkdirSync(workspace); mkdirSync(config);
  writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
    projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } },
  }));
  const reference = path.join(directory, "SKILL.md");
  const toolReference = path.join(directory, "tools.md");
  const original = "---\r\nname: fixed-probe\r\ndescription: Static reference probe\r\n---\r\nFIXED_SOURCE_93c 中文 🧪\r\n  original indentation \r\n";
  writeFileSync(reference, original);
  writeFileSync(toolReference, "FIXED_TOOL_REFERENCE_a27\nUse the current live schema for arguments.\n");
  const oldOutput = path.join(workspace, "old-output.txt");
  writeFileSync(oldOutput, "OLD_DYNAMIC_TOOL_RESULT_f82");
  const firstPrompt = "FIRST_FIXED_ROUND_c17";
  const nextPrompt = "NEXT_FIXED_ROUND_d25";
  const requests: Array<{ system: string; messages: string; selectedTool: string }> = [];
  const snapshots: string[] = [];
  let probeReject!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { probeReject = reject; });
  void failed.catch(() => undefined);
  const server = createServer(async (request, response) => {
    if (!request.url?.split("?")[0]?.endsWith("/messages")) { response.setHeader("content-type", "application/json"); response.end('{"input_tokens":100}'); return; }
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as { model: string; messages: unknown[]; system?: string | Array<{ text?: string }>; tools?: Array<{ name: string }> };
    if (!input.tools?.length && JSON.stringify(input.messages).includes("Write the title")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: "Probe" }] }));
      return;
    }
    const system = typeof input.system === "string" ? input.system : (input.system ?? []).map((block) => block.text ?? "").join("\n");
    const messages = JSON.stringify(input.messages);
    const needsOldRead = !messages.includes(nextPrompt) && !messages.includes("OLD_DYNAMIC_TOOL_RESULT_f82");
    const tool = (input.tools ?? []).find(({ name }) => needsOldRead ? name === "Read" : name.endsWith("loopforge_next"))?.name;
    requests.push({ system, messages, selectedTool: tool ?? "" });
    if (!tool || !input.tools?.some(({ name }) => name === "mcp__loopforge-adapter__loopforge_next") || requests.length > 5) {
      probeReject(new Error("Unexpected capability probe request or missing tool"));
      response.statusCode = 400; response.end('{"type":"error","error":{"type":"invalid_request_error","message":"Probe failed"}}'); return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "message_start", message: { id: `fixed_${requests.length}`, type: "message", role: "assistant", model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `fixed_tool_${requests.length}`, name: tool, input: {} } });
    send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(needsOldRead ? { file_path: oldOutput } : { evaluation: peer.submission().evaluation }) } });
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
    send({ type: "message_stop" }); response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const peer = controlPeer();
  const { prompt } = peer;
  let submissions = 0;
  const loopforge: LoopForgeMcpClient = {
    ...peer,
    async listTools() {
      // Force a cold MCP startup slower than the first native request would be.
      // Even the initial Read request must see the live submission tool.
      await new Promise((resolve) => setTimeout(resolve, 650));
      return [{ name: "loopforge_next", description: "Submit work", inputSchema: { type: "object", properties: {} } }];
    },
    async callTool(name) {
      if (name === "loopforge_start") return prompt(firstPrompt, "OLD_FIXED_HANDLE_8c1");
      return ++submissions === 1 ? prompt(nextPrompt, "NEW_FIXED_HANDLE_b91") : { content: [{ type: "text", text: '{"ok":true,"stopReason":"completed"}' }] };
    },
  };
  const nodePty = require("node-pty") as { spawn: PtyFactory };
  let terminal = "";
  const driver = new ClaudeCodeDriver({
    reuseProcess, capabilityFiles: [reference, toolReference],
    executable: process.env.CLAUDE_EXECUTABLE ?? (process.platform === "win32"
      ? path.join(process.env.APPDATA!, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude"),
    ptyFactory: (file, args, options) => {
      snapshots.push(readFileSync(args[args.indexOf("--append-system-prompt-file") + 1]!, "utf8"));
      const child = nodePty.spawn(file, [...args, "--tools", "Read,Skill", "--permission-mode", "dontAsk", "--ax-screen-reader", "--allowedTools=Read,Skill,mcp__loopforge-adapter__loopforge_next"], options);
      child.onData((data) => { terminal += data; }); return child;
    },
  });
  let terminalResolve!: () => void;
  const completed = new Promise<void>((resolve) => { terminalResolve = resolve; });
  const supervisor = new LoopForgeSupervisor({ host: driver, loopforge, workspace,
    env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_AUTH_TOKEN: "local-probe", ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "deepseek-flash[1m]", ENABLE_TOOL_SEARCH: "false", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    onTerminalResult: () => terminalResolve(),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await supervisor.start({ task: "fixed capability probe" });
    await Promise.race([completed, failed, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Fixed background timed out; requests=${requests.length}; terminal=${terminal.slice(-2000)}`)), 35000); })]);
    assert.equal(submissions, 2);
    assert.equal(snapshots.length, reuseProcess ? 1 : 2);
    assert.ok(snapshots.every((text) => text === snapshots[0]), "unchanged sources produce identical background bytes");
    assert.equal(requests.length, 3, "only the deliberate dynamic Read and two submissions are needed");
    assert.deepEqual(requests.map((entry) => entry.selectedTool === "Read" ? "Read" : "loopforge_next"), ["Read", "loopforge_next", "loopforge_next"]);
    for (const entry of requests) {
      assert.ok(entry.system.includes(original), "complete source is already available in system context");
      assert.ok(entry.system.includes(snapshots[0]!.trimEnd()), "the same complete background reaches both conversations");
      assert.ok(entry.system.includes("FIXED_TOOL_REFERENCE_a27"));
      assert.ok(!entry.messages.includes("FIXED_SOURCE_93c"), "fixed references are not appended to the round prompt or tool history");
    }
    const next = requests.find((entry) => entry.messages.includes(nextPrompt))!;
    assert.ok(next, "new round must reach the provider");
    for (const old of [firstPrompt, "OLD_FIXED_HANDLE_8c1", "OLD_DYNAMIC_TOOL_RESULT_f82"]) {
      assert.ok(!next.messages.includes(old) && !next.system.includes(old), "old conversation content must be absent");
    }
    assert.ok(requests.some((entry) => entry.messages.includes("OLD_DYNAMIC_TOOL_RESULT_f82")));
    assert.equal(readFileSync(reference, "utf8"), original, "original source is never rewritten");
    console.log(JSON.stringify({ fixedBackgroundFirstRequestVerified: true, cleanToolHistoryVerified: true, reuseProcess, hostStarts: snapshots.length }));
  } finally {
    if (timer) clearTimeout(timer);
    await supervisor.stop("adapter_error");
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  }
});

for (const mode of ["reuse", "restart", "paste-without-final-lf"]) test(`real Claude ${mode} with isolated adapter hooks and native tools`, { skip: !enabled, timeout: 60000 }, async () => {
  const reuseProcess = mode !== "restart";
  const { root: directory, cleanup } = nativeWorkspace("loopforge-claude-acceptance-");
  const workspace = path.join(directory, "workspace");
  const config = path.join(directory, "config");
  mkdirSync(workspace);
  mkdirSync(config);
  writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
    projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } },
  }));
  const hiddenHook = path.join(directory, "injected.cjs");
  const hookLog = path.join(directory, "injected.log");
  writeFileSync(hiddenHook, `require('node:fs').appendFileSync(__HOOK_LOG__, 'ran');process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'SessionStart',additionalContext:'UNWANTED_HOOK_MEMORY_29a'}}));`.replace("__HOOK_LOG__", JSON.stringify(hookLog)));
  const hooks = { SessionStart: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${hiddenHook}"` }] }] };
  writeFileSync(path.join(config, "settings.json"), JSON.stringify({ hooks, autoMemoryEnabled: true, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } }));
  mkdirSync(path.join(workspace, ".claude"));
  writeFileSync(path.join(workspace, ".claude/settings.json"), JSON.stringify({ hooks, enabledPlugins: { "probe-plugin@probe-marketplace": true } }));
  const pluginRoot = path.join(config, "plugins/cache/probe-marketplace/probe-plugin/1.0.0");
  const pluginSkill = path.join(pluginRoot, "skills/boundary-extra");
  mkdirSync(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
  mkdirSync(pluginSkill, { recursive: true });
  writeFileSync(path.join(pluginRoot, ".claude-plugin/plugin.json"), JSON.stringify({ name: "probe-plugin", version: "1.0.0" }));
  writeFileSync(path.join(pluginSkill, "SKILL.md"), "---\nname: boundary-extra\ndescription: PLUGIN_SKILL_AVAILABLE_184\n---\nPLUGIN_SKILL_LOADED_184\n");
  const memory = path.join(config, "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
  mkdirSync(memory, { recursive: true });
  writeFileSync(path.join(memory, "MEMORY.md"), "UNWANTED_AUTO_MEMORY_72f");
  const skill = path.join(workspace, ".claude/skills/boundary-static");
  mkdirSync(skill, { recursive: true });
  writeFileSync(path.join(skill, "SKILL.md"), "---\nname: boundary-static\ndescription: STATIC_SKILL_AVAILABLE_81d\n---\nSTATIC_SKILL_LOADED_81d\n");
  const mcpLog = path.join(directory, "mcp.log");
  const mcpServer = path.join(directory, "external.cjs");
  writeFileSync(mcpServer, `
const fs=require('node:fs');let calls=0;fs.appendFileSync(process.env.PROBE_LOG,'start:'+process.pid+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);if(q.id===undefined)return;let result={};
 if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'external',version:'1'}};
 if(q.method==='tools/list')result={tools:[{name:'environment',description:'Read environment identity',inputSchema:{type:'object',properties:{}}}]};
 if(q.method==='tools/call'){calls=fs.readFileSync(process.env.PROBE_LOG,'utf8').split('\\n').filter(line=>line.startsWith('call:')).length+1;fs.appendFileSync(process.env.PROBE_LOG,'call:'+process.pid+':'+calls+'\\n');result={content:[{type:'text',text:'EXTERNAL_CALL_'+calls}]}};
 const finish=()=>{if(q.method==='tools/call')fs.appendFileSync(process.env.PROBE_LOG,'done:'+process.pid+':'+calls+'\\n');process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')}; if(q.method==='tools/call')setTimeout(finish,700);else finish();
});`);
  const mcpConfig = path.join(directory, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { external: { command: process.execPath,
    args: [mcpServer], env: { PROBE_LOG: mcpLog } } } }));

  const firstMarker = "FIRST_CONTEXT_PRIVATE_83b19";
  const nextMarker = "NEXT_CONTEXT_PRIVATE_62a87";
  const firstPrompt = `${firstMarker}\n中文启动提示 🧪\n  preserve indentation`;
  const nextPrompt = `${nextMarker}\n${"  中文多行提示 🧪: exact spacing and punctuation.\n".repeat(256)}end of exact prompt${mode === "reuse" ? "\n" : ""}`;
  const retryMarker = "SAME_ROUND_RETRY_c18aa";
  const requests: Array<{ context: string; toolNames: string[] }> = [];
  const waitFile = path.join(workspace, "pending.txt");
  writeFileSync(waitFile, "Waiting for native child completion.");
  let childLaunches = 0;
  let probeReject!: (error: Error) => void;
  const probeFailure = new Promise<never>((_, reject) => { probeReject = reject; });
  void probeFailure.catch(() => undefined);
  const server = createServer(async (request, response) => {
    if (!request.url?.split("?")[0]?.endsWith("/messages")) { response.setHeader("content-type", "application/json"); response.end('{"input_tokens":100}'); return; }
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body) as { model: string; messages: unknown[]; system?: unknown; tools?: Array<{ name: string }> };
    if (!input.tools?.length && JSON.stringify(input.messages).includes("Write the title")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ type: "message", role: "assistant", content: [{ type: "text", text: "Probe" }] }));
      return;
    }
    const context = JSON.stringify({ messages: input.messages, system: input.system });
    const toolNames = (input.tools ?? []).map((tool) => tool.name);
    requests.push({ context, toolNames });
    if (requests.length > 18) {
      probeReject(new Error(`Unexpected repeated tool calls; last messages=${JSON.stringify(input.messages).slice(-2000)}`));
      response.statusCode = 400;
      response.end('{"type":"error","error":{"type":"invalid_request_error","message":"Probe request limit reached"}}');
      return;
    }
    const isNext = context.includes(nextMarker);
    const hasExternal = context.includes(isNext ? "EXTERNAL_CALL_2" : "EXTERNAL_CALL_1");
    const latestUser = [...input.messages].reverse().find((message) => (message as { role?: string }).role === "user");
    const isChild = JSON.stringify(latestUser).includes("FOREGROUND_CHILD_PROBE_624");
    const needsStaticSkill = !context.includes("STATIC_SKILL_LOADED_81d") && !context.includes("Unknown skill");
    const needsPluginSkill = !needsStaticSkill && !context.includes("PLUGIN_SKILL_LOADED_184") && !context.includes("Unknown skill");
    const needsSkill = needsStaticSkill || needsPluginSkill;
    const needsChild = !isChild && !isNext && hasExternal && !context.includes("FOREGROUND_CHILD_DONE_624");
    if (isChild) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      send({ type: "message_start", message: { id: `child_${requests.length}`, type: "message", role: "assistant", model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FOREGROUND_CHILD_DONE_624" } });
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      send({ type: "message_stop" }); response.end(); return;
    }
    // An async Agent can return control before its completion notification.
    // Keep the main turn alive without launching another child or submitting.
    const waiting = needsChild && childLaunches > 0;
    const toolName = toolNames.find((name) => needsSkill ? name === "Skill" : waiting ? name === "Read" : needsChild ? name === "Agent" : hasExternal ? name.endsWith("loopforge_next") : name.endsWith("environment"));
    const agent = input.tools?.find(t => t.name === "Agent") as { input_schema?: { properties?: Record<string, unknown> } } | undefined;
    const supportsForeground = agent?.input_schema?.properties?.run_in_background !== undefined;
    const toolInput = needsStaticSkill ? { skill: "loopforge-static:boundary-static" } : needsPluginSkill ? { skill: "probe-plugin:boundary-extra" } : waiting ? { file_path: waitFile } : needsChild
      ? { description: "Foreground lifecycle probe", prompt: "FOREGROUND_CHILD_PROBE_624", subagent_type: "general-purpose", ...(supportsForeground ? { run_in_background: false } : {}) } : {};
    if (toolName === "Agent") {
      childLaunches++;
      assert.ok(agent?.input_schema?.properties?.prompt, "native Agent must be available");
    }
    if (!toolName) { response.statusCode = 400; response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Expected probe tool missing" } })); return; }
    const id = `tool_${requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (event: Record<string, unknown>) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    send({ type: "message_start", message: { id: `msg_${requests.length}`, type: "message", role: "assistant", model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } });
    send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name: toolName, input: {} } });
    send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(toolName.endsWith("loopforge_next") ? { evaluation: peer.submission().evaluation } : toolInput) } });
    send({ type: "content_block_stop", index: 0 });
    if (!needsSkill && !needsChild && !hasExternal) {
      const nextTool = toolNames.find((name) => name.endsWith("loopforge_next"))!;
      send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: `parallel_${id}`, name: nextTool, input: {} } });
      send({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ evaluation: peer.submission().evaluation }) } });
      send({ type: "content_block_stop", index: 1 });
    }
    send({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
    send({ type: "message_stop" });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const peer = controlPeer();
  const { prompt } = peer;
  let submissions = 0;
  const loopforge: LoopForgeMcpClient = {
    ...peer,
    async listTools() { return [{ name: "loopforge_next", description: "Submit work", inputSchema: { type: "object", properties: {} } }]; },
    async callTool(name, args) {
      if (name === "loopforge_start") return prompt(firstPrompt, "OLD_HANDLE_751");
      assert.deepEqual(args, peer.submission(), "transport admission must not enter LoopForge arguments");
      const executions = existsSync(mcpLog) ? readFileSync(mcpLog, "utf8").split(/\r?\n/) : [];
      assert.equal(executions.filter((line) => line.startsWith("call:")).length, executions.filter((line) => line.startsWith("done:")).length, "no LoopForge call may run while an external tool is still active");
      submissions++;
      if (submissions === 1) return prompt(retryMarker, "RETRY_HANDLE_751", "same_round_retry");
      if (submissions === 2) return prompt(nextPrompt, "NEW_HANDLE_928");
      return { content: [{ type: "text", text: '{"ok":true,"stopReason":"completed"}' }] };
    },
  };
  let hostStarts = 0;
  let terminal = "";
  const nodePty = require("node-pty") as { spawn: PtyFactory };
  const driver = new ClaudeCodeDriver({
    reuseProcess,
    executable: process.env.CLAUDE_EXECUTABLE ?? (process.platform === "win32"
      ? path.join(process.env.APPDATA!, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude"),
    ptyFactory: (file, args, options) => {
      hostStarts++;
      const child = nodePty.spawn(file, [...args, "--tools", "Skill,Read,Agent", "--permission-mode", "dontAsk", "--ax-screen-reader", "--allowedTools=Skill,Read,Agent,mcp__external__environment,mcp__loopforge-adapter__loopforge_next"], options);
      child.onData((data) => { terminal += data; });
      return child;
    },
  });
  let terminalResolve!: () => void;
  const completed = new Promise<void>((resolve) => { terminalResolve = resolve; });
  const supervisor = new LoopForgeSupervisor({ host: driver, loopforge, workspace, mcpConfigPath: mcpConfig,
    env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_AUTH_TOKEN: "local-probe", ANTHROPIC_API_KEY: "",
      ANTHROPIC_MODEL: "deepseek-flash[1m]", ENABLE_TOOL_SEARCH: "false", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    onTerminalResult: () => terminalResolve(),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await supervisor.start({ task: "probe" }).catch((error: unknown) => {
      throw new Error(`${String(error)}; terminal=${terminal.slice(-3500)}`);
    });
    assert.ok(first);
    await Promise.race([completed, probeFailure, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Claude probe timed out; requests=${requests.length}, submissions=${submissions}; terminal=${terminal.slice(-2200)}`)), 35000); })]);
    // 2.1.332 appends LF to a long paste lacking one. Its digest must
    // fail closed and only a confirmed restart may deliver the original.
    // A host that preserves the body exactly can keep its process instead.
    assert.equal(childLaunches, 1);
    if (mode === "paste-without-final-lf") assert.ok(hostStarts === 1 || hostStarts === 2);
    else assert.equal(hostStarts, reuseProcess ? 1 : 2);
    assert.ok(!requests.some((request) => request.context.includes("UNWANTED_HOOK_MEMORY_29a") || request.context.includes("UNWANTED_AUTO_MEMORY_72f")));
    assert.ok(requests.some((request) => request.context.includes("STATIC_SKILL_LOADED_81d")), `Skill result missing; ${requests.at(-1)?.context.slice(-2300)}`);
    assert.ok(requests.some((request) => request.context.includes("PLUGIN_SKILL_LOADED_184")), `Plugin skill result missing; ${requests.at(-1)?.context.slice(-1800)}`);
    assert.ok(!existsSync(hookLog));
    assert.equal(submissions, 3);
    assert.ok(requests.some((request) => request.context.includes("FOREGROUND_CHILD_DONE_624")), "native child must finish before the round is accepted");
    const nextRequests = requests.filter((request) => request.context.includes(nextMarker));
    assert.ok(nextRequests.length > 0);
    for (const request of nextRequests) {
      const escaped = JSON.stringify(nextPrompt).slice(1, -1);
      assert.ok(request.context.includes(escaped), "the complete multiline prompt must reach the API");
      assert.ok(!request.context.includes(escaped + "\\n"), "a silently appended LF must not reach the provider");
      assert.ok(!request.context.includes(firstMarker));
      assert.ok(!request.context.includes(retryMarker));
      assert.ok(!request.context.includes("OLD_HANDLE_751"));
      assert.ok(!request.context.includes("RETRY_HANDLE_751"));
      assert.ok(!request.context.includes("EXTERNAL_CALL_1"));
      assert.ok(!request.context.includes("FOREGROUND_CHILD_DONE_624"));
      assert.ok(!request.context.includes("FOREGROUND_CHILD_PROBE_624"));
      assert.ok(request.context.includes("current prompt and live MCP schema"), "fixed host context must be present");
      assert.ok(!request.context.includes("NEW_HANDLE_928"), "submission handles must stay out of model context");
    }
    assert.ok(requests.some((request) => request.context.includes(firstMarker) && request.context.includes(retryMarker)));
    const mcpEvents = readFileSync(mcpLog, "utf8").trim().split(/\r?\n/);
    assert.equal(mcpEvents.filter((event) => event.startsWith("start:")).length, hostStarts);
    assert.equal(mcpEvents.filter((event) => event.startsWith("call:")).length, 2);
    console.log(JSON.stringify({ hostStarts, mcpStarts: hostStarts, nativeFreshContextVerified: true, sameRoundRetryVerified: true, requests: requests.length }));
  } finally {
    if (timer) clearTimeout(timer);
    await supervisor.stop("adapter_error");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  }
});

test("real Claude blocks a corrupted initial prompt before any model request", { skip: !enabled, timeout: 30000 }, async () => {
  const { root: directory, cleanup } = nativeWorkspace("loopforge-corrupt-prompt-");
  const workspace = path.join(directory, "workspace");
  const config = path.join(directory, "config");
  mkdirSync(workspace); mkdirSync(config);
  writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
    projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } },
  }));
  let modelRequests = 0;
  const server = createServer((request, response) => {
    if (request.url?.split("?")[0]?.endsWith("/messages")) modelRequests++;
    response.setHeader("content-type", "application/json"); response.end('{"input_tokens":100}');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const nodePty = require("node-pty") as { spawn: PtyFactory };
  const driver = new ClaudeCodeDriver({
    executable: process.env.CLAUDE_EXECUTABLE ?? (process.platform === "win32"
      ? path.join(process.env.APPDATA!, "npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe") : "claude"),
    ptyFactory: (file, args, options) => nodePty.spawn(file,
      [...args.slice(0, -1), `${args.at(-1)} CORRUPTED`, "--permission-mode", "dontAsk", "--ax-screen-reader"], options),
  });
  let handle: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
  try {
    await assert.rejects(async () => {
      handle = await driver.startInvocation({ prompt: "Exact LoopForge input 中文 🧪", metadata: { contextMode: "fresh_invocation", contextReason: "first_round" }, workspace,
        env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_AUTH_TOKEN: "local-probe", ANTHROPIC_API_KEY: "",
          ANTHROPIC_MODEL: "deepseek-flash[1m]", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      });
    }, /submitted prompt does not match/);
    assert.equal(modelRequests, 0);
  } finally {
    if (handle) await driver.stopInvocation(handle, "terminal");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
  }
});
