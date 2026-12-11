import assert from "node:assert/strict";
import { test } from "node:test";
import { claudePromptHash, claudeSubmittedPromptHash } from "../src/hosts/claude-lifecycle.js";
import { normalizeClaudeHookInput } from "../src/hosts/claude-hook-input.js";

test("Claude paste envelope hashes the exact submitted prompt body", () => {
  const prompt = "## Round\nContinue exactly\n";
  const envelope = `\n\n<pasted_content id="39e6">\n${prompt}</pasted_content id="39e6">\n`;
  const normalized = normalizeClaudeHookInput({
    hook_event_name: "UserPromptSubmit",
    session_id: "native",
    cwd: "/workspace",
    prompt: envelope,
  });

  assert.equal(claudeSubmittedPromptHash(prompt), claudePromptHash(prompt));
  assert.equal(claudeSubmittedPromptHash(envelope), claudePromptHash(prompt));
  assert.equal(normalized.promptHash, claudePromptHash(prompt));
  assert.notEqual(claudeSubmittedPromptHash(envelope.replace(prompt, `${prompt} `)), claudePromptHash(prompt));
});

test("Claude paste envelope decoding rejects altered wrappers and extra bytes", () => {
  const prompt = "## Round\nContinue exactly\n";
  const envelope = `\n\n<pasted_content id="39e6">\n${prompt}</pasted_content id="39e6">\n`;
  const malformed = [
    envelope.replace('</pasted_content id="39e6">', '</pasted_content id="other">'),
    `prefix${envelope}`,
    `${envelope}\n`,
  ];

  for (const submitted of malformed) {
    assert.equal(claudeSubmittedPromptHash(submitted), claudePromptHash(submitted));
    assert.notEqual(claudeSubmittedPromptHash(submitted), claudePromptHash(prompt));
  }
});
