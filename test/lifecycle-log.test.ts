import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LifecycleLog } from "../src/lifecycle-log.js";

test("host and supervisor share one observation clock without exporting bodies or raw session IDs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lf-audit-"));
  const file = path.join(dir, "events.jsonl");
  try {
    const log = new LifecycleLog(file);
    const invocation = { pid: 8, sessionId: "private-session" };
    log.audit({ type: "loopforge_request", tool: "loopforge_start", invocationLost: false, claudeResumeUsed: false });
    log.host({ type: "started", ...invocation }, invocation);
    log.host({ type: "output", data: "private output" }, invocation);
    log.host({ type: "diagnostic", message: "private diagnostic" }, invocation);
    log.host({ type: "compact", phase: "prepared", sequence: 1, contextUtf8Bytes: 125 }, invocation);
    log.host({ type: "turn_waiting", reason: "response_completed" }, invocation);
    log.host({ type: "background_task", change: "notification", pending: 0 }, invocation);
    log.stop("unfinished_turn", "paused");
    const raw = readFileSync(file, "utf8");
    assert.doesNotMatch(raw, /private/);
    const records = raw.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(records.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(new Set(records.map(e => e.run)).size, 1);
    assert.ok(records.every((e,i) => e.elapsedMs >= (i ? records[i-1].elapsedMs : 0)));
    assert.deepEqual([records[3].phase, records[3].contextUtf8Bytes, records[3].sequence], ["prepared",125,1]);
    assert.equal(records[3].sessionHash, records[1].sessionHash);
    assert.deepEqual([records[5].change, records[5].pending], ["notification", 0]);
    assert.equal(records[6].outcome, "paused");
    const broken = new LifecycleLog(dir);
    assert.doesNotThrow(() => broken.host({ type: "started", ...invocation }, invocation));
    assert.doesNotThrow(() => broken.stop("host_exit", "unconfirmed"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
