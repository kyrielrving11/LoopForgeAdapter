import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ClaudeExecutionBoundary } from "../src/hosts/claude-execution.js";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";
import { confirmedBackgroundTasks } from "../src/hosts/claude-notifications.js";

function fixture(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), "lf-job-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const transcript_path = path.join(cwd, "native.jsonl");
  const raw = { session_id: "native", cwd, transcript_path, hook_event_name: "PreToolUse" };
  const write = (...entries: object[]) => appendFileSync(transcript_path, entries.map(e => JSON.stringify(e) + "\n").join(""));
  const boundary = new ClaudeExecutionBoundary("test");
  const launch = (job: string, tool: string, explicit = true) => {
    const event = { ...raw, tool_name: "Bash", tool_use_id: tool };
    boundary.preTool(event);
    boundary.observe(normalizeClaudeHookInput({ ...event, hook_event_name: "PostToolUse",
      tool_input: explicit ? { run_in_background: true } : {},
      tool_response: { backgroundTaskId: job, ...(!explicit && { timedOutAfterMs: 120000 }) } }));
  };
  const reconcile = async () => {
    for (const [backgroundTaskId, launchToolUseId] of await confirmedBackgroundTasks(raw, boundary.pendingLaunches())) {
      boundary.observe({ ...raw, hook_event_name: "BackgroundTaskTerminal", backgroundTaskId, launchToolUseId });
    }
  };
  return { raw, write, boundary, launch, reconcile };
}
const text = (job: string, tool: string, status = "completed") => [
  "<task-notification>", "<task-id>" + job + "</task-id>", "<tool-use-id>" + tool + "</tool-use-id>",
  "<output-file>/private/path</output-file>", "<status>" + status + "</status>",
  "<summary>never expose</summary>", "</task-notification>",
].join("\n");
const origin = { kind: "task-notification", producer: "session-task" };
const main = { sessionId: "native", isSidechain: false };
const direct = (prompt: string) => ({ ...main, type: "user", uuid: "one", origin, message: { role: "user", content: prompt } });
const queued = (prompt: string) => ({ ...main, type: "attachment", uuid: "two",
  attachment: { type: "queued_command", commandMode: "task-notification", origin, prompt } });

test("automatic and explicit shell jobs drain independently across compaction and delayed delivery", async t => {
  const { raw, write, boundary, launch, reconcile } = fixture(t);
  launch("job1", "tool1", false);
  launch("job2", "tool2");
  const submission = boundary.preTool({ ...raw, tool_name: "mcp__test__loopforge_next", tool_use_id: "submit" });
  const begin = () => boundary.begin("loopforge_next", submission.adapterAdmission as string);
  await reconcile(); // no log yet
  assert.throws(begin, /2 background tasks/);
  boundary.invalidateContext();
  write(queued(text("job2", "tool2", "failed")), queued(text("job2", "tool2")));
  await reconcile();
  assert.throws(begin, /1 background task \(job1\)/);
  assert.equal(boundary.canReplace(), false);
  write(direct(text("job1", "tool1")));
  await reconcile();
  const end = begin();
  assert.equal(boundary.canReplace(), true);
  end();
  assert.throws(begin, /no current/);
});

test("quoted output, wrong origin, child, stale launch, and missing or ambiguous fields never release work", async t => {
  const { raw, write, boundary, launch, reconcile } = fixture(t);
  launch("job", "launch");
  const body = text("job", "launch"), row = direct(body), attachment = queued(body);
  write({ ...row, sessionId: "stale" }, { ...row, origin: { kind: "human" } }, { ...row, uuid: null },
    { ...row, type: "assistant" }, { ...row, isSidechain: true }, { ...row, agentId: "child" },
    { ...row, message: { role: "user", content: [{ type: "tool_result", content: body }] } },
    { ...attachment, attachment: { ...attachment.attachment, commandMode: "prompt" } },
    { ...main, type: "queue-operation", operation: "remove", content: body },
    queued(text("job", "stale")), queued(text("other", "launch")), queued(text("job", "launch", "running")),
    queued(body.replace("<status>", "<summary>unsafe</summary><status>")), queued(body.slice(0, -1)),
    direct(body.replace("</tool-use-id>", "</tool-use-id><tool-use-id>other</tool-use-id>")));
  await reconcile();
  assert.equal(boundary.turnState, "pending");
  assert.throws(() => boundary.freezeIdle(), /in flight/);
  write(row);
  const pending = boundary.pendingLaunches();
  assert.deepEqual(await confirmedBackgroundTasks({ ...raw, session_id: "other" }, pending), []);
  assert.deepEqual(await confirmedBackgroundTasks({ ...raw, agent_id: "child" }, pending), []);
  assert.deepEqual(await confirmedBackgroundTasks({ ...raw, background_tasks: [{ id: "job" }] }, pending), []);
  assert.deepEqual(await confirmedBackgroundTasks(raw, pending), [["job", "launch"]]);
  await reconcile();
  launch("job", "new-launch");
  await reconcile();
  assert.equal(boundary.turnState, "pending");
});

test("partial native records stay pending until complete, including on an unfinished Stop", async t => {
  const { raw, boundary, launch, reconcile } = fixture(t);
  raw.hook_event_name = "Stop";
  launch("job", "tool");
  const row = direct(text("job", "tool", "killed"));
  const line = JSON.stringify({ ...row, message: { role: "user", content: [{ type: "text", text: row.message.content }] } });
  writeFileSync(raw.transcript_path, line.slice(0, -5));
  await reconcile();
  assert.equal(boundary.turnState, "pending");
  appendFileSync(raw.transcript_path, line.slice(-5) + "\n");
  await reconcile();
  assert.equal(boundary.turnState, "idle");
  boundary.freezeIdle();
});

test("a poll is not a launch and only the result of the matching task can authorize restart", t => {
  const { raw, boundary, launch } = fixture(t);
  launch("job", "launch");
  const token = boundary.preTool({ ...raw, hook_event_name: "PreToolUse", tool_name: "mcp__test__loopforge_restart_held",
    tool_use_id: "restart" }).adapterAdmission as string;
  const begin = () => boundary.begin("loopforge_restart_held", token);
  const poll = (tool_response: Record<string, unknown>, tool_name = "TaskOutput") => {
    boundary.observe(normalizeClaudeHookInput({ ...raw, hook_event_name: "PostToolUse", tool_name,
      tool_use_id: "query", tool_input: { task_id: "job" }, tool_response }));
  };
  poll({ status: "success", task: { task_id: "job", status: "running" } });
  poll({ task: { task_id: "other", status: "completed" } });
  poll({ retrieval_status: "timeout", task: { status: "completed" } });
  poll({ success: false }, "TaskStop");
  poll({ taskId: "other" }, "TaskStop");
  poll({ task_id: "job", status: "completed" }, "TaskUpdate");
  poll({ task_id: "job", status: "completed" }, "mcp__other__TaskStop");
  assert.deepEqual(boundary.pendingLaunches(), [["job", "launch"]]);
  assert.throws(begin, /background task/);
  poll({ retrieval_status: "success", task: { task_id: "job", status: "completed" } });
  begin()();
});

test("a confirmed TaskStop retires its target only, ambiguous launch ownership stays blocked", t => {
  const { raw, boundary, launch } = fixture(t);
  launch("job", "launch");
  boundary.observe(normalizeClaudeHookInput({ ...raw, hook_event_name: "PostToolUse", tool_name: "TaskStop",
    tool_input: { task_id: "job" }, tool_response: { task_id: "job", success: true } }));
  assert.equal(boundary.turnState, "idle");
  launch("shared", "a");
  launch("shared", "b");
  boundary.observe({ ...raw, hook_event_name: "BackgroundTaskTerminal", backgroundTaskId: "shared", launchToolUseId: "a" });
  assert.equal(boundary.turnState, "unconfirmed");
  assert.equal(boundary.canReplace(), false);
});
