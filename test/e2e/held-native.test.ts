import { nativeWorkspace } from "../fixtures/native-workspace.js";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { startAnthropicProbe } from "../../experiments/anthropic-probe.js";
import { ClaudeCodeDriver, type PtyFactory } from "../../src/hosts/claude.js";
import { StdioMcpClient } from "../../src/mcp/stdio-client.js";
import { LoopForgeSupervisor, type SupervisorAuditEvent } from "../../src/supervisor.js";

const cli = process.env.LOOPFORGE_CLI;
const rounds = process.env.CLAUDE_CONTINUITY_STRESS === "1" ? 8 : 2;
const requests = (rounds - 1) * 3 + 2;
const enabled = process.env.CLAUDE_RUNTIME_E2E === "1" && cli && existsSync(cli);

// Real CLI, PTY, bridge, MCP and Vault. Only the provider is scripted.
for (const reuseProcess of [false, true]) test(`Claude receives a fresh successor after Dream without copying work identity (${reuseProcess ? "clear" : "restart"})`,
  { skip: !enabled, timeout: rounds * 45000 }, async () => {
    const { root, cleanup } = nativeWorkspace("held-native-");
    const workspace = path.join(root, "workspace");
    const config = path.join(root, "config");
    mkdirSync(workspace); mkdirSync(config);
    writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
      projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }));
    const loopId = "held-native";
    const tools = ["status", "dream", "next"].map(name => `mcp__loopforge-adapter__loopforge_${name}`);
    let step = 0, starts = 0;
    const audit: SupervisorAuditEvent[] = [];
    let failure: unknown;
    const relay = await startAnthropicProbe({ maximumRequests: requests * 3, inspect() {}, measured() {},
      localReply(input) {
        try {
          const messages = JSON.stringify(input.messages);
          // Some CLI versions request a title in parallel with the actual turn.
          if (!input.tools?.length && messages.includes("Write the title")) return { text: "LoopForge" };
          const round = Math.floor(step / 3) + 1;
          const phase = step++ % 3;
          if (phase === 0) {
            assert.ok(messages.includes("Initial delivery contains prompt text only"));
            assert.ok(!messages.includes("transactionId") && !messages.includes("local_tool_"));
            assert.ok(messages.includes(`LoopForge Round ${round}`));
            if (round > 1) assert.ok(messages.includes(`SAMPLE_REVISION_${round - 1}_END`));
          }
          assert.doesNotMatch(messages, /submissionHandle|transactionId|guidanceId|stateHash|deliveryRef/);
          const tool = (index: number, args: Record<string, unknown>) => {
            const name = tools[index]!;
            assert.ok(input.tools?.some(t => t.name === name), `missing ${name}`);
            return { name, input: args };
          };
          if (phase === 0) return tool(0, { view: "current" });
          if (round === rounds) return tool(2, { evaluation: { decision: "complete" } });
          const revision = `SAMPLE_REVISION_${round}_END`;
          if (phase === 1) return tool(1, { delivery: "full",
            memory_patch: { upsert: [{ id: "sample", text: revision }], display: [{ id: "sample", expanded: true }] } });
          assert.equal(messages.split(revision).length, 3, "one Dream input and one full refresh");
          assert.equal(messages.split("## New conversation").length, 2, "one opening per invocation");
          return tool(2, { evaluation: { decision: "continue", next_context: "fresh_invocation" } });
        } catch (error) { failure = error; throw error; }
      },
    });
    const loopforge = new StdioMcpClient({ command: process.execPath, args: [path.resolve(cli!), "mcp", "--workspace", workspace], cwd: workspace });
    const pty = createRequire(import.meta.url)("node-pty") as { spawn: PtyFactory };
    const host = new ClaudeCodeDriver({ reuseProcess,
      ...(process.env.CLAUDE_EXECUTABLE ? { executable: process.env.CLAUDE_EXECUTABLE } : {}),
      ptyFactory(file, args, options) {
        starts++;
        return pty.spawn(file, [...args, "--tools=", "--permission-mode", "dontAsk", "--ax-screen-reader", `--allowedTools=${tools.join(",")}`], options);
      },
    });
    let finish!: (text: string) => void;
    const terminal = new Promise<string>(resolve => { finish = resolve; });
    const supervisor = new LoopForgeSupervisor({ host, loopforge, workspace, onAudit: event => audit.push(event),
      env: { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: "local-probe", ANTHROPIC_API_KEY: "",
        ANTHROPIC_MODEL: "deepseek-flash[1m]", ENABLE_TOOL_SEARCH: "false", DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      onTerminalResult: result => finish(result.content?.[0]?.text ?? ""),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await supervisor.start({ task: "Check the sample revision.", loopId });
      const text = await Promise.race([terminal, relay.failed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stopped after request ${step}`)), rounds * 30000);
      })]);
      assert.equal(JSON.parse(text).stopReason, "completed");
      assert.equal(step, requests);
      assert.equal(starts, reuseProcess ? 1 : rounds);
      assert.deepEqual(audit.filter(e => e.type === "handoff_result").map(e => [e.cause, e.sessionChanged]),
        Array.from({ length: rounds - 1 }, () => ["successor", true]));
      assert.deepEqual(audit.filter(e => e.type === "next_result").map(e => [e.route, e.sessionChanged]),
        [...Array.from({ length: rounds - 1 }, () => ["handoff", true]),
          ["terminal", undefined]]);
    } catch (error) { throw failure ?? error; }
    finally {
      clearTimeout(timer);
      await supervisor.stop("adapter_error");
      await loopforge.close(); await relay.close();
      await cleanup();
    }
  });
