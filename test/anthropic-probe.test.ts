import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { startAnthropicProbe, type ProbeMeasurement, type ProbeRequest } from "../experiments/anthropic-probe.js";

test("experimental relay changes only provider user identity and records final cumulative streaming usage once", async () => {
  let forwarded: ProbeRequest | undefined;
  let measured: ProbeMeasurement | undefined;
  let inspected: ProbeRequest | undefined;
  const frames = [
    { type: "message_start", message: { usage: { input_tokens: 999, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "Read", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"file":"中文 🧪"}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { input_tokens: 42, cache_read_input_tokens: 2048, cache_creation_input_tokens: 0, output_tokens: 12 } },
    { type: "message_stop" },
  ];
  const stream = frames.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const upstream = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += String(chunk);
    forwarded = JSON.parse(body) as ProbeRequest;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const bytes = Buffer.from(stream);
    const cut = bytes.indexOf(Buffer.from("中文")) + 1;
    response.write(bytes.subarray(0, cut));
    setImmediate(() => { response.write(bytes.subarray(cut, cut + 2)); response.end(bytes.subarray(cut + 2)); });
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const address = upstream.address(); assert.ok(address && typeof address !== "string");
  const relay = await startAnthropicProbe({ upstream: new URL(`http://127.0.0.1:${address.port}`), stableUserId: "same-run",
    maximumRequests: 2, maximumOutputTokens: 64,
    inspect(input) { inspected = structuredClone(input); }, measured(value) { measured = value; },
  });
  const original: ProbeRequest = { model: "probe", max_tokens: 64, system: [{ type: "text", text: "unchanged static text" }],
    messages: [{ role: "user", content: "current input" }], tools: [{ name: "Read" }], metadata: { user_id: "native-session", other: "preserved" } };
  try {
    const response = await fetch(relay.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(original) });
    assert.equal(await response.text(), stream);
    assert.deepEqual(inspected, original);
    assert.deepEqual(forwarded, { ...original, metadata: { ...original.metadata, user_id: "same-run" } });
    assert.equal(measured?.complete, true);
    assert.equal(measured?.stopReason, "tool_use");
    assert.deepEqual(measured?.toolNames, ["Read"]);
    assert.deepEqual(measured?.usage, { input_tokens: 42, cache_read_input_tokens: 2048, cache_creation_input_tokens: 0, output_tokens: 12 });
    assert.ok(typeof measured?.firstContentMs === "number");
  } finally { await relay.close(); upstream.closeAllConnections(); await new Promise<void>((resolve) => upstream.close(() => resolve())); }
});

test("experimental relay refuses requests over the output limit before any provider call", async () => {
  let inspected = false;
  const failures: ProbeMeasurement[] = [];
  const relay = await startAnthropicProbe({ maximumRequests: 1, maximumOutputTokens: 64,
    inspect() { inspected = true; }, measured() { throw new Error("No response should be measured"); },
    onFailure(measurement) { failures.push(measurement); },
  });
  try {
    const request = fetch(relay.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "probe", max_tokens: 65, messages: [] }) });
    void request.catch(() => undefined);
    await assert.rejects(relay.failed, /Request output-token limit exceeded/);
    await assert.rejects(request);
    assert.equal(inspected, false);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.status, 0);
    assert.equal(failures[0]?.complete, false);
  } finally { await relay.close(); }
});

test("experimental relay leaves output tokens uncapped when no limit is configured", async () => {
  let inspected: ProbeRequest | undefined;
  const relay = await startAnthropicProbe({ maximumRequests: 1,
    inspect(input) { inspected = input; }, measured() {},
    localReply() { return { text: "uncapped" }; },
  });
  try {
    const response = await fetch(relay.url + "/v1/messages", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "probe", max_tokens: 128000, messages: [] }) });
    assert.equal(response.status, 200);
    assert.equal(inspected?.max_tokens, 128000);
  } finally { await relay.close(); }
});

test("experimental relay retains split counters and counts an incomplete stream only as a failure", async () => {
  const ok: ProbeMeasurement[] = [], failed: ProbeMeasurement[] = [];
  const upstream = createServer((request, response) => {
    request.resume();
    response.write('data: {"type":"message_start","message":{"usage":{"input_tokens":42,"cache_read_input_tokens":128}}}\n\n');
    response.write('data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n');
    response.write('data: {"type":"message_delta","usage":{"output_tokens":9}}\n\n');
    response.end(request.url === "/v1/messages" ? 'data: {"type":"message_stop"}\n\n' : "");
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const address = upstream.address(); assert.ok(address && typeof address !== "string");
  const relay = await startAnthropicProbe({ upstream: new URL(`http://127.0.0.1:${address.port}`), maximumRequests: 2,
    inspect() {}, measured(value) { ok.push(value); }, onFailure(value) { failed.push(value); } });
  const send = async (prefix: string) => (await fetch(`${relay.url}/${prefix}/messages`, {
    method: "POST", body: JSON.stringify({ model: "probe", max_tokens: 64, messages: [] }),
  })).text();
  try {
    await send("v1");
    const incomplete = send("incomplete").catch(() => undefined);
    await assert.rejects(relay.failed, /incomplete stream/);
    await incomplete;
    assert.equal(ok.length, 1); assert.equal(failed.length, 1);
    assert.deepEqual(ok[0]?.usage, { input_tokens: 42, cache_read_input_tokens: 128, output_tokens: 9 });
    assert.deepEqual(failed[0]?.usage, ok[0]?.usage);
    assert.equal(failed[0]?.complete, false);
  } finally { await relay.close(); upstream.closeAllConnections(); await new Promise<void>(resolve => upstream.close(() => resolve())); }
});
