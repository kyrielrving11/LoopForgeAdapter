import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InvocationHandle } from "../host/contracts.js";
import type { TrustedRequest } from "../request-boundary.js";
import { classifyLoopForgePromptResult, isRecord, validBoundary, type McpToolResult } from "./loopforge-result.js";
import { isHandle, singleObject, type BridgeCallResult, type Handle, type LoopForgeMcpClient } from "./bridge.js";

type Cause = "start" | "resume" | "lost" | "successor" | "redo";
type Instance = { instanceId: string; nativeId: string; pid: number };
interface Control {
  phase: "active" | "prepared" | "released" | "freezing";
  generation: number;
  operationId: string;
  cause: Cause;
  promptHash: string;
  deliveryRef: string;
  instance?: Instance;
  previous?: Instance;
}
export interface Work extends Record<string, unknown> {
  prompt: string;
  submissionHandle: Handle;
}
export type Incoming = { status: "stored" | "duplicate"; localRef: string };
type InputWork = (Work | { prompt: null; submissionHandle: Handle }) & { incoming: Incoming };
export type InputDelivery =
  | { disposition: "delivered" | "stored"; incoming: Incoming }
  | { disposition: "in_place"; incoming: Incoming; work: Work };
type PendingInput = {
  incoming: Incoming;
  work: Work | undefined;
  resolve: (delivery: InputDelivery) => void;
  reject: (error: unknown) => void;
};

/** The core explicitly refused before writing. Other failures may have
 * changed the held work, including a lost reply after durable storage. */
export class InputRefused extends Error {}

function instance(handle: InvocationHandle): Instance {
  return { instanceId: handle.invocationId, nativeId: handle.sessionId, pid: handle.pid };
}

function assertRetired(pid: number): void {
  try { process.kill(pid, 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  throw new Error("Previous host may still execute. Reconcile it before resuming.");
}

/** Per-supervisor private transport. No model arguments supply generation,
 * operation identity, native session, receipt or trusted input provenance. */
export class Handoff {
  private control: Control | undefined;
  private current: Handle | undefined;
  private assistance: { id: string; revisions: TrustedRequest[] } | undefined;
  // Intake is announced synchronously, before it can wait behind a tool
  // result. A revision counter sampled in prepare misses earlier arrivals.
  private queued = 0;
  private pending: PendingInput | undefined;

  constructor(private readonly client: LoopForgeMcpClient, readonly loopId: string) {}

  get held(): Handle {
    if (!this.current) throw new Error("Missing current work");
    return this.current;
  }

  track(value: unknown): void {
    if (!isHandle(value)) throw new Error("Missing work version");
    if (isDeepStrictEqual(this.current, value)) return;
    this.settleStored();
    this.current = { ...value };
  }

  private send(command: Record<string, unknown>) {
    return this.client.hostRequest!({ loopId: this.loopId, generation: this.control?.generation ?? 0,
      submissionHandle: this.current, ...command });
  }

  async reconnect(native?: string): Promise<void> {
    const prior = (await this.send({ action: "inspect" })).control as Control | undefined;
    if (prior && prior.phase !== "released") {
      const retiring = prior.instance ?? prior.previous;
      if (retiring) assertRetired(retiring.pid);
    }
    if (native && prior?.instance && prior.instance.nativeId !== native)
      throw new Error("Wrong transcript for this loop");
    this.control = prior;
  }

  async answer(requestId: string, response: string): Promise<void> {
    const result = await this.send({ action: "answer", requestId, response });
    const reply = classifyLoopForgePromptResult(result);
    if (reply.kind !== "prompt" || reply.metadata.ok !== true || reply.metadata.loopId !== this.loopId ||
        !isHandle(reply.metadata.submissionHandle))
      throw new Error("Operator answer unconfirmed. Check the saved request before retrying.");
    // This is an in-place update for the retired invocation. Normal lost
    // invocation recovery must build the opening before a new host sees it.
  }

  async prepare(handle: unknown, cause: Cause) {
    this.track(handle);
    const prior = this.control;
    const pending = prior?.phase === "prepared" || prior?.phase === "freezing" ? prior : undefined;
    const operationId = pending?.operationId ?? randomUUID();
    const requested = pending?.cause ?? cause;
    const response = await this.send({ action: "prepare", operationId, cause: requested });
    const control = response.control as Control;
    const work = response.work as Work;
    if (control.phase !== "prepared" || control.operationId !== operationId || control.cause !== requested ||
        typeof work?.prompt !== "string" || !work.prompt || !validBoundary(work) ||
        work.sessionId !== this.held.sessionId || !isHandle(work.submissionHandle) ||
        work.submissionHandle.sessionId !== this.held.sessionId || work.submissionHandle.roundId !== this.held.roundId ||
        control.promptHash !==
        createHash("sha256").update(work.prompt).digest("hex") ||
        (control.cause !== "resume" && (work.level !== "l2" || work.contextMode !== "fresh_invocation")))
      throw new Error("Unverified replacement prompt");
    this.control = control;
    this.track(work.submissionHandle);
    if (this.hasQueuedInput) throw new Error("Superseded host preparation");
    const { prompt, ...fields } = work;
    let activated: InvocationHandle | undefined;
    const onDelivered = async (candidate: InvocationHandle) => {
      if (activated || this.control !== control || this.hasQueuedInput)
        throw new Error("Superseded host preparation");
      const command = { action: "activate", operationId, deliveryRef: control.deliveryRef,
        promptHash: control.promptHash, instance: instance(candidate) };
      let result;
      try { result = await this.send(command); }
      catch (error) {
        // The reply can be lost after publication. Query before an idempotent
        // acknowledgement retry; never resubmit an evaluation or opening.
        const check = (await this.send({ action: "inspect" })).control as Control;
        if (check?.phase !== "active" || check.operationId !== operationId ||
            !isDeepStrictEqual(check.instance, command.instance)) throw error;
        result = await this.send(command);
      }
      const owner = result.control as Control;
      if (owner.phase !== "active" || owner.generation !== control.generation ||
          owner.operationId !== operationId || !isDeepStrictEqual(owner.instance, command.instance))
        throw new Error("Uncertain execution ownership");
      this.control = owner;
      this.track(result.submissionHandle);
      // Publication may already be durable. Retain the returned control
      // and handle for reconciliation, but never release stale execution.
      if (this.hasQueuedInput) throw new Error("Superseded host preparation");
      activated = candidate;
    };
    return { prompt, metadata: { ...fields, loopId: this.loopId, ok: true }, onDelivered,
      confirmed: (handle: InvocationHandle) => activated === handle && !this.hasQueuedInput };
  }

  async compact(handle: InvocationHandle): Promise<string> {
    const { notice } = await this.send({ action: "compact", instance: instance(handle) });
    if (typeof notice !== "string" || !notice.trim()) throw new Error("Missing compact notice");
    return notice;
  }

  async verify(handle: InvocationHandle): Promise<void> {
    const state = (await this.send({ action: "inspect" })).control as Control;
    if (!this.control || state?.phase !== "active" || !isDeepStrictEqual(state, this.control) ||
        !isDeepStrictEqual(state.instance, instance(handle))) throw new Error("Stale host instance");
  }

  queueInput(): void { this.queued++; }
  takeInput(): void { this.queued--; }
  get hasQueuedInput(): boolean { return this.queued > 0; }
  get awaitingOperator(): boolean { return !!this.assistance; }
  get question(): string | undefined { return this.assistance?.id; }

  bind(name: string, input: Record<string, unknown>): Record<string, unknown> {
    for (const key of ["submissionHandle", "sessionId", "loopId", "requestId"]) {
      if (Object.hasOwn(input, key)) throw new Error(`Omit ${key}. The host binds this tool to current work.`);
    }
    if (name === "loopforge_status") {
      if (input.view === "all" || input.view === "handle") throw new Error("Use standalone LoopForge for management views.");
      return { ...input, loopId: this.loopId };
    }
    if (name === "loopforge_operator_assist" && input.operation === "respond") {
      if (!this.question) throw new Error("No pending operator question for this work.");
      return { ...input, submissionHandle: this.held, requestId: this.question };
    }
    return { ...input, submissionHandle: this.held };
  }

  /** The core has no lease during an assistance pause. Keep exact edits
   * only in this trusted embedding until the matching answer is accepted. */
  holdRevision(input: TrustedRequest): boolean {
    if (!this.assistance || !["withdraw", "replace"].includes(input.relation.kind)) return false;
    this.assistance.revisions.push(input);
    return true;
  }

  /** Only the paused version that acknowledged this question can bind an answer. */
  private verifiedQuestionId(args: Record<string, unknown>, reply: Record<string, unknown> | undefined): string | undefined {
    if (reply?.ok !== true || reply.error !== undefined || reply.prompt != null ||
        reply.submissionError !== undefined || reply.submission_receipt !== undefined ||
        reply.sessionStatus !== "paused" || reply.pauseReason !== "operator_assistance") return;
    if (reply.loopId !== this.loopId || reply.sessionId !== this.held.sessionId ||
        !isDeepStrictEqual(reply.submissionHandle, this.held)) return;

    const { pendingOperatorRequest: pending, requestId, round, attempt } = reply;
    if (typeof requestId !== "string" || !requestId.trim() ||
        !isRecord(pending) || pending.status !== "awaiting_operator" || pending.requestId !== requestId ||
        !Number.isSafeInteger(round) || pending.round !== round ||
        !Number.isSafeInteger(attempt) || pending.attempt !== attempt) return;
    if (typeof args.question !== "string" || pending.question !== args.question.trim() ||
        typeof args.blocker !== "string" || pending.blocker !== args.blocker.trim()) return;
    return requestId;
  }

  async assistanceResult(args: Record<string, unknown>, decision: BridgeCallResult): Promise<McpToolResult | undefined> {
    // Explicit refusals leave the pending question and any queued edits intact.
    if (decision.result.isError) return;
    const response = singleObject(decision.result);
    if (response?.ok === false) return;
    if (args.operation === "request") {
      const id = this.verifiedQuestionId(args, response);
      if (!id || (this.assistance && this.assistance.id !== id))
        throw new Error("Unconfirmed operator question. Resume to check the pending request.");
      // An identical retry must not discard queued withdrawals or replacements.
      this.assistance ??= { id, revisions: [] };
      return;
    }
    const pending = this.assistance;
    if (args.operation !== "respond" || !pending || pending.id !== args.requestId ||
        decision.kind !== "forward" || !decision.classification)
      throw new Error("Unconfirmed operator answer. Resume to check the held work before acting.");
    this.track(decision.classification.metadata.submissionHandle);
    let latest: Work | undefined;
    for (const edit of pending.revisions) {
      const work = await this.receive(edit);
      if (work.prompt !== null) latest = work;
    }
    this.assistance = undefined;
    if (!latest) return;
    // Replace both blocks together. Reusing the original response would
    // reintroduce the old permission and give the model a stale handle.
    const { prompt, submissionHandle, sessionId, round, contextMode, contextReason, level,
      guidanceId, deliveryRef, warnings } = latest;
    if (!prompt || !isDeepStrictEqual(submissionHandle, this.held)) throw new Error("Missing revised assistance prompt");
    return { agentText: JSON.stringify({ ok: true, round, warnings }), content: [
      { type: "text", text: prompt },
      { type: "text", text: JSON.stringify({ ok: true, loopId: this.loopId, submissionHandle, sessionId,
        round, contextMode, contextReason, level, guidanceId, deliveryRef, warnings }) },
    ] };
  }

  async receive(input: TrustedRequest, mode: "append" | "initialize" = "append"): Promise<InputWork> {
    const { work: reply } = await this.send({ action: "input", mode, input });
    const failure = reply as { incoming?: { status: string }; submissionError?: { code: string };
      prompt?: unknown; inputDelivery?: string } | undefined;
    const message = mode === "initialize" ? "Opening request not confirmed for this round" : "Trusted input not received";
    if (failure?.incoming?.status === "not_received" && failure.submissionError?.code === "invalid_argument" &&
        failure.inputDelivery === "none" && failure.prompt === null)
      throw new InputRefused(message);
    const work = reply as InputWork;
    if (typeof work?.incoming?.localRef !== "string" || !work.incoming.localRef ||
        !isHandle(work.submissionHandle) || work.submissionHandle.sessionId !== this.held.sessionId ||
        work.submissionHandle.roundId !== this.held.roundId ||
        !(work.incoming.status === "stored" ? validBoundary(work) && typeof work.prompt === "string" && work.prompt &&
          work.inputDelivery === "prepared" && !isDeepStrictEqual(work.submissionHandle, this.held) :
          work.incoming.status === "duplicate" && work.prompt === null &&
            isDeepStrictEqual(work.submissionHandle, this.held)))
      throw new Error(message);
    this.track(work.submissionHandle);
    return work;
  }

  /** Keep only the last accepted caller waiting, outside the mutation queue.
   * A duplicate inherits the pending prompt. A refusal cannot claim it. */
  acceptInput(work: InputWork, resolve: PendingInput["resolve"], reject: PendingInput["reject"]): void {
    const delivery = work.prompt !== null ? work : this.pending?.work;
    this.settleStored();
    this.pending = { incoming: work.incoming, work: delivery, resolve, reject };
  }

  private settleStored(): void {
    const prior = this.pending;
    this.pending = undefined;
    prior?.resolve({ disposition: "stored", incoming: prior.incoming });
  }

  takeDelivery(): PendingInput | undefined {
    if (this.hasQueuedInput) return;
    const pending = this.pending;
    this.pending = undefined;
    return pending;
  }

  async release(): Promise<void> {
    if (this.control?.phase !== "active") return;
    await this.send({ action: "release", operationId: this.control.operationId });
  }
}
