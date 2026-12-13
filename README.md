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
LoopForge 4.1.7 (`fe0dfd5`) and Claude Code 2.1.332 passed MCP lifecycle
and native held-round tests on Windows (Node.js 24.16.0) and Linux
(Debian Bookworm container, Node.js 18.20.8) with a scripted local model
provider. Install dependencies on each platform with `npm ci` because
`node-pty` uses native binaries. Check the Node.js requirement of your
Claude Code installer separately.

Clone the repository, then install and build:

```powershell
git clone https://github.com/kyrielrving11/LoopForgeAdapter.git
cd LoopForgeAdapter
npm ci
npm run build
node dist/src/cli.js help
node dist/src/cli.js start --workspace "C:\path\to\project" --loopforge-cli "C:\path\to\LoopForge\loopforge\dist\cli.js" --task "Implement the requested change"
```

Run `claude` in the target workspace first to complete authentication, provider
setup and workspace trust. Provider environment variables are inherited. For
DeepSeek, use its [official Claude Code integration guide](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code).
The adapter does not automatically load `.env` files.

After building, `npm install -g .` makes `loopforge-adapter` available as a
command. This repository is prepared for source installation; it does not
assert that `loopforge-adapter` is published on npm.

## Context and runtime

| Mode | Fresh invocation | Host and ordinary MCP services |
| --- | --- | --- |
| `restart` (default) | New native Claude session | Restarted after confirmed host exit |
| `reuse` | Native `/clear` with confirmed old/new session events | Kept alive when clear succeeds |

Choose reuse with `--claude-runtime reuse`. A failed clear falls back to a
confirmed host restart. `same_invocation` (L1) and `same_round_retry` (L0)
return through the MCP tool result to the same Claude session. Only
`fresh_invocation` (L2) creates a clean model session; LoopForge determines
that boundary from the submitted `next_context` and loop state. A full Dream,
an operator answer or a `next` redelivery can retain the held prompt's L2
label. These refresh the prompt in the current session. A rejection that
escalates to a fresh attempt still replaces the session.

Startup and replacement also wait for Claude's `UserPromptSubmit` hook to
confirm the exact prompt digest. Tools stay closed until confirmation; a
missing or mismatched receipt cannot silently complete delivery. The digest
is kept only in memory and does not enter LoopForge history.

The workspace and installed skill files remain available. A clean invocation
does not replay previous dialogue, tool outputs or uncommitted reasoning; an
explicit `--claude-session-id` resume keeps that native transcript. Round facts
come from LoopForge's current prompt and live schemas. The adapter keeps structured
metadata for routing but exposes only a fixed host-boundary note to the model;
handles, IDs and dynamic round metadata are not replayed as memory. Host reuse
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
loopforge-adapter resume --workspace "C:\path\to\project" --loop-id loop-... --claude-runtime reuse
```

To continue a still-available Claude transcript after the adapter process has
ended, add `--claude-session-id ID` using the ID printed when that Claude
session started. The adapter resumes that exact model session without
reporting `invocationLost` to LoopForge.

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
- [Long-task comparison plan (中文, not yet executed)](./docs/LONG-RUN-EVALUATION.zh-CN.md)
- [Experimental evidence index (中文; historical runs, not current-version guarantees)](./docs/EXPERIMENTS.zh-CN.md)

MIT licensed; see [LICENSE](./LICENSE).
