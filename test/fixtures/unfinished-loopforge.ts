/** Test-only lifecycle peer. No LoopForge package, workspace or Vault is loaded. */
import { controlPeer } from "./control-peer.js";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const peer = controlPeer("test-session", "test-loop");
if (process.env.LOOPFORGE_EXPERIMENT_LIFECYCLE_LOG) throw new Error("Unexpected observer location in the core environment");
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", async (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result: unknown = {};
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {}, experimental: { "loopforge/context": { confirmation: "host_control_v1" } } }, serverInfo: { name: "test-only", version: "1" } };
  if (request.method === "loopforge/host") result = await peer.hostRequest(request.params);
  if (request.method === "tools/list") result = { tools: [{ name: "loopforge_next", description: "Submit current work", inputSchema: { type: "object", properties: {} } }] };
  if (request.method === "tools/call") {
    const name = request.params.name;
    appendFileSync(process.env.UNFINISHED_FIXTURE_LOG!, JSON.stringify({ name, args: request.params.arguments }) + "\n");
    if (name === "loopforge_start") result = peer.prompt("A test transport request. Wait for the supplied response.", "test-handle");
    else if (name === "loopforge_pause") result = { content: [{ type: "text", text: '{"ok":true,"sessionId":"test-session","round":1,"status":"paused"}' }] };
    else result = { isError: true, content: [{ type: "text", text: "Unexpected lifecycle mutation" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
});
