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
