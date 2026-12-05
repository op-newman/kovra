# 验证基线与复跑

状态：当前验证摘要，更新于 **2026-12-05**。这里保存可随 Git 仓库拉取的验证结论；原始本机日志位于被 Git 忽略的 `.kovra/evaluation/`，新 clone 不包含这些日志。历史失败记录（含 2026-12-01 Linux `140/141` 与 `live-2` 12/14）全部保留，不改写为通过。

---

## 一、最新全仓验证（2026-12-05 · Windows / M1 里程碑）

本次在 **Windows、Node.js v24.20.0** 上，对 M1 内核改造及 Code Review 5 项 P1 修复执行全仓回归（命令：`node --test --test-concurrency=4 tests/*.test.ts`）：

```text
tests 165
pass 160
fail 0
cancelled 0
skipped 5
duration_ms 91442.026
```

- **关于 5 条 `skipped`**：全部位于 [cancellation-processes.test.ts](../tests/cancellation-processes.test.ts)，属于依赖 POSIX shell/信号的用例（Windows 下显式跳过）；同文件中新增的 Windows 专属用例 `Windows verification cancellation kills descendant process trees cleanly before returning` 已实测通过。
- **Apply-to-Local 历史失败已修复**：[workspace-v2.test.ts](../tests/workspace-v2.test.ts) 原第 240 行断言（预期 HTTP 200）未作任何削弱，已通过；新增边界防回归用例（未建 symlink 的合法新文件 + 含 `[id]` 特殊字符路径的 tracked 修改）亦通过。
- **M1 新增专项回归全部通过**：
  - [watchdog-failover-matrix.test.ts](../tests/watchdog-failover-matrix.test.ts)：7/7 通过（覆盖卡死退出确认、静默 EOF 零假成功、429/`Retry-After` 冷却、配额耗尽终态、`maxFailovers` 严格边界、长命令防误判与真实死循环、告警 hook 中取消拦截、因果事件序）。
  - [lease-and-recovery.test.ts](../tests/lease-and-recovery.test.ts)：4/4 通过（覆盖双 Daemon 租约冲突与释放、死 PID 接管自愈 + `POST /tasks/:id/resume`、远端过期接管、过期不误清 `STOPPING` + `DONE`/忙态 DAG 返回 409 + 心跳丢租检测）。
- **静态检查全部通过**：
  - TypeScript 全仓类型检查（`tsc -p tsconfig.json --noEmit`，编译器 TypeScript 6.0.3，引入 `@types/node`）：**0 errors**。
  - `node --check packages/web/app.js`：**通过**。
  - `git diff --check`：**通过**（无冲突标记或行尾空白错误）。

### 本次验证的覆盖边界（尚未验证部分）

1. **Linux 实机复跑待补**：M1 改动与 Review 修复尚未在 Linux 环境下重新执行全仓回归（特别是上述 5 条 POSIX 信号/子进程取消用例及 POSIX symlink 路径行为）。
2. **真实模型 / CLI 复跑待补**：本次 165 条均为受控驱动、真实本地子进程、真实 Git 仓库与 HTTP/SQLite 测试，**不是**真实模型（Codex / Claude Code / DSH）端到端长跑；不能据此宣称所有外部 CLI 的登录、配额或网络可用。
3. **浏览器真实交互**：`../t3code` 的 Kovra 任务图与主动结论推送已在此前会话完成一次本机浏览器交互核验，但本轮 M1 内核改动后未再执行浏览器 E2E。

---

## 二、历史全仓基线（2026-12-01 · Linux aarch64 · `fcf3e3e`）

> 历史记录保留：代表 `fcf3e3eb705aac6c18c6d7ac27da4ba7b06edba0` 在 M1 修复前的 Linux 全仓状态。

在 **Linux aarch64、Node.js v24.22.3** 上执行全仓测试：

```text
tests 141
pass 140
fail 1
cancelled 0
skipped 0
```

当时唯一失败为 [workspace-v2.test.ts](../tests/workspace-v2.test.ts) 中 `.worktreeinclude + .kovra/workspace.json bootstrap ... Apply-to-Local` 用例（第 240 行断言预期 HTTP 200、实际 409，涉及 bootstrap `vendor_cache` 符号链接与本地同名非空目录冲突）。该问题已在 2026-12-05 M1.2 中修复并在 Windows 复验通过，Linux 复验仍待补跑。

当时 `npm run typecheck`（TypeScript 5.9.3）、`node --check packages/web/app.js` 和 `git diff --check` 通过。本机历史原始输出位于 `.kovra/evaluation/documentation-handoff-20261201/`。

---

## 三、历史 DAG 重复回归和受控压力（2026-12-01）

- 修复前一阶段的相关定向套件为 65/65，连续运行 5 次；补上救援幂等后，同组增加两例，67/67 连续运行 3 次。当前 [DAG 生命周期测试](../tests/dag-lifecycle.test.ts) 本身为 32 条，67 不是该单文件用例数。
- 原机制矩阵连续 3 次及最终复跑均为 53/53 检查通过；19 个场景中 18 PASS、1 OBSERVED。OBSERVED 是直接库调用传入 NaN/Infinity 时的归一化语义观察，不能写成 19 个契约场景全部通过。
- 固定 seed 的随机时序与故障压力为 30/30 场景、222/222 检查，覆盖依赖、并发上限、失败隔离、准备/Worker/合并前后取消，以及真实 Git 冲突的恢复成功、异常和取消。Worker 可控、Git 仓库独立；这不是真实模型压力测试。

本机原始摘要位于 `dag-stability-20261201/`。重跑永久回归使用仓库 `tests/`，没有本机脚本时不能声称已重新执行临时矩阵。

---

## 四、历史真实 Brain 与 Codex 稳定性运行（2026-12-01）

以下三次运行使用真实 Brain 模型与真实 Codex CLI Worker，在独立临时项目中实现任务管理后端、网页和测试，不修改 Kovra 主项目功能代码。

### live-1：完整交付

13/13 独立检查通过；生成项目测试 6/6、固定外部验收 7/7。父任务完成集成与配置的最终验证。

### live-2：未完成，保留失败

仅 12/14 检查通过。测试子任务连续三次重复读取 `public/index.html`，被 Watchdog 判为 action-observation stagnation，运行终态 `FAILED_LOOP`；本例 `maxFailovers=0`，因此没有后备接力。

父 DAG 仅集成 2/3，父级最终验证没有启动，不能称为完整交付。独立固定验收 7/7，但该项目当时 `npm test` 的退出码 0 仅来自 1 条 fixture smoke 测试，不能据此把缺失的测试子任务判为成功。

> 注：M1.1 已针对 `live-2` 暴露的长命令分页读段误判在 `watchdog.ts` 中加入首尾签名（`headTailSignature`）并在受控矩阵中验证，但 `live-2` 作为历史真实运行记录**永久保留失败状态**，不能改写为通过。

### live-3：完整交付

13/13 独立检查通过；生成项目测试 9/9、固定外部验收 7/7。三个子任务按依赖执行并集成，实际并发峰值 2，父验证实际执行 `npm test` 并成功。

### 共同边界

三轮结束均检查到无活动任务、DAG 或 Worker。后台 Brain 后续事件只捕获而未自动执行，以隔离初始调度器行为；HTTP/静态页面检查不是实际浏览器交互验收。不能由这些样例声称所有自然语言拆分、所有异常接力或所有引擎都已验收。更早 DAG 首轮的 8 分钟未定和多轮请求中止仍保留为历史未定。

---

## 五、复跑命令

确保 `node --version` 满足项目要求（Node.js >= 24）；类型检查需要 TypeScript 编译器。

```bash
# M1 新增：Watchdog 故障矩阵 + SQLite 租约与重启自愈
node --test tests/watchdog-failover-matrix.test.ts tests/lease-and-recovery.test.ts

# 生命周期与取消（含 Linux/Windows 进程树）
node --test tests/execution-lifecycle.test.ts tests/cancellation-processes.test.ts

# 引擎、记忆召回与多会话
node --test tests/engine-selection.test.ts tests/memory-recall.test.ts tests/super-agent-sessions.test.ts

# DAG 生命周期与原有 DAG 回归
node --test tests/dag-lifecycle.test.ts tests/dag.test.ts

# 工作区隔离与 Apply-to-Local 回归
node --test tests/workspace-v2.test.ts

# 全仓与静态检查
node --test --test-concurrency=4 tests/*.test.ts
npm run typecheck
node --check packages/web/app.js
git diff --check
```

若零依赖环境下 `PATH` 中没有 `tsc`，可用 `npm exec --package=typescript@5.9.3 -- tsc -p tsconfig.json --noEmit`（或在已有 `../t3code` pnpm 依赖的本机直接复用其中的 `typescript` 与 `@types/node` 执行类型检查）。
