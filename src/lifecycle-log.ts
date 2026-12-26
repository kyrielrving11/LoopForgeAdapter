import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { HostEvent, InvocationHandle } from "./host/contracts.js";
import type { SupervisorAuditEvent } from "./supervisor.js";

/** One optional observer per CLI process. Time and sequence describe observation
 * order only. Host streams can be buffered during a replacement. */
export class LifecycleLog {
  private readonly started = performance.now();
  private readonly run = randomUUID();
  private sequence = 0;
  private previousSessionHash: string | undefined;
  private failed = false;

  constructor(private readonly file: string) {}

  private write(record: Record<string, unknown>): void {
    if (this.failed) return;
    try {
      appendFileSync(this.file, JSON.stringify({ ...record, run: this.run, seq: ++this.sequence,
        elapsedMs: Math.round(performance.now() - this.started), at: new Date().toISOString() }) + "\n",
        { encoding: "utf8", mode: 0o600 });
    } catch {
      this.failed = true;
      process.stderr.write("[LoopForge Adapter] Lifecycle logging stopped. Observation is incomplete.\n");
    }
  }

  audit(event: SupervisorAuditEvent): void {
    this.write({ ...event, action: event.type, type: "adapter_audit" });
  }

  host(event: HostEvent, invocation: Pick<InvocationHandle, "pid" | "sessionId">): void {
    if (this.failed || event.type === "output") return;
    const sessionHash = createHash("sha256").update(invocation.sessionId).digest("hex");
    const record: Record<string, unknown> = { type: event.type, sessionHash, pid: invocation.pid };
    switch (event.type) {
      case "started":
        record.resumed = record.claudeResumeUsed = event.resumed === true;
        if (this.previousSessionHash !== undefined) {
          record.previousSessionHash = this.previousSessionHash;
          record.sessionChanged = this.previousSessionHash !== sessionHash;
        }
        this.previousSessionHash = sessionHash;
        break;
      case "compaction":
        record.trigger = event.trigger;
        break;
      case "background_task":
        record.change = event.change;
        record.pending = event.pending;
        break;
      case "compact":
        record.sequence = event.sequence;
        record.phase = event.phase;
        if (event.phase === "prepared") record.contextUtf8Bytes = event.contextUtf8Bytes;
        break;
      case "stopping":
      case "turn_waiting":
      case "turn_ended":
        record.reason = event.reason;
        if (event.type === "turn_ended" && event.unconfirmed) record.unconfirmed = true;
        break;
      case "exited":
        record.exitCode = event.exitCode;
        break;
      case "diagnostic":
        record.category = event.message.includes("Reused Claude process") ? "session_reused"
          : event.message.includes("restarting the host") ? "host_restart_fallback" : "other";
        break;
      case "failed": break;
    }
    this.write(record);
  }

  stop(reason: "unfinished_turn" | "host_exit" | "interrupt" | "terminate" | "timeout",
      outcome: "paused" | "unconfirmed" | "superseded"): void {
    this.write({ type: "pause_result", reason, outcome });
  }
}
