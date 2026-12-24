# 同轮主动重开实验

[适配器试验入口](held-reopen.ts)　·　[七项检查](held-reopen.test.ts)

这是一个本地、单进程的接管原型。它调用真实 LoopForge MCP 和本仓库的 Supervisor，宿主使用可检查启停顺序的脚本实现。没有模型请求，没有新增对外 MCP 工具或 CLI 开关。既有产品行为不变。

## 复现

在已安装开发依赖的 LoopForgeAdapter 仓库根目录运行。下面采用本工作区布局，`LOOPFORGE_CLI` 指向已构建的 LoopForge 4.1.8 入口。只使用新建的系统临时工作区做实验，不接入已有任务。测试会回收各自的临时任务目录。

```powershell
$env:LOOPFORGE_CLI = (Resolve-Path -LiteralPath '..\New_Loopforge\LoopForge\loopforge\dist\cli.js').Path
$build = Join-Path -Path 'dist' -ChildPath ('held-check-' + [guid]::NewGuid().ToString('N'))
node node_modules/typescript/bin/tsc --project tsconfig.json --outDir $build
if ($LASTEXITCODE -ne 0) { throw 'TypeScript compile failed' }
node --test --test-concurrency=1 "$build/experiments/held-reopen.test.js"
```

如需一起运行另外五组相关回归，可使用下列命令。

```powershell
node --test --test-concurrency=1 "$build/experiments/held-reopen.test.js" "$build/test/supervisor.test.js" "$build/test/bridge.test.js" "$build/test/claude-runtime.test.js" "$build/test/claude-execution.test.js" "$build/test/e2e/lifecycle.test.js"
```

## 验证范围

- `prepare` 只生成绑定当前发起实例和预期句柄的一次性本地操作。执行时在 Supervisor 队列中再次核实。重用同一个操作只得到同一个结果。不同来源实例的旧操作被拒绝。
- 对持有的 L2，以普通重送方式取回原始提示，前后核对仍处于相同的运行状态、轮、尝试和事务。不请求失联恢复，不提交自评。普通 Dream 更新仍在本对话，只有独立的本地操作提出切换。
- 当前核心无法在不声明失联的前提下向 L0 或 L1 提供同轮独立开场。原型在调用 resume 前就会拒绝这两种情况。它也未向新对话传递独立的主动接管事件，原提示的基础原因不变。
- 脚本模拟错误轮号和交付失败，检查拒绝替换、条件暂停与提交数。最后一例用合成任务检查 L2、L1、L0 和普通重送的正文。字节数依赖实际路径，判断仅依赖正文包含关系及同版重送相等。
- 2026-12-23 在 Node.js 24.16.0、Windows、适配器 d42ca88 和核心 7079fd5 上通过 7 项新增检查，含相关回归共 79 项通过，无跳过。未执行真实模型长任务或原生 Claude 新工具联调。

## 正式接入前

核心需能显式编译同轮接管提示，保留实际进入事件及有效依据。适配器需对接主实例一次性执行准入，等待在途任务结束、隔离旧端写入、核实真实新会话与实际提示送达。未确认时先对账。跨重启幂等不能依赖内存中的操作对象。
