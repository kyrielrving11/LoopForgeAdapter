import assert from "node:assert/strict";
import { test } from "node:test";
import { ClaudeExecutionBoundary } from "../src/hosts/claude-execution.js";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";
import { claudePromptHash } from "../src/hosts/claude-lifecycle.js";
import { StdioMcpClient } from "../src/mcp/stdio-client.js";

const tool = { tool_name: "mcp__lf__loopforge_next", tool_use_id: "a", session_id: "s", cwd: "/w" };
const before = { ...tool, hook_event_name: "PreToolUse" };
const after = { ...tool, hook_event_name: "PostToolUse" };
const texts = ["完整背景 🌱\r\n", '{"submissionHandle":"new"}'];
const content = texts.map(text => ({ type: "text", text }));
const digest = claudePromptHash(JSON.stringify(texts));

function admitted() {
  const execution = new ClaudeExecutionBoundary("lf");
  const token = execution.preTool(before).adapterAdmission as string;
  execution.begin("loopforge_next", token)();
  return execution;
}

test("only two exact native MCP text blocks yield a one-use receipt without forwarding payloads", () => {
  for (const tool_response of [content, { content }]) {
    const execution = admitted();
    const event = normalizeClaudeHookInput({ ...after, tool_response });
    assert.equal(event.resultDigest, digest);
    assert.ok(!JSON.stringify(event).includes("完整背景"));
    assert.ok(!JSON.stringify(event).includes("submissionHandle"));
    execution.observe(event);
    assert.equal(execution.takeRetainedPrompt(), digest);
    execution.observe(event);
    assert.equal(execution.takeRetainedPrompt(), undefined);
  }
  const altered = [{ type: "text", text: texts[0]!.trim() }, content[1]];
  assert.notEqual(normalizeClaudeHookInput({ ...after, tool_response: altered }).resultDigest, digest);
  for (const tool_response of [[], content.slice(0, 1), [...content, ...content], { content, isError: true },
    { content: [{ type: "image", text: "x" }, content[1]] }, { text: texts.join("") }]) {
    assert.equal(normalizeClaudeHookInput({ ...after, tool_response, resultDigest: digest }).resultDigest, undefined);
  }
});

test("unadmitted, failed, mismatched or late results cannot establish continuity", () => {
  const result = { ...after, resultDigest: digest };
  for (const change of [{ tool_name: "Read" }, { tool_use_id: "other" }, { agent_id: "child" },
    { hook_event_name: "PostToolUseFailure" }, { hook_event_name: "PermissionDenied" }]) {
    const execution = admitted();
    execution.observe({ ...result, ...change });
    assert.equal(execution.takeRetainedPrompt(), undefined);
  }
  const unadmitted = new ClaudeExecutionBoundary("lf");
  unadmitted.preTool(before);
  unadmitted.observe(result);
  assert.equal(unadmitted.takeRetainedPrompt(), undefined);

  const execution = admitted();
  execution.submitted("initial");
  execution.invalidateContext();
  execution.invalidateContext();
  execution.observe(result);
  assert.equal(execution.takeRetainedPrompt(), undefined);
  const other = admitted();
  other.observe(result);
  other.invalidateContext();
  assert.equal(other.takeRetainedPrompt(), undefined);
});

test("only an active peer with negotiated continuation receives private evidence on loopforge_next", async () => {
  const program = `
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, id, params } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize"
        ? { capabilities: {experimental: {"loopforge/context": {
            confirmation:process.argv[1] === "legacy" ? "host_control_v1" : "host_control_v2", continuation:process.argv[1]
          }}} }
        : method === "loopforge/host"
        ? { control: { phase: params.action === "release" ? "released" : "active",
            generation: 1, instance: { instanceId: "live" } } }
        : { content: [], observed: params.retainedPrompt ?? null, args: params.arguments };
      console.log(JSON.stringify({ jsonrpc:"2.0", id, result }));
    });
  `;
  for (const mode of ["plain", "legacy", "unknown", "native_receipt_v1"]) {
    const client = new StdioMcpClient({ command: process.execPath, args: ["-e", program, mode] });
    const check = async (name: string, expected: string | null) => {
      const args = { retainedPrompt: "model-input" };
      assert.deepEqual(await client.callTool(name, args, digest), { content: [], observed: expected, args });
    };
    try {
      if (mode === "legacy") {
        await assert.rejects(client.enableHosting(), /host control v2 required/);
        continue;
      }
      if (mode !== "plain") await client.enableHosting();
      await check("loopforge_next", null);
      if (mode === "plain") continue;
      await client.hostRequest({ action: "inspect" });
      await check("loopforge_next", null);
      await client.hostRequest({ action: "activate" });
      await check("loopforge_next", mode === "native_receipt_v1" ? digest : null);
      await check("loopforge_status", null);
      await check("loopforge_dream", null);
      await client.hostRequest({ action: "release" });
      await check("loopforge_next", null);
    } finally { await client.close(); }
  }
});
