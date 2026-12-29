import { randomUUID } from "node:crypto";
import type { ClaudeHookInput } from "./claude-lifecycle.js";

interface Execution {
  name: string;
  admission?: string;
  awaitingResult?: boolean;
  stoppedChildren?: Set<string>;
}

const TERMINAL_BACKGROUND_STATES = new Set([
  "completed", "complete", "succeeded", "success", "failed", "error", "stopped",
  "cancelled", "canceled", "terminated", "killed",
]);

/** Volatile execution ownership only: no arguments, results, claims or history. */
export class ClaudeExecutionBoundary {
  private readonly tools = new Map<string, Execution>();
  private readonly agents = new Set<string>();
  private readonly admissions = new Map<string, string>();
  // The value is the original launch, never a later poll or stop call.
  private readonly backgroundTasks = new Map<string, string | undefined>();
  private submitting = false;
  private uncontained = false;
  private retained: string | undefined;
  constructor(private readonly bridgeName: string) {}

  submitted(hash: string): void { this.retained = hash; }

  takeRetainedPrompt(): string | undefined {
    const digest = this.retained;
    this.retained = undefined;
    return digest;
  }

  invalidateContext(): void {
    this.retained = undefined;
    for (const tool of this.tools.values()) tool.awaitingResult = false;
  }

  pendingToolIds(except: string): string[] {
    return [...this.tools.keys()].filter(id => id !== except);
  }

  pendingLaunches(): [string, string][] {
    return [...this.backgroundTasks].filter((pair): pair is [string, string] => !!pair[1]);
  }

  get pendingJobs(): number { return this.backgroundTasks.size; }

  preTool(event: ClaudeHookInput): Record<string, unknown> {
    const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
    if (this.submitting) return deny("LoopForge submission is in progress; no new work may start");
    if (!event.tool_use_id || !event.tool_name) return deny("Missing Claude execution identity");
    const governance = event.tool_name.startsWith(`mcp__${this.bridgeName}__`);
    if (event.tool_name === "CronCreate") return deny("Recurring tasks cannot be contained across LoopForge invocation boundaries");
    if (governance && event.agent_id) return deny("Only the main Agent may call LoopForge tools");
    if (this.tools.has(event.tool_use_id)) {
      // A later denial/completion cannot safely be attributed to either use.
      this.uncontained = true;
      return deny("Duplicate Claude execution identity");
    }
    const admission = governance ? randomUUID() : undefined;
    this.tools.set(event.tool_use_id, { name: event.tool_name, ...(admission ? { admission } : {}) });
    if (admission) this.admissions.set(admission, event.tool_use_id);
    // Only the relay sees raw input and adds this transport field locally.
    return admission ? { adapterAdmission: admission } : {};
  }

  observe(event: ClaudeHookInput): void {
    if (event.hook_event_name === "BackgroundTaskTerminal") {
      // A delayed notification cannot drain another launch or a foreground
      // tool. Native TaskCompleted belongs to the task list, not shell jobs.
      const id = event.backgroundTaskId;
      if (!event.agent_id && id && event.launchToolUseId && this.backgroundTasks.get(id) === event.launchToolUseId)
        this.backgroundTasks.delete(id);
    } else if (event.hook_event_name === "SubagentStart") {
      if (event.agent_id) this.agents.add(event.agent_id);
      else this.uncontained = true;
    } else if (event.hook_event_name === "SubagentStop") {
      if (event.agent_id && this.agents.delete(event.agent_id)) {
        // A fast child can already have stopped when the launch result
        // arrives. Retain this fact only for Agent calls still in flight.
        for (const tool of this.tools.values()) {
          if (tool.name === "Agent") (tool.stoppedChildren ??= new Set()).add(event.agent_id);
        }
      }
    } else if (["PostToolUse", "PostToolUseFailure", "PermissionDenied"].includes(event.hook_event_name)) {
      const execution = event.tool_use_id ? this.tools.get(event.tool_use_id) : undefined;
      if (event.launchedAgentId && event.tool_name === "Agent" && event.hook_event_name === "PostToolUse" &&
          !event.backgroundTaskId && event.backgroundTaskState === "async_launched") {
        // PostToolUse can precede SubagentStart. Account for the child now;
        // the same ID starting later is idempotent. Missing stops stay blocked.
        if (!execution?.stoppedChildren?.has(event.launchedAgentId)) this.agents.add(event.launchedAgentId);
      } else this.observeBackgroundTask(event);
      if (execution?.awaitingResult) {
        this.retained = event.hook_event_name === "PostToolUse" && !event.agent_id &&
          event.tool_name === execution.name ? event.resultDigest : undefined;
      }
      if (execution?.admission) this.admissions.delete(execution.admission);
      if (event.tool_use_id) this.tools.delete(event.tool_use_id);
    }
  }

  private observeBackgroundTask(event: ClaudeHookInput): void {
    // A denied request describes intent only. Failure of a control call
    // describes that call, not the lifecycle of the task it targeted.
    if (event.hook_event_name === "PermissionDenied") return;
    const control = event.tool_name === "TaskStop" || event.tool_name === "TaskOutput";
    if (event.hook_event_name === "PostToolUseFailure" && control) return;
    const id = event.backgroundTaskId;
    if (!id) {
      // A background signal without a stable task identity cannot be retired
      // safely. Preserve the fail-closed behavior for that case.
      if (event.background) this.uncontained = true;
      return;
    }
    const state = event.backgroundTaskState?.trim().toLowerCase();
    if (state && TERMINAL_BACKGROUND_STATES.has(state)) {
      if (control && event.hook_event_name === "PostToolUse") this.backgroundTasks.delete(id);
    } else if (event.background || state === "running" || state === "started" ||
        state === "async_launched" || state === "remote_launched") {
      const launch = control ? undefined : event.tool_use_id;
      const previous = this.backgroundTasks.get(id);
      if (previous && launch && previous !== launch) this.uncontained = true;
      else this.backgroundTasks.set(id, previous || launch);
    }
  }

  /** A previous PreToolUse may still be travelling through the relay.
   * Drop its write permission, keeping execution accounting until PostToolUse. */
  invalidatePendingWrites(): void {
    for (const [token, id] of this.admissions) {
      if (this.tools.get(id)?.name !== `mcp__${this.bridgeName}__loopforge_status`) this.admissions.delete(token);
    }
  }

  begin(name: string, admission: string | undefined): () => void {
    const id = admission ? this.admissions.get(admission) : undefined;
    const execution = id ? this.tools.get(id) : undefined;
    if (!id || !execution || execution.name !== `mcp__${this.bridgeName}__${name}` || this.submitting) {
      throw new Error("LoopForge tool call has no current main-Agent execution admission");
    }
    const boundary = name === "loopforge_next";
    if (boundary && (this.uncontained || this.backgroundTasks.size || this.agents.size || this.tools.size !== 1)) {
      throw new Error(this.submissionBlockers());
    }
    this.admissions.delete(admission!);
    if (boundary) {
      execution.awaitingResult = true;
      this.submitting = true;
    }
    return () => { this.submitting = false; };
  }

  /** Report only current host observations. Never expose tool arguments,
   *  admission tokens or arbitrary hook text, or infer that a task is stale. */
  private submissionBlockers(): string {
    const reasons: string[] = [];
    const other = this.tools.size - 1;
    if (other) reasons.push(`${other} other tool call${other === 1 ? "" : "s"} must finish`);
    if (this.agents.size) reasons.push(`${this.agents.size} subagent${this.agents.size === 1 ? "" : "s"} must finish`);
    if (this.backgroundTasks.size) {
      const ids = [...this.backgroundTasks.keys()].filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 4);
      const details = ids.length ? ` (${ids.join(", ")})` : "";
      reasons.push(`No terminal event yet for ${this.backgroundTasks.size} background task${this.backgroundTasks.size === 1 ? "" : "s"}${details}`);
    }
    if (this.uncontained) reasons.push("A missing or duplicate execution identity left work uncontained");
    return `Adapter blocked submission before delivery to LoopForge. ${reasons.join(". ")}.`;
  }

  /** A Stop cannot drain a tool, a child agent or an asynchronous job. */
  get turnState(): "pending" | "idle" | "unconfirmed" {
    if (this.tools.size || this.agents.size || this.backgroundTasks.size || this.submitting) return "pending";
    return this.uncontained ? "unconfirmed" : "idle";
  }

  canReplace(): boolean {
    const activeTools = [...this.tools.values()];
    return !this.uncontained && !this.backgroundTasks.size && !this.agents.size && activeTools.length <= 1 &&
      activeTools.every((tool) => tool.name.startsWith(`mcp__${this.bridgeName}__`));
  }
}
