import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { HostDriver, InvocationHandle, InvocationInput } from "../src/host/contracts.js";
import { classifyLoopForgePromptResult, type McpToolResult } from "../src/mcp/loopforge-result.js";
import { StdioMcpClient } from "../src/mcp/stdio-client.js";
import { heldReopenPilot } from "./held-reopen.js";

type Row = Record<string, unknown>;
function payload(result: McpToolResult): Row {
  const last = result.content?.at(-1)?.text;
  assert.ok(last);
  return JSON.parse(last) as Row;
}

class Script implements HostDriver {
  readonly id = "held-reopen-script";
  readonly delivered: InvocationInput[] = [];
  active: InvocationHandle | undefined;
  failNext = false;
  async probe() {
    return { cleanConversation: true, interactiveTransport: true, roundMetadataDelivery: true,
      promptDeliveryConfirmation: true, hardStop: true, workspaceContinuity: true,
      toolResultInterception: true, warmHostRuntime: false, warmExternalMcp: false,
      providerCacheTelemetry: false };
  }
  async startInvocation(input: InvocationInput) {
    assert.equal(this.active, undefined, "old host still active");
    assert.equal(input.resumeSessionId, undefined);
    if (this.failNext) throw new Error("script refused delivery");
    this.delivered.push(input);
    this.active = { invocationId: randomUUID(), sessionId: randomUUID(), pid: 0,
      write() {}, async *[Symbol.asyncIterator]() {} };
    return this.active;
  }
  async stopInvocation(current: InvocationHandle) {
    assert.equal(current, this.active);
    this.active = undefined;
  }
}

async function fixture(task = "Continue the unfinished importer.") {
  const cli = process.env.LOOPFORGE_CLI;
  assert.ok(cli && path.isAbsolute(cli) && existsSync(cli), "Set LOOPFORGE_CLI to the absolute path of the built core");
  const root = realpathSync(tmpdir());
  const workspace = mkdtempSync(path.join(root, "lf-held-pilot-"));
  const loopId = randomUUID();
  const host = new Script();
  const core = new StdioMcpClient({ command: process.execPath, args: [cli, "mcp", "--workspace", workspace], cwd: workspace });
  const calls: string[] = [];
  let corrupt = false;
  const { supervisor, prepare } = heldReopenPilot({ host, workspace, loopforge: {
    listTools: () => core.listTools(),
    async callTool(name, args) {
      calls.push(name);
      assert.ok(!("invocationLost" in args));
      const result = await core.callTool(name, args);
      if (corrupt && name === "loopforge_resume") {
        result.content![1]!.text = JSON.stringify({ ...payload(result), round: 999 });
      }
      return result;
    },
  } });
  const status = async () => payload(await core.callTool("loopforge_status", { loopId, view: "handle" }));
  const committed = async () => payload(await core.callTool("loopforge_status", { loopId, view: "loop" }));
  const close = async () => {
    await supervisor.stop("adapter_error").catch(() => undefined);
    await core.close();
    const target = realpathSync(workspace);
    assert.equal(path.dirname(target), root);
    assert.equal(target, workspace);
    assert.match(path.basename(target), /^lf-held-pilot-[a-z0-9]{6}$/i);
    rmSync(target, { recursive: true, force: true });
  };
  try {
    await supervisor.start({ loopId, task, maxRounds: 4 });
    const advance = async (next_context: string) => supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: (await status()).submissionHandle,
      evaluation: { outcome: "partial", should_continue: true, next_context, memory_patch: {} },
    });
    return { supervisor, prepare, host, calls, status, committed, close, advance, workspace,
      redeliver: () => core.callTool("loopforge_resume", { loopId }),
      corruptNextPrompt: () => { corrupt = true; } };
  } catch (error) {
    await close();
    throw error;
  }
}

test("real MCP: an effect-only Dream survives one explicit R1 handoff; replay and old plans do not restart again", async () => {
  const f = await fixture();
  try {
    const initial = await f.status();
    const oldPlan = f.prepare(initial.submissionHandle);
    const dream = await f.supervisor.handleAgentToolCall("loopforge_dream", {
      submissionHandle: initial.submissionHandle, delivery: "effect",
      memory_patch: { upsert: [{ id: "probe", text: "Verify the second import after the first." }] },
    });
    assert.equal(dream.kind, "deliver");
    assert.equal((payload(dream.result).dream as Row).delivery, "effect");
    assert.equal(f.host.delivered.length, 1);
    assert.equal(payload((await oldPlan()).result).reason, "stale_or_not_held");
    const now = await f.status();
    assert.notDeepEqual(now.submissionHandle, initial.submissionHandle);
    assert.equal(now.attempt, 1);
    const marker = path.join(f.workspace, "partial.txt");
    writeFileSync(marker, "original");
    const plan = f.prepare(now.submissionHandle);
    const second = f.prepare(now.submissionHandle);
    const one = plan();
    assert.equal(one, plan());
    const result = await one;
    assert.equal(result.kind, "handoff");
    assert.equal((await plan()).kind, "handoff");
    assert.equal(payload((await second()).result).reason, "wrong_owner");
    assert.equal(f.host.delivered.length, 2);
    assert.match(f.host.delivered[1]!.prompt, /Verify the second import after the first\./);
    assert.equal(f.host.delivered[1]!.workspace, f.workspace);
    assert.equal(readFileSync(marker, "utf8"), "original");
    assert.deepEqual(await f.status(), now);
    assert.equal((await f.committed()).committed_rounds, 0);
    assert.equal(f.calls.includes("loopforge_next"), false);
    assert.equal(f.calls.filter(x => x === "loopforge_resume").length, 1);
    assert.equal((await f.advance("same_invocation")).kind, "deliver");
    assert.equal((await f.committed()).committed_rounds, 1);
  } finally { await f.close(); }
});

test("real MCP: an L1 continuation cannot be cold-started with an incomplete prompt", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.advance("same_invocation")).kind, "deliver");
    const before = await f.status();
    const result = await f.prepare(before.submissionHandle)();
    assert.equal(result.kind, "deliver");
    assert.equal(payload(result.result).reason, "independent_prompt_required");
    assert.equal(f.calls.includes("loopforge_resume"), false);
    assert.deepEqual(await f.status(), before);
    assert.equal(f.host.delivered.length, 1);
    assert.equal((await f.committed()).committed_rounds, 1);
  } finally { await f.close(); }
});

test("real MCP: an L2 round with a previous receipt can reopen without committing that work twice", async () => {
  const f = await fixture();
  try {
    assert.equal((await f.advance("fresh_invocation")).kind, "handoff");
    const before = await f.status();
    assert.equal(before.round, 2);
    const result = await f.prepare(before.submissionHandle)();
    assert.equal(result.kind, "handoff");
    assert.equal(classifyLoopForgePromptResult(result.result).kind, "prompt");
    assert.equal(f.host.delivered.length, 3);
    assert.equal(f.host.delivered[1]!.prompt, f.host.delivered[2]!.prompt);
    assert.deepEqual(await f.status(), before);
    assert.equal((await f.committed()).committed_rounds, 1);
    assert.equal(f.calls.filter(x => x === "loopforge_next").length, 1);
  } finally { await f.close(); }
});

test("real MCP: a mismatched redelivery cannot replace the active host", async () => {
  const f = await fixture();
  try {
    const before = await f.status();
    f.corruptNextPrompt();
    const result = await f.prepare(before.submissionHandle)();
    assert.equal(payload(result.result).reason, "held_version_changed");
    assert.equal(f.host.delivered.length, 1);
    assert.deepEqual(await f.status(), before);
  } finally { await f.close(); }
});

test("real MCP: a failed handoff conditionally pauses the exact uncommitted transaction", async () => {
  const f = await fixture();
  try {
    const before = await f.status();
    f.host.failNext = true;
    const plan = f.prepare(before.submissionHandle);
    await assert.rejects(plan(), /paused the undelivered prompt/);
    assert.equal(f.supervisor.activeInvocation, undefined);
    assert.equal(f.host.active, undefined);
    assert.equal((await f.committed()).committed_rounds, 0);
    assert.equal(f.calls.filter(x => x === "loopforge_pause").length, 1);
  } finally { await f.close(); }
});

test("real MCP: an L0 retry cannot be used for a cold start or create an extra attempt", async () => {
  const f = await fixture();
  try {
    const rejected = await f.supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: (await f.status()).submissionHandle,
      evaluation: { outcome: "partial", should_continue: false, memory_patch: {} },
    });
    assert.equal(payload(rejected.result).level, "l0");
    const retry = await f.status();
    assert.equal(retry.attempt, 2);
    const refused = await f.prepare(retry.submissionHandle)();
    assert.equal(payload(refused.result).reason, "independent_prompt_required");
    assert.equal(f.calls.includes("loopforge_resume"), false);
    assert.deepEqual(await f.status(), retry);
    assert.equal((await f.committed()).committed_rounds, 0);
    assert.equal(f.host.delivered.length, 1);
  } finally { await f.close(); }
});

test("4.1.8 baseline: a long task survives L2, L1, L0 and plain held redelivery", async t => {
  const task = "Import a document. " + "x".repeat(4000) + " End of reference.";
  const f = await fixture(task);
  try {
    const open = f.host.delivered[0]!.prompt;
    assert.equal(f.host.delivered[0]!.metadata.level, "l2");
    const same = await f.advance("same_invocation");
    const retry = await f.supervisor.handleAgentToolCall("loopforge_next", {
      submissionHandle: (await f.status()).submissionHandle,
      evaluation: { outcome: "partial", should_continue: false, memory_patch: {} },
    });
    const read = await f.redeliver();
    const extract = (r: McpToolResult, level: string) => {
      const info = classifyLoopForgePromptResult(r);
      assert.equal(info.kind, "prompt");
      assert.equal(info.metadata.level, level);
      return info.prompt;
    };
    const l0 = extract(retry.result, "l0");
    const prompts = { l2: open, l1: extract(same.result, "l1"), l0, redelivered: extract(read, "l0") };
    assert.equal(prompts.redelivered, l0);
    for (const [kind, text] of Object.entries(prompts)) {
      const copies = text.split(task).length - 1;
      t.diagnostic(kind + ": " + Buffer.byteLength(text) + " bytes, full task " + Buffer.byteLength(task) + " bytes x " + copies);
      assert.ok(copies >= 1);
    }
  } finally { await f.close(); }
});
