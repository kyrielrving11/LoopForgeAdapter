import {
  classifyLoopForgeNextResult,
  isSupervisorOwnedTool,
  type LoopForgeResultClassification,
  type McpToolResult,
} from "./loopforge-result.js";

export interface McpToolDefinition {
  name: string;
  [key: string]: unknown;
}

export interface LoopForgeMcpClient {
  getInstructions?(): string | undefined;
  listTools(): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

export type BridgeCallResult =
  | { kind: "forward"; classification?: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_round_retry"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "fresh_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "terminal"; result: McpToolResult }
  | { kind: "error"; result: McpToolResult }
  | { kind: "invalid"; reason: string; result: McpToolResult };

function isHandle(value: unknown): value is { sessionId: string; roundId: string; transactionId: string } {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  return ["sessionId", "roundId", "transactionId"].every((key) => {
    const id = (value as Record<string, unknown>)[key];
    return typeof id === "string" && id.length > 0;
  });
}

/**
 * Host-neutral LoopForge MCP routing. The caller owns the actual MCP server
 * transport and decides how a fresh result is withheld from the old host
 * invocation. This object never stores a handle, round cursor, or transcript.
 */
export class LoopForgeMcpBridge {
  constructor(private readonly client: LoopForgeMcpClient) {}

  async listAgentTools(): Promise<McpToolDefinition[]> {
    const tools = await this.client.listTools();
    return tools.filter((tool) => !isSupervisorOwnedTool(tool.name));
  }

  async callAgentTool(name: string, args: Record<string, unknown>): Promise<BridgeCallResult> {
    if (isSupervisorOwnedTool(name)) {
      throw new Error(`Supervisor-owned LoopForge tool cannot be called by the Agent: ${name}`);
    }
    const result = await this.client.callTool(name, args);
    const classification = classifyLoopForgeNextResult(result);
    // A held prompt retains its original contextMode. Re-delivering it is not
    // another invocation boundary. A retry escalation has a submission receipt
    // even though it stays in the same round. Never compare transaction IDs:
    // a dream or an instruction-only recompile can legitimately change them.
    if (classification.kind === "prompt" && classification.metadata.contextMode === "fresh_invocation" &&
        (name === "loopforge_dream" || name === "loopforge_next")) {
      const { ok, submission_receipt, submissionHandle: current } = classification.metadata;
      const previous = args.submissionHandle;
      if (ok === true && submission_receipt === undefined && isHandle(previous) && isHandle(current) &&
          previous.sessionId === current.sessionId && previous.roundId === current.roundId) {
        return { kind: "forward", classification, result };
      }
    }
    if (name !== "loopforge_next") {
      if (classification.kind === "prompt") {
        switch (classification.metadata.contextMode) {
          case "same_invocation": return { kind: "same_invocation", classification, result };
          case "same_round_retry": return { kind: "same_round_retry", classification, result };
          case "fresh_invocation": return { kind: "fresh_invocation", classification, result };
        }
      }
      return { kind: "forward", result };
    }

    switch (classification.kind) {
      case "prompt": {
        switch (classification.metadata.contextMode) {
          case "same_invocation": return { kind: "same_invocation", classification, result };
          case "same_round_retry": return { kind: "same_round_retry", classification, result };
          case "fresh_invocation": return { kind: "fresh_invocation", classification, result };
        }
      }
      case "terminal": return { kind: "terminal", result };
      case "error": return { kind: "error", result };
      case "invalid": return { kind: "invalid", reason: classification.reason, result };
    }
  }
}
