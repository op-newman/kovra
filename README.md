# Kovra

**Kovra** 是一个异构 Super-Agent 编排与跨 Agent 接力系统（Heterogeneous Super-Agent Orchestrator）。

它将**任务状态账本、共享记忆、Git Worktree 隔离、事件调度与 Watchdog 看门狗**收归统一内核，把 **Codex CLI、Claude Code、`dsh`（DeepSeek Harness）** 及任意 **ACP（Agent Client Protocol）** 智能体抽象为可热插拔、可无缝接力、可交叉协同的执行引擎。

## 核心特性（V0 MVP）

- **状态与引擎解耦（SQLite WAL Task Ledger）**：任务目标、决策日志、踩坑黑名单（Dead-Ends）、执行历史与交班记录全部持久化在 `.kovra/kovra.db`，不再锁死在单个 Agent 的私有会话里。
- **自动配额容灾与无缝接力（Watchdog + Handoff Compiler）**：当某 Agent 触发限流（`429`）、额度耗尽、死循环或停滞超时时，Watchdog 自动将其移入冷却池，编译结构化交班单（Handoff Pack + 实时 `git diff` 快照），并在同一 Git Worktree 上无缝切换至备用 Agent 续跑。
- **异构协同与交叉评审（Cross-Model Review）**：支持强制异构的“实现 $\rightarrow$ 客观验证闸门 $\rightarrow$ 异构模型 Review $\rightarrow$ 自动回炉修复”闭环。
- **ACP + 原生 Headless 双轨驱动**：
  - `codex`（`codex exec --json`）
  - `claude-code`（`claude -p --output-format stream-json`）
  - `dsh`（DeepSeek Harness ACP JSON-RPC / Headless）
  - 通用 `AcpAgentDriver`（支持任意标准 ACP 智能体）
- **一键安全合并闭环（Merge Gate）**：在 Web 指挥台审完 Live Diff 后一键「✓ 合并到主分支」（内置脏主分支保护、验证闸门校验、合并冲突自动 `--abort` 回滚与合并后清理 Worktree）。
- **Super-Agent 主动事件驱动与触达**：内置持久化触发器（L0 零消耗 `command_watch` 命令监控 + 定时巡检）、GitHub Webhook（含 HMAC-SHA256 验签与 L0 降噪过滤），以及飞书 / Telegram / 通用 Webhook 主动通知推送。
- **零外部运行时依赖**：基于 Node.js 24 原生 TypeScript 执行与内置 `node:sqlite`，开箱即用。

## 快速开始

需要 **Node.js >= 24.0.0** 和 **Git**。

```bash
# 1. 初始化当前仓库的 Kovra 配置
node ./bin/kovra.mjs init

# 2. 探测本机已安装的异构 Agent 驱动与健康状态
node ./bin/kovra.mjs drivers

# 3. 动态 Super-Agent 自主编排（Router 按需组合 dispatch / consult / handoff / verify / escalate）
node ./bin/kovra.mjs auto "重构鉴权模块并补齐单元测试" --verify "npm test"

# 4. 或直接指定引擎运行单任务（依然享受 Watchdog 429 自动接力）
node ./bin/kovra.mjs run "修复并发竞态 Bug" --driver codex --verify "npm test"

# 5. 轻量跨模型咨询（只读审 diff，不改文件）
node ./bin/kovra.mjs consult <task-id> "这段锁逻辑有没有死锁风险？" --with claude-code

# 6. 随时手动把任务接力给另一个 Agent
node ./bin/kovra.mjs handoff <task-id> --to claude-code --note "请继续补齐边界测试"

# 7. 回复挂起的人类审批并恢复执行
node ./bin/kovra.mjs answer <task-id> "选方案 A，保持向后兼容" --resume

# 5. 查看任务账本与交班记录
node ./bin/kovra.mjs status
node ./bin/kovra.mjs status <task-id>

# 6. 启动本地 Super-Agent Daemon 与 Mission Control 看板
node ./bin/kovra.mjs daemon start --port 4318
```

## 目录结构

```text
kovra/
├── bin/kovra.mjs        # CLI 入口
├── packages/
│   ├── core/            # Task Ledger (SQLite)、Event Bus、Handoff Compiler、Watchdog、Router、Orchestrator
│   ├── worktree/        # Git Worktree 隔离、现场快照与 Verification Gate
│   ├── drivers/         # ACP Client + Codex / Claude Code / DSH / Mock 驱动
│   ├── daemon/          # 本地常驻控制面 HTTP/SSE API 与 Mission Control 页面
│   └── cli/             # `kovra` 命令行界面
└── tests/               # 端到端集成测试（自动配额接力、交叉评审、Daemon API）
```

## 运行测试

```bash
node --test tests/*.test.ts
```
