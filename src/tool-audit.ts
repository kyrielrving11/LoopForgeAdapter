import type { McpToolResult } from "./mcp/loopforge-result.js";

export function label(value: unknown, allowed: readonly string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : "unknown";
}

const views = ["session", "loop", "all", "audit", "explain", "handle", "current", "inputs", "memory", "history", "help"];
const sections = ["directory", "all", "revisions", "links", "changes", "matches", "revisit", "delivery"];
const tools = ["loopforge_status", "loopforge_replay", "loopforge_next", "loopforge_dream",
  "loopforge_checkpoint", "loopforge_operator_assist", "loopforge_restart_held", "loopforge_defer_restart"];

export function contextReason(value: unknown): string {
  return label(value, ["first_round", "agent_requested", "agent_continuation", "recovery_redo",
    "enforcement_retry", "agent_restart_held", "next_request", "invocation_recovery"]);
}

export type ToolAudit = {
  type: "tool_call" | "tool_result";
  tool: string;
  origin: "agent" | "compact";
  call: number;
  currentSessionHash: string;
  view?: string;
  section?: string;
  select?: string;
  page?: boolean;
  targeted?: boolean;
  outcome?: "returned" | "error" | "exception";
  textUtf8Bytes?: number;
  durationMs?: number;
};

/** Only enumerated selectors and counts leave this boundary. A returned MCP
 * response is not proof of application, delivery or understanding. */
export class ToolObserver {
  private count = 0;
  constructor(private readonly emit: (event: ToolAudit) => void) {}

  async observe<T>(origin: ToolAudit["origin"], currentSessionHash: string, name: string,
      args: Record<string, unknown>, run: () => Promise<T>, response: (value: T) => McpToolResult): Promise<T> {
    const tool = label(name, tools);
    const view = tool === "loopforge_status"
      ? args.view === undefined ? "omitted" : label(args.view, views) : undefined;
    const event: ToolAudit = {
      type: "tool_call", origin, tool, currentSessionHash, call: ++this.count,
      ...(view ? { view, page: args.cursor !== undefined } : {}),
      ...(view && args.select !== undefined ? {
        select: label(args.select, ["active", "read", "initial", "directory", "focus", "handoff", "draft", "task", "compare"]),
      } : {}),
      ...(view === "memory" ? {
        section: args.section === undefined ? "omitted" : label(args.section, sections),
        targeted: args.memoryId !== undefined || args.memoryIds !== undefined,
      } : {}),
    };
    this.emit({ ...event });
    const start = performance.now();
    let value: T;
    try { value = await run(); }
    catch (error) {
      this.emit({ ...event, type: "tool_result", outcome: "exception", durationMs: performance.now() - start });
      throw error;
    }
    const result = response(value);
    const textUtf8Bytes = Array.isArray(result.content) ? result.content.reduce((total, block) =>
      total + (block?.type === "text" && typeof block.text === "string" ? Buffer.byteLength(block.text) : 0), 0) : undefined;
    this.emit({ ...event, type: "tool_result", outcome: result.isError ? "error" : "returned",
      ...(textUtf8Bytes === undefined ? {} : { textUtf8Bytes }), durationMs: performance.now() - start });
    return value;
  }
}
