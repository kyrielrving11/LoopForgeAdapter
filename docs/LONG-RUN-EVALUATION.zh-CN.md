# 长任务对照实验方案

状态：LoopForge 4.1.0 兼容性回归和预定三对序列已完成。4.1.0 的全量
测试、适配器回归均通过；有效样本仍主要只提交 1 轮，或在第一次提交前
被 provider 预算打断，因此没有得到宿主复用收益或连续性结论。

## 要回答的问题

第一阶段比较 `restart` 与 `reuse`：两者都遵守 LoopForge 的干净
调用契约，主要检验宿主复用是否降低开销、是否引入状态残留或不稳定。
不能把它们的差异解释成“清空上下文与保留对话”的差异。

第二阶段才评估任务连续性：观察经过多轮清空后，Agent 是否重复调查、
遗漏已提交发现，或无法利用已提供的 Working Memory。先找具体案例，
再决定是否调整同一份提交记录的确定性投影；不新增适配器记忆库。

## 固定任务与实验夹具

使用独立的 TypeScript 示例项目，不在 LoopForge 或适配器源码目录中
执行任务。固定目标如下，作为新 loop 的 operator 输入：

> 实现一个本地依赖任务运行器。输入为 JSON 任务图；校验重复 ID、
> 缺失依赖和环；按确定顺序调度可运行任务，遵守并发限制；支持失败
> 重试、失败依赖的跳过、运行取消和超时；输出结构化事件与最终结果。
> 提供程序 API 与读取 JSON/输出 JSONL 的 CLI，并说明失败退出码。
> 使用 TypeScript、Node.js >=18、零运行时依赖。任务拆分、轮次边界、
> 工具选择和是否完成由 Agent 决定，按 LoopForge 实时指导提交。

正式执行前，需要将以下夹具内容实现并冻结为一个 Git 提交：

- 最小项目骨架、明确的 API/输入输出规范、示例和运行命令。
- 覆盖图校验、确定顺序、并发、重试、跳过、取消、超时、CLI 的
  固定验收测试；取消和超时使用受控时钟或同步点，避免依赖短暂等待。
- 一个说明测试运行方式的静态技能及一个无会话记忆的本地工具服务，
  用于观察技能可用性和 MCP 启动行为。内容与版本在各组完全相同。
- 按当前 LoopForge 支持的配置绑定独立 after-phase 验证命令，固定
  测试入口及配置。Agent 的成功报告不代替命令观察。

夹具位于 `C:/Users/Dell/Desktop/Loopforge/long-run-fixture`。4.0.8 基线
提交为 `f1ba827e566037ae01b056bdcfa9253920f2a139`；LoopForge 4.1.0
要求 policy schema 11，因此正式 4.1.0 样本使用重新冻结的提交
`cf36b455dfa6f814360bea45e81687e482adcdb9`（仅将 `loop_policy.json`
的版本从 10 改为 11）。首轮源文件只有类型和 API 桩；基线
`tsc -p tsconfig.json` 通过，完整 acceptance 按预期失败。
正式可行性任务文本 SHA-256 为
`48410e5cdac11b1c5ddc02e626a649ae940506d1cbf12c6c73ddce35b7ca7fb3`。
after-phase 命令为 `node scripts/acceptance-runner.cjs`；它先构建再运行
固定验收。每轮 MCP `check` 调用同一入口。独立终验命令为
`node scripts/final-acceptance.cjs`。
如果试跑暴露规范问题，修订后重新冻结，不在正式比较中途改题。

## 对照条件

| 项目 | A 组 | B 组 |
| --- | --- | --- |
| 宿主模式 | `restart` | `reuse` |
| 模型 | `deepseek-flash[1m]` | 相同模型与 provider 配置 |
| 初始代码、验收与静态技能 | 冻结的夹具提交 | 同一提交的独立副本 |
| LoopForge、适配器、Claude、Node | 固定版本/提交 | 完全相同 |
| 上下文契约 | 按 LoopForge 返回值执行 | 完全相同 |
| 初始历史 | 新工作区、新 loop，无旧 Vault | 独立新工作区、新 loop，无旧 Vault |

先跑一对检查可行性，再按 A1、B1、B2、A2、A3、B3 的预定顺序
取得三对样本。每次都从冻结夹具开始，不能把前一组完成的代码或
工具服务内存带进后一组。每个 run 中服务按本组宿主模式正常存活。

### 可行性对结果（2026-11-14）

| 样本 | 模式 | 总耗时 | provider 请求 | input / cache-read / output | 提交轮次 | changed paths | 独立终验 | Claude PID / MCP 启动 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| A0 | `restart` | 137.6 s | 19（HTTP 200） | 25,279 / 347,008 / 21,276 | 1 | 1 | 通过 | 1 / 1 |
| B0 | `reuse` | 117.6 s | 19（HTTP 200） | 22,669 / 397,056 / 18,216 | 1 | 3 | 通过 | 1 / 1 |

LoopForge 两组均为 `completed`、machine-backed success 且 after-phase
命令通过。Provider 报告的费用为 `unknown`。两组只观察到一个干净会话，
没有经过轮次边界，所以耗时差不能解释为 `reuse` 的跨轮收益；模型生成
的代码路径数和 token 使用也不同。按预设边界，此任务未产生长轮次证据；
在该次可行性运行时正式 A1/B1、B2/A2、A3/B3 尚未开始。可行性原始记录在
[`experiments/results/long-run-feasibility-2026-11-14/`](../experiments/results/long-run-feasibility-2026-11-14/)。

早期夹具修订中的两次试跑也保留在该目录，明确排除在上述结果之外：
一次夹具基线误含完整实现，模型无代码改动；另一次发生在 lifecycle
日志和 post-run 汇总修复前，provider 汇总未落盘。正式 A0/B0 均从上述
冻结 API 桩提交的独立 clone 启动。

无预算复跑不再传 `--max-rounds 30`，使用 policy 的默认 round 上限；
也不设置 provider 输出 token 或累计 token 预算。仍保留每次 15 分钟的
外部执行上限、64 次请求的失控保护和 180 秒单请求 watchdog。它们是
运行安全边界，不是任务完成要求。不得人为切小工作或强迫 Agent 继续。
若实际轮次太少，记录为“长轮次证据不足”；后续另立更大的固定任务，
不能在现有 loop 中改写 operator acceptance。

### LoopForge 4.1.0 兼容性与三对序列（2026-11-16）

4.1.0 工作树的 `npm test` 为 1391/1391 通过；适配器最新 `npm test` 为
63/63 通过。直接用旧 policy schema 10 启动 MCP 会得到
`policy_invalid`，所以旧夹具的第一轮尝试 `A1/B1`（结果目录
`long-run-4.1.0-2026-11-16/` 和 `...-retry1/`）排除为版本不兼容，
没有计入正式序列。更新并冻结 schema 11 后，正式运行固定为
LoopForge 4.1.0、Claude Code 2.1.325、Node.js 24.16.0、
`deepseek-flash[1m]` 和夹具提交 `cf36b45`。

| 样本 | 模式 | 状态 | 耗时 | provider 请求 | 提交轮次 | 独立终验 | 失败/备注 |
| --- | --- | --- | ---: | ---: | ---: | --- | --- |
| A1 | `restart` | 失败 | 157.9 s | 24 | 0 | 通过 | 达到 500k 输入预算 |
| B1 | `reuse` | 完成 | 150.3 s | 19 | 1 | 通过 | 仅一轮，长轮次证据不足 |
| B2 | `reuse` | 完成 | 168.7 s | 17 | 1 | 通过 | 仅一轮，长轮次证据不足 |
| A2 | `restart` | 失败 | 124.0 s | 9 | 0 | 未通过 | Claude 输出超过 4096 上限，round 保持 paused |
| A3 | `restart` | 失败 | 123.3 s | 8 | 0 | 未通过 | Claude 输出超过 4096 上限，round 保持 paused |
| B3 | `reuse` | 失败 | 128.6 s | 8 | 0 | 未通过 | Claude 输出超过 4096 上限，round 保持 paused |

正式结果原始记录在
[`experiments/results/long-run-4.1.0-2026-11-16-v11/`](../experiments/results/long-run-4.1.0-2026-11-16-v11/)、
[`...-pair2/`](../experiments/results/long-run-4.1.0-2026-11-16-v11-pair2/)
和
[`...-pair3/`](../experiments/results/long-run-4.1.0-2026-11-16-v11-pair3/)。
每个正式 run 都确认启动 1 个 Claude 宿主和 1 个 workload MCP 服务；没有
任何成功 run 跨越清空后的第二轮，因此不能比较 `restart` 与 `reuse` 的
跨轮开销、状态残留或连续性。A1 的终验通过只说明模型写入了可验收代码，
不改变 LoopForge 未提交这一事实。

### 取消 provider 输出预算后的复跑（2026-11-16）

`A4/B4` 已移除输出上限和累计 token 预算，但仍受旧的 45 秒单请求
watchdog 影响；两次都在 provider 流未完成时失败，排除为 watchdog
诊断样本。随后将长任务 watchdog 调整为 180 秒，并完全移除
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、累计 token 检查和 `--max-rounds 30`，
得到以下正式复跑：

| 样本 | 模式 | 状态 | 耗时 | provider 请求 | 提交轮次 | 独立终验 |
| --- | --- | --- | ---: | ---: | ---: | --- |
| A5 | `restart` | 完成 | 164.4 s | 17 | 1 | 通过 |
| B5 | `reuse` | 完成 | 116.5 s | 11 | 1 | 通过 |

原始记录在
[`A4/B4`](../experiments/results/long-run-4.1.0-2026-11-16-uncapped/summary.json)
和
[`A5/B5`](../experiments/results/long-run-4.1.0-2026-11-16-uncapped-timeout180/summary.json)。
取消预算后两种宿主模式都能完成首轮，但仍没有任何成功运行跨越第二轮，
所以这只能说明之前的 4096 输出限制确实是人为干扰，仍不足以比较
`restart` 与 `reuse` 的跨轮收益。

## 记录什么

| 观察 | 来源与解释 |
| --- | --- |
| 提交轮次、尝试、恢复和最终状态 | LoopForge 的 committed history 与只读视图；不另计一个进度 |
| 验收命令结果 | LoopForge 命令观察及一次独立的最终复核；Agent 声明单独标注 |
| 总耗时、宿主启动/切换/交付等待 | 宿主侧单调时钟和生命周期诊断；不把时间作为轮次边界 |
| 宿主与 MCP 启动、切换失败、回退 | 测试夹具进程事件及适配器诊断 |
| token、费用和缓存命中 | provider/宿主确实暴露的记录；没有则标 unknown，不按进程复用推断 |
| 反复读同一文件或调用同一技能 | 人工复核宿主现有记录；相同路径与内容哈希只是候选，不能自动判为无效重复 |
| 丢失的重要发现 | 对照原提交、当轮实际 prompt artifact 和后续行为的具体案例 |

不为取数给运行时新增 transcript 存储、自动摘要、工具输出语义分析
或强制 provider 网关。无法取得的数据明确缺失；必要的测量扩展需
单独实现为可关闭的宿主诊断，不参与 LoopForge 的提交和成功判断。
实验报告是离线评估产物，不能回流为额外进度、契约或记忆来源。

## 如何分析连续性问题

对每个“又调查了一次”的案例，按原始记录区分：

1. 发现未被 Agent 提交，下一调用本来就没有获得保证。
2. 发现已提交，但离开窗口、被截短或整个 Working Memory 未渲染。
3. 相关内容已在当轮提示中，Agent 仍重复调查或误解。
4. 文件/服务发生了变化，重新读取实际有必要。

语义判断由人工或明确标为 Agent 分析的复核承担。适配器不能据此
自动挑选记忆；LoopForge 也不能把分析报告提升为机器证据。
尤其不能把正常的状态复查全部统计成“遗忘”。

## 失败与结论边界

输入不一致、切换未确认或退出未确认都记录为失败，不手工补回车、
篡改 prompt 或绕过 admission 把 run 修成成功。按正常恢复机制
继续时，保留原失败与恢复成本，不删除样本。暂停、超时和 provider
不可用分别记录，不将失败观察过滤掉。

报告逐对给出原始结果，再给出中位耗时与范围；失败率单独展示，
不能只平均成功样本。样本少时不作统计显著性结论。三对样本仍不足
以宣称所有项目、平台或模型都获益。

如果日后加入普通 Claude 连续对话作为参考组，要明确其缺少
LoopForge 治理这一混杂因素。适配器必须尊重 LoopForge 的
`fresh_invocation`，只在 `same_invocation` / `same_round_retry` 时继续
已有 Claude session。

优先根据证据选择后续工作：交付故障改传输，服务状态残留改明确的
服务生命周期策略，环境漂移改版本/内容一致性校验；只有已提交信息
在投影中丢失的具体案例，才用于讨论 LoopForge 的投影调整。
