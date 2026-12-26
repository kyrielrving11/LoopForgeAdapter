import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LoopForgeSupervisor } from "../../src/supervisor.js";
import { client, ControlledHost, inspect, lifecycleE2eSkip, live, workspace } from "../fixtures/lifecycle.js";

test("five cold project requests share one loop with distinct hosts and exactly one commit each",
    { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const marker = randomUUID();
  const ids = new Set<string>();
  try {
    for (let index = 1; index <= 5; index++) {
      const original = "Work item " + randomUUID();
      const host = new ControlledHost();
      const core = client(project);
      const run = new LoopForgeSupervisor({ workspace: project, loopforge: core, host,
        stage: { index, count: 5, original } });
      try {
        const h = index === 1 ? await run.start({ loopId, task: original }) :
          await run.resume({ loopId, invocationLost: false });
        assert.ok(h);
        assert.ok(!ids.has(h.sessionId));
        ids.add(h.sessionId);
        assert.ok(host.starts[0]!.prompt.includes(original), "new instruction not delivered");
        const submissionHandle = await live(core, loopId);
        const submit = (evaluation: object) => run.handleAgentToolCall("loopforge_next", { submissionHandle, evaluation });
        if (index < 5) {
          assert.equal((await submit({ decision: "complete", memory_patch: {} })).result.isError, true);
          assert.deepEqual(await live(core, loopId), submissionHandle);
        }
        if (index > 1) {
          const read = await run.handleAgentToolCall("loopforge_status", {
            loopId, view: "memory", section: "all" });
          assert.ok(JSON.stringify(read.result.content).includes(marker), "committed memory missing");
        }
        const commit = await submit({ decision: index < 5 ? "continue" : "complete",
          ...(index < 5 ? { next_context: "fresh_invocation" } : {}),
          memory_patch: index === 1 ? { upsert: [{ id: "marker", text: marker }] } : {} });
        assert.equal(commit.kind, index < 5 ? "stage_yield" : "terminal");
        assert.equal(run.stageYielded, index < 5);
        assert.equal(host.starts.length, 1);
        assert.equal(host.stops.length, 1);
      } finally {
        await run.stop("adapter_error");
        await core.close();
      }
    }
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2, 3, 4, 5]);
  } finally { rmSync(path.dirname(project), { recursive: true, force: true }); }
});
