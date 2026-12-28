import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreCurrent } from "../src/mcp/restore.js";
import type { LoopForgeMcpClient } from "../src/mcp/bridge.js";

const handle = { sessionId: "s", roundId: "r", transactionId: "t" };
const loopId = "compact";
const current = { ok: true, loopId, version: 3, view: "current", purpose: "read", event: "read",
  snapshotRef: "1".repeat(64), scope: "visible_branch", branchId: "root", gaps: [] };
const plan = "a".repeat(64);
const live = { ok: true, loopId, view: "handle", round: 2, attempt: 1, status: "running",
  sessionId: handle.sessionId, heldId: "held", branchId: current.branchId,
  workDeliveryRef: plan, submissionHandle: handle };
const work = { forOrientationOnly: true, deliveryRef: plan,
  selected: 0, updated: 0, continuingParts: 1, revalidationParts: 0, hardConstraints: 1,
  withdrawals: 0, unresolved: 0, retired: 0, scoped: false, relay: false, answers: 0, handoff: false,
  retryPending: false, restored: false, heldDreams: 1, memoryEntries: 2, pendingChanges: 0, markedForReview: 0, objectMatches: 0,
  read: { restore: { loopId, view: "current", select: "restore" },
      select: ["task", "focus", "handoff", "draft"], views: ["inputs", "memory", "history"] } };
const held = { heldId: live.heldId, round: 2, attempt: 1, status: "running", work };
const row = JSON.stringify(held);
function client(change: object = {}, replacement?: object, finalHandle = {}): LoopForgeMcpClient {
  let checked = false;
  return {
    async listTools() { return [{ name: "loopforge_status", inputSchema: {
      properties: {
        view: { enum: ["handle", "current", "inputs", "memory"] },
        select: { enum: ["task", "focus", "draft", "handoff", "restore", "directory", "active"] },
        section: { enum: ["revisit", "matches", "changes"] },
      } } }]; },
    async callTool(name, args) {
      assert.equal(name, "loopforge_status");
      assert.equal(args.loopId, loopId);
      assert.equal(args.select, undefined);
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
  const notice = await restoreCurrent(client(), loopId, handle);
  assert.match(notice, /round 2 · attempt 1/);
  assert.match(notice, /select=task/);
  assert.match(notice, /select=draft/);
  assert.match(notice, /select=restore/);
  for (const change of [{ view: "session" }, { snapshotRef: "2".repeat(64) }, { branchId: "other" },
    { select: "restore" }, { purpose: "restore" }, { select: "focus" },
    { coverage: "partial" }, { gaps: ["unknown"] }, { nextCursor: "next" },
    { items: [{ fragment: { index: 0, offset: 12, json: row.slice(13), final: true } }] }])
    await assert.rejects(restoreCurrent(client(change), loopId, handle));
});

test("compact whitelists notices and read routes without copying any source body", async () => {
  const plain = await restoreCurrent(client(), loopId, handle);
  assert.doesNotMatch(plain, /review only|prior-branch|Verify unresolved|withdrawals|Retry pending|answers/);
  const privateText = "DO_NOT_FORWARD".repeat(10_000);
  const notice = await restoreCurrent(client({}, {
    ...held, active: [{ text: privateText }], observations: [privateText],
    work: { ...work, acceptance: { task: privateText }, memory: privateText, unknown: privateText,
      revalidationParts: 1, unresolved: 1, withdrawals: 1, retired: 1, scoped: true,
      answers: 1, relay: true, handoff: true, markedForReview: 1, objectMatches: 2, pendingChanges: 1 },
  }), loopId, handle);
  for (const word of ["review only", "prior-branch", "Verify unresolved", "withdrawals (1)",
    "Operator answers", "relay", "select=handoff", "section=revisit", "section=matches", "section=changes"])
    assert.ok(notice.includes(word));
  assert.doesNotMatch(notice, /DO_NOT_FORWARD|transactionId|snapshotRef|deliveryRef/);
  assert.ok(Buffer.byteLength(notice) < 1300);
  const retry = await restoreCurrent(client({}, { ...held, work: { ...work, retryPending: true } }), loopId, handle);
  assert.match(retry, /Retry pending/);
  assert.doesNotMatch(retry, /select=handoff/);
});

test("compact binds the work index to the live version before and after reading", async () => {
  for (const replacement of [
    { ...held, round: 3 }, { ...held, attempt: 2 }, { ...held, heldId: "another" },
    { ...held, work: { ...work, deliveryRef: "b".repeat(64) } },
    { ...held, work: { ...work, forOrientationOnly: false } },
    { ...held, work: { ...work, read: null } },
    { ...held, work: { ...work, withdrawals: undefined } },
    { ...held, work: { ...work, memoryEntries: -1 } },
    { ...held, work: { ...work, objectMatches: 3 } },
    { ...held, work: { ...work, markedForReview: -1 } },
    { ...held, work: { ...work, retryPending: true, handoff: true } },
    { ...held, work: { ...work, read: { ...work.read, select: ["focus"] } } },
    { ...held, work: { ...work, hardConstraints: "malformed" } },
    { ...held, work: { ...work, restored: 0 } },
  ]) await assert.rejects(restoreCurrent(client({}, replacement), loopId, handle));
  for (const final of [{ workDeliveryRef: "b".repeat(64) }, { workDeliveryRef: null },
    { attempt: 2 }, { round: 3 }, { view: "session" }, { branchId: "other" },
    { heldId: "new" }, { sessionId: "another" }])
    await assert.rejects(restoreCurrent(client({}, undefined, final), loopId, handle));
});
