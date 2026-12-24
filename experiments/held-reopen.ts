import { isDeepStrictEqual } from "node:util";
import { LoopForgeSupervisor, type SupervisorOptions } from "../src/supervisor.js";
import { classifyLoopForgePromptResult, type McpToolResult } from "../src/mcp/loopforge-result.js";

/**
 * Scripted-host experiment only. This local action is never advertised to MCP
 * clients or added to the CLI. It exercises the existing supervisor's exclusive
 * queue, fresh handoff and failed-delivery pause against an unmodified core.
 * The real host needs a separate execution admission before exposing it.
 */
const action = "experiment_reopen_held";

type Row = Record<string, unknown>;
const record = (x: unknown): x is Row => !!x && typeof x === "object" && !Array.isArray(x);
function handle(x: unknown): x is Row {
  return record(x) && Object.keys(x).length === 3 &&
    ["sessionId", "roundId", "transactionId"].every(k => typeof x[k] === "string" && x[k].length > 0);
}
function refused(reason: string): McpToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, reason }) }] };
}
function one(result: McpToolResult): Row | undefined {
  const item = result.content?.[0];
  if (result.isError || result.content?.length !== 1 || item?.type !== "text" || !item.text) return;
  try {
    const body: unknown = JSON.parse(item.text);
    if (record(body) && body.ok === true) return body;
  } catch { /* Cannot confirm the held version. */ }
}

/** Returned control stays with the scripted driver. Only opaque object identity
 * can enter the experiment path. Replaying the same plan shares one result. */
export function heldReopenPilot(options: SupervisorOptions) {
  const real = options.loopforge;
  const plans = new WeakSet<object>();
  let supervisor: LoopForgeSupervisor;
  // A negative capability check, never a source of authority. A receipt-only
  // Dream can rotate the handle without changing the current prompt density.
  let independent = false;

  async function dispatch(name: string, args: Row): Promise<McpToolResult> {
    if (name !== action) {
      const response = await real.callTool(name, args);
      const info = classifyLoopForgePromptResult(response);
      if (info.kind === "prompt") {
        independent = info.metadata.contextMode === "fresh_invocation" && info.metadata.level === "l2";
      }
      return response;
    }
    if (!plans.delete(args)) return refused("not_a_local_plan");
    const { loopId, source, expected } = args;
    if (!source || source !== supervisor.activeInvocationId || typeof loopId !== "string" ||
        loopId !== supervisor.activeLoopIdValue || !handle(expected) ||
        supervisor.activeLoopSessionId !== expected.sessionId) return refused("wrong_owner");
    if (!independent) return refused("independent_prompt_required");

    const live = async () => one(await real.callTool("loopforge_status", { loopId, view: "handle" }));
    const before = await live();
    if (before?.status !== "running" || before.view !== "handle" || before.loopId !== loopId ||
        before.sessionId !== expected.sessionId || before.next !== "loopforge_next" ||
        !Number.isSafeInteger(before.round) || !Number.isSafeInteger(before.attempt) ||
        !isDeepStrictEqual(before.submissionHandle, expected)) return refused("stale_or_not_held");

    // Plain redelivery of the current prompt only. Do not request recovery,
    // inject an instruction, submit an evaluation, or change the prompt text.
    const response = await real.callTool("loopforge_resume", { loopId });
    const result = classifyLoopForgePromptResult(response);
    if (result.kind !== "prompt") return refused("redelivery_unconfirmed");
    const m = result.metadata;
    if (m.ok !== true || m.loopId !== loopId || m.sessionId !== before.sessionId ||
        m.round !== before.round || !isDeepStrictEqual(m.submissionHandle, expected) ||
        !isDeepStrictEqual(await live(), before)) return refused("held_version_changed");
    if (m.level !== "l2" || m.contextMode !== "fresh_invocation") return refused("independent_prompt_required");
    // Only the explicit local action can request a replacement here. A normal
    // L2 Dream/refresh still goes through the adapter's ordinary forward path.
    return response;
  }

  supervisor = new LoopForgeSupervisor({ ...options, loopforge: {
    getInstructions: () => real.getInstructions?.(),
    listTools: () => real.listTools(),
    callTool: dispatch,
  } });
  return {
    supervisor,
    prepare(expected: unknown) {
      if (!handle(expected)) throw new Error("Expected the exact held submission handle");
      const args = { loopId: supervisor.activeLoopIdValue, source: supervisor.activeInvocationId,
        expected: { ...expected } };
      const priorSession = supervisor.activeInvocation?.sessionId;
      plans.add(args);
      const perform = async () => {
        const result = await supervisor.handleAgentToolCall(action, args);
        if (result.kind === "handoff" &&
            (result.previousInvocationId !== args.source || !supervisor.activeInvocation ||
             result.replacementInvocationId === args.source ||
             supervisor.activeInvocation.sessionId === priorSession)) {
          await supervisor.stop("adapter_error");
          throw new Error("No distinct replacement confirmed");
        }
        return result;
      };
      let once: ReturnType<typeof perform> | undefined;
      return () => once ??= perform();
    },
  };
}
