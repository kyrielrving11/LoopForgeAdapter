import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Handoff, InputRefused, type InputDelivery, type Incoming, type Work } from "./mcp/handoff.js";
import { restoreCurrent } from "./mcp/restore.js";
import { RequestBoundary, type AnswerReceipt, type TrustedRequest } from "./request-boundary.js";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { HostCapabilities, HostDriver, InvocationHandle, InvocationInput, InvocationStopReason, TurnStop } from "./host/contracts.js";
import { contextReason, label, ToolObserver, type ToolAudit } from "./tool-audit.js";
import { LoopForgeMcpBridge, isHandle, singleObject, type BridgeCallResult, type LoopForgeMcpClient, type McpToolDefinition } from "./mcp/bridge.js";
import { BridgeControlServer, type BridgeControlRequest, type BridgeControlResponse, type BridgeToolDecision } from "./mcp/control.js";
import { classifyLoopForgePromptResult, type McpToolResult } from "./mcp/loopforge-result.js";

const REQUIRED_AUTOMATIC_CAPABILITIES: Array<keyof HostCapabilities> = [
  "cleanConversation",
  "interactiveTransport",
  "roundMetadataDelivery",
  "promptDeliveryConfirmation",
  "hardStop",
  "workspaceContinuity",
  "toolResultInterception",
];

export class AutomaticBoundaryUnavailableError extends Error {
  constructor(readonly missing: Array<keyof HostCapabilities>) {
    super(`Automatic boundary mode is unavailable: ${missing.join(", ")}`);
    this.name = "AutomaticBoundaryUnavailableError";
  }
}

export type AgentToolResult =
  | { kind: "paused"; previousInvocationId: string; result: McpToolResult }
  | { kind: "deliver"; invocationId: string; result: McpToolResult }
  | { kind: "handoff"; previousInvocationId: string; replacementInvocationId: string; result: McpToolResult }
  | { kind: "terminal"; previousInvocationId: string; result: McpToolResult };

export interface SupervisorOptions {
  /** A controlled worker can return a committed fresh successor to its
   * scheduler instead of launching another host in this process. */
  pauseBeforeSuccessor?: (round: number) => boolean;
  /** Trusted embedding only. CLI input and model reports are not receipts. */
  trustedRequests?: boolean;
  host: HostDriver;
  loopforge: LoopForgeMcpClient;
  workspace: string;
  mcpConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  bridgeServerPath?: string;
  bridgeServerName?: string;
  /** Native Claude session to resume for a cold adapter process. */
  resumeSessionId?: string;
  onTerminalResult?: (result: McpToolResult) => void;
  onAudit?: (event: SupervisorAuditEvent) => void;
}

export type SupervisorAuditEvent = (ToolAudit | {
  [key: string]: unknown;
  type: "loopforge_request" | "prompt_result" | "next_result" | "handoff_result";
  tool: string;
  invocationLost: boolean;
  invocationLostExpected?: boolean;
  invocationLostCorrect?: boolean;
  claudeResumeRequested?: boolean;
  claudeResumeUsed: boolean;
  next_context?: string | null;
  contextMode?: string;
  contextReason?: string;
  level?: string;
  promptSha256?: string;
  promptUtf8Bytes?: number;
  previousSessionHash?: string;
  currentSessionHash?: string;
}) & {
  cause?: "agent_restart_held" | "next_request" | "successor" | "redo";
  route?: string;
  sessionChanged?: boolean;
};

/**
 * Owns orchestration only. LoopForge remains authoritative for lifecycle and
 * prompt facts; the host remains authoritative for the Agent process.
 */
export class LoopForgeSupervisor {
  private readonly pauseBeforeSuccessor: SupervisorOptions["pauseBeforeSuccessor"];
  private successorPaused = false;
  get pausedAtSuccessor(): boolean { return this.successorPaused; }
  get awaitingOperator(): boolean { return this.handoff?.awaitingOperator === true; }
  private handoff: Handoff | undefined;
  private retirementUnconfirmed = false;
  private requests: RequestBoundary | undefined;
  private readonly trustedRequests: boolean;
  private readonly bridge: LoopForgeMcpBridge;
  private readonly host: HostDriver;
  private readonly loopforge: LoopForgeMcpClient;
  private readonly workspace: string;
  private readonly mcpConfigPath: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly bridgeServerPath: string;
  private readonly bridgeServerName: string;
  private readonly resumeSessionId: string | undefined;
  private readonly onTerminalResult: ((result: McpToolResult) => void) | undefined;
  private readonly onAudit: ((event: SupervisorAuditEvent) => void) | undefined;
  private readonly toolObserver: ToolObserver | undefined;
  private operations: Promise<void> = Promise.resolve();
  private active: InvocationHandle | undefined;
  private activeControl: BridgeControlServer | undefined;
  private activeControlEndpoint: { address: string; token: string } | undefined;
  private activeSessionId: string | undefined;
  private activeLoopId: string | undefined;
  private capabilities: HostCapabilities | undefined;

  constructor(options: SupervisorOptions) {
    this.pauseBeforeSuccessor = options.pauseBeforeSuccessor;
    this.host = options.host;
    this.trustedRequests = options.trustedRequests === true;
    this.loopforge = options.loopforge;
    this.bridge = new LoopForgeMcpBridge(options.loopforge);
    this.workspace = options.workspace;
    this.mcpConfigPath = options.mcpConfigPath;
    this.env = options.env;
    this.bridgeServerPath = options.bridgeServerPath ?? path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "mcp/bridge-server.js",
    );
    this.bridgeServerName = options.bridgeServerName ?? "loopforge-adapter";
    this.resumeSessionId = options.resumeSessionId;
    this.onTerminalResult = options.onTerminalResult;
    this.onAudit = options.onAudit;
    if (this.onAudit) this.toolObserver = new ToolObserver(event => this.audit(event));
  }

  get activeInvocationId(): string | undefined {
    return this.active?.invocationId;
  }

  get activeInvocation(): InvocationHandle | undefined {
    return this.active;
  }

  get activeLoopSessionId(): string | undefined {
    return this.activeSessionId;
  }

  get activeLoopIdValue(): string | undefined {
    return this.activeLoopId;
  }

  async probe(): Promise<HostCapabilities> {
    return this.runExclusive(async () => {
      this.capabilities = await this.host.probe();
      return this.capabilities;
    });
  }

  /** A trusted embedding may supply the first original independently of
   * the immutable task. It is never parsed from the model-facing arguments. */
  async start(args: Record<string, unknown>, first?: TrustedRequest): Promise<InvocationHandle | undefined> {
    return this.startLifecycle("loopforge_start", structuredClone(args),
      first === undefined ? undefined : { round: 1, request: structuredClone(first) });
  }

  /** Initialize only the expected fresh round before exposing work to a host. */
  async resume(args: Record<string, unknown>, initial?: { round: number; request: TrustedRequest }):
      Promise<InvocationHandle | undefined> {
    return this.startLifecycle("loopforge_resume", structuredClone(args), structuredClone(initial));
  }

  async handleAgentToolCall(name: string, args: Record<string, unknown>, admission?: string): Promise<AgentToolResult> {
    const invocationId = this.active?.invocationId;
    return this.runExclusive(async () => {
      const current = this.active;
      if (!current || current.invocationId !== invocationId) throw new Error("Agent invocation is inactive or stale");
      const release = this.host.beginToolCall?.(current, name, admission);
      try {
        const run = () => this.dispatchAgentTool(current, name, args);
        return this.toolObserver
          ? await this.toolObserver.observe("agent", this.sessionHash(current.sessionId), name, args, run, value => value.result)
          : await run();
      } finally { release?.(); }
    });
  }

  protected async dispatchAgentTool(current: InvocationHandle, name: string, args: Record<string, unknown>): Promise<AgentToolResult> {
    if (this.handoff) {
      await this.handoff.verify(current);
      // The input may have arrived during the ownership check. Let it
      // advance the handle before dispatching a mutation to the core.
      if (this.handoff.hasQueuedInput && name !== "loopforge_status" && name !== "loopforge_replay")
        throw new Error("Pending input. Read current work and the live handle before retrying.");
    }
    if (name === "loopforge_restart_held" || name === "loopforge_defer_restart") {
      const deferred = name === "loopforge_defer_restart";
      if (!this.handoff || !isDeepStrictEqual(args.submissionHandle, this.handoff.held) ||
          Object.keys(args).length !== (deferred ? 2 : 1)) throw new Error("Invalid or stale restart request");
      if (!deferred) return await this.restart(current, "agent_restart_held");
      if (!this.requests) throw new Error("Trusted request receipts unavailable");
      const scope = args.operation === "reserve" ? await this.handoff.requestScope() : null;
      this.requests.preference(args.operation, scope);
      return { kind: "deliver", invocationId: current.invocationId, result: { content: [{ type: "text",
        text: JSON.stringify({ ok: true, operation: args.operation, lifetime: "supervisor session" }) }] } };
    }
    const retained = this.handoff && name === "loopforge_next" ? current.takeRetainedPrompt?.() : undefined;
    const decision = await this.bridge.callAgentTool(name, args, retained);
    if (name === "loopforge_operator_assist" && this.handoff) {
      let revised: McpToolResult | undefined;
      try { revised = await this.handoff.assistanceResult(args, decision); }
      catch (error) {
        // The answer may already be durable. Never deliver the old
        // authorization or automatically replay a failed revision.
        this.requests = undefined;
        await this.retire(current, "adapter_error");
        throw error;
      }
      if (revised) {
        this.refresh(current, this.handoff.held);
        return { kind: "deliver", invocationId: current.invocationId, result: revised };
      }
    }
    const result = await this.applyAgentDecision(current, decision);
    if (name === "loopforge_next") this.auditNextResult(current, args, decision, result);
    return result;
  }

  /** Wait for an in-flight handoff before the CLI selects the next stream. */
  async nextInvocation(previousId: string): Promise<InvocationHandle | undefined> {
    return this.runExclusive(async () => this.active?.invocationId === previousId ? undefined : this.active);
  }

  /** Closing the control socket blocks further calls even when the native
   * host cannot prove termination. Only a reconciled peer may resume then. */
  private async retire(handle: InvocationHandle, reason: InvocationStopReason,
      control = this.activeControl): Promise<void> {
    this.active = undefined;
    this.activeControl = undefined;
    this.activeControlEndpoint = undefined;
    this.activeSessionId = this.activeLoopId = undefined;
    try { await this.host.stopInvocation(handle, reason); }
    catch (error) { this.retirementUnconfirmed = true; throw error; }
    finally { await control?.close(); }
  }

  async stop(reason: "terminal" | "user_interrupt" | "adapter_error" = "terminal"): Promise<void> {
    await this.runExclusive(async () => {
      const current = this.active;
      if (!current) return;
      this.requests = undefined;
      await this.retire(current, reason);
      await this.handoff?.release();
    });
  }

  async pause(after?: { invocation: InvocationHandle; event: TurnStop }): Promise<McpToolResult | undefined> {
    return this.runExclusive(async () => {
      const current = this.active;
      const sessionId = this.activeSessionId;
      if (!current || !sessionId) return undefined;
      // The Stop may have been queued behind a handoff or a new native turn.
      if (after && (current !== after.invocation || current.isCurrentTurnEnd?.(after.event) === false)) return undefined;
      // An ordinary waiting host is still working. Only an acknowledged
      // assistance pause can retire it without a drain or a submission.
      if (after?.event.type === "turn_waiting" && (!this.awaitingOperator || !current.isCurrentTurnEnd)) return undefined;
      this.requests = undefined;
      await this.retire(current, "user_interrupt");
      return this.loopforge.callTool("loopforge_pause", { sessionId });
    });
  }

  private async startLifecycle(tool: "loopforge_start" | "loopforge_resume", args: Record<string, unknown>,
      initial?: { round: number; request: TrustedRequest }): Promise<InvocationHandle | undefined> {
    return this.runExclusive(async () => {
      if (this.retirementUnconfirmed) throw new Error("Unconfirmed retirement. Reconcile the host before resuming.");
      if (this.active) throw new Error("A LoopForge invocation is already active");
      await this.ensureAutomaticCapabilities();
      if (this.successorPaused) throw new Error("This worker has already returned its successor");
      if ((initial !== undefined || this.pauseBeforeSuccessor) && !this.capabilities?.controlledHandoff)
        throw new Error("Opening requests and scheduled pauses require controlled handoff");
      if (initial !== undefined && (!initial?.request || !Number.isSafeInteger(initial.round) || initial.round < 1 ||
          this.resumeSessionId || args.invocationLost || args.currentUserInstruction !== undefined))
        throw new Error("Expected a single trusted opening request for a fresh round");
      if (tool === "loopforge_start" && this.resumeSessionId !== undefined) {
        throw new Error("A Claude session ID can only be resumed with loopforge_resume");
      }
      const invocationLost = tool === "loopforge_resume" && args.invocationLost === true;
      if (this.resumeSessionId !== undefined && !this.resumeSessionId.trim()) {
        throw new Error("A Claude session ID must not be empty");
      }
      if (invocationLost && this.resumeSessionId !== undefined) {
        throw new Error("Cannot declare invocationLost while resuming a Claude session");
      }
      this.audit({
        type: "loopforge_request", tool, invocationLost,
        claudeResumeUsed: false,
        claudeResumeRequested: this.resumeSessionId !== undefined,
      });
      if (this.capabilities?.controlledHandoff) {
        if (!this.loopforge.enableHosting || !this.loopforge.hostRequest || !this.host.updatePrompt)
          throw new Error("Controlled delivery requires host control and compact recovery");
        if (this.trustedRequests && !this.host.freezeIdle) throw new Error("Missing trusted idle barrier");
        await this.loopforge.enableHosting();
        if (tool === "loopforge_resume") {
          if (typeof args.loopId !== "string") throw new Error("Missing loopId");
          this.handoff = new Handoff(this.loopforge, args.loopId);
          await this.handoff.reconnect(this.resumeSessionId);
        }
      } else if (this.trustedRequests) throw new Error("Trusted requests require controlled handoff");
      let result: McpToolResult;
      if (tool === "loopforge_start" && initial) {
        const loopId = args.loopId === undefined ? randomUUID() : args.loopId;
        result = await this.loopforge.hostRequest!({ action: "start", loopId,
          args: { ...args, loopId }, input: initial.request });
      } else result = await this.loopforge.callTool(tool, args);
      const classification = classifyLoopForgePromptResult(result);
      if (classification.kind === "error" && classification.code === "lease_conflict") {
        throw new Error("LoopForge lease conflict. Check the active process before retrying. No host was started.");
      }
      if (classification.kind === "terminal") {
        this.onTerminalResult?.(result);
        return undefined;
      }
      if (classification.kind !== "prompt") {
        throw new Error(`LoopForge ${tool} did not return a held prompt (${classification.kind})`);
      }
      try {
        const fresh = classification.metadata.contextMode === "fresh_invocation";
        if (tool === "loopforge_resume" && !fresh && this.resumeSessionId === undefined) {
          throw new Error("A continued LoopForge prompt needs the existing Claude session via --claude-session-id, or invocationLost: true");
        }
        if (this.resumeSessionId && fresh) {
          throw new Error("Cannot resume a Claude transcript for a fresh_invocation prompt; omit --claude-session-id and let LoopForge start a clean session");
        }
        let invocation: InvocationHandle;
        if (this.capabilities?.controlledHandoff) {
          const loopId = this.loopIdFrom(classification.metadata);
          if (!loopId) throw new Error("Missing LoopForge identity");
          if (tool === "loopforge_start") this.handoff = new Handoff(this.loopforge, loopId);
          if (this.trustedRequests) this.requests = new RequestBoundary();
          if (initial && (!fresh || classification.metadata.round !== initial.round))
            throw new Error("Wrong held round for opening request");
          let prepared = await this.handoff!.prepare(classification.metadata.submissionHandle,
            tool === "loopforge_start" ? "start" : invocationLost ? "lost" :
              classification.metadata.contextReason === "recovery_redo" ? "redo" : fresh ? "successor" : "resume");
          if (initial && tool === "loopforge_resume") {
            const input = await this.handoff!.receive(initial.request, "initialize");
            prepared = await this.handoff!.prepare(input.submissionHandle, "successor");
          }
          invocation = await this.install(prepared, undefined, this.resumeSessionId);
          this.auditPrompt(tool, prepared.metadata, prepared.prompt, invocationLost);
        } else {
          invocation = await this.startHost(classification.prompt, classification.metadata, this.resumeSessionId);
          this.auditPrompt(tool, classification.metadata, classification.prompt, invocationLost);
        }
        return invocation;
      } catch (error) {
        this.requests = undefined;
        return this.failDelivery(classification.metadata, error);
      }
    });
  }

  /** The embedding delivers the returned work to the existing invocation
   * when no replacement was requested. This API is never a model tool. */
  async receiveRequest(input: TrustedRequest, sequence: number): Promise<
    InputDelivery | { disposition: "awaiting_answer"; incoming: { status: "not_received" } }
  > {
    const message = structuredClone(input);
    const handoff = this.handoff;
    const requests = this.requests;
    if (!handoff || !requests) throw new Error("Trusted input channel unavailable");
    requests.check(sequence);
    handoff.queueInput();
    // The promise for the last accepted message may outlive this queue slot.
    // Always drain it, even if the final arrival fails ordering or validation.
    return new Promise((resolve, reject) => {
      void this.runExclusive(async () => {
        handoff.takeInput();
        try {
          if (this.handoff !== handoff || this.requests !== requests) throw new Error("Inactive input channel");
          requests.check(sequence);
          if (handoff.holdRevision(message)) {
            requests.record(message, sequence, false);
            resolve({ disposition: "awaiting_answer", incoming: { status: "not_received" } });
            return;
          }
          if (handoff.awaitingOperator)
            throw new Error("Waiting for an operator answer. Retry this input after the answer.");
          try {
            const work = await handoff.receive(message);
            requests.record(message, sequence, work.incoming.status === "stored");
            if (this.active && work.prompt !== null) this.refresh(this.active, work.submissionHandle);
            handoff.acceptInput(work, resolve, reject);
          } catch (error) {
            if (!(error instanceof InputRefused)) {
              // An uncertain write may already have withdrawn authority.
              this.requests = undefined;
              if (this.active) await this.retire(this.active, "adapter_error");
            }
            throw error;
          }
        } finally {
          const pending = handoff.takeDelivery();
          if (pending) await this.deliverInput(handoff, requests, pending.incoming, pending.work)
            .then(pending.resolve, pending.reject);
        }
      }).catch(reject);
    });
  }

  private async deliverInput(handoff: Handoff, requests: RequestBoundary, incoming: Incoming,
      work: Work | undefined): Promise<InputDelivery> {
    if (this.handoff !== handoff || this.requests !== requests || this.retirementUnconfirmed)
      return { disposition: "stored", incoming };
    if (!this.active) {
      // A revision invalidated the candidate while the old host was frozen.
      await this.install(await handoff.prepare(handoff.held, requests.due ? "next_request" : "lost"));
      return { disposition: "delivered", incoming };
    }
    if (!requests.due) return work ? { disposition: "in_place", incoming, work } : { disposition: "stored", incoming };
    const switched = await this.switchIfIdle();
    return { disposition: switched ? "delivered" : "waiting_for_idle", incoming };
  }

  /** Retry the outstanding switch after native tools drain. No input replay. */
  resumeDeferred(): Promise<boolean> {
    return this.runExclusive(() => this.switchIfIdle());
  }

  private async switchIfIdle(): Promise<boolean> {
    const requests = this.requests;
    if (!requests?.due || !this.active) return false;
    try { this.host.freezeIdle!(this.active); }
    catch { return false; }
    await this.restart(this.active, "next_request");
    return true;
  }

  confirmAnswer(receipt: AnswerReceipt): Promise<void> {
    const event = { ...receipt };
    return this.runExclusive(async () => {
      if (!this.requests) throw new Error("Trusted answer receipts unavailable");
      this.requests.confirm(event);
    });
  }

  private compactClient(invocation: InvocationHandle): LoopForgeMcpClient {
    const observer = this.toolObserver;
    if (!observer) return this.loopforge;
    const hash = this.sessionHash(invocation.sessionId);
    return {
      listTools: () => this.loopforge.listTools(),
      callTool: (name, args) => observer.observe("compact", hash, name, args,
        () => this.loopforge.callTool(name, args), result => result),
    };
  }

  private refresh(invocation: InvocationHandle, version: unknown): void {
    const owner = this.handoff!;
    owner.track(version);
    const expected = owner.held;
    this.host.updatePrompt!(invocation, () => this.runExclusive(async () => {
      if (invocation !== this.active || this.handoff !== owner || owner.held !== expected)
        throw new Error("Compact from an inactive invocation");
      if (owner.hasQueuedInput) throw new Error("Pending input before compact recovery");
      await owner.verify(invocation);
      const prompt = await restoreCurrent(this.compactClient(invocation), owner.loopId, expected);
      await owner.verify(invocation);
      // Intake is announced synchronously, but cannot rotate the handle
      // until this read releases the supervisor queue.
      if (owner.hasQueuedInput) throw new Error("Pending input superseded compact recovery");
      return prompt;
    }));
  }

  private async restart(current: InvocationHandle, cause: "agent_restart_held" | "next_request" | "successor" | "redo",
      result: McpToolResult = { content: [] }): Promise<AgentToolResult> {
    const owner = this.handoff!;
    try {
      const prepared = await owner.prepare(owner.held, cause);
      const next = await this.install(prepared, current);
      this.audit({
        type: "handoff_result", tool: cause === "agent_restart_held" ? "loopforge_restart_held" :
          cause === "next_request" ? "trusted_input" : "loopforge_next",
        cause, route: "confirmed", invocationLost: false, claudeResumeUsed: false,
        previousSessionHash: this.sessionHash(current.sessionId), currentSessionHash: this.sessionHash(next.sessionId),
        sessionChanged: current.sessionId !== next.sessionId, promptUtf8Bytes: Buffer.byteLength(prepared.prompt),
        promptSha256: createHash("sha256").update(prepared.prompt).digest("hex"),
      });
      return { kind: "handoff", previousInvocationId: current.invocationId,
        replacementInvocationId: next.invocationId, result };
    } catch (error) {
      if (this.active === current) await this.retire(current, "adapter_error");
      throw error;
    }
  }

  private async install(prepared: Awaited<ReturnType<Handoff["prepare"]>>, previous?: InvocationHandle,
      resumeSessionId?: string): Promise<InvocationHandle> {
    const reuse = previous && this.host.replaceInvocation && this.activeControl && this.activeControlEndpoint;
    if (previous && !reuse) await this.retire(previous, "fresh_invocation");
    const control = reuse ? { server: this.activeControl!, endpoint: reuse } : await this.openControl();
    const input = { ...this.inputFor(prepared.prompt, prepared.metadata, control, resumeSessionId),
      onDelivered: prepared.onDelivered };
    let next: InvocationHandle | undefined;
    try {
      next = reuse ? await this.host.replaceInvocation!(previous!, input) : await this.host.startInvocation(input);
      if (!prepared.confirmed(next)) throw new Error("Missing native prompt delivery confirmation");
      this.active = next;
      this.activeControl = control.server;
      this.activeControlEndpoint = control.endpoint;
      this.activeSessionId = this.sessionIdFrom(prepared.metadata);
      this.activeLoopId = prepared.metadata.loopId;
      this.refresh(next, this.handoff!.held);
      // A confirmed clean context covers any switch that is already due,
      // including one that coincided with a fresh successor.
      this.requests?.consumed();
      return next;
    } catch (error) {
      if (next) await this.retire(next, "adapter_error", control.server);
      else await control.server.close();
      throw error;
    }
  }

  private async startHost(prompt: string, metadata: Record<string, unknown>, resumeSessionId?: string): Promise<InvocationHandle> {
    const control = await this.openControl();
    try {
      const invocation = await this.host.startInvocation(this.inputFor(prompt, metadata, control, resumeSessionId));
      this.active = invocation;
      this.activeControl = control.server;
      this.activeControlEndpoint = control.endpoint;
      this.activeSessionId = this.sessionIdFrom(metadata);
      this.activeLoopId = this.loopIdFrom(metadata);
      return invocation;
    } catch (error) {
      await control.server.close().catch(() => undefined);
      throw error;
    }
  }

  private async failDelivery(metadata: Record<string, unknown>, cause: unknown): Promise<never> {
    if (this.handoff) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`Host delivery unconfirmed for ${this.handoff.loopId}. ${detail}. Reconcile before executing.`, { cause });
    }
    const paused = await this.bridge.pauseFailedDelivery(metadata).catch(() => false);
    const loopId = this.loopIdFrom(metadata);
    const state = paused
      ? "LoopForge paused the undelivered prompt. Use resume to retry."
      : "Pause unconfirmed. Check LoopForge status before retrying.";
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${detail}. Host delivery failed${loopId ? ` for loop ${loopId}` : ""}. ${state}`, { cause });
  }

  private async ensureAutomaticCapabilities(): Promise<void> {
    const capabilities = this.capabilities ?? await this.host.probe();
    this.capabilities = capabilities;
    const missing = REQUIRED_AUTOMATIC_CAPABILITIES.filter((capability) => !capabilities[capability]);
    if (missing.length > 0) throw new AutomaticBoundaryUnavailableError(missing);
  }

  protected get agentInstructions(): string | undefined {
    return this.loopforge.getInstructions?.();
  }

  private inputFor(
    prompt: string,
    metadata: Record<string, unknown>,
    control: { endpoint: { address: string; token: string }; server: BridgeControlServer },
    resumeSessionId?: string,
  ): InvocationInput {
    const instructions = this.agentInstructions;
    return {
      prompt,
      metadata,
      workspace: this.workspace,
      ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
      bridge: {
        serverName: this.bridgeServerName,
        command: process.execPath,
        args: [this.bridgeServerPath],
        env: {
          LOOPFORGE_ADAPTER_CONTROL_ENDPOINT: control.endpoint.address,
          LOOPFORGE_ADAPTER_CONTROL_TOKEN: control.endpoint.token,
        },
        ...(instructions === undefined ? {} : { instructions }),
      },
      ...(this.mcpConfigPath === undefined ? {} : { mcpConfigPath: this.mcpConfigPath }),
      ...(this.env === undefined ? {} : { env: this.env }),
    };
  }

  private async applyAgentDecision(current: InvocationHandle, decision: BridgeCallResult): Promise<AgentToolResult> {
    switch (decision.kind) {
      case "dream_effect": {
        const { handle } = decision;
        if (this.handoff) {
          this.refresh(current, handle);
          return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
        }
        this.host.updatePrompt?.(current, () => this.runExclusive(async () => {
          if (this.active !== current || !this.activeLoopId || this.activeSessionId !== handle.sessionId) {
            throw new Error("Dream belongs to an inactive invocation");
          }
          return restoreCurrent(this.compactClient(current), this.activeLoopId, handle);
        }));
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      }
      case "forward":
        if (decision.classification) {
          if (this.handoff) this.refresh(current, decision.classification.metadata.submissionHandle);
          else this.host.updatePrompt?.(current, decision.classification.prompt);
        }
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "error":
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "invalid":
        // The call may have committed. Do not retry it or expose an
        // unverified prompt as work for this invocation.
        return { kind: "deliver", invocationId: current.invocationId, result: {
          isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, error: {
            code: "outcome_unknown",
            message: "Unverified result. Read loopforge_status for the last receipt and live handle before retrying.",
          } }) }],
        } };
      case "same_invocation":
      case "same_round_retry":
        if (this.handoff) this.refresh(current, decision.classification.metadata.submissionHandle);
        else this.host.updatePrompt?.(current, decision.classification.prompt);
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "terminal":
        this.requests = undefined;
        await this.retire(current, "terminal");
        this.onTerminalResult?.(decision.result);
        return { kind: "terminal", previousInvocationId: current.invocationId, result: decision.result };
      case "fresh_invocation": {
        if (this.handoff) {
          const metadata = decision.classification.metadata;
          const cause = metadata.contextReason === "recovery_redo" ? "redo" : "successor";
          if (cause === "redo") this.requests?.resetScope();
          if (cause === "successor" && this.pauseBeforeSuccessor)
            return this.scheduleSuccessor(this.handoff, current, metadata, decision.result);
          this.handoff.track(metadata.submissionHandle);
          return this.restart(current, cause, decision.result);
        }
        if (this.host.replaceInvocation && this.activeControl && this.activeControlEndpoint) {
          try {
            this.host.updatePrompt?.(current, decision.classification.prompt);
            const replacement = await this.host.replaceInvocation(current, this.inputFor(
              decision.classification.prompt, decision.classification.metadata,
              { server: this.activeControl, endpoint: this.activeControlEndpoint },
            ));
            this.active = replacement;
            this.activeSessionId = this.sessionIdFrom(decision.classification.metadata);
            this.activeLoopId = this.loopIdFrom(decision.classification.metadata);
            return { kind: "handoff", previousInvocationId: current.invocationId,
              replacementInvocationId: replacement.invocationId, result: decision.result };
          } catch (error) {
            await this.retire(current, "adapter_error");
            return this.failDelivery(decision.classification.metadata, error);
          }
        }
        await this.retire(current, "fresh_invocation");
        try {
          const replacement = await this.startHost(decision.classification.prompt, decision.classification.metadata);
          return {
            kind: "handoff",
            previousInvocationId: current.invocationId,
            replacementInvocationId: replacement.invocationId,
            result: decision.result,
          };
        } catch (error) {
          return this.failDelivery(decision.classification.metadata, error);
        }
      }
    }
  }

  private async scheduleSuccessor(owner: Handoff, current: InvocationHandle,
      metadata: Record<string, unknown>, result: McpToolResult): Promise<AgentToolResult> {
    const previous = owner.held;
    const { round, submissionHandle: next } = metadata;
    const receipt = metadata.submission_receipt as Record<string, unknown> | undefined;
    if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 2 ||
        !isHandle(next) || next.sessionId !== previous.sessionId || next.roundId === previous.roundId ||
        receipt?.transaction_id !== previous.transactionId || receipt.round_id !== previous.roundId ||
        receipt.decision !== "continue" || receipt.entered_history !== true || receipt.record !== "committed") {
      this.requests = undefined;
      await this.retire(current, "adapter_error");
      throw new Error("Unconfirmed successor");
    }
    owner.track(next);
    let pause: boolean;
    try {
      pause = this.pauseBeforeSuccessor!(round);
      if (typeof pause !== "boolean") throw new Error("Expected a scheduling decision");
    } catch (error) {
      // The round committed. Park the successor without reporting a
      // successful handoff or replaying the submission.
      await this.pauseSuccessor(current);
      throw error;
    }
    if (pause) {
      await this.pauseSuccessor(current);
      this.successorPaused = true;
      return { kind: "paused", previousInvocationId: current.invocationId, result };
    }
    return this.restart(current, "successor", result);
  }

  private async pauseSuccessor(current: InvocationHandle): Promise<void> {
    const submissionHandle = this.handoff!.held;
    this.requests = undefined;
    await this.retire(current, "fresh_invocation");
    const receipt = singleObject(await this.loopforge.callTool("loopforge_pause", {
      sessionId: submissionHandle.sessionId, submissionHandle,
    }));
    if (receipt?.ok !== true || receipt.status !== "paused" || receipt.sessionId !== submissionHandle.sessionId)
      throw new Error("Unconfirmed successor pause");
  }

  private async openControl(): Promise<{ endpoint: { address: string; token: string }; server: BridgeControlServer }> {
    const server = new BridgeControlServer();
    const endpoint = await server.listen((request) => this.handleControlRequest(request));
    return { endpoint, server };
  }

  private sessionIdFrom(metadata: Record<string, unknown>): string | undefined {
    return typeof metadata.sessionId === "string" && metadata.sessionId.length > 0
      ? metadata.sessionId
      : undefined;
  }

  private auditNextResult(
    current: InvocationHandle,
    args: Record<string, unknown>,
    decision: BridgeCallResult,
    result: AgentToolResult,
  ): void {
    const classification = "classification" in decision ? decision.classification : undefined;
    const evaluation = args.evaluation;
    const nextContext = evaluation && typeof evaluation === "object" && !Array.isArray(evaluation)
      ? (evaluation as Record<string, unknown>).next_context
      : undefined;
    const submittedNextContext = nextContext === undefined ? null : label(nextContext, ["same_invocation", "fresh_invocation"]);
    const nextSessionId = this.active?.sessionId;
    this.audit({
      type: "next_result",
      tool: "loopforge_next",
      invocationLost: false,
      claudeResumeUsed: false,
      next_context: submittedNextContext,
      ...(classification ? {
        contextMode: classification.metadata.contextMode,
        contextReason: contextReason(classification.metadata.contextReason),
        ...(typeof classification.metadata.level === "string" ? { level: classification.metadata.level } : {}),
        promptSha256: createHash("sha256").update(classification.prompt, "utf8").digest("hex"),
        promptUtf8Bytes: Buffer.byteLength(classification.prompt, "utf8"),
      } : {}),
      route: result.kind,
      previousSessionHash: this.sessionHash(current.sessionId),
      ...(nextSessionId === undefined ? {} : { currentSessionHash: this.sessionHash(nextSessionId) }),
      ...(nextSessionId === undefined ? {} : { sessionChanged: nextSessionId !== current.sessionId }),
    });
  }

  private auditPrompt(tool: string, metadata: Record<string, unknown>, prompt: string, invocationLost: boolean): void {
    const contextMode = metadata.contextMode;
    const continuingMode = contextMode === "same_invocation" || contextMode === "same_round_retry";
    const invocationLostExpected = tool === "loopforge_resume" && continuingMode
      ? this.resumeSessionId === undefined : undefined;
    this.audit({
      type: "prompt_result",
      tool,
      invocationLost,
      claudeResumeUsed: this.resumeSessionId !== undefined,
      ...(typeof contextMode === "string" ? { contextMode: label(contextMode, ["same_invocation", "same_round_retry", "fresh_invocation"]) } : {}),
      ...(typeof metadata.contextReason === "string" ? { contextReason: contextReason(metadata.contextReason) } : {}),
      ...(typeof metadata.level === "string" ? { level: label(metadata.level, ["l0", "l1", "l2"]) } : {}),
      ...(this.active ? { currentSessionHash: this.sessionHash(this.active.sessionId) } : {}),
      ...(invocationLostExpected === undefined ? {} : {
        invocationLostExpected,
        invocationLostCorrect: invocationLost === invocationLostExpected,
      }),
      promptSha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
      promptUtf8Bytes: Buffer.byteLength(prompt, "utf8"),
      route: "prompt_delivered",
    });
  }

  private sessionHash(sessionId: string): string {
    return createHash("sha256").update(sessionId, "utf8").digest("hex");
  }

  private audit(event: SupervisorAuditEvent): void {
    try { this.onAudit?.(event); } catch { /* Optional audit output cannot interrupt orchestration. */ }
  }

  private loopIdFrom(metadata: Record<string, unknown>): string | undefined {
    return typeof metadata.loopId === "string" && metadata.loopId.length > 0
      ? metadata.loopId
      : undefined;
  }

  protected async agentTools(): Promise<McpToolDefinition[]> {
    const tools = await this.bridge.listAgentTools();
    const schema = tools.find(t => t.name === "loopforge_next")?.inputSchema as
      { properties?: { submissionHandle?: unknown } } | undefined;
    const submissionHandle = schema?.properties?.submissionHandle;
    if (this.handoff && submissionHandle) {
      tools.push({ name: "loopforge_restart_held",
        description: "Open a clean conversation now for this same held work. No submission, retry or new round.",
        inputSchema: { type: "object", properties: { submissionHandle }, required: ["submissionHandle"], additionalProperties: false } });
      if (this.requests) tools.push({ name: "loopforge_defer_restart",
        description: "Reserve a clean conversation for the first distinct request after confirmed reply, or cancel. This supervisor session only.",
        inputSchema: { type: "object", properties: { submissionHandle, operation: { type: "string", enum: ["reserve", "cancel"] } },
          required: ["submissionHandle", "operation"], additionalProperties: false } });
    }
    return tools;
  }

  private async handleControlRequest(request: BridgeControlRequest): Promise<BridgeControlResponse> {
    if (request.type === "list_tools") {
      return { type: "list_tools_result", requestId: request.requestId, tools: await this.agentTools() };
    }
    const decision = await this.handleAgentToolCall(request.name, request.args, request.admission);
    return {
      type: "call_tool_result",
      requestId: request.requestId,
      decision: this.controlDecision(decision),
    };
  }

  private controlDecision(decision: AgentToolResult): BridgeToolDecision {
    switch (decision.kind) {
      case "deliver": return { kind: "deliver", result: decision.result };
      case "paused":
      case "handoff": return { kind: "handoff", result: decision.result };
      case "terminal": return { kind: "terminal", result: decision.result };
    }
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.operations.then(operation, operation);
    this.operations = run.then(() => undefined, () => undefined);
    return run;
  }
}
