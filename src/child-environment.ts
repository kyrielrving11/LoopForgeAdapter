/** Do not forward parent control endpoints, tokens or observer settings.
 * Only the core consumes the two opt-in diagnostic variables. Each transport
 * adds its own credentials after filtering. Environment keys can vary in case. */
export function childEnvironment(env: NodeJS.ProcessEnv, target: "core" | "host"): NodeJS.ProcessEnv {
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (!name.startsWith("LOOPFORGE_")) continue;
    if (target === "core" && (name === "LOOPFORGE_LOG" || name === "LOOPFORGE_MCP_TRACE")) continue;
    delete env[key];
  }
  return env;
}
