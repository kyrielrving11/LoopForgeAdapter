import { childEnvironment } from "../child-environment.js";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { LoopForgeMcpClient, McpToolDefinition } from "./bridge.js";
import type { McpToolResult } from "./loopforge-result.js";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export interface StdioMcpClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  spawnProcess?: (
    command: string,
    args: string[],
    options: { cwd?: string; env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
  ) => ChildProcessWithoutNullStreams;
}

export class McpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "McpRpcError";
  }
}

/** A single long-lived JSON-lines MCP client. It owns transport only. */
export class StdioMcpClient implements LoopForgeMcpClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private lineReader?: ReturnType<typeof createInterface>;
  private nextId = 1;
  private started: Promise<void> | undefined;
  private instructions: string | undefined;
  private staticTools = false;
  private catalog: Promise<McpToolDefinition[]> | undefined;
  private failure: Error | undefined;
  private readonly pending = new Map<number, { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private readonly spawnProcess: NonNullable<StdioMcpClientOptions["spawnProcess"]>;

  constructor(private readonly options: StdioMcpClientOptions) {
    this.spawnProcess = options.spawnProcess ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions));
  }

  private channel?: string;
  private nativeReceipts = false;
  private generation = 0;
  private instanceId: string | undefined;

  async enableHosting(): Promise<void> {
    if (this.started && !this.channel) throw new Error("Host control requires a private transport");
    this.channel ??= randomUUID();
    await this.ensureStarted();
  }

  async hostRequest(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.channel) throw new Error("Host control unavailable");
    const reply = await this.request("loopforge/host", { ...args, channel: this.channel });
    const state = reply.control as { phase: string; generation: number; instance?: { instanceId: string } } | undefined;
    if (state) {
      // Inspection can invalidate an old binding, never establish one.
      const active = state.phase === "active" ? state.instance?.instanceId : undefined;
      if (args.action === "activate") this.instanceId = active;
      else if (state.generation !== this.generation || active !== this.instanceId) this.instanceId = undefined;
      this.generation = state.generation;
    }
    return reply;
  }

  getInstructions(): string | undefined {
    return this.instructions;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.ensureStarted();
    if (this.failure) throw this.failure;
    if (!this.staticTools) return this.fetchTools();
    // Only an explicit fixed catalog can be shared for this transport.
    // Each caller owns its descriptors, including nested schemas.
    const catalog = this.catalog ??= this.fetchTools();
    try {
      return structuredClone(await catalog);
    } catch (error) {
      if (this.catalog === catalog) this.catalog = undefined;
      throw error;
    }
  }

  private async fetchTools(): Promise<McpToolDefinition[]> {
    const result = await this.sendRequest("tools/list", {});
    if (!Array.isArray(result.tools)) throw new Error("MCP tools/list returned no tools array");
    return result.tools as McpToolDefinition[];
  }

  async callTool(name: string, args: Record<string, unknown>, retainedPrompt?: string): Promise<McpToolResult> {
    const result = await this.request("tools/call", { name, arguments: args,
      ...(this.nativeReceipts && this.instanceId && name === "loopforge_next" && retainedPrompt
        ? { retainedPrompt } : {}),
      ...(this.channel ? { channel: this.channel, generation: this.generation, instanceId: this.instanceId } : {}) });
    return result as McpToolResult;
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.failTransport(new Error("MCP client closed"));
    this.lineReader?.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve, reject) => {
        let timer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          timer = setTimeout(() => reject(new Error("MCP server termination could not be confirmed")), 2000);
        }, 2000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
        child.kill();
      });
    }
    this.child = undefined;
    this.started = undefined;
    delete this.channel;
    this.generation = 0;
    this.instanceId = undefined;
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    return this.sendRequest(method, params);
  }

  private ensureStarted(): Promise<void> {
    if (this.started) return this.started;
    this.started = this.startTransport();
    return this.started;
  }

  private async startTransport(): Promise<void> {
    const env = childEnvironment({ ...process.env, ...this.options.env }, "core");
    if (this.channel) env.LOOPFORGE_HOST_CHANNEL = this.channel;
    const spawnOptions = {
      ...(this.options.cwd === undefined ? {} : { cwd: this.options.cwd }),
      env,
      stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    };
    const child = this.spawnProcess(this.options.command, this.options.args ?? [], spawnOptions);
    this.child = child;
    this.failure = undefined;
    child.stdout.setEncoding("utf8");
    // MCP servers may log to stderr. Drain it even when diagnostics are not
    // retained, otherwise the OS pipe can fill and block the server process.
    child.stderr.resume();
    this.lineReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lineReader.on("line", (line) => this.handleLine(line));
    const fail = (error: Error) => {
      if (this.child === child) this.failTransport(error);
    };
    child.once("error", fail);
    child.stdin.on("error", fail);
    child.once("close", (code, signal) =>
      fail(new Error(`MCP process exited (${code ?? "null"}, ${signal ?? "null"})`)));
    const initialized = await this.sendRequest("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "loopforge-adapter", version: "0.1.0" },
    });
    if (this.failure || this.child !== child) throw this.failure ?? new Error("MCP client closed");
    const caps = initialized.capabilities as {
      tools?: { listChanged?: boolean };
      experimental?: Record<string, { confirmation?: string; continuation?: string }>;
    } | undefined;
    this.staticTools = caps?.tools?.listChanged === false;
    if (this.channel) {
      const context = caps?.experimental?.["loopforge/context"];
      if (context?.confirmation !== "host_control_v3")
        throw new Error("LoopForge host control v3 required for bound tools and compact recovery. Update the core and adapter together.");
      this.nativeReceipts = context.continuation === "native_receipt_v1";
    }
    this.instructions = typeof initialized.instructions === "string" ? initialized.instructions : undefined;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  }

  private sendRequest(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const child = this.child;
    if (this.failure) return Promise.reject(this.failure);
    if (!child || !child.stdin.writable) return Promise.reject(new Error("MCP transport is not writable"));
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        child.stdin.write(line);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let response: JsonRpcResponse;
    try { response = JSON.parse(line) as JsonRpcResponse; } catch { return; }
    if (response?.method === "notifications/tools/list_changed") {
      this.catalog = undefined;
      this.staticTools = false;
    }
    if (typeof response?.id !== "number") return;
    const pending = this.pending.get(response.id);
    if (!pending) return;
    this.pending.delete(response.id);
    if (response.error) pending.reject(new McpRpcError(response.error.code, response.error.message, response.error.data));
    else if (!response.result) pending.reject(new Error("MCP response has no result"));
    else pending.resolve(response.result);
  }

  private failTransport(error: Error): void {
    this.failure ??= error;
    this.nativeReceipts = false;
    this.instructions = undefined;
    this.staticTools = false;
    this.catalog = undefined;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
