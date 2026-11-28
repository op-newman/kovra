const { escapeHtml: esc, renderMarkdown } = window.KovraMarkdown;

const state = {
  repoPath: "",
  brainConfig: null,
  messages: [],
  drivers: [],
  tasks: [],
  tasksById: {},
  workspacesData: null,
  lastLocalApply: null,
  activeWorkers: [],
  liveTickerByTask: {},
  drawerOpen: false,
  drawerTab: "agent",
  agentSubtab: "session",
  selectedTaskId: null,
  selectedRunId: null,
  selectedTaskDetail: null,
  selectedDiffSnapshot: null,
  traceEvents: [],
};

const els = {
  repoLabel: document.getElementById("repoLabel"),
  btnActiveStatus: document.getElementById("btnActiveStatus"),
  activeStatusText: document.getElementById("activeStatusText"),
  btnToggleTasks: document.getElementById("btnToggleTasks"),
  tasksBadge: document.getElementById("tasksBadge"),
  btnOpenSettings: document.getElementById("btnOpenSettings"),
  brainStatusDot: document.getElementById("brainStatusDot"),
  brainModelPill: document.getElementById("brainModelPill"),

  chatScroll: document.getElementById("chatScroll"),
  chatFeed: document.getElementById("chatFeed"),
  attentionStrip: document.getElementById("attentionStrip"),
  thinkingBar: document.getElementById("thinkingBar"),
  chatForm: document.getElementById("chatForm"),
  chatInput: document.getElementById("chatInput"),
  btnSend: document.getElementById("btnSend"),

  inspectorDrawer: document.getElementById("inspectorDrawer"),
  btnCloseDrawer: document.getElementById("btnCloseDrawer"),
  agentEmptyState: document.getElementById("agentEmptyState"),
  agentDetailRoot: document.getElementById("agentDetailRoot"),
  agentSummaryCard: document.getElementById("agentSummaryCard"),
  runSwitcher: document.getElementById("runSwitcher"),
  sessionStream: document.getElementById("sessionStream"),
  subpanelDiff: document.getElementById("subpanel-diff"),

  drawerTaskCount: document.getElementById("drawerTaskCount"),
  btnStopAll: document.getElementById("btnStopAll"),
  drawerTaskList: document.getElementById("drawerTaskList"),
  driverList: document.getElementById("driverList"),
  sseStatusText: document.getElementById("sseStatusText"),
  eventLog: document.getElementById("eventLog"),

  settingsModal: document.getElementById("settingsModal"),
  cfgBaseUrl: document.getElementById("cfgBaseUrl"),
  cfgApiKey: document.getElementById("cfgApiKey"),
  cfgModel: document.getElementById("cfgModel"),
  cfgHint: document.getElementById("cfgHint"),
  modelSuggestions: document.getElementById("modelSuggestions"),
  triggerList: document.getElementById("triggerList"),
  trgName: document.getElementById("trgName"),
  trgKind: document.getElementById("trgKind"),
  trgInterval: document.getElementById("trgInterval"),
  trgPayload: document.getElementById("trgPayload"),
  notifEnabled: document.getElementById("notifEnabled"),
  notifFeishu: document.getElementById("notifFeishu"),
  notifTgToken: document.getElementById("notifTgToken"),
  notifTgChat: document.getElementById("notifTgChat"),
  notifGeneric: document.getElementById("notifGeneric"),
  notifGhSecret: document.getElementById("notifGhSecret"),
  notifHint: document.getElementById("notifHint"),
};

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtDuration(startMs, endMs) {
  if (!startMs) return "-";
  const ms = Math.max(0, (endMs || Date.now()) - startMs);
  if (ms < 1000) return `${ms}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

function fmtTokens(n) {
  if (!n) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function isTaskActive(t) {
  return (
    t.status === "RUNNING" ||
    t.status === "VERIFYING" ||
    t.status === "HANDING_OFF" ||
    t.status === "INTEGRATING"
  );
}

function statusTagClass(status) {
  if (status === "READY_FOR_HUMAN" || status === "DONE" || status === "COMPLETED") return "tag-ok";
  if (status === "FAILED" || status === "CANCELLED" || status === "FAILED_QUOTA" || status === "FAILED_ERROR" || status === "INTERRUPTED") return "tag-err";
  if (status === "RUNNING" || status === "VERIFYING" || status === "HANDING_OFF" || status === "INTEGRATING") return "tag-info";
  return "tag-warn";
}

function statusLabel(status) {
  const map = {
    PENDING: "待执行",
    BLOCKED: "等待依赖",
    RUNNING: "运行中",
    HANDING_OFF: "接力中",
    VERIFYING: "验证中",
    INTEGRATING: "合流集成中",
    WAITING_APPROVAL: "待你拍板",
    READY_FOR_HUMAN: "待验收",
    DONE: "已完成",
    CANCELLED: "已停止",
    FAILED: "失败",
    COMPLETED: "已完成",
    INTERRUPTED: "已中断",
    FAILED_QUOTA: "429限流",
    FAILED_LOOP: "死循环切换",
    FAILED_STALL: "超时切换",
    FAILED_ERROR: "异常",
  };
  return map[status] || status;
}

function workspaceModeBadge(t) {
  const mode = t.workspaceMode || (t.worktreePath && t.worktreePath === t.repoPath ? "local-inplace" : "isolated");
  const portPill = t.workspacePort ? `<span class="ws-pill ws-port" title="动态分配的独立工作区端口 KOVRA_PORT">:${esc(String(t.workspacePort))}</span>` : "";
  if (mode === "local-readonly") {
    return `<span class="ws-pill ws-ro" title="共享主目录只读执行（零 Worktree 开销）">Local 只读</span>`;
  }
  if (mode === "local-inplace") {
    return `<span class="ws-pill ws-inplace" title="主目录就地协作（带隐形快照保底回滚）">Local 就地</span>`;
  }
  if (t.detachedHead || t.branchName === "detached") {
    return `<span class="ws-pill ws-detached" title="Detached HEAD 隔离工作区（不污染分支表）">Detached</span>${portPill}`;
  }
  return `<span class="ws-pill ws-isolated" title="独立 Git Worktree 沙箱">隔离</span>${portPill}`;
}

function isIsolatedWorktreeTask(t) {
  const mode = t.workspaceMode || (t.worktreePath && t.worktreePath === t.repoPath ? "local-inplace" : "isolated");
  return (
    mode === "isolated" &&
    Boolean(t.worktreePath) &&
    t.worktreePath !== t.repoPath &&
    (t.branchName?.startsWith("kovra/") || t.branchName === "detached" || t.detachedHead === true)
  );
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function refreshAll(opts = {}) {
  try {
    const [brainRes, drvRes, taskRes, wsRes] = await Promise.all([
      api("/brain/state"),
      api("/drivers"),
      api("/tasks"),
      api("/workspaces").catch(() => null),
    ]);
    state.repoPath = brainRes.repoPath || "";
    state.brainConfig = brainRes.config;
    state.messages = brainRes.messages || [];
    state.drivers = drvRes.drivers || [];
    state.tasks = taskRes.tasks || [];
    state.workspacesData = wsRes;
    state.activeWorkers = taskRes.activeWorkers || brainRes.activeWorkers || [];
    state.tasksById = {};
    for (const t of state.tasks) state.tasksById[t.id] = t;

    renderTopbar();
    renderConversation(opts.scrollToBottom === true);
    renderAttentionStrip();

    if (state.drawerOpen) {
      renderDrawerTasks();
      renderDrawerDrivers();
      if (state.drawerTab === "agent" && state.selectedTaskId && state.tasksById[state.selectedTaskId]) {
        state.selectedTaskDetail = state.tasksById[state.selectedTaskId];
        renderAgentInspector();
      }
    }
  } catch (err) {
    appendEventLog(`[ui.error] ${err.message}`);
  }
}

// === Topbar ===
function renderTopbar() {
  const parts = state.repoPath.split(/[\\/]/).filter(Boolean);
  els.repoLabel.textContent = parts[parts.length - 1] || state.repoPath || "kovra";
  els.repoLabel.title = state.repoPath;

  const cfg = state.brainConfig;
  if (cfg) {
    const ready = cfg.enabled && cfg.hasApiKey && cfg.model;
    els.brainStatusDot.classList.toggle("warn", !ready);
    els.brainModelPill.textContent = ready ? cfg.model : "配置大脑";
    els.thinkingBar.classList.toggle("hidden", !cfg.thinking);
  }

  const runningCount = state.tasks.filter(isTaskActive).length;
  els.btnActiveStatus.classList.toggle("hidden", runningCount === 0);
  els.activeStatusText.textContent = `${runningCount} 运行中`;

  const attentionCount = state.tasks.filter(
    (t) => t.status === "WAITING_APPROVAL" || t.status === "READY_FOR_HUMAN",
  ).length;
  els.tasksBadge.classList.toggle("hidden", attentionCount === 0);
  els.tasksBadge.textContent = String(attentionCount);
}

// === Conversation Stream ===
function extractReferencedTaskIds(msg) {
  const ids = new Set();
  if (Array.isArray(msg.toolCalls)) {
    for (const tc of msg.toolCalls) {
      const id = tc?.result?.parentTaskId || tc?.result?.taskId || tc?.args?.taskId;
      if (typeof id === "string" && state.tasksById[id]) ids.add(id);
    }
  }
  return [...ids];
}

function getDagChildren(parentTaskId) {
  return state.tasks
    .filter((t) => t.parentTaskId === parentTaskId)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function renderDagProgressBlock(parentTask) {
  const children = getDagChildren(parentTask.id);
  if (children.length === 0) return "";

  const integrated = children.filter((c) => c.status === "DONE" && c.integratedAt).length;
  const pct = Math.round((integrated / children.length) * 100);
  const runningChildren = children.filter(isTaskActive);

  const pillsHtml = children
    .map((c) => {
      const cls = isTaskActive(c)
        ? "is-running"
        : c.status === "DONE"
          ? "is-done"
          : c.status === "FAILED" || c.status === "CANCELLED"
            ? "is-failed"
            : c.status === "BLOCKED"
              ? "is-blocked"
              : "";
      const icon = isTaskActive(c)
        ? "⚡"
        : c.status === "DONE"
          ? "✓"
          : c.status === "FAILED"
            ? "✕"
            : c.status === "BLOCKED"
              ? "⏳"
              : "○";
      const label = c.dagKey || c.id;
      const deps = (c.dependsOn || [])
        .map((id) => state.tasksById[id]?.dagKey || id)
        .filter(Boolean);
      const depTitle = deps.length > 0 ? `依赖: ${deps.join(", ")} · ` : "";
      return `<button type="button" class="dag-node-pill ${cls}" title="${esc(depTitle + c.goal)}" onclick="window.openAgentDetail('${esc(c.id)}','session')">
        <span>${icon}</span>
        <span>${esc(label)}</span>
        <span class="muted">${esc(statusLabel(c.status))}</span>
      </button>`;
    })
    .join("");

  const liveTickersHtml =
    runningChildren.length > 0
      ? `<div class="dag-live-tickers">${runningChildren
          .map((c) => {
            const label = c.dagKey || c.id;
            const drv = c.activeDriverId || c.runs?.at(-1)?.driverId || "codex";
            const text = state.liveTickerByTask[c.id] || `⚡ [${drv}] 正在执行子任务 ${label}...`;
            return `<div class="dag-child-ticker" id="ticker-${esc(c.id)}" title="${esc(c.goal)}"><strong>${esc(label)}</strong> · ${esc(text)}</div>`;
          })
          .join("")}</div>`
      : "";

  return `<div class="dag-box">
    <div class="dag-head">
      <span><strong>DAG 流水线</strong> · 已合流 ${integrated}/${children.length}（并行上限 ${parentTask.maxParallel || 2}）</span>
      <span>${pct}%</span>
    </div>
    <div class="dag-bar-track"><div class="dag-bar-fill" style="width:${pct}%"></div></div>
    <div class="dag-nodes">${pillsHtml}</div>
    ${liveTickersHtml}
  </div>`;
}

function renderFocusTaskCard(task, opts = {}) {
  const active = isTaskActive(task);
  const children = getDagChildren(task.id);
  const isDagParent = children.length > 0;
  const openEsc = (task.escalations || []).find((e) => e.status === "OPEN");
  const isolatedWt = isIsolatedWorktreeTask(task);
  const canMerge = task.status === "READY_FOR_HUMAN" && isolatedWt;
  const canApply = !active && isolatedWt && !task.parentTaskId;
  const canCreateBranch = !active && isolatedWt && (task.detachedHead || task.branchName === "detached");
  const cardStateCls = openEsc
    ? "state-approval"
    : active
      ? "state-running"
      : task.status === "READY_FOR_HUMAN"
        ? "state-ready"
        : task.status === "FAILED"
          ? "state-failed"
          : "";

  const lastRun = task.runs?.at(-1);
  const driverName = isDagParent
    ? `DAG · ${children.length} 节点`
    : task.activeDriverId || lastRun?.driverId || "worker";
  const roleName = isDagParent ? "" : lastRun?.role || "";
  const durStr = lastRun ? fmtDuration(lastRun.startedAt, lastRun.endedAt) : "";
  const agentBadge = `<span class="agent-badge-mini">${esc(driverName)}${roleName ? ` · ${esc(roleName)}` : ""}${durStr ? ` · ${durStr}` : ""}</span>`;

  const ticker =
    active && !isDagParent
      ? `<div class="focus-ticker" id="ticker-${esc(task.id)}">${esc(
          state.liveTickerByTask[task.id] || `⚡ [${driverName}] 正在后台执行...`,
        )}</div>`
      : "";

  const dagBlock = isDagParent ? renderDagProgressBlock(task) : "";

  const escBlock = openEsc
    ? `<div class="esc-prompt">
        <div class="esc-question">需要你确认：${esc(openEsc.question)}</div>
        ${
          (openEsc.options || []).length > 0
            ? `<div class="esc-options">${openEsc.options
                .map(
                  (opt) =>
                    `<button type="button" class="btn-xs btn-ok" onclick="window.answerEscalation('${esc(task.id)}','${esc(openEsc.id)}',${JSON.stringify(opt).replaceAll('"', "&quot;")})">${esc(opt)}</button>`,
                )
                .join("")}</div>`
            : ""
        }
        <div class="esc-custom">
          <input class="mini-input" style="flex:1" id="esc-in-${esc(task.id)}" placeholder="输入你的答复并恢复执行..." />
          <button type="button" class="btn-xs btn-ok" onclick="window.submitCustomEscalation('${esc(task.id)}','${esc(openEsc.id)}')">提交</button>
        </div>
      </div>`
    : "";

  return `<div class="focus-card ${cardStateCls}">
    <div class="focus-card-row">
      <div class="focus-card-left">
        <span class="status-tag ${statusTagClass(task.status)}">${statusLabel(task.status)}</span>
        ${workspaceModeBadge(task)}
        ${agentBadge}
        <span class="focus-card-title" title="${esc(task.goal)}">${esc(task.goal)}</span>
      </div>
      <div class="focus-card-actions">
        ${active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(task.id)}')">■ 停止</button>` : ""}
        <button type="button" class="btn-xs" onclick="window.openAgentDetail('${esc(task.id)}','session')">查看过程</button>
        <button type="button" class="btn-xs" onclick="window.openAgentDetail('${esc(task.id)}','diff')">Diff</button>
        ${canApply && !opts.hideMerge ? `<button type="button" class="btn-xs" title="将改动预览应用到主目录（自动拍安全快照可一键撤回）" onclick="window.applyTaskToLocal('${esc(task.id)}')">↙ 应用到本地</button>` : ""}
        ${canCreateBranch && !opts.hideMerge ? `<button type="button" class="btn-xs" title="从 Detached HEAD 创建具名 Git 分支" onclick="window.promoteTaskBranch('${esc(task.id)}')">⎇ 建分支</button>` : ""}
        ${canMerge && !opts.hideMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并</button>` : ""}
      </div>
    </div>
    ${ticker}
    ${dagBlock}
    ${escBlock}
  </div>`;
}

function summarizeSystemEvent(content) {
  const m = /Task\s+(task_[a-f0-9]+)\b[\s\S]*?status=([A-Z_]+)/.exec(content);
  if (m) return `后台事件：${m[1]} 状态更新为 ${statusLabel(m[2])}`;
  if (/escalation/i.test(content)) return "后台事件：人类审批已答复，恢复调度";
  if (/trigger:|schedule:/i.test(content)) return "后台事件：定时巡检触发器唤醒大脑";
  if (/github:/i.test(content)) return "后台事件：收到 GitHub 事件唤醒";
  return "后台事件已唤醒超级大脑";
}

function renderConversation(forceScroll) {
  const wasNearBottom =
    els.chatScroll.scrollHeight - els.chatScroll.scrollTop - els.chatScroll.clientHeight < 120;

  if (state.messages.length === 0) {
    els.chatFeed.innerHTML = `<div class="welcome-box">
      <h1>今天想让 Kovra 推进什么？</h1>
      <p>直接描述目标即可。超级大脑会在隔离 Git Worktree 里异步调度 Codex / Claude Code 并行执行、自动容灾接力与验证；点击任意任务卡片上的「查看过程」随时可像 Codex 桌面版一样完整查看执行会话与 Diff。</p>
    </div>`;
    return;
  }

  const latestMsgForTask = {};
  state.messages.forEach((m, idx) => {
    if (m.role === "assistant") {
      for (const id of extractReferencedTaskIds(m)) {
        latestMsgForTask[id] = idx;
      }
    }
  });

  els.chatFeed.innerHTML = state.messages
    .map((m, idx) => {
      if (m.role === "user") {
        return `<div class="turn turn-user">
          <div class="user-bubble">${esc(m.content)}</div>
        </div>`;
      }

      if (m.role === "system_event") {
        return `<details class="sys-wakeup">
          <summary>↳ ${esc(summarizeSystemEvent(m.content))} <span class="muted">· ${fmtTime(m.createdAt)}</span></summary>
          <pre class="sys-wakeup-raw">${esc(m.content)}</pre>
        </details>`;
      }

      const tools = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const toolDisclosure =
        tools.length > 0
          ? `<details class="tool-disclosure">
              <summary>▸ 后台执行了 ${tools.length} 项调度操作（点击展开并可点进 Agent 详情）</summary>
              <div class="tool-disclosure-body">${tools
                .map((tc) => {
                  const taskRef = tc?.result?.taskId || tc?.args?.taskId || "";
                  const driverRef = tc?.result?.driverId || tc?.args?.driverId || "";
                  const link = taskRef
                    ? `<button type="button" class="inline-task-link" data-open-task="${esc(taskRef)}">${esc(taskRef)}</button>`
                    : "";
                  return `<div class="tool-line"><span class="${tc.ok ? "ok" : "err"}">${tc.ok ? "✓" : "✕"}</span><span>${esc(tc.tool)}</span>${driverRef ? `<span class="muted">${esc(driverRef)}</span>` : ""}${link}</div>`;
                })
                .join("")}</div>
            </details>`
          : "";

      const taskIds = extractReferencedTaskIds(m).filter((id) => latestMsgForTask[id] === idx);
      const cardsHtml =
        taskIds.length > 0
          ? `<div class="inline-task-cards">${taskIds
              .map((id) => renderFocusTaskCard(state.tasksById[id]))
              .join("")}</div>`
          : "";

      return `<div class="turn turn-assistant">
        <div class="assistant-meta">
          <div class="assistant-avatar"></div>
          <span>Kovra</span>
          <span>·</span>
          <span>${fmtTime(m.createdAt)}</span>
        </div>
        ${toolDisclosure}
        <div class="assistant-body">${renderMarkdown(m.content)}</div>
        ${cardsHtml}
      </div>`;
    })
    .join("");

  if (forceScroll || wasNearBottom) {
    els.chatScroll.scrollTop = els.chatScroll.scrollHeight;
  }
}

function renderAttentionStrip() {
  // Collapse active DAG children into their active DAG parent card so the bottom strip stays ultra clean.
  const activeParentIds = new Set(
    state.tasks
      .filter((t) => (isTaskActive(t) || t.status === "WAITING_APPROVAL") && getDagChildren(t.id).length > 0)
      .map((t) => t.id),
  );
  const needsAttention = state.tasks.filter((t) => {
    if (!(isTaskActive(t) || t.status === "WAITING_APPROVAL")) return false;
    if (t.parentTaskId && activeParentIds.has(t.parentTaskId)) return false;
    return true;
  });
  const applyBanner = state.lastLocalApply
    ? `<div class="focus-card state-ready">
        <div class="focus-card-row">
          <div class="focus-card-left">
            <span class="ws-pill ws-inplace">本地预览中</span>
            <span class="focus-card-title">已将 <code>${esc(state.lastLocalApply.taskId)}</code> 的 ${state.lastLocalApply.filesCount} 个文件应用到主目录（可直接 IDE/浏览器试跑）</span>
          </div>
          <div class="focus-card-actions">
            <button type="button" class="btn-xs btn-danger" onclick="window.revertLocalApply()">↺ 撤回本地应用</button>
            <button type="button" class="btn-subtle" onclick="window.dismissLocalApplyBanner()">知道了</button>
          </div>
        </div>
      </div>`
    : "";

  if (needsAttention.length === 0 && !applyBanner) {
    els.attentionStrip.classList.add("hidden");
    els.attentionStrip.innerHTML = "";
    return;
  }
  els.attentionStrip.classList.remove("hidden");
  els.attentionStrip.innerHTML =
    applyBanner +
    needsAttention
      .slice(0, 3)
      .map((t) => renderFocusTaskCard(t, { hideMerge: true }))
      .join("");
}

// === Slide-Over Drawer & Rich Agent Inspector ===
function openDrawer(tab = "agent") {
  state.drawerOpen = true;
  state.drawerTab = tab;
  els.inspectorDrawer.classList.remove("hidden");
  els.btnToggleTasks.classList.add("active");
  switchDrawerTab(tab);
  renderDrawerTasks();
  renderDrawerDrivers();
}

function closeDrawer() {
  state.drawerOpen = false;
  els.inspectorDrawer.classList.add("hidden");
  els.btnToggleTasks.classList.remove("active");
}

function switchDrawerTab(tab) {
  state.drawerTab = tab;
  document.querySelectorAll(".inspector-tabs .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === tab);
  });
  ["agent", "tasks", "system"].forEach((name) => {
    document.getElementById(`panel-${name}`)?.classList.toggle("hidden", name !== tab);
  });
}

function switchAgentSubtab(subtab) {
  state.agentSubtab = subtab === "diff" ? "diff" : "session";
  document.querySelectorAll("[data-agent-subtab]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-agent-subtab") === state.agentSubtab);
  });
  ["session", "diff"].forEach((name) => {
    document.getElementById(`subpanel-${name}`)?.classList.toggle("hidden", name !== state.agentSubtab);
  });
}

window.openAgentDetail = async (taskId, subtab = "session") => {
  state.selectedTaskId = taskId;
  state.selectedRunId = null;
  openDrawer("agent");
  switchAgentSubtab(subtab);
  els.agentEmptyState.classList.add("hidden");
  els.agentDetailRoot.classList.remove("hidden");
  els.agentSummaryCard.innerHTML = `<div class="muted">加载 ${esc(taskId)} 的 Agent 执行详情...</div>`;

  try {
    const [{ task }, { events }, diffRes] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/events?limit=400`),
      api(`/tasks/${encodeURIComponent(taskId)}/diff`).catch(() => ({ snapshot: null })),
    ]);
    state.selectedTaskDetail = task;
    state.traceEvents = events || [];
    state.selectedDiffSnapshot = diffRes.snapshot || null;
    state.selectedRunId = task.runs?.at(-1)?.id || null;
    renderAgentInspector();
  } catch (err) {
    els.agentSummaryCard.innerHTML = `<div class="status-tag tag-err">加载失败：${esc(err.message)}</div>`;
  }
};

window.selectAgentRun = (runId) => {
  state.selectedRunId = runId || null;
  renderAgentInspector();
};

function renderAgentInspector() {
  const task = state.selectedTaskDetail;
  if (!task) {
    els.agentEmptyState.classList.remove("hidden");
    els.agentDetailRoot.classList.add("hidden");
    return;
  }

  els.agentEmptyState.classList.add("hidden");
  els.agentDetailRoot.classList.remove("hidden");

  const runs = task.runs || [];
  const activeRun =
    runs.find((r) => r.id === state.selectedRunId) || runs.at(-1) || null;
  const active = isTaskActive(task);
  const isolatedWt = isIsolatedWorktreeTask(task);
  const canMerge = task.status === "READY_FOR_HUMAN" && isolatedWt;
  const canClean = !active && isolatedWt;
  const canApply = !active && isolatedWt && !task.parentTaskId;
  const canCreateBranch = !active && isolatedWt && (task.detachedHead || task.branchName === "detached");

  // 1. Agent Overview Header Card
  const dagChildren = getDagChildren(task.id);
  const parentLink = task.parentTaskId
    ? `<button type="button" class="btn-subtle" onclick="window.openAgentDetail('${esc(task.parentTaskId)}','session')">← 父 DAG (${esc(task.parentTaskId)})</button>`
    : "";
  const cpControls =
    activeRun?.checkpointRef && !active
      ? `<div class="checkpoint-bar">
          <span>隐形快照: <code>${esc(activeRun.checkpointRef.split("/").at(-1) || "")}</code></span>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn-xs" onclick="window.viewRunDiff('${esc(task.id)}','${esc(activeRun.id)}')">查看单棒 Diff</button>
            <button type="button" class="btn-xs" onclick="window.rollbackRun('${esc(task.id)}','${esc(activeRun.id)}')">↺ 回滚到此棒</button>
          </div>
        </div>`
      : "";

  els.agentSummaryCard.innerHTML = `
    <div class="focus-card-row">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
        <span class="status-tag ${statusTagClass(task.status)}">${statusLabel(task.status)}</span>
        ${workspaceModeBadge(task)}
        <strong style="font-family:var(--mono);font-size:12.5px">${esc(task.dagKey ? `${task.dagKey} · ${task.id}` : task.id)}</strong>
        ${activeRun ? `<span class="agent-badge-mini">${esc(activeRun.driverId)} · ${esc(activeRun.role)}</span>` : ""}
        ${parentLink}
      </div>
      <div style="display:flex;gap:5px;flex-wrap:wrap">
        ${active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(task.id)}')">■ 停止</button>` : ""}
        ${canApply ? `<button type="button" class="btn-xs" onclick="window.applyTaskToLocal('${esc(task.id)}')">↙ 应用到本地</button>` : ""}
        ${canCreateBranch ? `<button type="button" class="btn-xs" onclick="window.promoteTaskBranch('${esc(task.id)}')">⎇ 建分支</button>` : ""}
        ${canMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并</button>` : ""}
        <button type="button" class="btn-xs" onclick="window.triggerHandoff('${esc(task.id)}')">接力</button>
        <button type="button" class="btn-xs" onclick="window.triggerConsult('${esc(task.id)}')">跨模型咨询</button>
        ${canClean ? `<button type="button" class="btn-subtle" onclick="window.cleanupWorktree('${esc(task.id)}')">清理</button>` : ""}
      </div>
    </div>
    <div style="font-size:13px;line-height:1.45">${esc(task.goal)}</div>
    <div class="agent-metrics">
      <span>分支: ${esc(task.branchName || "(延迟创建)")}</span>
      <span>执行次数: ${runs.length}</span>
      <span>接力: ${(task.handoffHistory || []).length}</span>
      ${task.integrationCommit ? `<span>已合流: ${esc(task.integrationCommit)}</span>` : ""}
      ${activeRun ? `<span>耗时: ${fmtDuration(activeRun.startedAt, activeRun.endedAt)}</span>` : ""}
      ${activeRun?.usage ? `<span>Tokens: ${fmtTokens(activeRun.usage.inputTokens)} in / ${fmtTokens(activeRun.usage.outputTokens)} out</span>` : ""}
    </div>
    ${dagChildren.length > 0 ? renderDagProgressBlock(task) : ""}
    ${cpControls}
  `;

  // 2. Per-Run Switcher (switch cleanly across handoff chain, e.g. claude-code -> codex!)
  if (runs.length === 0) {
    els.runSwitcher.innerHTML = `<span class="muted">尚无 Agent 运行记录</span>`;
  } else {
    els.runSwitcher.innerHTML =
      runs
        .map((r, idx) => {
          const isSel = state.selectedRunId ? r.id === state.selectedRunId : false;
          return `<button type="button" class="run-pill ${isSel ? "active" : ""}" onclick="window.selectAgentRun('${esc(r.id)}')">
            <span>#${idx + 1} ${esc(r.driverId)}</span>
            <span class="muted">${esc(r.role)}</span>
            <span class="status-tag ${statusTagClass(r.status)}">${statusLabel(r.status)}</span>
          </button>`;
        })
        .join("") +
      (runs.length > 1
        ? `<button type="button" class="run-pill ${!state.selectedRunId ? "active" : ""}" onclick="window.selectAgentRun('')">全部 Run</button>`
        : "");
  }

  // 3. Unified Codex-Desktop-style Session Stream (Prompt/Handoff -> Grouped Paired Steps -> Commentary -> Verify -> Final Report)
  renderCodexSessionStream(task, activeRun);

  // 4. Live Diff Subpanel
  const snap = state.selectedDiffSnapshot;
  if (!snap) {
    els.subpanelDiff.innerHTML = `<div class="empty-hint">暂无 Diff 快照（Worktree 可能已清理）。</div>`;
  } else {
    const diffHtml = (snap.diffExcerpt || "(当前工作区无未提交 diff)")
      .split("\n")
      .map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc(line)}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc(line)}</span>`;
        if (line.startsWith("@@") || line.startsWith("diff ")) return `<span class="diff-hdr">${esc(line)}</span>`;
        return esc(line);
      })
      .join("\n");
    els.subpanelDiff.innerHTML = `
      <div class="muted">修改：${esc((snap.changedFiles || []).join(", ") || "无")} | 新建：${esc((snap.untrackedFiles || []).join(", ") || "无")}</div>
      <pre class="diff-pre">${diffHtml}</pre>
    `;
  }
}

function prettifyShellCommand(raw) {
  let s = String(raw || "").trim();
  // Strip Windows PowerShell wrapper prefix so users see the actual command, just like Codex Desktop!
  s = s.replace(/^"?(?:[A-Za-z]:\\+Windows\\+System32\\+WindowsPowerShell\\+v[\d.]+\\+)?powershell(?:\.exe)?"?\s+-Command\s+/i, "");
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s.replace(/\s+/g, " ").trim();
}

function buildCodexSessionBlocks(events) {
  // Pair tool_call + tool_result into single steps and group consecutive silent steps between prose messages!
  const blocks = [];
  let currentSteps = [];

  const flushSteps = () => {
    if (currentSteps.length > 0) {
      blocks.push({ kind: "steps", steps: currentSteps });
      currentSteps = [];
    }
  };

  for (const evt of events) {
    const type = evt.eventType;
    const p = evt.payload || {};

    if (type === "tool_call") {
      const isShell = p.tool === "shell" || p.tool === "run_command";
      const rawCmd =
        p.args && typeof p.args === "object" && p.args.command
          ? String(p.args.command)
          : JSON.stringify(p.args ?? {});
      const cleanLabel = isShell ? prettifyShellCommand(rawCmd) : `${p.tool || "tool"} ${rawCmd}`;
      currentSteps.push({
        kind: "tool",
        tool: p.tool || "tool",
        label: cleanLabel,
        rawInput: rawCmd,
        status: "running",
        output: "",
        time: evt.createdAt,
      });
      continue;
    }

    if (type === "tool_result") {
      // Pair with the most recent pending tool step
      let paired = null;
      for (let i = currentSteps.length - 1; i >= 0; i -= 1) {
        if (currentSteps[i].kind === "tool" && currentSteps[i].status === "running") {
          paired = currentSteps[i];
          break;
        }
      }
      if (paired) {
        paired.status = p.ok ? "ok" : "err";
        paired.output = String(p.outputSnippet || "");
      } else {
        const cleanTool = prettifyShellCommand(String(p.tool || "tool").replace(/^shell:/, ""));
        currentSteps.push({
          kind: "tool",
          tool: p.tool || "tool",
          label: cleanTool,
          rawInput: cleanTool,
          status: p.ok ? "ok" : "err",
          output: String(p.outputSnippet || ""),
          time: evt.createdAt,
        });
      }
      continue;
    }

    if (type === "thinking") {
      const text = String(p.text || "").trim();
      if (text) {
        currentSteps.push({
          kind: "thinking",
          label: text.slice(0, 120),
          output: text,
          status: "think",
          time: evt.createdAt,
        });
      }
      continue;
    }

    if (type === "message") {
      const text = String(p.text || "").trim();
      if (text) {
        flushSteps();
        blocks.push({ kind: "message", text, time: evt.createdAt });
      }
      continue;
    }

    if (type === "verification") {
      flushSteps();
      blocks.push({ kind: "verification", payload: p, time: evt.createdAt });
      continue;
    }

    if (type === "quota_error" || type === "error") {
      flushSteps();
      blocks.push({
        kind: "error",
        isQuota: type === "quota_error",
        text: String(p.rawMessage || p.message || ""),
        time: evt.createdAt,
      });
    }
  }
  flushSteps();
  return blocks;
}

function renderCodexSessionStream(task, activeRun) {
  const html = [];

  // 1. Top Prompt / Handoff Assignment Bubble (just like Codex Desktop's top user prompt!)
  const handoffIn = activeRun?.handoffInId
    ? (task.handoffHistory || []).find((h) => h.id === activeRun.handoffInId)
    : null;

  if (handoffIn) {
    html.push(`<details class="session-prompt-box">
      <summary>
        <span><strong>交班输入</strong> · ${esc(handoffIn.fromDriver)} → ${esc(handoffIn.toDriver || activeRun.driverId)} (${esc(handoffIn.reason)})</span>
        <span class="muted">展开</span>
      </summary>
      <div class="session-prompt-body"><strong>交班指令：</strong>${esc(handoffIn.nextStepInstruction)}\n\n<strong>原始目标：</strong>${esc(task.goal)}${handoffIn.deadEnds?.length ? `\n\n<strong>避坑黑名单：</strong>\n${handoffIn.deadEnds.map((d) => `- ${d.approach}: ${d.reason}`).join("\n")}` : ""}</div>
    </details>`);
  } else {
    html.push(`<details class="session-prompt-box">
      <summary>
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><strong>任务目标</strong> · ${esc(task.goal)}</span>
        <span class="muted">展开</span>
      </summary>
      <div class="session-prompt-body">${esc(task.goal)}${task.verifyCommand ? `\n\n验证命令：${task.verifyCommand}` : ""}</div>
    </details>`);
  }

  // 2. Filter events to selected Run (or all runs if "全部 Run" chosen)
  const runEvents = state.traceEvents.filter(
    (e) => !state.selectedRunId || !e.runId || e.runId === state.selectedRunId,
  );
  const blocks = buildCodexSessionBlocks(runEvents);
  const isRunningNow = activeRun?.status === "RUNNING";

  // 3. Render Codex-style grouped steps & interleaved Markdown commentary
  blocks.forEach((blk, idx) => {
    if (blk.kind === "steps") {
      const toolCount = blk.steps.filter((s) => s.kind === "tool").length;
      const errCount = blk.steps.filter((s) => s.status === "err").length;
      const thinkCount = blk.steps.filter((s) => s.kind === "thinking").length;
      const parts = [];
      if (toolCount > 0) parts.push(`${toolCount} 次命令/工具`);
      if (thinkCount > 0) parts.push(`${thinkCount} 段思考`);
      if (errCount > 0) parts.push(`${errCount} 次失败`);
      const isLastBlockWhileRunning = isRunningNow && idx === blocks.length - 1;

      html.push(`<details class="step-group" ${isLastBlockWhileRunning ? "open" : ""}>
        <summary>
          <span>▸ 执行了 ${parts.join(" · ") || `${blk.steps.length} 步`}</span>
          <span class="muted">${fmtTime(blk.steps[blk.steps.length - 1].time || Date.now())}</span>
        </summary>
        <div class="step-group-list">${blk.steps
          .map((step) => {
            const icon =
              step.status === "ok"
                ? `<span class="step-icon-ok">✓</span>`
                : step.status === "err"
                  ? `<span class="step-icon-err">✕</span>`
                  : step.status === "think"
                    ? `<span class="step-icon-think">💭</span>`
                    : `<span class="step-icon-run">◌</span>`;
            const detailText =
              step.kind === "tool"
                ? `$ ${step.rawInput}\n\n${step.output || "(无输出)"}`
                : step.output;
            return `<details class="step-row">
              <summary>${icon}<span class="step-row-label" title="${esc(step.label)}">${esc(step.label)}</span></summary>
              <pre class="step-output">${esc(detailText)}</pre>
            </details>`;
          })
          .join("")}</div>
      </details>`);
      return;
    }

    if (blk.kind === "message") {
      // Skip duplicating the final summary if it equals activeRun.summary
      if (activeRun?.summary && blk.text === activeRun.summary.trim()) return;
      html.push(`<div class="session-commentary">${renderMarkdown(blk.text)}</div>`);
      return;
    }

    if (blk.kind === "verification") {
      const v = blk.payload;
      const out = `${String(v.stdout || "")}\n${String(v.stderr || "")}`.trim();
      html.push(`<details class="session-verify-card ${v.ok ? "ok" : "fail"}">
        <summary>
          <span>${v.ok ? "✅" : "❌"} <strong>验证${v.ok ? "通过" : "失败"}</strong> · <code>${esc(v.command)}</code></span>
          <span class="muted">exit ${v.exitCode} · ${fmtDuration(0, v.durationMs)}</span>
        </summary>
        <pre class="step-output" style="margin:0 10px 10px">${esc(out || "(无输出)")}</pre>
      </details>`);
      return;
    }

    if (blk.kind === "error") {
      html.push(`<div class="focus-card state-failed">
        <div class="muted">${blk.isQuota ? "🚨 触发 429 / 额度限流（Watchdog 已接管）" : "✕ 运行报错"}</div>
        <div style="font-family:var(--mono);font-size:12px;color:#fca5a5">${esc(blk.text)}</div>
      </div>`);
    }
  });

  // 4. Active live spinner OR Final Markdown Summary
  if (isRunningNow) {
    html.push(`<div class="session-live-footer"><span class="spinner"></span><span>${esc(activeRun.driverId)} 正在执行中，新步骤会实时追加…</span></div>`);
  } else if (activeRun?.errorMessage && !activeRun.summary) {
    html.push(`<div class="focus-card state-failed"><div class="muted">中断 / 失败原因</div><div style="font-family:var(--mono);font-size:12px;color:#fca5a5">${esc(activeRun.errorMessage)}</div></div>`);
  } else if (activeRun?.summary) {
    html.push(`<div class="session-final-card">${renderMarkdown(activeRun.summary)}</div>`);
  } else if (blocks.length === 0) {
    html.push(`<div class="empty-hint">本次运行暂无输出记录。</div>`);
  }

  // 5. Optional collapsed Decisions / Dead-Ends / Peer Consultations at bottom
  if ((task.decisions || []).length > 0) {
    html.push(`<details class="step-group"><summary>▸ 沉淀的架构决策 (${task.decisions.length})</summary><div class="step-group-list">${task.decisions
      .map((d) => `<div style="padding:3px 6px;font-size:12px"><strong>[${esc(d.authorDriver)}]</strong> ${esc(d.summary)}</div>`)
      .join("")}</div></details>`);
  }
  if ((task.deadEnds || []).length > 0) {
    html.push(`<details class="step-group"><summary>▸ 踩坑黑名单 (${task.deadEnds.length})</summary><div class="step-group-list">${task.deadEnds
      .map((d) => `<div style="padding:3px 6px;font-size:12px"><strong>[${esc(d.driver)}] ${esc(d.approach)}</strong> → ${esc(d.reason)}</div>`)
      .join("")}</div></details>`);
  }
  if ((task.consultations || []).length > 0) {
    html.push(`<details class="step-group"><summary>▸ 跨模型审查记录 (${task.consultations.length})</summary><div class="step-group-list">${task.consultations
      .map((c) => `<div style="padding:6px;border-bottom:1px solid var(--border)"><div class="muted">Peer: ${esc(c.driverId)} · ${fmtTime(c.createdAt)}</div><div style="margin:4px 0;font-size:12.5px"><strong>问：</strong>${esc(c.question)}</div><div class="session-commentary">${renderMarkdown(c.answer)}</div></div>`)
      .join("")}</div></details>`);
  }

  const wasAtBottom =
    els.sessionStream.scrollHeight - els.sessionStream.scrollTop - els.sessionStream.clientHeight < 100;
  els.sessionStream.innerHTML = html.join("");
  if (isRunningNow && wasAtBottom) {
    els.sessionStream.scrollTop = els.sessionStream.scrollHeight;
  }
}

function renderDrawerTaskRow(t, isChild = false) {
  const active = isTaskActive(t);
  const isolatedWt = isIsolatedWorktreeTask(t);
  const canMerge = !isChild && t.status === "READY_FOR_HUMAN" && isolatedWt;
  const canApply = !isChild && !active && isolatedWt;
  const canCreateBranch = !isChild && !active && isolatedWt && (t.detachedHead || t.branchName === "detached");
  const canClean = !active && isolatedWt;
  const runChain =
    (t.runs || []).map((r) => `${r.driverId}:${statusLabel(r.status)}`).join(" → ") ||
    (t.status === "BLOCKED" ? "等待上游依赖" : "待运行");
  const titleTag = isChild ? `↳ ${t.dagKey || t.id}` : t.id;
  const branchText =
    t.workspaceMode === "local-readonly"
      ? "主目录只读（零 Worktree）"
      : t.workspaceMode === "local-inplace"
        ? `主目录就地 (${t.branchName || "HEAD"})`
        : t.branchName || "(已清理/延迟创建)";

  return `<div class="drawer-task-row ${isChild ? "is-child" : ""}">
    <div class="focus-card-row">
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
        <span class="drawer-task-meta">${esc(titleTag)}</span>
        ${!isChild ? workspaceModeBadge(t) : ""}
      </div>
      <span class="status-tag ${statusTagClass(t.status)}">${statusLabel(t.status)}</span>
    </div>
    <div class="drawer-task-goal">${esc(t.goal)}</div>
    <div class="drawer-task-meta">${esc(branchText)} · ${esc(runChain)}</div>
    <div class="drawer-task-actions">
      ${active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(t.id)}')">■ 停止</button>` : ""}
      <button type="button" class="btn-xs" onclick="window.openAgentDetail('${esc(t.id)}','session')">查看过程</button>
      <button type="button" class="btn-xs" onclick="window.openAgentDetail('${esc(t.id)}','diff')">Diff</button>
      ${canApply ? `<button type="button" class="btn-xs" onclick="window.applyTaskToLocal('${esc(t.id)}')">↙ 应用本地</button>` : ""}
      ${canCreateBranch ? `<button type="button" class="btn-xs" onclick="window.promoteTaskBranch('${esc(t.id)}')">⎇ 建分支</button>` : ""}
      ${canMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(t.id)}')">✓ 合并</button>` : ""}
      ${canClean ? `<button type="button" class="btn-subtle" onclick="window.cleanupWorktree('${esc(t.id)}')">清理</button>` : ""}
    </div>
  </div>`;
}

function renderDrawerTasks() {
  const runningCount = state.tasks.filter(isTaskActive).length;
  els.btnStopAll.classList.toggle("hidden", runningCount === 0);

  const topTasks = state.tasks.filter((t) => !(t.parentTaskId && state.tasksById[t.parentTaskId]));
  const isolatedTop = [];
  const localTop = [];
  for (const t of topTasks) {
    const mode = t.workspaceMode || (t.worktreePath && t.worktreePath === t.repoPath ? "local-inplace" : "isolated");
    if (mode === "local-readonly" || mode === "local-inplace") localTop.push(t);
    else isolatedTop.push(t);
  }

  const activeIsolatedCount = isolatedTop.filter(isIsolatedWorktreeTask).length;
  els.drawerTaskCount.textContent = `${activeIsolatedCount} 个隔离工作区 · ${state.tasks.length} 任务`;

  if (state.tasks.length === 0) {
    els.drawerTaskList.innerHTML = `<div class="empty-hint">暂无工作区记录。只读调研将直接运行在主工作区（零开销），复杂功能开发将自动创建隔离工作区。</div>`;
    return;
  }

  const sections = [];
  const projCfg = state.workspacesData?.projectConfig;
  if (projCfg && (projCfg.hasConfigFile || projCfg.hasWorktreeInclude)) {
    const badges = [];
    if (projCfg.hasWorktreeInclude) badges.push(`.worktreeinclude (${projCfg.worktreeIncludeEntries?.length || 0})`);
    if (projCfg.hasConfigFile) badges.push(".kovra/workspace.json");
    sections.push(`<div class="ws-config-banner">环境引导已启用：${esc(badges.join(" · "))}</div>`);
  }

  if (isolatedTop.length > 0) {
    const rows = [];
    for (const t of isolatedTop) {
      rows.push(renderDrawerTaskRow(t, false));
      for (const c of getDagChildren(t.id)) {
        rows.push(renderDrawerTaskRow(c, true));
      }
    }
    sections.push(`<div class="ws-section-head">🌿 隔离工作区（Feature / DAG · ${isolatedTop.length}）</div>${rows.join("")}`);
  }

  if (localTop.length > 0) {
    const rows = localTop.map((t) => renderDrawerTaskRow(t, false));
    sections.push(`<div class="ws-section-head">🏠 主工作区（Local 只读 / 就地 · ${localTop.length}）</div>${rows.join("")}`);
  }

  els.drawerTaskList.innerHTML = sections.join("");
}

function renderDrawerDrivers() {
  if (state.drivers.length === 0) {
    els.driverList.innerHTML = `<div class="muted">未注册驱动</div>`;
    return;
  }
  // Aggregate per-driver stats from ledger tasks
  const stats = {};
  for (const t of state.tasks) {
    for (const r of t.runs || []) {
      const s = stats[r.driverId] || { total: 0, ok: 0, quota: 0, tokensIn: 0, tokensOut: 0 };
      s.total += 1;
      if (r.status === "COMPLETED") s.ok += 1;
      if (r.status === "FAILED_QUOTA") s.quota += 1;
      s.tokensIn += r.usage?.inputTokens || 0;
      s.tokensOut += r.usage?.outputTokens || 0;
      stats[r.driverId] = s;
    }
  }

  els.driverList.innerHTML = state.drivers
    .map((d) => {
      const cls = d.inCooldown ? "tag-warn" : d.available ? "tag-ok" : "tag-err";
      const label = d.inCooldown ? "冷却中" : d.available ? "就绪" : "不可用";
      const st = stats[d.driverId];
      const statLine = st
        ? `累计 ${st.total} 次运行（成功 ${st.ok} · 429 ${st.quota} · ${fmtTokens(st.tokensIn + st.tokensOut)} tok）`
        : "暂无运行记录";
      return `<div class="driver-row">
        <div>
          <div style="font-family:var(--mono);font-size:12.5px;font-weight:600">${esc(d.driverId)}</div>
          <div class="muted">${esc(d.protocol)} · ${esc(d.version || d.reason || "")}</div>
          <div class="muted">${statLine}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <span class="status-tag ${cls}">${label}</span>
          ${d.inCooldown ? `<button type="button" class="btn-xs" onclick="window.clearCooldown('${esc(d.driverId)}')">解除</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

// === Live Worker Ticker Helper ===
function formatTicker(driverId, eventType, payload) {
  const p = payload || {};
  const tag = driverId || "worker";
  if (eventType === "tool_call") {
    const cmd = p.args && typeof p.args === "object" && p.args.command ? prettifyShellCommand(p.args.command) : JSON.stringify(p.args || "");
    return `🔧 [${tag}] ${String(cmd).slice(0, 110)}`;
  }
  if (eventType === "tool_result") return `${p.ok ? "✓" : "✕"} [${tag}] ${prettifyShellCommand(String(p.tool || "tool").replace(/^shell:/, "")).slice(0, 90)}`;
  if (eventType === "message") return `💬 [${tag}] ${String(p.text || "").slice(0, 110)}`;
  if (eventType === "thinking") return `🧠 [${tag}] ${String(p.text || "").slice(0, 110)}`;
  if (eventType === "quota_error") return `🚨 [${tag}] 429 限流，准备自动接力...`;
  return `⚡ [${tag}] ${eventType}`;
}

function appendEventLog(line) {
  const lines = els.eventLog.textContent ? els.eventLog.textContent.split("\n").slice(0, 120) : [];
  lines.unshift(`${fmtTime(Date.now())} ${line}`);
  els.eventLog.textContent = lines.join("\n");
}

// === Interactive Actions ===
window.cancelTask = async (taskId) => {
  if (!confirm(`确定停止任务 ${taskId} 吗？`)) return;
  await api(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ reason: "Stopped from Web UI" }),
  });
  await refreshAll();
};

window.mergeTask = async (taskId) => {
  const msg = prompt(`确认将 ${taskId} 合并到主分支并清理 Worktree？\n可选自定义 Commit 信息（留空自动生成）：`, "");
  if (msg === null) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      body: JSON.stringify({ commitMessage: msg.trim() || undefined, cleanupAfterMerge: true }),
    });
    alert(`合并成功：${res.result.sourceBranch} → ${res.result.targetBranch} (${res.result.mergedCommit})`);
    await refreshAll();
  } catch (err) {
    alert(`合并被安全闸门拦截：${err.message}`);
  }
};

window.applyTaskToLocal = async (taskId) => {
  if (!confirm(`将 ${taskId} 的改动预览应用到主目录？（Kovra 会先自动拍摄主目录隐形安全快照，随时可一键撤回）`)) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/apply-local`, { method: "POST", body: "{}" });
    const files = res.result?.appliedFiles || [];
    if (res.result?.backupCheckpointRef) {
      state.lastLocalApply = {
        taskId,
        backupCheckpointRef: res.result.backupCheckpointRef,
        filesCount: files.length,
      };
    }
    alert(
      files.length > 0
        ? `已成功应用 ${files.length} 个文件到主目录：\n${files.slice(0, 12).join("\n")}${files.length > 12 ? "\n..." : ""}\n\n可随时点击底部“撤回本地应用”一键恢复。`
        : "该工作区相对于主目录没有文件差异。",
    );
    await refreshAll();
  } catch (err) {
    alert(`应用到本地失败（主目录已安全保持原状）：${err.message}`);
  }
};

window.revertLocalApply = async () => {
  if (!state.lastLocalApply?.backupCheckpointRef) return;
  if (!confirm("确定撤回刚应用的预览改动，将主目录恢复到应用前的安全快照吗？")) return;
  try {
    await api("/workspaces/revert-local", {
      method: "POST",
      body: JSON.stringify({ checkpointRef: state.lastLocalApply.backupCheckpointRef }),
    });
    state.lastLocalApply = null;
    await refreshAll();
  } catch (err) {
    alert(`撤回失败：${err.message}`);
  }
};

window.dismissLocalApplyBanner = () => {
  state.lastLocalApply = null;
  renderAttentionStrip();
};

window.promoteTaskBranch = async (taskId) => {
  const name = prompt("从当前 Detached HEAD 创建具名分支（留空默认 kovra/" + taskId + "）：", `kovra/${taskId}`);
  if (name === null) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/create-branch`, {
      method: "POST",
      body: JSON.stringify({ branchName: name.trim() || undefined }),
    });
    alert(`已创建分支：${res.result?.branchName}`);
    await refreshAll();
  } catch (err) {
    alert(`创建分支失败：${err.message}`);
  }
};

window.cleanupWorktree = async (taskId) => {
  if (!confirm(`确定清理 ${taskId} 的临时 Worktree 和分支吗？`)) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/cleanup`, { method: "POST", body: "{}" });
    await refreshAll();
  } catch (err) {
    alert(`清理失败：${err.message}`);
  }
};

window.triggerHandoff = async (taskId) => {
  const toDriver = prompt("接力目标驱动（留空自动选择，或输入 codex / claude-code / dsh）：", "");
  if (toDriver === null) return;
  const note = prompt("补充交班说明（可留空）：", "") ?? "";
  await api(`/tasks/${encodeURIComponent(taskId)}/handoff`, {
    method: "POST",
    body: JSON.stringify({ toDriver: toDriver.trim() || undefined, nextStepInstruction: note.trim() || undefined, async: true }),
  });
  await refreshAll();
};

window.triggerConsult = async (taskId) => {
  const question = prompt("向异构 Peer 咨询什么？", "审查当前 diff 的边界条件与潜在缺陷");
  if (!question?.trim()) return;
  const res = await api(`/tasks/${encodeURIComponent(taskId)}/consult`, {
    method: "POST",
    body: JSON.stringify({ question: question.trim() }),
  });
  alert(`[${res.consultation.driverId} 审查意见]\n\n${res.consultation.answer}`);
  await refreshAll();
  if (state.selectedTaskId === taskId) {
    await window.openAgentDetail(taskId, "session");
  }
};

window.clearCooldown = async (driverId) => {
  await api(`/drivers/${encodeURIComponent(driverId)}/clear-cooldown`, { method: "POST" });
  await refreshAll();
};

window.viewRunDiff = async (taskId, runId) => {
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/diff`);
    state.selectedDiffSnapshot = {
      changedFiles: res.diff?.changedFiles || [],
      untrackedFiles: [],
      diffExcerpt: res.diff?.diffExcerpt || res.diff?.error || "(本棒无改动)",
    };
    switchAgentSubtab("diff");
    renderAgentInspector();
  } catch (err) {
    alert(`获取单棒 Diff 失败：${err.message}`);
  }
};

window.rollbackRun = async (taskId, runId) => {
  const reason = prompt(`确认将 ${taskId} 回滚到 ${runId} 结束时的隐形快照？\n可选填写回滚原因（将自动记入踩坑黑名单）：`, "");
  if (reason === null) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/rollback`, {
      method: "POST",
      body: JSON.stringify({ targetRunId: runId, mode: "after", reason: reason.trim() || undefined }),
    });
    await refreshAll();
    await window.openAgentDetail(taskId, "session");
  } catch (err) {
    alert(`回滚失败：${err.message}`);
  }
};

window.answerEscalation = async (taskId, escalationId, answer) => {
  await api(`/tasks/${encodeURIComponent(taskId)}/escalations/resolve`, {
    method: "POST",
    body: JSON.stringify({ escalationId, answer, notifyBrain: true }),
  });
  await refreshAll();
};

window.submitCustomEscalation = async (taskId, escalationId) => {
  const val = document.getElementById(`esc-in-${taskId}`)?.value?.trim();
  if (!val) return;
  await window.answerEscalation(taskId, escalationId, val);
};

// === Chat Composer ===
async function sendChat(text) {
  const msg = text.trim();
  if (!msg) return;
  els.chatInput.value = "";
  autoGrowInput();
  els.btnSend.disabled = true;
  els.thinkingBar.classList.remove("hidden");
  try {
    await api("/brain/chat", { method: "POST", body: JSON.stringify({ message: msg }) });
    await refreshAll({ scrollToBottom: true });
  } catch (err) {
    alert(`超级大脑调用失败：${err.message}`);
  } finally {
    els.btnSend.disabled = false;
    els.thinkingBar.classList.add("hidden");
  }
}

function autoGrowInput() {
  els.chatInput.style.height = "auto";
  els.chatInput.style.height = `${Math.min(180, els.chatInput.scrollHeight)}px`;
}

els.chatInput.addEventListener("input", autoGrowInput);
els.chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void sendChat(els.chatInput.value);
  }
});
els.chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendChat(els.chatInput.value);
});

els.chatFeed.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-open-task]");
  if (btn) {
    const id = btn.getAttribute("data-open-task");
    if (id) void window.openAgentDetail(id, "session");
  }
});

document.querySelectorAll(".ghost-chip[data-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => void sendChat(btn.getAttribute("data-prompt") || ""));
});

document.getElementById("btnResetThread").addEventListener("click", async () => {
  if (!confirm("开启新对话并清空当前大脑聊天窗？（历史任务账本与长期记忆不受影响）")) return;
  await api("/brain/reset", { method: "POST" });
  await refreshAll({ scrollToBottom: true });
});

// === Topbar & Drawer Controls ===
els.btnToggleTasks.addEventListener("click", () => {
  if (state.drawerOpen && state.drawerTab === "tasks") closeDrawer();
  else openDrawer("tasks");
});

els.btnActiveStatus.addEventListener("click", () => {
  const running = state.tasks.find(isTaskActive);
  if (running) void window.openAgentDetail(running.id, "session");
  else openDrawer("tasks");
});

els.btnCloseDrawer.addEventListener("click", closeDrawer);

document.querySelectorAll(".inspector-tabs .tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchDrawerTab(btn.getAttribute("data-tab") || "agent");
  });
});

document.querySelectorAll("[data-agent-subtab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchAgentSubtab(btn.getAttribute("data-agent-subtab") || "session");
  });
});

els.btnStopAll.addEventListener("click", async () => {
  if (!confirm("确定立即急停所有运行中的后台 Worker？")) return;
  await api("/tasks/cancel-all", { method: "POST", body: "{}" });
  await refreshAll();
});

document.getElementById("btnClearEvents").addEventListener("click", () => {
  els.eventLog.textContent = "";
});

// === Settings Modal ===
async function openSettings(tab = "brain") {
  els.settingsModal.classList.remove("hidden");
  switchSettingsTab(tab);
  const cfg = state.brainConfig || {};
  els.cfgBaseUrl.value = cfg.baseUrl || "";
  els.cfgApiKey.value = "";
  els.cfgModel.value = cfg.model || "";
  els.cfgHint.textContent = cfg.hasApiKey ? "已保存 API Key（留空保留原值）。" : "尚未设置 API Key。";
  await refreshAutonomySettings();
}

function switchSettingsTab(tab) {
  document.querySelectorAll("[data-settings-tab]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-settings-tab") === tab);
  });
  document.getElementById("settings-brain").classList.toggle("hidden", tab !== "brain");
  document.getElementById("settings-autonomy").classList.toggle("hidden", tab !== "autonomy");
}

async function refreshAutonomySettings() {
  const [{ triggers }, { config }] = await Promise.all([api("/triggers"), api("/notifications/config")]);
  els.notifEnabled.checked = Boolean(config.enabled);
  els.notifFeishu.value = config.feishuWebhookUrl || "";
  els.notifTgToken.value = "";
  els.notifTgChat.value = config.telegramChatId || "";
  els.notifGeneric.value = config.genericWebhookUrl || "";
  els.notifGhSecret.value = "";
  els.notifHint.textContent = [
    config.feishuConfigured ? "飞书✓" : "飞书未配",
    config.telegramConfigured ? "Telegram✓" : "Telegram未配",
    config.genericWebhookConfigured ? "Webhook✓" : "Webhook未配",
  ].join(" · ");

  els.triggerList.innerHTML =
    triggers.length === 0
      ? `<div class="muted">暂无巡检触发器。</div>`
      : triggers
          .map(
            (t) => `<div class="trigger-row">
              <div>
                <div style="font-size:12.5px;font-weight:600">${esc(t.name)} <span class="muted">(${esc(t.kind)} / ${t.intervalSec}s)</span></div>
                <div class="muted">${esc(t.command || t.prompt || "")} ${t.lastStatus ? `· 上次 ${t.lastStatus}` : ""}</div>
              </div>
              <div style="display:flex;gap:4px">
                <button type="button" class="btn-xs" onclick="window.runTriggerNow('${esc(t.id)}')">触发</button>
                <button type="button" class="btn-xs" onclick="window.toggleTrigger('${esc(t.id)}',${!t.enabled})">${t.enabled ? "暂停" : "启用"}</button>
                <button type="button" class="btn-xs btn-danger" onclick="window.deleteTrigger('${esc(t.id)}')">删</button>
              </div>
            </div>`,
          )
          .join("");
}

window.runTriggerNow = async (id) => {
  await api(`/triggers/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" });
  await refreshAutonomySettings();
};
window.toggleTrigger = async (id, enabled) => {
  await api(`/triggers/${encodeURIComponent(id)}/toggle`, { method: "POST", body: JSON.stringify({ enabled }) });
  await refreshAutonomySettings();
};
window.deleteTrigger = async (id) => {
  await api(`/triggers/${encodeURIComponent(id)}`, { method: "DELETE" });
  await refreshAutonomySettings();
};

els.btnOpenSettings.addEventListener("click", () => void openSettings("brain"));
document.getElementById("btnCloseSettings").addEventListener("click", () => els.settingsModal.classList.add("hidden"));
document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-settings-tab") || "brain"));
});

document.getElementById("btnFetchModels").addEventListener("click", async () => {
  els.cfgHint.textContent = "拉取模型中...";
  try {
    const res = await api("/brain/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: els.cfgBaseUrl.value.trim(), apiKey: els.cfgApiKey.value.trim() }),
    });
    els.modelSuggestions.innerHTML = (res.models || []).map((id) => `<option value="${esc(id)}"></option>`).join("");
    els.cfgHint.textContent = `已加载 ${(res.models || []).length} 个模型。`;
  } catch (err) {
    els.cfgHint.textContent = `拉取失败：${err.message}`;
  }
});

document.getElementById("btnSaveBrain").addEventListener("click", async () => {
  await api("/brain/config", {
    method: "POST",
    body: JSON.stringify({
      baseUrl: els.cfgBaseUrl.value.trim(),
      apiKey: els.cfgApiKey.value.trim(),
      model: els.cfgModel.value.trim(),
      enabled: true,
    }),
  });
  els.settingsModal.classList.add("hidden");
  await refreshAll();
});

document.getElementById("btnAddTrigger").addEventListener("click", async () => {
  const name = els.trgName.value.trim();
  const kind = els.trgKind.value;
  const payload = els.trgPayload.value.trim();
  if (!name || !payload) return;
  await api("/triggers", {
    method: "POST",
    body: JSON.stringify({
      name,
      kind,
      intervalSec: Number(els.trgInterval.value) || 300,
      command: kind === "command_watch" ? payload : undefined,
      prompt: kind === "interval_prompt" ? payload : undefined,
    }),
  });
  els.trgName.value = "";
  els.trgPayload.value = "";
  await refreshAutonomySettings();
});

document.getElementById("btnSaveNotif").addEventListener("click", async () => {
  await api("/notifications/config", {
    method: "POST",
    body: JSON.stringify({
      enabled: els.notifEnabled.checked,
      feishuWebhookUrl: els.notifFeishu.value.trim(),
      telegramBotToken: els.notifTgToken.value.trim(),
      telegramChatId: els.notifTgChat.value.trim(),
      genericWebhookUrl: els.notifGeneric.value.trim(),
      githubWebhookSecret: els.notifGhSecret.value.trim(),
    }),
  });
  await refreshAutonomySettings();
  els.notifHint.textContent = "通知配置已保存。";
});

document.getElementById("btnTestNotif").addEventListener("click", async () => {
  const res = await api("/notifications/test", { method: "POST", body: "{}" });
  els.notifHint.textContent =
    res.channels.length === 0
      ? "尚未配置任何通知 URL/Token。"
      : res.channels.map((c) => `${c.channel}:${c.ok ? "成功" : c.error}`).join(" · ");
});

// === Real-Time SSE ===
function connectSse() {
  const es = new EventSource("/events/stream");
  es.onopen = () => {
    els.sseStatusText.textContent = "在线";
  };
  es.onerror = () => {
    els.sseStatusText.textContent = "重连中";
  };
  const types = [
    "brain.status",
    "brain.message",
    "brain.tool_call",
    "brain.error",
    "task.created",
    "task.status_changed",
    "task.cancelled",
    "task.recovered",
    "task.merged",
    "dag.created",
    "dag.node_unblocked",
    "dag.node_integrated",
    "dag.merge_conflict",
    "dag.conflict_resolved",
    "dag.completed",
    "dag.failed",
    "run.started",
    "run.finished",
    "checkpoint.captured",
    "checkpoint.reverted",
    "brain.compacted",
    "hook.blocked",
    "handoff.triggered",
    "handoff.compiled",
    "consult.started",
    "consult.completed",
    "escalation.opened",
    "escalation.resolved",
    "driver.cooldown",
    "watchdog.alert",
    "verification.completed",
    "trigger.fired",
    "notification.sent",
  ];
  for (const type of types) {
    es.addEventListener(type, (e) => {
      appendEventLog(`[${type}] ${e.data.slice(0, 220)}`);
      void refreshAll();
      if (
        state.drawerOpen &&
        state.drawerTab === "agent" &&
        state.selectedTaskId &&
        (type === "run.finished" || type === "run.started" || type === "verification.completed")
      ) {
        const tid = state.selectedTaskId;
        Promise.all([
          api(`/tasks/${encodeURIComponent(tid)}/events?limit=400`).catch(() => null),
          api(`/tasks/${encodeURIComponent(tid)}/diff`).catch(() => null),
        ]).then(([evRes, diffRes]) => {
          if (state.selectedTaskId !== tid) return;
          if (evRes?.events) state.traceEvents = evRes.events;
          if (diffRes && "snapshot" in diffRes) state.selectedDiffSnapshot = diffRes.snapshot;
          renderAgentInspector();
        });
      }
    });
  }

  es.addEventListener("run.event", (e) => {
    try {
      const evt = JSON.parse(e.data);
      const taskId = evt.taskId;
      const inner = evt.data || {};
      const innerType = inner.type || "event";
      if (!taskId) return;

      const summary = formatTicker(evt.driverId, innerType, inner);
      state.liveTickerByTask[taskId] = summary;
      document.querySelectorAll(`[id="ticker-${taskId}"]`).forEach((el) => {
        const child = state.tasksById[taskId];
        if (el.classList.contains("dag-child-ticker") && child?.dagKey) {
          el.innerHTML = `<strong>${esc(child.dagKey)}</strong> · ${esc(summary)}`;
        } else {
          el.textContent = summary;
        }
      });

      if (state.drawerOpen && state.drawerTab === "agent" && state.selectedTaskId === taskId) {
        state.traceEvents.push({
          taskId,
          runId: evt.runId,
          driverId: evt.driverId,
          eventType: innerType,
          payload: inner,
          createdAt: evt.timestamp || Date.now(),
        });
        if (state.traceEvents.length > 500) state.traceEvents.shift();
        if (state.agentSubtab === "session" && state.selectedTaskDetail) {
          const runs = state.selectedTaskDetail.runs || [];
          const activeRun = runs.find((r) => r.id === state.selectedRunId) || runs.at(-1) || null;
          renderCodexSessionStream(state.selectedTaskDetail, activeRun);
        }
      }
    } catch {
      // ignore
    }
  });
}

void refreshAll({ scrollToBottom: true });
connectSse();
setInterval(() => void refreshAll(), 8000);
