import { createHash } from "node:crypto";
import assert from "node:assert/strict";

/** Native transport-only tests supply synthetic work. Cross-process lifecycle
 * tests exercise persistence and the real core's ownership checks separately. */
export function controlPeer(sessionId = "lf-session", loopId = "lf-loop") {
  let work: Record<string, unknown>;
  let control: Record<string, unknown> | undefined;
  return {
    async enableHosting() {},
    prompt(text: string, transactionId: string, mode = "fresh_invocation") {
      const metadata = { contextMode: mode, level: mode === "fresh_invocation" ? "l2" : "l0",
        contextReason: "round_boundary", sessionId, loopId, submissionHandle: { sessionId, roundId: "held", transactionId } };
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
