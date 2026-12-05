# 开发交接

状态：当前交接，更新于 **2026-12-05**。

- **Git 基线**：本交接随 **M1 内核可靠性与容灾自愈闭环**（含 Code Review 5 项 P1 修复）一并提交至 `main`（前置提交 `6629da6`）。
- **核心路线图**：见 [内核功能演进计划（M1 → M4）](KERNEL_ROADMAP.md)；验证明细与覆盖边界见 [验证基线与复跑](VALIDATION.md)；旧材料时效见 [文档时效与历史材料](DOCUMENTATION_STATUS.md)。

---

## 一、战略定位与仓库现状

- **Kovra 主仓（当前仓库）**：聚焦打磨 **Headless 异构多引擎编排与持续交付内核**（状态账本、Watchdog 容灾接力、Task DAG、Worktree 隔离与合并闸门、SQLite 租约自愈、FTS5 长期记忆）。不再把 `packages/web` 扩成重型桌面 IDE。
- **伴生 UI 壳层（`../t3code`，未提交在 `main` @ `9b85186c`）**：已适配原生 `"kovra"` Provider（`KovraDriver.ts`、`KovraAdapterV2.ts`）与右侧 **Kovra 任务图**（`KovraTaskGraphPanel.tsx`、`useKovraLiveState.ts`，支持垂直/水平拓扑切换与点击节点查看实时执行流、运行产出和 Diff），并已打通 Brain 后台总结自动回传主会话。后续 M3.1 SSE 断点续推与 M3.2 `/graph` API 将直接赋能该壳层。

### 最近已提交记录（`origin/main`）

- [`6629da6`](https://github.com/op-newman/kovra/commit/6629da6)：多会话 Super-Brain 作用域、SQLite FTS5 长期记忆召回（`recall_fts` / Chain of Recall）、模块化 Brain/Worktree 重构。
- [`2e425e0`](https://github.com/op-newman/kovra/commit/2e425e0)：上一轮开发交接与验证文档整理。
- [`fcf3e3e`](https://github.com/op-newman/kovra/commit/fcf3e3eb705aac6c18c6d7ac27da4ba7b06edba0)：DAG 排队重复救援集成防护与 2/4 并发永久回归。
- [`5cfbe46`](https://github.com/op-newman/kovra/commit/5cfbe46ec44022ee7ee4a8ab016a97004a7dd50e)：对话派单、引擎选择、DAG 可靠性修复（29 文件）。

### 本次提交包含的 M1 改动与 Code Review 修复

1. **M1.1 Watchdog 与自动接力 7 项故障矩阵**（[orchestrator.ts](../packages/core/src/orchestrator.ts)、[watchdog.ts](../packages/core/src/watchdog.ts)、新增 [watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)）：
   - 确认并修复 `executeSingleRun` 静默 EOF 假成功：流自然结束但未收到 `completed` 事件时不再判成功，而是记为 `FAILED_ERROR` 并触发故障转移/落账。
   - 故障转移/中止改为先记录 `pendingVerdict`、发 `abort` + `interrupt` 并排空流，确认旧 Worker 退出后再进入冷却与备用接力。
   - 保证单次 run 仅发一次 `run.finished`，且严格保持 `watchdog.alert -> run.finished -> driver.cooldown -> handoff.triggered` 因果顺序。
   - 新增 `parseRetryAfterSec` 解析普通错误文本里的 `429` / `Retry-After`；新增 `headTailSignature` 解决长命令分页读取被误判 `FAILED_LOOP`（针对 `live-2` 复盘）。
   - 修复 `local-readonly` 带显式 `verifyCommand` 时漏跑自动验证的回归。
2. **M1.2 Apply-to-Local 历史失败修复 + Windows 进程树与路径验收**（[git-worktree.ts](../packages/worktree/src/git-worktree.ts)、[super-brain.ts](../packages/core/src/super-brain.ts)、[config.ts](../packages/daemon/src/config.ts)、[workspace-v2.test.ts](../tests/workspace-v2.test.ts)、[cancellation-processes.test.ts](../tests/cancellation-processes.test.ts)、[dag-lifecycle.test.ts](../tests/dag-lifecycle.test.ts)）：
   - 重写 `applyWorktreeToLocal` 变更过滤：基于 `git diff --name-status -z`，精确识别实际 bootstrap 符号链接/联接与逐字节相同的 bootstrap 拷贝，并通过分块 `GIT_LITERAL_PATHSPECS=1` 计算补丁。原 `workspace-v2.test.ts` 第 240 行断言未作任何削弱，已从 409 恢复为 200，并补入“未生成 symlink 的合法新文件”与“含 `[id]` 特殊字符路径的 tracked 修改”两条永久回归。
   - 新增 `KovraSuperBrain.close()` 并在 `runtime.close()` 关闭 SQLite 前调用，彻底消除后台异步任务/合批定时器在关库后触发 `database is not open` 的竞态。
   - 新增 Windows 子进程树清理验证（`taskkill /T /F`）并完成 Windows Node.js v24.20.0 全仓测试 0 失败验收（5 条 POSIX-only 信号用例在 Windows 自动 skip）。
3. **M1.3 SQLite 跨进程租约锁 + 崩溃重启自愈**（[ledger-schema.ts](../packages/core/src/ledger-schema.ts)、[ledger-store.ts](../packages/core/src/ledger-store.ts)、[server.ts](../packages/daemon/src/server.ts)、[types.ts](../packages/core/src/types.ts)、新增 [lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts)）：
   - 新增 `daemon_leases` 表与原子 `BEGIN IMMEDIATE` 抢占、周期心跳续租、停机释放及 `GET /health` 租约状态暴露。
   - 区分“本机原 PID 已确认死亡（`dead_local_pid`）”与“仅租约过期（`expired`）”，并在启动自愈与 `POST /tasks/:id/resume` 路由中严格遵守 `STOPPING` 不可盲清的约束。

---

## 二、2026-12-05 Code Review 发现与处理

本次对 `kovra` M1 全部未提交 diff 与 `../t3code` Kovra 适配层做了系统审查：

### 已当场修复的 5 项 Kovra P1 缺陷（均已补回归并通过全仓复验）

1. **租约过期与本机死进程混淆**（[ledger-store.ts](../packages/core/src/ledger-store.ts)、[server.ts](../packages/daemon/src/server.ts)）：此前 `acquireDaemonLease` 在仅过期（远端主机或本机存活僵死进程）时也返回 `replacedDeadOwner`，导致启动时误将 `STOPPING` 自动清成 `CANCELLED`。现已新增 `replacedOwnerReason: "dead_local_pid" | "expired"`，**仅 `"dead_local_pid"` 才自动收口 `STOPPING`**。
2. **`POST /tasks/:id/resume` 缺 `DONE` 守卫与异步 DAG 忙态校验**（[server.ts](../packages/daemon/src/server.ts)）：此前对 `DONE` 任务调用 resume 未拒绝，对已在运行的 DAG 异步 resume 未先检查占用而误返 `202`，且 `forceRecoverStopping: true` 对父 DAG 未联动恢复孤立 `STOPPING` 子任务。已全部补齐并回归测试。
3. **租约心跳续租失败被静默忽略**（[server.ts](../packages/daemon/src/server.ts)、[types.ts](../packages/core/src/types.ts)）：若旧实例休眠超 TTL 被新实例接管，`renewDaemonLease` 返回 `false` 原先无任何告警。现已标记 `leaseLost = true`、停止心跳、发射 `daemon.lease_lost`，并让 `GET /health` 返回 `{ ok: false, leaseLost: true }`。
4. **`KovraSuperBrain` 两处异步回调缺少 `this.closed` 守卫**（[super-brain.ts](../packages/core/src/super-brain.ts)）：补齐 `launchAsyncHandoff` 与异步 `consult_peer` 的 `.then/.catch` 关闭守卫。
5. **`stallTimer` 覆盖了前置与后置 Git checkpoint**（[orchestrator.ts](../packages/core/src/orchestrator.ts)）：此前 `stallTimer` 在 `baseCp` 之前启动、直到 `finally` 才关闭，大仓库 checkpoint 慢时可能误触发停滞中断。现已调整为仅在 `baseCp` 之后、`for await (stream)` 期间运行。

### 保留观察项（P2，不阻塞 M1，留待 M2/M3 顺手优化）

- `git-worktree.ts` 中 `applyWorktreeToLocal` 按 `CHUNK_SIZE = 150` 分块执行 `git diff`；若某个重命名的 `oldPath`/`newPath` 恰好跨块边界，会退化为等价的删+增补丁（功能正确，仅补丁略长）。
- `../t3code` 伴生壳层观察：`KovraTaskGraphPanel.tsx` 将 `READY_FOR_HUMAN` 文案显示为“已完成”而非“待验收”（建议后续与 M2.3 Evidence Bundle 一并细化文案）；`KovraAdapterV2.ts` 当前依赖 2s `/brain/state` 轮询兜底，将在 M3.1 升级为 `Last-Event-ID` 精确续推。

---

## 三、九项功能进度

“本轮完成”仅代表受控验证通过，不代表所有真实模型、全部 CLI 或未测平台已全面验收。

| 项目 | 当前状态 |
| --- | --- |
| 1. 对话派任务 | 互斥、取消、迟到结果、草稿、多会话作用域已完成；`requestId` 持久化幂等与自然语言快速停止通道排入 M3.2 |
| 2. 选择执行引擎 | 探测隔离、错误落账、路由取消、回执已完成；全链路 `EnginePolicy` 排入 M2.1，401 真实健康熔断与动态实测路由排入 M2.2 |
| 3. 拆分任务并行开发 | 生命周期修复、重复救援幂等、多轮稳定性与 Windows CRLF/时序修复完成；历史真实运行 `live-2` 失败保留在验证文档 |
| 4. 异常监控与自动接力 | **M1.1 已完成 7 类受控故障矩阵专项验收**（[watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)），修复静默 EOF 假成功、退出确认、因果顺序与长命令读段防误判；**待补 Linux 复跑与真实多引擎长跑** |
| 5. 咨询、交叉审阅与返修 | 已有基础实现与回归；固化「实现→验证→异构交叉审查→返修」交付流水线排入 M2.3 |
| 6. 执行客观验收 | 已覆盖 DAG 最终验证、修复复验及 `local-readonly` 显式验证修复；`FAILED` 手动复验转正与 Evidence Bundle 排入 M2.3 |
| 7. 管理工作区与回滚 | **M1.2 已修复 Apply-to-Local 符号链接/复制 409 历史失败**（原断言保留未削弱，补齐边界回归）；回滚与分支提升待后续做专项交互验收 |
| 8. 保存任务记忆与过程 | `6629da6` 已完成 SQLite FTS5 `recall_fts`（含 Chain of Recall、置顶分层与 Web 记忆面板）；跨外部渠道实体绑定排入 M4 |
| 9. 主动巡检与通知 | 已有 `command_watch` / `interval_prompt` / GitHub Webhook / 飞书与 Telegram 出站；投机执行、线程直通与入站 IM 排入 M4 |

---

## 四、当前行为与不可退回的修复（Invariants）

### 执行、取消与界面

- [Orchestrator](../packages/core/src/orchestrator.ts) 在异步准备前登记执行占用，覆盖 Worker、验证、自动重试、接力、pipeline 和 cross-review。互斥同时考虑任务和真实工作目录（含别名与 DAG 父目录）；外部 Git mutation 也参与占用检查，HTTP 忙冲突返回 409。
- 取消先记录意图、发出取消信号并进入 `STOPPING`，等待关联执行退出后才确认 `CANCELLED`。旧 run 不能清理新执行的控制器、覆盖取消状态或继续启动验证/后继 Worker。中断响应不直接等于进程或 app-server turn 已退出；无法确认时保留占用。
- [Web composer](../packages/web/app.js) 在请求受理前保留草稿，保护后续输入和切换视图后的草稿；区分请求失败与受理后刷新失败。

### Watchdog、容灾接力与租约自愈（M1 新增红线）

- **零静默假成功**：`executeSingleRun` 在驱动流自然结束但未收到明确 `completed` 事件时，必须判 `FAILED_ERROR` 并走故障转移/失败落账。
- **先退旧再启新**：Watchdog 判定 failover/abort 时必须等待旧流排空退出，确认旧 Worker 退出后才释放并启动备用引擎；无响应 Worker 必须保留占用，禁止并发启动备用。
- **严格因果顺序**：单次 run 仅发一次 `run.finished`，事件序严格为 `watchdog.alert -> run.finished -> driver.cooldown -> handoff.triggered`。
- **`stallTimer` 作用域**：仅在 `baseCp` 完成后启动、流结束后立即停止，避免大仓库 checkpoint 误判停滞。
- **SQLite 租约与 `STOPPING` 边界**：只有 `replacedOwnerReason === "dead_local_pid"`（本机原 PID 确认死亡）时才允许启动自愈自动收口 `STOPPING` 任务；仅过期接管必须保留 `STOPPING`，要求调用方显式传 `forceRecoverStopping: true`。心跳续租失败必须标记 `leaseLost = true` 并暴露在 `GET /health`。

### 引擎选择与 DAG 集成

- [DriverRouter](../packages/core/src/router.ts) 对各驱动独立探测并设超时；显式 `driverId` 优先于自动选择，未知或不可用时直接报错，不静默替换。当前 `driverId` 与 `maxFailovers=0` 仍不是全链路白名单（M2.1 将以 `EnginePolicy` 补齐）。
- [DAG scheduler](../packages/core/src/dag-scheduler.ts) 等待依赖同时具备 `DONE` 与 `integratedAt` 后解锁下游；子工作区从最新父集成分支延迟建立；排队救援集成必须重查子节点状态，防止重复合并已清理工作区。
- 配置父 `verifyCommand` 时即使 `autoVerify=false` 也必须执行最终验收，修复后必须复验；未配置则无此验收；`READY_FOR_HUMAN` 不表示已合并主分支。
- `applyWorktreeToLocal` 必须保留 `workspace-v2.test.ts` 第 240 行原断言与边界防回归，绝不靠跳过测试或盲目排除目录掩盖冲突。

---

## 五、下一位 Agent 接力入口：从 M2.1 开始

1. **接手先确认现场**：
   - 运行 `git status --short --branch` 与 `git log -5 --oneline`，确认 `main` 已包含本次 M1 + 文档交接提交且工作区干净，再开始 M2 开发。
   - 若在 **Linux 环境**接手，建议优先复跑一次全仓 `node --test tests/*.test.ts` 与 `npm run typecheck`，补齐 5 条 POSIX 信号用例在 M1 改动后的 Linux 实测记录并追加写入 [VALIDATION.md](VALIDATION.md)。
2. **立即开展 M2.1（一等公民 `EnginePolicy`）**：
   - 完整规格见 [KERNEL_ROADMAP.md § M2.1](KERNEL_ROADMAP.md#m21-一等公民-enginepolicy全链路引擎策略契约-建议第一个开工)。
   - 关键约束：向后兼容旧 `routing_policy_json`；白名单/黑名单/角色优先队列必须穿透 `runTask`、Watchdog failover、DAG 冲突修复、DAG 最终验证修复、交叉评审 5 个入口；新建 `tests/engine-policy.test.ts` 验证全链路生效且不破坏现有 `engine-selection.test.ts` 与 `dag-lifecycle.test.ts`。
3. **接着按序推进 M2.2 → M2.3 → M3**：
   - M2.2：401/403 真实认证熔断 + `POST /drivers/:id/reset-cooldown` + 基于 24h `runs` 实测数据的动态路由评分与 `GET /drivers/metrics`。
   - M2.3：固化 `DeliveryPipeline`（`implement -> verify -> cross-review -> repair`）、`FAILED` 手动复验转正与 `GET /tasks/:id/evidence` 证据包。
   - M3.1 / M3.2：SSE `Last-Event-ID` 断点续推（并同步更新 `../t3code` `KovraAdapterV2.ts`）+ Brain `requestId` 持久化幂等 + `GET /tasks/:id/graph`。

---

## 六、代码与回归入口

| 入口 | 关注内容 |
| --- | --- |
| [orchestrator.ts](../packages/core/src/orchestrator.ts) | 生命周期占用、取消、验证、接力、Watchdog 退出确认与失败落账 |
| [router.ts](../packages/core/src/router.ts) | 探测隔离、首次引擎选择、候选评分（M2.1/M2.2 主战场） |
| [dag-scheduler.ts](../packages/core/src/dag-scheduler.ts) | 依赖、集成队列、父目录占用、冲突恢复及最终验收（M2.1 透传入口） |
| [super-brain.ts](../packages/core/src/super-brain.ts) / [brain-tools.ts](../packages/core/src/brain-tools.ts) | 多会话对话、工具参数、父约束、关闭守卫（M2.1/M3.2 主战场） |
| [watchdog.ts](../packages/core/src/watchdog.ts) | 配额、Retry-After 解析、循环与停滞判断 |
| [ledger-schema.ts](../packages/core/src/ledger-schema.ts) / [ledger-store.ts](../packages/core/src/ledger-store.ts) | SQLite WAL 账本、FTS5 召回、`daemon_leases` 租约与重启恢复 |
| [git-worktree.ts](../packages/worktree/src/git-worktree.ts) | 工作区、Git mutation、checkpoint、可取消验证及 Apply-to-Local |
| [server.ts](../packages/daemon/src/server.ts) | HTTP/SSE、租约心跳与 `/health`、`/tasks/:id/resume`（M2.2/M2.3/M3 主战场） |
| [watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts) | M1.1 7 类故障监控与自动接力永久回归 |
| [lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts) | M1.3 SQLite 租约冲突、死进程/过期接管、resume 守卫与心跳丢租永久回归 |
| [dag-lifecycle.test.ts](../tests/dag-lifecycle.test.ts) | DAG 32 条永久生命周期回归，含救援 2/4 并发 |
| [engine-selection.test.ts](../tests/engine-selection.test.ts) | 引擎路由、HTTP 错误分类和回执回归 |
| [execution-lifecycle.test.ts](../tests/execution-lifecycle.test.ts) / [cancellation-processes.test.ts](../tests/cancellation-processes.test.ts) | 执行竞态、取消及 Linux/Windows 真实本地进程 |
| [workspace-v2.test.ts](../tests/workspace-v2.test.ts) | 3 级工作区模式与 Apply-to-Local 完整回归 |

协作前检查 `git status` 和 `git worktree list`，保留其他 agent 的未提交内容与独立工作区。本机 `.kovra/` 账本不应作为可删除构建产物；新结论写进随仓库提交的 `docs/`，并注明替代的旧结论。
