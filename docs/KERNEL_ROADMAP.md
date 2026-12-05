# Kovra 多引擎编排内核 · 功能演进计划（M1 → M4）

状态：当前内核路线图，更新于 2026-12-05（用户已确认；M1 已实现并在 Windows 受控基线验证通过，下一接力阶段为 **M2.1**）。

> **定位声明**：Kovra 不替代 Codex / Claude Code 的即时单轮交互体验，而是专注打造它们之上的 **异构多引擎编排与持续交付内核（Headless Orchestration Kernel）**；前端交互壳由 T3 Code（`../t3code`）或任意 IDE / CLI / MCP 客户端自由适配接入。

---

## 一、明确不做（Non-Goals / 防范围蔓延）

1. **不再把 `packages/web` 做成重型桌面 IDE**：保留轻量运维诊断页即可，日常对话与任务图体验交由外部壳层（如 T3 Code）承接。
2. **不和 Codex / Claude Code 卷 30 秒单轮问答速度**：所有内核优化优先服务 **5 分钟 ~ 数小时的多步骤、跨引擎、可验证交付任务**。
3. **不引入重型外部基础设施（Redis / 向量库 / Docker 强依赖）**：坚持 Node.js >= 24 原生 TypeScript + 内置 `node:sqlite`（WAL + FTS5）+ Git Worktree 零依赖单机可用。

---

## 二、阶段总览与当前进度

| 阶段 | 核心交付 | 状态 | 验收 / 关键文件 |
| --- | --- | :---: | --- |
| **M1** | Watchdog 7 项故障矩阵 + Apply-to-Local 修复 + Windows 进程树验收 + SQLite 租约与重启自愈 | **已完成（待 Linux/真实引擎补测）** | Windows 受控全仓 `160 pass / 0 fail / 5 POSIX skipped`；新增 [watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)、[lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts) |
| **M2** | 全链路 `EnginePolicy` + 401/限流真实健康熔断与动态路由 + 「实现→验证→异构审查→返修」流水线与 Evidence Bundle | **下一接力（从 M2.1 开始）** | 见下文 M2.1 → M2.3 |
| **M3** | SSE `Last-Event-ID` / `sinceSeq` 断点续推 + Brain `requestId` 持久化幂等 + `/tasks/:id/graph` 聚合快照 API | **待开始** | 见下文 M3.1 → M3.2 |
| **M4** | Gemini / OpenCode 驱动模板 + MCP 补齐 + 静默投机执行（Speculative Execution）+ 外部线程直通 | **待开始** | 衔接 [SUPER_AGENT_TODO.md](SUPER_AGENT_TODO.md) |

---

## 三、已完成：M1 内核可靠性与容灾自愈闭环（P0）

### M1.1 异常监控与跨引擎自动接力 7 项故障矩阵 — 已完成（受控矩阵）

- **代码改动**：
  - [packages/core/src/orchestrator.ts](../packages/core/src/orchestrator.ts)：
    - 修复 `executeSingleRun` 静默 EOF 假成功：流自然结束但未收到明确 `completed` 事件时，判为 `FAILED_ERROR` 并走故障转移/失败落账，绝不判 `COMPLETED`。
    - 故障转移/中止改为先记录 `pendingVerdict`、发 `abort` + `interrupt` 并排空旧流，**确认旧 Worker 退出后**再收口并返回 failover/abort。
    - 保证单次 run 仅发一次 `run.finished`，且严格保持 `watchdog.alert -> run.finished -> driver.cooldown -> handoff.triggered` 因果顺序。
    - `stallTimer` 移至前置 `baseCp` 之后启动、流循环结束后立即关闭，避免大仓库 checkpoint 阶段误触发停滞中断。
    - 修复 `local-readonly` 配置显式 `verifyCommand` 时跳过自动验证的回归。
  - [packages/core/src/watchdog.ts](../packages/core/src/watchdog.ts)：
    - 新增 `parseRetryAfterSec`，识别普通错误文本中的 `429` / `Retry-After` / `retry_after_ms` 并写入精确冷却秒数。
    - 引入 `headTailSignature` 覆盖 `tool_call` 参数与 `tool_result` 输出首尾，避免 `live-2` 类长命令分页读取被误杀为 `FAILED_LOOP`。
- **新增永久回归**：[tests/watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)（7 条测试覆盖矩阵 1a/1b/2/3/4/5/6/7）。

### M1.2 修复 Apply-to-Local 历史失败 + Windows 验收 — 已完成（Windows）

- **代码改动**：
  - [packages/worktree/src/git-worktree.ts](../packages/worktree/src/git-worktree.ts)：重写 `applyWorktreeToLocal` 变更过滤逻辑——基于 `git diff --name-status -z`，只跳过 `.kovra/`、经 `lstat`/`ls-tree` 确认指向本地仓库的实际 bootstrap 符号链接/联接、以及与本地仓库逐字节完全一致的 bootstrap 拷贝；使用分块 `GIT_LITERAL_PATHSPECS=1` 计算补丁，绝不丢失未建 symlink 时的合法新文件或含 `[id]` 等特殊字符路径的 tracked 修改。
  - [packages/core/src/super-brain.ts](../packages/core/src/super-brain.ts) & [packages/daemon/src/config.ts](../packages/daemon/src/config.ts)：新增 `KovraSuperBrain.close()` 并在 `runtime.close()` 关闭 SQLite 前调用；所有异步回调（Worker / DAG / Handoff / async `consult_peer`）加 `this.closed` 守卫，消除关闭后写入已关 DB 竞态。
- **验证与防回归**：
  - [tests/workspace-v2.test.ts](../tests/workspace-v2.test.ts) 第 240 行原断言（`status === 200`）原样保留并通过，另增 1 条边界回归（覆盖未生成 symlink 合法新文件与 `[id]` 特殊路径 tracked 修改）。
  - [tests/cancellation-processes.test.ts](../tests/cancellation-processes.test.ts) 新增 Windows 子进程树清理验证用例（`taskkill /T /F`）；[tests/dag-lifecycle.test.ts](../tests/dag-lifecycle.test.ts) 补齐 Windows `core.autocrlf=false` 与确定性事件同步门控。

### M1.3 SQLite 跨进程租约锁 + 崩溃重启自愈 — 已完成

- **代码改动**：
  - [packages/core/src/ledger-schema.ts](../packages/core/src/ledger-schema.ts) & [packages/core/src/ledger-store.ts](../packages/core/src/ledger-store.ts)：
    - 新增 `daemon_leases` 表与原子 `BEGIN IMMEDIATE` `acquireDaemonLease`、`renewDaemonLease`、`releaseDaemonLease`、`isProcessAlive`。
    - 区分 `replacedOwnerReason: "dead_local_pid" | "expired"`：仅确认本机旧 PID 已死时返回 `"dead_local_pid"`。
    - `reconcileStaleRuns` 仅在 `includeStopping: true`（即确认死进程接管）时自动收口 `STOPPING` 为 `CANCELLED` 并写 `task.recovered` 审计事件；新增 `recoverOrphanedStoppingTask` 供人工显式恢复。
  - [packages/daemon/src/server.ts](../packages/daemon/src/server.ts) & [packages/core/src/types.ts](../packages/core/src/types.ts)：
    - 启动强占租约、周期续租；续租返回 `false` 时立即标记 `leaseLost = true`、发射 `daemon.lease_lost`，并在 `GET /health` 暴露 `{ ok: false, leaseLost: true, lease }`。
    - 新增 `POST /tasks/:id/resume`（支持单任务与 DAG 父任务同步/异步续跑；拒绝 `DONE` 与运行中 DAG 返回 `409`；无死进程接管的孤立 `STOPPING` 必须显式传 `forceRecoverStopping: true`）。
- **新增永久回归**：[tests/lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts)（4 条测试）。

---

## 四、后续开发计划（下一位 Agent 接力清单）

### M2：多引擎智能协同与「可信交付流水线」（P1 · 立即接力）

> **阶段目标**：把“异构多引擎”从手动兜底升级为原生协同生产力——全链路策略可控、自动避开坏驱动、交付附带客观证据包。

#### M2.1 一等公民 `EnginePolicy`（全链路引擎策略契约）— **建议第一个开工**
- **痛点**：当前 `driverId` 仅约束首次 run，`maxFailovers=0` 只影响单次 `runTask`，DAG 冲突修复、父级最终验证修复、评审仍可能切到未授权引擎。
- **涉及模块**：
  - [packages/core/src/types.ts](../packages/core/src/types.ts)
  - [packages/core/src/router.ts](../packages/core/src/router.ts)
  - [packages/core/src/orchestrator.ts](../packages/core/src/orchestrator.ts)
  - [packages/core/src/dag-scheduler.ts](../packages/core/src/dag-scheduler.ts)
  - [packages/core/src/ledger-schema.ts](../packages/core/src/ledger-schema.ts) / [packages/core/src/ledger-store.ts](../packages/core/src/ledger-store.ts)
  - [packages/core/src/brain-tools.ts](../packages/core/src/brain-tools.ts) / [packages/cli/src/index.ts](../packages/cli/src/index.ts)
- **实施要点**：
  1. 扩展 `RoutingPolicy`（向后兼容旧 JSON）增加 `EnginePolicy` 字段：
     - `allowedDrivers?: string[]`（严格白名单，覆盖首次执行、故障接力、DAG 冲突修复、父级最终验证修复、交叉评审）；
     - `excludedDrivers?: string[]`（黑名单）；
     - `rolePreferences?: Partial<Record<AgentRole, string[]>>`（如 `implement: ["codex", "claude-code"]`, `review: ["claude-code", "codex"]`）；
     - `reviewerMustDiffer?: boolean`（交叉评审强制异构，若白名单内无异构引擎则明确失败/升级人类，不悄悄同模型自审）；
     - `maxFailovers` 显式透传至 CLI（`--max-failovers`）、HTTP API 与 Brain 工具参数。
  2. 支持项目级默认 `EnginePolicy`（落 `projects` 表）+ 任务级覆盖。
  3. 保持既有边界：未配置 `allowedDrivers` 时，单次 `driverId` 仍保留原有语义，避免破坏现有 `engine-selection.test.ts` 与 `dag-lifecycle.test.ts` 回归。
- **验收标准（DoD）**：新增 `tests/engine-policy.test.ts`，验证白名单/黑名单/角色优先队列在首次派发、Watchdog 故障转移、DAG 冲突修复、父级验证修复、交叉评审 5 个入口均严格生效。

#### M2.2 真实驱动健康熔断 + 实测指标路由（替换固定评分）
- **痛点**：像本机 `dsh` 二进制存在但返回 HTTP 401 时，每次派单都要先撞墙再切备用；`quota-balanced` 目前使用固定评分常量。
- **涉及模块**：
  - [packages/core/src/watchdog.ts](../packages/core/src/watchdog.ts)
  - [packages/core/src/router.ts](../packages/core/src/router.ts)
  - [packages/core/src/ledger-store.ts](../packages/core/src/ledger-store.ts)
  - [packages/core/src/orchestrator.ts](../packages/core/src/orchestrator.ts)
  - [packages/daemon/src/server.ts](../packages/daemon/src/server.ts)
- **实施要点**：
  1. 细化错误分类与冷却策略：
     - `AUTH_ERROR`（HTTP 401/403、Invalid API Key、Unauthorized）触发长冷却（默认 1800s）并标记健康态 `auth_failed`；
     - `RATE_LIMITED` 按 `Retry-After` 精确冷却；
     - `PROBE_TIMEOUT` 触发短冷却（默认 120s）。
  2. 新增 `POST /drivers/:id/reset-cooldown` 供配置修复后一键解除熔断。
  3. 基于 `runs` 表近 24h 实测数据计算动态路由指标（成功率、P50 耗时、平均 Token 消耗、当前冷却状态），替换 `quota-balanced` 的固定分；暴露 `GET /drivers/metrics`。
- **验收标准（DoD）**：单测验证 401 立即长冷却且下次派单 0ms 跳过、`reset-cooldown` 恢复、动态评分随成功率/耗时变化准确排序。

#### M2.3 「实现 → 客观验证 → 异构交叉审查 → 自动返修」交付流水线 + Evidence Bundle
- **痛点**：长任务无人值守交付需要确定性质量门禁和一目了然的合并证据，且 `FAILED` 任务人工复验通过后应能转正解锁 Merge Gate。
- **涉及模块**：
  - [packages/core/src/orchestrator.ts](../packages/core/src/orchestrator.ts)
  - [packages/core/src/peer-consultant.ts](../packages/core/src/peer-consultant.ts)
  - [packages/core/src/brain-tools.ts](../packages/core/src/brain-tools.ts)
  - [packages/daemon/src/server.ts](../packages/daemon/src/server.ts)
- **实施要点**：
  1. 固化 `DeliveryPipeline` 编排模式（`deliveryMode: "standard" | "verified" | "cross-reviewed"`）：`implement` → `verify`（失败自动返修最多 N 轮）→ `cross-review`（异构引擎只读审 diff 与验收条件，输出结构化 `PASS / CHANGES_REQUESTED` 与 `blockers`）→ 若有 blocker 自动定向 `repair` + **强制复验** → `READY_FOR_HUMAN`。
  2. **手动复验转正**：`FAILED` 任务（worktree 存在有效变更/commit）经 `verify` 返回 `exitCode === 0` 且允许转正（`promoteOnPass: true`）时，晋升为 `READY_FOR_HUMAN` 并清理 `failure`，解锁一键合并。
  3. 新增 `GET /tasks/:id/evidence`：聚合输出结构化 Evidence Bundle（`verdict`, `commits`, `diffStat`, `verification`, `crossReview`, `handoffs`, `deadEndsAvoided`, `usage`）。
- **验收标准（DoD）**：新增 `tests/delivery-pipeline.test.ts`，端到端验证「A 实现 → 验证失败返修 → 验证通过 → B 审查提 Blocker → A 修复复验 → B 通过 → 输出完整 Evidence Bundle」及「FAILED 手动复验转正」。

---

### M3：Headless 内核协议硬化（P2 · 让 T3 Code 及任意壳层零丢消息）

#### M3.1 SSE 持久化序号与断线补推（`Last-Event-ID` / `sinceSeq`）
- **涉及模块**：`ledger-schema.ts`、`ledger-store.ts`、`packages/daemon/src/server.ts`，以及伴生壳层 `../t3code/apps/server/src/orchestration-v2/Adapters/KovraAdapterV2.ts`。
- **实施要点**：
  1. 为所有广播到 `/events/stream` 的系统事件（含 `brain.message`、`brain.status`、`task.*`、`run.*`、`dag.*`、`daemon.lease_lost`）分配全局单调递增持久化 `stream_seq`，SSE 帧附带 `id: <stream_seq>`。
  2. `/events/stream?sinceSeq=N` 或 `Last-Event-ID: N` 连接时，先按序补推 `(N, latest]` 缺失事件再切实时流，并设置安全上限与截断提示。
  3. 在 T3 Code 侧保存消费游标，替代当前 2 秒全量 `/brain/state` 轮询兜底。
- **验收标准（DoD）**：新增 `tests/sse-replay.test.ts` 验证断线补推顺序严格、零重复、不丢 `brain.message`。

#### M3.2 Brain `requestId` 持久化幂等 + `/tasks/:id/graph` 聚合快照 API
- **涉及模块**：`super-brain.ts`、`ledger-schema.ts`、`packages/daemon/src/server.ts`。
- **实施要点**：
  1. `POST /brain/chat` 支持可选 `requestId` 持久化幂等表：同 `requestId` 并发请求复用在途 Promise，已完成请求直接回放缓存结果，绝不二次建任务/DAG。
  2. 新增 `GET /tasks/:id/graph`（与 `GET /sessions/:id/graph`）一次返回拓扑节点、依赖边、最新 run 进度、Evidence 摘要与 Token/耗时统计，供 T3 Code 任务图单请求渲染。
  3. 优化双模提示策略：轻量只读问答不强制拉隔离任务，复杂改动/多步研究进入 Mission / DAG 交付闭环。
- **验收标准（DoD）**：新增 `tests/brain-idempotency.test.ts` 验证重复/并发 `requestId` 仅执行一次工具与任务创建。

---

### M4：驱动生态扩展 & 无人值守放大器（P3）

1. **驱动生态扩展**：内置 **Gemini CLI / OpenCode** 驱动配置模板，统一所有驱动 `usage`（input/output/cache tokens）上报；MCP Server 补全 Evidence Bundle、`EnginePolicy`、任务 `resume` 工具。
2. **静默投机执行（Speculative Execution）**：见 [SUPER_AGENT_TODO.md](SUPER_AGENT_TODO.md) TODO-1（`visibility: "normal" | "speculative"`，验证通过才浮出通知，失败静默销毁 worktree）。
3. **外部线程直通（Thread Pass-through）**：见 [SUPER_AGENT_TODO.md](SUPER_AGENT_TODO.md) TODO-2（`thread_subscriptions` 表直通 PR Review / IM 话题至原 Worker）。
