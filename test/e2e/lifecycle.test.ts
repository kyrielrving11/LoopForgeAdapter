import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { InvocationHandle, InvocationInput } from "../../src/host/contracts.js";
import { ScriptedHost, ControlledHost, client, inspect, lifecycleE2eSkip, live, workspace } from "../fixtures/lifecycle.js";
import { LoopForgeMcpBridge, type LoopForgeMcpClient, type McpToolDefinition } from "../../src/mcp/bridge.js";
import { classifyLoopForgeNextResult, type McpToolResult } from "../../src/mcp/loopforge-result.js";
import { LoopForgeSupervisor } from "../../src/supervisor.js";
import { StdioMcpClient } from "../../src/mcp/stdio-client.js";

class DropCommittedResponseClient implements LoopForgeMcpClient {
  constructor(private readonly inner: LoopForgeMcpClient) {}

  listTools(): Promise<McpToolDefinition[]> {
    return this.inner.listTools();
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const result = await this.inner.callTool(name, args);
    if (name === "loopforge_next") {
      throw new Error("Simulated adapter loss after LoopForge committed the round");
    }
    return result;
  }
}

function submissionHandle(host: ScriptedHost): Record<string, unknown> {
  const value = host.starts[0]?.metadata.submissionHandle;
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

test("real LoopForge MCP keeps workspace continuity across a fresh round", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const loopforge = client(project);
  const host = new ScriptedHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace: project });
  try {
    await supervisor.start({
      loopId,
      task: "Create one marker, then continue to a second round.",
    });
    writeFileSync(path.join(project, "round-one.txt"), "ROUND_ONE_DONE", "utf8");

    const decision = await supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: submissionHandle(host),
      evaluation: {
        decision: "continue",
        output_summary: "Created and checked the Round 1 marker.",
        next_context: "fresh_invocation",
        memory_patch: { upsert: [], remove: [] },
      },
    });

    assert.equal(decision.kind, "handoff");
    assert.equal(host.starts.length, 2);
    assert.equal(host.starts[1]?.metadata.contextMode, "fresh_invocation");
    assert.equal(host.starts[1]?.metadata.contextReason, "agent_requested");
    assert.match(host.starts[1]?.prompt ?? "", /Round 2/);

    const state = await inspect(project, loopId);
    assert.deepEqual(state.rounds, [1]);
    assert.equal(state.session.entry.loop_lineage.current_round, 2);
    assert.equal(state.session.entry.loop_lineage.round_snapshot.phase, "prompted");
    assert.equal(state.session.entry.loop_lineage.status, "running");
    assert.equal(
      readFileSync(path.join(project, "round-one.txt"), "utf8"),
      "ROUND_ONE_DONE",
    );
  } finally {
    await supervisor.pause().catch(() => undefined);
    await supervisor.stop("adapter_error").catch(() => undefined);
    await loopforge.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("real LoopForge L1 same_invocation prompt stays in the current host invocation", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const loopforge = client(project);
  const host = new ScriptedHost();
  const audit: Array<Record<string, unknown>> = [];
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace: project, onAudit: (event) => audit.push(event) });
  try {
    await supervisor.start({ loopId, task: "Make progress through two rounds." });
    const originalInvocationId = supervisor.activeInvocationId;
    const result = await supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: submissionHandle(host),
      evaluation: {
        decision: "continue",
        output_summary: "Round 1 is committed; continue in the current conversation.",
        next_context: "same_invocation",
        memory_patch: { upsert: [], remove: [] },
      },
    });

    assert.equal(result.kind, "deliver");
    assert.equal(supervisor.activeInvocationId, originalInvocationId);
    assert.equal(host.starts.length, 1);
    assert.equal(host.stops.length, 0);
    if (result.kind === "deliver") {
      const metadata = JSON.parse(result.result.content?.[1]?.text ?? "{}") as Record<string, unknown>;
      assert.equal(metadata.contextMode, "same_invocation");
      assert.equal(metadata.level, "l1");
    }
    const delivery = audit.find((event) => event.type === "next_result");
    assert.equal(delivery?.next_context, "same_invocation");
    assert.equal(delivery?.contextMode, "same_invocation");
    assert.equal(delivery?.level, "l1");
    assert.equal(delivery?.sessionChanged, false);
  } finally {
    await supervisor.pause().catch(() => undefined);
    await supervisor.stop("adapter_error").catch(() => undefined);
    await loopforge.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("real LoopForge operator answer refreshes L2 in place and the new handle commits", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const loopforge = client(project);
  const host = new ScriptedHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace: project, operatorAvailable: true });
  try {
    await supervisor.start({ loopId, task: "Ask for operator guidance." });
    assert.doesNotMatch(host.starts[0]?.bridge?.instructions ?? "", /g-[a-f0-9]+/);
    assert.match(host.starts[0]?.bridge?.instructions ?? "", /loopforge_next/);
    const initialHandle = submissionHandle(host);
    const requested = await supervisor.handleAgentToolCall("loopforge_operator_assist", {
      operation: "request",
      submissionHandle: initialHandle,
      question: "Should I continue?",
      blocker: "The next action needs an operator decision.",
    });
    assert.equal(requested.kind, "deliver");
    const requestBody = JSON.parse(requested.result.content?.[0]?.text ?? "{}");
    assert.equal(requestBody.pauseReason, "operator_assistance");
    assert.equal(typeof requestBody.requestId, "string");

    const answered = await supervisor.handleAgentToolCall("loopforge_operator_assist", {
      operation: "respond",
      submissionHandle: initialHandle,
      requestId: requestBody.requestId,
      response: "Continue with the conservative option.",
    });
    assert.equal(answered.kind, "deliver");
    assert.equal(host.starts.length, 1);
    assert.deepEqual(host.stops, []);
    const answeredPrompt = classifyLoopForgeNextResult(answered.result);
    assert.equal(answeredPrompt.kind, "prompt");
    if (answeredPrompt.kind === "prompt") {
      assert.equal(answeredPrompt.metadata.contextMode, "fresh_invocation");
      assert.equal(answeredPrompt.metadata.contextReason, "first_round");
      const handle = answeredPrompt.metadata.submissionHandle;
      assert.notDeepEqual(handle, initialHandle);
      assert.doesNotMatch(answeredPrompt.prompt, /## New conversation|How to Complete/);
      const duplicate = await supervisor.handleAgentToolCall("loopforge_operator_assist", {
        operation: "respond", submissionHandle: handle, requestId: requestBody.requestId,
        response: "Continue with the conservative option.",
      });
      assert.equal(duplicate.kind, "deliver");
      assert.equal(duplicate.result.content?.length, 1);
      assert.equal(JSON.parse(duplicate.result.content![0]!.text!).answeredRequestId, requestBody.requestId);
      assert.doesNotMatch(JSON.stringify(duplicate.result), /conservative option|submission_receipt/);
      assert.equal(host.starts.length, 1);
      const completed = await supervisor.handleAgentToolCall("loopforge_next", {
        submissionHandle: handle,
        evaluation: { decision: "complete", memory_patch: {} },
      });
      assert.equal(completed.kind, "terminal");
      assert.equal(JSON.parse(completed.result.content?.[0]?.text ?? "{}").stopReason, "completed");
    }
  } finally {
    await supervisor.stop("adapter_error").catch(() => undefined);
    await loopforge.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("real LoopForge pause and resume redeliver the same held round", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const firstClient = client(project);
  const firstHost = new ScriptedHost();
  const firstSupervisor = new LoopForgeSupervisor({ host: firstHost, loopforge: firstClient, workspace: project });
  try {
    await firstSupervisor.start({ loopId, task: "Pause before doing any work." });
    const firstPrompt = firstHost.starts[0]?.prompt;
    const paused = await firstSupervisor.pause();
    assert.ok(paused);
    await firstClient.close();

    const resumedClient = client(project);
    const resumedHost = new ScriptedHost();
    const resumedSupervisor = new LoopForgeSupervisor({
      host: resumedHost,
      loopforge: resumedClient,
      workspace: project,
    });
    try {
      await resumedSupervisor.resume({ loopId, invocationLost: true });
      assert.equal(resumedHost.starts.length, 1);
      assert.equal(resumedHost.starts[0]?.prompt, firstPrompt);
      assert.equal(resumedHost.starts[0]?.metadata.contextMode, "fresh_invocation");
      assert.equal(resumedHost.starts[0]?.metadata.contextReason, "first_round");

      const state = await inspect(project, loopId);
      assert.deepEqual(state.rounds, []);
      assert.equal(state.session.entry.loop_lineage.current_round, 1);
      assert.equal(state.session.entry.loop_lineage.status, "running");
      assert.equal(state.session.entry.loop_lineage.round_snapshot.attempt, 1);
    } finally {
      await resumedSupervisor.pause().catch(() => undefined);
      await resumedSupervisor.stop("adapter_error").catch(() => undefined);
      await resumedClient.close().catch(() => undefined);
    }
  } finally {
    await firstSupervisor.stop("adapter_error").catch(() => undefined);
    await firstClient.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("a refused transcript leaves a paused Dream recoverable without a round or workspace change", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const first = client(project);
  const second = client(project);
  const third = client(project);
  const host = new ScriptedHost();
  const initial = new LoopForgeSupervisor({ host, loopforge: first, workspace: project });
  const retryHost = new ScriptedHost();
  const retry = new LoopForgeSupervisor({ host: retryHost, loopforge: third, workspace: project });
  try {
    const original = await initial.start({ loopId, task: "Keep existing work." });
    assert.ok(original);
    await initial.handleAgentToolCall("loopforge_dream", {
      submissionHandle: submissionHandle(host), delivery: "effect",
      memory_patch: { upsert: [{ id: "order", text: "Retain stable ordering." }] },
    });
    writeFileSync(path.join(project, "marker"), "before pause");
    await initial.pause();
    await first.close();
    const blockedHost = new ScriptedHost();
    const blocked = new LoopForgeSupervisor({
      host: blockedHost, loopforge: second, workspace: project, resumeSessionId: original.sessionId,
    });
    await assert.rejects(blocked.resume({ loopId }), /Cannot resume a Claude transcript.*paused the undelivered prompt/);
    assert.equal(blockedHost.starts.length, 0);
    await second.close();
    const state = await inspect(project, loopId);
    assert.equal(state.session.entry.loop_lineage.status, "paused");
    assert.equal(state.session.entry.loop_lineage.round_snapshot.attempt, 1);
    assert.deepEqual(state.rounds, []);
    await retry.resume({ loopId, invocationLost: true });
    assert.doesNotMatch(retryHost.starts[0]!.prompt, /Retain stable ordering/);
    const memory = await third.callTool("loopforge_status", { loopId, view: "memory", memoryIds: ["order"] });
    assert.match(JSON.stringify(memory.content), /Retain stable ordering/);
    assert.equal(retryHost.starts[0]!.metadata.round, 1);
    assert.equal(readFileSync(path.join(project, "marker"), "utf8"), "before pause");
  } finally {
    await initial.stop().catch(() => undefined);
    await retry.pause().catch(() => undefined);
    await Promise.all([first.close(), second.close(), third.close()]);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("a late startup error cannot pause a newer live transaction in real MCP", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const core = client(project);
  const competing = client(project);
  let revised: unknown;
  class DelayedFailure extends ScriptedHost {
    async startInvocation(input: InvocationInput): Promise<InvocationHandle> {
      // Another caller using the same client revises the held transaction
      // while the host is still waiting for delivery confirmation.
      const revision = await core.callTool("loopforge_dream", {
        submissionHandle: input.metadata.submissionHandle, delivery: "effect",
        memory_patch: { upsert: [{ id: "later", text: "A later update." }] },
      });
      revised = JSON.parse(revision.content![0]!.text!).submissionHandle;
      assert.ok(revised);
      assert.notDeepEqual(revised, input.metadata.submissionHandle);
      throw new Error("Late confirmation failure");
    }
  }
  const supervisor = new LoopForgeSupervisor({ host: new DelayedFailure(), loopforge: core, workspace: project });
  try {
    await assert.rejects(supervisor.start({ loopId, task: "Do not undo concurrent work." }),
      /Late confirmation failure.*Pause unconfirmed/);
    const otherHost = new ScriptedHost();
    const other = new LoopForgeSupervisor({ host: otherHost, loopforge: competing, workspace: project });
    await assert.rejects(other.resume({ loopId, invocationLost: true }), /lease conflict/);
    assert.equal(otherHost.starts.length, 0);
    const conflict = await competing.callTool("loopforge_resume", { loopId, invocationLost: true });
    assert.equal(conflict.isError, true, conflict.content?.at(-1)?.text ?? "Missing conflict result");
    assert.equal(JSON.parse(conflict.content![0]!.text!).error.code, "lease_conflict");
    const status = await core.callTool("loopforge_status", { loopId, view: "handle" });
    const current = JSON.parse(status.content![0]!.text!);
    assert.equal(current.status, "running");
    assert.deepEqual(current.submissionHandle, revised);
    assert.deepEqual((await inspect(project, loopId)).rounds, []);
    const finish = await core.callTool("loopforge_next", { submissionHandle: revised,
      evaluation: { decision: "complete", memory_patch: {} } });
    assert.equal(JSON.parse(finish.content![0]!.text!).stopReason, "completed");
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
  } finally {
    await supervisor.stop().catch(() => undefined);
    await Promise.all([core.close(), competing.close()]);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("failed fresh host delivery pauses the new attempt and never re-submits the committed round", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const first = client(project);
  const second = client(project);
  class FailingHost extends ScriptedHost {
    async replaceInvocation(): Promise<InvocationHandle> { throw new Error("Session confirmation timed out"); }
  }
  const host = new FailingHost();
  const initial = new LoopForgeSupervisor({ host, loopforge: first, workspace: project });
  const replacement = new ScriptedHost();
  const retry = new LoopForgeSupervisor({ host: replacement, loopforge: second, workspace: project });
  try {
    await initial.start({ loopId, task: "Verify delivery." });
    await assert.rejects(initial.handleAgentToolCall("loopforge_next", {
      submissionHandle: submissionHandle(host),
      evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} },
    }), /Session confirmation timed out.*paused the undelivered prompt/);
    assert.equal(initial.activeInvocation, undefined);
    await first.close();
    const state = await inspect(project, loopId);
    assert.equal(state.session.entry.loop_lineage.status, "paused");
    assert.deepEqual(state.rounds, [1]);
    await retry.resume({ loopId, invocationLost: true });
    assert.equal(replacement.starts[0]!.metadata.round, 2);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
  } finally {
    await initial.stop().catch(() => undefined);
    await retry.pause().catch(() => undefined);
    await Promise.all([first.close(), second.close()]);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("resume reconciles a committed round when its MCP response is lost", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const initialClient = client(project);
  let resumedClient: StdioMcpClient | undefined;
  let supervisor: LoopForgeSupervisor | undefined;
  try {
    const started = await initialClient.callTool("loopforge_start", {
      loopId,
      task: "Commit Round 1 and continue to Round 2.",
    });
    const startedPrompt = classifyLoopForgeNextResult(started);
    assert.equal(startedPrompt.kind, "prompt");
    if (startedPrompt.kind !== "prompt") return;

    const bridge = new LoopForgeMcpBridge(new DropCommittedResponseClient(initialClient));
    await assert.rejects(() => bridge.callAgentTool("loopforge_next", {
      submissionHandle: startedPrompt.metadata.submissionHandle,
      evaluation: {
        decision: "continue",
        output_summary: "Round 1 was committed; the MCP response was intentionally lost.",
        next_context: "fresh_invocation",
        memory_patch: { upsert: [], remove: [] },
      },
    }), /Simulated adapter loss/);

    const committed = await inspect(project, loopId);
    assert.deepEqual(committed.rounds, [1]);
    assert.equal(committed.session.entry.loop_lineage.current_round, 2);
    assert.equal(committed.session.entry.loop_lineage.round_snapshot.phase, "prompted");

    await initialClient.close();
    resumedClient = client(project);
    const host = new ScriptedHost();
    supervisor = new LoopForgeSupervisor({ host, loopforge: resumedClient, workspace: project });
    await supervisor.resume({ loopId, invocationLost: true });

    assert.equal(host.starts.length, 1);
    assert.equal(host.starts[0]?.metadata.contextMode, "fresh_invocation");
    assert.equal(host.starts[0]?.metadata.contextReason, "agent_requested");
    assert.match(host.starts[0]?.prompt ?? "", /Round 2/);

    const recovered = await inspect(project, loopId);
    assert.deepEqual(recovered.rounds, [1]);
    assert.equal(recovered.session.entry.loop_lineage.current_round, 2);
    assert.equal(recovered.session.entry.loop_lineage.status, "running");
  } finally {
    await supervisor?.pause().catch(() => undefined);
    await supervisor?.stop("adapter_error").catch(() => undefined);
    await resumedClient?.close().catch(() => undefined);
    await initialClient.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("resume surfaces a committed terminal result without starting another Agent", { skip: lifecycleE2eSkip }, async () => {
  const project = workspace();
  const loopId = randomUUID();
  const initialClient = client(project);
  let resumedClient: StdioMcpClient | undefined;
  let supervisor: LoopForgeSupervisor | undefined;
  try {
    const started = await initialClient.callTool("loopforge_start", {
      loopId,
      task: "Complete this final-round recovery check.",
    });
    const startedPrompt = classifyLoopForgeNextResult(started);
    assert.equal(startedPrompt.kind, "prompt");
    if (startedPrompt.kind !== "prompt") return;

    const bridge = new LoopForgeMcpBridge(new DropCommittedResponseClient(initialClient));
    await assert.rejects(() => bridge.callAgentTool("loopforge_next", {
      submissionHandle: startedPrompt.metadata.submissionHandle,
      evaluation: {
        decision: "complete",
        output_summary: "The final-round recovery check is complete.",
        memory_patch: { upsert: [], remove: [] },
      },
    }), /Simulated adapter loss/);

    const committed = await inspect(project, loopId);
    assert.deepEqual(committed.rounds, [1]);
    assert.equal(committed.session.entry.loop_lineage.status, "stopped");

    await initialClient.close();
    resumedClient = client(project);
    const host = new ScriptedHost();
    const terminalResults: McpToolResult[] = [];
    supervisor = new LoopForgeSupervisor({
      host,
      loopforge: resumedClient,
      workspace: project,
      onTerminalResult: (result) => terminalResults.push(result),
    });
    const invocation = await supervisor.resume({ loopId, invocationLost: true });

    assert.equal(invocation, undefined);
    assert.equal(host.starts.length, 0);
    assert.equal(terminalResults.length, 1);
    assert.equal(supervisor.activeInvocationId, undefined);

    const recovered = await inspect(project, loopId);
    assert.deepEqual(recovered.rounds, [1]);
    assert.equal(recovered.session.entry.loop_lineage.status, "stopped");
  } finally {
    await supervisor?.stop("adapter_error").catch(() => undefined);
    await resumedClient?.close().catch(() => undefined);
    await initialClient.close().catch(() => undefined);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("controlled fresh successor and L1 continuation, compact reads, stale peer and lost activation reply",
  { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID();
  const core = client(project), outsider = client(project);
  const host = new ControlledHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge: core, workspace: project });
  const request = core.hostRequest.bind(core);
  let drop = false;
  core.hostRequest = async command => {
    const reply = await request(command);
    if (drop && command.action === "activate") { drop = false; throw new Error("lost confirmation"); }
    return reply;
  };
  try {
    await supervisor.start({ loopId, task: "Continue the unfinished analysis." });
    const first = await live(core, loopId);
    const oldCompact = host.compact!;
    const before = await oldCompact();
    assert.doesNotMatch(before, /unfinished analysis/);
    assert.match(before, /loopforge_status/);
    assert.doesNotMatch(before, /select=task|view=handle/);
    assert.equal(await oldCompact(), before);
    assert.deepEqual(await live(core, loopId), first);
    const previous = (await request({ action: "inspect", loopId })).control as Record<string, unknown>;
    drop = true;
    const restart = await supervisor.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "continue", next_context: "fresh_invocation", memory_patch: {} } });
    assert.equal(restart.kind, "handoff");
    assert.equal(host.starts[1]!.metadata.contextReason, "agent_requested");
    await assert.rejects(oldCompact(), /inactive/);
    const second = await live(core, loopId);
    assert.notEqual(second.roundId, first.roundId);
    assert.notEqual(second.transactionId, first.transactionId);
    await assert.rejects(outsider.callTool("loopforge_resume", { loopId }), /Inactive host/);
    // Supply a current work handle but the old transport ownership.
    const stale = core as unknown as { generation: number; instanceId: string };
    const generation = stale.generation, instanceId = stale.instanceId;
    stale.generation = Number(previous.generation);
    stale.instanceId = (previous.instance as { instanceId: string }).instanceId;
    try {
      for (const name of ["next", "dream", "checkpoint", "operator_assist", "pause", "stop"]) {
        await assert.rejects(core.callTool("loopforge_" + name, name === "stop" || name === "pause" ?
          { sessionId: second.sessionId } : { submissionHandle: second }), /Inactive host/);
      }
    } finally { stale.generation = generation; stale.instanceId = instanceId; }
    const submit = await supervisor.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "continue", next_context: "same_invocation", output_summary: "Incomplete analysis.", memory_patch: {} } });
    assert.equal(submit.kind, "deliver");
    const current = await host.compact!();
    assert.doesNotMatch(current, /unfinished analysis|Incomplete analysis/);
    assert.match(current, /loopforge_status/);
    assert.doesNotMatch(current, /select=handoff|view=handle/);
    assert.equal(host.starts.length, 2);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1, 2]);
  } finally {
    await supervisor.stop().catch(() => undefined);
    await Promise.all([core.close(), outsider.close()]);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("trusted input order, duplicate and revision during successor handoff",
  { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID();
  const core = client(project), host = new ControlledHost();
  const supervisor = new LoopForgeSupervisor({ host, loopforge: core, workspace: project, trustedRequests: true });
  const input = (id: string) => ({ sourceKey: { source: "desk", messageId: id, revision: "1" },
    requestId: id, original: "Check " + id, relation: { kind: "new" as const } });
  try {
    await supervisor.start({ loopId, task: "Handle incoming edits." });
    await supervisor.receiveRequest(input("Q17"), 1);
    await supervisor.receiveRequest(input("Q18"), 2);
    await assert.rejects(supervisor.receiveRequest(input("Q18"), 2), /Unknown event order/);
    const duplicate = await supervisor.receiveRequest(input("Q18"), 4);
    assert.equal(duplicate.incoming.status, "duplicate");
    await supervisor.receiveRequest(input("Q20"), 8);
    assert.equal(host.starts.length, 1);
    let correction: Promise<unknown> | undefined;
    host.beforeDelivery = () => {
      host.beforeDelivery = undefined;
      correction = supervisor.receiveRequest({ ...input("Q20"), original: "Use corrected data.",
        sourceKey: { ...input("Q20").sourceKey, revision: "2" },
        relation: { kind: "replace", target: input("Q20").sourceKey, range: { whole: true } } }, 9);
    };
    await assert.rejects(supervisor.handleAgentToolCall("loopforge_next",
      { evaluation: {
        decision: "continue", next_context: "fresh_invocation", memory_patch: {} } }), /Superseded/);
    await correction;
    assert.equal(host.starts.length, 3);
    assert.match(host.starts.at(-1)!.prompt, /Use corrected data/);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
  } finally {
    await supervisor.stop().catch(() => undefined);
    await core.close();
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});

test("controlled cold recovery persists generation and original reason across different MCP processes",
  { skip: lifecycleE2eSkip }, async () => {
  const project = workspace(), loopId = randomUUID();
  const core = client(project), next = client(project);
  const first = new LoopForgeSupervisor({ host: new ControlledHost(), loopforge: core, workspace: project });
  const host = new ControlledHost();
  const second = new LoopForgeSupervisor({ host, loopforge: next, workspace: project });
  try {
    await first.start({ loopId, task: "Keep the working draft." });
    await first.handleAgentToolCall("loopforge_next", {
      evaluation: { decision: "continue", next_context: "same_invocation", memory_patch: {} } });
    await first.pause();
    await core.close();
    await second.resume({ loopId, invocationLost: true });
    const state = (await next.hostRequest({ action: "inspect", loopId })).control as Record<string, unknown>;
    assert.equal(state.generation, 2);
    assert.equal(state.cause, "lost");
    assert.equal(state.originalReason, "agent_continuation");
    assert.equal(host.starts[0]!.metadata.contextReason, "invocation_recovery");
    const notice = await host.compact!();
    assert.match(notice, /loopforge_status/);
    assert.doesNotMatch(notice, /working draft/);
    assert.match(JSON.stringify(await next.callTool("loopforge_status", {
      loopId, view: "current", select: "task" })), /working draft/);
    assert.deepEqual((await inspect(project, loopId)).rounds, [1]);
  } finally {
    await first.stop().catch(() => undefined);
    await second.stop().catch(() => undefined);
    await Promise.all([core.close(), next.close()]);
    rmSync(path.dirname(project), { recursive: true, force: true });
  }
});
