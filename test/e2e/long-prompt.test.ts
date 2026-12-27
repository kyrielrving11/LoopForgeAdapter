import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startAnthropicProbe } from "../../experiments/anthropic-probe.js";
import { ClaudeCodeDriver, type PtyFactory } from "../../src/hosts/claude.js";
import { BridgeControlServer } from "../../src/mcp/control.js";

const enabled = process.platform === "win32" && process.env.CLAUDE_RUNTIME_E2E === "1";

// Real Windows PTY, CLI and hooks. No upstream or user profile is needed.
for (const length of [38188, 117846]) test("Windows delivers a " + length + "-unit prompt exactly once at startup",
  { skip: !enabled, timeout: 45000 }, async () => {
    const parent = realpathSync(tmpdir());
    const root = mkdtempSync(path.join(parent, "lf-long-prompt-"));
    const workspace = path.join(root, "workspace");
    const config = path.join(root, "config");
    mkdirSync(workspace); mkdirSync(config);
    writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true,
      projects: { [workspace.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }));
    const line = '  记忆与约束 🧪 "preserve indentation" C:\\work dir\\file.ts\n';
    // A fresh LoopForge footer ends with LF, a continuing footer with two.
    const tail = "END_OF_LONG_PROMPT" + (length === 38188 ? "\n" : "\n\n");
    const prompt = line.repeat(Math.floor((length - tail.length) / line.length)).padEnd(length - tail.length, "a") + tail;
    assert.equal(prompt.length, length);
    const bridge = new BridgeControlServer();
    const name = "loopforge-adapter";
    const tool = "mcp__" + name + "__loopforge_next";
    let requests = 0;
    const relay = await startAnthropicProbe({
      maximumRequests: 2,
      inspect(input) {
        if (!input.tools?.length && JSON.stringify(input.messages).includes("Write the title")) return;
        requests++;
        // UserPromptSubmit verifies the hash. Independently check the full
        // multiline body made it into the first provider request exactly once.
        const quoted = JSON.stringify(prompt).slice(1, -1);
        assert.equal(JSON.stringify(input.messages).split(quoted).length, 2);
        assert.ok(input.tools?.some(t => t.name === tool));
      },
      localReply() { return { text: "Received." }; },
      measured() {},
    });
    const pty = createRequire(import.meta.url)("node-pty") as { spawn: PtyFactory };
    const driver = new ClaudeCodeDriver({
      ...(process.env.CLAUDE_EXECUTABLE ? { executable: process.env.CLAUDE_EXECUTABLE } : {}),
      ptyFactory(file, args, options) {
        assert.ok(!args.includes(prompt), "oversized prompt must stay out of argv");
        const env: NodeJS.ProcessEnv = {};
        for (const key of ["SystemRoot", "PATH", "ComSpec", "ProgramFiles", "WINDIR", "PATHEXT",
          "LOOPFORGE_CLAUDE_HOOK_ENDPOINT", "LOOPFORGE_CLAUDE_HOOK_TOKEN"]) {
          // A copied Windows environment is a case-sensitive JS object.
          const source = Object.keys(options.env).find(k => k.toUpperCase() === key.toUpperCase());
          if (source && options.env[source]) env[key] = options.env[source];
        }
        Object.assign(env, {
          HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
          CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: "local-probe",
          ANTHROPIC_MODEL: "deepseek-flash[1m]", CLAUDE_CODE_MAX_RETRIES: "0",
          ENABLE_TOOL_SEARCH: "false", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost",
        });
        return pty.spawn(file, [...args, "--tools=", "--allowedTools=" + tool, "--permission-mode", "dontAsk", "--ax-screen-reader"], { ...options, env });
      },
    });
    let invocation: Awaited<ReturnType<typeof driver.startInvocation>> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const endpoint = await bridge.listen(async request => {
        assert.equal(request.type, "list_tools");
        return { type: "list_tools_result", requestId: request.requestId, tools: [
          { name: "loopforge_next", description: "Submit", inputSchema: { type: "object", properties: {} } },
        ] };
      });
      invocation = await driver.startInvocation({ prompt, workspace, env: { CLAUDE_CONFIG_DIR: config },
        bridge: { serverName: name, command: process.execPath,
          args: [fileURLToPath(new URL("../../src/mcp/bridge-server.js", import.meta.url))],
          env: { LOOPFORGE_ADAPTER_CONTROL_ENDPOINT: endpoint.address, LOOPFORGE_ADAPTER_CONTROL_TOKEN: endpoint.token } },
        metadata: { contextMode: "fresh_invocation", contextReason: "first_round" } });
      const finished = (async () => {
        for await (const event of invocation!) {
          if (event.type === "turn_ended") { assert.equal(event.reason, "response_completed"); return; }
        }
        throw new Error("Claude exited before completing the simulated turn");
      })();
      await Promise.race([finished, relay.failed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("No completed local turn")), 15000);
      })]);
      assert.equal(requests, 1);
    } finally {
      clearTimeout(timer);
      try { if (invocation) await driver.stopInvocation(invocation, "terminal"); }
      finally { await Promise.all([bridge.close(), relay.close()]); }
      const target = realpathSync(root);
      assert.equal(path.dirname(target), parent);
      assert.match(path.basename(target), /^lf-long-prompt-[a-zA-Z0-9]+$/);
      // Let Windows release transient file handles after the verified PTY
      // exit. Persistent cleanup errors still fail the test.
      await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
