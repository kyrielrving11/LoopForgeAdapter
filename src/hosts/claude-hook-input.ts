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
}

const TASK_STATES = new Set([
  "running", "started", "async_launched", "remote_launched", "completed", "complete",
  "succeeded", "success", "failed", "error", "stopped", "cancelled", "canceled", "terminated",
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
  const taskId = stringValue(
    raw.backgroundTaskId,
    response?.backgroundTaskId,
    response?.task_id,
    response?.taskId,
    raw.task_id,
    raw.taskId,
    ...(isTaskControl ? [raw.tool_input?.task_id, raw.tool_input?.taskId] : []),
  );
  const background = (["Bash", "PowerShell", "Agent", "Task"].includes(raw.tool_name ?? "") &&
    (raw.tool_input?.run_in_background === true || raw.tool_input?.isolation === "remote")) ||
    response?.isAsync === true || response?.status === "async_launched" ||
    response?.status === "remote_launched" || typeof response?.backgroundTaskId === "string" ||
    typeof response?.task_id === "string" || typeof response?.taskId === "string";
  // Some native Agent schemas always launch asynchronously. The child ID
  // is correlated only with SubagentStop, never a generic task completion.
  const launchedAgentId = raw.hook_event_name === "PostToolUse" && raw.tool_name === "Agent" &&
    raw.tool_input?.isolation !== "remote" && response?.status === "async_launched" && !taskId
    ? stringValue(response.agentId) : undefined;
  const reportedState = taskState(raw.backgroundTaskState) ?? taskState(response?.status) ?? taskState(response?.state);
  const backgroundTaskState = raw.tool_name === "TaskStop" && raw.hook_event_name === "PostToolUse"
    ? "stopped"
    : reportedState;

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
