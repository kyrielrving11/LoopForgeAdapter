import assert from "node:assert/strict";
import { test } from "node:test";
import { renderClaudeHostContext } from "../src/hosts/claude-metadata.js";

test("Claude host context is a deterministic allowlist projection", () => {
  const metadata = {
    contextMode: "fresh_invocation",
    contextReason: "agent_requested",
    sessionId: "session-private",
    loopId: "loop-private",
    submissionHandle: { transactionId: "transaction-private" },
    submission_guidance: { criteria: ["private"], commands: ["private"] },
    roundFacts: { files: ["private.ts"] },
  } as Record<string, unknown>;
  const rendered = renderClaudeHostContext(metadata);
  assert.equal(rendered, "LoopForge started a new conversation. The workspace continues. Follow the current prompt and live MCP schema.");
  assert.match(renderClaudeHostContext(metadata, true), /resumed this conversation/);
  assert.doesNotMatch(rendered, /private|sessionId|submissionHandle|roundFacts/);
});

test("Claude host context rejects malformed transport metadata", () => {
  assert.throws(() => renderClaudeHostContext({ contextReason: "agent_requested" }), /context mode/);
  assert.throws(() => renderClaudeHostContext({ contextMode: "fresh_invocation", contextReason: "" }), /invalid/);
});

test("Claude host context is stable across changing round metadata", () => {
  const first = renderClaudeHostContext({ contextMode: "fresh_invocation", contextReason: "first_round" });
  const next = renderClaudeHostContext({ contextMode: "fresh_invocation", contextReason: "agent_requested", sessionId: "new" });
  assert.equal(first, next);
});
