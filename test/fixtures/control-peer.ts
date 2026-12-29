import { createHash } from "node:crypto";
import type { Handle } from "../../src/mcp/bridge.js";
import { transition } from "./transition.js";
import assert from "node:assert/strict";

/** Native transport-only tests supply synthetic work. Cross-process lifecycle
 * tests exercise persistence and the real core's ownership checks separately. */
export function controlPeer(sessionId = "lf-session", loopId = "lf-loop", retryFirst = false) {
  let work: Record<string, unknown> & { submissionHandle: Handle };
  let control: Record<string, unknown> | undefined;
  return {
    async enableHosting() {},
    submission() {
      const evaluation = work.submissionHandle.roundId === "r2" || (retryFirst && work.contextReason === "first_round")
        ? { decision: "complete", memory_patch: {} }
        : { decision: "continue", next_context: "fresh_invocation", memory_patch: {} };
      return { submissionHandle: work.submissionHandle, evaluation };
    },
    completed() {
      const { roundId, transactionId } = work.submissionHandle;
      const text = JSON.stringify({ ok: true, sessionId, loopId, sessionStatus: "stopped", stopReason: "completed",
        submission_receipt: { round_id: roundId, transaction_id: transactionId, decision: "complete",
          entered_history: true, record: "committed", disposition: "stopped", loop_stop_reason: "completed" } });
      return { content: [{ type: "text", text }] };
    },
    prompt(text: string, transactionId: string, mode: "fresh_invocation" | "same_round_retry" = "fresh_invocation") {
      const receipt = work ? transition(mode, work.submissionHandle) : undefined;
      const metadata = { ok: true, contextMode: mode, level: "l2", contextReason: "first_round", round: 1,
        ...receipt, sessionId, loopId, submissionHandle: { sessionId, roundId: receipt?.submissionHandle.roundId ?? "r1", transactionId } };
      work = { ...metadata, prompt: text };
      return { content: [{ type: "text", text }, { type: "text", text: JSON.stringify(metadata) }] };
    },
    async hostRequest(command: Record<string, unknown>) {
      assert.equal(command.loopId, loopId);
      if (command.action === "prepare") {
        assert.deepEqual(command.submissionHandle, work.submissionHandle);
        const digest = createHash("sha256").update(String(work.prompt)).digest("hex");
        control = { operationId: command.operationId, generation: Number(command.generation) + 1, phase: "prepared",
          cause: command.cause, promptHash: digest, deliveryRef: digest };
        return { control, work };
      }
      assert.ok(control);
      if (command.action === "activate") {
        assert.equal(command.promptHash, control.promptHash);
        assert.equal(command.operationId, control.operationId);
        control = { ...control, phase: "active", instance: command.instance };
      }
      if (command.action === "release") control.phase = "released";
      return { control, submissionHandle: work.submissionHandle };
    },
  };
}
