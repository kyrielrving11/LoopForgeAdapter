import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";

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
