import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptsStageSubmission, runStage, validateStage } from "../experiments/stage.js";

const first = { index: 1, count: 5, original: "initial request" };
const last = { ...first, index: 5 };
test("staged runs check the launch mode and never guess a missing request", () => {
  validateStage(first, true);
  validateStage(last, false);
  assert.throws(() => validateStage(first, false));
  assert.throws(() => validateStage(last, true));
  for (const invalid of [{ count: 0 }, { index: 6 }, { index: 2.5 }, { original: " " }])
    assert.throws(() => validateStage({ ...first, ...invalid }, invalid.index === undefined));
});
test("a real blocker remains reportable and a scheduled handoff must leave the next session fresh", () => {
  const advance = Object.freeze({ decision: "continue", next_context: "fresh_invocation" });
  assert.ok(acceptsStageSubmission(first, advance));
  assert.ok(!acceptsStageSubmission(first, { ...advance, next_context: "same_invocation" }));
  assert.ok(!acceptsStageSubmission(first, { decision: "complete" }));
  assert.ok(!acceptsStageSubmission(last, advance));
  assert.ok(acceptsStageSubmission(last, { decision: "complete" }));
  assert.ok(!acceptsStageSubmission(last, { decision: "complete", next_context: "fresh_invocation" }));
  assert.ok(!acceptsStageSubmission(first, { decision: "blocked", next_context: "fresh_invocation" }));
  for (const s of [first, last]) {
    assert.ok(acceptsStageSubmission(s, { decision: "blocked" }));
    assert.ok(!acceptsStageSubmission(s, undefined));
  }
});

test("the isolated CLI runner refuses conflicting session or launch modes before starting a host", async () => {
  await assert.rejects(runStage(["resume", "--loop-id", "work", "--invocation-lost"], last), /clean staged/);
  await assert.rejects(runStage(["resume", "--loop-id", "work", "--claude-session-id", "old"], last), /clean staged/);
  await assert.rejects(runStage(["start", "--task", "task"], last), /launch mode/);
});
