import { isContextMode, validBoundary } from "../mcp/loopforge-result.js";

/** Validate privately. Only the actual startup path changes this message. */
export function renderClaudeHostContext(metadata: Record<string, unknown>, resumed = false): string {
  if (!isContextMode(metadata.contextMode)) throw new Error("LoopForge metadata has no legal context mode");
  if (!validBoundary(metadata)) throw new Error("LoopForge metadata has an invalid context reason or level");
  return (resumed ? "LoopForge resumed this conversation." : "LoopForge started a new conversation.") +
    " The workspace continues. Follow the current prompt and live MCP schema.";
}
