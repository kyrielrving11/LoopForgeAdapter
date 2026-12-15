import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { HostCapabilities, HostDriver, InvocationHandle, InvocationInput } from "./host/contracts.js";
import { LoopForgeMcpBridge, type BridgeCallResult, type LoopForgeMcpClient } from "./mcp/bridge.js";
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
  | { kind: "deliver"; invocationId: string; result: McpToolResult }
  | { kind: "handoff"; previousInvocationId: string; replacementInvocationId: string; result: McpToolResult }
  | { kind: "terminal"; previousInvocationId: string; result: McpToolResult };

export interface SupervisorOptions {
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

export interface SupervisorAuditEvent {
  [key: string]: unknown;
  type: "loopforge_request" | "prompt_result" | "next_result";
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
  route?: string;
  previousSessionHash?: string;
  currentSessionHash?: string;
  sessionChanged?: boolean;
}

/**
 * Owns orchestration only. LoopForge remains authoritative for lifecycle and
 * prompt facts; the host remains authoritative for the Agent process.
 */
export class LoopForgeSupervisor {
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
  private operations: Promise<void> = Promise.resolve();
  private active: InvocationHandle | undefined;
  private activeControl: BridgeControlServer | undefined;
  private activeControlEndpoint: { address: string; token: string } | undefined;
  private activeSessionId: string | undefined;
  private activeLoopId: string | undefined;
  private capabilities: HostCapabilities | undefined;

  constructor(options: SupervisorOptions) {
    this.host = options.host;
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

  async start(args: Record<string, unknown>): Promise<InvocationHandle | undefined> {
    return this.startLifecycle("loopforge_start", args);
  }

  async resume(args: Record<string, unknown>): Promise<InvocationHandle | undefined> {
    return this.startLifecycle("loopforge_resume", args);
  }

  async handleAgentToolCall(name: string, args: Record<string, unknown>, admission?: string): Promise<AgentToolResult> {
    const invocationId = this.active?.invocationId;
    return this.runExclusive(async () => {
      const current = this.active;
      if (!current || current.invocationId !== invocationId) throw new Error("Agent invocation is inactive or stale");
      const release = this.host.beginToolCall?.(current, name, admission);
      try {
        const decision = await this.bridge.callAgentTool(name, args);
        const result = await this.applyAgentDecision(current, decision);
        if (name === "loopforge_next") this.auditNextResult(current, args, decision, result);
        return result;
      } finally { release?.(); }
    });
  }

  /** Wait for an in-flight handoff before the CLI selects the next stream. */
  async nextInvocation(previousId: string): Promise<InvocationHandle | undefined> {
    return this.runExclusive(async () => this.active?.invocationId === previousId ? undefined : this.active);
  }

  async stop(reason: "terminal" | "user_interrupt" | "adapter_error" = "terminal"): Promise<void> {
    await this.runExclusive(async () => {
      const current = this.active;
      if (!current) return;
      await this.host.stopInvocation(current, reason);
      this.active = undefined;
      await this.activeControl?.close();
      this.activeControl = undefined;
      this.activeSessionId = undefined;
      this.activeLoopId = undefined;
    });
  }

  async pause(): Promise<McpToolResult | undefined> {
    return this.runExclusive(async () => {
      const current = this.active;
      const sessionId = this.activeSessionId;
      if (!current || !sessionId) return undefined;
      await this.host.stopInvocation(current, "user_interrupt");
      this.active = undefined;
      await this.activeControl?.close();
      this.activeControl = undefined;
      this.activeSessionId = undefined;
      this.activeLoopId = undefined;
      return this.loopforge.callTool("loopforge_pause", { sessionId });
    });
  }

  private async startLifecycle(tool: "loopforge_start" | "loopforge_resume", args: Record<string, unknown>): Promise<InvocationHandle | undefined> {
    return this.runExclusive(async () => {
      if (this.active) throw new Error("A LoopForge invocation is already active");
      await this.ensureAutomaticCapabilities();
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
      const result = await this.loopforge.callTool(tool, args);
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
        const invocation = await this.startHost(classification.prompt, classification.metadata, this.resumeSessionId);
        this.auditPrompt(tool, classification.metadata, classification.prompt, invocationLost);
        return invocation;
      } catch (error) {
        return this.failDelivery(classification.metadata, error);
      }
    });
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

  private inputFor(
    prompt: string,
    metadata: Record<string, unknown>,
    control: { endpoint: { address: string; token: string }; server: BridgeControlServer },
    resumeSessionId?: string,
  ): InvocationInput {
    const instructions = this.loopforge.getInstructions?.();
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
        this.host.updatePrompt?.(current, () => this.runExclusive(async () => {
          if (this.active !== current || !this.activeLoopId || this.activeSessionId !== handle.sessionId) {
            throw new Error("Dream belongs to an inactive invocation");
          }
          return this.bridge.redeliverEffect(this.activeLoopId, handle);
        }));
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      }
      case "forward":
        if (decision.classification) this.host.updatePrompt?.(current, decision.classification.prompt);
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "error":
      case "invalid":
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "same_invocation":
      case "same_round_retry":
        this.host.updatePrompt?.(current, decision.classification.prompt);
        return { kind: "deliver", invocationId: current.invocationId, result: decision.result };
      case "terminal":
        await this.host.stopInvocation(current, "terminal");
        this.active = undefined;
        await this.activeControl?.close();
        this.activeControl = undefined;
        this.activeSessionId = undefined;
        this.activeLoopId = undefined;
        this.onTerminalResult?.(decision.result);
        return { kind: "terminal", previousInvocationId: current.invocationId, result: decision.result };
      case "fresh_invocation": {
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
            await this.host.stopInvocation(current, "adapter_error").catch(() => undefined);
            this.active = undefined;
            await this.activeControl.close().catch(() => undefined);
            this.activeControl = undefined;
            this.activeControlEndpoint = undefined;
            this.activeSessionId = this.activeLoopId = undefined;
            return this.failDelivery(decision.classification.metadata, error);
          }
        }
        await this.host.stopInvocation(current, "fresh_invocation");
        this.active = undefined;
        await this.activeControl?.close();
        this.activeControl = undefined;
        this.activeControlEndpoint = undefined;
        this.activeSessionId = this.activeLoopId = undefined;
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
    const submittedNextContext = typeof nextContext === "string"
      ? nextContext.slice(0, 64) : nextContext === undefined ? null : "[non-string]";
    const nextSessionId = this.active?.sessionId;
    this.audit({
      type: "next_result",
      tool: "loopforge_next",
      invocationLost: false,
      claudeResumeUsed: false,
      next_context: submittedNextContext,
      ...(classification ? {
        contextMode: classification.metadata.contextMode,
        contextReason: classification.metadata.contextReason,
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
      ...(typeof contextMode === "string" ? { contextMode } : {}),
      ...(typeof metadata.contextReason === "string" ? { contextReason: metadata.contextReason } : {}),
      ...(typeof metadata.level === "string" ? { level: metadata.level } : {}),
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

  private async handleControlRequest(request: BridgeControlRequest): Promise<BridgeControlResponse> {
    if (request.type === "list_tools") {
      return { type: "list_tools_result", requestId: request.requestId, tools: await this.bridge.listAgentTools() };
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
