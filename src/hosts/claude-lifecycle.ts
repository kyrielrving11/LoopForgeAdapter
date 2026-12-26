import net from "node:net";
import { localEndpoint } from "../local-endpoint.js";
import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";

export interface ClaudeHookInput {
  hook_event_name: string;
  session_id: string;
  cwd: string;
  source?: string;
  compactTrigger?: "auto" | "manual" | "unknown";
  reason?: string;
  tool_name?: string;
  tool_use_id?: string;
  agent_id?: string;
  /** Exact UTF-8 UserPromptSubmit digest; never the prompt or LoopForge promptHash. */
  promptHash?: string;
  /** Native PostToolUse observed both exact MCP text blocks. */
  resultDigest?: string;
  /** Execution-control signal only, never an input/output payload. */
  background?: boolean;
  /** Host task identity for tracking asynchronous execution ownership. */
  backgroundTaskId?: string;
  /** Only for a host notification, distinct from the current tool call. */
  launchToolUseId?: string;
  /** Local Agent launch identity, distinct from the caller and task IDs. */
  launchedAgentId?: string;
  /** Host task lifecycle state; only control metadata, never task output. */
  backgroundTaskState?: string;
}

export interface ClaudeHookEndpoint { address: string; token: string }

/** Transport equality only: no trimming, newline conversion or semantic interpretation. */
export function claudePromptHash(prompt: string): string {
  return createHash("sha256").update(prompt, "utf8").digest("hex");
}

/** Hash Claude's exact prompt body when it arrives in its complete paste envelope. */
export function claudeSubmittedPromptHash(prompt: string): string {
  const envelope = /^\n\n<pasted_content id="([a-zA-Z0-9_-]+)">\n([\s\S]*)<\/pasted_content id="\1">\n(?![\s\S])/.exec(prompt);
  return claudePromptHash(envelope ? envelope[2]! : prompt);
}

/** Ephemeral host lifecycle signals only; no transcript or round facts. */
export class ClaudeLifecycleServer {
  private readonly address = localEndpoint("claude");
  private readonly token = randomUUID();
  // Separate one-way credential: the stdio bridge cannot issue lifecycle hooks.
  private readonly listToken = randomUUID();
  private finishList!: (sent: boolean) => void;
  private readonly listSent = new Promise<boolean>((resolve) => { this.finishList = resolve; });
  private readonly sockets = new Set<net.Socket>();
  private server: net.Server | undefined;

  bridgeEnvironment(): NodeJS.ProcessEnv {
    return { LOOPFORGE_LIST_ENDPOINT: this.address, LOOPFORGE_LIST_TOKEN: this.listToken };
  }

  async waitForToolList(): Promise<boolean> {
    // Fail before the hook client's 5s socket timeout. Elapsed time never establishes readiness.
    const timer = setTimeout(() => this.finishList(false), 4000);
    try { return await this.listSent; } finally { clearTimeout(timer); }
  }

  async listen(handler: (input: ClaudeHookInput) => Record<string, unknown> | Promise<Record<string, unknown>>): Promise<ClaudeHookEndpoint> {
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      socket.setTimeout(5000, () => socket.destroy());
      let buffer = "";
      socket.setEncoding("utf8");
      const receive = async (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 16384) { socket.destroy(); return; }
        if (!buffer.includes("\n")) return;
        socket.off("data", receive);
        try {
          const message = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as { listToken?: unknown; token?: unknown; input?: ClaudeHookInput };
          if (message.listToken === this.listToken) {
            this.finishList(true);
            socket.end();
            return;
          }
          const input = message.input;
          if (message.token !== this.token || !input || typeof input.session_id !== "string" ||
            typeof input.hook_event_name !== "string" || typeof input.cwd !== "string") {
            socket.destroy();
            return;
          }
          const response = await handler(input);
          if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
        } catch { socket.destroy(); }
      };
      socket.on("data", receive);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.address, resolve);
    });
    return { address: this.address, token: this.token };
  }

  async close(): Promise<void> {
    this.finishList(false);
    for (const socket of this.sockets) socket.destroy();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (process.platform !== "win32") rmSync(this.address, { force: true });
  }
}

/** Hook subprocess connects only to the driver-owned local endpoint. */
export async function callClaudeLifecycleHook(endpoint: ClaudeHookEndpoint, input: ClaudeHookInput): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint.address);
    let buffer = "";
    let received = false;
    socket.setEncoding("utf8");
    socket.setTimeout(5000, () => socket.destroy(new Error("Claude lifecycle hook timed out")));
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify({ token: endpoint.token, input })}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.includes("\n")) return;
      try {
        const output = JSON.parse(buffer.slice(0, buffer.indexOf("\n"))) as Record<string, unknown>;
        received = true;
        resolve(output);
        socket.destroy();
      } catch (error) { socket.destroy(); reject(error); }
    });
    socket.once("close", () => { if (!received) reject(new Error("Claude lifecycle hook connection closed")); });
  });
}
