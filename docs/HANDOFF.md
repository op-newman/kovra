# 开发交接

状态：当前交接，更新于 2026-12-01。代码基线为 `fcf3e3eb705aac6c18c6d7ac27da4ba7b06edba0`；本次文档整理不修改生产代码。

## 已提交的修复

- [`5cfbe46`](https://github.com/op-newman/kovra/commit/5cfbe46ec44022ee7ee4a8ab016a97004a7dd50e)：包含对话派单、引擎选择、DAG 可靠性修复及对应回归，涉及 29 个文件。提交标题中的 `integrate child / Create child.txt` 是测试集成时形成的标题，不能据此将它误判为只有测试文件的无关提交。
- [`fcf3e3e`](https://github.com/op-newman/kovra/commit/fcf3e3eb705aac6c18c6d7ac27da4ba7b06edba0)：补上排队的重复救援集成防护，以及 2、4 个并发请求的永久回归。

两项代码提交均已推送到 GitHub `main`。旧报告里的“尚未提交/推送”属于过期状态。[验证结果](VALIDATION.md)保留失败样例和覆盖限制；[文档时效](DOCUMENTATION_STATUS.md)说明旧材料如何使用。

## 九项功能进度

“本轮修复完成”只覆盖已发现问题及列出的验证，不代表该功能所有输入、引擎和平台已经全面验收。

| 项目 | 当前状态 |
| --- | --- |
| 1. 对话派任务 | 本轮互斥、取消、迟到结果及草稿修复完成；自然语言停止队列、结构化工作区偏好、请求幂等等仍有后续项 |
| 2. 选择执行引擎 | 探测隔离、错误落账、路由取消和实际选择回执修复完成；不能据受控回归宣称所有真实 CLI 可用 |
| 3. 拆分任务并行开发 | 本轮修复、重复救援修复及多轮稳定性测试完成；真实运行第二轮失败已保留，不能写成三轮全部通过 |
| 4. 异常监控与自动接力 | 下一项待做专项验收；已有相关基线 48/48，包含其他功能用例 |
| 5. 咨询、交叉审阅与返修 | 待按清单专项验收，已有实现和部分回归 |
| 6. 执行客观验收 | 待按清单专项验收；本轮已覆盖 DAG 最终验证及修复后复验 |
| 7. 管理工作区与回滚 | 待按清单专项验收；Apply-to-Local 符号链接历史失败仍存在 |
| 8. 保存任务记忆与过程 | 待按清单专项验收 |
| 9. 主动巡检与通知 | 待按清单专项验收 |

## 当前行为与不可退回的修复

### 执行、取消与界面

[Orchestrator](../packages/core/src/orchestrator.ts) 在异步准备前登记执行占用，覆盖 Worker、验证、自动重试、接力、pipeline 和 cross-review。互斥同时考虑任务和真实工作目录，包含别名与 DAG 父目录；外部 Git mutation 也参与占用检查，HTTP 忙冲突返回 409。

取消先记录意图、发出取消信号并进入 `STOPPING`，等待关联执行退出后才确认 `CANCELLED`。旧 run 不能清理新执行的控制器、覆盖取消状态或继续启动验证/后继 Worker。中断响应不直接等于进程或 app-server turn 已退出；无法确认时保留占用。重启后缺少真实执行句柄的 `STOPPING` 不能靠再次点击取消当作退出证明。

[Web composer](../packages/web/app.js) 在请求受理前保留草稿，保护后续输入和切换视图后的草稿；区分请求失败与受理后刷新失败。明确停止按钮/取消 API 是即时停止入口，自然语言“停止”仍经过 Brain 聊天队列。

### 引擎选择

[DriverRouter](../packages/core/src/router.ts) 对各驱动独立探测并设置超时，坏探测不阻塞健康候选。显式 `driverId` 优先于自动选择，未知或不可用时报错，不静默换用其他引擎；`beforeDispatch` 扩展 hook 仍可修改参数。首次选择后，运行故障可按策略转到自动选择的备用引擎。

`routingPolicy.maxFailovers=0` 只关闭一次 `runTask` 的自动故障转移，不是整个 DAG 的永久引擎白名单。子节点的首选引擎没有自动变成父级冲突修复、最终验证修复的强制引擎。若要实现“全过程只能用某引擎”，需要单独设计策略并覆盖这些入口，不能仅依赖提示词。

健康探测、最近一次历史执行和当前真实可用性是不同信息；探测成功不能证明登录、配额或编码完成。`quota-balanced` 当前使用固定评分，不读取真实余额。启动前失败会持久化错误分类、阶段和可用的任务/引擎信息；未启动 Worker 时不伪造 run。异步派发回执中的实际引擎是首次选择，不会因后续接力被改写。

### DAG 集成、约束与验收

[DAG scheduler](../packages/core/src/dag-scheduler.ts) 等待依赖同时具备 `DONE` 和 `integratedAt` 后才解锁下游。子工作区从最新父集成分支延迟建立，父目录的占用覆盖整个调度过程；重复 `runDag` 复用已有运行。

父级结构化验收条件会保存并附加到实际子 Worker 提示，子任务自己的验收范围保持独立。外部救援完成后可重新集成并唤醒或恢复 DAG。排队请求开始集成时必须重新读取子任务，已经集成或不再是 `READY_FOR_HUMAN` 时直接返回，防止再次合并已经清理的工作区。

配置父 `verifyCommand` 时，即使通用 `autoVerify=false`，最终验收仍会实际执行；失败后即使修复 Worker 返回 `READY_FOR_HUMAN`，也必须再次运行验收命令。完成事件使用最后一次真实验证结果。没有配置命令则没有这项客观验证；`READY_FOR_HUMAN` 也不表示已合并到主分支。

冲突修复抛错或发生取消时会进入中止与收尾。普通 `merge --abort` 失败不会被吞掉；只有调度器授权、隐藏 checkpoint 保存成功时，才能在普通 abort 失败后执行受控恢复。保存失败必须保留现场。Git 和状态事件边界仍要复查取消，避免同步监听器取消后继续合并或发成功事件。

## 下一步：异常监控与自动接力专项

已有基线命令如下，共 48/48，通过范围包括其他功能，不应全计为第 4 项专属用例。

```bash
node --test tests/kovra.test.ts tests/milestone-a.test.ts tests/execution-lifecycle.test.ts tests/cancellation-processes.test.ts
```

下一位负责此项的 agent 从受控故障矩阵开始，每个场景检查账本、事件顺序、实际退出和占用释放：

1. 静默卡住触发真实 watchdog 定时器；确认旧 Worker 退出后才启动备用；不响应中断时保留占用并如实报告。
2. 提前 EOF、缺失完成事件、非零退出、fatal error、流抛异常；排除假成功，检查失败或接力。
3. 配额事件、普通错误文本里的 429、Retry-After 冷却，以及所有备用引擎耗尽的最终原因。
4. `maxFailovers=0/1` 的准确上限、失败引擎排除及无备用时的终态，排除无界重试和残留 RUNNING/HANDING_OFF。
5. 正常长工具和持续进展不误判循环；重复失败、重复成功但无进展、纯文本空转可受控触发。
6. 告警、交接编译、备用选择、进程清理中取消，禁止后继 Worker，旧结果不覆盖取消。
7. 告警、run.finished、handoff.triggered、冷却和 Brain 通知的因果顺序、内容及重复事件。

静态疑点：`executeSingleRun` 在流自然结束时是否要求收到明确完成事件。该点尚未用专项场景复现成已确认缺陷；先复现，再决定修复，不能把疑点写成结论。

## 其他待办与保留的边界

- **Apply-to-Local**：当前主分支的既有测试在 bootstrap `vendor_cache` 符号链接与本地同名非空目录冲突时返回 409，断言期望 200。保留断言并修复实际行为，不用跳过测试或扩大排除范围掩盖问题。
- **历史候选补丁**：曾在独立任务分支评估的 Apply 修复，有“配置但实际未生成 symlink 时漏掉合法新文件”和“非字面排除 pathspec 吞掉 tracked 修改”两项独立验收失败。它们是旧候选不通过的证据，不能直接当作当前 `main` 已存在或已修复的两个缺陷；重新采用方案时需独立复现。
- **历史搜索分支**：搜索 DAG 的独立验收属于当时任务分支，不代表当前 `main` 已交付搜索接口/CLI。是否继续集成需查看该分支实际 diff，不能按旧报告直接宣称上线。
- **尚未实现的协议/策略**：Brain chat 的持久化 requestId 幂等、结构化工作区选择策略、独立自然语言停止通道及全过程严格引擎约束；它们与本次救援集成幂等不是同一功能。
- **平台与并发范围**：已验证 Linux；Windows 实机未验收。执行互斥主要作用于单 daemon，未建立多个 daemon 共享的数据库 lease；独立人工 STOPPING 恢复界面仍待设计。
- 运行中的 daemon 不会因拉取或提交自动热更新；交接不等于已经重启服务或将修复部署到所有正在运行的实例。

## 代码与回归入口

| 入口 | 关注内容 |
| --- | --- |
| [orchestrator.ts](../packages/core/src/orchestrator.ts) | 生命周期占用、取消、验证、接力与失败落账 |
| [router.ts](../packages/core/src/router.ts) | 探测隔离、首次引擎选择、候选评分 |
| [dag-scheduler.ts](../packages/core/src/dag-scheduler.ts) | 依赖、集成队列、父目录占用、冲突恢复及最终验收 |
| [super-brain.ts](../packages/core/src/super-brain.ts) | 工具参数、父约束、实际派发回执及旧回合保护 |
| [watchdog.ts](../packages/core/src/watchdog.ts) | 配额、循环与停滞判断，下一项专项入口 |
| [git-worktree.ts](../packages/worktree/src/git-worktree.ts) | 工作区、Git mutation、checkpoint、可取消验证及 Apply-to-Local |
| [drivers](../packages/drivers/src/index.ts) / [process-cancellation.ts](../packages/core/src/process-cancellation.ts) | 驱动协议与真实退出确认 |
| [server.ts](../packages/daemon/src/server.ts) / [app.js](../packages/web/app.js) | HTTP/SSE、冲突反馈、输入草稿和状态文案 |
| [dag-lifecycle.test.ts](../tests/dag-lifecycle.test.ts) | DAG 32 条永久生命周期回归，含救援 2/4 并发 |
| [engine-selection.test.ts](../tests/engine-selection.test.ts) | 引擎、HTTP 错误分类和回执回归 |
| [execution-lifecycle.test.ts](../tests/execution-lifecycle.test.ts) / [cancellation-processes.test.ts](../tests/cancellation-processes.test.ts) | 执行竞态、取消及真实本地进程 |
| [web-composer.test.ts](../tests/web-composer.test.ts) / [workspace-v2.test.ts](../tests/workspace-v2.test.ts) | 前端行为及当前工作区历史失败 |

协作前检查 `git status` 和 `git worktree list`，保留其他 agent 的未提交内容与独立工作区。本机 `.kovra/` 账本和现场不应作为可删除的构建产物；清理只针对自己创建且已经退出的测试 fixture。新结论写进随仓库提交的文档，并注明替代的旧结论。
