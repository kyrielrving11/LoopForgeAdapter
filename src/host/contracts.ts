/** Private transport field removed by the bridge before a LoopForge call. */
export const HOST_ADMISSION_FIELD = "__loopforge_adapter_admission";

export interface HostCapabilities {
  /** Holds all execution until onDelivered succeeds. */
  controlledHandoff?: boolean;
  cleanConversation: boolean;
  interactiveTransport: boolean;
  roundMetadataDelivery: boolean;
  /** Host-observed initial input must match before readiness or tool execution. */
  promptDeliveryConfirmation: boolean;
  hardStop: boolean;
  workspaceContinuity: boolean;
  toolResultInterception: boolean;
  warmHostRuntime: boolean;
  warmExternalMcp: boolean;
  providerCacheTelemetry: boolean;
}

export interface InvocationInput {
  onDelivered?: (candidate: InvocationHandle) => Promise<void>;
  prompt: string;
  metadata: Record<string, unknown>;
  workspace: string;
  /** Resume an existing native Claude transcript instead of creating one. */
  resumeSessionId?: string;
  mcpConfigPath?: string;
  bridge?: InvocationBridgeConfig;
  env?: NodeJS.ProcessEnv;
}

export interface InvocationBridgeConfig {
  serverName: string;
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  instructions?: string;
}

export type InvocationStopReason =
  | "fresh_invocation"
  | "terminal"
  | "user_interrupt"
  | "adapter_error";

export type TurnEnd = {
  type: "turn_ended";
  reason: "response_completed" | "api_error";
  /** Host work lacked a stable identity. Do not infer a clean drain. */
  unconfirmed?: true;
};
export type TurnStop = TurnEnd | { type: "turn_waiting"; reason: TurnEnd["reason"] };

export type HostEvent =
  | { type: "started"; pid: number; sessionId: string; resumed?: boolean }
  | { type: "output"; data: string }
  | { type: "diagnostic"; message: string }
  /** Native turn ended; this is neither a LoopForge submission nor completion. */
  | TurnStop
  | { type: "background_task"; change: "tracked" | "notification" | "control"; pending: number }
  | { type: "compaction"; trigger: "auto" | "manual" | "unknown" }
  /** Prepared means a hook response was constructed, not consumed by the model. */
  | { type: "compact"; sequence: number; phase: "observed" | "blocked" }
  | { type: "compact"; sequence: number; phase: "prepared"; contextUtf8Bytes: number }
  | { type: "stopping"; reason: InvocationStopReason }
  | { type: "exited"; exitCode: number; signal?: number }
  | { type: "failed"; message: string };

export interface InvocationHandle extends AsyncIterable<HostEvent> {
  readonly invocationId: string;
  readonly sessionId: string;
  readonly pid: number;
  /** One-use digest observed at a native delivery boundary since the last
   * context loss. Absent on hosts without this capability. */
  takeRetainedPrompt?(): string | undefined;
  /** Recheck an asynchronously consumed Stop against any newer host work. */
  isCurrentTurnEnd?(event: TurnStop): boolean;
  write(data: string): void;
}

/** A receipt-only Dream changes the held prompt without sending its body.
 * Resolve it only if this invocation later needs compact recovery. */
export type HeldPrompt = string | (() => Promise<string>);

export interface HostDriver {
  readonly id: string;
  probe(): Promise<HostCapabilities>;
  /** Resolve only after native session and exact initial input are confirmed. */
  startInvocation(input: InvocationInput): Promise<InvocationHandle>;
  stopInvocation(handle: InvocationHandle, reason: InvocationStopReason): Promise<void>;
  /** Validate one-use execution ownership before forwarding; release on reply. */
  beginToolCall?(handle: InvocationHandle, name: string, admission?: string): () => void;
  /** Block new work for a trusted event that arrives outside a tool call.
   * Refuse while work is in flight. Replacement retires this boundary. */
  freezeIdle?(handle: InvocationHandle): void;
  /** Replace the volatile held prompt used if this session is compacted. */
  updatePrompt?(handle: InvocationHandle, prompt: HeldPrompt): void;
  /** Retire the old context and confirm the replacement session and input. */
  replaceInvocation?(handle: InvocationHandle, input: InvocationInput): Promise<InvocationHandle>;
}
