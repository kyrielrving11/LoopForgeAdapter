import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { childEnvironment } from "../src/child-environment.js";
import { parseCli, runAdapter } from "../src/cli.js";

function workspace(run: (directory: string) => void): void {
  const directory = mkdtempSync(path.join(os.tmpdir(), "loopforge-adapter-cli-"));
  mkdirSync(path.join(directory, "project"));
  try { run(path.join(directory, "project")); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

test("unattended is an explicit launch mode independent of the task input", async () => {
  for (const args of [["start", "--task", "task"], ["resume", "--loop-id", "id"]]) {
    const base = parseCli(args);
    const pending = parseCli([...args, "--unattended"]);
    assert.ok(base !== "help");
    assert.equal(base.unattended, false);
    assert.deepEqual(pending, { ...base, unattended: true });
    for (const parsed of [base, pending]) {
      const inspected = new Error("inspected before spawn");
      await assert.rejects(runAdapter(parsed, options => {
        assert.equal(options.operatorAvailable, !parsed.unattended && process.stdin.readable);
        throw inspected;
      }), error => error === inspected);
    }
  }
});

test("run timeout stays local to the adapter and fits a Node timer", () => workspace((directory) => {
  for (const command of ["start", "resume"]) {
    const args = [command, "--workspace", directory, ...(command === "start" ? ["--task", "job"] : ["--loop-id", "id"])];
    const base = parseCli(args);
    const timed = parseCli([...args, "--timeout-seconds", "120"]);
    assert.ok(base !== "help" && timed !== "help");
    assert.equal(base.timeoutSeconds, undefined);
    assert.equal(timed.timeoutSeconds, 120);
    assert.deepEqual(timed.input, base.input);
    for (const invalid of ["0", "-1", "2.5", "1e3", "2147484"]) {
      assert.throws(() => parseCli([...args, "--timeout-seconds", invalid]), /timeout-seconds/);
    }
  }
}));

test("CLI builds start input without reinterpreting LoopForge fields", () => workspace((directory) => {
  const parsed = parseCli([
    "start",
    "--workspace", directory,
    "--task", "ship the change",
    "--constraint", "keep the public API",
    "--criterion", "the check passes",
  ], "linux");
  assert.notEqual(parsed, "help");
  if (parsed === "help") return;
  assert.equal(parsed.command, "start");
  assert.deepEqual(parsed.input, {
    task: "ship the change",
    constraints: ["keep the public API"],
    criteria: ["the check passes"],
  });
  assert.deepEqual(parsed.loopforgeArgs, []);
  assert.equal(parsed.loopforgeCommand, "loopforge");
}));

test("CLI rejects the unsupported plan source before starting the host", () => {
  assert.throws(() => parseCli(["start", "--task", "ship", "--plan-source", "plan.md"]),
    /Unknown option: --plan-source/);
});

test("CLI preserves exact resume JSON and custom LoopForge entrypoint", () => workspace((directory) => {
  const parsed = parseCli([
    "resume",
    "--workspace", directory,
    "--loopforge-cli", path.join(directory, "loopforge-cli.js"),
    "--input-json", '{"loopId":"loop-1","invocationLost":false}',
  ], "win32");
  assert.notEqual(parsed, "help");
  if (parsed === "help") return;
  assert.equal(parsed.command, "resume");
  assert.deepEqual(parsed.input, { loopId: "loop-1", invocationLost: false });
  assert.equal(parsed.loopforgeCommand, process.execPath);
  assert.deepEqual(parsed.loopforgeArgs, [path.join(directory, "loopforge-cli.js")]);
}));

test("CLI rejects ambiguous exact and convenience input", () => workspace((directory) => {
  assert.throws(() => parseCli([
    "start", "--workspace", directory, "--input-json", '{"task":"x"}', "--task", "y",
  ], "linux"), /Do not combine/);
}));

test("CLI keeps host reuse selection outside LoopForge invocation input", () => workspace((directory) => {
  const parsed = parseCli(["start", "--workspace", directory, "--task", "x", "--claude-runtime", "reuse"]);
  assert.notEqual(parsed, "help");
  if (parsed === "help") return;
  assert.equal(parsed.claudeRuntime, "reuse");
  assert.deepEqual(parsed.input, { task: "x" });
  assert.throws(() => parseCli(["start", "--task", "x", "--claude-runtime", "unknown"]), /must be restart or reuse/);
}));

test("CLI can resume a native Claude session without declaring it lost", () => workspace((directory) => {
  const parsed = parseCli(["resume", "--workspace", directory, "--loop-id", "loop-1", "--claude-session-id", "claude-1"]);
  assert.notEqual(parsed, "help");
  if (parsed === "help") return;
  assert.equal(parsed.claudeSessionId, "claude-1");
  assert.deepEqual(parsed.input, { loopId: "loop-1" });
}));

test("CLI rejects a lost invocation declaration when a Claude transcript is being resumed", () => workspace((directory) => {
  assert.throws(() => parseCli(["resume", "--workspace", directory, "--loop-id", "loop-1", "--claude-session-id", "claude-1", "--invocation-lost"]), /cannot be combined/);
  assert.throws(() => parseCli(["resume", "--workspace", directory, "--loop-id", "loop-1", "--claude-session-id", " "]), /must not be empty/);
}));

test("CLI keeps ordered capability files outside exact and convenience LoopForge inputs", () => workspace((directory) => {
  for (const input of [["--task", "x"], ["--input-json", '{"task":"x"}']]) {
    const parsed = parseCli(["start", "--workspace", directory, ...input,
      "--capability-file", "reference.md", "--capability-file", path.join(directory, "SKILL.md")]);
    assert.notEqual(parsed, "help");
    if (parsed === "help") return;
    assert.deepEqual(parsed.capabilityFiles, [path.resolve("reference.md"), path.join(directory, "SKILL.md")]);
    assert.deepEqual(parsed.input, { task: "x" });
  }
  assert.throws(() => parseCli(["start", "--task", "x", "--capability-file"]), /requires a value/);
}));

test("logging and terminal transport are explicit launch options, never work input", () => {
  const args = ["start", "--task", "Read the brief"];
  const base = parseCli(args), configured = parseCli([...args, "--lifecycle-log", "events.jsonl", "--terminal-input"]);
  assert.ok(base !== "help" && configured !== "help");
  assert.equal(base.lifecycleLog, undefined);
  assert.equal(base.terminalInput, false);
  assert.deepEqual(configured, { ...base, lifecycleLog: path.resolve("events.jsonl"), terminalInput: true });
  assert.throws(() => parseCli([...args, "--lifecycle-log", " "]), /requires a file/);
  assert.throws(() => parseCli([...args, "--stage", "2"]), /Unknown option/);
});

test("children only receive their own control credentials and core diagnostics", () => {
  const original = { LOOPFORGE_HOST_CHANNEL: "old", LoopForge_ADAPTER_CONTROL_TOKEN: "old",
    LOOPFORGE_MCP_TRACE: "trace", LOOPFORGE_LOG: "1", LOOPFORGE_EXPERIMENT_TERMINAL_INPUT: "1", PATH: "bin" };
  assert.deepEqual(childEnvironment({ ...original }, "host"), { PATH: "bin" });
  assert.deepEqual(childEnvironment({ ...original }, "core"), { PATH: "bin", LOOPFORGE_MCP_TRACE: "trace", LOOPFORGE_LOG: "1" });
});
