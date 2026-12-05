# 文档时效与历史材料

更新：2026-12-05，随 M1 内核里程碑一并提交至 `main`（前置提交 `6629da6`）。这里说明哪些文字仍可作为当前交接，哪些已经过期；旧数据保留，不将失败样例改写为通过。

## 当前入口

| 文档 | 作用 |
| --- | --- |
| [README](../README.md) | 当前能力、启动方式和行为边界 |
| [AGENTS.md](../AGENTS.md) | 开发 agent 接手约定与不可退回红线 |
| [HANDOFF.md](HANDOFF.md) | 最新进度、Code Review 结论、源码入口与 M2.1 接力入口 |
| [KERNEL_ROADMAP.md](KERNEL_ROADMAP.md) | 已确认的 M1 → M4 多引擎编排内核功能演进计划 |
| [VALIDATION.md](VALIDATION.md) | 当前全仓基线（Windows 160/165 0 fail）、历史 Linux 基线、失败样例与覆盖限制 |
| [SUPER_AGENT_TODO.md](SUPER_AGENT_TODO.md) | 对标 DeepSeek Super-Agent 的 M4 长期能力设计草案（投机执行、线程直通、双向 IM） |

这些文件随 Git 提交，其他 agent 拉取后可以直接阅读。行为变化时应同步更新，测试统计需要注明代码版本、环境和运行范围。

## 已过期或仅供历史参考的内容

下表路径均相对于本机 `.kovra/evaluation/`。该目录被 Git 忽略，**不随仓库克隆**；保留路径是帮助同一机器上的 agent 查证现场，不要求另一台机器拥有这些文件。对应 Markdown 已在顶部标明时效及替代入口。

| 历史材料 | 时效与替代说明 |
| --- | --- |
| `feature-test-progress.md` | 原进度快照过期：旧 138/139 和 DAG 稳定性汇总由当前交接及验证摘要替代 |
| `dialogue-round1/repair-report.md` | 部分过期：“未提交/推送”和 75/76 是阶段状态；修复原理及单 daemon、自然语言停止、平台等边界仍有参考价值 |
| `dialogue-round1/remediation-review.md`、`transport-report.md`、`test-matrix-review.md` | 修复前评审/复现：并发、取消、草稿相关待修判断已过期；请求幂等等未实施事项仍见当前待办 |
| `dialogue-round1/intent-report.md`、`real-worker-e2e-report.md` | 历史真实模型样例，仅证明当时输入与版本；不是当前全部自然语言表达的验收 |
| `engine-selection-round1/repair-report.md` | 部分过期：“未提交”、108/109 和“第 3 项待测”已由后续状态替代 |
| `engine-selection-round1/report.md`、`mechanism-report.md` | 修复前失败矩阵，已修复的机制缺陷不再作为当前待修清单；评分语义观察并未自动改变 |
| `engine-selection-round1/brain-report.md`、`live-report.md` | 历史模型/CLI 环境观察；后续受控回归没有证明当时不可用的真实 CLI 已恢复 |
| `dag-round1/repair-report.md` | 部分过期：“未提交”、138/139、仅 30 条生命周期回归及仅一次真实交付不再是最新统计；修复说明仍有效 |
| `dag-round1/report.md`、`mechanism-report.md` | 修复前机制失败及真实运行未定保留；已经修复的缺陷清单过期，不能反过来把旧未定改为成功 |
| `dag-round1/brain-plan-report.md` | 多轮请求中止仍是该次样例的未定结果，不被后续正常样例覆盖 |
| `live-evaluation-report.md` | 早期综合快照部分过期：同任务并发/取消缺陷已修；运行状态、类型检查和提交状态只反映当时现场 |
| `search-independent-report.md` | 独立任务分支上的历史搜索验收，不表示当前 `main` 已包含该成果 |
| `apply-independent-review.md` | 旧候选补丁的独立边界失败，不能当作当前 `main` 已合入该补丁或已经修复；当前主分支已知问题另见交接 |

## 仍有效但有范围限制的本机材料

- `dag-stability-20261201/stress/report.md`：固定 seed、可控 Worker 的 30 场景实测证据，不是真实模型压力验收。
- `dag-round1/repair-mechanisms/mechanism-report.md`：当次修复后 53/53 检查的证据，不代表所有功能的全仓测试。
- `monitor-handoff-round1/test-plan.md`：计划中的 7 类受控故障矩阵已在 2026-12-05 M1.1 落地为永久套件 [watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)（Windows 7/7 通过）；Linux 复跑与真实多引擎长跑仍待补齐。

原始 JSON、日志和历史报告正文不改写。`live-2` 的 12/14 失败、历史 `2026-12-01` Apply-to-Local 失败及旧真实运行未定都必须保留为历史记录。历史修复报告中的 75/76、108/109、138/139、140/141 是不同阶段的套件规模，不能当成今天的测试总数，也不能相加当成新增覆盖。

## 后续维护方式

报告过期时，在顶部写清日期、过期的具体结论和替代文档；部分过期不要写成全部证据失效。新发现如果只在独立候选分支复现，记录该分支或提交，不直接归因于 `main`。关键结论写入 `docs/`，不只留在 `.kovra/`、临时目录或聊天记录中。
