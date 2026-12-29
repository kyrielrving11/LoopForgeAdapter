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

// One transport contract for MCP parsing, private handoff and host context.
// Context describes how the work began. The tool operation determines whether
// the response can cross a conversation boundary.
const boundaries = {
  fresh_invocation: { level: "l2", reasons: ["first_round", "agent_requested", "recovery_redo", "invocation_recovery"] },
  same_invocation: { level: "l1", reasons: ["agent_continuation"] },
  same_round_retry: { level: "l0", reasons: ["enforcement_retry"] },
} as const;

export type LoopForgeContextMode = keyof typeof boundaries;
export type LoopForgePromptLevel = typeof boundaries[LoopForgeContextMode]["level"];
export const contextReasons = Object.values(boundaries).flatMap(b => [...b.reasons]);

export function isContextMode(mode: unknown): mode is LoopForgeContextMode {
  return typeof mode === "string" && Object.hasOwn(boundaries, mode);
}

export function validBoundary({ contextMode, contextReason, level }: Record<string, unknown>): boolean {
  if (!isContextMode(contextMode) || typeof contextReason !== "string") return false;
  const boundary = boundaries[contextMode];
  return (level === undefined || level === boundary.level) && boundary.reasons.some(r => r === contextReason);
}

export interface LoopForgePromptMetadata {
  contextMode: LoopForgeContextMode;
  contextReason: string;
  level?: LoopForgePromptLevel;
  submissionHandle?: unknown;
  [key: string]: unknown;
}

export type LoopForgeResultClassification =
  | { kind: "prompt"; prompt: string; metadata: LoopForgePromptMetadata; result: McpToolResult }
  | { kind: "inactive"; status: "paused" | "stalled"; result: McpToolResult }
  | { kind: "terminal"; result: McpToolResult }
  | { kind: "error"; code?: string; stalled?: true; result: McpToolResult }
  | { kind: "invalid"; reason: string; result: McpToolResult };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(value: string): LoopForgePromptMetadata | null {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!isRecord(parsed) || (parsed.ok !== undefined && parsed.ok !== true) ||
      parsed.submissionError !== undefined || parsed.error !== undefined) return null;
  if (!validBoundary(parsed) || parsed.stopReason != null ||
      (parsed.sessionStatus != null && parsed.sessionStatus !== "running")) return null;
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
  if (result.isError === true && Array.isArray(content) && content.length > 1)
    return { kind: "invalid", reason: "A tool error cannot deliver a prompt", result };
  if (result.isError === true || body?.ok === false || isRecord(body?.submissionError)) {
    const error = body?.error ?? body?.submissionError;
    const stalled = body?.ok === false && body.prompt == null &&
      (body.sessionStatus ?? body.stopReason) === "stalled" &&
      (body.stopReason == null || body.stopReason === "stalled");
    return { kind: "error", result, ...(stalled && { stalled: true }),
      ...(isRecord(error) && typeof error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code)
        ? { code: error.code } : {}) };
  }
  if (!Array.isArray(content)) return { kind: "invalid", reason: "MCP result has no content array", result };
  if (body?.ok === true && (body.prompt == null) && body.error === undefined) {
    const { stopReason, sessionStatus } = body;
    const status = sessionStatus ?? stopReason;
    if ((status === "paused" || status === "stalled") && (stopReason == null || stopReason === status))
      return { kind: "inactive", status, result };
    const terminal = stopReason === "completed" || stopReason === "blocked" || stopReason === "cancelled";
    if ((terminal && (sessionStatus == null || sessionStatus === "stopped")) ||
        (stopReason == null && sessionStatus === "stopped")) return { kind: "terminal", result };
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
