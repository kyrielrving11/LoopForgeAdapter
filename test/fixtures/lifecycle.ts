import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type {
  HostCapabilities,
  HostDriver,
  HostEvent,
  InvocationHandle,
  InvocationInput,
  InvocationStopReason,
} from "../../src/host/contracts.js";
import { StdioMcpClient } from "../../src/mcp/stdio-client.js";

const execFileAsync = promisify(execFile);
const loopforgeCli = process.env.LOOPFORGE_CLI ?? path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "LoopForge",
  "loopforge",
  "dist",
  "cli.js",
);
export const lifecycleE2eSkip = existsSync(loopforgeCli)
  ? false
  : `LoopForge CLI not found at ${loopforgeCli}; set LOOPFORGE_CLI to run lifecycle E2E tests`;

interface InspectedLoop {
  rounds: number[];
  session: {
    entry: {
      loop_lineage: {
        current_round: number;
        status: string;
        round_snapshot: {
          phase: string;
          attempt: number;
        };
      };
    };
  };
}

const capabilities: HostCapabilities = {
  cleanConversation: true,
  interactiveTransport: true,
  roundMetadataDelivery: true,
  promptDeliveryConfirmation: true,
  hardStop: true,
  workspaceContinuity: true,
  toolResultInterception: true,
  warmHostRuntime: false,
  warmExternalMcp: false,
  providerCacheTelemetry: false,
};

class ScriptedInvocation implements InvocationHandle {
  readonly invocationId = randomUUID();
  readonly sessionId = randomUUID();
  readonly pid = 99999999;

  write(): void {}

  async *[Symbol.asyncIterator](): AsyncIterator<HostEvent> {
    // The test drives lifecycle tools directly through the supervisor.
  }
}

export class ScriptedHost implements HostDriver {
  readonly id = "scripted-e2e-host";
  readonly starts: InvocationInput[] = [];
  readonly stops: Array<{ reason: InvocationStopReason }> = [];

  async probe(): Promise<HostCapabilities> {
    return capabilities;
  }

  async startInvocation(input: InvocationInput): Promise<InvocationHandle> {
    this.starts.push(input);
    return new ScriptedInvocation();
  }

  async stopInvocation(_invocation: InvocationHandle, reason: InvocationStopReason): Promise<void> {
    this.stops.push({ reason });
  }
}

export function workspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "loopforge-adapter-lifecycle-e2e-"));
  const project = path.join(root, "project");
  mkdirSync(project);
  return project;
}

export function client(project: string): StdioMcpClient {
  return new StdioMcpClient({
    command: process.execPath,
    args: [loopforgeCli, "mcp", "--workspace", project],
    cwd: project,
  });
}

export async function inspect(project: string, loopId: string): Promise<InspectedLoop> {
  const result = await execFileAsync(process.execPath, [loopforgeCli, "inspect", loopId, "--json"], {
    cwd: project,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(result.stdout) as InspectedLoop;
}

export async function inspectRound(project: string, loopId: string, round: number) {
  const result = await execFileAsync(process.execPath, [loopforgeCli, "inspect", loopId, "--round", String(round), "--json"], {
    cwd: project, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
  });
  return JSON.parse(result.stdout) as { feedback?: unknown; events: { operator_assistance_request?: unknown }[] };
}

export class ControlledHost extends ScriptedHost {
  compact: (() => Promise<string>) | undefined;
  beforeDelivery: ((input: InvocationInput) => void) | undefined;
  override async probe() { return { ...capabilities, controlledHandoff: true }; }
  busy = false;
  freezeIdle(): void { if (this.busy) throw new Error("In flight"); }
  override async startInvocation(input: InvocationInput) {
    const next = await super.startInvocation(input);
    this.beforeDelivery?.(input);
    assert.ok(input.onDelivered);
    await input.onDelivered(next);
    return next;
  }
  updatePrompt(_: InvocationHandle, prompt: import("../../src/host/contracts.js").HeldPrompt) {
    assert.equal(typeof prompt, "function");
    this.compact = prompt as () => Promise<string>;
  }
}

export async function live(core: StdioMcpClient, loopId: string) {
  const status = await core.callTool("loopforge_status", { loopId, view: "handle" });
  return JSON.parse(status.content![0]!.text!).submissionHandle;
}
