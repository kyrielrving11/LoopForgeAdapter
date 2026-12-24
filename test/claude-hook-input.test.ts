import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";

test("PostCompact only forwards a validated trigger and ownership, never the summary", () => {
  for (const trigger of ["auto", "manual", "private"]) {
    const raw = { hook_event_name: "PostCompact", cwd: "/app", session_id: "session", trigger,
      compact_summary: "private", reason: "private", custom_instructions: "private" };
    assert.deepEqual(normalizeClaudeHookInput(raw), { hook_event_name: "PostCompact",
      cwd: "/app", session_id: "session", compactTrigger: trigger === "private" ? "unknown" : trigger });
  }
});

test("background launch normalization forwards only task identity and lifecycle state", () => {
  const normalized = normalizeClaudeHookInput({
    hook_event_name: "PostToolUse",
    session_id: "native",
    cwd: "/workspace",
    tool_name: "Bash",
    tool_use_id: "launch",
    tool_input: { command: "private command", run_in_background: true },
    tool_response: { backgroundTaskId: "task-1", status: "async_launched", stdout: "private output" },
  });

  assert.deepEqual(normalized, {
    hook_event_name: "PostToolUse",
    session_id: "native",
    cwd: "/workspace",
    tool_name: "Bash",
    tool_use_id: "launch",
    background: true,
    backgroundTaskId: "task-1",
    backgroundTaskState: "async_launched",
  });
});

test("TaskOutput completion normalization correlates by task ID without forwarding output", () => {
  const normalized = normalizeClaudeHookInput({
    hook_event_name: "PostToolUse",
    session_id: "native",
    cwd: "/workspace",
    tool_name: "TaskOutput",
    tool_use_id: "poll",
    tool_input: { task_id: "task-1", block: true },
    tool_response: { status: "completed", output: "private output" },
  });

  assert.deepEqual(normalized, {
    hook_event_name: "PostToolUse",
    session_id: "native",
    cwd: "/workspace",
    tool_name: "TaskOutput",
    tool_use_id: "poll",
    background: false,
    backgroundTaskId: "task-1",
    backgroundTaskState: "completed",
  });
});

test("TaskCompleted hook normalization carries its task identity", () => {
  const normalized = normalizeClaudeHookInput({
    hook_event_name: "TaskCompleted",
    session_id: "native",
    cwd: "/workspace",
    task_id: "task-1",
  });

  assert.deepEqual(normalized, {
    hook_event_name: "TaskCompleted",
    session_id: "native",
    cwd: "/workspace",
    background: false,
    backgroundTaskId: "task-1",
  });
});

test("only an identified local async Agent launch can be retired by its matching SubagentStop", () => {
  const launch = { hook_event_name: "PostToolUse", session_id: "native", cwd: "/workspace", tool_name: "Agent",
    tool_response: { agentId: "child", status: "async_launched", isAsync: true, prompt: "not forwarded" } };
  const normalized = normalizeClaudeHookInput(launch);
  assert.equal(normalized.launchedAgentId, "child");
  assert.equal(normalized.agent_id, undefined);
  assert.ok(!JSON.stringify(normalized).includes("not forwarded"));
  for (const extra of [{ tool_name: "Bash" }, { tool_input: { isolation: "remote" } }, { task_id: "task" },
    { tool_response: { ...launch.tool_response, agentId: "" } }]) {
    const event = normalizeClaudeHookInput({ ...launch, ...extra });
    assert.equal(event.launchedAgentId, undefined);
    assert.equal(event.background, true);
  }
});
