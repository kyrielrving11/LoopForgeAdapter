import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HeldPrompt, HostEvent, InvocationHandle, InvocationInput, InvocationStopReason, TurnEnd, TurnStop } from "../host/contracts.js";
import type { PtyFactory, PtyProcess, StopProcessTree } from "./claude.js";
import { ClaudeLifecycleServer, claudePromptHash, type ClaudeHookInput } from "./claude-lifecycle.js";
import { claudeIsolation, exposeClaudeSkills } from "./claude-isolation.js";
import { ClaudeExecutionBoundary } from "./claude-execution.js";
import { captureFixedCapabilities, type FixedCapabilityBackground } from "./fixed-capabilities.js";
import { renderClaudeHostContext } from "./claude-metadata.js";
import { conptyExited, releaseExitedConpty, windowsPtyNeedsPaste } from "./windows-pty.js";

class ClaudeInvocation implements InvocationHandle {
  readonly invocationId = randomUUID();
  private readonly events: HostEvent[] = [];
  private wake: (() => void) | undefined;
  private closed = false;
  private suspended = false;
  private ended: TurnEnd | undefined;
  private pendingStop: Extract<TurnStop, { type: "turn_waiting" }> | undefined;
  private compactSequence = 0;
  constructor(readonly sessionId: string, readonly pid: number, private readonly input: (data: string) => void,
    readonly takeRetainedPrompt: () => string | undefined) {}
  write(data: string): void {
    if (this.closed || this.suspended) throw new Error("Claude invocation has ended or is changing");
    this.input(data);
  }
  suspend(): void { this.suspended = true; }
  isCurrentTurnEnd(event: TurnStop): boolean {
    return (this.ended === event || this.pendingStop === event) && !this.suspended && !this.closed;
  }
  resumeWork(): void {
    this.ended = undefined;
    this.pendingStop = undefined;
  }
  observeStop(state: ClaudeExecutionBoundary["turnState"], reason?: TurnEnd["reason"]): void {
    // A child may be announced after Stop but before the CLI consumes it.
    if (!reason && state === "pending" && this.ended) reason = this.ended.reason;
    if (reason) {
      this.ended = undefined;
      if (this.pendingStop?.reason !== reason) {
        this.pendingStop = { type: "turn_waiting", reason };
        if (state === "pending") this.push(this.pendingStop);
      }
    }
    if (!this.pendingStop || state === "pending") return;
    this.ended = { type: "turn_ended", reason: this.pendingStop.reason,
      ...(state === "unconfirmed" ? { unconfirmed: true } : {}) };
    this.pendingStop = undefined;
    this.push(this.ended);
  }
  beginCompact(): number {
    const sequence = ++this.compactSequence;
    this.push({ type: "compact", sequence, phase: "observed" });
    return sequence;
  }
  push(event: HostEvent): void {
    if (this.closed) return;
    this.events.push(event);
    this.wake?.();
  }
  finish(exitCode: number, reason?: InvocationStopReason): void {
    if (this.closed) return;
    if (reason) this.push({ type: "stopping", reason });
    this.push({ type: "exited", exitCode });
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<HostEvent> {
    while (!this.closed || this.events.length > 0) {
      const event = this.events.shift();
      if (event) { yield event; continue; }
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

interface ExpectedSession {
  source: "startup" | "resume" | "clear";
  metadata: Record<string, unknown>;
  previousSessionId?: string;
  ended: boolean;
  resolve(invocation: ClaudeInvocation): void;
  reject(error: Error): void;
}

interface ExpectedPromptDelivery {
  confirming?: boolean;
  interrupted?: boolean;
  onDelivered: InvocationInput["onDelivered"];
  hash: string;
  arm(): void;
  resolve(): void;
  reject(error: Error): void;
}

interface ClaudeRuntimeOptions {
  lifecycle: ClaudeLifecycleServer;
  executable: string;
  platform: NodeJS.Platform;
  ptyFactory: PtyFactory;
  stopProcessTree: StopProcessTree;
  timeoutMs: number;
  observeCompaction: boolean;
  omitPromptFromArgs: boolean;
  mcpConfigPath: string | undefined;
  bridgeServerName: string;
  capabilityFiles: readonly string[];
  cleanup(): void;
}

function quoteCommand(value: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return `"${value.replaceAll('"', '""')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** One host process, separate native Claude sessions, no conversation store. */
export class ClaudeRuntime {
  private readonly lifecycle: ClaudeLifecycleServer;
  private readonly handles = new WeakSet<InvocationHandle>();
  private terminal: PtyProcess | undefined;
  private active: ClaudeInvocation | undefined;
  private expected: ExpectedSession | undefined;
  private delivery: ExpectedPromptDelivery | undefined;
  private workspace = "";
  private activePrompt: HeldPrompt | undefined;
  private directory: string | undefined;
  private exited = false;
  private exitResolve!: () => void;
  private readonly exit = new Promise<void>((resolve) => { this.exitResolve = resolve; });
  private stopping: Promise<void> | undefined;
  private retiring = false;
  private execution: ClaudeExecutionBoundary | undefined;
  private fixedCapabilities: FixedCapabilityBackground | undefined;
  private resumeSessionId: string | undefined;

  constructor(private readonly options: ClaudeRuntimeOptions) { this.lifecycle = options.lifecycle; }

  owns(handle: InvocationHandle): boolean { return this.handles.has(handle); }
  isCurrent(handle: InvocationHandle): boolean { return handle === this.active; }

  updatePrompt(handle: InvocationHandle, prompt: HeldPrompt): void {
    if (!this.isCurrent(handle)) throw new Error("Claude invocation handle is inactive");
    if (typeof prompt === "string" && !prompt.trim()) throw new Error("Held LoopForge prompt must not be empty");
    this.activePrompt = prompt;
  }

  hasCurrentCapabilities(): boolean {
    try { return captureFixedCapabilities(this.options.capabilityFiles)?.fingerprint === this.fixedCapabilities?.fingerprint; }
    catch { return false; }
  }

  beginToolCall(name: string, admission?: string): () => void {
    if (this.expected || this.delivery || this.retiring || this.exited || !this.execution) throw new Error("Claude invocation is inactive or prompt delivery is unconfirmed");
    const execution = this.execution;
    const release = execution.begin(name, admission);
    return () => {
      release();
      if (this.execution === execution && !this.retiring) this.active?.observeStop(execution.turnState);
    };
  }

  freezeIdle(handle: InvocationHandle): void {
    if (handle !== this.active || this.expected || this.delivery || this.retiring || this.exited || !this.execution)
      throw new Error("Claude invocation cannot be frozen");
    this.execution.freezeIdle();
  }

  assertReplacement(handle: InvocationHandle, input: InvocationInput): void {
    if (handle !== this.active || this.expected || this.delivery || this.exited || this.retiring) throw new Error("Claude invocation cannot be replaced");
    if (path.resolve(input.workspace) !== this.workspace) throw new Error("Claude runtime cannot change workspace");
    if (!this.execution?.canReplace()) throw new Error("Claude execution has not drained before replacement");
  }

  async start(input: InvocationInput): Promise<InvocationHandle> {
    if (input.resumeSessionId !== undefined && !input.resumeSessionId.trim()) {
      throw new Error("Claude resume session ID must not be empty");
    }
    this.workspace = path.resolve(input.workspace);
    this.activePrompt = input.onDelivered ? undefined : input.prompt;
    this.resumeSessionId = input.resumeSessionId;
    try {
      this.fixedCapabilities = captureFixedCapabilities(this.options.capabilityFiles);
      const isolation = claudeIsolation(this.workspace, input.env);
      const needsBridge = Boolean(input.bridge);
      const endpoint = await this.lifecycle.listen(async (event) => {
        // Claude starts local MCP servers concurrently with SessionStart. Wait for
        // this process's own tools/list write, not just the upstream connection.
        if (needsBridge && event.hook_event_name === "SessionStart" &&
            (event.source === "startup" || event.source === "resume")) {
          if (!await this.lifecycle.waitForToolList() || this.retiring || this.exited) {
            const reason = "LoopForge MCP tool list was not published before Claude startup";
            this.expected?.reject(new Error(reason));
            return { continue: false, stopReason: reason };
          }
        }
        return this.hook(event);
      });
      this.directory = mkdtempSync(path.join(os.tmpdir(), "loopforge-claude-runtime-"));
      const settings = path.join(this.directory, "settings.json");
      const hookPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "claude-hook.js");
      const command = `${quoteCommand(process.execPath, this.options.platform)} ${quoteCommand(hookPath, this.options.platform)}`;
      const hook = { type: "command", command, timeout: 10, onFailure: "block" };
      writeFileSync(settings, JSON.stringify({ ...isolation.settings, hooks: {
        SessionStart: [{ hooks: [hook] }], SessionEnd: [{ hooks: [hook] }],
        PreToolUse: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }],
        PostToolUse: [{ hooks: [hook] }], PostToolUseFailure: [{ hooks: [hook] }], PermissionDenied: [{ hooks: [hook] }],
        SubagentStart: [{ hooks: [hook] }], SubagentStop: [{ hooks: [hook] }],
        Stop: [{ hooks: [hook] }], StopFailure: [{ hooks: [hook] }],
        ...(input.onDelivered || this.options.observeCompaction ? {
          PostCompact: [{ hooks: [{ type: "command", command, timeout: 10 }] }],
        } : {}),
      } }), { mode: 0o600 });
      const ready = this.expect(input.resumeSessionId ? "resume" : "startup", input.metadata);
      const delivered = this.expectPrompt(input);
      const args = [
        ...(input.resumeSessionId ? ["--resume", input.resumeSessionId] : ["--session-id", randomUUID()]),
        "--settings", settings, "--setting-sources", "", "--strict-mcp-config",
      ];
      if (this.fixedCapabilities) {
        const backgroundPath = path.join(this.directory, "fixed-capabilities.md");
        writeFileSync(backgroundPath, this.fixedCapabilities.text, { mode: 0o600 });
        args.push("--append-system-prompt-file", backgroundPath);
      }
      const skills = exposeClaudeSkills(this.directory, this.workspace, isolation.env, isolation.pluginIds);
      for (const skillPlugin of skills) args.push(`--plugin-dir=${skillPlugin}`);
      if (this.options.mcpConfigPath) args.push(`--mcp-config=${this.options.mcpConfigPath}`);
      const paste = this.options.omitPromptFromArgs || (this.options.platform === "win32" &&
        windowsPtyNeedsPaste(this.options.executable, args, input.prompt));
      if (!paste) args.push(input.prompt);
      this.terminal = this.options.ptyFactory(this.options.executable, args, {
        name: "xterm-256color", cols: 120, rows: 40, cwd: this.workspace,
        env: { ...isolation.env, LOOPFORGE_CLAUDE_HOOK_ENDPOINT: endpoint.address, LOOPFORGE_CLAUDE_HOOK_TOKEN: endpoint.token },
        ...(this.options.platform === "win32" ? { useConpty: true } : {}),
      });
      this.terminal.onData((data) => this.active?.push({ type: "output", data }));
      this.terminal.onExit(({ exitCode }) => {
        this.exited = true;
        this.expected?.reject(new Error("Claude process exited before session confirmation"));
        this.delivery?.reject(new Error("Claude process exited before prompt delivery confirmation"));
        this.active?.finish(exitCode);
        this.exitResolve();
      });
      const invocation = await ready;
      // Confirm session identity and bridge tools before any terminal input.
      if (paste) await this.pastePrompt(input.prompt);
      await delivered;
      return invocation;
    } catch (error) {
      await this.stop("adapter_error");
      throw error;
    }
  }

  async replace(handle: InvocationHandle, input: InvocationInput): Promise<InvocationHandle> {
    this.assertReplacement(handle, input);
    const old = this.active!;
    old.suspend();
    const ready = this.expect("clear", input.metadata, old.sessionId);
    const delivered = this.expectPrompt(input);
    // These short input-delivery gaps are not evidence of a reset. Only the
    // matching SessionEnd(clear) + SessionStart(clear, new id) authorize it.
    this.terminal!.write("\u001b");
    await new Promise((resolve) => setTimeout(resolve, 100));
    this.terminal!.write("/clear");
    await new Promise((resolve) => setTimeout(resolve, 100));
    this.terminal!.write("\r");
    const next = await ready;
    old.finish(0, "fresh_invocation");
    await this.pastePrompt(input.prompt);
    await delivered;
    this.activePrompt = input.onDelivered ? undefined : input.prompt;
    next.push({ type: "diagnostic", message: `Reused Claude process ${next.pid}; confirmed a new session ${next.sessionId} and exact prompt delivery.` });
    return next;
  }

  private async pastePrompt(prompt: string): Promise<void> {
    if (/\x1b\[20[01]~/.test(prompt)) throw new Error("Claude prompt contains a bracketed paste delimiter");
    if (!this.delivery || this.retiring || this.exited) return;
    this.terminal!.write(`\u001b[200~${prompt}\u001b[201~`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Do not send a stray Enter after an early receipt, timeout or exit.
    if (this.delivery && !this.retiring && !this.exited) this.terminal!.write("\r");
  }

  report(message: string): void { this.active?.push({ type: "diagnostic", message }); }

  stop(reason: InvocationStopReason): Promise<void> {
    this.stopping ??= this.stopRuntime(reason).catch((error: unknown) => { this.stopping = undefined; throw error; });
    return this.stopping;
  }

  private async stopRuntime(reason: InvocationStopReason): Promise<void> {
    this.retiring = true;
    this.active?.push({ type: "stopping", reason });
    this.expected?.reject(new Error("Claude runtime stopped"));
    this.expected = undefined;
    this.delivery?.reject(new Error("Claude runtime stopped before prompt delivery confirmation"));
    this.delivery = undefined;
    const terminal = this.terminal;
    const linux = this.options.platform === "linux";
    if (terminal && (!this.exited || linux)) {
      const ended = () => this.exited || (this.options.platform === "win32" && conptyExited(terminal));
      try {
        if (linux || !ended()) await this.options.stopProcessTree(terminal.pid);
      } catch (error) {
        if (!ended()) terminal.kill();
        // A single PTY exit cannot substitute for Linux group confirmation.
        if (linux) {
          await this.lifecycle.close();
          throw error;
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const confirmed = await Promise.race([
        this.exit.then(() => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 5000); }),
      ]).finally(() => clearTimeout(timer));
      if (!confirmed) {
        if (!ended()) terminal.kill();
        // A missing exit event is not proof the old host is dead. Fail closed;
        // do not start a replacement from a guessed process outcome.
        await this.lifecycle.close();
        throw new Error("Claude process termination could not be confirmed");
      }
    }
    this.active?.finish(0, reason);
    this.active = undefined;
    this.activePrompt = undefined;
    if (terminal && !(this.options.platform === "win32" && this.exited && releaseExitedConpty(terminal)))
      terminal.destroy?.();
    terminal?.dispose?.();
    await this.lifecycle.close();
    this.options.cleanup();
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }

  private expect(source: "startup" | "resume" | "clear", metadata: Record<string, unknown>, previousSessionId?: string): Promise<ClaudeInvocation> {
    const promise = new Promise<ClaudeInvocation>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Claude ${source} session confirmation timed out`)), this.options.timeoutMs);
      this.expected = {
        source, metadata, ended: false,
        ...(previousSessionId === undefined ? {} : { previousSessionId }),
        resolve: (invocation) => { clearTimeout(timer); resolve(invocation); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
    });
    // A synchronous spawn failure or a late acknowledgement must not create
    // an unhandled rejection while the driver shuts down.
    void promise.catch(() => undefined);
    return promise;
  }

  private expectPrompt(input: InvocationInput): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const delivery: ExpectedPromptDelivery = {
        hash: claudePromptHash(input.prompt), onDelivered: input.onDelivered,
        arm: () => {
          timer ??= setTimeout(() => delivery.reject(new Error("Claude prompt delivery confirmation timed out")), this.options.timeoutMs);
        },
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (error) => {
          clearTimeout(timer);
          this.retiring = true;
          this.active?.suspend();
          reject(error);
        },
      };
      this.delivery = delivery;
    });
    void promise.catch(() => undefined);
    return promise;
  }

  private async hook(event: ClaudeHookInput): Promise<Record<string, unknown>> {
    const expected = this.expected;
    const correctWorkspace = path.resolve(event.cwd) === this.workspace;
    // Fence even late PostToolUse events before the first asynchronous
    // recovery read. A prepared compact response is never a receipt.
    if (!event.agent_id && this.active && event.session_id === this.active.sessionId &&
        (event.hook_event_name === "PostCompact" ||
          (event.hook_event_name === "SessionStart" && event.source === "compact") ||
          event.hook_event_name === "UserPromptSubmit")) {
      this.execution?.invalidateContext();
      if (this.delivery?.confirming) this.delivery.interrupted = true;
    }
    if (event.hook_event_name === "PostCompact") {
      if (this.options.observeCompaction && !expected && !this.delivery && !this.retiring && !this.exited &&
          !event.agent_id && this.active && event.session_id === this.active.sessionId) {
        const trigger = event.compactTrigger;
        this.active.push({ type: "compaction", trigger: trigger === "auto" || trigger === "manual" ? trigger : "unknown" });
      }
      return {};
    }
    if (event.hook_event_name === "SessionEnd") {
      if (expected?.source === "clear" && event.session_id === expected.previousSessionId && event.reason === "clear") expected.ended = true;
      else if (!expected && event.session_id === this.active?.sessionId) {
        this.retiring = true;
        this.active?.suspend();
      }
      return {};
    }
    if (event.hook_event_name === "SessionStart") {
      if (!expected && !this.delivery && !this.retiring && !this.exited && correctWorkspace && !event.agent_id &&
          event.source === "compact" && this.active && event.session_id === this.active.sessionId) {
        const invocation = this.active;
        const sequence = invocation.beginCompact();
        const block = (stopReason: string) => {
          invocation.push({ type: "compact", sequence, phase: "blocked" });
          return { continue: false, stopReason };
        };
        const held = this.activePrompt;
        if (!held) return block("LoopForge recovery is not ready");
        let restored = held;
        if (typeof held === "function") {
          let prompt: string | undefined;
          try { prompt = await held(); } catch { /* No stale fallback. */ }
          if (!prompt?.trim() || this.active !== invocation || this.activePrompt !== held ||
              this.retiring || this.exited || this.expected || this.delivery) {
            return block("Cannot confirm the current LoopForge prompt after compaction");
          }
          restored = prompt;
        }
        const additionalContext = `LoopForge compact recovery. Resume from current work. Read loopforge_status(loopId, view=handle) before writing.\n\n${restored}`;
        invocation.push({ type: "compact", sequence, phase: "prepared", contextUtf8Bytes: Buffer.byteLength(additionalContext) });
        return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } };
      }
      const valid = correctWorkspace && expected && event.source === expected.source &&
        (expected.source === "startup" ||
          (expected.source === "resume" && event.session_id === this.resumeSessionId) ||
          (expected.source === "clear" && expected.ended && event.session_id !== expected.previousSessionId));
      if (!valid || !this.terminal) return { continue: false, stopReason: "Unexpected Claude session boundary" };
      const execution = new ClaudeExecutionBoundary(this.options.bridgeServerName);
      const invocation = new ClaudeInvocation(event.session_id, this.terminal.pid, (data) => this.terminal!.write(data),
        () => execution.takeRetainedPrompt());
      this.handles.add(invocation);
      this.active = invocation;
      this.execution = execution;
      this.expected = undefined;
      this.delivery!.arm();
      invocation.push({ type: "started", pid: invocation.pid, sessionId: invocation.sessionId,
        ...(expected.source === "resume" ? { resumed: true } : {}) });
      expected.resolve(invocation);
      // Only the transport path, never a live handle, ID, or round guidance.
      const deliveryNote = expected.source === "resume" ? "" :
        "Initial delivery contains prompt text only, not a submission handle. " +
        'The live loopforge_status tool (view="handle", loopId from the prompt) supplies it; never guess it. ';
      return { hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `${deliveryNote}LoopForge host context (transport boundary only; current prompt and live MCP schema are authoritative): ${renderClaudeHostContext(expected.metadata, expected.source === "resume")}`,
      } };
    }
    // Tool cwd may change during a session. Session identity, not tool cwd,
    // owns execution; workspace identity is checked at SessionStart.
    if (!expected && !this.retiring && event.session_id === this.active?.sessionId) {
      if (event.hook_event_name === "UserPromptSubmit" && this.delivery) {
        if (event.promptHash !== this.delivery.hash) {
          this.delivery.reject(new Error("Claude submitted prompt does not match the pending LoopForge prompt"));
          return { decision: "block", reason: "LoopForge prompt delivery did not match; no action was authorized" };
        }
        const delivery = this.delivery;
        if (delivery.confirming || event.agent_id || !this.active || !correctWorkspace)
          return { decision: "block", reason: "Inactive or duplicate delivery" };
        delivery.confirming = true;
        try {
          await delivery.onDelivered?.(this.active);
          if (this.retiring || this.exited || this.delivery !== delivery)
            throw new Error("Claude exited during activation");
        } catch (error) {
          delivery.reject(error instanceof Error ? error : new Error("Host activation failed"));
          return { decision: "block", reason: "LoopForge did not confirm this execution generation" };
        }
        if (delivery.onDelivered && !delivery.interrupted) this.execution!.submitted(delivery.hash);
        this.delivery = undefined;
        delivery.resolve();
        return {};
      }
      if (this.delivery && event.hook_event_name === "PreToolUse") return { hookSpecificOutput: {
        hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "LoopForge prompt delivery is unconfirmed",
      } };
      if (!this.delivery && !event.agent_id && ["Stop", "StopFailure"].includes(event.hook_event_name)) {
        this.active?.observeStop(this.execution!.turnState, event.hook_event_name === "Stop" ? "response_completed" : "api_error");
        return { pendingLaunches: this.execution!.pendingLaunches(), pendingToolIds: this.execution!.pendingToolIds("") };
      }
      if (!event.agent_id && event.hook_event_name === "UserPromptSubmit") this.active?.resumeWork();
      if (event.hook_event_name === "PreToolUse") {
        const output = this.execution!.preTool(event);
        if (!event.agent_id && !output.hookSpecificOutput) this.active?.resumeWork();
        if (event.agent_id) this.active?.observeStop(this.execution!.turnState);
        if (output.adapterAdmission && event.tool_use_id && ["loopforge_next", "loopforge_restart_held"].some(
          name => event.tool_name === `mcp__${this.options.bridgeServerName}__${name}`)) {
          output.pendingToolIds = this.execution!.pendingToolIds(event.tool_use_id);
          output.pendingLaunches = this.execution!.pendingLaunches();
        }
        return output;
      }
      if (event.hook_event_name === "PermissionDenied") {
        this.report(`Claude denied ${event.tool_name ?? "a pending tool"}. Check workspace permission rules if progress stalls.`);
      }
      const before = this.execution!.pendingJobs;
      this.execution!.observe(event);
      const pending = this.execution!.pendingJobs;
      if (before !== pending) this.active?.push({ type: "background_task", pending,
        change: pending > before ? "tracked" : event.hook_event_name === "BackgroundTaskTerminal" ? "notification" : "control" });
      this.active?.observeStop(this.execution!.turnState);
      return {};
    }
    if (event.hook_event_name === "PreToolUse") return { hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "LoopForge invocation is changing or inactive",
    } };
    return { decision: "block", reason: "LoopForge invocation is changing or inactive" };
  }
}
