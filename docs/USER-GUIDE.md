# LoopForge Adapter user guide

The adapter wraps local Claude Code and enforces the invocation boundary
returned by LoopForge. LoopForge owns durable facts and current round input;
the agent owns judgment and actions. The adapter owns lifecycle and transport,
without a learned profile or independent history store.

## Prerequisites and installation

Use Node.js >=18, an interactive terminal, a complete local Claude Code
>=2.1.323 installation and a separately installed or built LoopForge runtime.
Use LoopForge 4.2.0 with the `host_control_v3` control protocol. Windows testing used
Claude Code 2.1.353 and 2.1.358, Node.js 24.16.0 and a local scripted provider.
Run `npm ci` on each platform for native PTY support. Check the Node.js
requirement of your Claude installer. Linux and macOS need separate validation.

On Linux, send SIGTERM to the adapter CLI itself to request a pause
(exit 143 on successful pause). Allow time for LoopForge to respond.
The adapter waits for the Claude PTY process group to exit and escalates
to SIGKILL after 1.5 seconds. Separately detached groups are outside this
check. Use an init process in containers to reap orphaned children.
Long Unix socket paths fall back to short random paths under `/tmp`.

Run `claude` directly in the target workspace first to complete authentication,
provider setup and trust. Provider environment is inherited. DeepSeek users
should follow its [official integration guide](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code).
The adapter does not load `.env` automatically or maintain a provider-key
store. Keep real credentials out of committed examples and MCP files.

Build the [core](https://github.com/kyrielrving11/LoopForge#install-and-connect) and adapter in sibling
directories. Skip either clone command for a checkout you already have.
Check that the core reports 4.2.0. Use one PowerShell window.

```powershell
git clone https://github.com/kyrielrving11/LoopForge.git
git clone https://github.com/kyrielrving11/LoopForgeAdapter.git
Set-Location LoopForge/loopforge
npm ci
npm run build
$Core = (Resolve-Path ./dist/cli.js).Path
node $Core --version
Set-Location ../../LoopForgeAdapter
npm ci
npm run build
$Adapter = (Resolve-Path ./dist/src/cli.js).Path
node $Adapter help
```

Replace the path with an existing project. Review the doctor report
before starting. The last line runs a real Claude session using the
configured provider. Stop after `doctor` for an installation check.

```powershell
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
node $Adapter start --workspace $Project --loopforge-cli $Core --task "Fix duplicate imports" --criterion "Both import paths keep one row per ID" --constraint "Preserve the public API"
```

`init` installs the optional Forge skill under `~/.claude/skills/forge/`
and creates a missing workspace policy. Back up local changes before using
`--force` to refresh a stale skill. Existing policies are preserved. Skip
manual registration in the printed init example and omit LoopForge from
`--mcp-config`. The adapter supplies its own connection. The other start
commands below are alternatives. Restore these path variables in a new shell.

In the adapter checkout, `npm test` builds before running tests. The build
cleans old `dist` output. If npm blocks dependency install scripts, allow
`node-pty` installation under your local npm policy. Its native PTY component
must be available. Windows uses ConPTY.

After building, optionally run `npm install -g .` to install the
`loopforge-adapter` command. Without global installation, use
`node dist/src/cli.js` from this checkout instead. This guide does not assume
that the adapter has been published on npm.

## Start, pause and resume

Use `--unattended` with `start` or `resume` to ignore stdin and disable
operator requests, even under a terminal. If the main agent stops with a round open, the adapter waits for
tracked tools, subagents and background jobs to finish. New main-agent work,
new input or a handoff invalidates the old Stop. An unfinished, current turn
is paused with exit code 1. The same pause rule applies without a TTY. The
adapter never submits or sends a continuation on the agent's behalf.
Missing host completion events can leave a run waiting.

For an independent time limit, add `--timeout-seconds 1800`.
The optional budget begins at first confirmed prompt delivery and spans all
rounds and Claude sessions for that command. At expiry the CLI requests a
pause after any in-flight submission or handoff. A successful timeout pause
returns 124. A failed pause returns 1. Startup and cleanup can add wall time.
Specify a new budget on resume. Pausing preserves existing file edits.

If you see `Claude denied`, check workspace permissions. Some denials can
only be confirmed at the next submission. The adapter does not grant access
or retry writes.

When LoopForge is installed:

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --task "Implement the requested change" --claude-runtime reuse
```

For a separate LoopForge source checkout, supply its built entrypoint:

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --loopforge-cli "C:\work\LoopForge\loopforge\dist\cli.js" --task "Implement the requested change" --claude-runtime reuse
```

Claude and LoopForge MCP share the existing workspace across context changes.
The agent reads the current prompt and uses the live MCP tool schemas for
field meanings when submitting its evaluation. The adapter manages startup
and resume. It binds reads to the current loop and writes to the work version
at admission. Save a checkpoint with `{}`. Answer the pending question with
`operation="respond"` and `response` only.

Record the printed `LoopForge loop: <id>`. Ctrl+C requests host shutdown and a
LoopForge pause. Check the returned pause result before resuming in the
same workspace.

A native `Stop` or `StopFailure` means a Claude turn ended, not that the
LoopForge round completed. If the round remains open, an interactive terminal
shows a diagnostic and lets you continue. Without an interactive terminal,
the CLI stops the host, requests a LoopForge pause and returns exit code 1.
It never invents a continuation, submission or round advance. Claude still
owns API retry timing; `StopFailure` arrives after those retries end.

```powershell
Set-Location $Project
$LoopId = Read-Host "LoopForge loop ID"
node $Core inspect $LoopId --json
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId
```

Supply the same `--loopforge-cli`, `--mcp-config` and `--capability-file` options again if required.
Use the LoopForge ID for the durable task. The Claude session ID identifies
a particular transcript. For transcript resume, add `--claude-session-id ID`
to the command above and omit `--invocation-lost`. Run only one resume path.
With no transcript ID the CLI defaults to `invocationLost: true`, allowing
LoopForge to rebuild the current work. With a transcript ID, the adapter runs
`claude --resume ID` and sends `invocationLost: false`. This is accepted only
for `same_invocation` or `same_round_retry` prompts. If the session is gone,
use the default cold recovery. LoopForge still decides whether its loop is
resumable; do not edit the Vault or manufacture another round to bypass that
decision.

If a host cannot accept a held prompt, the adapter reports the delivery
failure and the loop ID. With a core advertising the optional
`loopforge_pause.submissionHandle` guard, it requests a pause of that exact
idle transaction. A newer revision, a busy session or a lost lease prevents
the pause. If the adapter reports an unconfirmed pause, inspect the loop
before retrying. Older cores receive no automatic pause request. For a
fresh prompt refused with a transcript ID, retry without `--claude-session-id`.

### Answer a saved question

In a live session, reply in the conversation. If the process exited, an
ordinary resume reports the waiting request ID, round and attempt and exits with code 1 before
Claude starts. In the project, review the matching question in
`node $Core inspect $LoopId --round N --json` with the waiting round number.
Store only the request ID and the actual answer in a UTF-8 JSON file outside
the project. The Vault retains the reply. Keep secrets out of it.

```json
{"requestId":"oa-<saved-id>","response":"Use the signed release."}
```

```powershell
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId --answer-file "C:\operator\answer.json"
```

This resumes the same attempt in a clean conversation. The ID must match
an open question. Omit `--claude-session-id`, JSON input flags and
`--current-user-instruction`. A relay cannot answer a saved question.
If delivery is uncertain, inspect the saved round before retrying. When an
answer was already recorded, use ordinary resume. `--unattended` still
prevents new operator requests.

### Which operation fits the situation?

| Situation | Action |
| --- | --- |
| Claude compressed the conversation | Read back the same held work. Keep the current attempt and session. |
| A new conversation is useful | Commit progress with `continue` and `next_context="fresh_invocation"`. |
| A coherent result is ready, with more work ahead | Submit `continue` and choose `next_context` for the successor. |
| A person can supply missing information | Use `loopforge_operator_assist` if available for a temporary wait. A `blocked` decision ends the loop. |
| A submission reply was lost | Check the session receipt, history and external state before repeating actions. |

### Work tools

Use `loopforge_status` for reads, `loopforge_next` for a submission,
`loopforge_dream` for memory during the held round and `loopforge_checkpoint`
for a savepoint. History reports use `view="history"`. Add `select="timeline"`
to include rollbacks. Under supervision, the adapter owns lifecycle calls.
Standalone MCP also supports the `audit` and `explain` diagnostic views.

In `loopforge_next`, put `decision` and any round edits inside `evaluation`.
For rollback, place `recovery` at the top level in place of `evaluation`.
Send a new `currentUserInstruction` alone to refresh the current round
before deciding whether to stop. A hosted call pairing it with `complete`
or `blocked` is refused because the retiring conversation would miss the
input receipt.

### Trusted opening requests

A controlled embedding can pass a separate original to the TypeScript supervisor.
The immutable task and this first request are stored together before a host starts.
Supply only issuer-approved fields. The first relation must be `new`.

```ts
await supervisor.start({ loopId, task: "Edit the newsletter." }, {
  sourceKey: { source: "editor", messageId: "draft-a", revision: "1" },
  requestId: "a", original: "Check the headline.", relation: { kind: "new" },
})
```

Omit the second argument for a plain task. The CLI and model tools cannot
assert trusted identity. Enable `trustedRequests: true` for later ordered
`receiveRequest` calls and real reply receipts. A round can accept multiple
requests. Reusing an ID for different content is an error.

For a waiting fresh round use `resume({ loopId, invocationLost: false }, { round, request })`.
This initializes an empty round before host activation. A failed delivery
can be retried with the same original in that round. An earlier receipt,
another original or a mismatched round cannot authorize delivery. If the
first launch was interrupted after storage, resume the existing loop.

A scheduler may return true from `pauseBeforeSuccessor(round)` to stop the
worker after a committed fresh successor. Verify `pausedAtSuccessor` before
assigning another worker. This does not constrain the model's decisions.
Ordinary same-conversation turns and rollback operate independently.

Only the issuer controls scope, focus and inactivity. A new round cannot
retire a restriction. Use UTF-16 offsets into the unmodified original.
Check `view="inputs", select="directory"` for the recorded positions and
read originals with local refs. Use `view="help"` for syntax or pass a topic
alone, such as `{"topic":"opening"}`, for a complete hosted example.

History comparisons preserve provider labels separately from machine facts.
Ordinary Claude tools cannot issue trusted observation records. The adapter
audits selectors without copying references, sample contents or query text.

## Choose a runtime mode

| Mode | Behavior |
| --- | --- |
| `restart` (default) | Confirm old host exit, then start a new Claude process and session |
| `reuse` | Confirm native `/clear` through old-session end and new-session start hooks; keep the host and ordinary MCP connections |

A failed clear falls back to restart only after confirmed exit. Missing exit
confirmation blocks further delivery. An external MCP server can still
disconnect or reset itself; reuse does not guarantee its availability.

Both modes also wait for the current session's `UserPromptSubmit` hook to
confirm the exact prompt digest before declaring readiness or permitting
tools. Whitespace and newlines are not normalized. A missing or different
receipt blocks execution. Reuse can fall back to a confirmed host restart.
The adapter compares the hook digest with the pending digest in memory. The core persists the operation,
generation, instance and prompt hash in session control for reconciliation.
Hook confirmation only establishes which input reached the host.

On Windows, the adapter measures the escaped PTY command line. If adding
the prompt exceeds the process limit, it starts Claude without that argument,
waits for the session and configured bridge, then submits the full text by
bracketed paste. The same digest check applies. Oversized launch options,
embedded paste delimiters and altered text fail delivery. The adapter does
not trim memory or constraints to fit the command line.

`same_invocation` (L1) and `same_round_retry` (L0) return through the
`loopforge_next` MCP result to the current Claude session. The adapter keeps
that invocation and the MCP server running; it does not clear the transcript
or call `invocationLost`. `fresh_invocation` (L2) withholds the old result and
starts a clean Claude session. In `reuse` mode, `/clear` creates that session
inside the same PTY. A full Dream, an operator answer or an instruction-only
`next` can retain the original L2 label. The adapter verifies the operation
and the held round, then refreshes the current prompt in place. Once the
answer is published the host clears the pending question. Check session
records before replying again. Each accepted `currentUserInstruction` is
a separate input even if the text repeats. Omit it on an ordinary resume.

| Result | Next action |
| --- | --- |
| `submission_handle_mismatch` | Inspect `view="current"` for changes before deciding whether the action still applies. |
| `assistance_pending` | Check `pendingOperatorRequest.status` in `view="session"`. For `awaiting_operator`, ask the recorded question and relay the actual answer with `operation="respond"`. For `answered_prompt_pending`, resume through the host. Defer other writes. |
| Unconfirmed operator question or answer | The host retires. Inspect the saved round before [resuming](#answer-a-saved-question). Never resend a recorded answer. |
| `submission_receipt.disposition="rejected"` | Read `{"select":"details"}` and repair this round. Earlier Dreams survive. The rejected evaluation and patch do not commit. |
| `outcome_unknown` or a lost reply | Compare `last_submission` in `view="session"` with `view="history"` and external receipts. The last commit may predate this attempt. |
| `stalled` | The current host retires. Inspect saved work, protect any intervening changes, then resume by the same loop ID. A pending rollback continues on resume. Do not submit it again. |

Use `loopforge_status({})` for the current index. Hosted Dream takes
`memory_patch` and optional `delivery`. An upsert needs only text for a new note.
Use the returned ID to edit it or mark it with `revisit: [{id, op: "mark"}]`. The host binds the
held version at admission and refuses a queued write if that version changes.
An applied MCP Dream defaults to a short receipt. The host adopts the new handle privately.
A `no_effect` result keeps the same handle without a prompt or delivery mode.
Use `delivery="full"` for an explicit refresh. Inspect the actual result because the core
can fall back to full delivery. After compaction the adapter requests one private read.
LoopForge checks the live version and owner against saved work and compiles
the notice from the same index as `view="current"`.
Ordinary work gets one line. Continue directly or look up details if needed. Use
`select="task"` to review acceptance and constraints, `select="focus"` to locate
updates and `select="details"` for the full read-only work snapshot.
Use `select="handoff"` for the direct predecessor's report when available.
To pin a read, use the `snapshotRef` returned with `select="focus"`.
To check exact whitespace, use `incoming.localRef` from the intake receipt
or check the receipt order in `{"view":"inputs","select":"directory"}`.
Several inputs can share an origin. Substitute the exact reference in
`{"view":"inputs","select":"read","refs":["<localRef>"]}`.
Keep the query unchanged and pass `cursor=nextCursor` while present. Join
each row's `fragment.json` strings in offset order through `fragment.final=true`,
then parse once. On `cursor_expired` discard partial rows, refresh any snapshot
and start the query again. Use `{"section":"revisit"}` to read marked entries.
Check withdrawn or unresolved inputs before acting. A mismatch stops recovery.
Compression keeps the current invocation, round and attempt.

A fresh session may still represent the same logical
round. LoopForge decides these boundaries. Host reuse preserves services and skill availability, not prior dialogue, tool outputs, expanded
skill bodies, implicit habits or guaranteed provider KV/prefix cache hits.
Explicitly selected reference text can be supplied separately as described below.

Use `--terminal-input` to send the initial prompt through the terminal
after the handshake. The same delivery confirmation is required.

Pass `--lifecycle-log FILE` to append JSON Lines lifecycle audit events. They include submitted `next_context`, returned prompt mode/level/hash/
size, native session hash changes, actual `--resume` use and the `invocationLost`
decision. Prompt and evaluation bodies are omitted.

Keep the log outside the workspace in an operator-only location. Each CLI
process assigns a run ID, sequence number and monotonic elapsed time at
observation. Startup can buffer host events. An append failure disables logging
with one warning. Treat gaps as missing observations.

| Event or audit action | Interpretation |
|---|---|
| `compaction` | Native PostCompact with auto, manual or unknown trigger. Auto can include idle compaction. |
| `compact` | SessionStart recovery observed, prepared or blocked. Pair by session hash and sequence. Prepared only means the hook response was built. |
| `tool_call` and `tool_result` | Pair by call number. Origin agent identifies the agent entry point. Origin compact identifies a private `loopforge/host` read. Only enumerated selectors, flags, timings and text byte counts are recorded. Agent bytes count response text prepared for the model. A reply withheld on handoff or stop counts as zero. |
| `handoff_result` and `next_result` | Confirmed controlled handoff and actual opening digest versus next routing. A single transition may produce both. |
| `turn_waiting`, `turn_ended`, `pause_result` | Outstanding work, actionable turn end and pause outcome. An unconfirmed work identity prevents a clean-drain inference. |

Count recovery attempts separately from native compactions. Missing trigger
events leave the cause unknown. A response does not establish that the model
used the information or completed the task.

## Fixed capability references

For a small set of skill/tool instructions needed throughout a run, explicitly
select the original UTF-8 documents. This is optional and disabled by default:

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --task "Implement the requested change" --claude-runtime reuse --capability-file "C:\skills\review\SKILL.md" --capability-file "C:\tools\usage.md"
```

`--capability-file` is repeatable and works with start, resume and exact JSON
input. Relative paths resolve from the adapter launch directory, not from
`--workspace`. Documents retain their input order; paths resolving to the same
source are included once. Choose static capability instructions, not previous
task reports, tool outputs or a competing task plan. Unselected skills remain
available through ordinary native skill loading.

The adapter validates nonempty UTF-8 text and supplies the full original text,
source paths and content hashes through Claude's native
[`--append-system-prompt-file`](https://code.claude.com/docs/en/cli-reference).
The complete rendered background, including labels, must fit within 64 KiB;
invalid, missing or oversized sources fail instead of being skipped or
truncated. A temporary derived file is removed after confirmed shutdown;
the originals are never modified and there is no adapter memory store.

At each `fresh_invocation`, the adapter rereads source fingerprints. Unchanged
sources permit ordinary `/clear` reuse. A changed or unreadable source requires
confirmed old-host exit; a new host captures the current originals. If sources
remain invalid, no next invocation starts. Edits do not alter an invocation
already in progress or cause the adapter to invent a round boundary.

Native acceptance checks both modes: the first model request after a fresh
boundary already contains the selected full text, while previous prompt,
dynamic LoopForge metadata and dynamic tool results are absent. The controlled fixture needs
no Skill/Read call to recover those references. A real model may still choose
to read them. Preloading a `SKILL.md` is reference access, not native skill
activation: permissions, hooks, supporting files and explicit invocations
still follow Claude's live interfaces. Relative references inside a document
are not rewritten, and live MCP/tool schemas remain authoritative.

The reference still occupies model context on every fresh conversation. A
stable background does not prove a provider cache hit, retained understanding,
token savings or better task performance. These need separate measurements;
the adapter does not preserve previous dialogue or learn implicit habits.

## Ordinary MCP servers

Pass an explicit Claude MCP file with `--mcp-config`. For example, replace
the server path below with a real MCP entrypoint:

```json
{
  "mcpServers": {
    "my-tools": {
      "command": "node",
      "args": ["C:/tools/my-mcp-server/dist/index.js"]
    }
  }
}
```

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --task "Implement the requested change" --mcp-config "C:\work\mcp.json" --claude-runtime reuse
```

The adapter adds its private LoopForge bridge to a temporary copy. It does
not edit the original or require separate LoopForge registration in Claude.
The name `loopforge-adapter` is reserved. Existing user/project/plugin MCP
registrations are not imported automatically. Relative script paths are not
rebased; use absolute paths where needed.

## Skills, settings and scope

Immediate skill directories under the user Claude config and workspace
`.claude/skills` roots are linked as `loopforge-static:<skill-name>`.
Workspace names take precedence. Enabled plugin skills in the conventional
local cache retain `<plugin>:<skill-name>` names. The original plugin's
top-level hooks, MCP servers, custom agents and runtime code are not activated.
The agent still chooses which skills to invoke.

Plugin discovery uses the conventional cache layout and reverse string order
of cached version directories, not the installed-plugin registry. It does
not reproduce ancestor/nested skill discovery, arbitrary plugin locations or
custom agents. Original skill frontmatter and supporting files remain
available; explicit skill behavior is not sanitized.

Operational environment, model, permission, sandbox and credential-helper
settings are imported. Source settings hooks, auto-memory and output styles are
excluded. Same-invocation continuations keep their native conversation
history. Claude's native background tasks, workflows and subagents remain
available. Tracked work must finish before LoopForge submission or session
handoff. If the adapter blocks a submission, its message identifies pending
tools, subagents, background tasks or missing execution identity. No evaluation
has reached LoopForge at that point. A failed task-control call leaves the
target task tracked. Child Agents cannot call LoopForge governance tools. `CronCreate`
remains unavailable because the adapter cannot observe when scheduled work is
retired.

Clean context is a new conversation, not an empty workspace or OS sandbox.
Static `CLAUDE.md`, skills and files can remain available. Deliberate reads of
old files, external services' own memories, detached processes and remote
jobs fall outside this guarantee. Detected managed settings are rejected;
other enterprise policies are not certified. See the complete
[host integration boundary](./HOST-INTEGRATION.md).

## CLI reference

Use `loopforge-adapter help` or root `--help`. `start --help` is not supported.

| Flag | Purpose |
| --- | --- |
| `--workspace DIR` | Target workspace; defaults to cwd |
| `--claude-runtime restart\|reuse` | Host mode; defaults to restart |
| `--timeout-seconds N` | Optional pause timer starting at first confirmed delivery. Disabled by default. |
| `--claude-session-id ID` | Resume an existing Claude transcript with `resume` |
| `--answer-file FILE` | Cold resume with `--loop-id` and one [saved question](#answer-a-saved-question) |
| `--unattended` | Disable stdin forwarding and new operator requests |
| `--terminal-input` | Send the opening through the terminal. Automatic for an answer file |
| `--lifecycle-log FILE` | Append lifecycle metadata in JSON Lines format |
| `--mcp-config FILE` | Explicit ordinary MCP configuration |
| `--capability-file FILE` | Repeatable original UTF-8 capability references; 64 KiB total rendered limit |
| `--loopforge-cli FILE` | Built LoopForge `dist/cli.js` entrypoint |
| `--loopforge-command COMMAND`, `--loopforge-arg ARG` | Custom command and repeatable prefix arguments; use instead of the CLI entrypoint option |
| `--input-json JSON`, `--input-file FILE` | Start or resume JSON object. Choose one. Cold resume is the default |
| `--task TEXT` | Convenience start input |
| `--loop-id ID` | Convenience start/resume input |
| `--constraint TEXT`, `--criterion TEXT` | Repeatable convenience start inputs |
| `--invocation-lost`, `--current-user-instruction TEXT` | Resume inputs. The latter is an unverified relay and cannot grant authority. |

Exact JSON input cannot be combined with convenience inputs. Host, workspace,
MCP and LoopForge process options remain available. For complex input, create
a JSON file. The 4.2.0 start fields are `task`, `loopId`, `constraints`,
`criteria` and `criterionBindings`. Put any plan instructions in the task
or point to a file the agent should read. For example, save the following
as `C:\work\start.json`.

```json
{"task":"Read plan.md and fix both import paths","criteria":["No duplicate IDs"],"constraints":["Keep the public API"]}
```

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --input-file "C:\work\start.json"
```

## Verification and troubleshooting

Follow [contribution and release checks](./RELEASE-CHECKLIST.md) for unit,
real LoopForge MCP and opt-in native Claude acceptance tests. Native tests use
a local scripted API without live provider keys. They test the integration
boundary rather than the model's ability to complete a task.

`Automatic boundary mode is unavailable` means a required host capability is
missing. Check Claude version, complete installation, native PTY availability
and compiled adapter files. Use `--loopforge-cli` for `LoopForge was not found`.
Managed or bare/safe-mode errors require a supported environment, not ignored
diagnostics.

A session confirmation timeout or unconfirmed exit is a failure even if the
terminal looks cleared. Inspect host diagnostics, then recover through
LoopForge. On Windows, `node-pty` may print `AttachConsole failed` during
teardown; it has occurred with confirmed host exits and passing tests.
Missing exit confirmation still blocks continuation.

`Claude submitted prompt does not match` or a prompt delivery confirmation
timeout means the pending LoopForge input was not confirmed. Do not continue
in that session or manually trim the prompt to bypass it; use the supported
restart/recovery path. The same-round retry delivery remains ordinary MCP
tool-result forwarding and is not covered by the startup prompt receipt.
