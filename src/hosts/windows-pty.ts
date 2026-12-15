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
