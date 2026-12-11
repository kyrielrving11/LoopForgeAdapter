import { createReadStream } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { ClaudeRawHookInput } from "./claude-hook-input.js";

/** dontAsk may omit PermissionDenied. Verify the host decision before releasing
 * a Bash owner. A tool's own output, even if it quotes a denial, is insufficient. */
export async function confirmedBashDenials(raw: ClaudeRawHookInput, pendingIds: string[]): Promise<string[]> {
  const ids = new Set(pendingIds);
  if (!ids.size || typeof raw.transcript_path !== "string" ||
      path.basename(raw.transcript_path) !== raw.session_id + ".jsonl") return [];
  const confirmed: string[] = [];
  const stream = createReadStream(raw.transcript_path, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.includes('"toolDenialKind"')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.sessionId !== raw.session_id || row.type !== "user" ||
          row.toolDenialKind !== "permission-rule" || row.permissionDecision?.decision !== "reject" ||
          row.permissionDecision?.reasonCode !== "mode:dontAsk" || !Array.isArray(row.message?.content)) continue;
      for (const block of row.message.content) {
        if (block?.type === "tool_result" && block.is_error === true && ids.delete(block.tool_use_id)) {
          confirmed.push(block.tool_use_id);
        }
      }
      if (!ids.size) break;
    }
  } catch { /* Missing or unreadable host evidence keeps the boundary closed. */ }
  finally { stream.destroy(); }
  return confirmed;
}
