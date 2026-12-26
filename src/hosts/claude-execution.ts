import { randomUUID } from "node:crypto";
import type { ClaudeHookInput } from "./claude-lifecycle.js";

interface Execution { name: string; admission?: string; awaitingResult?: boolean }

const TERMINAL_BACKGROUND_STATES = new Set([
  "completed", "complete", "succeeded", "success", "failed", "error", "stopped",
  "cancelled", "canceled", "terminated",
]);
const TERMINAL_BACKGROUND_EVENTS = new Set(["TaskCompleted"]);

/** Volatile execution ownership only: no arguments, results, claims or history. */
export class ClaudeExecutionBoundary {
  private readonly tools = new Map<string, Execution>();
  private readonly agents = new Set<string>();
  private readonly admissions = new Map<string, string>();
  private readonly backgroundTasks = new Set<string>();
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
    if (event.hook_event_name === "SubagentStart") {
      if (event.agent_id) this.agents.add(event.agent_id);
      else this.uncontained = true;
    } else if (event.hook_event_name === "SubagentStop") {
      if (event.agent_id) this.agents.delete(event.agent_id);
    } else if (["PostToolUse", "PostToolUseFailure", "PermissionDenied", ...TERMINAL_BACKGROUND_EVENTS].includes(event.hook_event_name)) {
      if (event.launchedAgentId && event.tool_name === "Agent" && event.hook_event_name === "PostToolUse" &&
          !event.backgroundTaskId && event.backgroundTaskState === "async_launched") {
        // PostToolUse can precede SubagentStart. Account for the child now;
        // the same ID starting later is idempotent. Missing stops stay blocked.
        this.agents.add(event.launchedAgentId);
      } else this.observeBackgroundTask(event);
      const execution = event.tool_use_id ? this.tools.get(event.tool_use_id) : undefined;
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
    if (event.hook_event_name === "PostToolUseFailure" &&
        (event.tool_name === "TaskStop" || event.tool_name === "TaskOutput")) return;
    const id = event.backgroundTaskId;
    if (!id) {
      // A background signal without a stable task identity cannot be retired
      // safely. Preserve the fail-closed behavior for that case.
      if (event.background || TERMINAL_BACKGROUND_EVENTS.has(event.hook_event_name)) this.uncontained = true;
      return;
    }
    const state = event.backgroundTaskState?.trim().toLowerCase();
    const terminal = TERMINAL_BACKGROUND_EVENTS.has(event.hook_event_name) ||
      (state !== undefined && TERMINAL_BACKGROUND_STATES.has(state));
    if (terminal) this.backgroundTasks.delete(id);
    else if (event.background || state === "running" || state === "started" ||
        state === "async_launched" || state === "remote_launched") {
      this.backgroundTasks.add(id);
    }
  }

  begin(name: string, admission: string | undefined): () => void {
    const id = admission ? this.admissions.get(admission) : undefined;
    const execution = id ? this.tools.get(id) : undefined;
    if (!id || !execution || execution.name !== `mcp__${this.bridgeName}__${name}` || this.submitting) {
      throw new Error("LoopForge tool call has no current main-Agent execution admission");
    }
    const boundary = name === "loopforge_next" || name === "loopforge_restart_held";
    if (boundary && (this.uncontained || this.backgroundTasks.size || this.agents.size || this.tools.size !== 1)) {
      throw new Error(this.submissionBlockers());
    }
    this.admissions.delete(admission!);
    if (name === "loopforge_next") execution.awaitingResult = true;
    if (boundary) this.submitting = true;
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
      const ids = [...this.backgroundTasks].filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id)).slice(0, 4);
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

  freezeIdle(): void {
    if (this.submitting || this.tools.size || !this.canReplace())
      throw new Error("Cannot switch on a new request while host actions are in flight");
    this.submitting = true;
  }

  canReplace(): boolean {
    const activeTools = [...this.tools.values()];
    return !this.uncontained && !this.backgroundTasks.size && !this.agents.size && activeTools.length <= 1 &&
      activeTools.every((tool) => tool.name.startsWith(`mcp__${this.bridgeName}__`));
  }
}
