import {
  classifyLoopForgeNextResult,
  isRecord,
  type LoopForgeResultClassification,
  type McpToolResult,
} from "./loopforge-result.js";

export const AGENT_TOOLS: readonly string[] = [
  "loopforge_next", "loopforge_status", "loopforge_dream", "loopforge_checkpoint", "loopforge_operator_assist",
];

export interface McpToolDefinition {
  name: string;
  [key: string]: unknown;
}

export interface LoopForgeMcpClient {
  enableHosting?(): Promise<void>;
  hostRequest?(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  getInstructions?(): string | undefined;
  listTools(): Promise<McpToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>, retainedPrompt?: string): Promise<McpToolResult>;
}

export type Handle = { sessionId: string; roundId: string; transactionId: string };

export type BridgeCallResult =
  | { kind: "dream_effect"; handle: Handle; result: McpToolResult }
  | { kind: "forward"; classification?: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "same_round_retry"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | { kind: "fresh_invocation"; classification: Extract<LoopForgeResultClassification, { kind: "prompt" }>; result: McpToolResult }
  | Extract<LoopForgeResultClassification, { kind: "terminal" | "inactive" }>
  | { kind: "error"; result: McpToolResult }
  | { kind: "invalid"; reason: string; unconfirmedHandoff?: boolean; result: McpToolResult };

export function isHandle(value: unknown): value is Handle {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  return ["sessionId", "roundId", "transactionId"].every((key) => {
    const id = (value as Record<string, unknown>)[key];
    return typeof id === "string" && id.length > 0;
  });
}

/** An in-place tool may rebind an attempt, never another session or round. */
function heldVersion(previous: unknown, current: unknown): current is Handle {
  return isHandle(previous) && isHandle(current) &&
    previous.sessionId === current.sessionId && previous.roundId === current.roundId;
}

/** Bind the accepted record to the exact submitted attempt. A valid L2
 * header alone cannot authorize retiring the current conversation. */
export function verifiedSuccessor(previous: Handle, metadata: Record<string, unknown>):
    metadata is Record<string, unknown> & { submissionHandle: Handle } {
  const { submissionHandle: next, submission_receipt: receipt, contextReason } = metadata;
  return (contextReason === "agent_requested" || contextReason === "agent_continuation") &&
    isHandle(next) && next.sessionId === previous.sessionId && next.roundId !== previous.roundId &&
    isRecord(receipt) && receipt.disposition === "accepted" && receipt.transaction_id === previous.transactionId &&
    receipt.round_id === previous.roundId && receipt.decision === "continue" &&
    receipt.entered_history === true && receipt.record === "committed";
}

/** Check the evidence appropriate to the operation. Explicit recovery
 * restores a checkpoint without submitting the abandoned evaluation. */
function verifiedTransition(previous: Handle, args: Record<string, unknown>, metadata: Record<string, unknown>): boolean {
  const { submissionHandle: next, submission_receipt: receipt, contextReason, recovery } = metadata;
  if (!isHandle(next) || next.sessionId !== previous.sessionId || next.transactionId === previous.transactionId)
    return false;
  if (args.recovery !== undefined) {
    return args.evaluation === undefined && isRecord(args.recovery) && contextReason === "recovery_redo" &&
      isRecord(recovery) && typeof recovery.target_checkpoint_id === "string" &&
      recovery.target_checkpoint_id === args.recovery.target_checkpoint_id &&
      recovery.redo_round === metadata.round && typeof metadata.round === "number" &&
      isRecord(recovery.restore) && recovery.restore.status === "verified";
  }
  if (args.evaluation === undefined || recovery !== undefined) return false;
  if (contextReason === "enforcement_retry")
    return next.roundId === previous.roundId && isRecord(receipt) && receipt.round_id === previous.roundId &&
      receipt.disposition === "rejected" && receipt.record === "none" && receipt.entered_history === false;
  return verifiedSuccessor(previous, metadata);
}

export function singleObject(result: McpToolResult): Record<string, unknown> | undefined {
  const item = result.content?.[0];
  if (result.isError || result.content?.length !== 1 || item?.type !== "text" || !item.text) return;
  try {
    const value = JSON.parse(item.text);
    return isRecord(value) ? value : undefined;
  } catch { return; }
}

/**
 * Host-neutral LoopForge MCP routing. The caller owns the actual MCP server
 * transport and decides how a fresh result is withheld from the old host
 * invocation. This object never stores a handle, round cursor, or transcript.
 */
export class LoopForgeMcpBridge {
  constructor(private readonly client: LoopForgeMcpClient, private readonly operatorAvailable = false) {}

  private available(name: string): boolean {
    return AGENT_TOOLS.includes(name) && (name !== "loopforge_operator_assist" || this.operatorAvailable);
  }

  async listAgentTools(): Promise<McpToolDefinition[]> {
    const tools = await this.client.listTools();
    return tools.filter((tool) => this.available(tool.name));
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

  async callAgentTool(name: string, args: Record<string, unknown>, retainedPrompt?: string): Promise<BridgeCallResult> {
    if (!this.available(name)) {
      throw new Error(`Tool unavailable for this invocation: ${name}`);
    }
    const result = await this.client.callTool(name, args, retainedPrompt);
    const dream = name === "loopforge_dream";
    const answer = name === "loopforge_operator_assist" && args.operation === "respond";
    const relay = name === "loopforge_next" && args.currentUserInstruction !== undefined &&
      args.evaluation === undefined && args.recovery === undefined;
    if (!dream && !answer && name !== "loopforge_next") return { kind: "forward", result };

    const previous = args.submissionHandle;
    const invalid = (unconfirmedHandoff = false): BridgeCallResult =>
      ({ kind: "invalid", reason: "Unverified work transition", unconfirmedHandoff, result });
    if (dream || answer) {
      const receipt = singleObject(result);
      if (receipt?.ok === true) {
        const { submissionHandle: current, dream: effect } = receipt;
        if (receipt.prompt != null || receipt.submission_receipt !== undefined || receipt.error !== undefined ||
            receipt.submissionError !== undefined || !isHandle(previous) || !heldVersion(previous, current))
          return invalid();
        const changed = previous.transactionId !== current.transactionId;
        if (changed && dream && isRecord(effect) && effect.delivery === "effect" && effect.applied === true)
          return { kind: "dream_effect", handle: current, result };
        const unchanged = dream && isRecord(effect) && effect.applied === false && effect.reason === "no_effect" &&
          effect.delivery === undefined;
        const duplicate = answer && typeof receipt.answeredRequestId === "string" && receipt.answeredRequestId === args.requestId;
        return !changed && (unchanged || duplicate) ? { kind: "forward", result } : invalid();
      }
    }

    const classification = classifyLoopForgeNextResult(result);
    if (classification.kind === "prompt") {
      const metadata = classification.metadata;
      const { submissionHandle: current, dream: outcome } = metadata;
      const handoff = !dream && !answer && !relay && metadata.contextMode === "fresh_invocation";
      if (!isHandle(previous) || metadata.ok !== true ||
          (metadata.sessionId !== undefined && metadata.sessionId !== previous.sessionId)) return invalid(handoff);
      // An in-place edit retains the boundary that began the attempt, even L2.
      if (dream || answer || relay) {
        if (metadata.submission_receipt !== undefined || metadata.recovery !== undefined ||
            !heldVersion(previous, current)) return invalid();
        if (dream && (previous.transactionId === current.transactionId || !isRecord(outcome) ||
            outcome.delivery !== "full" || outcome.applied !== true)) return invalid();
        return { kind: "forward", classification, result };
      }
      if (!verifiedTransition(previous, args, metadata)) return invalid(handoff);
    } else if ((dream || answer || relay) && classification.kind !== "error") return invalid();

    switch (classification.kind) {
      case "prompt": {
        switch (classification.metadata.contextMode) {
          case "same_invocation": return { kind: "same_invocation", classification, result };
          case "same_round_retry": return { kind: "same_round_retry", classification, result };
          case "fresh_invocation": return { kind: "fresh_invocation", classification, result };
        }
      }
      case "inactive":
      case "terminal": return classification;
      case "error": return { kind: "error", result };
      case "invalid": return { kind: "invalid", reason: classification.reason, result };
    }
  }
}
