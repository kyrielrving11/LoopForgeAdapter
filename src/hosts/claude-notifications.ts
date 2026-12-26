import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ClaudeRawHookInput } from "./claude-hook-input.js";

type Launch = [job: string, tool: string];
const TERMINAL = new Set(["completed", "failed", "stopped", "killed", "cancelled", "canceled", "terminated"]);

function notification(text: unknown): Launch | undefined {
  if (Array.isArray(text) && text.length === 1 && text[0]?.type === "text") text = text[0].text;
  if (typeof text !== "string" || !text.startsWith("<task-notification>") ||
      !text.trimEnd().endsWith("</task-notification>")) return;
  // Read only the host's header. A command description or its output can
  // quote arbitrary tags and must never supply a missing field.
  const header = /^<task-notification>\s*<task-id>([\w.-]+)<\/task-id>\s*<tool-use-id>([\w.-]+)<\/tool-use-id>\s*(?:<output-file>[^<]*<\/output-file>\s*)?<status>([a-z]+)<\/status>/.exec(text);
  if (!header || !TERMINAL.has(header[3]!)) return;
  return [header[1]!, header[2]!];
}

/** Called only inside the native hook, when a live boundary requests proof.
 * Never send a transcript path, message, command, or output to the driver. */
export async function confirmedBackgroundTasks(raw: ClaudeRawHookInput, pending: Launch[]): Promise<Launch[]> {
  const file = raw.transcript_path;
  if (!pending.length || raw.agent_id || typeof file !== "string" ||
      path.basename(file) !== raw.session_id + ".jsonl" || !path.isAbsolute(file)) return [];
  const jobs = new Map(pending);
  // Positive in-flight evidence at Stop takes precedence. An absent job
  // alone is never an acknowledgement of its terminal state.
  if (Array.isArray(raw.background_tasks)) {
    for (const task of raw.background_tasks) jobs.delete(task?.id);
  }
  if (!jobs.size) return [];
  const confirmed: Launch[] = [];
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || await realpath(file) !== path.resolve(file)) return [];
    const stream = createReadStream(file, { encoding: "utf8" });
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        if (!line.includes('"task-notification"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.sessionId !== raw.session_id || row.isSidechain || row.agentId || row.agent_id ||
            typeof row.uuid !== "string" || !row.uuid) continue;
        const a = row.attachment;
        const direct = row.type === "user" && row.origin?.kind === "task-notification" && row.message?.role === "user";
        const queued = row.type === "attachment" && a?.type === "queued_command" &&
          a.origin?.kind === "task-notification" && a.commandMode === "task-notification";
        if (!direct && !queued) continue;
        const launch = notification(direct ? row.message.content : a.prompt);
        if (!launch || jobs.get(launch[0]) !== launch[1]) continue;
        confirmed.push(launch);
        jobs.delete(launch[0]);
        if (!jobs.size) break;
      }
    } finally { stream.destroy(); }
  } catch { return []; }
  return confirmed;
}
