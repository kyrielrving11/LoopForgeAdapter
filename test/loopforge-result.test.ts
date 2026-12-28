import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyLoopForgeNextResult } from "../src/mcp/loopforge-result.js";

function result(metadata: Record<string, unknown>) {
  return {
    content: [
      { type: "text", text: "A LoopForge prompt" },
      { type: "text", text: JSON.stringify(metadata) },
    ],
  };
}

test("classifies prompt metadata without scanning prompt prose", () => {
  const classified = classifyLoopForgeNextResult(result({
    contextMode: "same_round_retry",
    contextReason: "enforcement_retry",
    submissionHandle: "h-1",
  }));
  assert.equal(classified.kind, "prompt");
  if (classified.kind === "prompt") {
    assert.equal(classified.metadata.contextMode, "same_round_retry");
    assert.equal(classified.prompt, "A LoopForge prompt");
  }
});

test("preserves fresh invocation as a structured boundary", () => {
  const classified = classifyLoopForgeNextResult(result({
    contextMode: "fresh_invocation",
    contextReason: "agent_requested",
    submissionHandle: "h-2",
  }));
  assert.equal(classified.kind, "prompt");
  if (classified.kind === "prompt") assert.equal(classified.metadata.contextMode, "fresh_invocation");
});

test("classifies same invocation with the LoopForge L1 prompt level", () => {
  const classified = classifyLoopForgeNextResult(result({
    contextMode: "same_invocation",
    contextReason: "agent_continuation",
    level: "l1",
  }));
  assert.equal(classified.kind, "prompt");
  if (classified.kind === "prompt") {
    assert.equal(classified.metadata.contextMode, "same_invocation");
    assert.equal(classified.metadata.level, "l1");
  }
  assert.equal(classifyLoopForgeNextResult(result({
    contextMode: "same_invocation", contextReason: "agent_continuation", level: "l2",
  })).kind, "invalid");
});

test("preserves LoopForge submission handles as opaque structured metadata", () => {
  const submissionHandle = { sessionId: "session-1", roundId: "round-1", transactionId: "tx-1" };
  const classified = classifyLoopForgeNextResult(result({
    contextMode: "fresh_invocation",
    contextReason: "first_round",
    submissionHandle,
  }));
  assert.equal(classified.kind, "prompt");
  if (classified.kind === "prompt") assert.deepEqual(classified.metadata.submissionHandle, submissionHandle);
});

test("rejects prompt results without legal metadata", () => {
  const classified = classifyLoopForgeNextResult({ content: [{ type: "text", text: "prompt" }] });
  assert.equal(classified.kind, "invalid");
});

test("keeps errors and terminal results distinct", () => {
  assert.equal(classifyLoopForgeNextResult({ isError: true,
    content: [{ type: "text", text: "held" }, { type: "text", text: "{}" }] }).kind, "invalid");
  assert.equal(classifyLoopForgeNextResult({ isError: true, content: [{ type: "text", text: "error" }] }).kind, "error");
  assert.equal(classifyLoopForgeNextResult({ content: [{ type: "text", text: JSON.stringify({ ok: true, stopReason: "completed" }) }] }).kind, "terminal");
});

test("a structured resume refusal never becomes a successful terminal handoff", () => {
  for (const payload of [
    { ok: true, submissionError: { code: "lease_conflict" }, prompt: null },
    { ok: false, error: { code: "lease_conflict" } },
  ]) {
    const response = { content: [{ type: "text", text: JSON.stringify(payload) }] };
    const classified = classifyLoopForgeNextResult(response);
    assert.equal(classified.kind, "error");
    assert.equal(classified.code, "lease_conflict");
  }
});

test("only an explicit stop or inactive session can end a host invocation", () => {
  const block = (body: unknown) => ({ type: "text", text: JSON.stringify(body) });
  for (const content of [[], [block({})], [block({ ok: true, sessionStatus: "running" })],
    [block({ ok: true, sessionStatus: "paused", stopReason: "completed" })],
    [block({ ok: true, sessionStatus: "stopped", stopReason: "paused" })],
    [block({ ok: true, sessionStatus: "stalled", stopReason: "paused" })],
    [block("work"), block({ ok: true, sessionStatus: "paused", contextMode: "fresh_invocation", contextReason: "first_round" })],
    [block({ ok: true, stopReason: "unknown" })], [block({ ok: true, prompt: null })],
    [block({ ok: true, stopReason: "completed", sessionStatus: "running" })],
    [block({ ok: true, dream: { applied: true } })],
    [block("work"), block({ ok: false, contextMode: "fresh_invocation", contextReason: "first_round" })],
    [block("work"), block({ contextMode: "same_invocation", contextReason: "continue" }), block({})]]) {
    assert.equal(classifyLoopForgeNextResult({ content }).kind, "invalid", JSON.stringify(content));
  }
  assert.equal(classifyLoopForgeNextResult({ content: [block({ ok: true, sessionStatus: "stopped" })] }).kind, "terminal");
  for (const status of ["paused", "stalled"]) {
    for (const body of [{ sessionStatus: status }, { stopReason: status }, { sessionStatus: status, stopReason: status }]) {
      const result = classifyLoopForgeNextResult({ content: [block({ ok: true, ...body })] });
      assert.equal(result.kind, "inactive");
      assert.equal(result.status, status);
    }
  }
});

test("the mode, reason and level must describe one legal LoopForge boundary", () => {
  const cases = [
    ["fresh_invocation", "l2", ["first_round", "agent_requested", "recovery_redo", "invocation_recovery"]],
    ["same_invocation", "l1", ["agent_continuation"]],
    ["same_round_retry", "l0", ["enforcement_retry"]],
  ] as const;
  for (const [contextMode, level, allowed] of cases) {
    for (const contextReason of [...cases.flatMap(c => [...c[2]]), "unknown", "round_boundary"]) {
      const valid = allowed.some(reason => reason === contextReason);
      assert.equal(classifyLoopForgeNextResult(result({ contextMode, contextReason, level })).kind,
        valid ? "prompt" : "invalid");
    }
  }
});
