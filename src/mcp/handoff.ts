import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InvocationHandle } from "../host/contracts.js";
import { isHandle, type Handle, type LoopForgeMcpClient } from "./bridge.js";

type Cause = "start" | "resume" | "lost" | "successor" | "redo" | "agent_restart_held" | "next_request";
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
  incoming?: { status: string };
}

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
  private revision = 0;

  constructor(private readonly client: LoopForgeMcpClient, readonly loopId: string) {}

  get held(): Handle {
    if (!this.current) throw new Error("Missing current work");
    return this.current;
  }

  track(value: unknown): void {
    if (!isHandle(value)) throw new Error("Missing work version");
    this.current = value;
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

  async prepare(handle: unknown, cause: Cause) {
    this.track(handle);
    const prior = this.control;
    const pending = prior?.phase === "prepared" || prior?.phase === "freezing" ? prior : undefined;
    const operationId = pending?.operationId ?? randomUUID();
    const revision = this.revision;
    const response = await this.send({ action: "prepare", operationId, cause: pending?.cause ?? cause });
    const control = response.control as Control;
    const work = response.work as Work;
    if (control.phase !== "prepared" || control.operationId !== operationId ||
        typeof work?.prompt !== "string" || !work.prompt || control.promptHash !==
        createHash("sha256").update(work.prompt).digest("hex") ||
        (control.cause !== "resume" && (work.level !== "l2" || work.contextMode !== "fresh_invocation")))
      throw new Error("Unverified replacement prompt");
    this.control = control;
    this.track(work.submissionHandle);
    const { prompt, ...fields } = work;
    let activated: InvocationHandle | undefined;
    const onDelivered = async (candidate: InvocationHandle) => {
      if (activated || this.control !== control || this.revision !== revision)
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
      activated = candidate;
    };
    return { prompt, metadata: { ...fields, loopId: this.loopId, ok: true }, onDelivered,
      confirmed: (handle: InvocationHandle) => activated === handle };
  }

  async verify(handle: InvocationHandle): Promise<void> {
    const state = (await this.send({ action: "inspect" })).control as Control;
    if (!this.control || state?.phase !== "active" || !isDeepStrictEqual(state, this.control) ||
        !isDeepStrictEqual(state.instance, instance(handle))) throw new Error("Stale host instance");
  }

  invalidateCandidate(): void { this.revision++; }

  async receive(input: unknown): Promise<Work> {
    const work = (await this.send({ action: "input", input })).work as Work;
    if (work?.incoming?.status !== "stored" && work?.incoming?.status !== "duplicate")
      throw new Error("Trusted input not received");
    this.track(work.submissionHandle);
    return work;
  }

  async release(): Promise<void> {
    if (this.control?.phase !== "active") return;
    await this.send({ action: "release", operationId: this.control.operationId });
  }
}
