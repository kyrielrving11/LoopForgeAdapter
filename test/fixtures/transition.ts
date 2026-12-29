import type { Handle } from "../../src/mcp/bridge.js";
import type { LoopForgeContextMode } from "../../src/mcp/loopforge-result.js";

export const held: Handle = { sessionId: "session-first", roundId: "r1", transactionId: "t1" };

export function transition(mode: LoopForgeContextMode, previous = held) {
  const retry = mode === "same_round_retry";
  const fresh = mode === "fresh_invocation";
  return {
    ok: true, sessionId: previous.sessionId, round: retry ? 1 : 2,
    contextMode: mode, level: fresh ? "l2" : retry ? "l0" : "l1",
    contextReason: fresh ? "agent_requested" : retry ? "enforcement_retry" : "agent_continuation",
    submissionHandle: { ...previous, roundId: retry ? previous.roundId : "r2", transactionId: "t2" },
    submission_receipt: {
      round_id: previous.roundId, entered_history: !retry,
      ...(retry ? { disposition: "rejected", record: "none", decision: "complete",
        rejection_check: "required_command_failed" } : {
        disposition: "accepted", record: "committed", decision: "continue", transaction_id: previous.transactionId,
        context: { requested: mode, status: "prepared" },
      }),
    },
  };
}
