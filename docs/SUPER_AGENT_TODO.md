# Super-Agent 演进待办（对标 DeepSeek 构想）

更新：2026-12-05（已整合进 [KERNEL_ROADMAP.md](KERNEL_ROADMAP.md)；TODO-5 中租约锁与重启恢复已在 M1.3 完成，其余并入 M2/M4）
状态：**M4 长期设计草案**

本文记录 Kovra 对标 DeepSeek Super-Agent 构想（`DeepSeek Harness` / 打破“人类注意力瓶颈与会话牢笼”）后的能力盘点与待办事项，重点沉淀 **静默投机执行** 与 **线程直通** 的核心设计思路，供后续评审和拆解实施。

---

## 一、DeepSeek Super-Agent 9 项关键能力现状盘点

| # | 能力点 | 当前状态 | Kovra 对应模块 / 说明 |
| :-: | --- | :-: | --- |
| 1 | Router / Worker 双层分离 | 已完成 | `packages/core/src/super-brain.ts` + `orchestrator.ts` + `git-worktree.ts`（含多会话与项目作用域） |
| 2 | 异步非阻塞编排（`start/stop`） | 已完成 | `dispatch_task` / `dispatch_dag` / `consult_peer(async)` + 执行锁与 `STOPPING -> CANCELLED` 协议 |
| 3 | 事件驱动动态批处理（Dynamic Batching） | 已完成 | `enqueueExternalEvent` 1000ms 合批窗口 + 按来源会话路由 + 重复状态去重 |
| 4 | 外部看门狗与自愈（Watchdog & Self-Healing） | 已完成 | `packages/core/src/watchdog.ts` + `handoff-compiler.ts`（429/卡死/震荡检测与自动跨引擎接力） |
| 5 | 事件驱动 + 快慢双路径过滤（Fast / Slow Path） | 进行中 | `packages/daemon/src/event-engine.ts` 已有 `command_watch` / `interval_prompt` / GitHub Webhook，缺少入站 IM 多渠道与可编程过滤规则 |
| 6 | 算存分离与常驻持久化 | 进行中 | SQLite WAL 账本 + 隐藏 Git Checkpoint；仍为单机本地 Daemon，缺多 Daemon 租约锁与远端算力解耦 |
| 7 | 跨会话 / 跨渠道长期记忆 | 已完成（本地闭环） | SQLite FTS5 `recall_fts`（`trigram` + 2 字短词回退）+ 热/冷置顶分层 + `usageCount` 引用衰减 + Chain of Recall（`recall_memory` + `get_session_excerpt`）+ Web 记忆库面板；跨外部渠道实体绑定随 TODO-3 扩展 |
| 8 | **线程订阅与事件直通（Thread Pass-through）** | **待办（高优）** | 外部事件目前全部先经 `KovraSuperBrain`，尚未建立外部线程到活跃 Worker 的直通订阅表 |
| 9 | **静默投机执行（Speculative Execution）** | **待办（高优）** | 目前所有任务均显式建卡并在失败时唤醒 Brain/发通知，缺少“成了再通知、失败静默销毁”的影子模式 |

> 注：Kovra 相比单引擎原型的既有优势（异构多引擎热接力、Task DAG 并行编排与自动冲突解决、无感 3 级 Worktree 隔离策略）继续保留并作为底层底座。

---

## 二、重点待办清单（待后续讨论）

### [ ] TODO-1：静默投机执行（Speculative Execution）

**核心目标**：极致保护人类注意力——遇到不确定能否解决的 CI 告警、测试退化或新 Issue，先在后台静默复现和试修；**只有验证通过才浮出桌面打扰人，失败则静默销毁零噪音**。

**初步设计要点**：
- **任务可见性模式**：在 `TaskLedger` 增加 `visibility: "normal" | "speculative"`（以及 `speculativeBudget`：最大耗时、最大重试/交接次数）。
- **静默执行闭环**：
  1. `event-engine` 触发器支持配置 `mode: "speculative"`，在隔离 Worktree 悄悄创建任务，不推送通知、不主动抢占主对话和默认任务栏焦点。
  2. Worker 执行复现 → 修复 → 运行确定性 `verifyCommand`。
  3. **成功转正**：若 `verifyCommand` 退出码为 0，自动将任务从 `speculative` 升级为 `normal` + `READY_FOR_HUMAN`，向对应会话与外部通知渠道汇报可一键合并的 Diff / PR。
  4. **失败静默回收**：若验证失败、无法复现或超出预算，自动清理隔离 Worktree，将任务归档为 `SPECULATIVE_DISCARDED`（仅在独立后台日志可查），**不唤醒 `KovraSuperBrain`，不发任何告警通知**。

**后续需讨论的问题**：
- 静默任务并发上限（如全局最多同时跑 1–2 个投机任务，避免抢占正常开发任务的配额与本机 CPU）。
- UI 呈现位置：是否在侧栏底部折叠一个“静默历史”入口，方便用户偶尔回溯被自动丢弃的尝试。
- 哪些事件源默认开启投机模式（例如：`command_watch` 失败、GitHub CI failed、带特定 label 的 Issue）。

---

### [ ] TODO-2：线程订阅与事件直通（Thread Subscriptions / Pass-through）

**核心目标**：当 `KovraSuperBrain` 派发 Worker 接管某个外部线程（如某 GitHub PR、某飞书话题、某告警工单）后，后续同一线程的新事件**绕过主脑直接投递给该 Worker**，节省 Router Token 与响应延迟，并避免污染主脑全局上下文。

**初步设计要点**：
- **订阅表持久化**：在 `packages/core/src/ledger-store.ts` 新增 `thread_subscriptions` 表：
  - `id`、`channel`（如 `github` / `feishu` / `webhook`）、`external_thread_id`、`task_id`、`project_id`、`status`（`active` / `expired`）、`expires_at`、`created_at`、`updated_at`。
- **Fast Path 路由拦截**：
  1. 外部事件进入 `packages/daemon/src/event-engine.ts` 后，先提取标准化的 `(channel, external_thread_id)`。
  2. 查 `thread_subscriptions`：
     - **未命中** → 走慢路径，交给 `KovraSuperBrain` 决策；若 Brain 因此创建或绑定任务，自动注册订阅。
     - **命中活跃任务** → **直接绕过 `KovraSuperBrain`**，将新事件内容作为后续指令追加投递给对应 `task_id` 的 Worker（若该任务正在运行则按顺序排队，空闲则直接唤醒继续在原 Worktree 执行）。
- **自动解绑与兜底**：
  - 任务进入终态（`MERGED` / `CANCELLED` / `SPECULATIVE_DISCARDED`）或超过 TTL 时自动失效订阅。
  - 若直通目标任务已被取消或不可恢复，自动失效旧订阅并回退给 `KovraSuperBrain`。

**后续需讨论的问题**：
- 与 TODO-1 联动：投机任务验证通过并提 PR 后，是否自动为该 PR 注册线程订阅，从而形成“自动修 Bug → 提 PR → 接听 Review 评论直通修改”的完整闭环。
- 权限与安全边界：外部评论直通 Worker 时，如何限制可触发的用户白名单（如仅仓库 Maintainer / 指定飞书用户），防止 Prompt Injection。

---

### [ ] TODO-3：双向外部渠道监听（Inbound IM & 可编程 Fast Path）

- 现状：`packages/daemon/src/notifier.ts` 已支持飞书 / Telegram / 通用 Webhook **出站通知**，但缺少**入站接收**。
- 待办：
  - 补齐飞书 / Telegram / Slack 入站回调（或长连接模式，无需公网域名），支持在手机端直接与 `KovraSuperBrain` 对话、审批合并任务。
  - 在 `event-engine.ts` 提供声明式 L0 Fast Path 过滤规则（按事件类型、分支、标签、发送者、正则静默丢弃噪音）。

---

### [x] TODO-4：按需长期记忆检索（FTS5 / Chain of Recall）— 已完成本地闭环（2026-12-02）

- **参考对标**：吸收 Pi（确定性代码记录硬事实、`AGENTS.md` 分层）与 OpenAI Codex（`memory_summary` 短索引常驻、按需钻取、`usage_count`/`last_used_at` 自然遗忘衰减、召回结果标为纯数据防 Prompt Injection）设计，拒绝重型向量库依赖。
- **已落地能力**：
  - [ledger-store.ts](../packages/core/src/ledger-store.ts)：`memory` 表新增 `pinned` / `usage_count` / `last_used_at` 与同 Key 自动覆盖；新增统一 SQLite FTS5 虚拟表 `recall_fts`（`tokenize='trigram'` + 1–2 字短词 `LIKE` 回退，自动同步 `memory` / `decisions` / `dead_ends` / `tasks` / `brain_messages`，老库启动自动回填）。
  - [super-brain.ts](../packages/core/src/super-brain.ts)：`<shared_memory>` 改为“置顶热记忆 + 冷记忆目录索引 + 统计数”；新增 `recall_memory`（Chain of Recall 第一步）、`get_session_excerpt`（跨会话钻取第二步）、`delete_memory`，并升级 `save_repo_memory` 支持 `pinned` / `tags`。
  - [server.ts](../packages/daemon/src/server.ts) 与 Web 设置弹窗：新增 `/memory/recall`、`PATCH /memory/:id`、`DELETE /memory/:id` 与「记忆库」可视化管理/全文检索 Tab。
- **后续延伸（随 TODO-3 一起补齐）**：接入飞书/GitHub 双向渠道后，将外部 PR / IM 话题 ID 挂入同一张 `recall_fts` 索引表实现跨渠道召回。

---

### [~] TODO-5：工程与实测遗留小债（M1.3 已收口两项，其余并入 M2）

- [ ] **手动复验转正**（已排入 [KERNEL_ROADMAP.md M2.3](KERNEL_ROADMAP.md#m23-实现--客观验证--异构交叉审查--自动返修交付流水线--evidence-bundle)）：当 `FAILED` 任务（且已有产出 commit/diff）经 `verify_task` 手动验证通过后，自动或允许流转为 `READY_FOR_HUMAN`，使 UI 能正常展示一键合并按钮。
- [x] **多 Daemon 防冲突租约**（已于 2026-12-05 M1.3 完成）：为 `.kovra/kovra.db` 增加 `daemon_leases` 进程租约锁、心跳续租与丢租告警，见 [lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts)。
- [x] **崩溃/重启后的任务恢复体验**（已于 2026-12-05 M1.3 完成）：本机死进程接管自动收口孤立任务，新增 `POST /tasks/:id/resume` 与显式 `forceRecoverStopping` 保护。
- [ ] **本地驱动健康预检**（已排入 [KERNEL_ROADMAP.md M2.2](KERNEL_ROADMAP.md#m22-真实驱动健康熔断--实测指标路由替换固定评分)）：避免无效 API Key 的驱动（如本机 401 的 `dsh`）在每次派单前白耗超时，401/403 立即进入长冷却并提供 `reset-cooldown`。
