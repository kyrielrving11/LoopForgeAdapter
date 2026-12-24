import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { StdioMcpClient } from "../src/mcp/stdio-client.js";

test("MCP client drains server stderr while awaiting initialization", { timeout: 10000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "loopforge-mcp-stderr-test-"));
  const server = path.join(root, "server.mjs");
  writeFileSync(server, `
import { once } from "node:events";
import { createInterface } from "node:readline";

for (let index = 0; index < 1024; index += 1) {
  if (!process.stderr.write("x".repeat(4096))) await once(process.stderr, "drain");
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const result = request.method === "initialize"
    ? { instructions: "ready" }
    : { tools: [{ name: "probe" }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`);
  const client = new StdioMcpClient({ command: process.execPath, args: [server] });

  try {
    assert.deepEqual(await client.listTools(), [{ name: "probe" }]);
    assert.equal(client.getInstructions(), "ready");
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

function catalogClient(mode: "fixed" | "dynamic" | "unknown" | "retry") {
  const program = `
    const { createInterface } = require("node:readline");
    const mode = process.argv[1];
    let n = 0;
    const write = message => console.log(JSON.stringify({jsonrpc:"2.0", ...message}));
    createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) return;
      if (method === "initialize") return write({ id, result: { instructions: "test",
        capabilities: { tools: mode === "unknown" ? {} : { listChanged: mode === "dynamic" } } } });
      if (method === "tools/list") {
        if (++n === 1 && mode === "retry") return write({ id, error: { code: -1, message: "retry" } });
        return write({ id, result: { tools: [{ name: "t" + n, inputSchema: { type: "object" } }] } });
      }
      if (params.name === "exit") process.exit(0);
      write({ method: "notifications/tools/list_changed" });
      write({ id, result: { content: [] } });
    });
  `;
  return new StdioMcpClient({ command: process.execPath, args: ["-e", program, mode] });
}

test("only a declared fixed tool list is shared, isolated from local edits and invalidated on change", async () => {
  const client = catalogClient("fixed");
  try {
    const [a, b] = await Promise.all([client.listTools(), client.listTools()]);
    assert.deepEqual(a, b);
    (a[0]!.inputSchema as { type: string }).type = "string";
    assert.deepEqual((await client.listTools())[0], { name: "t1", inputSchema: { type: "object" } });
    await client.callTool("invalidate", {});
    assert.equal((await client.listTools())[0]?.name, "t2");
    assert.equal((await client.listTools())[0]?.name, "t3");
    await client.close();
    assert.equal(client.getInstructions(), undefined);
    assert.equal((await client.listTools())[0]?.name, "t1");
  } finally { await client.close(); }
});

test("dynamic and unspecified catalogs stay live, failed loads are retried", async () => {
  for (const mode of ["dynamic", "unknown", "retry"] as const) {
    const client = catalogClient(mode);
    try {
      if (mode === "retry") await assert.rejects(client.listTools(), /retry/);
      else assert.equal((await client.listTools())[0]?.name, "t1");
      assert.equal((await client.listTools())[0]?.name, "t2");
    } finally { await client.close(); }
  }
});

test("process exit invalidates instructions and schema and fails further calls without hanging", { timeout: 10000 }, async () => {
  const client = catalogClient("fixed");
  try {
    await client.listTools();
    await assert.rejects(client.callTool("exit", {}), /exited/);
    assert.equal(client.getInstructions(), undefined);
    await assert.rejects(client.listTools(), /exited/);
    await assert.rejects(client.callTool("write", {}), /exited/);
  } finally { await client.close(); }
});
