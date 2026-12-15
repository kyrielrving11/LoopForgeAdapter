import { isDeepStrictEqual } from "node:util";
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

type Handle = { sessionId: string; roundId: string; transactionId: string };

export type BridgeCallResult =
  | { kind: "dream_effect"; handle: Handle; result: McpToolResult }
  | { kind: "forward"; classification?: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_round_retry"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "fresh_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "terminal"; result: McpToolResult }
  | { kind: "error"; result: McpToolResult }
  | { kind: "invalid"; reason: string; result: McpToolResult };

function isHandle(value: unknown): value is Handle {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  return ["sessionId", "roundId", "transactionId"].every((key) => {
    const id = (value as Record<string, unknown>)[key];
    return typeof id === "string" && id.length > 0;
  });
}

function singleObject(result: McpToolResult): Record<string, unknown> | undefined {
  const item = result.content?.[0];
  if (result.isError || result.content?.length !== 1 || item?.type !== "text" || !item.text) return;
  try {
    const value = JSON.parse(item.text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { return; }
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

  /** Supervisor-only compensation for a prompt which never reached a host.
   * Older servers may silently ignore unknown fields. Never send them an
   * unconditional pause, even after a read-only check of the handle. */
  async pauseFailedDelivery(metadata: Record<string, unknown>): Promise<boolean> {
    const { submissionHandle, sessionId } = metadata;
    if (metadata.ok !== true || !isHandle(submissionHandle) || submissionHandle.sessionId !== sessionId) return false;
    const pause = (await this.client.listTools()).find(tool => tool.name === "loopforge_pause");
    const schema = pause?.inputSchema;
    if (!schema || typeof schema !== "object" || !("properties" in schema) ||
        !schema.properties || typeof schema.properties !== "object" ||
        !Object.hasOwn(schema.properties, "submissionHandle")) return false;
    const reply = singleObject(await this.client.callTool("loopforge_pause", { sessionId, submissionHandle }));
    return reply?.ok === true && reply.sessionId === sessionId && reply.status === "paused";
  }

  /** Plain resume re-delivers an existing prompt after compression. Check the
   * live handle before entering that lifecycle path and again on the reply. */
  async redeliverEffect(loopId: string, expected: Handle): Promise<string> {
    const live = singleObject(await this.client.callTool("loopforge_status", { loopId, view: "handle" }));
    if (live?.ok !== true || live.loopId !== loopId || live.status !== "running" ||
        !isDeepStrictEqual(live.submissionHandle, expected)) {
      throw new Error("Dream no longer identifies a live held prompt");
    }
    const reply = classifyLoopForgeNextResult(await this.client.callTool("loopforge_resume", { loopId }));
    if (reply.kind !== "prompt" || reply.metadata.ok !== true || reply.metadata.loopId !== loopId ||
        !isDeepStrictEqual(reply.metadata.submissionHandle, expected)) {
      throw new Error("LoopForge did not re-deliver the expected held prompt");
    }
    return reply.prompt;
  }

  async callAgentTool(name: string, args: Record<string, unknown>): Promise<BridgeCallResult> {
    if (isSupervisorOwnedTool(name)) {
      throw new Error(`Supervisor-owned LoopForge tool cannot be called by the Agent: ${name}`);
    }
    const result = await this.client.callTool(name, args);
    const classification = classifyLoopForgeNextResult(result);
    if (name === "loopforge_dream" && classification.kind === "terminal") {
      const receipt = singleObject(result);
      const dream = receipt?.dream;
      if (receipt?.ok === true && dream && typeof dream === "object" &&
          "delivery" in dream && dream.delivery === "effect" && "applied" in dream && dream.applied === true &&
          isHandle(receipt.submissionHandle)) {
        return { kind: "dream_effect", handle: receipt.submissionHandle, result };
      }
    }
    // A held prompt retains its original contextMode. Re-delivering it is not
    // another invocation boundary. A retry escalation has a submission receipt
    // even though it stays in the same round. Never compare transaction IDs:
    // Dream, instruction edits and operator answers can rotate them.
    const canRedeliver = name === "loopforge_dream" || name === "loopforge_next" ||
      (name === "loopforge_operator_assist" && args.operation === "respond");
    if (classification.kind === "prompt" && classification.metadata.contextMode === "fresh_invocation" &&
        canRedeliver) {
      const { ok, submission_receipt, submissionHandle: current } = classification.metadata;
      const previous = args.submissionHandle;
      if (ok === true && submission_receipt === undefined && isHandle(previous) && isHandle(current) &&
          previous.sessionId === current.sessionId && previous.roundId === current.roundId) {
        return { kind: "forward", classification, result };
      }
    }
    if (name !== "loopforge_next" && classification.kind !== "prompt") return { kind: "forward", result };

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
