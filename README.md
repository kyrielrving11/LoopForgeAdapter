# LoopForge Adapter

Run LoopForge through an existing coding agent with explicit clean-context
boundaries. **Claude Code is the currently implemented host.**

[中文用户说明书](./docs/USER-GUIDE.zh-CN.md) · [English user guide](./docs/USER-GUIDE.md)

LoopForge owns durable round facts, evidence, acceptance and recovery. The
agent owns semantic judgment and workspace actions. This independent adapter
owns host lifecycle and MCP transport; it does not learn a profile or create
a second history store.

## Quick start from source

Requirements: Node.js >=18, a working local Claude Code >=2.1.323 installation,
an interactive terminal and a separately installed/built LoopForge runtime.
Use LoopForge 4.2.0 with the `host_control_v3` private control protocol. Native tests
have run with Claude Code 2.1.353 and 2.1.358 on Windows with Node.js 24.16.0 and a scripted
local provider. Install dependencies on each platform with `npm ci` because
`node-pty` uses native binaries. Check the Node.js requirement of your
Claude Code installer separately.

Build the [core](https://github.com/kyrielrving11/LoopForge#install-and-connect) and adapter in sibling
directories. If a checkout already exists, use it and skip its clone command.
Use the same PowerShell window for the following steps.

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

Run `claude` in the target workspace first to complete authentication, provider
setup and workspace trust. Provider environment variables are inherited. For
DeepSeek, use its [official Claude Code integration guide](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code).
The adapter does not automatically load `.env` files.

Replace the path below with the existing project. Check the doctor's report
before starting the task. `init` installs the optional Forge skill and creates
a missing project policy. Skip its printed MCP registration example. The
adapter owns the private LoopForge connection.

```powershell
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
node $Adapter start --workspace $Project --loopforge-cli $Core --task "Fix duplicate imports" --criterion "Both import paths keep one row per ID" --constraint "Preserve the public API"
```

Record the printed LoopForge loop ID and Claude session ID separately.
The task runs in the specified project. Keep both tool checkouts outside it.
For an existing loop, use the resume command below in place of `start`.

From the adapter checkout, `npm install -g .` makes `loopforge-adapter` available as a
command. This repository is prepared for source installation; it does not
assert that `loopforge-adapter` is published on npm.

Use matching LoopForge and adapter builds. The private connection requires
`host_control_v3` for bound tools and compact recovery. A mismatch stops
startup before Claude runs.

## Work tools

Claude uses `loopforge_status` for reads, `loopforge_next` to submit,
`loopforge_dream` with `memory_patch` and optional `delivery` to save memory in the open round and `loopforge_checkpoint`
to save the workspace. With no memory changes, an evaluation can omit
`memory_patch`. Use `view="history"` for reports and add `select="timeline"` for rollbacks.

Use `--unattended` when nobody can answer. This disables operator requests and
stdin forwarding. With a readable input channel, the interactive CLI also
offers `loopforge_operator_assist`. Embedded hosts opt in with
`operatorAvailable: true`. Standalone LoopForge retains audit and explain.
On `assistance_pending`, check `loopforge_status(view="session")`. Resolve
the existing question before submitting work or saving edits.
If the host exits during a question, the loop stays paused. Review the saved
request and [resume with an answer file](./docs/USER-GUIDE.md#answer-a-saved-question).
A pause or stall cannot trigger a terminal callback.

## Context and runtime

| Mode | Fresh invocation | Host and ordinary MCP services |
| --- | --- | --- |
| `restart` (default) | New native Claude session | Restarted after confirmed host exit |
| `reuse` | Native `/clear` with confirmed old/new session events | Kept alive when clear succeeds |

Choose reuse with `--claude-runtime reuse`. A failed clear falls back to a
confirmed host restart. `same_invocation` (L1) and `same_round_retry` (L0)
return through the MCP tool result to the same Claude session. An L2
label can also appear on a `Held update`. A full Dream, an operator answer
or an instruction-only update refreshes the active session in place.
An accepted successor requires the matching commit receipt. A checkpoint
redo requires a verified restore of the requested target. Rejection count
never forces a new session. Choose a fresh successor with `continue` and `next_context="fresh_invocation"`.
Each native compact event triggers one private read. LoopForge returns the
round, attempt, relevant notices and lookup routes. The review count points to
`view="memory"` with `section="revisit"` when applicable.
The host forwards short queries to LoopForge. Use `{"section":"revisit"}` for marks,
`{"select":"task"}` for acceptance or `{"select":"details"}` for the full read-only
work snapshot. Use `{"topic":"opening"}` for a fresh conversation example.

Startup and replacement also wait for Claude's `UserPromptSubmit` hook to
confirm the exact prompt digest. Tools stay closed until confirmation; a
missing or mismatched receipt cannot silently complete delivery. The core
stores the operation, generation, native identity and prompt digest with
held session state. The private control credential stays in memory.

For a continuation or retry in that same invocation, LoopForge can shorten
unchanged optional background. The adapter confirms the initial prompt at
activation. Later it needs a main-agent `PostToolUse` for the admitted
`loopforge_next` with both original MCP text blocks. The hook relay hashes
the pair locally. Only an activated instance with the negotiated
`native_receipt_v1` capability can forward this digest over private control.
Joined, partial or unrecognised results leave the next prompt at full length.

A compact event clears pending and confirmed receipts even with diagnostic
logging disabled. Repeated recovery reads never count as delivery. After
compaction, a new complete delivery must be observed before shortening
resumes. The agent can use `view="inputs", select="read"` with
`refs=[localRef]` and `partId` to open an `unchanged` reference.
For a pinned follow-up read, obtain `snapshotRef` from
`view="current", select="focus"`. Explain is a standalone diagnostic.

The core checks the execution owner, lease and exact saved work before
compiling recovery from the same index as `view="current"`. A pending
trusted revision blocks release. The adapter passes the verified notice
unchanged, without fetching or joining public pages. Reference material and
parts marked `inactiveBy` remain readable for review. Read current work
again after intake completes.

A trusted embedding can [supply the first original](./docs/USER-GUIDE.md#trusted-opening-requests)
with `start(args, first)` and send later requests via `receiveRequest`.
Scope, focus and inactivity are issuer declarations. Ordinary CLI messages
carry no inferred scope. The host can return a committed fresh successor to
a scheduler without fixing the number of rounds or choosing the next context.

Use `--terminal-input` to send the opening through the terminal and
`--lifecycle-log FILE` to append an operator-only diagnostic log.

The workspace and installed skill files remain available. A clean invocation
does not replay previous dialogue, tool outputs or uncommitted reasoning; an
explicit `--claude-session-id` resume keeps that native transcript. Round facts
come from LoopForge's current prompt and live schemas. The adapter keeps structured
metadata for routing but exposes only a fixed host-boundary note to the model;
the initial note excludes handles, IDs and dynamic round metadata.
After compaction the host forwards a verified position, optional lookup and relevant cautions. Host reuse
does not preserve implicit model habits or guarantee KV/prefix cache hits.

For selected static skill/tool documentation, repeat `--capability-file FILE`.
Claude receives the original text as fixed system background in each fresh
conversation. Sources stay authoritative; edited sources trigger a confirmed
host restart at the next fresh boundary, even in reuse mode. This optional
preload is limited to 64 KiB total, consumes context and does not activate a
skill or retain previous tool results. See the [capability guide](./docs/USER-GUIDE.md#fixed-capability-references).

Record the printed `LoopForge loop: <id>`. Press Ctrl+C to request a pause;
resume later with:

```powershell
$LoopId = Read-Host "LoopForge loop ID"
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId
```

The default resume declares a lost conversation. To reconnect a still-available
Claude transcript, add `--claude-session-id ID` instead of declaring loss.
A fresh boundary refuses an old transcript. In a new shell restore the absolute
paths in `$Core`, `$Adapter` and `$Project`. Repeat any MCP and capability
options used at startup. Run `node $Core inspect $LoopId --json` in the project
to check a paused or uncertain result before repeating work.

Add `--loopforge-cli` again if LoopForge is not installed. Ordinary MCP servers
require an explicit `--mcp-config FILE`; the adapter supplies its own private
LoopForge bridge. User/project settings hooks, automatic memory and original
plugin runtime code are excluded. Static user, workspace and conventional
cached plugin skills are exposed through source links. Background execution
is restricted, and tools/subagents must finish before submission.

See the [user guide](./docs/USER-GUIDE.md) and
[host integration boundary](./docs/HOST-INTEGRATION.md) for exact settings,
skill discovery and containment limits. This is a local lifecycle boundary,
not an OS sandbox or a managed-enterprise integration.

## Development

```powershell
npm test
```

See [release checks](./docs/RELEASE-CHECKLIST.md) for the real LoopForge MCP
and opt-in native Claude acceptance tests. The native tests use a local
scripted API endpoint, without a live provider key.

- [Architecture and source map](./docs/ARCHITECTURE.md)
- [Host integration and support boundary](./docs/HOST-INTEGRATION.md)
- [Contribution and release checks](./docs/RELEASE-CHECKLIST.md)
- [Long-task comparison plan (中文)](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/LONG-RUN-EVALUATION.zh-CN.md)
- [Experimental evidence index (中文; historical runs, not current-version guarantees)](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/EXPERIMENTS.zh-CN.md)

MIT licensed; see [LICENSE](./LICENSE).
