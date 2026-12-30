# LoopForge Adapter 用户说明书

适配器是独立于 LoopForge 的本地项目，目前只实现 Claude Code 宿主。
它把 LoopForge 返回的上下文边界落实为真实的 Claude 会话切换。
LoopForge 提供已提交事实与当前轮信息，Agent 负责判断和行动；适配器
只管理宿主生命周期、传输和执行归属，不另建记忆库或工作 profile。

## 1. 准备环境

- Node.js >=18，以及支持交互的本地终端。
- 已完整安装的 Claude Code >=2.1.323。驱动会检查版本和所需参数；
  升级后仍需重新验收，不能仅凭版本号保证兼容。
- 单独安装的 LoopForge，或已构建的源码入口 `loopforge/dist/cli.js`。
- 在目标工作区先直接运行 `claude`，完成认证、模型配置及工作区信任。

请使用提供 `host_control_v3` 私有控制协议的 LoopForge 4.2.0。Windows 已使用 Node.js 24.16.0、
Claude Code 2.1.353 和 2.1.358 配合本地模拟模型服务验证。Linux 和 macOS 尚需单独验证。
请在目标系统执行 `npm ci` 安装原生 `node-pty` 依赖，并核对 Claude 安装包的版本要求。

在 Linux 上，向适配器 CLI 单独发送 `SIGTERM` 会请求暂停，成功暂停后返回
143。请为 LoopForge 保留响应时间。适配器会等待 Claude PTY 进程组退出，
1.5 秒后仍未退出则向该组发送 `SIGKILL`。另建进程组的任务不在此范围内。
容器中建议使用 `--init` 回收孤儿进程。临时目录过长时，两个 Unix Socket
会改用 `/tmp` 下的随机短路径。

模型服务沿用 Claude Code 的环境配置。DeepSeek 用户按
[官方接入说明](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code)
设置地址、密钥与模型；在同一个已配置环境的终端启动适配器即可。
适配器不自动读取 `.env`，不把模型密钥写入自己的持久化存储。
不要把真实密钥写进版本库、示例或提交的 MCP 配置。

## 2. 从源码安装

下面把[核心](https://github.com/kyrielrving11/LoopForge/blob/main/README.zh-CN.md)和适配器放在同一父目录中。已检出源码时跳过对应的克隆命令。从两个工具目录的上级目录执行，先确认核心版本输出为 `4.2.0`。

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

在同一个 PowerShell 窗口切换到实际工作区。将目录和示例任务替换为自己的内容，先看 `doctor` 结果，再执行最后一行。最后一行会启动真实的 Claude 会话，使用本机配置的模型服务。

```powershell
Set-Location 'C:\work\my-project'
$Project = (Get-Location).Path
node $Core init --client claude --workspace $Project
node $Core doctor --json
node $Adapter start --workspace $Project --loopforge-cli $Core --task "修复重复导入" --criterion "两个导入入口都按 ID 去重" --constraint "保持公开 API 不变"
```

`init` 将可选的 Forge 技能装到用户的 `~/.claude/skills/forge/`，并在工作区缺少策略时创建模板。已有策略不会被覆盖。报告 `Stale:` 时先备份自己的改动，再按需加 `--force` 更新技能。适配器自己建立专用连接，跳过 `init` 打印的手动 MCP 注册示例，也不要在 `--mcp-config` 中再配置 LoopForge。

如果只需验证安装，到 `doctor` 即可。已启动任务可以直接看[暂停和恢复](#4-暂停和恢复)。新开终端后重新设置 `$Core`、`$Adapter` 和 `$Project` 三个绝对路径。

回到适配器源码目录后，`npm test` 会先清理旧 `dist` 并构建，再运行单元测试。只构建可用
`npm run build`。`node_modules/` 和 `dist/` 不需要上传 GitHub。
如果 npm 策略拦截了依赖安装脚本，需按本机 npm 的规则允许
`node-pty` 安装；不能在原生依赖未安装成功时声称宿主可用。

构建后可选安装全局命令：

```powershell
npm install -g .
loopforge-adapter help
```

尚未全局安装时，把后文命令的 `loopforge-adapter` 换成
`node dist/src/cli.js`，并在本项目目录执行即可。
本文不假设适配器已经发布到 npm。

## 3. 启动任务

以下是第 2 节启动命令的替代写法，同一个任务只启动一次。已安装全局命令时可执行以下命令。

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --task "实现所需功能" --claude-runtime reuse
```

使用单独的 LoopForge 源码入口时：

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --loopforge-cli "C:\work\LoopForge\loopforge\dist\cli.js" --task "实现所需功能" --claude-runtime reuse
```

工作区必须存在。适配器与 LoopForge MCP 均使用该工作区；切换会话
不会撤销或清理其中的修改。适配器不会决定完成条件，也不会代替
Agent 编写轮次提交。模型根据实时工具 schema 和当前工作提示填写参数。宿主处理
`guidanceId` 和提交句柄，模型无需查找或填写这些字段。

核心和适配器需要配套升级。私有连接要求 `host_control_v3`，版本不匹配会在启动 Claude 前报错。

首次启动和切换会话时，适配器给模型固定的宿主说明和核心生成的工作提示。宿主自动绑定当前 Loop 和写入获准时的工作版本。保存检查点只需传 `{}`，回复待答问题只需传 `operation="respond"` 和 `response`。适配器管理启动、暂停、恢复和停止。任务中的普通聊天与 `--current-user-instruction` 均不能自行签发可信请求身份。

| 情况 | 应当怎样继续 |
| --- | --- |
| 对话刚被压缩 | 宿主发起一次私有读取，核心核对持有版本和执行者后生成提示。轮次、尝试和会话都不变。 |
| 希望用干净会话接手后续工作 | 交轮时使用 `continue` 并选择 `next_context="fresh_invocation"`。 |
| 阶段工作已完成，整体任务未完成 | 由模型在 `continue` 中选择下一轮是否沿用对话。选择 `fresh_invocation` 才要求下一轮重开。 |
| 等待可以补充的人工信息 | 有答复通道时可用 `loopforge_operator_assist` 暂停并接收答复。`blocked` 会结束本次 loop。 |
| 没收到提交回包，或接管未确认 | 先核对会话、提交记录和外部回执，避免重复执行已经完成的动作。 |

| 模式 | 行为 | 适用场景 |
| --- | --- | --- |
| `restart`，默认 | 确认旧进程退出，再开新 Claude 进程与会话 | 优先使用直接的进程隔离 |
| `reuse` | 确认原生 `/clear` 的旧会话结束和新会话开始，复用宿主与 MCP 连接 | 减少重复启动宿主与工具服务 |

`reuse` 未确认清理成功时，会先确认宿主退出，再走重启路径；无法
确认退出则拒绝继续投递下一轮。MCP 服务仍可能自行断线或重置，
进程复用不等于模型上下文、技能正文或供应商 KV 缓存复用。

两种模式都还需要当前会话的 `UserPromptSubmit` hook 确认提示词
哈希完全一致，才会宣告调用就绪并开放工具。比较不去除空格，也不
转换换行；缺失、不一致或超时都会阻止继续。reuse 可在确认宿主退出
后走重启路径。宿主用内存中的待确认摘要进行比较。核心另在会话控制记录中持久化操作 ID、代次、执行实例和提示词哈希，便于中断后对账。确认只说明 hook 观察到了预期输入，无法证明模型理解或外部业务已经完成。

LoopForge 的 `same_invocation`（L1）和 `same_round_retry`（L0）都作为
`loopforge_next` 的 MCP 返回值交给当前 Claude session，适配器不清空会话、
不重启 MCP server，也不调用 `invocationLost`。确认需要新会话后，适配器才会撤下旧执行者。
在 `reuse` 模式下，适配器通过同一 PTY 的 `/clear` 建立新会话。
丢失会话后的恢复仍可处在同一个逻辑轮次，
不可用 Claude session 数推算 LoopForge 轮次。

Dream 返回完整提示、转交人工答复或只用 `next` 补充指令时，`Held update` 可能保留原来的
L2 标记。适配器核对操作、会话和轮次后，在当前 Claude 会话内更新提示。
正常交轮会核对原轮次、事务、提交决定和请求的会话模式。完成或受阻也要核对对应的停止回执。
回滚则核对检查点、恢复结果和重做轮次。

Dream 生效后通常返回简短回执，宿主在内部更新句柄。`no_effect` 保留原句柄，不带提示正文和投递模式。
人工答复发布后，宿主会清除待答问题。回包丢失时先查会话记录，避免重复答复。
每次明确传入 `currentUserInstruction` 都会新增一条转述，普通恢复时请省略该参数。

| 看到的结果 | 下一步 |
| --- | --- |
| `submission_handle_mismatch` | 读取 `view="current"`，核对最新工作后再决定是否提交。 |
| `assistance_pending` | 在 `view="session"` 查看 `pendingOperatorRequest.status`。若为 `awaiting_operator`，按记录提问并用 `operation="respond"` 转交真实答复。若为 `answered_prompt_pending`，由宿主恢复。此前暂缓其他写入。 |
| 无法确认提问或答复的回执 | 宿主会停止当前执行。先核对保存的轮次，再按[待答问题恢复步骤](#恢复待答问题)操作。已记录的答复无需重发。 |
| `submission_receipt.disposition="rejected"` | 用 `{"select":"details"}` 查看拒收原因，在同一轮修复。早先的 Dream 保留，本次评估和补丁未提交。 |
| `outcome_unknown` 或未收到回包 | 查 `view="session"` 的 `last_submission`，再对照 `view="history"` 和外部回执。上一次已提交的记录可能早于本次尝试。 |
| `stalled` | 当前执行者停止工作。检查保存的记录和工作区，保护新增改动后用原 loop ID 恢复。已有待执行回滚指令时，恢复会继续原指令，勿再次发起回滚。 |

普通拒收在当前会话内修复。每次压缩恢复时，核心核对执行权、分支和当前工作快照，
通常只提示所在轮次和可选查询入口。遇到撤回、重试、待复核记忆等情况才附相应提醒，无需固定查询。适配器原样转交。若核对失败或读取期间收到新请求，本次恢复会中止。
原始任务、验收、上轮报告、记忆正文和命令结果均不会被自动重发。
若提示有待复查记忆，可直接用 `{"section":"revisit"}` 查询。

用 `loopforge_status({})` 定位当前工作。加 `select="task"` 查任务声明和硬约束，
加 `select="focus"` 查当前选中内容及更新，加 `select="handoff"` 查上轮作者报告。
用 `select="details"` 只读查看完整工作快照。操作依赖旧授权时，先用 `view="inputs", select="active"`
核对有效范围、撤回和待核实的指令。后续读取可带上 `select="focus"` 返回的 `snapshotRef` 来核对版本。
例如要核对某条转述的原文，优先用接收回执的 `incoming.localRef`。也可用 `{"view":"inputs","select":"directory"}` 按接收顺序核对 `localRef`。多条输入可以有相同的 `origin`。
用 `{"view":"inputs","select":"read","refs":["<localRef>"]}` 读取，换入实际引用。
焦点文本可能去掉首尾空白。若有 `nextCursor`，保留原查询参数，增加或替换 `cursor`。
按偏移顺序拼接同一行的 `fragment.json`，收到 `fragment.final=true` 后再解析。
遇到 `cursor_expired` 时丢弃旧片段，重新获取需要的快照并从头读取。

### 可信宿主提供首份委托

支持受控交接的宿主可调用 `supervisor.start({ loopId, task }, first)`。
`task` 保存不变的总目标，`first` 是含来源、请求 ID 与原文的 `TrustedRequest`，
关系必须为 `new`。核心在启动宿主前一起保存这两项。普通 CLI 和模型工具不能
自行声明可信身份。没有独立委托时省略第二个参数。

启用 `trustedRequests: true` 后可在同一轮按顺序调用 `receiveRequest`
追加或修订要求。只有委托方显式声明的范围和失效关系可以改变展示。
在等待新会话的轮次，可用 `resume({ loopId, invocationLost: false }, { round, request })`
初始化空轮，投递中断时用同一轮的相同原件重试。轮次不匹配、另一份原件
或早先轮次的收据都无法通过检查。

调度程序可通过 `pauseBeforeSuccessor(round)` 在模型提交并选择新会话后暂停，
确认 `pausedAtSuccessor` 才可交给下一位执行者。普通续轮和回滚
保持独立。模型可通过 `loopforge_status(view="help")` 按需查询参数用法，也可直接传入 `{"topic":"opening"}` 查看新会话开场的完整托管调用示例。

工作时用 `loopforge_status` 查资料，`loopforge_next` 交轮，`loopforge_dream` 保存轮内记忆（只传 `memory_patch` 和可选的 `delivery`，宿主绑定调用获准时的版本，排队期间版本变化会拒绝写入），`loopforge_checkpoint` 保存工作区。查询时间线用 `view="history", select="timeline"`。记忆没有变化时，评估可省略 `memory_patch`。独立 MCP 保留 `audit`、`explain` 两个诊断视图。

调用 `loopforge_next` 时，把 `decision` 和本轮记忆修改放在 `evaluation` 内。回滚时改传顶层 `recovery`。
需要在结束前核对新指令时，先单独传 `currentUserInstruction` 刷新当前工作，再决定是否结束。
托管调用将它与 `complete` 或 `blocked` 一起发送会被拒绝，因为旧会话结束后收不到指令的收件回执。

## 4. 暂停和恢复

无人值守时，可在 `start` 或 `resume` 后加 `--unattended`。即使外层有终端，
适配器也不再转发标准输入，模型不能发起人工求助。Claude 主会话结束回答而工作轮仍开放时，如果还有
已登记的工具、子代理或后台任务，适配器会等待它们的结束事件。新输入、新的
主代理操作或会话交接会使旧停止信号失效。确认当前轮仍未交接后，适配器
请求暂停并返回 `1`，不会补发继续提示或代替模型交轮。无终端时默认也采用
这项暂停规则。宿主遗漏结束事件时，单靠等待可能无法退出。

需要独立时限时，可另加 `--timeout-seconds 1800`。
默认不限时。计时从本次命令第一次确认提示送达后开始，跨轮、跨会话累计，
到期后请求暂停，等待正在处理的提交或交接结束。成功暂停返回退出码
`124`，暂停失败返回 `1`。启动耗时和退出清理不计入这个预算。
恢复时重新指定时限。暂停不会撤销已经写入的文件。

看到 `Claude denied` 时，请检查目标项目的权限配置。部分拒绝可能只在
下次提交时才被确认。适配器不会自动放宽权限或重试写入。

启动后会打印 `LoopForge loop: <id>`，请记录此 ID。按 Ctrl+C 请求
停止宿主并暂停 LoopForge，以终端返回的暂停结果为准。
Claude 一次回答结束不代表 LoopForge 轮次完成。当前调用收到原生
`Stop` 或 `StopFailure`，而轮次仍未提交时，交互终端会显示提示并允许
你继续输入；没有交互终端的运行会停止宿主、请求暂停，并以退出码 1
返回。适配器不自动续写、提交或推进轮次。API 的重试仍由 Claude
控制，`StopFailure` 在宿主结束重试后才会触发。
第 2 节的源码方式可以直接沿用原路径。先从终端记录中复制 LoopForge loop ID，检查状态，再按需恢复。

```powershell
Set-Location $Project
$LoopId = Read-Host "LoopForge loop ID"
node $Core inspect $LoopId --json
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId
```

如果启动时用了 `--loopforge-cli`、`--mcp-config` 或 `--capability-file`，恢复时也需传入。
CLI 默认向 LoopForge 声明 `invocationLost: true`，由 LoopForge
重建当前轮的干净调用。若 Claude session 仍可恢复，可传入启动日志显示的
Claude session ID：

```powershell
$ClaudeId = Read-Host "Claude session ID"
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId --claude-session-id $ClaudeId
```

这是上一条恢复命令的替代用法。不要同时执行两种恢复，也不要将 `--claude-session-id` 和 `--invocation-lost` 混用。此时适配器执行 `claude --resume <id>`，并向 LoopForge 传 `invocationLost: false`；
恢复到的 prompt 必须是 `same_invocation` 或 `same_round_retry`。如果 LoopForge
返回 `fresh_invocation`，适配器会拒绝把旧 transcript 带入新边界。适配器退出且
没有可恢复的 Claude session 时，才使用默认的 `invocationLost: true`。LoopForge
仍负责判断会话占用、租约和恢复资格，不要手改 Vault 或制造新轮次绕过它。

显式指定 `--terminal-input` 时，适配器在握手后通过终端发送初始提示，仍需确认投递。
指定 `--lifecycle-log FILE` 可将 JSONL 审计记录追加到文件，包含模型提交的
`next_context`、返回 prompt 的 `contextMode`/`level`/原因/哈希/字节数、Claude
session 是否变化、`--resume` 是否实际成功以及 `invocationLost` 是否符合恢复方式。
日志不保存 prompt 正文或评估内容；session ID 在日志中使用 SHA-256，终端会显示
session ID 以供后续恢复。

请选用工作区以外、仅操作者可写的日志路径。每次 CLI 启动生成一个 `run`，
`seq` 和 `elapsedMs` 表示操作者观察到的次序与相对时间。启动阶段可能缓冲事件。
日志写入失败时显示一次警告并停记，不影响已启动的工作。缺失观测不能按零次计算。

| 记录 | 含义 |
|---|---|
| `compaction` | 原生 PostCompact 报告完成压缩，触发方式为 auto、manual 或 unknown。auto 也可能包含空闲压缩 |
| `compact` | SessionStart 恢复请求的 observed、prepared 或 blocked。同一会话以 sequence 配对。prepared 只说明已经构造恢复内容 |
| `adapter_audit` 的 tool_call 和 tool_result | 按 call 配对。origin 为 agent 时来自模型工具入口，为 compact 时来自私有 `loopforge/host` 恢复读取。只记录工具类型、枚举选择、是否分页、耗时和文本字节数等，不保存查询值、摘要、回包或记忆正文。模型侧按准备发给模型的文本计数，交接或停止时未发给原会话的回复计为零 |
| `handoff_result` 与 `next_result` | 前者记录受控交接及实际开场摘要，后者记录 next 的选择和分派。两者可对应同一次交接。 |
| `turn_waiting`、`turn_ended` 与 `pause_result` | 分别表示等待在途操作、可处理的回答结束和暂停结果。unconfirmed 表示工作身份不足以确认结束。退出码或暂停记录不能替代独立验收 |

不要将压缩通知和恢复请求相加。没有原生触发记录时，不能仅凭恢复请求推断自动压缩。
工具返回也不能证明模型理解或采用了结果。

### 恢复待答问题

原对话还在时，直接在对话中答复。若宿主已经退出，普通恢复会给出待答问题的
`requestId`、轮次和尝试次数，以退出码 1 返回，保留原轮次。此时不会启动 Claude。
在项目目录中用 `node $Core inspect $LoopId --round N --json` 查看对应轮次的原问题，
将 `N` 换成轮次号。把实际编号和真实答复保存到项目外的 UTF-8 JSON 文件中。
Vault 会保留答复，请勿填写密钥等敏感信息。

```json
{"requestId":"oa-<实际编号>","response":"请使用已经签名的发行版。"}
```

```powershell
node $Adapter resume --workspace $Project --loopforge-cli $Core --loop-id $LoopId --answer-file "C:\operator\answer.json"
```

编号必须与当前待答问题匹配。答复后会在干净会话中继续原轮次、原尝试。
请勿同时传入 `--claude-session-id`、其他 JSON 输入或 `--current-user-instruction`。
如遇回执丢失，先查原轮次，已有答复时直接普通恢复。`--unattended` 仍会关闭后续求助入口。

## 5. 接入其他 MCP 服务

通过 `--mcp-config` 显式提供 Claude MCP 配置。例如准备
`mcp.json`，把路径替换为实际的 MCP 服务入口：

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
loopforge-adapter start --workspace "C:\work\my-project" --task "实现所需功能" --mcp-config "C:\work\mcp.json" --claude-runtime reuse
```

适配器生成临时副本并加入私有 LoopForge bridge，不改原文件，也无需
在 Claude 中另外注册 LoopForge。`loopforge-adapter` 是保留的 MCP
服务名，不要用它命名其他服务。用户、项目和插件原有的 MCP 注册
不会自动载入；需要的服务放进显式配置。相对脚本路径不自动重定位，
建议使用绝对路径。

## 6. 技能、配置与保留范围

### 固定能力背景（可选）

对任务中反复需要的少量技能说明或工具文档，可显式指定原始文件：

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --task "实现所需功能" --claude-runtime reuse --capability-file "C:\skills\review\SKILL.md" --capability-file "C:\tools\usage.md"
```

`--capability-file` 可重复，支持 start、resume 和精确 JSON 输入；相对路径
以启动适配器时的目录为准，不以 `--workspace` 为准。按配置顺序提供原文，
指向同一源路径的条目只提供一次。默认不预加载任何文件，未选技能仍走
普通的原生加载。应选择静态能力说明，不要传入上轮报告、工具结果或另一份任务计划。

适配器通过 Claude 原生的
[`--append-system-prompt-file`](https://code.claude.com/docs/en/cli-reference)
提供完整原文、源路径和内容哈希。合计上限为 **64 KiB UTF-8 字节**，包含
来源标记；文件缺失、空白、非法编码、含 NUL 或超限都会报错，不会静默
丢弃或截断。临时文件只是派生的启动快照，确认宿主退出后清理，不修改
原始文件，也不建立记忆库或工作 profile。

每次 `fresh_invocation` 前重读源文件指纹。未变化可继续 `/clear` 复用；
内容变化或不可读时，即使配置 reuse，也先确认旧宿主退出，再从当前原文
启动新宿主。文件仍无效则不启动下一调用。当前调用中的编辑不会立即改变
已加载背景，适配器也不会因此自行制造轮次或刷新边界。

原生验收已覆盖 restart 和 reuse：新会话的首次模型请求包含完整选定原文，
不含上轮提示、动态 LoopForge metadata 和动态工具结果。在受控测试里，无需额外调用 Skill/Read
来恢复这些资料；真实模型仍可能主动重读。预加载 `SKILL.md` 仅提供资料，
不等于原生技能激活；权限、hooks、配套文件和显式技能调用仍服从 Claude
的实时接口。文档内相对引用不重写，工具参数仍以实时 schema 为准。

这项功能让每轮开始时资料已经可见，仍然占用每轮上下文。它不证明模型
保留了理解、隐含习惯或供应商 KV 缓存，也不承诺 token、耗时和任务质量收益；
这些需要另行实测。

### 普通技能与宿主设置

用户和工作区 `.claude/skills` 的直接子技能目录以源目录链接方式
提供，调用名为 `loopforge-static:<技能名>`，同名时工作区优先。
启用插件的常规本地缓存中若包含技能，调用名保留为
`<插件名>:<技能名>`。不会激活原插件的运行时代码、顶层 hooks、
MCP 或自定义 agents。这里只保留技能可用性，不承诺下一会话还记得
上轮调用技能时展开的正文或使用经验。选择和调用技能仍由 Agent 决定。

插件技能只支持约定的缓存布局，缓存版本按目录字符串倒序选取，
不是完整复现 Claude 的插件安装注册表。祖先/嵌套技能发现、任意插件
位置和自定义 agent 不在当前加载范围。技能本身的 frontmatter、
配套脚本和显式调用行为保留，不能理解成对所有技能行为进行了净化。

启动时仅导入环境、模型、权限、沙箱及认证 helper 等运行配置；
源配置中的 hooks、自动记忆和输出风格不导入；同一 invocation 继续时仍保留
Claude 原生对话历史。自动记忆保持关闭，避免新 invocation 载入前一 invocation
的持久记忆。Claude 原生后台任务、workflows 和子 Agent 保持可用，适配器仅在
LoopForge 提交或会话切换时等待可追踪的工作结束。子 Agent 不能调用
LoopForge 治理工具。`CronCreate` 暂不可用，因为适配器无法观测计划任务何时
完全退出。

干净上下文不是空工作区，也不是操作系统沙箱。静态 `CLAUDE.md`、
技能、文件仍可能可用；Agent 主动读取旧文件、外部服务返回自己的
记忆、任意脱离宿主的进程或远程任务不由此边界保证。检测到 managed
配置会拒绝运行；其他企业策略也未认证。详细规则见
[宿主集成范围](./HOST-INTEGRATION.md)。

## 7. CLI 参数速查

使用 `loopforge-adapter help` 或根命令 `--help`；不支持 `start --help`。

| 参数 | 说明 |
| --- | --- |
| `--workspace DIR` | 目标工作区，默认当前目录 |
| `--claude-runtime restart\|reuse` | 宿主模式，默认 restart |
| `--timeout-seconds N` | 可选计时，从首次确认投递起算，到期请求暂停，默认不限时 |
| `--claude-session-id ID` | 仅用于 resume，指定恢复的 Claude 原生会话 |
| `--answer-file FILE` | 与 `resume --loop-id` 搭配，[恢复待答问题](#恢复待答问题) |
| `--unattended` | 关闭标准输入转发和新的人工求助 |
| `--terminal-input` | 通过终端投递开场提示，使用答复文件时自动启用 |
| `--lifecycle-log FILE` | 将运行事件元数据追加到 JSONL 文件 |
| `--mcp-config FILE` | 显式的普通 MCP 服务配置 |
| `--capability-file FILE` | 显式预加载 UTF-8 能力原文，可重复；渲染后合计不超过 64 KiB |
| `--loopforge-cli FILE` | 使用指定 LoopForge `dist/cli.js` |
| `--loopforge-command COMMAND`、`--loopforge-arg ARG` | 自定义 LoopForge 启动命令及可重复前缀参数；与 CLI 入口方式择一使用 |
| `--input-json JSON`、`--input-file FILE` | start 或 resume 的 JSON 对象，二选一。未指定原生会话时默认冷恢复 |
| `--task TEXT` | start 简便输入 |
| `--loop-id ID` | start/resume 简便输入 |
| `--constraint TEXT`、`--criterion TEXT` | start 简便输入，可重复 |
| `--invocation-lost`、`--current-user-instruction TEXT` | resume 简便输入。后者作为未核实转述保存，不授予权限 |

精确 JSON 输入不能与简便输入参数混用，但可与工作区、宿主、MCP
和 LoopForge 启动参数搭配。4.2.0 启动对象只接受 `task`、`loopId`、`constraints`、`criteria` 和 `criterionBindings`。需要引用计划时，可以在任务中明确让模型读取工作区内的文件。将下例保存为 `C:\work\start.json` 后使用 `--input-file` 启动。

```json
{"task":"阅读 plan.md 并修复两个导入入口","criteria":["导入结果中没有重复 ID"],"constraints":["保持公开 API 不变"]}
```

```powershell
loopforge-adapter start --workspace "C:\work\my-project" --input-file "C:\work\start.json"
```

## 8. 验证与排查

按[贡献与发布检查](./RELEASE-CHECKLIST.md)执行单元测试、真实
LoopForge MCP 测试及可选的原生 Claude 会话验收。原生验收使用本地
脚本 API 响应，不消耗真实模型密钥；它验证边界，不评估模型任务能力。

`Automatic boundary mode is unavailable` 表示宿主版本、参数、原生
PTY 或编译文件未满足要求；先检查 `claude --version`、安装是否完整
以及是否构建。`LoopForge was not found` 可用 `--loopforge-cli`
指定真实入口。managed 或 bare/safe mode 的错误不能通过忽略诊断解决。

`session confirmation timed out` 或退出未确认时，不要把“看起来已经
清屏”视为成功，先检查宿主和终端诊断，再通过 LoopForge 恢复。
Windows 上 `node-pty` 释放控制台时可能打印 `AttachConsole failed`；
验收中曾出现该提示但退出已确认且测试通过。真正缺少退出确认仍是失败。

`Claude submitted prompt does not match` 或提示词交付确认超时，表示
待交付输入没有得到确认。不要留在该会话里继续，也不要通过手工
删改提示词绕过比较，应使用重启或 LoopForge 恢复路径。
`same_invocation`、`same_round_retry` 都按普通 MCP 工具结果投递，不属于
启动提示词回执的范围；只有新 invocation 才等待新的 prompt 交付回执。
