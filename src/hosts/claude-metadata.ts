import { isContextMode, validBoundary } from "../mcp/loopforge-result.js";

/**
 * Projects LoopForge transport metadata into the small host context Claude
 * may see at SessionStart. The supervisor keeps the original object for
 * routing and handle ownership; this projection is not a second protocol.
 */

export interface ClaudeHostContext {
  authority: "current_prompt_and_live_mcp_schema";
  priorConversation: "available" | "not_available";
  workspace: "continues_across_invocations";
}

/**
 * Return the fixed host context allowed into Claude's model-visible context.
 * Internal identities, boundary labels, handles, guidance and unknown
 * extension fields stay in the supervisor's transport object. The fixed shape
 * also keeps this system-context prefix stable across rounds.
 */
export function projectClaudeHostContext(metadata: Record<string, unknown>, priorConversationAvailable = false): ClaudeHostContext {
  if (!isContextMode(metadata.contextMode)) throw new Error("LoopForge metadata has no legal context mode");
  if (!validBoundary(metadata)) {
    throw new Error("LoopForge metadata has an invalid context reason or level");
  }
  return {
    authority: "current_prompt_and_live_mcp_schema",
    priorConversation: priorConversationAvailable ? "available" : "not_available",
    workspace: "continues_across_invocations",
  };
}

export function renderClaudeHostContext(metadata: Record<string, unknown>, priorConversationAvailable = false): string {
  return JSON.stringify(projectClaudeHostContext(metadata, priorConversationAvailable));
}
