#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { LifecycleLog } from "./lifecycle-log.js";
import { singleObject } from "./mcp/bridge.js";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioMcpClient } from "./mcp/stdio-client.js";
import { ClaudeCodeDriver } from "./hosts/claude.js";
import { LoopForgeSupervisor, type OperatorAnswer, type SupervisorOptions } from "./supervisor.js";
import type { InvocationHandle, TurnStop } from "./host/contracts.js";

const HELP = `LoopForge Adapter

Usage:
  loopforge-adapter start --task TEXT [options]
  loopforge-adapter resume --loop-id LOOP_ID [options]

Options:
  --workspace DIR                 Agent and LoopForge runtime workspace (default: cwd)
  --mcp-config FILE               Existing Claude MCP config to extend
  --capability-file FILE          Preload explicit UTF-8 capability documentation (repeatable)
  --claude-runtime MODE           restart (default) or reuse with native session hooks
  --lifecycle-log FILE            Append lifecycle metadata as JSON Lines
  --terminal-input                Deliver the initial prompt via the terminal
  --unattended                    Disable operator requests, ignore stdin and pause unfinished work on idle Stop
  --timeout-seconds N             Pause after N seconds from first delivery (default: disabled)
  --claude-session-id ID           resume this Claude session (resume command only)
  --answer-file FILE              Answer a saved operator request on cold resume with --loop-id
  --loopforge-command COMMAND     LoopForge MCP command (default: loopforge)
  --loopforge-cli FILE            Use this LoopForge dist/cli.js entrypoint
  --loopforge-arg ARG             Prefix argument for --loopforge-command (repeatable)
  --input-json JSON               JSON start/resume object (resume defaults to cold recovery)
  --input-file FILE               Read the start/resume object from a JSON file
  --task TEXT                     Convenience field for start
  --loop-id ID                    Durable LoopForge id for start/resume
  --constraint TEXT               Convenience field for start (repeatable)
  --criterion TEXT                Convenience field for start (repeatable)
  --invocation-lost               Convenience field for resume
  --current-user-instruction TEXT Convenience field for resume

The adapter uses Claude Code's ordinary interactive PTY path. Configure the
provider through the environment variables documented by the provider.
`;

export interface AdapterCliOptions {
  command: "start" | "resume";
  workspace: string;
  loopforgeCommand: string;
  loopforgeArgs: string[];
  loopforgeCliPath?: string;
  mcpConfigPath?: string;
  claudeRuntime: "restart" | "reuse";
  claudeSessionId?: string;
  answer?: OperatorAnswer;
  timeoutSeconds?: number;
  unattended: boolean;
  lifecycleLog?: string;
  terminalInput: boolean;
  capabilityFiles: string[];
  input: Record<string, unknown>;
}

function value(args: string[], index: number, flag: string): [string, number] {
  const next = args[index + 1];
  if (next === undefined || next.startsWith("-")) throw new Error(`${flag} requires a value`);
  return [next, index + 1];
}

function parseJsonObject(source: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

function readAnswer(file: string): OperatorAnswer {
  const text = readFileSync(path.resolve(file), "utf8");
  let body: Record<string, unknown>;
  // A JSON parser's error message may quote the operator's answer.
  try { body = parseJsonObject(text, "--answer-file"); }
  catch { throw new Error("--answer-file must contain a JSON object"); }
  const { requestId, response } = body;
  if (Object.keys(body).length !== 2 || typeof requestId !== "string" || !requestId.trim() ||
      typeof response !== "string" || !response.trim() || response.trim().length > 8000)
    throw new Error("--answer-file expects only requestId and response (1 to 8000 characters)");
  return { requestId: requestId.trim(), response: response.trim() };
}

function existingDirectory(directory: string): string {
  const resolved = path.resolve(directory);
  if (!existsSync(resolved)) throw new Error(`Workspace does not exist: ${resolved}`);
  if (!statSync(resolved).isDirectory()) throw new Error(`Workspace is not a directory: ${resolved}`);
  return resolved;
}

export function parseCli(argv: string[], platform: NodeJS.Platform = process.platform): AdapterCliOptions | "help" {
  const [command, ...args] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") return "help";
  if (command !== "start" && command !== "resume") throw new Error(`Unknown command: ${command}\n\n${HELP}`);

  let workspace = process.cwd();
  let loopforgeCommand: string | undefined;
  const loopforgeArgs: string[] = [];
  let loopforgeCliPath: string | undefined;
  let mcpConfigPath: string | undefined;
  let claudeRuntime: "restart" | "reuse" = "restart";
  let claudeSessionId: string | undefined;
  let answerFile: string | undefined;
  let unattended = false;
  let lifecycleLog: string | undefined;
  let terminalInput = false;
  let timeoutSeconds: number | undefined;
  const capabilityFiles: string[] = [];
  let inputJson: string | undefined;
  let inputFile: string | undefined;
  let task: string | undefined;
  let loopId: string | undefined;
  const constraints: string[] = [];
  const criteria: string[] = [];
  let invocationLost = false;
  let currentUserInstruction: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--workspace") {
      [workspace, index] = value(args, index, flag);
    } else if (flag === "--timeout-seconds") {
      const [seconds, nextIndex] = value(args, index, flag);
      if (!/^\d+$/.test(seconds) || Number(seconds) < 1 || Number(seconds) > 2147483) {
        throw new Error("--timeout-seconds must be an integer from 1 to 2147483");
      }
      timeoutSeconds = Number(seconds);
      index = nextIndex;
    } else if (flag === "--lifecycle-log") {
      const [file, next] = value(args, index, flag);
      if (!file.trim()) throw new Error("--lifecycle-log requires a file");
      lifecycleLog = path.resolve(file);
      index = next;
    } else if (flag === "--terminal-input") {
      terminalInput = true;
    } else if (flag === "--unattended") {
      unattended = true;
    } else if (flag === "--mcp-config") {
      [mcpConfigPath, index] = value(args, index, flag);
    } else if (flag === "--capability-file") {
      const [file, nextIndex] = value(args, index, flag);
      capabilityFiles.push(path.resolve(file));
      index = nextIndex;
    } else if (flag === "--claude-runtime") {
      const [mode, nextIndex] = value(args, index, flag);
      if (mode !== "restart" && mode !== "reuse") throw new Error("--claude-runtime must be restart or reuse");
      claudeRuntime = mode;
      index = nextIndex;
    } else if (flag === "--claude-session-id") {
      [claudeSessionId, index] = value(args, index, flag);
    } else if (flag === "--loopforge-command") {
      if (loopforgeCommand !== undefined)
        throw new Error("Choose a single --loopforge-command or --loopforge-cli");
      [loopforgeCommand, index] = value(args, index, flag);
    } else if (flag === "--loopforge-cli") {
      if (loopforgeCommand !== undefined || loopforgeArgs.length)
        throw new Error("Use --loopforge-cli alone or --loopforge-command with prefix arguments");
      [loopforgeCliPath, index] = value(args, index, flag);
      loopforgeCliPath = path.resolve(loopforgeCliPath);
      loopforgeCommand = process.execPath;
      loopforgeArgs.push(loopforgeCliPath);
    } else if (flag === "--loopforge-arg") {
      if (loopforgeCliPath) throw new Error("Cannot combine --loopforge-arg with --loopforge-cli");
      const item = args[index + 1];
      if (item === undefined) throw new Error(`${flag} requires a value`);
      index += 1;
      loopforgeArgs.push(item);
    } else if (flag === "--answer-file") {
      if (answerFile !== undefined) throw new Error("Use only one --answer-file");
      [answerFile, index] = value(args, index, flag);
    } else if (flag === "--input-json") {
      [inputJson, index] = value(args, index, flag);
    } else if (flag === "--input-file") {
      [inputFile, index] = value(args, index, flag);
    } else if (flag === "--task") {
      [task, index] = value(args, index, flag);
    } else if (flag === "--loop-id") {
      [loopId, index] = value(args, index, flag);
    } else if (flag === "--constraint") {
      const item: string = value(args, index, flag)[0];
      index += 1;
      constraints.push(item);
    } else if (flag === "--criterion") {
      const item: string = value(args, index, flag)[0];
      index += 1;
      criteria.push(item);
    } else if (flag === "--invocation-lost") {
      invocationLost = true;
    } else if (flag === "--current-user-instruction") {
      [currentUserInstruction, index] = value(args, index, flag);
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
  }

  workspace = existingDirectory(workspace);
  if (claudeSessionId !== undefined && command !== "resume") {
    throw new Error("--claude-session-id is only valid with resume");
  }
  if (claudeSessionId !== undefined && !claudeSessionId.trim()) {
    throw new Error("--claude-session-id must not be empty");
  }
  if (command === "start" && (invocationLost || currentUserInstruction !== undefined))
    throw new Error("--invocation-lost and --current-user-instruction require resume");
  if (command === "resume" && (task !== undefined || constraints.length || criteria.length))
    throw new Error("--task, --constraint and --criterion require start");
  let answer: OperatorAnswer | undefined;
  if (answerFile !== undefined) {
    if (command !== "resume" || !loopId?.trim() || claudeSessionId || currentUserInstruction !== undefined ||
        inputFile !== undefined || inputJson !== undefined)
      throw new Error("--answer-file requires a cold resume with --loop-id and no other input");
    answer = readAnswer(answerFile);
  }
  if (mcpConfigPath !== undefined) mcpConfigPath = path.resolve(mcpConfigPath);
  if (inputJson !== undefined && inputFile !== undefined) throw new Error("Use only one of --input-json and --input-file");
  const convenienceUsed = task !== undefined || loopId !== undefined ||
    constraints.length > 0 || criteria.length > 0 || invocationLost ||
    currentUserInstruction !== undefined;
  if ((inputJson !== undefined || inputFile !== undefined) && convenienceUsed) {
    throw new Error("Do not combine --input-json/--input-file with convenience input flags");
  }

  let input: Record<string, unknown>;
  if (inputJson !== undefined) input = parseJsonObject(inputJson, "--input-json");
  else if (inputFile !== undefined) input = parseJsonObject(readFileSync(path.resolve(inputFile), "utf8"), "--input-file");
  else if (command === "start") {
    if (!task) throw new Error("start requires --task, --input-json, or --input-file");
    input = { task };
    if (loopId !== undefined) input.loopId = loopId;
    if (constraints.length > 0) input.constraints = constraints;
    if (criteria.length > 0) input.criteria = criteria;
  } else {
    if (!loopId) throw new Error("resume requires --loop-id, --input-json, or --input-file");
    input = { loopId };
    if (invocationLost) input.invocationLost = true;
    if (currentUserInstruction !== undefined) input.currentUserInstruction = currentUserInstruction;
  }
  if (claudeSessionId && input.invocationLost === true) {
    throw new Error("--claude-session-id cannot be combined with invocationLost: true");
  }

  return {
    command,
    workspace,
    loopforgeCommand: loopforgeCommand ?? (platform === "win32" ? "loopforge.cmd" : "loopforge"),
    loopforgeArgs,
    claudeRuntime,
    unattended,
    terminalInput,
    ...(lifecycleLog === undefined ? {} : { lifecycleLog }),
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    ...(claudeSessionId === undefined ? {} : { claudeSessionId }),
    ...(answer ? { answer } : {}),
    capabilityFiles,
    ...(loopforgeCliPath === undefined ? {} : { loopforgeCliPath }),
    ...(mcpConfigPath === undefined ? {} : { mcpConfigPath }),
    input,
  };
}

function localLoopForgeEntrypoint(workspace: string): string | undefined {
  let current = workspace;
  while (true) {
    const candidate = path.join(current, "node_modules", "loopforge", "dist", "cli.js");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const prefixes = [process.env.npm_config_prefix];
  if (process.env.APPDATA) prefixes.push(path.join(process.env.APPDATA, "npm"));
  for (const prefix of prefixes) {
    if (!prefix) continue;
    const candidate = path.join(prefix, "node_modules", "loopforge", "dist", "cli.js");
    if (existsSync(candidate)) return candidate;
  }

  const root = process.platform === "win32"
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "npm root -g"], { encoding: "utf8", windowsHide: true })
    : spawnSync("npm", ["root", "-g"], { encoding: "utf8", windowsHide: true });
  if (root.status === 0) {
    const candidate = path.join(root.stdout.trim(), "loopforge", "dist", "cli.js");
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function loopforgeClient(options: AdapterCliOptions): StdioMcpClient {
  let command = options.loopforgeCommand;
  let prefixArgs = options.loopforgeArgs;
  if (!options.loopforgeCliPath && command === "loopforge.cmd" && prefixArgs.length === 0) {
    const entrypoint = localLoopForgeEntrypoint(options.workspace);
    if (!entrypoint) {
      throw new Error("LoopForge was not found in this workspace or the global npm prefix; pass --loopforge-cli PATH");
    }
    command = process.execPath;
    prefixArgs = [entrypoint];
  }
  const args = [...prefixArgs, "mcp", "--workspace", options.workspace];
  if (options.loopforgeCliPath && !existsSync(options.loopforgeCliPath)) {
    throw new Error(`LoopForge CLI entrypoint does not exist: ${options.loopforgeCliPath}`);
  }
  return new StdioMcpClient({
    command,
    args,
    cwd: options.workspace,
  });
}

async function drive(
  supervisor: LoopForgeSupervisor,
  initial: InvocationHandle,
  onInterrupt: () => void,
  unattended: boolean,
  log: LifecycleLog | undefined,
  onUnfinished: (invocation: InvocationHandle, event: TurnStop) => Promise<number | undefined>,
): Promise<number | undefined> {
  let invocation: InvocationHandle | undefined = initial;
  const interactive = !unattended && process.stdin.isTTY;
  const wasRaw = Boolean(interactive && process.stdin.isRaw);
  if (interactive) process.stdin.setRawMode(true);
  const forwardInput = (chunk: Buffer | string) => {
    const input = chunk.toString();
    if (input.includes("\u0003")) {
      onInterrupt();
      return;
    }
    try { supervisor.activeInvocation?.write(input); } catch { /* invocation is handing off */ }
  };
  if (!unattended) {
    process.stdin.on("data", forwardInput);
    process.stdin.resume();
  }
  try {
    while (invocation) {
      for await (const event of invocation) {
        log?.host(event, invocation);
        if (event.type === "started") {
          process.stderr.write(`[LoopForge Adapter] Claude session ${event.resumed ? "resumed" : "started"}: ${event.sessionId}\n`);
        }
        if (event.type === "output") process.stdout.write(event.data);
        if (event.type === "diagnostic") process.stderr.write(`[LoopForge Adapter] ${event.message}\n`);
        if (event.type === "turn_ended" ||
            (event.type === "turn_waiting" && unattended && supervisor.awaitingOperator)) {
          if (supervisor.activeInvocationId !== invocation.invocationId) continue;
          if (invocation.isCurrentTurnEnd?.(event) === false) continue;
          process.stderr.write(`[LoopForge Adapter] Claude turn ended (${event.reason}); the LoopForge round is still open.\n`);
          if (!interactive) {
            const code = await onUnfinished(invocation, event);
            if (code !== undefined) return code;
          }
        }
        if (event.type === "failed") return 1;
      }
      invocation = await supervisor.nextInvocation(invocation.invocationId);
    }
  } finally {
    if (!unattended) {
      process.stdin.off("data", forwardInput);
      process.stdin.pause();
      if (interactive) process.stdin.setRawMode(wasRaw);
      process.stdin.destroy();
    }
  }
}

function printResult(result: { content?: Array<{ text?: string }> }): void {
  for (const item of result.content ?? []) {
    if (typeof item.text === "string") process.stdout.write(`${item.text}\n`);
  }
}

export async function run(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseCli(argv);
  if (parsed === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  return runAdapter(parsed);
}

export async function runAdapter(parsed: AdapterCliOptions,
    createSupervisor: (options: SupervisorOptions) => LoopForgeSupervisor = options => new LoopForgeSupervisor(options)
): Promise<number> {
  const log = parsed.lifecycleLog ? new LifecycleLog(parsed.lifecycleLog) : undefined;
  let terminal = false;
  const loopforge = loopforgeClient(parsed);
  const supervisor = createSupervisor({
    host: new ClaudeCodeDriver({ reuseProcess: parsed.claudeRuntime === "reuse",
      omitPromptFromArgs: parsed.terminalInput || parsed.answer !== undefined,
      capabilityFiles: parsed.capabilityFiles, observeCompaction: Boolean(log) }),
    loopforge,
    operatorAvailable: !parsed.unattended && process.stdin.readable,
    workspace: parsed.workspace,
    ...(parsed.claudeSessionId === undefined ? {} : { resumeSessionId: parsed.claudeSessionId }),
    ...(parsed.mcpConfigPath === undefined ? {} : { mcpConfigPath: parsed.mcpConfigPath }),
    onTerminalResult: result => { terminal = true; printResult(result); },
    onInactiveResult: status => {
      process.stderr.write(`LoopForge session ${status}. Inspect saved work before resuming. Do not resubmit the last action.\n`);
    },
    ...(log ? { onAudit: event => log.audit(event) } : {}),
  });
  let interrupt: Promise<number> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = async (exitCode: number, reason: Parameters<LifecycleLog["stop"]>[0],
      after?: { invocation: InvocationHandle; event: TurnStop }): Promise<number | undefined> => {
    const loopId = supervisor.activeLoopIdValue;
    try {
      const result = await supervisor.pause(after);
      if (!result) {
        log?.stop(reason, "superseded");
        return undefined;
      }
      const receipt = singleObject(result);
      const paused = receipt?.ok === true && receipt.status === "paused";
      log?.stop(reason, paused ? "paused" : "unconfirmed");
      if (paused) process.stdout.write(`LoopForge paused${loopId ? ` (${loopId})` : ""}.\n`);
      else process.stderr.write("LoopForge pause unconfirmed.\n");
      printResult(result);
      return paused ? exitCode : 1;
    } catch (error) {
      log?.stop(reason, "unconfirmed");
      process.stderr.write(`LoopForge pause failed: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  };
  const interruptRun = (code: number, reason: "interrupt" | "terminate" | "timeout") => {
    interrupt ??= pause(code, reason).then(result => result ?? (terminal ? 0 : 1));
  };
  const onInterrupt = () => interruptRun(0, "interrupt");
  const onTerminate = () => interruptRun(143, "terminate");
  process.once("SIGINT", onInterrupt);
  if (process.platform === "linux") process.once("SIGTERM", onTerminate);
  try {
    const input = parsed.command === "start"
      ? parsed.input
      : { ...parsed.input, invocationLost: parsed.input.invocationLost ?? (parsed.claudeSessionId === undefined) };
    const invocation = parsed.command === "start"
      ? await supervisor.start(input)
      : parsed.answer ? await supervisor.resumeWithAnswer(String(input.loopId), parsed.answer)
      : await supervisor.resume(input);
    if (!invocation) return terminal ? 0 : 1;
    if (supervisor.activeLoopIdValue) {
      process.stdout.write(`LoopForge loop: ${supervisor.activeLoopIdValue}\n`);
    }
    if (parsed.timeoutSeconds !== undefined) {
      timer = setTimeout(() => {
        if (interrupt) return;
        process.stderr.write(`[LoopForge Adapter] Run timeout after ${parsed.timeoutSeconds}s. Requesting pause.\n`);
        interruptRun(124, "timeout");
      }, parsed.timeoutSeconds * 1000);
    }
    const exitCode = await drive(supervisor, invocation, onInterrupt, parsed.unattended, log,
      (owner, event) => pause(1, "unfinished_turn", { invocation: owner, event }));
    clearTimeout(timer);
    if (interrupt) return await interrupt;
    if (supervisor.activeInvocation) await pause(1, "host_exit");
    return terminal || supervisor.pausedAtSuccessor ? 0 : exitCode || 1;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", onInterrupt);
    process.removeListener("SIGTERM", onTerminate);
    await supervisor.stop("adapter_error").catch(() => undefined);
    await loopforge.close();
  }
}

// Node resolves the module URL through npm bin links and Windows junctions.
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath === modulePath || (existsSync(invokedPath) && realpathSync(invokedPath) === modulePath)) {
  void run().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
