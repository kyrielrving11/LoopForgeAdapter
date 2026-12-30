import { AGENT_TOOLS } from "./mcp/bridge.js";
import { contextReasons, type McpToolResult } from "./mcp/loopforge-result.js";

export function label(value: unknown, allowed: readonly string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : "unknown";
}

const views = ["session", "loop", "all", "handle", "current", "inputs", "memory", "history", "help"];
const sections = ["all", "revisions", "links", "changes", "revisit"];
export function contextReason(value: unknown): string {
  return label(value, contextReasons);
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
      args: Record<string, unknown>, run: () => Promise<T>, response: (value: T) => McpToolResult | string): Promise<T> {
    const tool = origin === "compact" ? "loopforge/host" : label(name, AGENT_TOOLS);
    const view = tool === "loopforge_status"
      ? args.view === undefined ? "omitted" : label(args.view, views) : undefined;
    const event: ToolAudit = {
      type: "tool_call", origin, tool, currentSessionHash, call: ++this.count,
      ...(view ? { view, page: args.cursor !== undefined } : {}),
      ...(view && args.select !== undefined ? {
        select: label(args.select, ["active", "read", "initial", "directory", "focus", "handoff", "draft", "task", "details", "timeline", "compare"]),
      } : {}),
      ...(view === "memory" || (view === "omitted" &&
        (args.section !== undefined || args.memoryIds !== undefined || args.search !== undefined)) ? {
        section: args.section !== undefined ? label(args.section, sections) :
          args.memoryIds !== undefined ? "read" : args.search !== undefined ? "search" : "directory",
        targeted: args.memoryIds !== undefined,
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
    const textUtf8Bytes = typeof result === "string" ? Buffer.byteLength(result) : Array.isArray(result.content) ? result.content.reduce((total, block) =>
      total + (block?.type === "text" && typeof block.text === "string" ? Buffer.byteLength(block.text) : 0), 0) : undefined;
    this.emit({ ...event, type: "tool_result", outcome: typeof result !== "string" && result.isError ? "error" : "returned",
      ...(textUtf8Bytes === undefined ? {} : { textUtf8Bytes }), durationMs: performance.now() - start });
    return value;
  }
}
