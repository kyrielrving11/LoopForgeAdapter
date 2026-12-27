import type { InvocationHandle } from "../src/host/contracts.js";
import { parseCli, runAdapter } from "../src/cli.js";
import { LoopForgeSupervisor, type AgentToolResult, type SupervisorOptions } from "../src/supervisor.js";
import type { McpToolDefinition } from "../src/mcp/bridge.js";
import type { TrustedRequest } from "../src/request-boundary.js";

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
  fields.decision.description = "Use blocked with blocker only for a real obstacle.";
  if (end) delete fields.next_context;
  else fields.next_context = { type: "string", enum: ["fresh_invocation"],
    description: "Required for continue. Omit when blocked." };
  return copy;
}

export function acceptsStageSubmission(stage: Stage, evaluation: unknown): boolean {
  if (!evaluation || typeof evaluation !== "object") return false;
  const { decision, next_context } = evaluation as Record<string, unknown>;
  if (decision === "blocked") return next_context === undefined;
  return stage.index === stage.count ? decision === "complete" && next_context === undefined :
    decision === "continue" && next_context === "fresh_invocation";
}

type StageOptions = Omit<SupervisorOptions, "trustedRequests" | "pauseBeforeSuccessor" | "resumeSessionId"> & {
  stage: Stage;
};

/** The controlled comparison, including its restrictions and audit vocabulary,
 * lives entirely outside the product package. No future task text is supplied. */
export class StagedSupervisor extends LoopForgeSupervisor {
  private readonly stage: Stage;

  constructor({ stage: source, ...options }: StageOptions) {
    if ("resumeSessionId" in options || "trustedRequests" in options)
      throw new Error("Staged runs require isolated delivery");
    const stage = structuredClone(source);
    const audit = options.onAudit;
    super({ ...options,
      ...(audit && { onAudit: event => audit(event.type === "next_result" && event.route === "paused"
        ? { ...event, route: "stage_yield" } : event) }),
      pauseBeforeSuccessor(round) {
        if (round !== stage.index + 1 || stage.index >= stage.count) throw new Error("Unexpected staged successor");
        return true;
      },
    });
    this.stage = stage;
  }

  override async start(args: Record<string, unknown>) {
    validateStage(this.stage, true);
    if (args.currentUserInstruction !== undefined || args.invocationLost ||
        (!this.stage.request && args.task !== this.stage.original)) throw new Error("Wrong staged task");
    return super.start(args, this.stage.request ? stageRequest(this.stage) : undefined);
  }

  override async resume(args: Record<string, unknown>) {
    validateStage(this.stage, false);
    const host = await super.resume(args, { round: this.stage.index, request: stageRequest(this.stage) });
    if (!host) throw new Error("No held work for this stage");
    return host;
  }

  protected override get agentInstructions() {
    return [super.agentInstructions, stageContract(this.stage)].filter(Boolean).join("\n");
  }

  protected override async agentTools() {
    return (await super.agentTools())
      .filter(tool => tool.name !== "loopforge_restart_held" && tool.name !== "loopforge_defer_restart")
      .map(tool => stageTool(this.stage, tool));
  }

  protected override async dispatchAgentTool(current: InvocationHandle, name: string,
      args: Record<string, unknown>): Promise<AgentToolResult> {
    if (name === "loopforge_restart_held" || name === "loopforge_defer_restart" ||
        (name === "loopforge_next" && ("currentUserInstruction" in args || "recovery" in args ||
          !acceptsStageSubmission(this.stage, args.evaluation)))) {
      return { kind: "deliver", invocationId: current.invocationId, result: {
        isError: true, content: [{ type: "text", text: stageContract(this.stage) }],
      } };
    }
    return super.dispatchAgentTool(current, name, args);
  }
}

export async function runStage(argv: string[], stage: Stage): Promise<number> {
  const parsed = parseCli(argv);
  if (parsed === "help" || parsed.claudeSessionId || parsed.input.invocationLost)
    throw new Error("Expected a clean staged launch");
  validateStage(stage, parsed.command === "start");
  if (parsed.command === "resume") parsed.input.invocationLost = false;
  return runAdapter(parsed, options => new StagedSupervisor({ ...options, stage }));
}
