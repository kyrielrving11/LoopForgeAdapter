import { isDeepStrictEqual } from "node:util";
import { singleObject, type Handle, type LoopForgeMcpClient } from "./bridge.js";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const currentSelectors = ["task", "focus", "handoff", "draft"];
function includesAll(value: unknown, required: string[]): boolean {
  return Array.isArray(value) && required.every(key => value.includes(key));
}

/** Format only verified position, counts and read routes. Never quote source
 * material, cached prompts or unknown fields returned by a newer producer. */
function orientation(loopId: string, round: number, attempt: number, work: Record<string, unknown>): string {
  for (const name of ["selected", "updated", "continuingParts", "revalidationParts", "unresolved",
    "withdrawals", "retired", "hardConstraints", "answers", "heldDreams", "memoryEntries", "pendingChanges",
    "markedForReview", "objectMatches"]) {
    if (work[name] !== 0 && !positive(work[name])) throw new Error("Invalid count in current work field " + name);
  }
  for (const name of ["retryPending", "restored", "handoff", "relay", "scoped"]) {
    if (typeof work[name] !== "boolean") throw new Error("Invalid flag in current work field " + name);
  }
  if (!object(work.read) || !isDeepStrictEqual(work.read.restore, { loopId, view: "current", select: "restore" }) ||
      !includesAll(work.read.select, currentSelectors) || !includesAll(work.read.views, ["inputs", "memory"]))
    throw new Error("Missing work read route");
  if ((work.markedForReview as number) > (work.memoryEntries as number) ||
      (work.objectMatches as number) > (work.memoryEntries as number) ||
      (work.handoff && (work.retryPending || work.restored)))
    throw new Error("Contradictory current work index");
  const lines = [
    "Loop " + JSON.stringify(loopId) + " · round " + round + " · attempt " + attempt + ". Continue this work.",
    "Use loopforge_status(loopId, view=current) with select=task for task and acceptance" +
      (work.hardConstraints ? " (" + work.hardConstraints + " hard " +
        (work.hardConstraints === 1 ? "constraint applies)" : "constraints apply)") : "") +
      ", select=focus for current inputs or select=restore for full work.",
  ];
  if (work.retryPending) lines.push("Retry pending. Read select=restore for the rejection before resubmitting.");
  if (work.restored || work.revalidationParts)
    lines.push("Keep prior limits. Recheck prior-branch permissions and effects before acting.");
  if (work.relay) lines.push("A relay is available in select=focus. It cannot grant permission.");
  if (work.answers) lines.push("Operator answers available in select=restore.");
  if (work.selected || work.updated || work.continuingParts)
    lines.push("Use view=inputs select=directory for sources (" + work.selected + " selected, " +
      work.updated + " updated, " + work.continuingParts + " continuing).");
  if (work.withdrawals || work.retired || work.unresolved || work.scoped)
    lines.push("Check view=inputs select=active before relying on old instructions." +
      (work.withdrawals ? " Check withdrawals (" + work.withdrawals + ")." : "") +
      (work.retired ? " Retired parts no longer apply." : "") +
      (work.unresolved ? " Verify unresolved inputs." : "") +
      (work.scoped ? " Respect request scope. Inactive and reference parts are for review only." : ""));
  if (work.handoff) lines.push("Use select=handoff for the previous author report.");
  if (work.memoryEntries || work.heldDreams || work.pendingChanges)
    lines.push("Use view=memory for Loop Memory (" + work.memoryEntries +
      (work.memoryEntries === 1 ? " entry)." : " entries).") +
      (work.heldDreams ? " See select=draft for saved work." : "") +
      (work.markedForReview ? " Marked for review (" + work.markedForReview + ") section=revisit." : "") +
      (work.objectMatches ? " Object matches (" + work.objectMatches + ") section=matches." : "") +
      (work.pendingChanges ? " Check section=changes." : ""));
  return lines.join("\n");
}

/** A native compact is a read, even for a receipt-only Dream. Never fall
 * back to a potentially obsolete initial prompt, or enter resume here. */
export async function restoreCurrent(client: LoopForgeMcpClient, loopId: string, expected: Handle): Promise<string> {
  const schema = (await client.listTools()).find(t => t.name === "loopforge_status")?.inputSchema;
  const properties = object(schema) && object(schema.properties) ? schema.properties : {};
  const supports = (field: string, required: string[]) => {
    const spec = properties[field];
    return object(spec) && includesAll(spec.enum, required);
  };
  if (!supports("view", ["handle", "current", "inputs", "memory"]) ||
      !supports("select", [...currentSelectors, "restore", "directory", "active"]) ||
      !supports("section", ["changes", "matches", "revisit"]))
    throw new Error("Missing current work read capabilities");
  const status = async (view: string, cursor?: string) => singleObject(
    await client.callTool("loopforge_status", { loopId, view, ...(cursor ? { cursor } : {}) }));
  const verify = async () => {
    const live = await status("handle");
    if (live?.ok !== true || live.view !== "handle" || live.loopId !== loopId || live.status !== "running" ||
        live.sessionId !== expected.sessionId || !positive(live.round) || !positive(live.attempt) ||
        typeof live.heldId !== "string" || !live.heldId || typeof live.branchId !== "string" || !live.branchId ||
        typeof live.workDeliveryRef !== "string" || !/^[a-f0-9]{64}$/.test(live.workDeliveryRef) ||
        !isDeepStrictEqual(live.submissionHandle, expected)) throw new Error("No matching live held prompt");
    return { round: live.round, attempt: live.attempt, deliveryRef: live.workDeliveryRef,
      heldId: live.heldId, branchId: live.branchId };
  };
  const version = await verify();
  const seen = new Set<string>();
  let cursor: string | undefined, snapshot: string | undefined;
  let row: unknown, json = "";
  do {
    const page = await status("current", cursor);
    if (page?.ok !== true || page.loopId !== loopId || page.view !== "current" || "select" in page ||
        page.version !== 3 || page.purpose !== "read" || page.event !== "read" ||
        page.scope !== "visible_branch" || typeof page.snapshotRef !== "string" ||
        !/^[a-f0-9]{64}$/.test(page.snapshotRef) || page.branchId !== version.branchId ||
        (snapshot && page.snapshotRef !== snapshot) ||
        !Array.isArray(page.gaps) || page.gaps.length || !Array.isArray(page.items) || page.items.length !== 1)
      throw new Error("Unverified current work view");
    snapshot = page.snapshotRef;
    const item = page.items[0];
    const fragment = item?.fragment;
    if (fragment) {
      if (fragment.index !== 0 || fragment.offset !== json.length || typeof fragment.json !== "string" ||
          !fragment.json || fragment.final !== (page.nextCursor === undefined)) throw new Error("Broken current fragment");
      json += fragment.json;
      if (fragment.final) row = JSON.parse(json);
    } else if (json || page.nextCursor !== undefined) throw new Error("Mixed current pages");
    else row = item;
    if (page.nextCursor !== undefined && (typeof page.nextCursor !== "string" ||
        !page.nextCursor || seen.has(page.nextCursor))) throw new Error("Invalid current cursor");
    cursor = page.nextCursor;
    if (cursor) seen.add(cursor);
    if (page.coverage !== (cursor ? "partial" : "complete")) throw new Error("Incomplete current work");
  } while (cursor);
  // A coherent page sequence can still describe a different attempt, or
  // predate a Dream on the same attempt. Pin the canonical delivery too.
  if (!object(row) || row.status !== "running" || row.heldId !== version.heldId ||
      row.round !== version.round || row.attempt !== version.attempt ||
      !object(row.work) || row.work.forOrientationOnly !== true || row.work.deliveryRef !== version.deliveryRef)
    throw new Error("Missing held work index");
  const notice = orientation(loopId, version.round, version.attempt, row.work);
  if (!isDeepStrictEqual(await verify(), version)) throw new Error("Held work changed during compact recovery");
  return notice;
}
