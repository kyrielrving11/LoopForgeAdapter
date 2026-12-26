import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptsStageSubmission, validateStage } from "../src/stage.js";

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
  for (const s of [first, last]) {
    assert.ok(acceptsStageSubmission(s, { decision: "blocked" }));
    assert.ok(!acceptsStageSubmission(s, undefined));
  }
});
