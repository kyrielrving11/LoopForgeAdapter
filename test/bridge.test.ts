import assert from "node:assert/strict";
import { test } from "node:test";
import { LoopForgeMcpBridge, type LoopForgeMcpClient } from "../src/mcp/bridge.js";

class FakeClient implements LoopForgeMcpClient {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  constructor(private readonly result: Record<string, unknown>) {}
  async listTools() {
    return [
      { name: "loopforge_start" },
      { name: "loopforge_next" },
      { name: "loopforge_status" },
    ];
  }
  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    return this.result;
  }
}

test("bridge filters only supervisor-owned tools from live schemas", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [] }));
  const tools = await bridge.listAgentTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["loopforge_next", "loopforge_status"]);
});

test("bridge returns same-round prompts to the current invocation", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({
    content: [
      { type: "text", text: "retry prompt" },
      { type: "text", text: JSON.stringify({ contextMode: "same_round_retry", contextReason: "same_check_rejection" }) },
    ],
  }));
  const decision = await bridge.callAgentTool("loopforge_next", {});
  assert.equal(decision.kind, "same_round_retry");
});

test("bridge explicitly routes same-invocation prompts back to the current session", async () => {
  const result = {
    content: [
      { type: "text", text: "next round L1 prompt" },
      { type: "text", text: JSON.stringify({
        contextMode: "same_invocation", contextReason: "agent_continuation", level: "l1",
      }) },
    ],
  };
  const bridge = new LoopForgeMcpBridge(new FakeClient(result));
  const decision = await bridge.callAgentTool("loopforge_next", { evaluation: { next_context: "same_invocation" } });
  assert.equal(decision.kind, "same_invocation");
  if (decision.kind === "same_invocation") {
    assert.equal(decision.classification.prompt, "next round L1 prompt");
    assert.equal(decision.result, result);
  }
});

test("bridge withholds fresh prompts as supervisor decisions", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({
    content: [
      { type: "text", text: "fresh prompt" },
      { type: "text", text: JSON.stringify({ contextMode: "fresh_invocation", contextReason: "round_boundary" }) },
    ],
  }));
  const decision = await bridge.callAgentTool("loopforge_next", {});
  assert.equal(decision.kind, "fresh_invocation");
  if (decision.kind === "fresh_invocation") assert.equal(decision.classification.prompt, "fresh prompt");
});

test("bridge routes a fresh prompt returned by operator assistance", async () => {
  const bridge = new LoopForgeMcpBridge({
    async listTools() { return []; },
    async callTool() {
      return {
        content: [
          { type: "text", text: "answered held prompt" },
          { type: "text", text: JSON.stringify({
            contextMode: "fresh_invocation", contextReason: "invocation_recovery", level: "l2",
          }) },
        ],
      };
    },
  });
  const decision = await bridge.callAgentTool("loopforge_operator_assist", { operation: "respond" });
  assert.equal(decision.kind, "fresh_invocation");
});

test("bridge rejects Agent calls to supervisor-owned lifecycle tools", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [] }));
  await assert.rejects(() => bridge.callAgentTool("loopforge_start", {}), /Supervisor-owned/);
});

test("bridge never infers a held refresh across sessions, rounds or missing handles", async () => {
  const submissionHandle = { sessionId: "s", roundId: "r", transactionId: "t" };
  for (const current of [undefined, {}, { ...submissionHandle, extra: "unknown" }, { ...submissionHandle, transactionId: "" },
    { ...submissionHandle, sessionId: "other" }, { ...submissionHandle, roundId: "next" }]) {
    const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [
      { type: "text", text: "fresh" },
      { type: "text", text: JSON.stringify({ ok: true, contextMode: "fresh_invocation",
        contextReason: "agent_requested", submissionHandle: current }) },
    ] }));
    const decision = await bridge.callAgentTool("loopforge_next", { submissionHandle });
    assert.equal(decision.kind, "fresh_invocation");
  }
});
