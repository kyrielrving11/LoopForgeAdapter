import assert from "node:assert/strict";
import { test } from "node:test";
import { held, transition } from "./fixtures/transition.js";
import { LoopForgeMcpBridge, type LoopForgeMcpClient } from "../src/mcp/bridge.js";

class FakeClient implements LoopForgeMcpClient {
  readonly calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  constructor(private readonly result: Record<string, unknown>) {}
  async listTools() {
    return [
      { name: "loopforge_start" },
      { name: "loopforge_operator_assist" },
      { name: "loopforge_unknown" },
      { name: "loopforge_next" },
      { name: "loopforge_status" },
    ];
  }
  async callTool(name: string, args: Record<string, unknown>) {
    this.calls.push({ name, args });
    return this.result;
  }
}

test("bridge exposes only available work tools from live schemas", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [] }));
  const tools = await bridge.listAgentTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["loopforge_next", "loopforge_status"]);
});

test("the bridge verifies retry, same-invocation and fresh transitions against the submitted work", async () => {
  const call = (metadata: object, input: object) =>
    new LoopForgeMcpBridge(new FakeClient({ content: [
      { type: "text", text: "work" }, { type: "text", text: JSON.stringify(metadata) },
    ] })).callAgentTool("loopforge_next", { ...input });
  for (const mode of ["same_round_retry", "same_invocation", "fresh_invocation"] as const) {
    const metadata = transition(mode);
    const args = { submissionHandle: held, evaluation: mode === "same_round_retry" ?
      { decision: "complete" } : { decision: "continue", next_context: mode } };
    const decision = await call(metadata, args);
    assert.equal(decision.kind, mode === "fresh_invocation" ? mode : "forward");
    if (decision.kind === "forward") assert.deepEqual(decision.handle, metadata.submissionHandle);
    if (decision.kind === "fresh_invocation") {
      assert.equal(decision.cause, "successor");
      assert.deepEqual(decision.previous, held);
    }
    if ("classification" in decision) assert.equal(decision.classification?.prompt, "work");
    assert.equal((await call(metadata, {})).kind, "invalid");
    assert.equal((await call(metadata, { ...args, evaluation: { decision: "blocked", blocker: "wait" } })).kind, "invalid");
    const opposite = mode === "same_invocation" ? "fresh_invocation" : "same_invocation";
    assert.equal((await call(metadata, { ...args, evaluation: { decision: "continue", next_context: opposite } })).kind, "invalid");
    const changes = mode === "same_round_retry" ? [{ transaction_id: "committed" }, { rejection_check: undefined }]
      : [{ context: { requested: opposite, status: "prepared" } }, { context: { requested: mode, status: "pending" } }];
    for (const change of [{ round_id: "other" }, { record: "rollback_directive" }, { disposition: "stopped" }, ...changes]) {
      const submission_receipt = { ...metadata.submission_receipt, ...change };
      assert.equal((await call({ ...metadata, submission_receipt }, args)).kind, "invalid");
    }
    const submissionHandle = { ...metadata.submissionHandle, roundId: mode === "same_round_retry" ? "other" : held.roundId };
    assert.equal((await call({ ...metadata, submissionHandle }, args)).kind, "invalid");
  }
  const redo = { ...transition("fresh_invocation"), contextReason: "recovery_redo", submission_receipt: undefined,
    recovery: { target_checkpoint_id: "ck-1", redo_round: 2, restore: { status: "verified" } } };
  const recover = { submissionHandle: held, recovery: { target_checkpoint_id: "ck-1" } };
  assert.equal((await call(redo, recover)).kind, "fresh_invocation");
  assert.equal((await call(redo, { submissionHandle: held, evaluation: {} })).kind, "invalid");
  for (const change of [{ target_checkpoint_id: "ck-2" }, { redo_round: 1 }, { restore: { status: "pending" } }])
    assert.equal((await call({ ...redo, recovery: { ...redo.recovery, ...change } }, recover)).kind, "invalid");
});

test("live completion and blocked stops must match the submitted decision and committed attempt", async () => {
  for (const decision of ["complete", "blocked"]) {
    const stopReason = decision === "complete" ? "completed" : "blocked";
    const receipt = { round_id: held.roundId, transaction_id: held.transactionId, decision,
      record: "committed", entered_history: true, disposition: "stopped", loop_stop_reason: stopReason };
    const call = async (change: object) => {
      const text = JSON.stringify({ ok: true, stopReason, sessionStatus: "stopped", sessionId: held.sessionId,
        submission_receipt: receipt, ...change });
      const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [{ type: "text", text }] }));
      const evaluation = decision === "complete" ? { decision } : { decision, blocker: "input unavailable" };
      return (await bridge.callAgentTool("loopforge_next", { submissionHandle: held, evaluation })).kind;
    };
    assert.equal(await call({}), "terminal");
    for (const change of [{ submission_receipt: undefined }, { sessionId: "other" },
      { stopReason: decision === "complete" ? "blocked" : "completed" },
      ...[{ transaction_id: "other" }, { round_id: "other" }, { disposition: "accepted" },
        { decision: "continue" }, { loop_stop_reason: "cancelled" }, { entered_history: false }]
        .map(fields => ({ submission_receipt: { ...receipt, ...fields } }))])
      assert.equal(await call(change), "invalid", JSON.stringify(change));
  }
});

test("only a matching held update can refresh an invocation, even when the attempt began cold", async () => {
  const handle = { sessionId: "s", roundId: "r", transactionId: "before" };
  const current = { ...handle, transactionId: "after" };
  const call = (name: string, args: object, metadata: object) =>
    new LoopForgeMcpBridge(new FakeClient({ content: [
      { type: "text", text: "held" },
      { type: "text", text: JSON.stringify({ ok: true, contextMode: "fresh_invocation",
        contextReason: "agent_requested", level: "l2", submissionHandle: current,
        ...(name === "loopforge_dream" ? { dream: { applied: true, delivery: "full" } } : {}),
        ...(name === "loopforge_next" ? { incoming: { status: "stored", localRef: "u1" }, inputDelivery: "prepared" } : {}),
        ...metadata }) },
    ] }), true).callAgentTool(name, { submissionHandle: handle, ...args });
  for (const [name, args] of [["loopforge_operator_assist", { operation: "respond" }],
    ["loopforge_dream", {}], ["loopforge_next", { currentUserInstruction: "edit" }]] as const) {
    assert.equal((await call(name, args, {})).kind, "forward");
    for (const change of [{ submissionHandle: undefined }, { submissionHandle: handle },
      { submissionHandle: { ...current, sessionId: "other" } },
      { submissionHandle: { ...current, roundId: "other" } }, { submission_receipt: { disposition: "accepted" } },
      { contextReason: "enforcement_retry" }])
      assert.equal((await call(name, args, change)).kind, "invalid");
  }
  assert.equal((await call("loopforge_next", { evaluation: {} }, {})).kind, "invalid");
  for (const change of [{ incoming: undefined }, { incoming: { status: "not_received" } },
    { incoming: { status: "stored" } }, { inputDelivery: "none" }, { dream: { applied: true, delivery: "full" } }])
    assert.equal((await call("loopforge_next", { currentUserInstruction: "edit" }, change)).kind, "invalid");
  assert.equal((await call("loopforge_dream", {}, { dream: { applied: true, delivery: "effect" } })).kind, "invalid");
});

test("bridge rejects Agent calls to supervisor-owned lifecycle tools", async () => {
  const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [] }));
  for (const name of ["loopforge_start", "loopforge_pause", "loopforge_resume", "loopforge_stop", "loopforge_unknown"])
    await assert.rejects(bridge.callAgentTool(name, {}), /unavailable/);
});

test("a host without an answer channel cannot issue an assistance request or answer", async () => {
  const client = new FakeClient({ content: [] });
  const unattended = new LoopForgeMcpBridge(client);
  const interactive = new LoopForgeMcpBridge(client, true);
  const name = "loopforge_operator_assist";
  assert.ok((await interactive.listAgentTools()).some(t => t.name === name));
  assert.ok(!(await unattended.listAgentTools()).some(t => t.name === name));
  for (const operation of ["request", "respond"])
    await assert.rejects(unattended.callAgentTool(name, { operation }), /unavailable/);
  assert.deepEqual(client.calls, []);
  await interactive.callAgentTool(name, { operation: "request" });
  assert.equal(client.calls.length, 1);
});

test("a prompt without a transition receipt cannot launch a different invocation", async () => {
  const submissionHandle = { sessionId: "s", roundId: "r", transactionId: "t" };
  for (const current of [undefined, {}, { ...submissionHandle, extra: "unknown" }, { ...submissionHandle, transactionId: "" },
    { ...submissionHandle, sessionId: "other" }, { ...submissionHandle, roundId: "next" }]) {
    const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [
      { type: "text", text: "fresh" },
      { type: "text", text: JSON.stringify({ ok: true, contextMode: "fresh_invocation",
        contextReason: "agent_requested", submissionHandle: current }) },
    ] }));
    const decision = await bridge.callAgentTool("loopforge_next", { submissionHandle });
    assert.equal(decision.kind, "invalid");
  }
});

test("a receipt-only Dream cannot change the host's active round", async () => {
  const submissionHandle = { sessionId: "s", roundId: "r", transactionId: "t" };
  for (const h of [{ ...submissionHandle, roundId: "other" }, { ...submissionHandle, sessionId: "other" }]) {
    const result = { content: [{ type: "text", text: JSON.stringify({ ok: true, submissionHandle: h,
      dream: { applied: true, delivery: "effect" } }) }] };
    const bridge = new LoopForgeMcpBridge(new FakeClient(result));
    assert.equal((await bridge.callAgentTool("loopforge_dream", { submissionHandle })).kind, "invalid");
  }
});

test("a no-op keeps the handle and a write rotates it", async () => {
  const submissionHandle = { sessionId: "s", roundId: "r", transactionId: "t" };
  const rotated = { ...submissionHandle, transactionId: "new" };
  const call = (dream: object, handle: typeof submissionHandle) => {
    const text = JSON.stringify({ ok: true, submissionHandle: handle, dream });
    const bridge = new LoopForgeMcpBridge(new FakeClient({ content: [{ type: "text", text }] }));
    return bridge.callAgentTool("loopforge_dream", { submissionHandle });
  };
  const noop = { applied: false, reason: "no_effect" };
  const applied = { applied: true, delivery: "effect" };
  assert.equal((await call(noop, submissionHandle)).kind, "forward");
  assert.equal((await call(noop, rotated)).kind, "invalid");
  assert.equal((await call({ ...noop, delivery: "full" }, submissionHandle)).kind, "invalid");
  assert.equal((await call(applied, submissionHandle)).kind, "invalid");
  const updated = await call(applied, rotated);
  assert.equal(updated.kind, "forward");
  assert.deepEqual(updated.handle, rotated);
});
