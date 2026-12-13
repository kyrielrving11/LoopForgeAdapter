import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { StdioMcpClient } from "../src/mcp/stdio-client.js";
import { test } from "node:test";
import { localEndpoint } from "../src/local-endpoint.js";
import { BridgeControlClient, BridgeControlServer } from "../src/mcp/control.js";
import { callClaudeLifecycleHook, ClaudeLifecycleServer } from "../src/hosts/claude-lifecycle.js";
import { stopLinuxProcessGroup } from "../src/hosts/linux-process-group.js";

const longTmp = "/tmp/" + "目录".repeat(16);

test("socket paths preserve short temp directories and bound UTF-8 bytes", () => {
  for (const kind of ["adapter", "claude"] as const) {
    assert.ok(localEndpoint(kind, "linux", "/run/user/1000").startsWith("/run/user/1000/"));
    const socket = localEndpoint(kind, "linux", longTmp);
    assert.ok(Buffer.byteLength(socket) < 108);
    assert.notEqual(socket, localEndpoint(kind, "linux", longTmp));
    assert.ok(localEndpoint(kind, "win32", longTmp).startsWith("\\\\.\\pipe\\loopforge-"));
  }
});

test("invalid group identifiers never reach kill", async () => {
  for (const pid of [0, 1, -1, -20, 1.25, 2 ** 32, process.pid]) {
    await assert.rejects(stopLinuxProcessGroup(pid), /Invalid Claude/);
  }
});

if (process.platform === "linux") {
  test("MCP shutdown reaps a server that ignores EOF and SIGTERM", { timeout: 8000 }, async () => {
    let pid: number | undefined;
    const client = new StdioMcpClient({
      command: process.execPath,
      args: ["-e", `
        process.on("SIGTERM", () => {});
        setInterval(() => {}, 1000);
        require("node:readline").createInterface({input:process.stdin}).on("line", line => {
          const {id} = JSON.parse(line);
          if (id !== undefined) console.log(JSON.stringify({jsonrpc:"2.0",id,result:{tools:[]}}));
        });
      `],
      spawnProcess(command, args, options) {
        const child = spawn(command, args, options);
        pid = child.pid;
        return child;
      },
    });
    try {
      await client.listTools();
      await client.close();
      assert.ok(pid);
      assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
    } finally { await client.close(); }
  });

  test("both private channels work with a long multibyte TMPDIR and remove their sockets", async () => {
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = longTmp;
    const bridge = new BridgeControlServer();
    const hooks = new ClaudeLifecycleServer();
    try {
      const endpoint = await bridge.listen(async request => ({ type: "list_tools_result", requestId: request.requestId, tools: [] }));
      const lifecycle = await hooks.listen(() => ({ received: true }));
      const client = new BridgeControlClient(endpoint);
      try {
        assert.deepEqual(await client.listTools(), []);
        assert.deepEqual(await callClaudeLifecycleHook(lifecycle, {
          session_id: "test", cwd: "/tmp", hook_event_name: "SessionStart",
        }), { received: true });
      } finally { await client.close(); }
      await bridge.close();
      await hooks.close();
      assert.equal(existsSync(endpoint.address), false);
      assert.equal(existsSync(lifecycle.address), false);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await bridge.close();
      await hooks.close();
    }
  });

  test("a real Linux PTY group drains even when a child ignores TERM and HUP", { timeout: 10000 }, async () => {
    const pty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
    const child = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});console.log('ready');setInterval(()=>{},1000)";
    const parent = "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'inherit'})";
    const host = pty.spawn(process.execPath, ["-e", parent, child], {});
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("PTY child did not start")), 4000);
        host.onData(data => { if (data.includes("ready")) { clearTimeout(timer); resolve(); } });
      });
      await stopLinuxProcessGroup(host.pid);
      assert.throws(() => process.kill(-host.pid, 0), { code: "ESRCH" });
    } finally {
      if (host.pid > 1) {
        try { process.kill(-host.pid, "SIGKILL"); } catch { /* group already gone */ }
      }
    }
  });
}
