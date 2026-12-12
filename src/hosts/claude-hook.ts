import { callClaudeLifecycleHook } from "./claude-lifecycle.js";
import { normalizeClaudeHookInput, type ClaudeRawHookInput } from "./claude-hook-input.js";
import { confirmedBashDenials } from "./claude-denials.js";
import { HOST_ADMISSION_FIELD } from "../host/contracts.js";

async function run(): Promise<void> {
  const address = process.env.LOOPFORGE_CLAUDE_HOOK_ENDPOINT;
  const token = process.env.LOOPFORGE_CLAUDE_HOOK_TOKEN;
  if (!address || !token) throw new Error("Claude lifecycle endpoint is not configured");
  let body = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    body += String(chunk);
    if (body.length > 1024 * 1024) throw new Error("Claude hook input is too large");
  }
  const raw = JSON.parse(body) as ClaudeRawHookInput;
  // Deliberately do not forward transcript_path, tool inputs, tool outputs,
  // prompts, or any other content in Claude's hook envelope.
  const input = normalizeClaudeHookInput(raw);
  const output = await callClaudeLifecycleHook({ address, token }, input);
  const pending = output.pendingBashIds;
  delete output.pendingBashIds;
  if (Array.isArray(pending) && pending.length) {
    const deniedBashIds = await confirmedBashDenials(raw, pending);
    if (deniedBashIds.length) await callClaudeLifecycleHook({ address, token }, {
      ...input, hook_event_name: "ConfirmedBashDenials", deniedBashIds,
    });
  }
  const admission = output.adapterAdmission;
  delete output.adapterAdmission;
  if (typeof admission === "string") output.hookSpecificOutput = {
    hookEventName: "PreToolUse",
    updatedInput: { ...raw.tool_input, [HOST_ADMISSION_FIELD]: admission },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

void run().catch(() => {
  // Exit 2 blocks PreToolUse and UserPromptSubmit on a lost Supervisor.
  process.stderr.write("LoopForge host lifecycle is unavailable; no action was authorized.\n");
  process.exitCode = 2;
});
