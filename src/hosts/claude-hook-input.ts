import type { ClaudeHookInput } from "./claude-lifecycle.js";
import { claudePromptHash, claudeSubmittedPromptHash } from "./claude-lifecycle.js";

export interface ClaudeRawHookInput extends ClaudeHookInput {
  transcript_path?: unknown;
  prompt?: unknown;
  trigger?: unknown;
  tool_input?: Record<string, unknown>;
  tool_response?: Record<string, unknown> | unknown[];
  task_id?: unknown;
  taskId?: unknown;
  background_tasks?: unknown;
}

const TASK_STATES = new Set([
  "running", "started", "async_launched", "remote_launched", "completed", "complete",
  "succeeded", "success", "failed", "error", "stopped", "cancelled", "canceled", "terminated", "killed",
]);

function stringValue(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.length > 0);
}

function taskState(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return TASK_STATES.has(normalized) ? normalized : undefined;
}

/** Accept only the two original MCP blocks. A preview, joined text or a
 * successful tool exit cannot attest to the prompt and its live handle. */
function nativeResult(raw: ClaudeRawHookInput) {
  if (raw.hook_event_name !== "PostToolUse" || raw.agent_id ||
      typeof raw.tool_name !== "string" || !raw.tool_name.endsWith("__loopforge_next")) return;
  const result = raw.tool_response;
  const blocks = Array.isArray(result) ? result : !result?.isError && result?.content;
  if (!Array.isArray(blocks) || blocks.length !== 2 ||
      !blocks.every(b => b?.type === "text" && typeof b.text === "string" && b.text.length)) return;
  return claudePromptHash(JSON.stringify([blocks[0].text, blocks[1].text]));
}

/** Forward lifecycle identity and state only; never forward tool inputs or outputs. */
export function normalizeClaudeHookInput(raw: ClaudeRawHookInput): ClaudeHookInput {
  if (raw.hook_event_name === "PostCompact") return {
    hook_event_name: "PostCompact", session_id: raw.session_id, cwd: raw.cwd,
    ...(raw.agent_id === undefined ? {} : { agent_id: raw.agent_id }),
    compactTrigger: raw.trigger === "auto" || raw.trigger === "manual" ? raw.trigger : "unknown",
  };
  const response = Array.isArray(raw.tool_response) ? undefined : raw.tool_response;
  const resultDigest = nativeResult(raw);
  const isTaskControl = raw.tool_name === "TaskOutput" || raw.tool_name === "TaskStop";
  // TaskCreate/TaskUpdate and unrelated MCP outputs use a different ID space.
  const launch = ["Bash", "PowerShell", "Agent", "Task", "Monitor"].includes(raw.tool_name ?? "");
  const nested = isTaskControl && response?.task && typeof response.task === "object"
    ? response.task as Record<string, unknown> : undefined;
  const target = isTaskControl ? stringValue(raw.tool_input?.task_id, raw.tool_input?.taskId) : undefined;
  const ids = (launch || isTaskControl) ? [
    raw.backgroundTaskId, response?.backgroundTaskId, response?.background_task_id,
    response?.task_id, response?.taskId, nested?.task_id, nested?.taskId, nested?.id, raw.task_id, raw.taskId, target,
  ].filter((value): value is string => typeof value === "string" && !!value) : [];
  const conflict = new Set(ids).size > 1;
  const taskId = conflict ? undefined : ids[0];
  const background = launch && (conflict || !!taskId || response?.isAsync === true ||
    response?.status === "async_launched" || response?.status === "remote_launched" ||
    (raw.hook_event_name !== "PostToolUseFailure" &&
      (raw.tool_input?.run_in_background === true || raw.tool_input?.isolation === "remote")));
  // Some native Agent schemas always launch asynchronously. The child ID
  // is correlated only with SubagentStop, never a generic task completion.
  const launchedAgentId = raw.hook_event_name === "PostToolUse" && raw.tool_name === "Agent" &&
    !conflict && raw.tool_input?.isolation !== "remote" && response?.status === "async_launched" && !taskId
    ? stringValue(response.agentId) : undefined;
  // A poll's retrieval_status describes the read. Only the nested task's
  // status describes the job when that structured result is present.
  const reportedState = nested ? taskState(nested.status) ?? taskState(nested.state) :
    taskState(raw.backgroundTaskState) ?? taskState(response?.status) ?? taskState(response?.state);
  const successfulControl = isTaskControl && !!target && !conflict &&
    raw.hook_event_name === "PostToolUse" && !response?.isError && !response?.error && response?.success !== false;
  let backgroundTaskState = launch ? reportedState : undefined;
  if (successfulControl && raw.tool_name === "TaskStop") {
    if ((!reportedState && response?.status === undefined && response?.state === undefined) ||
        (reportedState && ["success", "stopped", "killed", "completed"].includes(reportedState)))
      backgroundTaskState = "stopped";
  } else if (successfulControl && (!response?.retrieval_status || response.retrieval_status === "success")) {
    backgroundTaskState = reportedState;
  }

  return {
    hook_event_name: raw.hook_event_name,
    session_id: raw.session_id,
    cwd: raw.cwd,
    ...(raw.source === undefined ? {} : { source: raw.source }),
    ...(raw.reason === undefined ? {} : { reason: raw.reason }),
    ...(raw.tool_name === undefined ? {} : { tool_name: raw.tool_name }),
    ...(raw.tool_use_id === undefined ? {} : { tool_use_id: raw.tool_use_id }),
    ...(resultDigest ? { resultDigest } : {}),
    ...(raw.agent_id === undefined ? {} : { agent_id: raw.agent_id }),
    ...(raw.hook_event_name === "UserPromptSubmit" && typeof raw.prompt === "string"
      ? { promptHash: claudeSubmittedPromptHash(raw.prompt) } : {}),
    background,
    ...(launchedAgentId === undefined ? {} : { launchedAgentId }),
    ...(taskId === undefined ? {} : { backgroundTaskId: taskId }),
    ...(backgroundTaskState === undefined ? {} : { backgroundTaskState }),
  };
}
