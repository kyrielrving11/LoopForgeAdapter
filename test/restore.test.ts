import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreCurrent } from "../src/mcp/restore.js";
import type { LoopForgeMcpClient } from "../src/mcp/bridge.js";

const handle = { sessionId: "s", roundId: "r", transactionId: "t" };
const loopId = "compact";
const current = { ok: true, loopId, version: 3, view: "current", select: "restore", purpose: "restore", event: "read",
  snapshotRef: "v", scope: "visible_branch", branchId: "root", gaps: [] };
const plan = "a".repeat(64);
const live = { ok: true, loopId, view: "handle", round: 2, attempt: 1, status: "running",
  workDeliveryRef: plan, submissionHandle: handle };
const work = { acceptance: { task: "Review", hard_constraints: ["Keep data"], success_criteria: [] },
  deliveryRef: plan, memory: "0 entries", unresolvedInputs: [], withdrawals: [], read: ["inputs"] };
const held = { heldId: "held", round: 2, attempt: 1, status: "running", observations: [],
  active: [], retired: [], unresolved: [], work };
const row = JSON.stringify(held);
function client(change: object = {}, replacement?: object, finalHandle = {}): LoopForgeMcpClient {
  let checked = false;
  return {
    async listTools() { return [{ name: "loopforge_status", inputSchema: {
      properties: { view: { enum: ["handle", "current"] } } } }]; },
    async callTool(name, args) {
      assert.equal(name, "loopforge_status");
      assert.equal(args.loopId, loopId);
      const payload = args.view === "handle" ? { ...live, ...(checked ? finalHandle : {}) } :
        replacement ? { ...current, coverage: "complete", items: [replacement] } :
        args.cursor === undefined ? { ...current, nextCursor: "next", coverage: "partial",
          items: [{ fragment: { index: 0, offset: 0, json: row.slice(0, 13), final: false } }] } :
        { ...current, coverage: "complete",
          items: [{ fragment: { index: 0, offset: 13, json: row.slice(13), final: true } }], ...change };
      if (args.view === "handle") checked = true;
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    },
  };
}

test("compact reads a contiguous current snapshot, rejects wrong views, gaps and switched versions", async () => {
  assert.match(await restoreCurrent(client(), loopId, handle), /Keep data/);
  for (const change of [{ view: "session" }, { snapshotRef: "other" }, { branchId: "other" },
    { coverage: "partial" }, { gaps: ["unknown"] }, { nextCursor: "next" },
    { items: [{ fragment: { index: 0, offset: 12, json: row.slice(13), final: true } }] }])
    await assert.rejects(restoreCurrent(client(change), loopId, handle));
});

test("compact explains inactive, unresolved and prior-branch inputs only when applicable", async () => {
  const plain = await restoreCurrent(client(), loopId, handle);
  assert.doesNotMatch(plain, /review only|prior-branch|Verify unresolved/);
  const restored = await restoreCurrent(client({}, {
    ...held, active: [{ localRef: "a", text: "earlier draft", scope: "request", inactiveBy: "b" }],
    priorBranch: [{ localRef: "p", text: "prior limit", requiresRevalidation: true }],
    unresolved: ["c"], work: { ...work, unresolvedInputs: [{ localRef: "c", original: "uncertain" }] },
  }), loopId, handle);
  for (const word of ["review only", "prior-branch", "Verify unresolved", "earlier draft", "prior limit", "uncertain"])
    assert.ok(restored.includes(word));
});

test("compact binds the complete row to the live work on both sides of the read", async () => {
  for (const replacement of [
    { ...held, round: 3 }, { ...held, attempt: 2 }, { ...held, active: undefined },
    { ...held, work: { ...work, deliveryRef: "b".repeat(64) } },
    { ...held, work: { ...work, forOrientationOnly: true } },
    { ...held, work: { ...work, acceptance: null } },
    { ...held, work: { ...work, withdrawals: undefined } },
    { ...held, work: { ...work, memory: undefined } },
    { ...held, priorBranch: [{ localRef: "old", text: "prior" }] },
    { ...held, unresolved: ["missing"] },
    { ...held, unresolved: ["a"], work: { ...work, unresolvedInputs: [{ localRef: "b", original: "extra" }] } },
  ]) await assert.rejects(restoreCurrent(client({}, replacement), loopId, handle));
  for (const final of [{ workDeliveryRef: "b".repeat(64) }, { workDeliveryRef: null },
    { attempt: 2 }, { round: 3 }, { view: "session" }])
    await assert.rejects(restoreCurrent(client({}, undefined, final), loopId, handle));
});
