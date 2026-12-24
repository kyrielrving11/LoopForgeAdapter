import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreCurrent } from "../src/mcp/restore.js";
import type { LoopForgeMcpClient } from "../src/mcp/bridge.js";

const handle = { sessionId: "s", roundId: "r", transactionId: "t" };
const loopId = "compact";
const current = { ok: true, loopId, version: 3, view: "current", purpose: "restore", event: "read",
  snapshotRef: "v", scope: "visible_branch", branchId: "root", gaps: [] };
const row = JSON.stringify({ heldId: "held", status: "running", observations: [],
  work: { acceptance: { constraints: ["Keep data"] }, deliveryRef: "plan", read: ["inputs"] } });
function client(change: object = {}): LoopForgeMcpClient {
  return {
    async listTools() { return [{ name: "loopforge_status", inputSchema: {
      properties: { view: { enum: ["handle", "current"] } } } }]; },
    async callTool(name, args) {
      assert.equal(name, "loopforge_status");
      assert.equal(args.loopId, loopId);
      const payload = args.view === "handle" ? { ok: true, loopId, status: "running", submissionHandle: handle } :
        args.cursor === undefined ? { ...current, nextCursor: "next", coverage: "partial",
          items: [{ fragment: { index: 0, offset: 0, json: row.slice(0, 13), final: false } }] } :
        { ...current, coverage: "complete",
          items: [{ fragment: { index: 0, offset: 13, json: row.slice(13), final: true } }], ...change };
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
