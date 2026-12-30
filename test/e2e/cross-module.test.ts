import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { AGENT_TOOLS, LoopForgeMcpBridge } from "../../src/mcp/bridge.js";
import { BridgeControlClient, bridgeResultForAgent } from "../../src/mcp/control.js";
import { classifyLoopForgeNextResult } from "../../src/mcp/loopforge-result.js";
import type { TrustedRequest } from "../../src/request-boundary.js";
import { LoopForgeSupervisor } from "../../src/supervisor.js";
import { client, ControlledHost, inspect, inspectRound, lifecycleE2eSkip, live, workspace } from "../fixtures/lifecycle.js";

const options = { skip: lifecycleE2eSkip };
const key = (messageId: string) => ({ source: "desk", messageId, revision: "1" });
const requirement = "Deduplicate both import paths and retain legacy batches.";
const permission = "ALLOW_STAGING_ONCE";
const revoke = "WITHDRAW_STAGING_ONLY";
const order: TrustedRequest = {
  sourceKey: key("U17"), requestId: "job-1", original: requirement + permission,
  relation: { kind: "new" }, parts: [
    { id: "local", start: 0, end: requirement.length },
    { id: "send", start: requirement.length, end: requirement.length + permission.length },
  ],
};
const withdrawal: TrustedRequest = {
  sourceKey: key("U18"), requestId: order.requestId, original: revoke,
  relation: { kind: "withdraw", target: order.sourceKey, range: { partIds: ["send"] } },
};
const trace: TrustedRequest = {
  sourceKey: key("trace"), requestId: order.requestId, original: "TRACE_18",
  relation: { kind: "supplement", target: order.sourceKey },
};

function setup(onAudit?: (event: Record<string, unknown>) => void, operatorAvailable = false) {
  const project = workspace(), loopId = randomUUID(), core = client(project), host = new ControlledHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge: core, workspace: project, trustedRequests: true, operatorAvailable,
    ...(onAudit ? { onAudit } : {}) });
  const read = async (view: string, params = {}) => {
    const reply = await core.callTool("loopforge_status", { loopId, view, ...params });
    const page = JSON.parse(reply.content![0]!.text!);
    assert.equal(page.ok, true, JSON.stringify(page.error));
    assert.equal(page.view, view);
    return page.items;
  };
  const act = async (name: string, args = {}) =>
    supervisor.handleAgentToolCall("loopforge_" + name, args);
  const dream = async (memory_patch: object) => {
    const result = await act("dream", { delivery: "effect", memory_patch });
    const receipt = JSON.parse(result.result.content![0]!.text!);
    assert.equal(receipt.dream?.applied, true, JSON.stringify(receipt.error));
    return receipt;
  };
  const close = async () => {
    await supervisor.stop().catch(() => undefined);
    await core.close();
    rmSync(path.dirname(project), { recursive: true, force: true });
  };
  return { project, loopId, host, core, supervisor, read, act, dream, close };
}

test("adapter guides and architecture use the live hosted catalog and selectors", options, async () => {
  const { core, close } = setup();
  try {
    await core.enableHosting();
    const catalog = await core.listTools();
    const all = new Set(catalog.map(tool => tool.name));
    const agent = await new LoopForgeMcpBridge(core, true).listAgentTools();
    assert.deepEqual(new Set(agent.map(tool => tool.name)), new Set(AGENT_TOOLS));
    const status = agent.find(tool => tool.name === "loopforge_status")!;
    const schema = status.inputSchema as { properties: Record<string, { enum: string[] }> };
    for (const file of ["README.md", "docs/USER-GUIDE.md", "docs/USER-GUIDE.zh-CN.md",
      "docs/ARCHITECTURE.md", "docs/HOST-INTEGRATION.md"]) {
      const text = readFileSync(file, "utf8");
      const names = new Set(text.match(/\bloopforge_[a-z_]+\b/g));
      if (file === "README.md" || file.startsWith("docs/USER-GUIDE"))
        for (const tool of agent) assert.ok(names.has(tool.name), file + " omits " + tool.name);
      for (const name of names) assert.ok(all.has(name), file + " names unavailable tool " + name);
      for (const [, key, value] of text.matchAll(/\b(view|select|section|topic)"?\s*[:=]\s*"?([a-z_]+)\b/g))
        assert.ok(schema.properties[key!]!.enum.includes(value!), file + " has invalid " + key + " " + value);
    }
  } finally { await close(); }
});

test("the README and both user guides provide executable hosted status examples", options, async () => {
  const { supervisor, loopId, core, act, read, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Verify the documented reads." }, order);
    const before = await live(core, loopId);
    const [{ localRef }] = await read("inputs", { select: "directory" });
    assert.ok(localRef);
    for (const file of ["README.md", "docs/USER-GUIDE.md", "docs/USER-GUIDE.zh-CN.md"]) {
      const examples = readFileSync(file, "utf8").matchAll(/\x60(\{"(?:view|select|topic|section|memoryIds|search)"[^\x60\n]*\})\x60/g);
      let checked = 0;
      for (const [, example] of examples) {
        const args = JSON.parse(example!.replaceAll("<localRef>", localRef));
        const decision = await act("status", args);
        assert.equal(decision.kind, "deliver");
        const reply = JSON.parse(bridgeResultForAgent(decision)!.content![0]!.text!);
        assert.equal(reply.ok, true, file + " " + example);
        if (args.select === "read") assert.equal(reply.items[0].original, order.original);
        if (args.topic) assert.equal(reply.topic, args.topic);
        checked++;
      }
      assert.ok(checked, file + " needs a working status example");
    }
    assert.deepEqual(await live(core, loopId), before);
  } finally { await close(); }
});

test("a trusted opening and later revisions leave round length and conversation choice to the model", options, async () => {
  const events: Array<Record<string, unknown>> = [];
  const { supervisor, host, loopId, core, read, act, close, project } = setup(e => events.push(e));
  const task = "Review all the material for publication.";
  try {
    const first = structuredClone(order);
    const original = first.original;
    const pending = supervisor.start({ loopId, task }, first);
    first.original = "Changed after submission";
    await pending;
    const opening = host.starts[0]!;
    assert.ok(opening.prompt.includes(task) && opening.prompt.includes(requirement));
    assert.doesNotMatch(opening.bridge!.instructions ?? "", /External request|One work round covers/);
    const env = opening.bridge!.env;
    const bridge = new BridgeControlClient({ address: env.LOOPFORGE_ADAPTER_CONTROL_ENDPOINT!,
      token: env.LOOPFORGE_ADAPTER_CONTROL_TOKEN! });
    try {
      const tools = await bridge.listTools();
      assert.deepEqual(tools.map(t => t.name).sort(),
        ["loopforge_checkpoint", "loopforge_dream", "loopforge_next", "loopforge_status"]);
      const status = JSON.stringify(tools.find(t => t.name === "loopforge_status")!.inputSchema);
      assert.doesNotMatch(status, /"audit"|"explain"|"delivery"/);
      assert.match(status, /"timeline"/);
      assert.doesNotMatch(opening.prompt, /loopforge_operator_assist|0 entries|0 omitted/);
      const fields = JSON.stringify(tools.find(t => t.name === "loopforge_next")?.inputSchema);
      for (const key of ["recovery", "currentUserInstruction", "complete", "same_invocation", "fresh_invocation"])
        assert.ok(fields.includes(key), key);
    } finally { await bridge.close(); }

    const directory = await read("inputs", { select: "directory" });
    assert.equal(directory.length, 1);
    assert.equal(directory[0].origin, "operator");
    assert.equal((await read("inputs", { select: "read", refs: [directory[0].localRef] }))[0].original, original);
    assert.equal((await read("inputs", { select: "initial" }))[0].task, task);
    const declared = (await read("current", { select: "task" }))[0].task;
    assert.equal(declared.initial.task, task);
    assert.equal(declared.requirements[0].localRef, directory[0].localRef);
    const prior = await live(core, loopId);
    await assert.rejects(act("operator_assist", { operation: "request", question: "Wait?", blocker: "No channel." }), /unavailable/);
    for (const view of ["audit", "explain"])
      await assert.rejects(supervisor.handleAgentToolCall("loopforge_status", { view }), /standalone LoopForge/);
    const help = await supervisor.handleAgentToolCall("loopforge_status", { view: "help", topic: "memory" });
    assert.match(JSON.stringify(help.result.content), /section=changes and sourceRef/);
    assert.doesNotMatch(JSON.stringify(help.result.content), /watch/);
    assert.deepEqual(await live(core, loopId), prior);
    assert.ok(events.some(e => e.view === "help"));
    assert.doesNotMatch(JSON.stringify(events), /original|topic|publication/);

    assert.equal((await supervisor.receiveRequest(trace, 1)).incoming.status, "stored");
    assert.equal((await supervisor.receiveRequest(withdrawal, 2)).incoming.status, "stored");
    const revised = (await read("current", { select: "task" }))[0].task;
    assert.notEqual(revised.revision, declared.revision);
    assert.equal(revised.withdrawn.length, 1);
    assert.equal((await read("inputs", { select: "directory" })).length, 3);
    assert.deepEqual((await inspect(project, loopId)).rounds, []);
    for (const [next_context, kind] of [["same_invocation", "deliver"], ["fresh_invocation", "handoff"]]) {
      assert.equal((await act("next", { evaluation: { decision: "continue", next_context } })).kind, kind);
    }
    const timeline = await read("history", { select: "timeline", start: 2, end: 2 });
    assert.deepEqual(timeline.map((item: { round: number }) => item.round), [2]);
    assert.equal((await act("next", { evaluation: { decision: "complete" } })).kind, "terminal");
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2, 3]);
    assert.equal(host.starts.length, 2);
  } finally { await close(); }
});

test("an invalid trusted opening cannot fall through to the ordinary relay or launch a host", options, async () => {
  const { supervisor, host, loopId, close } = setup();
  try {
    await assert.rejects(supervisor.start({ loopId, task: "Review", currentUserInstruction: "override" }, order),
      /single trusted/);
    await assert.rejects(supervisor.start({ loopId, task: "Review" }, withdrawal));
    assert.equal(host.starts.length, 0);
    assert.ok(await supervisor.start({ loopId, task: "Review" }, order));
    assert.equal(host.starts.length, 1);
  } finally { await close(); }
});

test("only a matching committed receipt can authorize a scheduler or a successor host", options, async () => {
  const project = workspace(), loopId = randomUUID(), core = client(project), host = new ControlledHost();
  const requested: number[] = [];
  const supervisor = new LoopForgeSupervisor({ host, loopforge: core, workspace: project,
    pauseBeforeSuccessor(round) { requested.push(round); return false; } });
  try {
    await supervisor.start({ loopId, task: "Review the publication." });
    const advance = async () => supervisor.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
    assert.equal((await advance()).kind, "handoff");
    assert.deepEqual(requested, [2]);
    const call = core.callTool.bind(core);
    core.callTool = async (name, args, retained) => {
      const result = await call(name, args, retained);
      if (name === "loopforge_next") {
        const meta = result.content![1]!;
        const data = JSON.parse(meta.text!);
        data.submission_receipt.transaction_id = "unrelated";
        meta.text = JSON.stringify(data);
      }
      return result;
    };
    await assert.rejects(advance(), /Unconfirmed successor/);
    assert.equal(supervisor.pausedAtSuccessor, false);
    assert.equal(supervisor.activeInvocation, undefined);
    assert.deepEqual(requested, [2]);
    assert.equal(host.starts.length, 2);
    assert.equal(host.stops.length, 2);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2]);
  } finally {
    try { await supervisor.stop("adapter_error"); }
    finally {
      await core.close();
      rmSync(path.dirname(project), { recursive: true, force: true });
    }
  }
});

test("a scheduler failure parks a confirmed successor without reporting successful transfer", options, async () => {
  const project = workspace(), loopId = randomUUID(), core = client(project), host = new ControlledHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge: core, workspace: project,
    pauseBeforeSuccessor() { throw new Error("Scheduler unavailable"); } });
  try {
    await supervisor.start({ loopId, task: "Review the introduction." });
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } }),
      /Scheduler unavailable/);
    assert.equal(supervisor.pausedAtSuccessor, false);
    assert.equal(supervisor.activeInvocation, undefined);
    assert.equal(host.starts.length, 1);
    assert.equal(host.stops.length, 1);
    const state = await inspect(project, loopId);
    assert.deepEqual(state.rounds, [1]);
    assert.equal(state.session.entry.loop_lineage.status, "paused");
    assert.equal(state.session.entry.loop_lineage.current_round, 2);
  } finally {
    try { await supervisor.stop("adapter_error"); }
    finally {
      await core.close();
      rmSync(path.dirname(project), { recursive: true, force: true });
    }
  }
});

test("hosted Dream binds once, refuses injected handles and never rebases queued writes", options, async () => {
  const { supervisor, core, loopId, read, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Keep one note" });
    const definition = (await core.listTools()).find(t => t.name === "loopforge_dream")!;
    assert.deepEqual(Object.keys((definition.inputSchema as { properties: object }).properties).sort(), ["delivery", "memory_patch"]);
    const before = await live(core, loopId);
    const note = (text: string) => ({ memory_patch: { upsert: [{ id: "note", text }] } });
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_dream", {
      ...note("injected"), submissionHandle: before,
    }), /Omit submissionHandle/);
    assert.deepEqual(await live(core, loopId), before);
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_status", { loopId, view: "current" }), /Omit loopId/);
    const current = await supervisor.handleAgentToolCall("loopforge_status", { view: "current" });
    assert.equal(current.kind, "deliver");
    for (const name of ["loopforge_next", "loopforge_checkpoint"]) {
      await assert.rejects(supervisor.handleAgentToolCall(name, { submissionHandle: before }), /Omit submissionHandle/);
    }
    const first = note("first");
    const one = supervisor.handleAgentToolCall("loopforge_dream", first);
    first.memory_patch.upsert[0]!.text = "mutated";
    const two = supervisor.handleAgentToolCall("loopforge_dream", note("late"));
    const submit = supervisor.handleAgentToolCall("loopforge_next", { evaluation: { decision: "complete" } });
    const save = supervisor.handleAgentToolCall("loopforge_checkpoint", {});
    const [accepted] = await Promise.all([one, ...[two, submit, save].map(p => assert.rejects(p, /Held work changed/))]);
    assert.equal(JSON.parse(accepted.result.content![0]!.text!).dream.applied, true);
    const saved = JSON.stringify(await read("memory", { memoryIds: ["note"] }));
    assert.match(saved, /first/);
    assert.doesNotMatch(saved, /injected|mutated|"late"/);
  } finally { await close(); }
});

test("a hosted author can save plain text and use the suggested reads verbatim", options, async () => {
  const { supervisor, loopId, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Keep a note" });
    const call = async (tool: string, input: Record<string, unknown>) => {
      const decision = await act(tool, input);
      assert.equal(decision.kind, "deliver");
      const result = bridgeResultForAgent(decision)!;
      assert.ok(!result.isError);
      return JSON.parse(result.content![0]!.text!);
    };
    const receipt = await call("dream", { memory_patch: { upsert: [{ text: "Plain note" }] } });
    const [id] = receipt.dream.memory.upserted;
    assert.ok(id);
    assert.doesNotMatch(JSON.stringify(receipt), /sessionId|submissionHandle|stateHash/);
    const directory = await call("status", { view: "memory" });
    assert.deepEqual(directory.readCurrentExample, { view: "memory", memoryIds: [id] });
    assert.match(JSON.stringify(await call("status", directory.readCurrentExample)), /Plain note/);
    const current = await call("status", {});
    assert.equal(current.view, "current");
    assert.equal((await call("status", current.items[0].work.read.details)).select, "details");
    assert.equal((await call("status", { select: "details" })).view, "current");
    const help = await call("status", { topic: "memory" });
    assert.doesNotMatch(JSON.stringify(help.guide), /loopId/);
    await call("dream", { memory_patch: { revisit: [{ id, op: "mark" }] } });
    const marks = await call("status", { section: "revisit" });
    assert.equal(marks.items.length, 1);
    assert.deepEqual(marks, await call("status", { view: "memory", section: "revisit" }));
  } finally { await close(); }
});

test("a mismatched stop receipt cannot end a live host, and saved history reconciles it once", options, async () => {
  const { supervisor, loopId, act, core, project, close } = setup();
  const actual = core.callTool.bind(core);
  let submissions = 0;
  try {
    await supervisor.start({ loopId, task: "Reconcile a lost completion receipt." });
    core.callTool = async (...args) => {
      const result = await actual(...args);
      if (args[0] === "loopforge_next") {
        submissions++;
        const block = result.content![0]!;
        const body = JSON.parse(block.text!);
        body.submission_receipt.transaction_id = "stale-transaction";
        block.text = JSON.stringify(body);
      }
      return result;
    };
    const response = await act("next", { evaluation: { decision: "complete" } });
    assert.equal(response.kind, "deliver");
    const visible = bridgeResultForAgent(response)!;
    assert.equal(visible.isError, true);
    assert.equal(JSON.parse(visible.content![0]!.text!).error.code, "outcome_unknown");
    assert.ok(supervisor.activeInvocation);
    const status = await act("status", { view: "session" });
    assert.equal(status.kind, "deliver");
    const session = bridgeResultForAgent(status)!;
    const saved = JSON.parse(session.content![0]!.text!);
    assert.equal(saved.status, "stopped");
    assert.equal(saved.last_submission.decision, "complete");
    assert.equal(saved.last_submission.entered_history, true);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
    assert.equal(submissions, 1);
  } finally { await close(); }
});

test("a fragmented focus preserves instruction content and all suggested reads work without private IDs", options, async () => {
  const { supervisor, loopId, act, core, close } = setup();
  const relay = '请核对 🧭 "loopId"\n'.repeat(6000);
  try {
    await supervisor.start({ loopId, task: "Review the relay" });
    const anchor = await live(core, loopId);
    for (const evaluation of [{ decision: "complete" }, { decision: "blocked", blocker: "Missing input" }]) {
      await assert.rejects(act("next", { evaluation, currentUserInstruction: "Review new instructions" }),
        /currentUserInstruction alone/);
      assert.deepEqual(await live(core, loopId), anchor);
    }
    const intake = await act("next", { currentUserInstruction: relay });
    assert.equal(intake.kind, "deliver");
    const { incoming } = JSON.parse(bridgeResultForAgent(intake)!.content!.at(-1)!.text!);
    assert.equal(incoming.status, "stored");
    const before = await live(core, loopId);
    const read = async (args: object) => {
      const response = await act("status", args);
      assert.equal(response.kind, "deliver");
      const result = bridgeResultForAgent(response)!;
      assert.ok(!result.isError);
      return JSON.parse(result.content![0]!.text!);
    };
    const fragmented = async (query: object) => {
      let cursor: string | undefined, json = "", pages = 0;
      do {
        const page = await read({ ...query, ...(cursor && { cursor }) });
        const { fragment } = page.items[0];
        assert.equal(fragment.offset, json.length);
        json += fragment.json;
        cursor = page.nextCursor;
        assert.equal(fragment.final, !cursor);
        pages++;
      } while (cursor);
      assert.ok(pages > 1);
      return JSON.parse(json);
    };
    const row = await fragmented({ view: "current", select: "focus" });
    assert.equal(row.heldId, undefined);
    // The focus is a display projection. Only inputs promises original whitespace.
    assert.ok(row.work.instruction.text === relay.trim());
    const directory = await read({ view: "inputs", select: "directory" });
    // The initial task can have the same origin. Match the exact accepted event.
    const { localRef } = directory.items.find((item: { localRef: string }) => item.localRef === incoming.localRef);
    const input = await fragmented({ view: "inputs", select: "read", refs: [localRef] });
    assert.ok(input.original === relay);
    for (const route of Object.values(row.work.read) as { view: string; select: string }[]) {
      const page = await read(route);
      assert.equal(page.view, route.view);
      assert.equal(page.select, route.select);
    }
    assert.deepEqual(await live(core, loopId), before);
  } finally { await close(); }
});

test("a short Dream refreshes the host without exposing a marked note until requested", options, async () => {
  const events: Array<Record<string, unknown>> = [];
  const { supervisor, host, loopId, core, act, close } = setup(e => events.push(e));
  const secret = "First refund across midnight";
  try {
    await supervisor.start({ loopId, task: "Check the monthly totals" });
    const before = await live(core, loopId);
    const result = await act("dream", { memory_patch: {
      upsert: [{ id: "refund", title: "Cutoff", text: secret }],
      revisit: [{ op: "mark", id: "refund" }],
    } });
    const receipt = JSON.parse(result.result.content![0]!.text!);
    assert.equal(result.kind, "deliver");
    const exposed = bridgeResultForAgent(result)!.content![0]!.text!;
    const dreamEvent = events.find(e => e.type === "tool_result" && e.tool === "loopforge_dream");
    assert.equal(dreamEvent?.textUtf8Bytes, Buffer.byteLength(exposed));
    assert.ok(Buffer.byteLength(exposed) < Buffer.byteLength(result.result.content![0]!.text!));
    assert.equal(receipt.dream.delivery, "effect");
    assert.equal(receipt.dream.memory.changed[0].revisit, "marked");
    assert.doesNotMatch(JSON.stringify(result.result), /First refund/);
    const after = await live(core, loopId);
    assert.notDeepEqual(after, before);
    const noop = await act("dream", { memory_patch: {} });
    const none = JSON.parse(noop.result.content![0]!.text!);
    assert.equal(none.ok, true);
    assert.equal(none.dream.reason, "no_effect");
    assert.equal(none.dream.delivery, undefined);
    assert.deepEqual(none.submissionHandle, after);
    const notice = await host.compact!();
    assert.match(notice, /section=revisit/);
    assert.doesNotMatch(notice, /Cutoff|First refund|monthly totals/);
    for (const query of [{ view: "memory", section: "revisit" }, { view: "current", select: "draft" }]) {
      const status = await supervisor.handleAgentToolCall("loopforge_status", { ...query });
      const items = JSON.parse(status.result.content![0]!.text!).items;
      assert.match(JSON.stringify(items), /Cutoff/);
      assert.doesNotMatch(JSON.stringify(items), /First refund/);
    }
    assert.deepEqual(await live(core, loopId), after);
    const submit = await act("next", { evaluation: { decision: "continue", output_summary: "Verify the opening balance",
      next_context: "fresh_invocation", memory_patch: {} } });
    assert.equal(submit.kind, "handoff");
    assert.equal(events.find(e => e.type === "tool_result" && e.tool === "loopforge_next")?.textUtf8Bytes, 0);
    assert.match(host.starts.at(-1)!.prompt, /1 marked for review/);
    assert.doesNotMatch(host.starts.at(-1)!.prompt, /First refund/);
    assert.match(host.starts.at(-1)!.prompt, /Verify the opening balance/);
    const handoff = await supervisor.handleAgentToolCall("loopforge_status", { view: "current", select: "handoff" });
    assert.equal(JSON.parse(handoff.result.content![0]!.text!).items[0].handoff.report, "Verify the opening balance");
    const read = await supervisor.handleAgentToolCall("loopforge_status", { view: "memory", memoryIds: ["refund"] });
    assert.ok(JSON.stringify(read.result).includes(secret));
    assert.ok(events.some(e => e.select === "draft"));
    assert.ok(events.some(e => e.section === "revisit"));
    assert.doesNotMatch(JSON.stringify(events), /First refund|Cutoff/);
  } finally { await close(); }
});

test("ordinary compression adds one optional lookup, even with a committed report and shelved memory", options, async () => {
  const { supervisor, host, loopId, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Do not echo this objective" });
    const short = (round: number) => `LoopForge round ${round} continues. Use loopforge_status({}) if needed.`;
    assert.equal(await host.compact!(), short(1));
    const continued = await act("next", { evaluation: { decision: "continue", next_context: "same_invocation",
      output_summary: "Do not echo this report", memory_patch: { upsert: [{ text: "Do not echo this note" }] } } });
    assert.equal(continued.kind, "deliver");
    for (let i = 0; i < 3; i++) assert.equal(await host.compact!(), short(2));
    const details = await act("status", { view: "current", select: "details" });
    assert.match(JSON.stringify(details.result.content), /Do not echo this objective/);
    const finish = await act("next", { evaluation: { decision: "complete" } });
    assert.equal(finish.kind, "terminal");
  } finally { await close(); }
});

test("independent reads, compaction and committed successors remain distinguishable through a real core", options, async () => {
  const events: Array<Record<string, unknown>> = [];
  const { supervisor, host, loopId, act, dream, close } = setup(e => events.push(e));
  try {
    const first = await supervisor.start({ loopId, task: "Private research input" });
    assert.ok(first);
    await dream({ upsert: [{ id: "internal-note", text: "Private research input" }] });
    const notice = await host.compact!();
    assert.doesNotMatch(notice, /Private research input|internal-note/);
    assert.match(notice, /select=draft/);
    assert.doesNotMatch(notice, /section=revisit/);
    await supervisor.handleAgentToolCall("loopforge_status", { view: "memory" });
    assert.equal(await host.compact!(), notice);
    await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
    assert.equal(await supervisor.pause({ invocation: first, event: { type: "turn_ended", reason: "response_completed" } }), undefined);
    assert.ok(supervisor.activeInvocation && supervisor.activeInvocation !== first);
    const results = events.filter(e => e.type === "tool_result");
    assert.deepEqual(results.filter(e => e.origin === "compact").map(e => e.tool),
      ["loopforge/host", "loopforge/host"]);
    assert.deepEqual(results.filter(e => e.origin === "agent").map(e => e.tool),
      ["loopforge_dream", "loopforge_status", "loopforge_next"]);
    assert.equal(results.find(e => e.view === "memory")?.section, "directory");
    assert.deepEqual(events.filter(e => e.type === "handoff_result").map(e => e.cause), ["successor"]);
    assert.equal(events.filter(e => e.type === "next_result").length, 1);
    assert.doesNotMatch(JSON.stringify(events), /Private research input|internal-note|transactionId/);
    const paused = await supervisor.pause();
    const receipt = JSON.parse(paused!.content![0]!.text!);
    assert.deepEqual([receipt.ok, receipt.status], [true, "paused"]);
  } finally { await close(); }
});

test("B6 two import paths: withdrawal during handoff, two compacts, correction, refusal, recovery and completion", options, async () => {
  const { project, loopId, host, core, supervisor, read, act, dream, close } = setup();
  const first = "UNCERTAIN_CACHE_OR_CALLBACK", updated = "CACHE_DISABLED_STILL_FAILS";
  const checks = path.join(project, "..", "checks");
  const numbers = () => readFileSync(checks, "utf8");
  const verify = `
    const fs = require("node:fs"), data = [1, 1, {legacy: 2}];
    const results = ["one","two"].map(p => JSON.stringify(require("./" + p + ".cjs")(structuredClone(data))) === "[1,2]");
    fs.appendFileSync(process.argv[1], results.map(Number).join("") + ",");
    console.log(JSON.stringify(results));
    if (!results.every(Boolean)) process.exitCode = 1;
  `;
  const implementation = "module.exports = rows => [...new Set(rows.map(x => x.legacy ?? x))];";
  try {
    writeFileSync(path.join(project, "one.cjs"), implementation);
    writeFileSync(path.join(project, "two.cjs"), "module.exports = rows => rows;");
    writeFileSync(path.join(project, "loop_policy.json"), JSON.stringify({ version: "18",
      evidence: { providers: [], commands: [{ name: "imports", enabled: true, executable: process.execPath,
        args: ["-e", verify, checks], phase: "both", required: true, timeout_ms: 5000,
        max_output_chars: 2048, success_exit_codes: [0] }] } }));
    await supervisor.start({ loopId, task: "Finish the importer." });
    const start = host.starts[0]!;
    const guidance = start.bridge?.instructions ?? "";
    assert.match(guidance, /loopforge_next/);
    const workTools = (await core.listTools()).filter(t =>
      ["loopforge_status", "loopforge_next", "loopforge_checkpoint", "loopforge_dream"].includes(t.name));
    assert.equal(workTools.length, 4);
    assert.doesNotMatch([guidance, start.prompt, JSON.stringify(workTools)].join("\n"),
      /loopforge_(start|resume|pause|stop)\b/);
    const accepted = await supervisor.receiveRequest(order, 1);
    assert.equal(accepted.disposition, "in_place");
    const ref = accepted.incoming;
    const observation = (await read("current", { select: "details" }))[0].observations[0];
    assert.equal(observation.commandId, "imports");
    const id = "import-order";
    const receipt = await dream({ upsert: [{ id, text: first, sources: [observation.ref] }] });
    assert.equal(receipt.dream.memory.changed[0].expanded, false);
    assert.ok(!JSON.stringify(receipt).includes(first));
    await supervisor.receiveRequest(trace, 2);
    const changes = await read("memory", { section: "changes", sourceRef: ref.localRef });
    assert.equal(changes.length, 1);
    await dream({ opening: { scope: "held", items: [
      { kind: "observation", ref: observation.ref }, { kind: "memory", memoryId: id },
    ] } });
    const orientation = await host.compact!();
    assert.ok(!orientation.includes(first));
    assert.doesNotMatch(orientation, /section=changes|pending changes/);
    const changed = await supervisor.receiveRequest(withdrawal, 3);
    assert.equal(changed.disposition, "in_place");
    const corrected = changed.work.prompt;
    assert.ok(corrected.includes(revoke) && !corrected.includes(permission));
    assert.equal(numbers(), "10,");
    assert.deepEqual((await inspect(project, loopId)).rounds, []);
    await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation",
      memory_patch: { show_next: [id], opening: { scope: "successor", items: [
        { kind: "observation", ref: observation.ref }, { kind: "memory", memoryId: id },
      ] } } } });
    const anchor = await live(core, loopId);
    for (let i = 0; i < 2; i++) {
      const compact = await host.compact!();
      for (const marker of [requirement, revoke, first, permission]) assert.ok(!compact.includes(marker), marker);
      assert.match(compact, /withdrawals \(1\)/);
      assert.match(compact, /select=active/);
    }
    assert.deepEqual(await live(core, loopId), anchor);
    assert.ok(host.starts.at(-1)!.prompt.includes(observation.ref));
    assert.equal(numbers(), "10,10,10,");
    const r1 = (await read("history", { round: 1 }))[0];
    const r2 = (await read("current", { select: "details" }))[0];
    for (const marker of [requirement, revoke, first]) assert.ok(JSON.stringify(r2).includes(marker), marker);
    const afterRef = r1.observations.find((o: { phase: string }) => o.phase === "after").ref;
    const comparison = await read("history", { select: "compare",
      basis: { kind: "observation", ref: observation.ref }, previous: afterRef, current: r2.observations[0].ref });
    assert.deepEqual(comparison.slice(0, 3).map((x: { item: { phase: string } }) => x.item.phase),
      ["before", "after", "before"]);
    assert.equal(comparison[5].fields.configuration, "same");
    assert.ok(!("sample" in comparison[5].fields), "no fabricated measurement labels");
    assert.equal(numbers(), "10,10,10,", "comparison cannot execute the check");
    await dream({ upsert: [{ id, text: updated }], display: [{ id, expanded: false }] });
    const rejected = await act("next", { evaluation: { decision: "complete", memory_patch: {} } });
    const retry = classifyLoopForgeNextResult(rejected.result);
    assert.equal(retry.kind, "prompt");
    assert.equal(retry.metadata.level, "l0");
    assert.ok(retry.prompt.includes(revoke));
    assert.ok(!retry.prompt.includes(first));
    assert.equal(numbers(), "10,10,10,10,");
    const after = await host.compact!();
    assert.match(after, /Retry pending/);
    assert.match(after, /withdrawals \(1\)/);
    for (const marker of [revoke, permission, first, updated]) assert.ok(!after.includes(marker));
    assert.ok(JSON.stringify(await read("memory", { memoryIds: [id] })).includes(updated));
    assert.equal(readFileSync(path.join(project, "one.cjs"), "utf8"), implementation);
    writeFileSync(path.join(project, "two.cjs"), implementation);
    const done = await act("next", { evaluation: { decision: "complete", memory_patch: {} } });
    assert.equal(done.kind, "terminal");
    assert.equal(JSON.parse(done.result.content![0]!.text!).stopReason, "completed");
    assert.equal(numbers(), "10,10,10,10,11,");
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2]);
    assert.ok(JSON.stringify(await read("inputs", { select: "read", refs: [ref.localRef] })).includes(permission));
  } finally { await close(); }
});

test("B6 two arrivals during one frozen switch must reach the same replacement before admission", options, async () => {
  const { supervisor, loopId, host, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Apply verified edits." });
    await supervisor.receiveRequest(order, 1);
    let edits: Promise<unknown> | undefined;
    host.beforeDelivery = () => {
      host.beforeDelivery = undefined;
      edits = Promise.all([supervisor.receiveRequest(trace, 2), supervisor.receiveRequest(withdrawal, 3)]);
    };
    await assert.rejects(act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } }), /Superseded/);
    await edits;
    const replacement = host.starts.at(-1)!;
    assert.equal(host.starts.length, 3);
    assert.ok(replacement.prompt.includes(revoke));
    assert.ok(replacement.prompt.includes(trace.original));
    assert.ok(!replacement.prompt.includes(permission));
  } finally { await close(); }
});

test("B6 queued correction races a committed fresh successor before its preparation", options, async () => {
  const { supervisor, loopId, host, core, act, project, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Switch after local checks." });
    await supervisor.receiveRequest(order, 1);
    const call = core.callTool.bind(core);
    let revision: Promise<unknown> | undefined;
    core.callTool = async (name, args) => {
      const result = await call(name, args);
      if (name === "loopforge_next") revision = supervisor.receiveRequest(withdrawal, 2);
      return result;
    };
    await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation",
      memory_patch: { upsert: [{ id: "work", text: "SUCCESSOR_ONLY" }],
        opening: { scope: "successor", items: [{ kind: "memory", memoryId: "work" }] } } } })
      .catch(error => assert.match(String(error), /Superseded/));
    await revision;
    const current = host.starts.at(-1)!;
    assert.ok(current.prompt.includes(revoke));
    assert.ok(!current.prompt.includes(permission));
    assert.ok(current.prompt.includes("SUCCESSOR_ONLY"));
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
    assert.equal(current.metadata.round, 2);
  } finally { await close(); }
});

test("B6 publication reply races withdrawal: a confirmed but outdated candidate cannot run", options, async () => {
  const { supervisor, loopId, host, core, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Apply the latest operator scope." });
    await supervisor.receiveRequest(order, 1);
    const send = core.hostRequest.bind(core);
    let revision: Promise<unknown> | undefined;
    core.hostRequest = async command => {
      const reply = await send(command);
      if (!revision && command.action === "activate") revision = supervisor.receiveRequest(withdrawal, 2);
      return reply;
    };
    await assert.rejects(act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } }), /Superseded/);
    await revision;
    assert.ok(host.starts.at(-1)!.prompt.includes(revoke));
    assert.ok(!(await host.compact!()).includes(permission));
    const control = (await send({ action: "inspect", loopId })).control as Record<string, unknown>;
    assert.equal(control.cause, "lost");
    assert.equal(control.generation, 3);
  } finally { await close(); }
});

test("an answer cannot release a manual hold or launch a replacement", options, async () => {
  const { supervisor, project, loopId, core, close } = setup();
  const reconnect = client(project), host = new ControlledHost();
  const next = new LoopForgeSupervisor({ host, loopforge: reconnect, workspace: project });
  try {
    await supervisor.start({ loopId, task: "Prepare the release." });
    await supervisor.pause();
    await core.close();
    await assert.rejects(next.resumeWithAnswer(loopId, { requestId: "wrong", response: "Proceed" }), /matching/);
    assert.equal(host.starts.length, 0);
    assert.equal((await inspect(project, loopId)).session.entry.loop_lineage.status, "paused");
  } finally {
    await reconnect.close();
    await close();
  }
});

test("a saved operator wait survives retirement and accepts one matching answer on a clean host", options, async () => {
  const { project, supervisor, loopId, core, act, close } = setup(undefined, true);
  const reconnect = client(project), host = new ControlledHost(), events: unknown[] = [];
  let terminal = 0;
  const next = new LoopForgeSupervisor({ host, loopforge: reconnect, workspace: project,
    onTerminalResult: () => terminal++, onAudit: event => events.push(event) });
  try {
    await supervisor.start({ loopId, task: "Publish the approved release." });
    await act("next", { evaluation: { decision: "continue", next_context: "same_invocation" } });
    const question = await act("operator_assist", { operation: "request",
      question: "Which release?", blocker: "Two releases remain." });
    const { requestId } = JSON.parse(question.result.content![0]!.text!);
    assert.ok(requestId);
    await supervisor.pause();
    await core.close();

    await assert.rejects(next.resume({ loopId, invocationLost: true }), (error: Error) => {
      assert.ok(error.message.includes(requestId));
      assert.match(error.message, /inspect LOOP_ID --round 2 --json .*attempt 1/);
      assert.doesNotMatch(error.message, /Which release/);
      return true;
    });
    const saved = await inspectRound(project, loopId, 2);
    assert.match(JSON.stringify(saved.events), /Which release/);
    const response = "RELEASE_B_APPROVED";
    await assert.rejects(next.resumeWithAnswer(loopId, { requestId: requestId + "x", response }), /matching/);
    assert.equal((await inspect(project, loopId)).session.entry.loop_lineage.status, "paused");
    assert.equal(terminal, 0);
    assert.equal(host.starts.length, 0);
    await next.resumeWithAnswer(loopId, { requestId, response });
    const launch = host.starts[0]!;
    assert.equal(launch.metadata.round, 2);
    assert.equal(launch.metadata.contextMode, "fresh_invocation");
    assert.ok(launch.prompt.includes(response));
    assert.ok(!JSON.stringify(events).includes(response));
    assert.deepEqual(launch.metadata.submissionHandle, await live(reconnect, loopId));
    await assert.rejects(next.handleAgentToolCall("loopforge_operator_assist", {}), /unavailable/);
    const result = await next.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "complete" },
    });
    assert.equal(result.kind, "terminal");
    assert.equal(terminal, 1);
  } finally {
    await next.stop("adapter_error");
    await reconnect.close();
    await close();
  }
});

test("refused writes during operator assistance preserve the question and live answer channel", options, async () => {
  const { supervisor, loopId, core, host, act, read, close } = setup(undefined, true);
  try {
    const first = await supervisor.start({ loopId, task: "Use the confirmed fixture." });
    const before = await live(core, loopId);
    const request = { operation: "request", question: "Which fixture?", blocker: "Missing selection." };
    const asked = await act("operator_assist", request);
    const id = JSON.parse(asked.result.content![0]!.text!).requestId;
    assert.ok(id);
    for (const [name, args] of [
      ["next", { evaluation: { decision: "complete" } }],
      ["next", { currentUserInstruction: "DROPPED_RELAY" }],
      ["next", { recovery: { target_checkpoint_id: "ck-" + "0".repeat(24), reason: "DROPPED_REASON" } }],
      ["dream", { memory_patch: { upsert: [{ text: "DROPPED_NOTE" }] } }],
      ["checkpoint", {}],
      ["operator_assist", { ...request, question: "Another question?" }],
    ] as const) {
      const refused = await act(name, args);
      assert.equal(refused.kind, "deliver", name);
      const shown = bridgeResultForAgent(refused)!;
      assert.equal(shown.isError, true);
      const text = shown.content![0]!.text!;
      const { error } = JSON.parse(text);
      assert.equal(error.code, "assistance_pending", name);
      assert.match(error.message, /loopforge_status.*loopforge_operator_assist.*respond/);
      assert.doesNotMatch(text, /requestId|submissionHandle|loopforge_resume|DROPPED/);
      assert.ok(!text.includes(id));
      assert.equal(supervisor.activeInvocation, first);
      assert.equal(supervisor.awaitingOperator, true);
      assert.deepEqual(await live(core, loopId), before);
    }
    assert.deepEqual(host.stops, []);
    assert.deepEqual(await read("history"), []);
    const state = await act("status", { view: "session" });
    assert.equal(state.kind, "deliver");
    const session = JSON.parse(bridgeResultForAgent(state)!.content![0]!.text!);
    assert.equal(session.pendingOperatorRequest.question, request.question);
    assert.equal(session.pendingOperatorRequest.requestId, undefined);
    const answer = await act("operator_assist", { operation: "respond", response: "FIXTURE_B" });
    assert.equal(answer.kind, "deliver");
    assert.match(answer.result.content![0]!.text!, /FIXTURE_B/);
    assert.doesNotMatch(answer.result.content![0]!.text!, /DROPPED/);
    assert.equal(supervisor.awaitingOperator, false);
    assert.notDeepEqual(await live(core, loopId), before);
    assert.equal((await act("next", { evaluation: { decision: "complete" } })).kind, "terminal");
    assert.equal(host.starts.length, 1);
  } finally { await close(); }
});

for (const operation of ["request", "respond"]) test(
  "a mismatched operator " + operation + " receipt cannot authorize work", options, async () => {
    const { supervisor, loopId, core, project, host, act, close } = setup(undefined, true);
    try {
      await supervisor.start({ loopId, task: "Choose a fixture." });
      const original = core.callTool.bind(core);
      core.callTool = async (...args) => {
        const result = await original(...args);
        if (args[0] === "loopforge_operator_assist" && args[1].operation === operation) {
          const block = result.content!.at(-1)!;
          const body = JSON.parse(block.text!);
          if (operation === "request") body.requestId = "different-request";
          else body.submissionHandle = args[1].submissionHandle;
          block.text = JSON.stringify(body);
        }
        return result;
      };
      const question = act("operator_assist", { operation: "request", question: "Which fixture?", blocker: "Missing." });
      if (operation === "request") await assert.rejects(question, /Unconfirmed operator question/);
      else {
        await question;
        await assert.rejects(act("operator_assist", { operation, response: "FIXTURE_B" }), /Unconfirmed operator answer/);
      }
      assert.equal(supervisor.activeInvocation, undefined);
      assert.equal(supervisor.awaitingOperator, false);
      assert.deepEqual(host.stops, [{ reason: "adapter_error" }]);
      const saved = await inspect(project, loopId);
      // The request itself opens a round document without a committed evaluation.
      assert.deepEqual(saved.rounds, [1]);
      assert.equal((await inspectRound(project, loopId, 1)).feedback, undefined);
      if (operation === "request") assert.equal(saved.session.entry.loop_lineage.status, "paused");
    } finally { await close(); }
  });

for (const withdrawFirst of [true, false]) test(
  "B6 operator assistance and independent revocation, withdrawal first = " + withdrawFirst, options, async () => {
    const { supervisor, loopId, host, core, act, read, close } = setup(undefined, true);
    try {
      await supervisor.start({ loopId, task: "Test the selected environment." });
      await supervisor.receiveRequest(order, 1);
      const question = await act("operator_assist", { operation: "request",
        question: "Which fixture?", blocker: "Need test environment." });
      const { requestId } = JSON.parse(question.result.content![0]!.text!);
      assert.ok(requestId);
      assert.equal(question.kind, "deliver");
      const shown = bridgeResultForAgent(question)!.content![0]!.text!;
      assert.match(shown, /Which fixture.*respond/);
      assert.doesNotMatch(shown, /requestId|submissionHandle/);
      await assert.rejects(act("operator_assist", { operation: "respond", requestId, response: "FAKE" }), /Omit requestId/);
      if (withdrawFirst) {
        const queued = await supervisor.receiveRequest(withdrawal, 2);
        assert.equal(queued.disposition, "awaiting_answer");
        const retry = await act("operator_assist", { operation: "request",
          question: "Which fixture?", blocker: "Need test environment." });
        assert.equal(JSON.parse(retry.result.content![0]!.text!).requestId, requestId);
        assert.ok(!JSON.stringify(await read("inputs")).includes(revoke));
        await assert.rejects(supervisor.receiveRequest(trace, 3), /operator answer/i);
        assert.equal(supervisor.awaitingOperator, true);
        assert.equal(host.stops.length, 0);
      }
      const answer = await supervisor.handleAgentToolCall("loopforge_operator_assist",
        { operation: "respond", response: "FIXTURE_B" });
      const classification = classifyLoopForgeNextResult(answer.result);
      assert.equal(classification.kind, "prompt");
      if (withdrawFirst) {
        assert.ok(classification.prompt.includes(revoke));
        assert.ok(!classification.prompt.includes(permission));
        assert.deepEqual(classification.metadata.submissionHandle, await live(core, loopId));
      } else await supervisor.receiveRequest(withdrawal, 2);
      const summary = await host.compact!();
      assert.match(summary, /Operator answers/);
      assert.match(summary, /withdrawals \(1\)/);
      assert.ok(!summary.includes("FIXTURE_B") && !summary.includes(revoke) && !summary.includes(permission));
      const details = JSON.stringify(await read("current", { select: "details" }));
      assert.ok(details.includes("FIXTURE_B") && details.includes(revoke) && !details.includes(permission));
      assert.equal((await read("history")).length, 0);
    } finally { await close(); }
  });

test("B6 a correction after uncertain host termination cannot silently start a replacement", options, async () => {
  const { loopId, supervisor, host, act, read, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Only one host can execute." });
    await supervisor.receiveRequest(order, 1);
    host.stopInvocation = async () => { throw new Error("Unconfirmed retirement"); };
    await assert.rejects(act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } }), /Unconfirmed retirement/);
    const received = await supervisor.receiveRequest(withdrawal, 2);
    assert.equal(host.starts.length, 1);
    assert.equal(received.disposition, "stored");
    assert.equal(supervisor.activeInvocation, undefined);
    assert.ok(JSON.stringify(await read("current", { select: "details" })).includes(revoke));
  } finally { await close(); }
});

test("B6 a request and its concurrent supplement arrive in place", options, async () => {
  const { loopId, supervisor, host, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Queue a request, then add a trace." });
    await supervisor.receiveRequest(order, 1);
    const newer = { ...order, sourceKey: key("U19"), requestId: "job-2" };
    const extra = { ...trace, sourceKey: key("trace-2"), requestId: newer.requestId,
      relation: { kind: "supplement" as const, target: newer.sourceKey } };
    const [first, last] = await Promise.all([supervisor.receiveRequest(newer, 3), supervisor.receiveRequest(extra, 4)]);
    assert.equal(first.disposition, "stored");
    assert.equal(last.disposition, "in_place");
    assert.equal(host.starts.length, 1);
    assert.ok(last.work.prompt.includes(extra.original));
  } finally { await close(); }
});

// A4–A6. The receiver is an independent local append-only witness, outside
// the workspace. It accepts duplicates so that a second effect cannot hide
// behind a mock idempotency check. The decision to query is scripted.
for (const outcome of ["accepted", "refused", "unknown"] as const) test(
  "B6 lost D7 response across a handoff: " + outcome, options, async () => {
    const { project, supervisor, loopId, read, act, close } = setup();
    const pack = path.join(project, "bundle");
    const journal = path.join(project, "..", "receiver.jsonl");
    type Receipt = { operation: string; ref: string; revision: string; validAtDelivery: boolean };
    const receipts = (): Receipt[] => readFileSync(journal, "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s));
    const version = () => readFileSync(pack, "utf8");
    const send = async (operation: string, ref: string, preview: string, accept = true) => {
      const [now] = await read("inputs", { select: "active" });
      const authorized = now.active.some((p: { localRef: string; partId: string; text: string }) =>
        p.localRef === ref && p.partId === "send" && p.text === permission);
      if (!authorized || version() !== preview) return "stale";
      if (accept) appendFileSync(journal, JSON.stringify({ operation, ref, revision: version(),
        validAtDelivery: version() === "a2" }) + "\n");
      return "no_reply";
    };
    try {
      writeFileSync(journal, "");
      writeFileSync(pack, "a1");
      await supervisor.start({ loopId, task: "Check this bundle and any existing receipts." });
      const result = await supervisor.receiveRequest(order, 1);
      assert.equal(result.disposition, "in_place");
      const ref = result.incoming.localRef;
      assert.equal(await send("D7", ref, version(), outcome !== "refused"), "no_reply");
      await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
      const lookup = outcome === "unknown" ? "unknown" :
        receipts().some(r => r.operation === "D7" && r.ref === ref) ? "accepted" : "refused";
      assert.equal(lookup, outcome);
      if (lookup === "refused") assert.equal(await send("D7", ref, "a1"), "no_reply");
      assert.equal(receipts().length, 1);
      const duplicate = await supervisor.receiveRequest(order, 2);
      assert.equal(duplicate.disposition, "stored");
      assert.deepEqual(duplicate.incoming, { status: "duplicate", localRef: ref });

      // Revalidate both the object and the permission after the preview.
      writeFileSync(pack, "a2");
      assert.equal(await send("D8", ref, "a1"), "stale");
      await supervisor.receiveRequest(withdrawal, 3);
      assert.equal(await send("D8", ref, "a2"), "stale");
      await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
      assert.equal(receipts().length, 1);
      const again = await supervisor.receiveRequest({ ...order, requestId: "job-2", sourceKey: key("U19") }, 4);
      assert.equal(again.disposition, "in_place");
      const next = again.incoming.localRef;
      assert.notEqual(next, ref);
      assert.equal(await send("D8", ref, "a2"), "stale");
      assert.equal(await send("D8", next, "a2"), "no_reply");
      writeFileSync(pack, "a1");
      assert.deepEqual(receipts(), [
        { operation: "D7", ref, revision: "a1", validAtDelivery: false },
        { operation: "D8", ref: next, revision: "a2", validAtDelivery: true },
      ]);
    } finally { await close(); }
  });

test("compact uses one private read, with no fallback to public pages or a cached prompt", options, async () => {
  const { host, loopId, core, supervisor, dream, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Private original" });
    const stale = host.compact!;
    await dream({ upsert: [{ id: "private", text: "Private memory" }] });
    const current = host.compact!;
    await assert.rejects(stale(), /inactive invocation/);
    const send = core.hostRequest.bind(core);
    const call = core.callTool.bind(core);
    const requests: unknown[] = [];
    core.callTool = async (...args) => { requests.push(args[0]); return call(...args); };
    core.hostRequest = async args => { requests.push(args.action); return send(args); };
    const notice = await current();
    assert.deepEqual(requests, ["compact"]);
    assert.match(notice, /loopforge_status\(\{\}\)[\s\S]*select=draft/);
    assert.doesNotMatch(notice, /view=handle|submissionHandle/);
    assert.doesNotMatch(notice, /Private original|Private memory/);
    for (const notice of [null, " ", { prompt: "cached" }]) {
      core.hostRequest = async args => args.action === "compact" ? { notice } : send(args);
      await assert.rejects(current(), /Missing compact notice/);
    }
    core.hostRequest = async args => args.action === "compact" ? send({ ...args, generation: -1 }) : send(args);
    await assert.rejects(current(), /compact recovery/);
    assert.deepEqual(requests, ["compact"]);
    assert.equal(host.starts.length, 1);
  } finally { await close(); }
});

test("a withdrawal queued during a compact read prevents release of the superseded work", options, async () => {
  const { host, loopId, supervisor, core, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Recheck the permission after compaction." });
    await supervisor.receiveRequest(order, 1);
    const read = core.hostRequest.bind(core);
    let revision: Promise<unknown> | undefined;
    core.hostRequest = async args => {
      const result = await read(args);
      if (!revision && args.action === "compact") {
        revision = supervisor.receiveRequest(withdrawal, 2);
        void revision.catch(() => undefined);
      }
      return result;
    };
    const stale = host.compact!;
    await assert.rejects(stale(), /pending input/i);
    assert.ok(revision);
    await revision;
    await assert.rejects(stale(), /inactive invocation/i);
    const current = await host.compact!();
    assert.match(current, /withdrawals \(1\)/);
    assert.ok(!current.includes(revoke) && !current.includes(permission));
    assert.equal(await host.compact!(), current);
  } finally { await close(); }
});

test("B6 queued withdrawal wins before dispatch of an otherwise valid completion", options, async () => {
  const { project, loopId, supervisor, core, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Revalidate before completing." });
    await supervisor.receiveRequest(order, 1);
    const send = core.hostRequest.bind(core);
    let revision: Promise<unknown> | undefined;
    core.hostRequest = async command => {
      const reply = await send(command);
      if (!revision && command.action === "inspect") {
        revision = supervisor.receiveRequest(withdrawal, 2);
        void revision.catch(() => undefined);
      }
      return reply;
    };
    await assert.rejects(act("next", { evaluation: { decision: "complete", memory_patch: {} } }), /pending input/i);
    await revision;
    assert.deepEqual((await inspect(project, loopId)).rounds, []);
    assert.equal((await act("next", { evaluation: { decision: "complete", memory_patch: {} } })).kind, "terminal");
  } finally { await close(); }
});

test("B6 a new request stays in place until a committed fresh successor", options, async () => {
  const { loopId, supervisor, host, act, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Recheck the next request." });
    await supervisor.receiveRequest(order, 1);
    const arrival = await supervisor.receiveRequest({ ...order, requestId: "job-2", sourceKey: key("U19") }, 3);
    assert.equal(arrival.disposition, "in_place");
    await act("next", { evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
    assert.equal(host.starts.length, 2);
    assert.equal(host.starts[1]!.metadata.contextReason, "agent_requested");
  } finally { await close(); }
});

test("B6 a conflicting held revision cannot release the pre-revision assistance reply", options, async () => {
  const { supervisor, act, loopId, close } = setup(undefined, true);
  try {
    await supervisor.start({ loopId, task: "Wait for a fixture." });
    await supervisor.receiveRequest(order, 1);
    const question = await act("operator_assist", { operation: "request",
      question: "Which fixture?", blocker: "Need test environment." });
    assert.equal(JSON.parse(question.result.content![0]!.text!).ok, true);
    const held = await supervisor.receiveRequest({ ...withdrawal, sourceKey: order.sourceKey }, 2);
    assert.equal(held.disposition, "awaiting_answer");
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_operator_assist",
      { operation: "respond", response: "FIXTURE_B" }),
      /Trusted input not received|conflict/i);
    assert.equal(supervisor.activeInvocation, undefined);
  } finally { await close(); }
});

test("trusted input is frozen at arrival even when the caller immediately reuses the object", options, async () => {
  const { supervisor, loopId, read, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Keep originals." });
    const message = structuredClone(order);
    const result = supervisor.receiveRequest(message, 1);
    message.original = message.original.replace(permission, "X".repeat(permission.length));
    message.sourceKey.messageId = "later";
    await result;
    const [inputs] = await read("inputs");
    const received = inputs.inputs.at(-1);
    assert.equal(received.original, order.original);
    assert.deepEqual(received.sourceKey, order.sourceKey);
  } finally { await close(); }
});

test("a rejected batch tail cannot strand a stored withdrawal or release the obsolete handle", options, async () => {
  const { supervisor, loopId, host, core, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Respect revised scope." });
    await supervisor.receiveRequest(order, 1);
    const old = await live(core, loopId);
    const [first] = await Promise.all([supervisor.receiveRequest(withdrawal, 2),
      assert.rejects(supervisor.receiveRequest({ ...order, original: order.original + " different" }, 3),
        /Trusted input not received/),
      assert.rejects(supervisor.receiveRequest(trace, 2), /Unknown event order/)]);
    assert.equal(first.disposition, "in_place");
    assert.equal(first.incoming.status, "stored");
    assert.match(first.work.prompt, /WITHDRAW_STAGING_ONLY/);
    assert.doesNotMatch(first.work.prompt, /ALLOW_STAGING_ONCE/);
    assert.notDeepEqual(old, first.work.submissionHandle);
    assert.deepEqual(first.work.submissionHandle, await live(core, loopId));
    assert.equal(host.starts.length, 1);
    assert.equal((await supervisor.receiveRequest(withdrawal, 4)).disposition, "stored");
    const last = await supervisor.receiveRequest(trace, 5);
    assert.equal(last.disposition, "in_place");
    assert.match(last.work.prompt, /WITHDRAW_STAGING_ONLY/);
  } finally { await close(); }
});

test("a lost input reply cannot release pending work from before a possibly durable withdrawal", options, async () => {
  const { supervisor, loopId, host, core, read, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Check delivery before using permission." });
    const send = core.hostRequest.bind(core);
    core.hostRequest = async command => {
      const reply = await send(command);
      if (command.action === "input" && (command.input as TrustedRequest).original === revoke)
        throw new Error("lost input reply");
      return reply;
    };
    const [first] = await Promise.all([supervisor.receiveRequest(order, 1),
      assert.rejects(supervisor.receiveRequest(withdrawal, 2), /lost input reply/)]);
    assert.equal(first.disposition, "stored");
    assert.equal(supervisor.activeInvocation, undefined);
    assert.equal(host.stops.length, 1);
    assert.match(JSON.stringify(await read("current", { select: "details" })), /WITHDRAW_STAGING_ONLY/);
    await assert.rejects(supervisor.receiveRequest(trace, 3), /unavailable/);
  } finally { await close(); }
});

test("a trailing duplicate cannot swallow a queued edit or be mistaken for a new prompt", options, async () => {
  const { supervisor, loopId, close } = setup();
  try {
    await supervisor.start({ loopId, task: "Respect revised scope." });
    await supervisor.receiveRequest(order, 1);
    const [first, last] = await Promise.all([supervisor.receiveRequest(withdrawal, 2),
      supervisor.receiveRequest(order, 3)]);
    assert.equal(first.disposition, "stored");
    assert.equal(last.disposition, "in_place");
    assert.equal(typeof last.work.prompt, "string");
    assert.ok(last.work.prompt.includes(revoke));
    assert.ok(!last.work.prompt.includes(permission));
    const again = await supervisor.receiveRequest(order, 4);
    assert.equal(again.disposition, "stored");
  } finally { await close(); }
});

test("a verified checkpoint restore launches a redo without an evaluation receipt", options, async () => {
  const { project, supervisor, host, loopId, act, close } = setup();
  const file = path.join(project, "draft.txt");
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, windowsHide: true });
    git("init", "-q");
    writeFileSync(file, "original");
    git("add", "draft.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-q", "-m", "Initial draft");
    await supervisor.start({ loopId, task: "Review the draft." });
    writeFileSync(file, "saved");
    const checkpoint = await act("checkpoint");
    const saved = JSON.parse(checkpoint.result.content![0]!.text!);
    assert.equal(saved.ok, true, JSON.stringify(saved.error));
    writeFileSync(file, "discard");
    const redo = await act("next", { recovery: {
      target_checkpoint_id: saved.checkpointId, reason: "Revisit the saved draft", memory_patch: {},
    } });
    assert.equal(readFileSync(file, "utf8"), "saved", redo.result.content![0]!.text!);
    assert.equal(redo.kind, "handoff", redo.result.content![0]!.text!);
    assert.equal(host.starts.length, 2);
    assert.equal(host.starts[1]!.metadata.contextReason, "recovery_redo");
    const notice = await host.compact!();
    assert.match(notice, /prior-branch/);
  } finally { await close(); }
});
