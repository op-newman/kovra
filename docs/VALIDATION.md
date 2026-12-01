# 验证基线与复跑

状态：当前验证摘要，更新于 2026-12-01。代码基线：`fcf3e3eb705aac6c18c6d7ac27da4ba7b06edba0`。这里保存可随 GitHub 拉取的结论；原始本机日志位于被 Git 忽略的 `.kovra/evaluation/`，新 clone 不包含这些日志。

## 最新全仓验证

本次文档交接时在 **Linux aarch64、Node.js v24.22.3** 上重新执行全仓测试，未修改生产代码或测试断言：

```text
tests 141
pass 140
fail 1
cancelled 0
skipped 0
```

唯一失败为 [workspace-v2.test.ts](../tests/workspace-v2.test.ts) 中 `.worktreeinclude + .kovra/workspace.json bootstrap ... Apply-to-Local` 用例，第 240 行断言预期 HTTP 200、实际 409。场景涉及 bootstrap `vendor_cache` 符号链接与本地同名非空目录冲突。旧阶段在修改前基线、Node.js 24 上也已复现；本次仍未解决，不能将全仓称为全绿。

`npm run typecheck`、`node --check packages/web/app.js` 和 `git diff --check` 通过。类型检查编译器为 TypeScript 5.9.3。

本次本机原始输出：

```text
.kovra/evaluation/documentation-handoff-20261201/full-tests-node24.log
.kovra/evaluation/documentation-handoff-20261201/typecheck-node24.log
```

此前提交前的 Node.js 22.23.5 补充运行同为 140/141，但项目要求 Node.js >= 24；以上 Node.js 24 复跑才是本次交接的支持环境基线。

## DAG 重复回归和受控压力

- 修复前一阶段的相关定向套件为 65/65，连续运行 5 次；补上救援幂等后，同组增加两例，67/67 连续运行 3 次。当前 [DAG 生命周期测试](../tests/dag-lifecycle.test.ts) 本身为 32 条，67 不是该单文件用例数。
- 原机制矩阵连续 3 次及最终复跑均为 53/53 检查通过；19 个场景中 18 PASS、1 OBSERVED。OBSERVED 是直接库调用传入 NaN/Infinity 时的归一化语义观察，不能写成 19 个契约场景全部通过。
- 固定 seed 的随机时序与故障压力为 30/30 场景、222/222 检查，覆盖依赖、并发上限、失败隔离、准备/Worker/合并前后取消，以及真实 Git 冲突的恢复成功、异常和取消。Worker 可控、Git 仓库独立；这不是真实模型压力测试。

本机原始摘要位于 `dag-stability-20261201/` 下的 `fixed-regression-results.json`、`matrix-results.json`、`matrix-final/summary.json` 和 `stress/results.json`。这些是历史运行证据；重跑永久回归使用仓库 `tests/`，没有本机脚本时不能声称已重新执行临时矩阵。

## 真实 Brain 与 Codex 的稳定性运行

以下三次运行使用真实 Brain 模型与真实 Codex CLI Worker，在独立临时项目中实现任务管理后端、网页和测试，不修改 Kovra 主项目功能代码。

### live-1：完整交付

13/13 独立检查通过；生成项目测试 6/6、固定外部验收 7/7。父任务完成集成与配置的最终验证。

### live-2：未完成，保留失败

仅 12/14 检查通过。测试子任务连续三次重复读取 `public/index.html`，被 Watchdog 判为 action-observation stagnation，运行终态 `FAILED_LOOP`；本例 `maxFailovers=0`，因此没有后备接力。

父 DAG 仅集成 2/3，父级最终验证没有启动，不能称为完整交付。独立固定验收 7/7，但该项目当时 `npm test` 的退出码 0 仅来自 1 条 fixture smoke 测试，不能据此把缺失的测试子任务判为成功。

### live-3：完整交付

13/13 独立检查通过；生成项目测试 9/9、固定外部验收 7/7。三个子任务按依赖执行并集成，实际并发峰值 2，父验证实际执行 `npm test` 并成功。

### 共同边界

三轮结束均检查到无活动任务、DAG 或 Worker。后台 Brain 后续事件只捕获而未自动执行，以隔离初始调度器行为；HTTP/静态页面检查不是实际浏览器交互验收。不能由这些样例声称所有自然语言拆分、所有异常接力或所有引擎都已验收。

本机原始结果为 `dag-stability-20261201/live-{1,2,3}/repair-live-results.json`。更早 DAG 首轮的 8 分钟未定和多轮请求中止仍保留为历史未定，不能被后来的正常样例追认为通过，也不据不同任务/时间窗口宣称性能提升。

## 复跑命令

确保 `node --version` 满足项目要求；类型检查需要 TypeScript 编译器，基线使用 5.9.3。

```bash
# 生命周期与取消
node --test tests/execution-lifecycle.test.ts tests/cancellation-processes.test.ts

# 引擎与 Web 行为
node --test tests/engine-selection.test.ts tests/web-composer.test.ts

# DAG 生命周期与原有 DAG 回归
node --test tests/dag-lifecycle.test.ts tests/dag.test.ts

# 当前已知失败的独立复现入口
node --test tests/workspace-v2.test.ts

# 全仓与静态检查
npm test
npm run typecheck
node --check packages/web/app.js
git diff --check
```

环境没有 `tsc` 时，可用 `npm exec --package=typescript@5.9.3 -- tsc -b` 进行类型检查。默认仓库自动化测试使用可控驱动、临时 Git 仓库、实际本地子进程、HTTP 和 VM/DOM，不需要真实模型凭据。

真实模型/CLI 可用性需要单独配置与验收，不能用 `drivers` 版本探测替代。本次未做 Windows 实机或真实浏览器交互测试。仅改文档时验证链接、版本、命令及差异即可；本次重跑 Node.js 24 是为了补齐上一轮默认 Node.js 22 与项目支持版本的差异。
