import { setTimeout as delay } from "node:timers/promises";

// forkpty creates a new session whose first process is its group leader.
// The leader's PTY exit alone does not confirm that its children exited.
export async function stopLinuxProcessGroup(pid: number): Promise<void> {
  // Negative -1 and zero have special kill(2) semantics.
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) {
    throw new Error("Invalid Claude PTY process group");
  }
  function signal(value: 0 | "SIGTERM" | "SIGKILL"): boolean {
    try {
      process.kill(-pid, value);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  for (const action of ["SIGTERM", "SIGKILL"] as const) {
    if (!signal(action)) return;
    const deadline = performance.now() + (action === "SIGTERM" ? 1500 : 2000);
    do {
      await delay(50);
      if (!signal(0)) return;
    } while (performance.now() < deadline);
  }
  throw new Error("Claude process group termination could not be confirmed");
}
