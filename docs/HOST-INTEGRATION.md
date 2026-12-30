# Host integration and support boundary

The implemented host is local, unmanaged Claude Code through a real PTY.
The interfaces live in [contracts.ts](../src/host/contracts.ts); this document
does not define a second protocol or duplicate LoopForge field meanings.

## Capability checks

Automatic operation requires clean conversation creation, interactive
transport, round metadata delivery, exact initial prompt confirmation
(`promptDeliveryConfirmation`), hard stop, workspace continuity and
tool-result interception. The supervisor refuses to start if a required
capability is absent.

The Claude driver checks the installed CLI version, required flags, `node-pty`
and its compiled bridge/hook files. Version 2.1.323 is the tested baseline;
the probe accepts newer versions with the necessary flags. Flag presence
alone is not a certification of future Claude behavior: rerun the native
acceptance tests after upgrades.

| Mode | New model conversation | Claude process | Ordinary MCP connections |
| --- | --- | --- | --- |
| `restart` (default) | New native session | Replaced after confirmed exit | Relaunched with the host |
| `reuse` | Confirmed native `/clear` | Retained if clear succeeds | Retained if the host/server keeps them open |
| `reuse` fallback | New native session after confirmed exit | Replaced | Relaunched with the host |
| `resume --claude-session-id ID` | Existing native transcript | New CLI process attached with `--resume ID` | Reconnected by the new adapter process |

During an active `same_invocation`, the Claude session, LoopForge MCP process
and ordinary MCP connections all remain attached; no round restart occurs.
The supervisor's LoopForge MCP process also remains alive during ordinary
fresh-invocation replacement in either mode. A cold `--resume` starts a new
adapter process, which reconnects to LoopForge while attaching to the existing
Claude transcript. Reuse does not promise that an external server will never
disconnect or reset its internal state.
`providerCacheTelemetry` is false: no provider cache metric is collected.

On startup, resume or replacement, the `SessionStart` hook returns a
fixed host-boundary note. The compact hook uses the reader installed by `bindWork`.
It sends a private `loopforge/host` request with `action="compact"` and returns
the core's exact notice. Each read requires a live execution owner, matching
held version and consistent saved snapshot. An absent reader blocks
the hook. Startup prompts cannot serve as a recovery response.
The note tells Claude whether the previous transcript is available. On
startup and clear, it also identifies the initial delivery as prompt text
only. The controlled host binds the work version at admission.
The supervisor pins hosted Dream to the held version on admission. It keeps routing metadata
private. Stable hook context prevents
submission handles, session IDs, guidance and arbitrary extension fields from
becoming a second model-facing source.

Before a startup or replacement invocation becomes ready, its current-session
`UserPromptSubmit` hook must report the exact expected UTF-8 prompt digest.
Tools remain denied until it matches. Session readiness alone is insufficient;
missing, changed or timed-out delivery fails closed. Reuse can retry from a
new host only after confirmed exit. This confirms hook-observed input, not
provider receipt or model comprehension. Claude Code 2.1.332 on Windows
can insert a trailing LF in a long paste that lacks one. The adapter never
trims or normalizes it: the mismatch requires confirmed-exit fallback. The local hook comparison uses transient state. The core stores its corresponding
prompt hash and operation in durable session control for handoff checks.
Ordinary later operator messages
remain possible. See [architecture](./ARCHITECTURE.md) for the state boundary.

## Launch settings

The driver uses `--setting-sources ""`, `--strict-mcp-config` and generated
launch settings with its own lifecycle hooks. It reads only these operational
keys from user, workspace and local settings: `env`, `permissions`, `sandbox`,
`model`, `availableModels`, `apiKeyHelper`, `awsAuthRefresh`,
`awsCredentialExport` and `gcpAuthRefresh`. Setting-relative permission and
sandbox paths are rebased. Environment settings go to the child environment,
not the generated settings file. Supplied driver environment overrides them.

User/project settings hooks, output styles and original plugin runtime code
are not imported. Auto-memory stays disabled to preserve fresh invocation
boundaries. Background tasks/subagents, Agent View, workflows, experimental
agent teams, asynchronous MCP task handoff and Windows shell handoff remain
under Claude's native configuration. The adapter observes
their lifecycle signals and blocks LoopForge submission or session handoff
while tracked work remains active. For local async `Agent` launches with no
ordinary task ID, an exact `agentId` is tracked until its `SubagentStop`;
a generic task completion cannot release it. An unidentified background
launch still blocks submission and handoff. `Monitor` remains available. `CronCreate`
is denied because scheduled work can outlive the host lifecycle without an
observable retirement signal. Child Agents cannot call LoopForge governance
tools.

### Background jobs at a round boundary

Claude can move a shell command into the background even when the original
call requested foreground execution. The adapter retains the native job ID
and its launching tool call within the current invocation. An explicit
successful stop or a terminal task result can release that job. Claude's
[TaskCompleted hook](https://code.claude.com/docs/en/hooks#taskcompleted)
applies to the task list and cannot release shell jobs.

Before a submission or native Stop, the hook can reconcile
pending launches against typed task notifications in the current main
session's local transcript. The job ID and launch ID must both match.
Ordinary text, quoted output, child sessions, failed polls and elapsed time
do not release a launch. Missing evidence leaves execution blocked.
The hook sends only matched identities to the driver. Optional lifecycle
logging records the change and pending count. No command, transcript path
or notification text is copied into the log or the next prompt.

The CLI disables operator requests with `--unattended`. Embeddings that can
supply an answer may set `operatorAvailable: true` independently of trusted
input delivery. An acknowledged request already pauses the round.
While the operator is considering the question, deliver `assistance_pending`
to the same invocation. The host can still read the question and relay the
answer. If the request or answer receipt fails verification, the supervisor
retires that invocation. Reconcile the saved exchange before resuming.
If a scheduler asks to pause at the next current main-turn Stop, the supervisor retires
the host, including outstanding work, and confirms the pause. No evaluation,
completion or automatic successor is produced. An ordinary Stop with
unfinished background work continues to wait for the host.

`awaitingOperator` reports whether the active invocation can take an answer.
After retirement, check the saved state for a pending question.
If a process exits during assistance, a new supervisor can call
`resumeWithAnswer(loopId, { requestId, response })` for one actual answer.
The CLI equivalent is [cold resume with an answer file](./USER-GUIDE.md#answer-a-saved-question).
This operation requires controlled handoff and never enables later assistance
by itself. An ordinary resume that finds a pending question reports its ID.
Keep any unacknowledged revisions at the issuer and reconcile them separately.

The original settings and skill files are never rewritten. The launch
snapshot can still contain operational helper commands and an explicit MCP
configuration can contain credentials; treat local temporary files according
to their actual contents. No secrets belong in committed examples.

Detected `managed-settings.json` or `managed-settings.d` causes rejection.
Registry, MDM and server-delivered policies have not been certified. Managed
environments require a separate integration and are outside this release's
supported scope. Bare/safe mode is rejected because it disables lifecycle
hooks. The adapter does not bypass administrator policy.

## Skills and MCP

- User skill directories under the Claude config directory and immediate
  workspace `.claude/skills` directories containing `SKILL.md` are linked
  into a temporary `loopforge-static` plugin. Workspace names override user
  names. Calls use `loopforge-static:<skill-name>`.
- Enabled plugin IDs from settings are looked up in the conventional
  `plugins/cache/<marketplace>/<plugin>/<version>/skills` tree. Only skill
  directories are linked; calls preserve `<plugin>:<skill-name>`. Cache
  versions are selected by reverse string order among directories with a
  manifest, not by the installed-plugin registry or semantic version rules.
- Only simple directory names are exposed; `synced` and `anthropic-skills`
  are excluded from the ordinary skill roots. Ancestor/nested skill discovery,
  custom agent definitions and arbitrary plugin locations are not reproduced.
- Skills remain original source files, including their supporting files and
  frontmatter. Explicit skill invocation is Agent action; a skill's own
  instructions or behavior are not sanitized by this adapter. Do not describe
  this as disabling every possible skill-level hook.
- Ordinary MCP servers must be supplied through `--mcp-config`. User/global,
  project and original plugin MCP registrations are not automatically loaded.
  The private server name `loopforge-adapter` is reserved and replaces any
  entry of that name in the generated copy. Use absolute executable/script
  paths where needed; the input configuration file is not edited.

The available skill catalog and tool services can remain accessible across
fresh invocations. Previously expanded skill text is not replayed from
history. Previous tool outputs and implicit model habits are not carried
into the next conversation by the adapter.

## Explicit fixed capability background

`--capability-file FILE` selects original UTF-8 capability documents, in order,
for native `--append-system-prompt-file` delivery. This option is independent
of LoopForge input and ordinary skill discovery. The full rendered background
is bounded at 64 KiB, with no silent truncation. The driver probes the native
flag and validates sources before the supervisor starts/resumes LoopForge.

Source files remain authoritative. A content-addressed snapshot is held only
in the runtime's temporary directory, without round history or a learned
profile. Before a fresh replacement, sources are reread: unchanged content
permits reuse; a changed/unreadable source requires confirmed host exit and a
new capture. Invalid sources prevent the next host from starting. An active
conversation keeps its launch snapshot until LoopForge requests a fresh one.

Native tests inspect the first provider request of both fresh modes and
confirm full source text plus clean previous tool history. This proves
reference availability, not automatic skill activation, preservation of
native invocation side effects, or real-model avoidance of rereads. The
adapter does not rewrite document-relative paths or replace live tool
schemas. See the [user guide](./USER-GUIDE.md#fixed-capability-references)
for configuration and context-cost limits.

## Limits and validation

Main-agent Stop and StopFailure may first emit `turn_waiting` while tracked
work drains. A new main-agent action or prompt supersedes that stop. Consume
`turn_ended` with `supervisor.pause({ invocation, event })` for an unattended
run so queued stops are checked again inside the supervisor queue. An obsolete
stop is ignored. An explicit interrupt or deadline can still pause immediately
after in-flight supervisor operations. Child and stale-session stops never
declare completion. Missing notifications can leave the host waiting.

Set `observeCompaction` on ClaudeCodeDriver to register the optional
[PostCompact hook](https://code.claude.com/docs/en/hooks#postcompact). The CLI
enables it only with lifecycle logging. The hook forwards the trigger and
ownership fields only. Recovery still follows the authenticated SessionStart
path whether observation is enabled or disabled.

Clean context means a new model conversation. Static host instructions such
as `CLAUDE.md`, installed skills and workspace files may still be available.
The agent can deliberately read old files, and an MCP server may return its
own memory. The adapter neither scans these for meaning nor treats them as
LoopForge's committed round facts. Arbitrary shell detachment and remote work
cannot be contained solely by these hooks.

Provider KV/prefix caches are controlled by the provider and Claude. Process
reuse is neither evidence of a cache hit nor a guarantee of token savings.
The adapter does not depend on those caches for clean-session correctness.

A separate [Claude/DeepSeek experiment](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/CLAUDE-CACHE-EXPERIMENT.zh-CN.md)
measured cache reuse across native clean sessions after stabilizing the
provider's user isolation identity and omitting Claude's attribution block.
This is experimental forwarding code outside the production driver. Ordinary
start/resume still forwards native provider identity unchanged and collects
no usage telemetry. Do not describe the experiment as a shipped runtime feature.

The 4.2.0 handoff tests ran on Windows with Node.js 24.16.0 and Claude
Code 2.1.353 using a local scripted endpoint. Version 2.1.323 is the earlier
driver baseline. See the [validation checklist](./RELEASE-CHECKLIST.md).
The runtime declares Node.js >=18. Linux/macOS and other Node/CLI versions
need their own acceptance run; they are not certified by this Windows run.

The dated live cache, workload and reliability records under `experiments/`
were collected on 2026-11-13, before the fixed host-context projection was
added. They remain historical evidence for those exact runs; they do not
measure the current model-visible metadata boundary or certify current-version
cache behavior. See the [experiment index](https://github.com/kyrielrving11/LoopForgeAdapter/blob/main/docs/EXPERIMENTS.zh-CN.md).

On Windows, `node-pty` may print an `AttachConsole failed` helper warning
during teardown. It has occurred with successful tests and confirmed host
exit. An actual missing exit confirmation remains a failure, even if a
similar warning appears.
