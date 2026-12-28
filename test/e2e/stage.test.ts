import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BridgeControlClient } from "../../src/mcp/control.js";
import { StagedSupervisor } from "../../experiments/stage.js";
import { client, ControlledHost, inspect, inspectRound, lifecycleE2eSkip, live, workspace } from "../fixtures/lifecycle.js";

test("a structured first request is atomic, and later scope changes preserve unclassified and persistent limits",
    { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID(), task = "Edit anonymous articles.";
  const rule = "Keep all companies anonymous.", body = "800 words for draft one. ".repeat(16);
  const first = rule + body + "Unscoped attribution ban.";
  const second = "1500 words for draft two.";
  try {
    for (const index of [1, 2]) {
      const host = new ControlledHost(), core = client(project);
      const id = "draft-" + index;
      const request = { sourceKey: { source: "editor", messageId: id, revision: "1" }, requestId: id,
        relation: { kind: "new" as const }, focusRequestIds: [id],
        ...(index === 1 ? { parts: [
          { id: "privacy", start: 0, end: rule.length, scope: "persistent" as const },
          { id: "length", start: rule.length, end: rule.length + body.length, scope: "request" as const },
        ] } : { inactiveRequestIds: ["draft-1"] }) };
      const run = new StagedSupervisor({ workspace: project, loopforge: core, host,
        stage: { index, count: 2, original: index === 1 ? first : second, request } });
      request.sourceKey.source = "post-construction mutation";
      try {
        if (index === 1) await run.start({ loopId, task });
        else await run.resume({ loopId, invocationLost: false });
        assert.equal(host.starts.length, 1);
        const prompt = host.starts[0]!.prompt;
        assert.equal(prompt.includes(task), index === 1);
        assert.match(prompt, /select=task/);
        for (const text of [rule, "Unscoped attribution ban."]) assert.ok(prompt.includes(text), text);
        assert.equal(prompt.includes(second), index === 2);
        assert.equal(prompt.includes(body), index === 1);
        const read = async (q: object) => {
          const result = await core.callTool("loopforge_status", { loopId, view: "inputs", ...q });
          return JSON.parse(result.content![0]!.text!);
        };
        const dir = await read({ select: "directory" });
        assert.equal(dir.items.length, index);
        assert.equal(dir.items[0].sourceKey.source, "editor");
        assert.equal(dir.items[0].origin, "operator");
        assert.doesNotMatch(JSON.stringify(dir), /800 words|1500 words|Unscoped attribution/);
        assert.equal((await read({ select: "initial" })).items[0].task, task);
        if (index === 2) {
          const original = (await read({ select: "read", refs: [dir.items[0].localRef], partId: "length" })).items[0];
          assert.equal(original.text, body);
          assert.equal(original.status, "inactive_request");
          assert.ok(dir.items[0].display.some((d: { form: string }) => d.form === "pointer"));
          const restored = await host.compact!();
          assert.match(restored, /Inactive and reference parts are for review only/);
          for (const original of [rule, "Unscoped attribution ban.", first, second, task]) {
            assert.ok(!restored.includes(original));
          }
          const full = await core.callTool("loopforge_status", { loopId, view: "current", select: "restore" });
          for (const text of [rule, "Unscoped attribution ban.", second]) assert.ok(JSON.stringify(full).includes(text));
        }
        const commit = await run.handleAgentToolCall("loopforge_next", { submissionHandle: await live(core, loopId),
          evaluation: { decision: index === 1 ? "continue" : "complete", memory_patch: {},
            ...(index === 1 && { next_context: "fresh_invocation" }) } });
        assert.equal(commit.kind, index === 1 ? "paused" : "terminal");
      } finally { await run.stop("adapter_error"); await core.close(); }
    }
  } finally { rmSync(path.dirname(project), { recursive: true, force: true }); }
});

test("an explicit answer channel allows a host to retire on an assistance pause without a staged submission",
    { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID(), host = new ControlledHost(), core = client(project);
  const original = "Wait for an operator decision.";
  const run = new StagedSupervisor({ workspace: project, loopforge: core, host, operatorAvailable: true, stage: { index: 1, count: 2, original } });
  try {
    const invocation = await run.start({ loopId, task: original });
    assert.ok(invocation);
    const event = { type: "turn_waiting", reason: "response_completed" } as const;
    invocation.isCurrentTurnEnd = candidate => candidate === event;
    assert.equal(await run.pause({ invocation, event }), undefined);
    const submissionHandle = await live(core, loopId);
    await run.handleAgentToolCall("loopforge_operator_assist", { submissionHandle, operation: "request",
      question: "Which fixture?", blocker: "The approved fixture is unknown." });
    assert.equal(run.awaitingOperator, true);
    assert.equal(await run.pause({ invocation, event: { ...event } }), undefined);
    assert.equal(host.stops.length, 0);
    const receipt = await run.pause({ invocation, event });
    assert.equal(JSON.parse(receipt!.content![0]!.text!).status, "paused");
    assert.equal(host.stops.length, 1);
    assert.equal(run.pausedAtSuccessor, false);
    const state = await inspect(project, loopId);
    const document = await inspectRound(project, loopId, 1);
    assert.equal(document.feedback, undefined);
    assert.equal(document.events.length, 1);
    assert.ok(document.events[0]?.operator_assistance_request);
    assert.equal(state.session.entry.loop_lineage.round_snapshot.phase, "prompted");
    assert.equal(state.session.entry.loop_lineage.status, "paused");
    assert.equal(state.session.entry.loop_lineage.current_round, 1);
  } finally {
    await run.stop("adapter_error");
    await core.close();
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("a stage requires its own sole request and only an exact held delivery can be retried",
    { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID();
  const original = "Review again.";
  const attempt = async (index: number, messageId: string, expected: "commit" | "reject" | "interrupt") => {
    const host = new ControlledHost(), core = client(project);
    const request = { sourceKey: { source: "editor", messageId, revision: "1" },
      requestId: messageId, relation: { kind: "new" as const } };
    const run = new StagedSupervisor({ workspace: project, loopforge: core, host,
      stage: { index, count: 2, original, request } });
    try {
      if (expected === "interrupt") host.beforeDelivery = () => { throw new Error("interrupted before activation"); };
      const launch = index === 1 ? run.start({ loopId, task: "Review both drafts." }) :
        run.resume({ loopId, invocationLost: false });
      if (expected !== "commit") {
        await assert.rejects(launch, expected === "reject" ? /opening request/i : /interrupted before activation/);
        assert.equal(host.starts.length, expected === "reject" ? 0 : 1);
        return;
      }
      assert.ok(await launch);
      const directory = await core.callTool("loopforge_status", { loopId, view: "inputs", select: "directory" });
      assert.deepEqual(JSON.parse(directory.content![0]!.text!).items.map((i: { requestId: string }) => i.requestId),
        ["first", "second"].slice(0, index));
      const result = await run.handleAgentToolCall("loopforge_next", { submissionHandle: await live(core, loopId),
        evaluation: { decision: index === 1 ? "continue" : "complete", memory_patch: {},
          ...(index === 1 && { next_context: "fresh_invocation" }) } });
      assert.equal(result.kind, index === 1 ? "paused" : "terminal");
    } finally { await run.stop("adapter_error"); await core.close(); }
  };
  try {
    await attempt(1, "first", "commit");
    await attempt(2, "first", "reject");
    await attempt(2, "second", "interrupt");
    await attempt(2, "third", "reject");
    await attempt(2, "second", "commit");
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2]);
  } finally { rmSync(path.dirname(project), { recursive: true, force: true }); }
});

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
      const routes: string[] = [];
      const run = new StagedSupervisor({ workspace: project, loopforge: core, host,
        onAudit: e => { if (e.type === "next_result" && e.route) routes.push(e.route); },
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
        if (index === 1 || index === 5) {
          const env = host.starts[0]!.bridge!.env;
          const bridge = new BridgeControlClient({ address: env.LOOPFORGE_ADAPTER_CONTROL_ENDPOINT!,
            token: env.LOOPFORGE_ADAPTER_CONTROL_TOKEN! });
          try {
            const schema = (await bridge.listTools()).find(t => t.name === "loopforge_next")!.inputSchema as {
              required: string[]; properties: { evaluation: { properties: { decision: { enum: string[] }; next_context?: unknown } } }
            };
            assert.ok(schema.required.includes("evaluation"));
            assert.ok(!("currentUserInstruction" in schema.properties || "recovery" in schema.properties));
            const fields = schema.properties.evaluation.properties;
            assert.deepEqual(fields.decision.enum, [index === 1 ? "continue" : "complete", "blocked"]);
            assert.equal("next_context" in fields, index === 1);
            assert.doesNotMatch(JSON.stringify(fields.next_context ?? {}), /same_invocation/);
            const catalog = await core.listTools();
            assert.match(JSON.stringify(catalog.find(t => t.name === "loopforge_next")!.inputSchema), /currentUserInstruction/);
          } finally { await bridge.close(); }
        }
        if (index < 5) {
          assert.equal((await submit({ decision: "complete", memory_patch: {} })).result.isError, true);
          const relay = await run.handleAgentToolCall("loopforge_next", { submissionHandle,
            currentUserInstruction: "Invent the next assignment.",
            evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
          assert.equal(relay.result.isError, true);
          assert.match(relay.result.content![0]!.text!, /currentUserInstruction/);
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
        assert.equal(commit.kind, index < 5 ? "paused" : "terminal");
        assert.equal(run.pausedAtSuccessor, index < 5);
        assert.deepEqual(routes, [index < 5 ? "stage_yield" : "terminal"]);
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
