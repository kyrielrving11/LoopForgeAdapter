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
    end ? "This is the last request. Submit the final decision when finished." :
      'There are later requests. When finished with this one, submit decision "continue" and next_context "fresh_invocation". The host will supply the next request separately.',
    "Report an actual blocker as blocked. Use the current submission handle. No extra request is available in this session.",
  ].join(" ");
}

export function acceptsStageSubmission(stage: Stage, evaluation: unknown): boolean {
  if (!evaluation || typeof evaluation !== "object") return false;
  const { decision, next_context } = evaluation as Record<string, unknown>;
  if (decision === "blocked") return true;
  return stage.index === stage.count ? decision === "complete" :
    decision === "continue" && next_context === "fresh_invocation";
}
