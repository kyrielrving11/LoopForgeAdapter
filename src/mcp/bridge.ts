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

type Prompt = Extract<LoopForgeResultClassification, { kind: "prompt" }>;

/** One transport decision per reply. Inline updates never require a new host. */
export type BridgeCallResult =
  | { kind: "forward"; handle?: Handle; classification?: Prompt; result: McpToolResult }
  | { kind: "fresh_invocation"; cause: "successor" | "redo"; previous: Handle; classification: Prompt; result: McpToolResult }
  | Extract<LoopForgeResultClassification, { kind: "terminal" | "inactive" }>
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

/** Both an accepted continuation and an author stop commit this attempt. */
function committed(previous: Handle, receipt: unknown, decision: unknown): receipt is Record<string, unknown> {
  return isRecord(receipt) && receipt.transaction_id === previous.transactionId &&
    receipt.round_id === previous.roundId && receipt.decision === decision &&
    receipt.entered_history === true && receipt.record === "committed";
}

/** A recovered stop on resume has a separate route. Only validate a live
 * next reply against the decision that was actually submitted here. */
function verifiedStop(previous: unknown, args: Record<string, unknown>, result: McpToolResult): boolean {
  const body = singleObject(result);
  if (!body || !isHandle(previous) || body.sessionId !== previous.sessionId ||
      body.submissionHandle != null || body.recovery != null) return false;
  const { stopReason, submission_receipt: receipt } = body;
  // A control interrupt can stop a session without accepting this submission.
  if (stopReason == null || stopReason === "cancelled") return body.sessionStatus === "stopped" &&
    (!isRecord(receipt) || receipt.transaction_id !== previous.transactionId);
  if (args.recovery !== undefined || !isRecord(args.evaluation)) return false;
  const decision = args.evaluation.decision;
  return ((decision === "complete" && stopReason === "completed") ||
    (decision === "blocked" && stopReason === "blocked")) &&
    committed(previous, receipt, decision) && receipt.disposition === "stopped" &&
    receipt.loop_stop_reason === stopReason;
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
  if (!isRecord(args.evaluation) || recovery !== undefined) return false;
  const { decision, next_context } = args.evaluation;
  if (contextReason === "enforcement_retry")
    return decision === "complete" && next.roundId === previous.roundId &&
      isRecord(receipt) && receipt.round_id === previous.roundId && receipt.decision === decision &&
      receipt.transaction_id === undefined && typeof receipt.rejection_check === "string" && !!receipt.rejection_check.trim() &&
      receipt.disposition === "rejected" && receipt.record === "none" && receipt.entered_history === false;
  return decision === "continue" && next_context === metadata.contextMode &&
    (contextReason === "agent_requested" || contextReason === "agent_continuation") &&
    next.roundId !== previous.roundId && committed(previous, receipt, decision) &&
    receipt.disposition === "accepted" && isRecord(receipt.context) &&
    receipt.context.requested === next_context && receipt.context.status === "prepared";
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
          return { kind: "forward", handle: current, result };
        const unchanged = dream && isRecord(effect) && effect.applied === false && effect.reason === "no_effect" &&
          effect.delivery === undefined;
        const duplicate = answer && typeof receipt.answeredRequestId === "string" && receipt.answeredRequestId === args.requestId;
        return !changed && (unchanged || duplicate) ? { kind: "forward", result } : invalid();
      }
    }

    const classification = classifyLoopForgeNextResult(result);
    const inline = dream || answer || relay;
    if (classification.kind === "error") return classification.stalled
      ? { kind: "inactive", status: "stalled", result }
      : { kind: "forward", result };
    if (classification.kind === "inactive" && classification.status === "stalled") return classification;
    if (classification.kind === "terminal" && !inline && !verifiedStop(previous, args, result))
      return invalid();
    if (classification.kind !== "prompt") return inline ? invalid() : classification;

    const { metadata } = classification;
    const { submissionHandle: current, dream: outcome } = metadata;
    const fresh = !inline && metadata.contextMode === "fresh_invocation";
    if (!isHandle(previous) || !isHandle(current) || metadata.ok !== true ||
        (metadata.sessionId !== undefined && metadata.sessionId !== previous.sessionId)) return invalid(fresh);

    // A held edit can carry the original L2 header. Only a verified transition
    // can replace a conversation. Check once, before handing it to the host.
    if (inline) {
      if (metadata.submission_receipt !== undefined || metadata.recovery !== undefined ||
          !heldVersion(previous, current) || previous.transactionId === current.transactionId) return invalid();
      if (dream ? !isRecord(outcome) || outcome.delivery !== "full" || outcome.applied !== true
          : outcome !== undefined) return invalid();
      // A changed version alone does not prove that a new instruction was saved.
      if (relay && (metadata.inputDelivery !== "prepared" || !isRecord(metadata.incoming) ||
          metadata.incoming.status !== "stored" || typeof metadata.incoming.localRef !== "string" ||
          !metadata.incoming.localRef.trim())) return invalid();
    } else if (!verifiedTransition(previous, args, metadata)) return invalid(fresh);
    if (fresh) return { kind: "fresh_invocation", cause: args.recovery === undefined ? "successor" : "redo",
      previous, classification, result };
    return { kind: "forward", handle: current, classification, result };
  }
}
