export interface McpContentItem {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpToolResult {
  content?: McpContentItem[];
  isError?: boolean;
  [key: string]: unknown;
}

export type LoopForgeContextMode = "same_invocation" | "same_round_retry" | "fresh_invocation";
export type LoopForgePromptLevel = "l0" | "l1" | "l2";

export interface LoopForgePromptMetadata {
  contextMode: LoopForgeContextMode;
  contextReason: string;
  level?: LoopForgePromptLevel;
  submissionHandle?: unknown;
  [key: string]: unknown;
}

export type LoopForgeResultClassification =
  | { kind: "prompt"; prompt: string; metadata: LoopForgePromptMetadata; result: McpToolResult }
  | { kind: "terminal"; result: McpToolResult }
  | { kind: "error"; code?: string; result: McpToolResult }
  | { kind: "invalid"; reason: string; result: McpToolResult };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(value: string): LoopForgePromptMetadata | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!isRecord(parsed) || (parsed.ok !== undefined && parsed.ok !== true) ||
      parsed.submissionError !== undefined || parsed.error !== undefined) return null;
  if (parsed.contextMode !== "same_invocation" && parsed.contextMode !== "same_round_retry" &&
    parsed.contextMode !== "fresh_invocation") return null;
  if (typeof parsed.contextReason !== "string" || parsed.contextReason.length === 0) return null;
  if (parsed.level !== undefined) {
    const expectedLevel = parsed.contextMode === "same_invocation" ? "l1"
      : parsed.contextMode === "same_round_retry" ? "l0" : "l2";
    if (parsed.level !== expectedLevel) return null;
  }
  return parsed as LoopForgePromptMetadata;
}

function objectText(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function classifyLoopForgeNextResult(result: McpToolResult): LoopForgeResultClassification {
  const content = result.content;
  // Prompt-less refusals and terminal results both have one JSON block.
  // An explicit submission failure takes precedence over an outer ok flag.
  const block = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  const body = block?.type === "text" && typeof block.text === "string" ? objectText(block.text) : undefined;
  if (result.isError === true || body?.ok === false || isRecord(body?.submissionError)) {
    const error = body?.error ?? body?.submissionError;
    return isRecord(error) && typeof error.code === "string"
      ? { kind: "error", code: error.code, result } : { kind: "error", result };
  }
  if (!Array.isArray(content)) return { kind: "invalid", reason: "MCP result has no content array", result };
  if (body?.ok === true && (body.prompt == null) && body.error === undefined) {
    const { stopReason, sessionStatus } = body;
    const inactive = sessionStatus === "stopped" || sessionStatus === "paused" || sessionStatus === "stalled";
    const stopped = stopReason === "completed" || stopReason === "blocked" || stopReason === "cancelled" ||
      stopReason === "stalled" || stopReason === "paused";
    if ((stopped && (sessionStatus == null || inactive)) || (stopReason == null && inactive))
      return { kind: "terminal", result };
  }
  const [promptItem, metadataItem] = content;
  if (content.length !== 2 || promptItem?.type !== "text" || typeof promptItem.text !== "string" ||
      !promptItem.text.trim() || metadataItem?.type !== "text" || typeof metadataItem.text !== "string")
    return { kind: "invalid", reason: "Missing prompt and metadata or explicit stop result", result };
  const metadata = parseMetadata(metadataItem.text);
  if (!metadata) return { kind: "invalid", reason: "Prompt result metadata is not a legal LoopForge envelope", result };
  return { kind: "prompt", prompt: promptItem.text, metadata, result };
}

export const classifyLoopForgePromptResult = classifyLoopForgeNextResult;

export function isSupervisorOwnedTool(name: string): boolean {
  return new Set(["loopforge_start", "loopforge_resume", "loopforge_pause", "loopforge_stop"]).has(name);
}
