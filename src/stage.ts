import type { McpToolDefinition } from "./mcp/bridge.js";
import type { TrustedRequest } from "./request-boundary.js";

/** A trusted runner supplies only the currently open request. The model never
 * selects the step, delivers the next request, or supplies a checkpoint. */
export interface Stage {
  readonly index: number;
  readonly count: number;
  readonly original: string;
  /** Issuer-provided boundaries for this request only. On the first step,
   * start.task is the separate immutable objective. */
  readonly request?: Omit<TrustedRequest, "original">;
}

export function validateStage(stage: Stage, start: boolean): void {
  if (!Number.isSafeInteger(stage.count) || !Number.isSafeInteger(stage.index) ||
      stage.index < 1 || stage.index > stage.count || start !== (stage.index === 1) ||
      typeof stage.original !== "string" || !stage.original.trim() ||
      (stage.request !== undefined && (!stage.request || typeof stage.request !== "object" ||
        "original" in stage.request || (start && stage.request.relation?.kind !== "new"))))
    throw new Error("Invalid stage or launch mode");
}

export function stageRequest(stage: Stage): TrustedRequest {
  if (stage.request) return { ...stage.request, original: stage.original };
  const id = `stage-${stage.index}`;
  return { sourceKey: { source: "stage-runner", messageId: id, revision: "1" },
    requestId: id, relation: { kind: "new" }, original: stage.original };
}

export function stageContract(stage: Stage): string {
  const end = stage.index === stage.count;
  return [
    `External request ${stage.index} of ${stage.count}. One work round covers this request.`,
    end ? 'This is the last request. Submit decision "complete" when finished.' :
      'There are later requests. When finished with this one, submit decision "continue" and next_context "fresh_invocation". The host will supply the next request separately.',
    'Report an actual blocker as "blocked". Submit the current handle and evaluation. Omit currentUserInstruction and recovery in staged runs.',
  ].join(" ");
}

/** Restrict the per-host copy only. The shared core catalog also serves
 * normal sessions which support instruction relays and rollback. */
export function stageTool(stage: Stage, tool: McpToolDefinition): McpToolDefinition {
  if (tool.name !== "loopforge_next") return tool;
  const copy = structuredClone(tool);
  const schema = copy.inputSchema as { required: string[]; properties: Record<string, unknown> };
  const evaluation = schema?.properties?.evaluation as {
    description: string; properties: Record<string, Record<string, unknown>>;
  };
  const fields = evaluation?.properties;
  if (!fields?.decision || !fields.memory_patch || !fields.next_context || !schema.properties.submissionHandle)
    throw new Error("Missing staged submission schema");
  const end = stage.index === stage.count;
  copy.description = stageContract(stage);
  delete schema.properties.currentUserInstruction;
  delete schema.properties.recovery;
  schema.required = ["submissionHandle", "evaluation"];
  evaluation.description = "Submit this request with decision and memory_patch. Use {} for unchanged memory.";
  fields.decision.enum = [end ? "complete" : "continue", "blocked"];
  if (end) delete fields.next_context;
  else fields.next_context.enum = ["fresh_invocation"];
  return copy;
}

export function acceptsStageSubmission(stage: Stage, evaluation: unknown): boolean {
  if (!evaluation || typeof evaluation !== "object") return false;
  const { decision, next_context } = evaluation as Record<string, unknown>;
  if (decision === "blocked") return true;
  return stage.index === stage.count ? decision === "complete" :
    decision === "continue" && next_context === "fresh_invocation";
}
