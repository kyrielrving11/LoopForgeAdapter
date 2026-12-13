import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

/** Keep the full random suffix. Unix socket limits count bytes, not characters. */
export function localEndpoint(kind: "adapter" | "claude", platform = process.platform, tmp = os.tmpdir()): string {
  const name = `loopforge-${kind}-${randomUUID()}`;
  if (platform === "win32") return `\\\\.\\pipe\\${name}`;
  const socket = name + ".sock";
  const candidate = path.posix.resolve(tmp, socket);
  // Reserve the terminating NUL in sockaddr_un.sun_path (108 Linux, 104 macOS).
  return Buffer.byteLength(candidate) < (platform === "linux" ? 108 : 104)
    ? candidate : path.posix.join("/tmp", socket);
}
