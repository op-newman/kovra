# 开发 Agent 工作入口

更新：2026-12-05。

## 接手顺序

1. 运行 `git status --short --branch`、`git log -5 --oneline`，确认当前分支和其他开发者已有修改（注意同级目录 `../t3code` 为伴生前端壳层）。
2. 阅读 [开发交接](docs/HANDOFF.md)、[内核功能演进计划](docs/KERNEL_ROADMAP.md)、[验证基线](docs/VALIDATION.md) 和 [文档时效](docs/DOCUMENTATION_STATUS.md)。
3. 当前已完成 **M1（Watchdog 7 项故障矩阵、Apply-to-Local 修复、Windows 进程树验收、SQLite 跨进程租约与重启自愈）** 的受控验证；**下一接力任务从 M2.1（一等公民 `EnginePolicy`）开始**。若在 Linux 环境接手，优先补跑全仓回归覆盖 5 条 POSIX 信号用例。

## 修改时保留的约束

- 不覆盖其他 agent 的未提交修改，不重置或清理不属于本任务的分支、工作区、SQLite 账本或运行进程。
- 保留同任务、同真实目录及 DAG 父目录的生命周期占用；取消后禁止后续阶段和迟到结果重新推进任务。
- `STOPPING` 不等于进程已退出；不能只改账本状态来释放占用。仅在 SQLite 租约确认本机旧 PID 已死（`replacedOwnerReason === "dead_local_pid"`）或用户显式传 `forceRecoverStopping: true` 时，才可恢复孤立 `STOPPING`。
- 禁止静默 EOF 假成功：驱动流自然结束但未收到明确 `completed` 事件不得判 `COMPLETED`；Watchdog failover/abort 必须确认旧 Worker 退出后再启动备用，且保持 `watchdog.alert -> run.finished -> driver.cooldown -> handoff.triggered` 因果序。
- DAG 救援集成在串行队列内重查子节点状态；保留 2/4 并发请求仅集成一次的回归。
- DAG 配置最终验证命令时，修复完成后必须再次真实验证，不能用 Worker 的完成状态替代验收。
- 当前指定 `driverId` 不等于全链路永久引擎绑定（M2.1 实现 `EnginePolicy` 后需保持对旧调用的向后兼容）；修改路由或故障转移前先读交接中的实际边界。
- 保留 `workspace-v2.test.ts` 第 240 行原 Apply-to-Local 断言与新增的 symlink/特殊字符边界防回归，不删除、跳过或放宽断言。

## 验证与交接

运行环境要求 Node.js >= 24。按改动运行相关 `node --test tests/<name>.test.ts`；生产代码变化运行 TypeScript 类型检查和适当的全仓回归，Web 脚本变化另跑 `node --check packages/web/app.js`。仅改文档时检查内容、相对链接及 `git diff --check` 即可。

交接写清代码提交、实际修改、测试环境与结果、已知失败和未完成项。区分受控测试（Windows/Linux）、真实模型运行和浏览器验收，不能将三者互相替代。

行为或验收状态改变时同步更新 README 和 `docs/`；旧报告保留原始数据，在顶部标明“过期”或“历史记录”及替代文档。`.kovra/` 不随 GitHub 拉取，不能把关键交接只留在那里。
