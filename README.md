# Kovra

**Kovra** 是一个异构 Super-Agent 编排与跨 Agent 接力系统（Heterogeneous Super-Agent Orchestrator）。

它将**任务状态账本、共享记忆、Git Worktree 隔离、事件调度与 Watchdog 看门狗**收归统一内核，把 **Codex CLI、Claude Code、`dsh`（DeepSeek Harness）** 及任意 **ACP（Agent Client Protocol）** 智能体抽象为可热插拔、支持执行接力与交叉协同的执行引擎。

## 当前状态与文档

更新：2026-12-05。当前 `main` 已合入 **M1 内核可靠性与容灾自愈闭环**（Watchdog 7 项故障矩阵、Apply-to-Local 历史 409 修复、Windows 进程树验收、SQLite 跨进程租约与重启自愈），Windows 受控全仓回归已达 **160 pass / 0 fail / 5 POSIX skipped**；下一步进入 **M2（全链路 EnginePolicy、真实健康熔断与可信交付流水线）**。

- [开发交接与下一步](docs/HANDOFF.md)：最新进度、Code Review 结论、必须保留的行为及 M2.1 接力入口。
- [内核功能演进计划](docs/KERNEL_ROADMAP.md)：M1 → M4 详细架构定位、模块拆分与验收标准。
- [验证结果与复跑方法](docs/VALIDATION.md)：最新 Windows 基线、历史 Linux 基线、真实模型运行失败样例和覆盖边界。
- [文档时效与历史报告](docs/DOCUMENTATION_STATUS.md)：哪些内容已经过期，哪些只是历史分支评估。
- [Agent 工作入口](AGENTS.md)：其他开发 agent 接手时先读这里。

## 核心能力

- **状态与引擎解耦（SQLite WAL Task Ledger）**：任务目标、决策日志、踩坑黑名单（Dead-Ends）、执行历史与交班记录全部持久化在 `.kovra/kovra.db`，不再锁死在单个 Agent 的私有会话里。
- **配额容灾与执行接力（Watchdog + Handoff Compiler）**：识别限流（含普通错误文本 429 与 `Retry-After`）、额度、循环、停滞与静默 EOF 假成功，记录冷却并编译结构化交班单及工作区快照；在确认旧执行退出后安全接力备用引擎（已完成 7 类受控故障矩阵回归，Linux 与真实多引擎长跑待补）。
- **跨进程租约与重启自愈（SQLite Lease & Recovery）**：基于 `daemon_leases` 防止同仓库双 Daemon 冲突调度；本机死进程接管自动收口孤立任务，心跳丢租通过 `GET /health` 暴露，并支持 `POST /tasks/:id/resume` 断点续跑。
- **协同与交叉评审（Cross-Model Review）**：支持实现、验证、评审和返修流程；默认自动选择不同执行引擎做交叉评审，显式指定 reviewer 时以指定参数为准。
- **按依赖并行开发（Task DAG）**：下游等待依赖成果完成集成后启动，子任务独立工作区、父分支串行集成；父级验收约束传入实际 Worker 提示。配置父级验证命令后，DAG 会执行最终验证，修复后必须复验。
- **执行互斥与取消确认**：同任务及同真实工作目录受生命周期占用保护；`STOPPING` 表示正在停止，确认执行退出后才进入 `CANCELLED`，取消后的迟到结果不能重新完成任务。
- **ACP + 原生 Headless 双轨驱动**：
  - `codex`（`codex exec --json`）
  - `claude-code`（`claude -p --output-format stream-json`）
  - `dsh`（DeepSeek Harness ACP JSON-RPC / Headless）
  - 通用 `AcpAgentDriver`（支持任意标准 ACP 智能体）
- **一键安全合并闭环（Merge Gate）**：在 Web 指挥台审完 Live Diff 后一键「✓ 合并到主分支」（内置脏主分支保护、验证闸门校验、合并冲突自动 `--abort` 回滚与合并后清理 Worktree）。
- **Super-Agent 主动事件驱动与触达**：内置持久化触发器（L0 零消耗 `command_watch` 命令监控 + 定时巡检）、GitHub Webhook（含 HMAC-SHA256 验签与 L0 降噪过滤），以及飞书 / Telegram / 通用 Webhook 主动通知推送。
- **运行时使用 Node.js 原生能力**：基于 Node.js 24 原生 TypeScript 执行与内置 `node:sqlite`；Agent CLI、对应登录配置及 Web Brain 的模型连接需要另外准备。

## 快速开始

需要 **Node.js >= 24.0.0** 和 **Git**。

```bash
# 1. 初始化当前仓库的 Kovra 配置
node ./bin/kovra.mjs init

# 2. 探测本机已安装的 Agent 驱动（探测通过不等于登录、额度或真实任务可用）
node ./bin/kovra.mjs drivers

# 3. 动态 Super-Agent 自主编排（Router 按需组合 dispatch / consult / handoff / verify / escalate）
node ./bin/kovra.mjs auto "重构鉴权模块并补齐单元测试" --verify "npm test"

# 4. 或指定单任务的首次执行引擎（后续仍可按路由策略故障转移）
node ./bin/kovra.mjs run "修复并发竞态 Bug" --driver codex --verify "npm test"

# 5. 轻量跨模型咨询（只读审 diff，不改文件）
node ./bin/kovra.mjs consult <task-id> "这段锁逻辑有没有死锁风险？" --with claude-code

# 6. 随时手动把任务接力给另一个 Agent
node ./bin/kovra.mjs handoff <task-id> --to claude-code --note "请继续补齐边界测试"

# 7. 回复挂起的人类审批并恢复执行
node ./bin/kovra.mjs answer <task-id> "选方案 A，保持向后兼容" --resume

# 8. 查看任务账本与交班记录
node ./bin/kovra.mjs status
node ./bin/kovra.mjs status <task-id>

# 9. 启动本地 Super-Agent Daemon 与 Mission Control 看板
node ./bin/kovra.mjs daemon start --port 4318
```

看板默认地址为 `http://127.0.0.1:4318/`；`GET /health` 查看服务状态，`GET /drivers` 查看驱动探测与最近执行记录。

CLI `auto` 使用 SuperRouter 和本机 Agent 驱动；Web Brain 使用单独配置的模型 API。Web Brain 可通过看板或 `/brain/config` 配置，也支持 `KOVRA_BRAIN_*` 环境变量，具体默认值见 [daemon 配置](packages/daemon/src/config.ts)。

`--driver codex` 指定首次选择，不是整个任务及 DAG 修复链的永久引擎白名单。`routingPolicy.maxFailovers=0` 可关闭一次任务执行的自动故障转移，当前 CLI 没有 `--max-failovers` 参数；完整边界见[交接说明](docs/HANDOFF.md)。

## 工作区与完成状态

| 工作区模式 | 用途 |
| --- | --- |
| `local-readonly` | 在项目目录进行只读分析 |
| `local-inplace` | 直接修改本地项目，使用写锁和隐藏 checkpoint |
| `isolated` | 隔离 Git Worktree；可使用命名分支或 detached 工作区，适用于功能开发和 DAG |

`READY_FOR_HUMAN` 表示待人工验收，不表示已合并到主分支。DAG 子节点只有集成成功才记录 `DONE` 与 `integratedAt`，下游据此解锁。未配置父级 `verifyCommand` 时，不执行父级最终验收命令；子节点可以有自己的测试。

## 目录结构

```text
kovra/
├── bin/kovra.mjs        # CLI 入口
├── packages/
│   ├── core/            # Task Ledger (SQLite)、Event Bus、Handoff Compiler、Watchdog、Router、Orchestrator
│   ├── worktree/        # Git Worktree 隔离、现场快照与 Verification Gate
│   ├── drivers/         # ACP Client + Codex / Claude Code / DSH / Mock 驱动
│   ├── daemon/          # 本地常驻控制面 HTTP/SSE API 与 Mission Control 页面
│   ├── web/             # Web 看板、输入草稿与状态反馈、Diff/预览
│   └── cli/             # `kovra` 命令行界面
├── tests/               # 自动化测试：受控驱动、临时 Git 仓库、HTTP、进程及前端行为
├── docs/                # 当前交接、验证结果及历史文档时效
└── AGENTS.md            # 开发 agent 工作入口
```

## 运行测试

```bash
node --test tests/*.test.ts
npm run typecheck
node --check packages/web/app.js
```

类型检查需要可用的 TypeScript 编译器，本次使用 `5.9.3`。若环境没有 `tsc`，可执行 `npm exec --package=typescript@5.9.3 -- tsc -b`。默认自动化测试不调用真实模型；测试规模、已知失败和真实模型验收的范围见[验证文档](docs/VALIDATION.md)。

`.kovra/` 是被 Git 忽略的本机运行数据。其他 agent 拉取仓库后应以 `docs/` 中的交接为准；历史 `.kovra/evaluation` 报告中的“未提交”“待修复”和旧测试总数可能已经过期。
