import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** Native clients can briefly retain file handles after a confirmed PTY exit. */
export function nativeWorkspace(prefix: string) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(path.join(parent, prefix));
  return {
    root,
    async cleanup() {
      const target = realpathSync(root);
      assert.equal(path.dirname(target), parent);
      assert.equal(target, root);
      // Retry transient Windows locks. A persistent error still fails the test.
      await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    },
  };
}
