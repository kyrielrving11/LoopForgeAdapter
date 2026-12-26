import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startAnthropicProbe } from "../../experiments/anthropic-probe.js";
import { ClaudeCodeDriver, type PtyFactory } from "../../src/hosts/claude.js";
import { StdioMcpClient } from "../../src/mcp/stdio-client.js";
import { LoopForgeSupervisor } from "../../src/supervisor.js";

const cli = process.env.LOOPFORGE_CLI;
const enabled = process.env.CLAUDE_RUNTIME_E2E === "1" && cli && existsSync(cli);

// Use a real Claude PTY, native hooks and MCP. Only the provider is local
// and scripted. Inspect the last tool result, never the previous transcript.
test("native Claude receives a full background, then a verified continuation and the exact original on demand",
  { skip: !enabled, timeout: 60000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), "lf-continuation-"));
    const workspace = path.join(root, "workspace"), config = path.join(root, "config");
    mkdirSync(workspace);
    mkdirSync(config);
    writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
      projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }));
    const loopId = "native-continuation";
    const status = "mcp__loopforge-adapter__loopforge_status", next = "mcp__loopforge-adapter__loopforge_next";
    const original = "REFERENCE_SAMPLE 🌱 ".repeat(80);
    let ref: string | undefined, step = 0, failure: unknown;
    const relay = await startAnthropicProbe({ maximumRequests: 15, inspect() {}, measured() {},
      localReply(input) {
        try {
          const messages = JSON.stringify(input.messages);
          if (!input.tools?.length && messages.includes("Write the title")) return { text: "LoopForge" };
          assert.ok(input.tools?.some(t => t.name === status));
          if (!ref || step++ === 0) return { name: status, input: { loopId, view: "handle" } };
          const match = [...messages.replaceAll('\\"', '"').matchAll(/"submissionHandle"\s*:\s*(\{[^{}]+\})/g)].at(-1);
          assert.ok(match, "missing handle in tool result");
          const submissionHandle = JSON.parse(match[1]!);
          assert.ok(Array.isArray(input.messages));
          const last = JSON.stringify(input.messages.at(-1));
          if (step === 3) assert.ok(last.includes("REFERENCE_SAMPLE"), "first continuation must be complete");
          if (step === 4) {
            assert.ok(last.includes("unchanged · view=inputs select=read"), "missing native confirmation");
            assert.ok(!last.includes("REFERENCE_SAMPLE"));
            return { name: status, input: { loopId, view: "inputs", select: "read", refs: [ref], partId: "info" } };
          }
          if (step === 5) {
            assert.ok(last.includes(original));
            return { name: next, input: { submissionHandle, evaluation: { decision: "complete", memory_patch: {} } } };
          }
          return { name: next, input: { submissionHandle, evaluation: {
            decision: "continue", next_context: "same_invocation", memory_patch: {},
          } } };
        } catch (error) { failure = error; throw error; }
      },
    });
    const loopforge = new StdioMcpClient({ command: process.execPath, args: [path.resolve(cli!), "mcp", "--workspace", workspace], cwd: workspace });
    const pty = createRequire(import.meta.url)("node-pty") as { spawn: PtyFactory };
    const host = new ClaudeCodeDriver({
      ...(process.env.CLAUDE_EXECUTABLE ? { executable: process.env.CLAUDE_EXECUTABLE } : {}),
      ptyFactory: (file, args, options) => pty.spawn(file, [...args, "--tools=", "--permission-mode", "dontAsk",
        "--ax-screen-reader", "--allowedTools=" + status + "," + next], options),
    });
    let finish!: (text: string) => void;
    const terminal = new Promise<string>(resolve => { finish = resolve; });
    const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, trustedRequests: true,
      env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: "local-probe", ANTHROPIC_API_KEY: "",
        ANTHROPIC_MODEL: "deepseek-flash[1m]", ENABLE_TOOL_SEARCH: "false", DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      onTerminalResult: result => finish(result.content?.[0]?.text ?? ""),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await supervisor.start({ task: "Read the example.", loopId });
      const received = await supervisor.receiveRequest({
        sourceKey: { source: "desk", messageId: "note", revision: "1" }, original, requestId: "job",
        relation: { kind: "new" }, focusRequestIds: ["job"],
        parts: [{ id: "info", start: 0, end: original.length, scope: "reference" }],
      }, 1);
      assert.equal(received.disposition, "in_place");
      ref = received.incoming.localRef;
      assert.ok(ref);
      const result = await Promise.race([terminal, relay.failed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("no terminal result after step " + step)), 40000);
      })]);
      assert.equal(JSON.parse(result).stopReason, "completed");
      assert.equal(step, 5);
    } catch (error) { throw failure ?? error; }
    finally {
      clearTimeout(timer);
      await supervisor.stop("adapter_error");
      await loopforge.close();
      await relay.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
