import assert from "node:assert/strict";
import { held as initialHandle, transition } from "./fixtures/transition.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CompactReader, HostCapabilities, HostDriver, InvocationHandle, InvocationInput, InvocationStopReason } from "../src/host/contracts.js";
import { LoopForgeSupervisor, AutomaticBoundaryUnavailableError } from "../src/supervisor.js";
import type { LoopForgeMcpClient } from "../src/mcp/bridge.js";

const capabilities: HostCapabilities = {
  cleanConversation: true,
  interactiveTransport: true,
  roundMetadataDelivery: true,
  promptDeliveryConfirmation: true,
  hardStop: true,
  workspaceContinuity: true,
  toolResultInterception: true,
  warmHostRuntime: false,
  warmExternalMcp: true,
  providerCacheTelemetry: false,
};

class FakeInvocation implements InvocationHandle {
  readonly invocationId: string;
  readonly sessionId: string;
  readonly pid: number;
  constructor(id: number) {
    this.invocationId = `invocation-${id}`;
    this.sessionId = `session-${id}`;
    this.pid = id;
  }
  write(): void {}
  async *[Symbol.asyncIterator](): AsyncIterator<never> {}
}

class FakeHost implements HostDriver {
  readonly id = "fake";
  readonly starts: InvocationInput[] = [];
  readonly stops: Array<{ invocation: InvocationHandle; reason: InvocationStopReason }> = [];
  readonly compactReaders: Array<{ invocation: InvocationHandle; read: CompactReader }> = [];
  private nextId = 1;
  onStop?: () => void;
  constructor(private readonly reported = capabilities) {}
  async probe(): Promise<HostCapabilities> { return this.reported; }
  async startInvocation(input: InvocationInput): Promise<InvocationHandle> {
    this.starts.push(input);
    return new FakeInvocation(this.nextId++);
  }
  async stopInvocation(invocation: InvocationHandle, reason: InvocationStopReason): Promise<void> {
    this.stops.push({ invocation, reason });
    this.onStop?.();
  }
  bindWork(invocation: InvocationHandle, read: CompactReader): void {
    this.compactReaders.push({ invocation, read });
  }
}

class FakeLoopForge implements LoopForgeMcpClient {
  readonly calls: string[] = [];
  readonly arguments: Array<Record<string, unknown>> = [];
  private nextResults: Record<string, unknown>[];
  constructor(results: Record<string, unknown>[], private readonly instructions?: string) { this.nextResults = [...results]; }
  getInstructions(): string | undefined { return this.instructions; }
  async listTools() { return [{ name: "loopforge_status", inputSchema: {
    properties: {
        view: { enum: ["handle", "current", "inputs", "memory"] },
        select: { enum: ["task", "focus", "draft", "handoff", "details", "directory", "active"] },
        section: { enum: ["revisit"] },
      },
  } }]; }
  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown> & { content: Array<{ type: string; text: string }> }> {
    this.calls.push(name);
    this.arguments.push(args);
    const result = this.nextResults.shift();
    if (!result) throw new Error(`No fake result for ${name}`);
    return result as Record<string, unknown> & { content: Array<{ type: string; text: string }> };
  }
}

const submission = { submissionHandle: initialHandle, evaluation: { decision: "continue",
  next_context: "fresh_invocation", memory_patch: {} } };
const prompt = (text: string, mode: "same_invocation" | "same_round_retry" | "fresh_invocation") => ({
  content: [
    { type: "text", text },
    { type: "text", text: JSON.stringify({
      loopId: "loop-first",
      ...(text === "first" || text === "private" ? {
        sessionId: initialHandle.sessionId, submissionHandle: initialHandle,
        contextMode: mode, contextReason: "first_round", level: "l2",
      } : transition(mode)),
    }) },
  ],
});

function tempWorkspace(run: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "loopforge-supervisor-test-"));
  mkdirSync(path.join(workspace, "project"));
  return run(path.join(workspace, "project")).finally(() => rmSync(workspace, { recursive: true, force: true }));
}

function nextLine(lines: ReturnType<typeof createInterface>): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for bridge output")), 2000);
    lines.once("line", (line) => {
      clearTimeout(timer);
      resolve(line);
    });
  });
}

async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null) return;
  const closed = once(child, "close").then(() => undefined);
  if (process.platform === "win32" && child.pid) {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    await Promise.race([once(killer, "close"), new Promise((resolve) => setTimeout(resolve, 2000))]);
  } else {
    child.kill("SIGTERM");
  }
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

test("Supervisor starts from LoopForge and delivers exact prompt metadata", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    const invocation = await supervisor.start({ task: "do work" });
    assert.ok(invocation);
    assert.equal(invocation.invocationId, "invocation-1");
    assert.equal(host.starts[0]?.prompt, "first");
    assert.deepEqual(host.starts[0]?.metadata.submissionHandle, initialHandle);
    assert.deepEqual(loopforge.calls, ["loopforge_start"]);
  } finally {
    await supervisor.stop();
  }
}));

test("Supervisor passes live MCP instructions into the Claude bridge", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation")], "Live LoopForge guidance");
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    await supervisor.start({ task: "do work" });
    assert.equal(host.starts[0]?.bridge?.instructions, "Live LoopForge guidance");
  } finally {
    await supervisor.stop();
  }
}));

test("uncontrolled clients cannot synthesize private compact recovery from public reads", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), prompt("current", "same_invocation")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    const invocation = await supervisor.start({ task: "do work" });
    assert.ok(invocation);
    await supervisor.handleAgentToolCall("loopforge_next", { submissionHandle: initialHandle, evaluation: { decision: "continue", next_context: "same_invocation" } });
    assert.equal(host.compactReaders.length, 0);
    assert.equal(supervisor.activeInvocation, invocation);
  } finally {
    await supervisor.stop();
  }
}));

test("Supervisor stops old invocation before fresh replacement and withholds response", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), prompt("replacement", "fresh_invocation")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    await supervisor.start({ task: "do work" });
    const first = await supervisor.handleAgentToolCall("loopforge_next", submission);
    assert.equal(first.kind, "handoff");
    if (first.kind === "handoff") {
      assert.equal(first.previousInvocationId, "invocation-1");
      assert.equal(first.replacementInvocationId, "invocation-2");
    }
    assert.deepEqual(host.stops.map((stop) => stop.reason), ["fresh_invocation"]);
    assert.equal(host.starts[1]?.prompt, "replacement");
    assert.equal(supervisor.activeInvocationId, "invocation-2");
  } finally {
    await supervisor.stop();
  }
}));

test("Supervisor keeps same-round retry in the same invocation", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), prompt("retry", "same_round_retry")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    await supervisor.start({ task: "do work" });
    const result = await supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: initialHandle, evaluation: { decision: "complete" },
    });
    assert.equal(result.kind, "deliver");
    assert.match(result.result.content![0]!.text!, /retry/);
    if (result.kind === "deliver") assert.equal(result.invocationId, "invocation-1");
    assert.equal(host.starts.length, 1);
    assert.equal(host.stops.length, 0);
  } finally {
    await supervisor.stop();
  }
}));

test("audit separates agent reads, error results and exceptions without recording arguments", async () => tempWorkspace(async workspace => {
  const audit: Array<Record<string, unknown>> = [];
  const loopforge = new FakeLoopForge([prompt("private", "fresh_invocation"),
    { agentText: "文", content: [{ type: "text", text: "private receipt" }] }, { content: [] }, { content: [] },
    { content: [] }, { content: [] }, { isError: true, content: [] }]);
  const supervisor = new LoopForgeSupervisor({ host: new FakeHost(), loopforge, workspace, onAudit: event => audit.push(event) });
  try {
    await supervisor.start({});
    await supervisor.handleAgentToolCall("loopforge_status", { view: "memory", section: "revisions", memoryIds: ["private"] });
    await supervisor.handleAgentToolCall("loopforge_status", { view: "memory", section: "revisit" });
    await supervisor.handleAgentToolCall("loopforge_status", { view: "current", select: "handoff" });
    await supervisor.handleAgentToolCall("loopforge_status", { section: "revisit" });
    await supervisor.handleAgentToolCall("loopforge_status", { select: "details" });
    await supervisor.handleAgentToolCall("loopforge_status", { view: "private", section: "private", select: "private" });
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_status", { view: "history", select: "timeline", cursor: "private" }));
    const reads = audit.filter(e => e.type === "tool_result");
    assert.deepEqual(reads.map(e => [e.origin, e.view, e.section, e.outcome]), [
      ["agent", "memory", "revisions", "returned"], ["agent", "memory", "revisit", "returned"],
      ["agent", "current", undefined, "returned"], ["agent", "omitted", "revisit", "returned"],
      ["agent", "omitted", undefined, "returned"], ["agent", "unknown", undefined, "error"],
      ["agent", "history", undefined, "exception"],
    ]);
    assert.equal(reads[2]?.select, "handoff");
    assert.equal(reads[4]?.select, "details");
    assert.equal(reads[6]?.select, "timeline");
    assert.equal(reads[0]?.textUtf8Bytes, 3);
    assert.ok(!JSON.stringify(audit).includes("private"));
  } finally { await supervisor.stop(); }
}));

test("queued pause checks the live Stop inside the supervisor queue", async () => tempWorkspace(async workspace => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), { content: [] }]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    const invocation = await supervisor.start({});
    assert.ok(invocation);
    const event = { type: "turn_ended", reason: "response_completed" } as const;
    let valid = true;
    invocation.isCurrentTurnEnd = () => valid;
    const queued = supervisor.pause({ invocation, event });
    valid = false;
    assert.equal(await queued, undefined);
    assert.equal(supervisor.activeInvocation, invocation);
    assert.equal(host.stops.length, 0);
    valid = true;
    assert.ok(await supervisor.pause({ invocation, event }));
    assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_pause"]);
  } finally { await supervisor.stop(); }
}));

test("Supervisor keeps same-invocation continuation in the same Claude session and audits the boundary", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const audit: Array<Record<string, unknown>> = [];
  const loopforge = new FakeLoopForge([
    prompt("first", "fresh_invocation"),
    prompt("continuation", "same_invocation"),
  ]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, onAudit: (event) => audit.push(event) });
  try {
    await supervisor.start({ task: "do work" });
    const result = await supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: initialHandle, evaluation: { decision: "continue", next_context: "same_invocation" },
    });
    assert.equal(result.kind, "deliver");
    if (result.kind === "deliver") assert.equal(result.invocationId, "invocation-1");
    assert.equal(host.starts.length, 1);
    assert.equal(host.stops.length, 0);
    const event = audit.find((entry) => entry.type === "next_result");
    assert.equal(event?.next_context, "same_invocation");
    assert.equal(event?.contextMode, "same_invocation");
    assert.equal(event?.level, "l1");
    assert.equal(event?.sessionChanged, false);
  } finally {
    await supervisor.stop();
  }
}));

test("Supervisor resumes LoopForge and Claude together without declaring the model invocation lost", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const audit: Array<Record<string, unknown>> = [];
  const loopforge = new FakeLoopForge([{
    content: [
      { type: "text", text: "held L1 prompt" },
      { type: "text", text: JSON.stringify({
        contextMode: "same_invocation", contextReason: "agent_continuation", level: "l1",
      }) },
    ],
  }]);
  const supervisor = new LoopForgeSupervisor({
    host, loopforge, workspace, resumeSessionId: "claude-existing", onAudit: (event) => audit.push(event),
  });
  try {
    await supervisor.resume({ loopId: "loop-existing", invocationLost: false });
    assert.equal(host.starts[0]?.resumeSessionId, "claude-existing");
    assert.deepEqual(loopforge.arguments[0], { loopId: "loop-existing", invocationLost: false });
    const request = audit.find((event) => event.type === "loopforge_request");
    assert.equal(request?.invocationLost, false);
    const delivery = audit.find((event) => event.type === "prompt_result");
    assert.equal(delivery?.contextMode, "same_invocation");
    assert.equal(delivery?.level, "l1");
    assert.equal(delivery?.invocationLostExpected, false);
    assert.equal(delivery?.invocationLostCorrect, true);
    assert.equal(delivery?.claudeResumeUsed, true);
  } finally {
    await supervisor.stop();
  }
}));

test("Supervisor rejects a continuing LoopForge prompt if resume would invent a missing Claude conversation", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([{
    content: [
      { type: "text", text: "held L1 prompt" },
      { type: "text", text: JSON.stringify({
        contextMode: "same_invocation", contextReason: "agent_continuation", level: "l1",
      }) },
    ],
  }]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    await assert.rejects(supervisor.resume({ loopId: "loop-existing", invocationLost: false }), /needs the existing Claude session/);
    assert.equal(host.starts.length, 0);
  } finally {
    await supervisor.stop();
  }
}));

test("conflicting resume options never change core lifecycle state", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, resumeSessionId: "existing" });
  await assert.rejects(supervisor.resume({ loopId: "loop", invocationLost: true }), /Cannot declare invocationLost/);
  assert.deepEqual(loopforge.calls, []);
  assert.deepEqual(host.starts, []);
}));

test("a failed delivery never sends an unguarded pause or hides the original failure", async () => tempWorkspace(async (workspace) => {
  const submissionHandle = { sessionId: "session", roundId: "round", transactionId: "transaction" };
  for (const mode of ["old-server", "changed", "unreachable", "paused"]) {
    const host = new FakeHost();
    const requests: Array<{ name: string; args: Record<string, unknown> }> = [];
    const loopforge: LoopForgeMcpClient = {
      async listTools() {
        return [{ name: "loopforge_pause", inputSchema: { properties:
          mode === "old-server" ? { sessionId: {} } : { sessionId: {}, submissionHandle: {} } } }];
      },
      async callTool(name, args) {
        requests.push({ name, args });
        if (name === "loopforge_resume") return { content: [
          { type: "text", text: "fresh" },
          { type: "text", text: JSON.stringify({ ok: true, loopId: "loop", sessionId: "session",
            submissionHandle, contextMode: "fresh_invocation", contextReason: "first_round" }) },
        ] };
        if (mode === "unreachable") throw new Error("Lost pause receipt");
        return { isError: mode === "changed", content: [{ type: "text", text: JSON.stringify({
          ok: mode === "paused", sessionId: "session", status: "paused",
        }) }] };
      },
    };
    const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, resumeSessionId: "existing" });
    await assert.rejects(supervisor.resume({ loopId: "loop" }), (error: Error) => {
      assert.match(error.message, /Cannot resume a Claude transcript/);
      assert.match(error.message, mode === "paused" ? /paused the undelivered prompt/ : /Pause unconfirmed/);
      return true;
    });
    assert.deepEqual(requests.slice(1), mode === "old-server" ? [] : [
      { name: "loopforge_pause", args: { sessionId: "session", submissionHandle } },
    ]);
    assert.equal(host.starts.length, 0);
    assert.equal(supervisor.activeInvocation, undefined);
  }
}));

test("Supervisor fences queued old calls and waits for an atomic warm handoff", async () => tempWorkspace(async (workspace) => {
  let replaced!: () => void;
  let release!: () => void;
  const replacing = new Promise<void>((resolve) => { replaced = resolve; });
  const proceed = new Promise<void>((resolve) => { release = resolve; });
  class WarmHost extends FakeHost {
    async replaceInvocation(_old: InvocationHandle, input: InvocationInput): Promise<InvocationHandle> {
      replaced();
      await proceed;
      return this.startInvocation(input);
    }
  }
  const host = new WarmHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), prompt("replacement", "fresh_invocation")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  try {
    const old = await supervisor.start({ task: "do work" });
    assert.ok(old);
    const handoff = supervisor.handleAgentToolCall("loopforge_next", submission);
    // Captures the old invocation id before the first call enters its queue.
    const stale = supervisor.handleAgentToolCall("loopforge_status", {});
    const staleCheck = assert.rejects(stale, /inactive or stale/);
    await replacing;
    const next = supervisor.nextInvocation(old.invocationId);
    release();
    assert.equal((await handoff).kind, "handoff");
    await staleCheck;
    assert.equal((await next)?.invocationId, "invocation-2");
    assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_next"]);
    assert.deepEqual(host.starts[0]?.bridge, host.starts[1]?.bridge);
    assert.equal(host.stops.length, 0);
  } finally { release(); await supervisor.stop(); }
}));

test("Supervisor hard-stops Claude before pausing the current LoopForge session", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([
    prompt("first", "fresh_invocation"),
    { content: [{ type: "text", text: "paused" }] },
  ]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  await supervisor.start({ task: "do work" });
  assert.equal(supervisor.activeLoopIdValue, "loop-first");
  assert.equal(supervisor.activeLoopSessionId, "session-first");

  const result = await supervisor.pause();

  assert.equal(result?.content?.[0]?.text, "paused");
  assert.deepEqual(host.stops.map((stop) => stop.reason), ["user_interrupt"]);
  assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_pause"]);
  assert.deepEqual(loopforge.arguments[1], { sessionId: "session-first" });
  assert.equal(supervisor.activeInvocationId, undefined);
  assert.equal(supervisor.activeLoopIdValue, undefined);
}));

test("a stalled or paused round never triggers the terminal callback", async () => tempWorkspace(async workspace => {
  for (const sessionStatus of ["paused", "stalled"]) {
    const host = new FakeHost();
    const inactive = { content: [{ type: "text", text: JSON.stringify({ ok: true, sessionStatus }) }] };
    const loopforge = new FakeLoopForge([inactive, prompt("first", "fresh_invocation"), inactive]);
    const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace,
      onTerminalResult: () => assert.fail("inactive result reported as a stop") });
    await assert.rejects(supervisor.resume({ loopId: "loop-first" }), new RegExp(sessionStatus));
    assert.equal(host.starts.length, 0);
    await supervisor.start({ task: "work" });
    const parked = await supervisor.handleAgentToolCall("loopforge_next", submission);
    assert.equal(parked.kind, "paused");
    assert.equal(supervisor.pausedAtSuccessor, false);
    assert.equal(supervisor.activeInvocation, undefined);
  }
}));

test("a stop for a different transaction cannot fire a terminal callback or trigger another write", async () => tempWorkspace(async workspace => {
  const host = new FakeHost();
  const stop = { ok: true, sessionId: initialHandle.sessionId, sessionStatus: "stopped", stopReason: "completed",
    submission_receipt: { decision: "complete", disposition: "stopped", record: "committed",
      entered_history: true, round_id: initialHandle.roundId, transaction_id: "other", loop_stop_reason: "completed" } };
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"),
    { content: [{ type: "text", text: JSON.stringify(stop) }] }]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace,
    onTerminalResult: () => assert.fail("wrong terminal") });
  try {
    const invocation = await supervisor.start({ task: "work" });
    const result = await supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: initialHandle, evaluation: { decision: "complete" },
    });
    assert.equal(result.kind, "deliver");
    assert.equal(JSON.parse(result.result.content![0]!.text!).error.code, "outcome_unknown");
    assert.equal(supervisor.activeInvocation, invocation);
    assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_next"]);
  } finally { await supervisor.stop(); }
}));

test("a failed restore retires the host only after an explicit stall and never reports completion", async () => tempWorkspace(async workspace => {
  const host = new FakeHost();
  const error = (body: object) => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, ...body }) }] });
  const preflight = error({ error: { code: "recovery_unavailable" } });
  const stalled = error({ sessionStatus: "stalled", error: { code: "recovery_unavailable",
    details: { directive_transaction_id: "committed" } } });
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), preflight, stalled]);
  const events: string[] = [];
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace,
    onInactiveResult: status => events.push(status), onTerminalResult: () => assert.fail("unexpected terminal") });
  try {
    const invocation = await supervisor.start({ task: "work" });
    const args = { submissionHandle: initialHandle, recovery: { target_checkpoint_id: "ck-1", reason: "restore" } };
    assert.equal((await supervisor.handleAgentToolCall("loopforge_next", args)).kind, "deliver");
    assert.equal(supervisor.activeInvocation, invocation);
    assert.equal((await supervisor.handleAgentToolCall("loopforge_next", args)).kind, "paused");
    assert.equal(supervisor.activeInvocation, undefined);
    assert.deepEqual(events, ["stalled"]);
    assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_next", "loopforge_next"]);
    assert.equal(host.stops.length, 1);
  } finally { await supervisor.stop(); }
}));

test("startup reports a stable refusal code without echoing the private payload", async () => tempWorkspace(async workspace => {
  const host = new FakeHost();
  const error = { code: "state_unavailable", message: "private payload", details: { response: "secret" } };
  const loopforge = new FakeLoopForge([{ isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error }) }] }]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  await assert.rejects(supervisor.resume({ loopId: "missing" }), (err: Error) => {
    assert.match(err.message, /state_unavailable.*workspace/);
    assert.doesNotMatch(err.message, /private payload|secret/);
    return true;
  });
  assert.equal(host.starts.length, 0);
}));

test("Supervisor returns a persisted terminal result from resume without starting an Agent", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const terminal = {
    content: [{
      type: "text",
      text: JSON.stringify({ ok: true, stopReason: "completed", sessionStatus: "stopped", record: "committed" }),
    }],
  };
  const loopforge = new FakeLoopForge([terminal]);
  const delivered: unknown[] = [];
  const supervisor = new LoopForgeSupervisor({
    host,
    loopforge,
    workspace,
    onTerminalResult: (result) => delivered.push(result),
  });

  const invocation = await supervisor.resume({ loopId: "loop-completed" });

  assert.equal(invocation, undefined);
  assert.deepEqual(loopforge.calls, ["loopforge_resume"]);
  assert.deepEqual(loopforge.arguments[0], { loopId: "loop-completed" });
  assert.equal(host.starts.length, 0);
  assert.equal(delivered.length, 1);
  assert.equal(supervisor.activeInvocationId, undefined);
}));

test("Supervisor drives the real Claude-facing bridge through a fresh handoff", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const loopforge = new FakeLoopForge([
    prompt("first", "fresh_invocation"),
    prompt("replacement", "fresh_invocation"),
  ]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  let child: ChildProcessWithoutNullStreams | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  try {
    await supervisor.start({ task: "do work" });
    const bridge = host.starts[0]?.bridge;
    assert.ok(bridge);
    const bridgePath = bridge.args[0];
    assert.ok(bridgePath);
    child = spawn(process.execPath, [bridgePath], {
      env: { ...process.env, ...bridge.env },
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    child.stdout.setEncoding("utf8");
    const childLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines = childLines;
    host.onStop = () => { child?.kill(); };
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    await nextLine(childLines);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    await nextLine(childLines);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "loopforge_next", arguments: submission } })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(host.stops[0]?.reason, "fresh_invocation");
    assert.equal(host.starts[1]?.prompt, "replacement");
    assert.equal(supervisor.activeInvocationId, "invocation-2");
  } finally {
    lines?.close();
    if (child && child.exitCode === null) {
      await terminateChild(child);
    }
    await supervisor.stop();
  }
}));

for (const missing of ["toolResultInterception", "promptDeliveryConfirmation"] as const) test(`Supervisor refuses to mutate LoopForge without ${missing}`, async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost({ ...capabilities, [missing]: false });
  const loopforge = new FakeLoopForge([prompt("must not start", "fresh_invocation")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  await assert.rejects(() => supervisor.start({ task: "do work" }), (error: unknown) => {
    assert.ok(error instanceof AutomaticBoundaryUnavailableError);
    assert.deepEqual(error.missing, [missing]);
    return true;
  });
  assert.deepEqual(loopforge.calls, []);
  assert.equal(host.starts.length, 0);
}));

test("Supervisor forwards no LoopForge call while execution is busy and rejects late admissions", async () => tempWorkspace(async (workspace) => {
  const { ClaudeExecutionBoundary } = await import("../src/hosts/claude-execution.js");
  const execution = new ClaudeExecutionBoundary("loopforge-adapter");
  class GuardedHost extends FakeHost {
    beginToolCall(_handle: InvocationHandle, name: string, admission?: string): () => void { return execution.begin(name, admission); }
  }
  const host = new GuardedHost();
  const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), prompt("retry", "same_round_retry")]);
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
  const event = (hook_event_name: string, tool_use_id: string, tool_name: string) => ({ hook_event_name, tool_use_id, tool_name, session_id: "native", cwd: workspace });
  try {
    await supervisor.start({});
    execution.preTool(event("PreToolUse", "work", "mcp__external__slow"));
    const admitted = execution.preTool(event("PreToolUse", "submit", "mcp__loopforge-adapter__loopforge_next")).adapterAdmission as string;
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_next", {}, admitted), /must finish/);
    assert.deepEqual(loopforge.calls, ["loopforge_start"]);
    assert.equal(host.stops.length, 0);
    assert.equal(host.starts.length, 1);
    execution.observe(event("PostToolUse", "work", "mcp__external__slow"));
    const result = await supervisor.handleAgentToolCall("loopforge_next", { submissionHandle: initialHandle, evaluation: "untouched" }, admitted);
    assert.equal(result.kind, "deliver");
    assert.deepEqual(loopforge.arguments.at(-1), { submissionHandle: initialHandle, evaluation: "untouched" });
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_next", {}, admitted), /no current/);
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_next", {}), /no current/);
    assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_next"]);
    assert.equal(host.starts.length, 1);
  } finally { await supervisor.stop(); }
}));

test("Supervisor refreshes held L2 prompts without consuming a second fresh boundary", async () => tempWorkspace(async (workspace) => {
  const host = new FakeHost();
  const submissionHandle = { sessionId: "s", roundId: "r", transactionId: "t" };
  const held = (text: string, extra = {}) => ({ content: [
    { type: "text", text },
    { type: "text", text: JSON.stringify({
      ok: true, contextMode: "fresh_invocation", contextReason: "first_round", level: "l2",
      submissionHandle: { ...submissionHandle, transactionId: text }, ...extra,
    }) },
  ] });
  const updates = [held("dream", { dream: { applied: true, delivery: "full" } }),
    held("instruction", { incoming: { status: "stored", localRef: "u1" }, inputDelivery: "prepared" }), held("answer")];
  const latest = { ...submissionHandle, transactionId: "answer" };
  const loopforge = new FakeLoopForge([held("t"), ...updates, held("successor", transition("fresh_invocation", latest))]);
  const audit: Array<Record<string, unknown>> = [];
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, operatorAvailable: true, onAudit: event => audit.push(event) });
  try {
    const first = await supervisor.start({ task: "do work" });
    assert.ok(first);
    const calls = [
      ["loopforge_dream", { submissionHandle }],
      ["loopforge_next", { submissionHandle: { ...submissionHandle, transactionId: "dream" }, currentUserInstruction: "updated" }],
      ["loopforge_operator_assist", { submissionHandle: { ...submissionHandle, transactionId: "instruction" },
        operation: "respond", requestId: "q", response: "Continue" }],
    ] as const;
    for (const [i, [name, args]] of calls.entries()) {
      const route = await supervisor.handleAgentToolCall(name, args);
      assert.equal(route.kind, "deliver");
      if (route.kind === "deliver") assert.equal(route.result, updates[i]);
      assert.equal(supervisor.activeInvocation, first);
    }
    assert.equal(host.starts.length, 1);
    assert.equal(host.stops.length, 0);
    const refresh = audit.filter(event => event.type === "next_result");
    assert.equal(refresh.length, 1);
    for (const event of refresh) {
      assert.equal(event.contextMode, "fresh_invocation");
      assert.equal(event.sessionChanged, false);
      assert.equal(event.route, "deliver");
    }
    const route = await supervisor.handleAgentToolCall("loopforge_next", { ...submission, submissionHandle: latest });
    assert.equal(route.kind, "handoff");
    assert.equal(host.starts.length, 2);
  } finally { await supervisor.stop(); }
}));

test("an indeterminate next result tells the caller to reconcile without retiring or retrying", async () =>
  tempWorkspace(async workspace => {
    const host = new FakeHost();
    const loopforge = new FakeLoopForge([prompt("first", "fresh_invocation"), { content: [] }]);
    const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace });
    try {
      await supervisor.start({ task: "verify" });
      const result = await supervisor.handleAgentToolCall("loopforge_next", submission);
      assert.equal(result.kind, "deliver");
      assert.equal(result.result.isError, true);
      assert.match(result.result.content![0]!.text!, /loopforge_status/);
      assert.deepEqual(loopforge.calls, ["loopforge_start", "loopforge_next"]);
      assert.equal(host.stops.length, 0);
    } finally { await supervisor.stop(); }
  }));
