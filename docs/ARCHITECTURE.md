# Architecture

The adapter wraps an existing coding agent. Claude Code is the implemented
host; no Codex driver is included. The TypeScript contracts and tests describe
the executable behavior. This document is a map to that implementation.

## Ownership

| Component | Owns | Source |
| --- | --- | --- |
| LoopForge | Committed rounds, evidence, acceptance, contracts, held prompts, submission handles, recovery and leases | The separately installed LoopForge runtime |
| Coding agent | Semantic judgment, work selection, tools, workspace edits and reported claims | Claude Code and the model |
| Adapter | Host lifecycle, MCP forwarding, context switching and execution ownership | This project |

The adapter does not compile prompts, summarize past work, infer success,
select skills, or learn a working profile. It has no durable history store,
round counter or independent run-lock file. Its in-process queue serializes
operations; LoopForge's leases and transactions protect durable mutations.

## Runtime path

```mermaid
flowchart LR
  User --> CLI
  CLI --> Supervisor
  Supervisor -->|start / resume / pause| LF[LoopForge MCP]
  Supervisor -->|exact prompt and volatile transport metadata| Host[Claude runtime]
  Host -->|Agent tool call| Bridge[Private MCP bridge]
  Bridge --> Supervisor
  Supervisor -->|forward original payload| LF
  LF -->|structured result| Supervisor
```

The supervisor owns one LoopForge stdio client for its run. Claude connects
to a private stdio bridge, which reaches the supervisor over a local control
endpoint. Ordinary MCP servers connect directly to Claude from the explicit
MCP configuration. They do not pass through the LoopForge client.

## Invocation boundary

1. Probe host capabilities before starting or resuming a loop.
2. Obtain the held prompt and structured metadata from LoopForge. The
   supervisor retains metadata for context classification and loop/session
   routing; it is never replayed as model memory.
3. Start Claude in the same workspace. The prompt text is passed without
   adapter rewriting. At startup and replacement `SessionStart` supplies
   one fixed host-boundary note.
   Dynamic round metadata is excluded because the prompt already carries the
   authoritative context boundary.
   Wait for the current session's `UserPromptSubmit` digest to match the
   pending prompt before returning the invocation or authorizing tools.
4. Forward Agent calls through the private bridge. Start, resume, pause and
   stop remain supervisor-owned. The bridge uses the same allowlist for discovery
   and dispatch. It adds `loopforge_operator_assist` only when `operatorAvailable`
   is true. The private core exposes history through `loopforge_status` and keeps
   audit and explain in standalone MCP.
5. Classify `loopforge_next` using its structured MCP content and
   `contextMode`, never by reading the prompt's prose.

| Result | Adapter action |
| --- | --- |
| `same_invocation` (L1) | Deliver the prompt and agent-facing receipt in the current native session |
| `same_round_retry` (L0) | Deliver the new attempt and rejection receipt in the current native session |
| New `fresh_invocation` boundary (L2) | Withhold the result from the old invocation and start a clean native session |
| Held update at any level | Require the same session and round with a new transaction. A relay also needs a stored input reference and prepared prompt. Refresh in place without a submission receipt |
| No-op Dream | Forward the acknowledgement and keep the same private handle |
| Agent checkpoint recovery | Verify the requested target, restore status and redo round before starting a clean session |
| Applied Dream with effect-only delivery | Forward the receipt and bind compact recovery to the new version |
| Live completion or block | Verify the stopping decision against its committed receipt, retire the host and report the result once |
| Control cancellation or a saved terminal result on resume | Report the stop without inferring a newly committed evaluation |
| Inactive pause or stall, including a stalled error | Retire the host and notify `onInactiveResult`. No terminal callback or scheduled successor |
| Inactive resume | Leave the loop resumable. Report the pending request or state before starting a host |
| Confirmed operator request in a live chat | Bind the pending question to the held work. Keep the conversation available for the actual answer |
| `assistance_pending` on a competing write | Deliver the refusal in place. Preserve the question, held version and queued revisions |
| Unconfirmed operator request or answer on a controlled host | Retire the executor. Reconcile the saved exchange before resuming |
| Explicit tool refusal | Return the error in the current conversation |
| Unverified clean handoff on a controlled host | Retire the old execution and stop before scheduling a successor |
| Other invalid work transition | Withhold the unverified content and return `outcome_unknown` |

The bridge checks mode, reason and level together. A live accepted receipt
must match the submitted round, transaction and decision. A continuation
also needs the requested context prepared. A rejection must identify a failed
completion check on the same round with a new handle and no committed record.
The bridge verifies private metadata before the host passes the agent-facing
receipt to the model. Checkpoint recovery returns its own verified result
independently of the evaluation receipt. A stale handle cannot advance work.

During assistance the supervisor verifies the request ID against the pending
question, checks the session, loop, work version and question text, and
preserves queued revisions on an identical retry. After a verified answer it
applies queued revisions before releasing the updated prompt and clearing
the pending question. An explicit refusal leaves the answer channel open.

In `restart` mode, replacement requires confirmed process exit before a new
Claude process starts. In `reuse` mode, the old invocation is suspended, then
native `/clear` must produce `SessionEnd(clear)` for the old session and
`SessionStart(clear)` for a different session in the same workspace. Only then
is the next prompt sent. Both modes then require exact prompt delivery
confirmation. A failed clear or delivery falls back to restart after confirmed
exit in reuse mode. An unconfirmed exit blocks replacement.

The relay computes SHA-256 from the exact UTF-8 `UserPromptSubmit.prompt`
string, without trimming or normalizing newlines, and forwards only its digest.
The runtime compares it with the pending prompt's in-memory digest and binds
the receipt to the active native session. Missing/mismatched receipts and
delivery timeouts keep tools closed and fail the invocation. An old-session
receipt cannot confirm a new delivery, even for identical prompt text.
Later operator messages remain ordinary interactive input.

The receipt confirms that Claude's hook observed the expected input.
Provider receipt, model understanding and business delivery remain separate
questions. The adapter compares its pending digest in memory. The core
independently binds the UTF-8 prompt hash to the held transaction, operation,
generation and native instance in durable session control. The supervisor
activates that matching operation only after the hook check. A lost reply
can then be reconciled against the core. The adapter keeps no second store
of prompts. PTY pacing alone cannot establish delivery.

Native Claude session IDs, adapter invocation IDs and LoopForge loop/session
IDs are different identities. A new native session does not reset the
workspace or advance a LoopForge round. LoopForge decides the round/attempt
and the information supplied to it.

## Execution ownership

The hook relay sends session/tool/subagent identifiers, background task IDs and
allowlisted lifecycle states, background flags and prompt digests, not prompt
text, tool inputs, results or transcript bodies, to the lifecycle server. It adds a one-use admission locally to main-Agent
governance calls. The bridge
removes that private field before forwarding the original payload to
LoopForge. This admission is separate from LoopForge's submission handle.

Claude's native foreground and background tools, subagents, and workflows
remain available. Auto-memory stays disabled so a fresh LoopForge invocation
does not receive persisted memory from another invocation. Same-invocation
continuations retain their native conversation history. The adapter observes
execution lifecycle signals only to protect LoopForge boundaries. Before `loopforge_next`, foreground tools
and subagents must finish. Tracked background tasks block submission until an
explicit terminal task state or `TaskCompleted` hook arrives. A background
signal without a stable task ID remains uncontained and blocks submission.
While a LoopForge governance call is in progress, no new tools may start. Child
Agents cannot call LoopForge governance tools. Recurring `CronCreate` tasks
remain blocked because the host exposes no lifecycle identity that lets the
adapter determine when a scheduled task is fully retired. The supervisor
rechecks invocation ownership inside its queue before forwarding.

These controls cover host-observed execution. They are not an OS sandbox and
cannot attest arbitrary detached processes or remote jobs.

## Persistence and recovery

The adapter keeps volatile control endpoints, session identities, execution
IDs, pending prompt digests and admissions. Temporary launch settings, MCP
configuration, skill links and optional fixed-capability snapshots are removed
during normal shutdown. Abrupt termination may leave
temporary files. Claude and external services retain their own storage
behavior; the adapter does not copy or replay their transcripts.

Each native compact event checks the active invocation, native session and
workspace. The reader installed by `bindWork` sends one private
`loopforge/host` request with `action="compact"`. LoopForge checks the
instance, generation, lease and held version against the current saved
snapshot. It compiles a position, an optional lookup and relevant cautions
from the same projection used by `view="current"`. A queued input or changed invocation
blocks delivery. No public pages, cached prompt or source bodies enter
the hook. The model can request a read-only snapshot with `{"select":"details"}`.
The core resolves omitted views and checks selectors before reading.

The host binds the active loop on reads and the pending question on answers.
The supervisor pins the held version before queueing, rejects supplied
identities and invalidates delayed write admissions when work changes. The core
still checks the exact handle. A short applied receipt rotates the reader.
A refused or uncertain request is never replayed automatically.

The supervised MCP connection supplies work instructions for the tools the
model can call. The supervisor owns startup and resume. The stdio client
shares tool definitions within one process only when initialization explicitly
declares `tools.listChanged=false`. Concurrent reads share one request and
receive independent copies. A change notification disables reuse. A failed
load can be retried. Process exit clears the catalog and instructions and
rejects pending and subsequent calls until the transport is closed. Handles,
receipts, owner and snapshot checks always use live reads.

A cold resume without an answer reports the waiting request ID and exits
before Claude starts. With an explicit answer the reconnecting supervisor
checks retirement, then uses the private `answer` action. The core requires
the same generation and pending request ID. Its ordinary response handler
validates the held transaction and claims the lease. A successful response
updates the held work in place. Normal lost-invocation recovery rebuilds the
independent opening before preparation and activation. The answer action
never activates the retired executor or submits a round.

## Controlled handoff

The supervisor starts a private stdio peer and negotiates `host_control_v3`.
Other revisions are rejected before starting Claude.
The control credential, generation and execution identity travel outside
model tool arguments. A committed fresh successor or a verified recovery can replace a conversation. The supervisor freezes execution and checks the
current transaction. The core persists the operation and prepares the L2
prompt. The native hook checks the actual input before the supervisor
activates that operation. Activation records the new native session and
acknowledges any opening once. After a lost reply the supervisor inspects
the operation and retries only the matching acknowledgement. Uncertain
ownership, a live previous process or a missing receipt blocks execution.

Trusted embeddings can opt into `trustedRequests` when they can attest
request identity and ordering. Call `receiveRequest` with a strictly increasing sequence. Retain each original until
the core confirms it by local reference. Handle each disposition explicitly.

| Result | Embedding responsibility |
|---|---|
| `in_place` | Deliver `work.prompt` to the active host. Use top-level `incoming` for the receipt of this call. A final duplicate can carry the earlier edit's pending prompt. |
| `stored` | The core has the input. A standalone duplicate needs no delivery. Otherwise wait for the rest of the batch or reconcile a failed host shutdown. |
| `awaiting_answer` | A replacement or withdrawal is in supervisor memory during operator assistance. Its status is `not_received`. Check the core after the matching answer and reconcile any missing edit from the embedding after a failure. |
| `delivered` | The replacement acknowledged the prompt. |

Wait for each request result, including when another arrival rejects.
The last accepted call can carry the batch prompt if later arrivals fail
ordering or the core refuses them before storage. A lost or inconsistent
storage reply retires the old host and closes intake. Inspect the durable
state and reconcile the last source key before resuming. During operator
assistance, retry new work after the answer. Exact withdrawals and
replacements can still wait in the supervisor.

Input announced before tool dispatch blocks mutations until the queue
drains. During a frozen switch it invalidates the candidate, including
when an activation reply is in flight. After an assistance answer the
supervisor applies queued edits before delivering a new prompt and handle
together. An edit failure stops the host. A stop with uncertain termination
blocks replacement on this supervisor even if more input is stored. Confirm
the previous process has exited before resuming with a new supervisor.
An action already dispatched requires its own effect or receipt check.

A promptless lifecycle reply must carry an explicit stop reason or inactive
session status. An empty or malformed submission result keeps the host alive
and returns `outcome_unknown`. Read the live status and committed receipt
before deciding whether to submit again. Dream effects and ordinary reads
follow their own result contracts.

After adapter process loss, the CLI resumes by `loopId`, with
`invocationLost: true` unless a native Claude session ID is supplied. With
`--claude-session-id`, it runs `claude --resume <id>` and sends
`invocationLost: false`; the runtime confirms the resumed hook session ID and
the exact new prompt before opening tools. Resuming a native transcript is
rejected when LoopForge returns `fresh_invocation`. The optional lifecycle
JSONL records `next_context`, prompt mode/level/hash/size, session hash changes,
resume usage and the `invocationLost` decision without storing prompt or
evaluation bodies. Workspace edits and committed LoopForge history are not deleted.

Explicit `--capability-file` originals are host configuration, not round
memory. `fixed-capabilities.ts` renders their full text, canonical paths and
hashes into a bounded temporary system-background file. Source fingerprints
are rechecked at fresh boundaries; changes require confirmed host restart
before a new capture. There is no discovery from transcripts, semantic
summary, tool-result cache, independent task plan or persisted profile.
LoopForge prompts continue through their existing exact delivery path. The
model-visible host note has a fixed shape and contains no session or loop IDs,
submission handle, guidance, round facts, or boundary reason. It marks prior
conversation available only when resuming that same native Claude session;
otherwise it identifies the current prompt and live MCP schema as authoritative
and states that the workspace persists across invocations. Metadata stays in the
supervisor for deterministic routing and is not a second cognitive or factual
source. Agent skill selection and native activation remain Agent/host behavior.

## Source map

| File | Responsibility |
| --- | --- |
| [cli.ts](../src/cli.ts) | Arguments, interactive input, pause and resume entrypoints |
| [supervisor.ts](../src/supervisor.ts) | Serialized lifecycle and invocation routing |
| [contracts.ts](../src/host/contracts.ts) | Host interfaces and capability fields |
| [bridge.ts](../src/mcp/bridge.ts), [loopforge-result.ts](../src/mcp/loopforge-result.ts) | Tool routing and envelope classification |
| [bridge-server.ts](../src/mcp/bridge-server.ts), [control.ts](../src/mcp/control.ts), [stdio-client.ts](../src/mcp/stdio-client.ts) | Private bridge and MCP transports |
| [claude.ts](../src/hosts/claude.ts) | Capability probe, MCP launch config and driver |
| [claude-runtime.ts](../src/hosts/claude-runtime.ts) | PTY lifecycle and confirmed session replacement |
| [claude-metadata.ts](../src/hosts/claude-metadata.ts) | Fixed model-visible host context projection |
| [claude-isolation.ts](../src/hosts/claude-isolation.ts) | Operational settings and source skill links |
| [fixed-capabilities.ts](../src/hosts/fixed-capabilities.ts) | Explicit source validation, bounded background and content fingerprints |
| [claude-hook.ts](../src/hosts/claude-hook.ts), [claude-lifecycle.ts](../src/hosts/claude-lifecycle.ts) | Host hook relay and local lifecycle channel |
| [claude-execution.ts](../src/hosts/claude-execution.ts) | Volatile execution tracking and admissions |

See [host integration](./HOST-INTEGRATION.md) for the supported containment
scope and [release checks](./RELEASE-CHECKLIST.md) for validation.
