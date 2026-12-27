import type { PtyProcess } from "./claude.js";

// CreateProcessW accepts 32,767 UTF-16 code units including the terminating NUL.
const MAX_COMMAND_UNITS = 32_766;

/** Count node-pty's argsToCommandLine escaping without building a second copy. */
function argumentUnits(value: string): number {
  const quoted = value === "" || (value.length > 1 && /[ \t]/.test(value) &&
    !(value.startsWith('"') && value.endsWith('"')));
  let units = value.length + (quoted ? 2 : 0);
  let slashes = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\") {
      slashes++;
    } else {
      // A literal quote escapes itself and doubles the preceding backslashes.
      if (value[i] === '"') units += slashes + 1;
      slashes = 0;
    }
  }
  return units + (quoted ? slashes : 0);
}

export function windowsPtyNeedsPaste(executable: string, args: readonly string[], prompt: string): boolean {
  let units = argumentUnits(executable);
  for (const arg of args) units += 1 + argumentUnits(arg);
  if (units > MAX_COMMAND_UNITS) {
    throw new Error("Claude launch options exceed the Windows command-line limit even without the prompt");
  }
  return units + 1 + argumentUnits(prompt) > MAX_COMMAND_UNITS;
}

type ConptyProcess = PtyProcess & { _agent?: {
  _useConpty?: boolean;
  innerPid?: number;
  exitCode?: number;
  outSocket?: { destroyed: boolean };
  inSocket?: { destroy(): void };
  _conoutSocketWorker?: { dispose(): void };
} };

/** Native exit precedes the terminal exit event while output drains. This
 * prevents signaling the old PID. Replacement still needs the exit event. */
export function conptyExited(terminal: PtyProcess): boolean {
  const agent = (terminal as ConptyProcess)._agent;
  return agent?._useConpty === true && agent.innerPid === terminal.pid && Number.isInteger(agent.exitCode);
}

/** After node-pty 1.1 observes native exit, destroy() calls kill() again.
 * That forks an AttachConsole helper and can target a reused PID on timeout.
 * At this point the native process handle and output socket are already
 * closed. Release only the remaining input pipe and output worker. Keep
 * this dependency-specific check here until node-pty offers a public
 * release-only operation. Never use it to establish process termination. */
export function releaseExitedConpty(terminal: PtyProcess): boolean {
  const agent = (terminal as ConptyProcess)._agent;
  if (!conptyExited(terminal) || agent?.outSocket?.destroyed !== true ||
      typeof agent.inSocket?.destroy !== "function" || typeof agent._conoutSocketWorker?.dispose !== "function")
    return false;
  agent.inSocket.destroy();
  agent._conoutSocketWorker.dispose();
  return true;
}
