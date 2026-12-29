import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { confirmedToolDenials } from "../src/hosts/claude-denials.js";
import { test } from "node:test";
import { ClaudeExecutionBoundary } from "../src/hosts/claude-execution.js";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";
import type { ClaudeHookInput } from "../src/hosts/claude-lifecycle.js";

const event = (hook_event_name: string, tool_use_id: string, tool_name = "Read", extra: Partial<ClaudeHookInput> = {}): ClaudeHookInput => ({ hook_event_name, tool_use_id, tool_name, session_id: "native", cwd: "/workspace", ...extra });
const submit = "mcp__loopforge-adapter__loopforge_next";
const admission = (output: Record<string, unknown>) => output.adapterAdmission as string;

test("a denied background request releases its call without creating uncontained work", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "launch", "Bash"));
  boundary.observe(normalizeClaudeHookInput({
    ...event("PermissionDenied", "launch", "Bash"),
    tool_input: { run_in_background: true },
  }));
  assert.equal(boundary.canReplace(), true);
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  boundary.begin("loopforge_next", token)();
});

for (const tool of ["TaskStop", "TaskOutput"]) {
  test(`failed ${tool} releases the control call but cannot retire its target`, () => {
    const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
    boundary.observe(normalizeClaudeHookInput({
      ...event("PostToolUse", "launch", "Bash"),
      tool_response: { backgroundTaskId: "job-1", status: "running" },
    }));
    boundary.preTool(event("PreToolUse", "control", tool));
    boundary.observe(normalizeClaudeHookInput({
      ...event("PostToolUseFailure", "control", tool),
      tool_input: { task_id: "job-1" },
      tool_response: { status: "failed" },
    }));
    const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
    assert.equal(boundary.canReplace(), false);
    assert.throws(() => boundary.begin("loopforge_next", token), /background task \(job-1\)/);
    boundary.observe(event("PostToolUse", "poll", "TaskOutput", { backgroundTaskId: "job-1", backgroundTaskState: "completed" }));
    boundary.begin("loopforge_next", token)();
  });
}

test("a denied submission reports only remaining blockers without consuming its admission", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "foreground"));
  boundary.observe(event("SubagentStart", "", "Agent", { agent_id: "child" }));
  boundary.observe(event("PostToolUse", "launch", "Monitor", { backgroundTaskId: "job-1", background: true }));
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  const begin = () => boundary.begin("loopforge_next", token);
  assert.throws(begin, /1 other tool call must finish.*1 subagent must finish.*1 background task \(job-1\)/);
  boundary.observe(event("PostToolUse", "foreground"));
  boundary.observe(event("SubagentStop", "", "Agent", { agent_id: "child" }));
  boundary.observe(event("PostToolUseFailure", "stop", "TaskStop", { backgroundTaskId: "job-1" }));
  assert.throws(begin, (error: Error) => {
    assert.match(error.message, /1 background task \(job-1\)/);
    assert.doesNotMatch(error.message, /other tool|subagent|uncontained/);
    assert(!error.message.includes(token));
    return true;
  });
  boundary.observe(event("BackgroundTaskTerminal", "", "Monitor", { backgroundTaskId: "job-1", launchToolUseId: "launch" }));
  begin()();
  assert.throws(begin, /no current/);
});

test("submission feedback bounds task IDs and omits untrusted hook text", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  for (const backgroundTaskId of ["omit\nthis", "t1", "t2", "t3", "t4", "t5"]) {
    boundary.observe(event("PostToolUse", "", "Bash", { backgroundTaskId, background: true }));
  }
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.throws(() => boundary.begin("loopforge_next", token), (error: Error) => {
    assert.match(error.message, /6 background tasks \(t1, t2, t3, t4\)/);
    assert.doesNotMatch(error.message, /omit|t5/);
    return true;
  });
  assert(!boundary.canReplace());
});

test("submission is blocked until all concurrent tools and subagents finish", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "slow", "mcp__external__slow"));
  boundary.observe(event("SubagentStart", "parent", "Agent", { agent_id: "child" }));
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  boundary.observe(event("PostToolUse", "slow"));
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  boundary.observe(event("SubagentStop", "parent", "Agent", { agent_id: "child" }));
  const release = boundary.begin("loopforge_next", token);
  assert.match(JSON.stringify(boundary.preTool(event("PreToolUse", "late"))), /deny/);
  assert.equal(boundary.canReplace(), true);
  release();
});

test("a foreground Agent call remains in flight after its child's stop hook", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "agent", "Agent"));
  boundary.observe(event("SubagentStart", "agent", "Agent", { agent_id: "child" }));
  boundary.observe(event("SubagentStop", "agent", "Agent", { agent_id: "child" }));
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  boundary.observe(event("PostToolUse", "agent", "Agent"));
  boundary.begin("loopforge_next", token)();
});

test("a work change revokes an in-flight Dream permission without losing its outstanding execution", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  const tool = "mcp__loopforge-adapter__loopforge_dream";
  const old = admission(boundary.preTool(event("PreToolUse", "old", tool)));
  boundary.invalidatePendingWrites();
  assert.throws(() => boundary.begin("loopforge_dream", old), /admission/);
  assert.deepEqual(boundary.pendingToolIds(""), ["old"]);
  boundary.observe(event("PostToolUseFailure", "old", tool));
  assert.deepEqual(boundary.pendingToolIds(""), []);
  const next = admission(boundary.preTool(event("PreToolUse", "new", tool)));
  boundary.begin("loopforge_dream", next)();
  boundary.observe(event("PostToolUse", "new", tool));
  assert.equal(boundary.canReplace(), true);
});

test("execution admissions are one-use, tool-bound and absent in a new native session", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.throws(() => boundary.begin("loopforge_status", token), /no current/);
  boundary.begin("loopforge_next", token)();
  assert.throws(() => boundary.begin("loopforge_next", token), /no current/);
  assert.throws(() => new ClaudeExecutionBoundary("loopforge-adapter").begin("loopforge_next", token), /no current/);
});

test("native background work and monitoring remain available while cron and subagent governance stay contained", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  assert.doesNotMatch(JSON.stringify(boundary.preTool(event("PreToolUse", "bg", "Bash", { background: true }))), /deny/);
  boundary.observe(event("PostToolUse", "bg", "Bash", { background: true, backgroundTaskId: "task-1", backgroundTaskState: "running" }));
  assert.doesNotMatch(JSON.stringify(boundary.preTool(event("PreToolUse", "monitor", "Monitor"))), /deny/);
  boundary.observe(event("PostToolUse", "monitor", "Monitor"));
  assert.match(JSON.stringify(boundary.preTool(event("PreToolUse", "cron", "CronCreate"))), /deny/);
  assert.match(JSON.stringify(boundary.preTool(event("PreToolUse", "nested", submit, { agent_id: "child" }))), /deny/);
  assert.equal(boundary.canReplace(), false);
  boundary.observe(event("BackgroundTaskTerminal", "", "", { backgroundTaskId: "task-1", launchToolUseId: "bg" }));
  assert.equal(boundary.canReplace(), true);
  const token = admission(boundary.preTool(event("PreToolUse", "main", submit)));
  boundary.begin("loopforge_next", token)();
});

test("a prompt-returning LoopForge tool can hand off after its own call drains", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  const tool = "mcp__loopforge-adapter__loopforge_operator_assist";
  const token = admission(boundary.preTool(event("PreToolUse", "assist", tool)));
  boundary.begin("loopforge_operator_assist", token);
  assert.equal(boundary.canReplace(), true);
});

test("failed and permission-denied tools release execution ownership; async outcomes fail closed", () => {
  for (const hook of ["PostToolUseFailure", "PermissionDenied"]) {
    const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
    boundary.preTool(event("PreToolUse", "work"));
    boundary.observe(event(hook, "work"));
    assert.equal(boundary.canReplace(), true);
  }
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "work", "Agent"));
  boundary.observe(event("PostToolUse", "work", "Agent", { background: true }));
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.equal(boundary.canReplace(), false);
  assert.throws(() => boundary.begin("loopforge_next", token), /uncontained/);
});

test("a tracked background task stops blocking after an explicit completion event", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.observe(Object.assign(event("PostToolUse", "launch", "Bash", { background: true }), {
    backgroundTaskId: "task-1",
    backgroundTaskState: "running",
  }));
  assert.equal(boundary.canReplace(), false);

  boundary.observe(Object.assign(event("PostToolUse", "poll", "TaskOutput"), {
    backgroundTaskId: "task-1",
    backgroundTaskState: "completed",
  }));
  assert.equal(boundary.canReplace(), true);

  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  boundary.begin("loopforge_next", token)();
});

test("dontAsk reconciliation retires only confirmed pending tools and excludes the submission", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "lf-denial-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const transcript_path = path.join(dir, "native.jsonl");
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "denied", "Bash"));
  boundary.preTool(event("PreToolUse", "write", "Write"));
  const stale = admission(boundary.preTool(event("PreToolUse", "status", "mcp__loopforge-adapter__loopforge_status")));
  boundary.preTool(event("PreToolUse", "live", "Read"));
  const raw = { ...event("PreToolUse", "submit", submit), transcript_path };
  const token = admission(boundary.preTool(raw));
  const row = (id: string, sessionId = "native", reasonCode = "mode:dontAsk") => JSON.stringify({
    sessionId, type: "user", toolDenialKind: "permission-rule", permissionDecision: { decision: "reject", reasonCode },
    message: { content: [{ type: "tool_result", is_error: true, tool_use_id: id }] },
  });
  writeFileSync(transcript_path, [row("live", "other"), row("live", "native", "unknown"),
    row("submit"), row("denied"), row("write"), row("status")].join("\n"));
  const denied = await confirmedToolDenials(raw, boundary.pendingToolIds("submit"));
  assert.deepEqual(denied, ["denied", "write", "status"]);
  for (const id of denied) boundary.observe(event("PermissionDenied", id));
  assert.throws(() => boundary.begin("loopforge_status", stale), /admission/);
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  assert.equal(boundary.canReplace(), false);
  boundary.observe(event("PostToolUse", "live", "Read"));
  boundary.begin("loopforge_next", token)();
  assert.equal(boundary.canReplace(), true);
});

for (const startFirst of [true, false]) test(`async Agent requires its own stop even when start arrives ${startFirst ? "before" : "after"} launch`, () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "launch", "Agent"));
  const start = event("SubagentStart", "", "Agent", { agent_id: "child" });
  if (startFirst) boundary.observe(start);
  boundary.observe(event("PostToolUse", "launch", "Agent", {
    background: true, backgroundTaskState: "async_launched", launchedAgentId: "child",
  }));
  assert.equal(boundary.canReplace(), false);
  if (!startFirst) boundary.observe(start);
  boundary.observe(event("SubagentStop", "", "Agent", { agent_id: "other" }));
  boundary.observe(event("TaskCompleted", "", "Task", { backgroundTaskId: "child" }));
  const token = admission(boundary.preTool(event("PreToolUse", "submit", submit)));
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  assert.equal(boundary.canReplace(), false);
  boundary.observe(event("SubagentStop", "", "Agent", { agent_id: "child" }));
  boundary.begin("loopforge_next", token)();
  assert.equal(boundary.canReplace(), true);
});

test("a completed child is not resurrected by a late launch result, or forgotten on a later launch", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  const launch = (id: string) => event("PostToolUse", id, "Agent", {
    background: true, backgroundTaskState: "async_launched", launchedAgentId: "fast",
  });
  boundary.preTool(event("PreToolUse", "first", "Agent"));
  boundary.observe(event("SubagentStart", "", "Agent", { agent_id: "fast" }));
  boundary.observe(event("SubagentStop", "", "Agent", { agent_id: "fast" }));
  assert.equal(boundary.turnState, "pending");
  boundary.observe(launch("first"));
  assert.equal(boundary.turnState, "idle");
  boundary.preTool(event("PreToolUse", "later", "Agent"));
  boundary.observe(launch("later"));
  assert.equal(boundary.turnState, "pending");
});

test("a submission cannot cross a running tool", () => {
  const boundary = new ClaudeExecutionBoundary("loopforge-adapter");
  boundary.preTool(event("PreToolUse", "work", "Write"));
  assert.equal(boundary.canReplace(), false);
  const name = "mcp__loopforge-adapter__loopforge_next";
  const token = admission(boundary.preTool(event("PreToolUse", "switch", name)));
  assert.throws(() => boundary.begin("loopforge_next", token), /must finish/);
  boundary.observe(event("PostToolUse", "work", "Write"));
  const release = boundary.begin("loopforge_next", token);
  assert.ok(boundary.preTool(event("PreToolUse", "late", "Bash")).hookSpecificOutput);
  release();
  boundary.observe(event("PostToolUse", "switch", name));
  assert.ok(boundary.canReplace());
});
