const { escapeHtml: esc, renderMarkdown } = window.KovraMarkdown;

// === Application State ===
const state = {
  repoPath: "",
  brainConfig: null,
  sessions: [],
  activeSessionId: "default",
  projects: [],
  projectsById: {},
  messages: [],
  drivers: [],
  tasks: [],
  tasksById: {},
  workspacesData: null,
  activeWorkers: [],
  liveTickerByTask: {},

  // Navigation & T3 3-Column Layout
  view: "brain", // "brain" | "thread" | "new"
  sidebarCollapsed: false,
  sidebarFilter: "all", // "all" | "active" | "ready"
  sidebarSearch: "",
  diffPanelOpen: false,

  // Active Thread / Workspace Context
  selectedTaskId: null,
  selectedRunId: null, // null = latest run, "" = all runs
  selectedDiffRunId: "", // "" = whole workspace diff, runId = per-run checkpoint diff
  selectedDiffSnapshot: null,
  diffPanelMode: "diff", // "diff" | "preview"
  previewFilePath: "",
  previewContent: null, // { path, kind: "svg"|"image"|"md"|"text", text?: string, url: string }
  traceEvents: [],
  lastLocalApply: null,

  // Contextual Composer Selections
  brainModePref: "auto", // "auto" | "local-readonly" | "local-inplace" | "isolated-detached" | "isolated"
  newMode: "isolated-detached",
  newDriverId: "",
  newRole: "implement",
  threadAction: "dispatch", // "dispatch" | "handoff" | "consult"
  threadDriverId: "",
  threadRole: "implement",
  composerPending: false,
  composerInputVersion: 0,
};

const els = {
  sidebar: document.getElementById("sidebar"),
  repoLabel: document.getElementById("repoLabel"),
  btnNewThread: document.getElementById("btnNewThread"),
  btnCollapseSidebar: document.getElementById("btnCollapseSidebar"),
  btnExpandSidebar: document.getElementById("btnExpandSidebar"),
  sidebarSearch: document.getElementById("sidebarSearch"),
  sidebarList: document.getElementById("sidebarList"),
  sessionList: document.getElementById("sessionList"),
  btnNewSessionInline: document.getElementById("btnNewSessionInline"),
  navSuperBrain: document.getElementById("navSuperBrain"),
  brainNavDot: document.getElementById("brainNavDot"),
  brainNavSub: document.getElementById("brainNavSub"),
  btnOpenFleet: document.getElementById("btnOpenFleet"),
  fleetStatusDot: document.getElementById("fleetStatusDot"),
  fleetSummaryText: document.getElementById("fleetSummaryText"),
  btnStopAll: document.getElementById("btnStopAll"),
  btnOpenSettings: document.getElementById("btnOpenSettings"),

  stageTitle: document.getElementById("stageTitle"),
  stageBadges: document.getElementById("stageBadges"),
  stageActions: document.getElementById("stageActions"),
  attentionStrip: document.getElementById("attentionStrip"),
  stageScroll: document.getElementById("stageScroll"),
  viewBrain: document.getElementById("viewBrain"),
  viewThread: document.getElementById("viewThread"),
  viewNew: document.getElementById("viewNew"),
  threadDagSlot: document.getElementById("threadDagSlot"),
  runSwitcher: document.getElementById("runSwitcher"),
  sessionStream: document.getElementById("sessionStream"),

  thinkingBar: document.getElementById("thinkingBar"),
  thinkingText: document.getElementById("thinkingText"),
  composerForm: document.getElementById("composerForm"),
  composerInput: document.getElementById("composerInput"),
  composerControls: document.getElementById("composerControls"),
  btnResetBrain: document.getElementById("btnResetBrain"),
  btnSend: document.getElementById("btnSend"),

  diffPanel: document.getElementById("diffPanel"),
  tabDiffView: document.getElementById("tabDiffView"),
  tabPreviewView: document.getElementById("tabPreviewView"),
  diffFileCount: document.getElementById("diffFileCount"),
  btnRefreshDiff: document.getElementById("btnRefreshDiff"),
  btnCloseDiff: document.getElementById("btnCloseDiff"),
  diffPathBar: document.getElementById("diffPathBar"),
  diffCheckpointBar: document.getElementById("diffCheckpointBar"),
  diffFileList: document.getElementById("diffFileList"),
  diffBody: document.getElementById("diffBody"),
  diffFooterActions: document.getElementById("diffFooterActions"),

  toastStack: document.getElementById("toastStack"),
  actionModal: document.getElementById("actionModal"),
  actionModalTitle: document.getElementById("actionModalTitle"),
  actionModalDesc: document.getElementById("actionModalDesc"),
  actionModalInput: document.getElementById("actionModalInput"),
  btnCloseActionModal: document.getElementById("btnCloseActionModal"),
  btnCancelActionModal: document.getElementById("btnCancelActionModal"),
  btnConfirmActionModal: document.getElementById("btnConfirmActionModal"),

  settingsModal: document.getElementById("settingsModal"),
  projectSettingsList: document.getElementById("projectSettingsList"),
  prjAddPath: document.getElementById("prjAddPath"),
  prjAddName: document.getElementById("prjAddName"),
  prjAddPolicy: document.getElementById("prjAddPolicy"),
  prjAddVerify: document.getElementById("prjAddVerify"),
  prjHint: document.getElementById("prjHint"),
  memoryStatsText: document.getElementById("memoryStatsText"),
  memSearchInput: document.getElementById("memSearchInput"),
  memoryList: document.getElementById("memoryList"),
  memAddKey: document.getElementById("memAddKey"),
  memAddScope: document.getElementById("memAddScope"),
  memAddPinned: document.getElementById("memAddPinned"),
  memAddContent: document.getElementById("memAddContent"),
  memHint: document.getElementById("memHint"),
  driverList: document.getElementById("driverList"),
  sseStatusText: document.getElementById("sseStatusText"),
  eventLog: document.getElementById("eventLog"),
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

// === Toast & Action Modal Helpers (Zero native alert/prompt!) ===
function showToast(message, kind = "info", durationMs = 3600) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  els.toastStack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

let pendingActionResolve = null;
function openActionModal({ title, desc, placeholder = "", defaultValue = "", showInput = false, confirmLabel = "确认" }) {
  return new Promise((resolve) => {
    pendingActionResolve = resolve;
    els.actionModalTitle.textContent = title;
    els.actionModalDesc.textContent = desc;
    els.btnConfirmActionModal.textContent = confirmLabel;
    if (showInput) {
      els.actionModalInput.classList.remove("hidden");
      els.actionModalInput.placeholder = placeholder;
      els.actionModalInput.value = defaultValue;
      setTimeout(() => els.actionModalInput.focus(), 30);
    } else {
      els.actionModalInput.classList.add("hidden");
      els.actionModalInput.value = "";
    }
    els.actionModal.classList.remove("hidden");
  });
}

function closeActionModal(confirmed) {
  els.actionModal.classList.add("hidden");
  const res = pendingActionResolve;
  pendingActionResolve = null;
  if (!res) return;
  if (!confirmed) res(null);
  else res(els.actionModalInput.classList.contains("hidden") ? true : els.actionModalInput.value.trim());
}

els.btnCloseActionModal.addEventListener("click", () => closeActionModal(false));
els.btnCancelActionModal.addEventListener("click", () => closeActionModal(false));
els.btnConfirmActionModal.addEventListener("click", () => closeActionModal(true));
els.actionModalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    closeActionModal(true);
  } else if (e.key === "Escape") {
    closeActionModal(false);
  }
});

// === Formatting & Status Helpers ===
function fmtTime(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function fmtRelTime(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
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
    t &&
    (t.status === "RUNNING" ||
      t.status === "STOPPING" ||
      t.status === "VERIFYING" ||
      t.status === "HANDING_OFF" ||
      t.status === "INTEGRATING")
  );
}

function isTaskArchived(t) {
  return t && (t.status === "DONE" || t.status === "CANCELLED");
}

function statusDotClass(status) {
  if (status === "RUNNING" || status === "STOPPING" || status === "VERIFYING" || status === "HANDING_OFF" || status === "INTEGRATING") return "dot-run";
  if (status === "READY_FOR_HUMAN" || status === "DONE") return "dot-ok";
  if (status === "WAITING_APPROVAL" || status === "BLOCKED" || status === "PENDING") return "dot-warn";
  if (status === "FAILED" || status === "CANCELLED") return "dot-err";
  return "dot-muted";
}

function statusTagClass(status) {
  if (status === "READY_FOR_HUMAN" || status === "DONE" || status === "COMPLETED") return "tag-ok";
  if (status === "FAILED" || status === "CANCELLED" || status === "FAILED_QUOTA" || status === "FAILED_ERROR" || status === "INTERRUPTED") return "tag-err";
  if (status === "RUNNING" || status === "STOPPING" || status === "VERIFYING" || status === "HANDING_OFF" || status === "INTEGRATING") return "tag-info";
  return "tag-warn";
}

function statusLabel(status) {
  const map = {
    PENDING: "待执行",
    BLOCKED: "等依赖",
    RUNNING: "运行中",
    STOPPING: "正在停止",
    HANDING_OFF: "接力中",
    VERIFYING: "验证中",
    INTEGRATING: "合流中",
    WAITING_APPROVAL: "待拍板",
    READY_FOR_HUMAN: "待验收",
    DONE: "已完成",
    CANCELLED: "已停止",
    FAILED: "失败",
    COMPLETED: "已完成",
    INTERRUPTED: "已中断",
    FAILED_QUOTA: "429限流",
    FAILED_LOOP: "死循环",
    FAILED_STALL: "超时",
    FAILED_ERROR: "异常",
  };
  return map[status] || status;
}

function getWorkspaceMode(t) {
  if (t.workspaceMode) return t.workspaceMode;
  return t.worktreePath && t.worktreePath === t.repoPath ? "local-inplace" : "isolated";
}

function isIsolatedWorktreeTask(t) {
  return (
    getWorkspaceMode(t) === "isolated" &&
    Boolean(t.worktreePath) &&
    t.worktreePath !== t.repoPath &&
    (t.branchName?.startsWith("kovra/") || t.branchName === "detached" || t.detachedHead === true)
  );
}

function workspaceModeBadge(t, includePort = true) {
  const mode = getWorkspaceMode(t);
  const portPill =
    includePort && t.workspacePort
      ? `<span class="ws-pill ws-port" title="动态端口 KOVRA_PORT">:${esc(String(t.workspacePort))}</span>`
      : "";
  if (mode === "local-readonly") return `<span class="ws-pill ws-ro">Local 只读</span>`;
  if (mode === "local-inplace") return `<span class="ws-pill ws-inplace">Local 就地</span>`;
  if (t.detachedHead || t.branchName === "detached") return `<span class="ws-pill ws-detached">Detached</span>${portPill}`;
  return `<span class="ws-pill ws-isolated">隔离</span>${portPill}`;
}

function workspaceShortLabel(t) {
  const mode = getWorkspaceMode(t);
  if (mode === "local-readonly") return "Local 只读";
  if (mode === "local-inplace") return "Local 就地";
  if (t.detachedHead || t.branchName === "detached") return `Detached${t.workspacePort ? ` :${t.workspacePort}` : ""}`;
  return `${t.branchName || "Worktree"}${t.workspacePort ? ` :${t.workspacePort}` : ""}`;
}

function getDagChildren(parentTaskId) {
  return state.tasks
    .filter((t) => t.parentTaskId === parentTaskId)
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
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

function getActiveSession() {
  return (
    state.sessions.find((s) => s.id === state.activeSessionId) ||
    state.sessions[0] || { id: state.activeSessionId || "default", title: "主控对话", unreadCount: 0 }
  );
}

function getProjectLabelForTask(t) {
  if (t.projectId && state.projectsById[t.projectId]) {
    return state.projectsById[t.projectId].name;
  }
  const byPath = state.projects.find((p) => p.repoPath && t.repoPath && p.repoPath === t.repoPath);
  if (byPath) return byPath.name;
  const parts = String(t.repoPath || state.repoPath || "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || "默认项目";
}

function projectScopeOptionsHtml(selectedId) {
  return [
    `<option value="" ${!selectedId ? "selected" : ""}>焦点：自由对话</option>`,
    ...state.projects.map(
      (p) => `<option value="${esc(p.id)}" ${selectedId === p.id ? "selected" : ""}>@${esc(p.name)}</option>`,
    ),
  ].join("");
}

// === Data Sync ===
async function refreshAll(opts = {}) {
  try {
    const sid = encodeURIComponent(state.activeSessionId || "default");
    const [brainRes, drvRes, taskRes, wsRes] = await Promise.all([
      api(`/brain/state?sessionId=${sid}`),
      api("/drivers"),
      api("/tasks"),
      api("/workspaces").catch(() => null),
    ]);
    state.repoPath = brainRes.repoPath || "";
    state.brainConfig = brainRes.config;
    state.sessions = Array.isArray(brainRes.sessions) ? brainRes.sessions : [];
    if (brainRes.activeSessionId) state.activeSessionId = brainRes.activeSessionId;
    state.projects = Array.isArray(brainRes.projects) ? brainRes.projects : [];
    state.projectsById = {};
    for (const p of state.projects) state.projectsById[p.id] = p;
    state.messages = brainRes.messages || [];
    state.drivers = drvRes.drivers || [];
    state.tasks = taskRes.tasks || [];
    state.workspacesData = wsRes;
    state.activeWorkers = taskRes.activeWorkers || brainRes.activeWorkers || [];
    state.tasksById = {};
    for (const t of state.tasks) state.tasksById[t.id] = t;

    renderSidebar();
    renderStageHeader();
    renderAttentionStrip();
    renderComposer();

    if (state.view === "brain") {
      renderBrainView(opts.scrollToBottom === true);
    } else if (state.view === "thread" && state.selectedTaskId && state.tasksById[state.selectedTaskId]) {
      renderThreadView();
      if (state.diffPanelOpen) renderDiffPanel();
    }

    if (!els.settingsModal.classList.contains("hidden")) {
      renderDriverList();
      renderProjectSettingsList();
    }
    return true;
  } catch (err) {
    appendEventLog(`[ui.error] ${err.message}`);
    return false;
  }
}

async function loadThreadData(taskId) {
  const [evRes, diffRes] = await Promise.all([
    api(`/tasks/${encodeURIComponent(taskId)}/events?limit=400`).catch(() => ({ events: [] })),
    api(`/tasks/${encodeURIComponent(taskId)}/diff`).catch(() => ({ snapshot: null })),
  ]);
  if (state.selectedTaskId !== taskId) return;
  state.traceEvents = evRes.events || [];
  state.selectedDiffSnapshot = diffRes.snapshot ?? null;
  state.selectedDiffRunId = "";
  renderThreadView();
  renderStageHeader();
  if (state.diffPanelOpen) renderDiffPanel();
}

// === Navigation (T3 View Switching) ===
function switchToBrain() {
  state.view = "brain";
  state.selectedTaskId = null;
  state.diffPanelOpen = false;
  els.diffPanel.classList.add("hidden");
  els.viewBrain.classList.remove("hidden");
  els.viewThread.classList.add("hidden");
  els.viewNew.classList.add("hidden");
  renderSidebar();
  renderStageHeader();
  renderComposer();
  renderBrainView(true);
}

window.openBrainSession = async (sessionId) => {
  if (!sessionId) return;
  state.activeSessionId = sessionId;
  state.view = "brain";
  state.selectedTaskId = null;
  state.diffPanelOpen = false;
  els.diffPanel.classList.add("hidden");
  els.viewBrain.classList.remove("hidden");
  els.viewThread.classList.add("hidden");
  els.viewNew.classList.add("hidden");
  await api(`/brain/sessions/${encodeURIComponent(sessionId)}/read`, { method: "POST", body: "{}" }).catch(() => {});
  await refreshAll({ scrollToBottom: true });
  els.composerInput.focus();
};

window.createNewSession = async (projectScopeId = undefined) => {
  try {
    const res = await api("/brain/sessions", {
      method: "POST",
      body: JSON.stringify({
        projectScopeId: projectScopeId || undefined,
      }),
    });
    if (res.session?.id) {
      await window.openBrainSession(res.session.id);
    }
  } catch (err) {
    showToast(`创建新对话失败：${err.message}`, "err");
  }
};

window.deleteBrainSession = async (sessionId) => {
  const target = state.sessions.find((s) => s.id === sessionId);
  const ok = await openActionModal({
    title: sessionId === "default" ? "清空主控对话" : "删除对话",
    desc:
      sessionId === "default"
        ? "清空默认主控对话的消息记录？（所有项目任务与长期记忆不受影响）"
        : `删除对话「${target?.title || sessionId}」？（该对话派发的项目任务与长期记忆不受影响）`,
    confirmLabel: sessionId === "default" ? "清空" : "删除",
  });
  if (!ok) return;
  try {
    await api(`/brain/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (state.activeSessionId === sessionId) {
      state.activeSessionId = "default";
    }
    await refreshAll({ scrollToBottom: true });
  } catch (err) {
    showToast(`删除对话失败：${err.message}`, "err");
  }
};

window.setSessionProjectScope = async (projectId) => {
  const sid = state.activeSessionId || "default";
  try {
    await api(`/brain/sessions/${encodeURIComponent(sid)}`, {
      method: "PATCH",
      body: JSON.stringify({ projectScopeId: projectId || null }),
    });
    await refreshAll();
  } catch (err) {
    showToast(`切换焦点项目失败：${err.message}`, "err");
  }
};

window.openProjectManager = () => void openSettings("projects");

function switchToNewThread() {
  state.view = "new";
  state.selectedTaskId = null;
  state.diffPanelOpen = false;
  els.diffPanel.classList.add("hidden");
  els.viewBrain.classList.add("hidden");
  els.viewThread.classList.add("hidden");
  els.viewNew.classList.remove("hidden");
  syncNewModeCards();
  renderSidebar();
  renderStageHeader();
  renderComposer();
  els.composerInput.focus();
}

window.openThread = async (taskId, opts = {}) => {
  if (!state.tasksById[taskId]) {
    await refreshAll();
  }
  const task = state.tasksById[taskId];
  if (!task) return;

  state.view = "thread";
  state.selectedTaskId = taskId;
  state.selectedRunId = null;
  state.selectedDiffRunId = "";
  state.diffPanelMode = "diff";
  state.previewFilePath = "";
  state.previewContent = null;
  state.traceEvents = [];
  state.selectedDiffSnapshot = null;

  if (opts.openDiff === true) {
    state.diffPanelOpen = true;
    els.diffPanel.classList.remove("hidden");
  }

  els.viewBrain.classList.add("hidden");
  els.viewThread.classList.remove("hidden");
  els.viewNew.classList.add("hidden");

  renderSidebar();
  renderStageHeader();
  renderComposer();
  renderThreadView();
  if (state.diffPanelOpen) renderDiffPanel();

  await loadThreadData(taskId);
};

function toggleSidebar() {
  state.sidebarCollapsed = !state.sidebarCollapsed;
  els.sidebar.classList.toggle("collapsed", state.sidebarCollapsed);
  els.btnExpandSidebar.classList.toggle("hidden", !state.sidebarCollapsed);
}

function toggleDiffPanel(forceState) {
  if (state.view !== "thread") return;
  state.diffPanelOpen = typeof forceState === "boolean" ? forceState : !state.diffPanelOpen;
  els.diffPanel.classList.toggle("hidden", !state.diffPanelOpen);
  renderStageHeader();
  if (state.diffPanelOpen) {
    renderDiffPanel();
  }
}

// === 1. Render Left Sidebar (Conversations + Project-Grouped Tasks) ===
function renderSidebar() {
  const parts = state.repoPath.split(/[\\/]/).filter(Boolean);
  const defaultName = parts[parts.length - 1] || state.repoPath || "kovra";
  els.repoLabel.textContent =
    state.projects.length > 1 ? `${state.projects.length} 个项目` : state.projects[0]?.name || defaultName;
  els.repoLabel.title =
    state.projects.length > 0
      ? state.projects.map((p) => `${p.name}: ${p.repoPath}`).join("\n")
      : state.repoPath;

  const cfg = state.brainConfig;
  const brainReady = Boolean(cfg && cfg.enabled && cfg.hasApiKey && cfg.model);
  els.brainNavDot.className = `status-dot ${cfg?.thinking ? "dot-run" : brainReady ? "dot-ok" : "dot-warn"}`;
  els.brainNavSub.textContent = brainReady ? cfg.model : "未配置模型";
  els.navSuperBrain.classList.toggle("active", state.view === "brain");

  // Fleet footer summary
  const availDrivers = state.drivers.filter((d) => d.available && !d.inCooldown);
  const cooldownDrivers = state.drivers.filter((d) => d.inCooldown);
  els.fleetStatusDot.className = `status-dot ${availDrivers.length > 0 ? "dot-ok" : cooldownDrivers.length > 0 ? "dot-warn" : "dot-err"}`;
  els.fleetSummaryText.textContent =
    availDrivers.length > 0
      ? `${availDrivers.map((d) => d.driverId).join(" · ")} 探测通过`
      : cooldownDrivers.length > 0
        ? `${cooldownDrivers.length} 引擎冷却中`
        : "检查引擎状态";

  const runningCount = state.tasks.filter(isTaskActive).length;
  els.btnStopAll.classList.toggle("hidden", runningCount === 0);

  const q = state.sidebarSearch.trim().toLowerCase();

  // A. Super-Agent Conversation Sessions
  const sessions = state.sessions.length > 0
    ? state.sessions
    : [{ id: "default", title: "主控对话", unreadCount: 0, updatedAt: Date.now() }];
  const visibleSessions = q
    ? sessions.filter((s) => {
        const prj = s.projectScopeId ? state.projectsById[s.projectScopeId]?.name || "" : "自由";
        return `${s.title} ${prj}`.toLowerCase().includes(q);
      })
    : sessions;

  if (els.sessionList) {
    els.sessionList.innerHTML = visibleSessions
      .map((s) => {
        const isActive = state.view === "brain" && state.activeSessionId === s.id;
        const scopedPrj = s.projectScopeId ? state.projectsById[s.projectScopeId] : null;
        const scopeBadge = scopedPrj
          ? `<span class="scope-chip">@${esc(scopedPrj.name)}</span>`
          : `<span class="scope-chip scope-chip-global">自由</span>`;
        const unread =
          s.unreadCount > 0 && !isActive ? `<span class="unread-badge">${s.unreadCount}</span>` : "";
        const delBtn =
          sessions.length > 1 || s.id !== "default"
            ? `<button type="button" class="session-del-btn" title="删除对话" onclick="event.stopPropagation();window.deleteBrainSession('${esc(s.id)}')">✕</button>`
            : "";
        return `<div class="session-item ${isActive ? "active" : ""}" role="button" tabindex="0" onclick="window.openBrainSession('${esc(s.id)}')" title="${esc(s.title)}">
          <div class="session-item-main">
            <div class="session-item-title">${esc(s.title)}</div>
            <div class="session-item-meta">${scopeBadge}<span>${esc(fmtRelTime(s.updatedAt || s.createdAt))}</span></div>
          </div>
          <div class="session-item-right">${unread}${delBtn}</div>
        </div>`;
      })
      .join("");
  }

  // B. Project-Grouped Engineering Tasks
  const topTasks = state.tasks.filter((t) => !(t.parentTaskId && state.tasksById[t.parentTaskId]));
  const matchesFilter = (t) => {
    if (state.sidebarFilter === "active" && !isTaskActive(t) && t.status !== "WAITING_APPROVAL") return false;
    if (state.sidebarFilter === "ready" && t.status !== "READY_FOR_HUMAN") return false;
    if (q) {
      const prjName = getProjectLabelForTask(t);
      const hay = `${t.id} ${t.goal} ${t.branchName || ""} ${t.dagKey || ""} ${prjName}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  const visible = topTasks.filter(matchesFilter);
  const activeThreads = visible.filter((t) => !isTaskArchived(t));
  const archivedThreads = visible.filter((t) => isTaskArchived(t));

  const renderThreadRow = (t, isChild = false) => {
    const isSel = state.view === "thread" && state.selectedTaskId === t.id;
    const children = isChild ? [] : getDagChildren(t.id);
    const integrated = children.filter((c) => c.status === "DONE" && c.integratedAt).length;
    const dagPct = children.length > 0 ? Math.round((integrated / children.length) * 100) : 0;
    const label = isChild ? t.dagKey || t.id : t.goal;
    const subLeft = isChild
      ? statusLabel(t.status)
      : children.length > 0
        ? `DAG ${integrated}/${children.length} · ${statusLabel(t.status)}`
        : `${statusLabel(t.status)} · ${workspaceShortLabel(t)}`;

    const showChildren =
      !isChild &&
      children.length > 0 &&
      (isSel || children.some((c) => c.id === state.selectedTaskId) || isTaskActive(t));

    return `<button type="button" class="thread-item ${isSel ? "active" : ""} ${isChild ? "is-child" : ""}" onclick="window.openThread('${esc(t.id)}')" title="${esc(t.goal)}">
      <span class="status-dot ${statusDotClass(t.status)}" style="margin-top:5px"></span>
      <div class="thread-item-body">
        <div class="thread-item-head">
          <span class="thread-title">${esc(label)}</span>
          <span class="thread-time">${esc(fmtRelTime(t.updatedAt || t.createdAt))}</span>
        </div>
        <div class="thread-sub">${esc(subLeft)}</div>
        ${children.length > 0 ? `<div class="thread-mini-bar"><div class="thread-mini-fill" style="width:${dagPct}%"></div></div>` : ""}
      </div>
    </button>${showChildren ? children.map((c) => renderThreadRow(c, true)).join("") : ""}`;
  };

  const partsHtml = [];
  partsHtml.push(`<div class="sidebar-group-label">
    <span>项目任务</span>
    <button type="button" class="btn-subtle" style="padding:0 4px;font-size:10.5px" onclick="window.openProjectManager()" title="管理本地项目与隔离策略">⚙ 项目</button>
  </div>`);

  if (activeThreads.length > 0) {
    const groups = new Map();
    for (const t of activeThreads) {
      const prjName = getProjectLabelForTask(t);
      if (!groups.has(prjName)) groups.set(prjName, []);
      groups.get(prjName).push(t);
    }
    const showGroupHeader = state.projects.length > 1 || groups.size > 1;
    for (const [prjName, list] of groups.entries()) {
      if (showGroupHeader) {
        partsHtml.push(`<div class="project-group">
          <div class="project-group-head">
            <span class="project-group-name">📁 ${esc(prjName)}</span>
            <span class="project-group-count">${list.length}</span>
          </div>
          ${list.map((t) => renderThreadRow(t, false)).join("")}
        </div>`);
      } else {
        partsHtml.push(list.map((t) => renderThreadRow(t, false)).join(""));
      }
    }
  } else if (archivedThreads.length === 0) {
    partsHtml.push(`<div class="empty-hint" style="padding:16px 8px">暂无进行中的工程任务。<br/>在上方与 <strong>Super-Agent</strong> 对话，需要改代码时会自动立项。</div>`);
  }

  if (archivedThreads.length > 0) {
    partsHtml.push(`<details class="sidebar-archive" ${activeThreads.length === 0 ? "open" : ""}>
      <summary><span>▸ 已完成 / 已归档</span><span>${archivedThreads.length}</span></summary>
      <div class="sidebar-archive-list">${archivedThreads.map((t) => renderThreadRow(t, false)).join("")}</div>
    </details>`);
  }

  els.sidebarList.innerHTML = partsHtml.join("");
}

// === 2. Render Center Stage Header & Attention Strip ===
function renderStageHeader() {
  if (state.view === "brain") {
    const session = getActiveSession();
    els.stageTitle.textContent = session.title || "Super-Agent 主控";
    const runningCount = state.tasks.filter(isTaskActive).length;
    const readyCount = state.tasks.filter((t) => t.status === "READY_FOR_HUMAN" && !t.parentTaskId).length;
    const badges = [];
    if (session.projectScopeId && state.projectsById[session.projectScopeId]) {
      badges.push(`<span class="scope-chip">@${esc(state.projectsById[session.projectScopeId].name)}</span>`);
    } else {
      badges.push(`<span class="scope-chip scope-chip-global">自由对话</span>`);
    }
    if (runningCount > 0) badges.push(`<span class="status-tag tag-info">${runningCount} 运行中</span>`);
    if (readyCount > 0) badges.push(`<span class="status-tag tag-ok">${readyCount} 待验收</span>`);
    els.stageBadges.innerHTML = badges.join("");
    els.stageActions.innerHTML = `
      <button type="button" class="btn-xs" onclick="window.createNewSession()">＋ 新对话</button>
      <button type="button" class="btn-xs" onclick="window.openProjectManager()">📁 项目 (${state.projects.length || 1})</button>
    `;
    return;
  }

  if (state.view === "new") {
    els.stageTitle.textContent = "新建工作区线程";
    els.stageBadges.innerHTML = "";
    els.stageActions.innerHTML = `<button type="button" class="btn-xs" onclick="window.openBrainView()">← 返回 Super Brain</button>`;
    return;
  }

  const task = state.tasksById[state.selectedTaskId];
  if (!task) {
    els.stageTitle.textContent = "工作区";
    els.stageBadges.innerHTML = "";
    els.stageActions.innerHTML = "";
    return;
  }

  const active = isTaskActive(task);
  const isolatedWt = isIsolatedWorktreeTask(task);
  const canApply = !active && isolatedWt && !task.parentTaskId;
  const canCreateBranch = !active && isolatedWt && !task.parentTaskId && (task.detachedHead || task.branchName === "detached");
  const canMerge = !task.parentTaskId && task.status === "READY_FOR_HUMAN" && isolatedWt;
  const diffCount =
    (state.selectedDiffSnapshot?.changedFiles?.length || 0) +
    (state.selectedDiffSnapshot?.untrackedFiles?.length || 0);

  els.stageTitle.textContent = task.dagKey ? `${task.dagKey} · ${task.goal}` : task.goal;
  els.stageTitle.title = `${task.id} · ${task.goal}`;
  els.stageBadges.innerHTML = [
    `<span class="status-tag ${statusTagClass(task.status)}">${statusLabel(task.status)}</span>`,
    workspaceModeBadge(task, true),
    task.parentTaskId
      ? `<button type="button" class="btn-subtle" onclick="window.openThread('${esc(task.parentTaskId)}')">← 父 DAG</button>`
      : "",
  ].join("");

  els.stageActions.innerHTML = [
    active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(task.id)}')">■ 停止</button>` : "",
    `<button type="button" class="btn-xs ${state.diffPanelOpen ? "active" : ""}" onclick="window.toggleDiff()" title="打开/收起右侧 Diff 面板 (Ctrl+D)">Diff${diffCount > 0 ? ` (${diffCount})` : ""}</button>`,
    canApply ? `<button type="button" class="btn-xs" onclick="window.applyTaskToLocal('${esc(task.id)}')" title="预览应用到主目录（带安全快照一键撤回）">↙ 应用本地</button>` : "",
    canCreateBranch ? `<button type="button" class="btn-xs" onclick="window.promoteTaskBranch('${esc(task.id)}')">⎇ 建分支</button>` : "",
    canMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并</button>` : "",
  ].join("");
}

function renderAttentionStrip() {
  const banners = [];
  if (state.lastLocalApply) {
    banners.push(`<div class="thread-ref-card state-ready" style="cursor:default">
      <div class="focus-card-row">
        <div class="focus-card-left">
          <span class="ws-pill ws-inplace">本地预览中</span>
          <span class="focus-card-title">已将 <code>${esc(state.lastLocalApply.taskId)}</code> 的 ${state.lastLocalApply.filesCount} 个文件应用到主目录</span>
        </div>
        <div class="focus-card-actions">
          <button type="button" class="btn-xs btn-danger" onclick="window.revertLocalApply()">↺ 撤回本地应用</button>
          <button type="button" class="btn-subtle" onclick="window.dismissLocalApplyBanner()">收起</button>
        </div>
      </div>
    </div>`);
  }

  // Open human escalations stay visible across views so you never miss a decision prompt
  const openEscTasks = state.tasks.filter((t) => (t.escalations || []).some((e) => e.status === "OPEN"));
  for (const t of openEscTasks.slice(0, 2)) {
    const openEsc = t.escalations.find((e) => e.status === "OPEN");
    banners.push(`<div class="thread-ref-card state-approval" style="cursor:default">
      <div class="focus-card-row">
        <div class="focus-card-left">
          <span class="status-tag tag-warn">待你拍板</span>
          <span class="focus-card-title">${esc(t.goal)}</span>
        </div>
        <button type="button" class="btn-xs" onclick="window.openThread('${esc(t.id)}')">进入工作区</button>
      </div>
      <div class="esc-prompt">
        <div class="esc-question">${esc(openEsc.question)}</div>
        ${
          (openEsc.options || []).length > 0
            ? `<div class="esc-options">${openEsc.options
                .map(
                  (opt) =>
                    `<button type="button" class="btn-xs btn-ok" onclick="window.answerEscalation('${esc(t.id)}','${esc(openEsc.id)}',${JSON.stringify(opt).replaceAll('"', "&quot;")})">${esc(opt)}</button>`,
                )
                .join("")}</div>`
            : ""
        }
        <div class="esc-custom">
          <input class="mini-input" style="flex:1" id="esc-in-${esc(t.id)}" placeholder="输入你的答复并恢复执行..." />
          <button type="button" class="btn-xs btn-ok" onclick="window.submitCustomEscalation('${esc(t.id)}','${esc(openEsc.id)}')">提交</button>
        </div>
      </div>
    </div>`);
  }

  if (banners.length === 0) {
    els.attentionStrip.classList.add("hidden");
    els.attentionStrip.innerHTML = "";
    return;
  }
  els.attentionStrip.classList.remove("hidden");
  els.attentionStrip.innerHTML = banners.join("");
}

// === 3. Render Super Brain Global Chat View ===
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

function summarizeSystemEvent(content) {
  const m = /Task\s+(task_[a-f0-9]+)\b[\s\S]*?status=([A-Z_]+)/.exec(content);
  if (m) return `后台事件：${m[1]} → ${statusLabel(m[2])}`;
  if (/consult\.completed/i.test(content)) return "后台事件：异步跨模型审查已完成";
  if (/escalation/i.test(content)) return "后台事件：审批已答复，恢复调度";
  if (/trigger:|schedule:/i.test(content)) return "后台事件：巡检触发器唤醒大脑";
  return "后台事件已唤醒 Super Brain";
}

function renderInlineThreadRefCard(task) {
  const active = isTaskActive(task);
  const children = getDagChildren(task.id);
  const integrated = children.filter((c) => c.status === "DONE" && c.integratedAt).length;
  const stateCls =
    task.status === "WAITING_APPROVAL"
      ? "state-approval"
      : active
        ? "state-running"
        : task.status === "READY_FOR_HUMAN"
          ? "state-ready"
          : task.status === "FAILED"
            ? "state-failed"
            : "";

  const liveLine = active
    ? `<div class="focus-ticker" id="ticker-${esc(task.id)}">${esc(
        state.liveTickerByTask[task.id] || `⚡ 正在执行中…点击进入该工作区实时查看`,
      )}</div>`
    : "";

  return `<div class="thread-ref-card ${stateCls}" onclick="window.openThread('${esc(task.id)}')">
    <div class="focus-card-row">
      <div class="focus-card-left">
        <span class="status-tag ${statusTagClass(task.status)}">${statusLabel(task.status)}</span>
        ${workspaceModeBadge(task, false)}
        ${children.length > 0 ? `<span class="agent-badge-mini">DAG ${integrated}/${children.length}</span>` : ""}
        <span class="focus-card-title">${esc(task.goal)}</span>
      </div>
      <div class="focus-card-actions" onclick="event.stopPropagation()">
        <button type="button" class="btn-xs" onclick="window.openThread('${esc(task.id)}')">打开线程 →</button>
        <button type="button" class="btn-xs" onclick="window.openThread('${esc(task.id)}',{openDiff:true})">Diff</button>
      </div>
    </div>
    ${liveLine}
    ${task.status === "FAILED" && task.failure?.message ? `<div class="muted">失败原因：${esc(task.failure.message)}</div>` : ""}
  </div>`;
}

function renderBrainView(forceScroll) {
  const wasNearBottom =
    els.stageScroll.scrollHeight - els.stageScroll.scrollTop - els.stageScroll.clientHeight < 120;

  if (state.messages.length === 0) {
    const session = getActiveSession();
    const scopedPrj = session.projectScopeId ? state.projectsById[session.projectScopeId] : null;
    const scopeDesc = scopedPrj
      ? `当前已聚焦项目 <strong>@${esc(scopedPrj.name)}</strong>；直接说想法或需求，普通问题直接答，需要动手改代码时会自动立项并托管隔离环境。`
      : `直接和 <strong>Super-Agent</strong> 自然对话——闲聊、架构讨论和查进展都不会建工作区；只有真正的开发任务才自动立项并按项目归档。`;
    els.viewBrain.innerHTML = `<div class="welcome-box">
      <div class="hero-mark">✦</div>
      <h1>今天想让 Kovra 推进什么？</h1>
      <p>${scopeDesc}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:6px">
        <button type="button" class="ghost-btn" onclick="window.sendQuickPrompt('汇报当前有哪些待验收任务、已注册项目和可用引擎状态。')">查看全局状态</button>
        <button type="button" class="ghost-btn" onclick="window.sendQuickPrompt('帮我快速诊断当前仓库的架构与最值得优化的 3 个点（只读分析，不改文件）。')">项目只读诊断</button>
      </div>
    </div>`;
    return;
  }

  const latestMsgForTask = {};
  state.messages.forEach((m, idx) => {
    if (m.role === "assistant") {
      for (const id of extractReferencedTaskIds(m)) latestMsgForTask[id] = idx;
    }
  });

  els.viewBrain.innerHTML = state.messages
    .map((m, idx) => {
      if (m.role === "user") {
        return `<div class="turn turn-user"><div class="user-bubble">${esc(m.content)}</div></div>`;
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
              <summary>▸ 调度了 ${tools.length} 项后台操作</summary>
              <div class="tool-disclosure-body">${tools
                .map((tc) => {
                  const taskRef = tc?.result?.parentTaskId || tc?.result?.taskId || tc?.args?.taskId || "";
                  const link = taskRef
                    ? `<button type="button" class="inline-task-link" data-open-task="${esc(taskRef)}">${esc(taskRef)}</button>`
                    : "";
                  return `<div class="tool-line"><span class="${tc.ok ? "ok" : "err"}">${tc.ok ? "✓" : "✕"}</span><span>${esc(tc.tool)}</span>${link}</div>`;
                })
                .join("")}</div>
            </details>`
          : "";

      const refTasks = extractReferencedTaskIds(m)
        .filter((id) => latestMsgForTask[id] === idx)
        .map((id) => state.tasksById[id])
        .filter((t) => Boolean(t) && !t.parentTaskId);

      const cardsHtml =
        refTasks.length > 0
          ? `<div class="inline-task-cards">${refTasks.map(renderInlineThreadRefCard).join("")}</div>`
          : "";

      return `<div class="turn turn-assistant">
        <div class="assistant-meta">
          <span class="assistant-avatar" aria-hidden="true"></span>
          <strong>Super Brain</strong>
          <span>· ${fmtTime(m.createdAt)}</span>
        </div>
        ${toolDisclosure}
        <div class="assistant-body">${renderMarkdown(m.content)}</div>
        ${cardsHtml}
      </div>`;
    })
    .join("");

  if (forceScroll || wasNearBottom) {
    els.stageScroll.scrollTop = els.stageScroll.scrollHeight;
  }
}

// === 4. Render Full-Width Workspace / Thread Execution Session ===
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
      return `<button type="button" class="dag-node-pill ${cls}" title="${esc(c.goal)}" onclick="window.openThread('${esc(c.id)}')">
        <span>${icon}</span><span>${esc(label)}</span><span class="muted">${esc(statusLabel(c.status))}</span>
      </button>`;
    })
    .join("");

  const liveTickersHtml =
    runningChildren.length > 0
      ? `<div class="dag-live-tickers">${runningChildren
          .map((c) => {
            const label = c.dagKey || c.id;
            const drv = c.activeDriverId || c.runs?.at(-1)?.driverId || "worker";
            const text = state.liveTickerByTask[c.id] || `⚡ [${drv}] 正在执行子任务 ${label}...`;
            return `<div class="dag-child-ticker" id="ticker-${esc(c.id)}"><strong>${esc(label)}</strong> · ${esc(text)}</div>`;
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

function stripKovraProtocolTags(text) {
  return String(text || "")
    .replace(/^\s*\[KOVRA_(?:DECISION|DEAD_END):[^\]]*\]\s*$/gim, "")
    .replace(/\[KOVRA_(?:DECISION|DEAD_END):[^\]]*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isVisualAssetPath(p) {
  return /\.(svg|png|jpe?g|webp|gif)$/i.test(String(p || ""));
}

function humanizeToolStep(tool, rawCmd) {
  const clean = prettifyShellCommand(rawCmd);
  if (tool && tool !== "shell" && tool !== "run_command") {
    return `${tool} ${clean}`.slice(0, 110);
  }
  const lower = clean.toLowerCase();
  if (/node\s+--test|npm\s+(?:run\s+)?test|pnpm\s+test|pytest|vitest|jest/.test(lower)) {
    const target = clean.match(/(tests\/[^\s'"`;]+|--test\s+[^\s'"`;]+)/i)?.[0] || "";
    return `🧪 运行测试${target ? ` · ${target}` : ""}`;
  }
  if (/git\s+(?:diff|status|log|branch|rev-parse|add|commit)/.test(lower)) {
    const sub = clean.match(/git\s+(?:-c\s+\S+\s+)*([a-z-]+)/i)?.[1] || "status";
    return `⎇ Git ${sub}`;
  }
  if (/set-content|out-file|writefilesync|new-item|apply_patch|>\s*['"]?[\w./\\-]+/.test(lower)) {
    const file = clean.match(/[\w./\\-]+\.(?:svg|ts|js|mjs|json|md|css|html|txt)/i)?.[0] || "";
    return `✏️ 写入文件${file ? ` · ${file}` : ""}`;
  }
  if (/get-content|\bcat\b|\btype\b|\bhead\b|readfilesync|select-object\s+-first/.test(lower)) {
    const file = clean.match(/[\w./\\-]+\.(?:svg|ts|js|mjs|json|md|css|html|txt)/i)?.[0] || "";
    return `📖 读取文件${file ? ` · ${file}` : ""}`;
  }
  if (/get-childitem|\bls\b|\bdir\b|select-string|\brg\b|findstr|test-path/.test(lower)) {
    const target = clean.match(/(?:packages|docs|tests|src)[\w./\\-]*/i)?.[0] || "";
    return `🔍 查看目录/检索${target ? ` · ${target}` : ""}`;
  }
  return `⚙ ${clean.slice(0, 96)}`;
}

function prettifyShellCommand(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^"?(?:[A-Za-z]:\\+Windows\\+System32\\+WindowsPowerShell\\+v[\d.]+\\+)?powershell(?:\.exe)?"?\s+-Command\s+/i, "");
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  return s.replace(/\s+/g, " ").trim();
}

function buildCodexSessionBlocks(events) {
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
      const cleanLabel = humanizeToolStep(p.tool, rawCmd);
      currentSteps.push({ kind: "tool", label: cleanLabel, rawInput: rawCmd, status: "running", output: "", time: evt.createdAt });
      continue;
    }

    if (type === "tool_result") {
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
        currentSteps.push({ kind: "tool", label: cleanTool, rawInput: cleanTool, status: p.ok ? "ok" : "err", output: String(p.outputSnippet || ""), time: evt.createdAt });
      }
      continue;
    }

    if (type === "thinking") {
      const text = String(p.text || "").trim();
      if (text) currentSteps.push({ kind: "thinking", label: text.slice(0, 120), output: text, status: "think", time: evt.createdAt });
      continue;
    }

    if (type === "message") {
      const text = String(p.text || "").trim();
      if (!text) continue;
      flushSteps();
      blocks.push({ kind: "message", text, time: evt.createdAt });
      continue;
    }

    if (type === "verification") {
      flushSteps();
      blocks.push({ kind: "verification", payload: p, time: evt.createdAt });
      continue;
    }

    if (type === "quota_error" || type === "error") {
      flushSteps();
      blocks.push({ kind: "error", isQuota: type === "quota_error", text: p.rawMessage || p.message || JSON.stringify(p), time: evt.createdAt });
    }
  }
  flushSteps();
  return blocks;
}

function renderThreadView() {
  const task = state.tasksById[state.selectedTaskId];
  if (!task) return;

  const runs = task.runs || [];
  const activeRun =
    state.selectedRunId === ""
      ? null
      : runs.find((r) => r.id === state.selectedRunId) || runs.at(-1) || null;
  const isRunningNow = activeRun && activeRun.status === "RUNNING";

  els.threadDagSlot.innerHTML = renderDagProgressBlock(task);

  // Run switcher bar
  if (runs.length === 0) {
    els.runSwitcher.innerHTML = task.status === "FAILED"
      ? `<span class="muted">任务未能启动 Agent，失败原因见下方。修正后可重新派发。</span>`
      : `<span class="muted">工作区已就绪，尚无 Agent 运行记录。可在下方直接输入指令开始执行。</span>`;
  } else {
    els.runSwitcher.innerHTML =
      runs
        .map((r, idx) => {
          const isSel = activeRun ? r.id === activeRun.id : false;
          const tok = r.usage ? `${fmtTokens((r.usage.inputTokens || 0) + (r.usage.outputTokens || 0))} tok` : "";
          return `<button type="button" class="run-pill ${isSel ? "active" : ""}" onclick="window.selectThreadRun('${esc(r.id)}')">
            <span>#${idx + 1} ${esc(r.driverId)}</span>
            <span class="muted">${esc(r.role)}${tok ? ` · ${tok}` : ""}</span>
            <span class="status-tag ${statusTagClass(r.status)}">${statusLabel(r.status)}</span>
          </button>`;
        })
        .join("") +
      (runs.length > 1
        ? `<button type="button" class="run-pill ${state.selectedRunId === "" ? "active" : ""}" onclick="window.selectThreadRun('')">全部 Run</button>`
        : "");
  }

  // Session stream
  const filteredEvents = activeRun
    ? state.traceEvents.filter((e) => !e.runId || e.runId === activeRun.id)
    : state.traceEvents;
  const blocks = buildCodexSessionBlocks(filteredEvents);
  const html = [];

  const handoffIn = activeRun?.handoffInId
    ? (task.handoffHistory || []).find((h) => h.id === activeRun.handoffInId)
    : null;
  const promptTitle = handoffIn
    ? `接力交班单 (${handoffIn.fromDriver} → ${activeRun.driverId} · ${handoffIn.reason})`
    : `任务目标 · ${task.id}`;
  const promptDetail = handoffIn
    ? `${task.goal}\n\n交班指令：${handoffIn.nextStepInstruction || "(延续未完成部分)"}`
    : `${task.goal}${task.verifyCommand ? `\n\n验证命令：${task.verifyCommand}` : ""}${task.worktreePath ? `\n工作目录：${task.worktreePath}` : ""}`;

  html.push(`<details class="session-prompt-box" ${blocks.length === 0 ? "open" : ""}>
    <summary><span><strong>${esc(promptTitle)}</strong></span><span class="muted">${activeRun ? fmtDuration(activeRun.startedAt, activeRun.endedAt) : workspaceShortLabel(task)}</span></summary>
    <div class="session-prompt-body">${esc(promptDetail)}</div>
  </details>`);

  blocks.forEach((blk, idx) => {
    if (blk.kind === "steps") {
      const toolCount = blk.steps.filter((s) => s.kind === "tool").length;
      const errCount = blk.steps.filter((s) => s.status === "err").length;
      const thinkCount = blk.steps.filter((s) => s.kind === "thinking").length;
      const parts = [];
      if (toolCount > 0) parts.push(`${toolCount} 次命令/工具`);
      if (thinkCount > 0) parts.push(`${thinkCount} 段思考`);
      if (errCount > 0) parts.push(`${errCount} 次失败`);
      const isOpen = isRunningNow && idx === blocks.length - 1;
      html.push(`<details class="step-group" ${isOpen ? "open" : ""}>
        <summary><span>▸ 执行了 ${parts.join(" · ") || `${blk.steps.length} 步`}</span><span class="muted">${fmtTime(blk.steps[blk.steps.length - 1].time)}</span></summary>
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
            const detail = step.kind === "tool" ? `$ ${step.rawInput}\n\n${step.output || "(无输出)"}` : step.output;
            return `<details class="step-row">
              <summary>${icon}<span class="step-row-label" title="${esc(step.label)}">${esc(step.label)}</span></summary>
              <pre class="step-output">${esc(detail)}</pre>
            </details>`;
          })
          .join("")}</div>
      </details>`);
      return;
    }
    if (blk.kind === "message") {
      const cleanSummary = stripKovraProtocolTags(activeRun?.summary || "");
      const cleanMsg = stripKovraProtocolTags(blk.text);
      if (!cleanMsg || (cleanSummary && cleanMsg === cleanSummary)) return;
      html.push(`<div class="session-commentary">${renderMarkdown(cleanMsg)}</div>`);
      return;
    }
    if (blk.kind === "verification") {
      const v = blk.payload;
      const out = `${String(v.stdout || "")}\n${String(v.stderr || "")}`.trim();
      html.push(`<details class="session-verify-card ${v.ok ? "ok" : "fail"}">
        <summary><span>${v.ok ? "✅" : "❌"} <strong>验证${v.ok ? "通过" : "失败"}</strong> · <code>${esc(v.command)}</code></span><span class="muted">exit ${v.exitCode} · ${fmtDuration(0, v.durationMs)}</span></summary>
        <pre class="step-output" style="margin:0 10px 10px">${esc(out || "(无输出)")}</pre>
      </details>`);
      return;
    }
    if (blk.kind === "error") {
      html.push(`<div class="thread-ref-card state-failed" style="cursor:default">
        <div class="muted">${blk.isQuota ? "🚨 触发 429 限流（Watchdog 自动接管）" : "✕ 运行报错"}</div>
        <div style="font-family:var(--mono);font-size:12px;color:#fca5a5">${esc(blk.text)}</div>
      </div>`);
    }
  });

  // Inline visual artifact showcase (SVG / Images) right inside the thread so icons are IMMEDIATELY visible!
  const allSnapFiles = [
    ...(state.selectedDiffSnapshot?.changedFiles || []),
    ...(state.selectedDiffSnapshot?.untrackedFiles || []),
  ];
  const visualFiles = allSnapFiles.filter(isVisualAssetPath);
  if (visualFiles.length > 0 && task.worktreePath) {
    const cacheVer = task.updatedAt || task.createdAt || 1;
    html.push(`<div class="inline-artifact-strip">${visualFiles
      .map((relPath) => {
        const fileUrl = `/tasks/${encodeURIComponent(task.id)}/file?path=${encodeURIComponent(relPath)}&v=${cacheVer}`;
        return `<div class="visual-preview-card">
          <div class="visual-preview-head">
            <strong style="font-family:var(--mono);font-size:12px">${esc(relPath)}</strong>
            <button type="button" class="btn-xs" onclick="window.previewWorkspaceFile('${esc(relPath)}')">放大预览</button>
          </div>
          <div class="visual-stage-grid">
            <div class="visual-stage dark">
              <div class="visual-sizes">
                <div class="visual-size-item"><img src="${fileUrl}" width="64" height="64" alt="${esc(relPath)}" /><span>64px</span></div>
                <div class="visual-size-item"><img src="${fileUrl}" width="24" height="24" alt="${esc(relPath)}" /><span>24px</span></div>
              </div>
              <span style="font-size:10.5px">深色背景</span>
            </div>
            <div class="visual-stage light">
              <div class="visual-sizes">
                <div class="visual-size-item"><img src="${fileUrl}" width="64" height="64" alt="${esc(relPath)}" /><span>64px</span></div>
                <div class="visual-size-item"><img src="${fileUrl}" width="24" height="24" alt="${esc(relPath)}" /><span>24px</span></div>
              </div>
              <span style="font-size:10.5px">浅色背景</span>
            </div>
          </div>
        </div>`;
      })
      .join("")}</div>`);
  }

  if (task.status === "FAILED" && task.failure?.message) {
    html.push(`<div class="thread-ref-card state-failed" style="cursor:default"><div class="muted">任务失败${task.failure.code ? ` · ${esc(task.failure.code)}` : ""}</div><div>${esc(task.failure.message)}</div></div>`);
  }

  if (isRunningNow) {
    html.push(`<div class="session-live-footer"><span class="spinner"></span><span>${esc(activeRun.driverId)} 正在执行中，新步骤将实时追加…</span></div>`);
  } else if (activeRun?.errorMessage && !activeRun.summary) {
    html.push(`<div class="thread-ref-card state-failed" style="cursor:default"><div class="muted">中断 / 失败原因</div><div style="font-family:var(--mono);font-size:12px;color:#fca5a5">${esc(activeRun.errorMessage)}</div></div>`);
  } else if (activeRun?.summary) {
    html.push(`<div class="session-final-card">${renderMarkdown(stripKovraProtocolTags(activeRun.summary))}</div>`);
  }

  if ((task.decisions || []).length > 0) {
    html.push(`<details class="step-group"><summary>▸ 架构决策 (${task.decisions.length})</summary><div class="step-group-list">${task.decisions
      .map((d) => `<div style="padding:3px 6px;font-size:12.5px"><strong>[${esc(d.authorDriver)}]</strong> ${esc(d.summary)}</div>`)
      .join("")}</div></details>`);
  }
  if ((task.deadEnds || []).length > 0) {
    html.push(`<details class="step-group"><summary>▸ 踩坑黑名单 (${task.deadEnds.length})</summary><div class="step-group-list">${task.deadEnds
      .map((d) => `<div style="padding:3px 6px;font-size:12.5px"><strong>[${esc(d.driver)}] ${esc(d.approach)}</strong> → ${esc(d.reason)}</div>`)
      .join("")}</div></details>`);
  }
  if ((task.consultations || []).length > 0) {
    html.push(`<details class="step-group" open><summary>▸ 跨模型审查记录 (${task.consultations.length})</summary><div class="step-group-list">${task.consultations
      .map((c) => `<div style="padding:8px;border-bottom:1px solid var(--border)"><div class="muted">Peer: ${esc(c.driverId)} · ${fmtTime(c.createdAt)}</div><div style="margin:4px 0;font-size:12.5px"><strong>问：</strong>${esc(c.question)}</div><div class="session-commentary">${renderMarkdown(c.answer)}</div></div>`)
      .join("")}</div></details>`);
  }

  const wasAtBottom =
    els.stageScroll.scrollHeight - els.stageScroll.scrollTop - els.stageScroll.clientHeight < 110;
  els.sessionStream.innerHTML = html.join("");
  if (isRunningNow && wasAtBottom) {
    els.stageScroll.scrollTop = els.stageScroll.scrollHeight;
  }
}

window.selectThreadRun = (runId) => {
  state.selectedRunId = runId;
  renderThreadView();
  if (state.diffPanelOpen) renderDiffPanel();
};

// === 5. Render Right Live Diff & Visual File Preview Panel ===
function renderDiffPanel() {
  const task = state.tasksById[state.selectedTaskId];
  els.tabDiffView.classList.toggle("active", state.diffPanelMode === "diff");
  els.tabPreviewView.classList.toggle("active", state.diffPanelMode === "preview");

  if (!task) {
    els.diffFileCount.textContent = "0";
    els.diffPathBar.classList.add("hidden");
    els.diffCheckpointBar.classList.add("hidden");
    els.diffFileList.innerHTML = "";
    els.diffBody.innerHTML = `<div class="empty-hint">未选中工作区。</div>`;
    els.diffFooterActions.classList.add("hidden");
    return;
  }

  // Always show exact workspace folder path so the user never wonders where generated files live!
  if (task.worktreePath) {
    els.diffPathBar.classList.remove("hidden");
    els.diffPathBar.innerHTML = `
      <span class="diff-path-text" title="${esc(task.worktreePath)}">📁 ${esc(task.worktreePath)}</span>
      <button type="button" class="btn-subtle" onclick="window.copyText(${JSON.stringify(task.worktreePath).replaceAll('"', "&quot;")})">复制路径</button>
    `;
  } else {
    els.diffPathBar.classList.add("hidden");
  }

  const runsWithCp = (task.runs || []).filter((r) => Boolean(r.checkpointRef));
  if (runsWithCp.length > 0 && state.diffPanelMode === "diff") {
    els.diffCheckpointBar.classList.remove("hidden");
    const opts = [
      `<option value="">累计全部变更</option>`,
      ...runsWithCp.map(
        (r, i) => `<option value="${esc(r.id)}" ${state.selectedDiffRunId === r.id ? "selected" : ""}>单棒 #${i + 1} (${esc(r.driverId)})</option>`,
      ),
    ].join("");
    const activeCpRun = state.selectedDiffRunId
      ? runsWithCp.find((r) => r.id === state.selectedDiffRunId)
      : runsWithCp.at(-1);
    els.diffCheckpointBar.innerHTML = `
      <select class="ctrl-select" onchange="window.switchDiffScope(this.value)">${opts}</select>
      ${
        activeCpRun && !isTaskActive(task)
          ? `<button type="button" class="btn-xs" onclick="window.rollbackRun('${esc(task.id)}','${esc(activeCpRun.id)}')">↺ 回滚到此棒快照</button>`
          : ""
      }
    `;
  } else {
    els.diffCheckpointBar.classList.add("hidden");
  }

  const snap = state.selectedDiffSnapshot;
  const changed = snap?.changedFiles || [];
  const untracked = snap?.untrackedFiles || [];
  const allFiles = [...new Set([...changed, ...untracked])];
  els.diffFileCount.textContent = String(allFiles.length);

  els.diffFileList.innerHTML = allFiles
    .map((f) => {
      const isNew = untracked.includes(f);
      const isActive = state.diffPanelMode === "preview" && state.previewFilePath === f;
      const icon = isVisualAssetPath(f) ? "🎨 " : /\.html?$/i.test(f) ? "🌐 " : f.endsWith(".md") ? "📄 " : "";
      return `<button type="button" class="diff-file-chip ${isNew ? "is-new" : ""} ${isActive ? "active" : ""}" onclick="window.previewWorkspaceFile(${JSON.stringify(f).replaceAll('"', "&quot;")})" title="点击预览 ${esc(f)}">${icon}${isNew ? "+ " : ""}${esc(f)}</button>`;
    })
    .join("");

  if (state.diffPanelMode === "preview") {
    const pv = state.previewContent;
    if (!pv) {
      els.diffBody.innerHTML = `<div class="empty-hint">点击上方任意文件即可直接预览（支持 SVG 图标深浅底渲染、图片、Markdown 与源码）。</div>`;
    } else if (pv.kind === "svg") {
      els.diffBody.innerHTML = `<div class="visual-preview-card">
        <div class="visual-preview-head">
          <strong style="font-family:var(--mono);font-size:12px">${esc(pv.path)}</strong>
          <a class="btn-xs" href="${pv.url}" target="_blank" style="text-decoration:none">新标签打开 ↗</a>
        </div>
        <div class="visual-stage dark">
          <div class="visual-sizes">
            <div class="visual-size-item"><img src="${pv.url}" width="128" height="128" alt="${esc(pv.path)}" /><span>128px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="64" height="64" alt="${esc(pv.path)}" /><span>64px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="32" height="32" alt="${esc(pv.path)}" /><span>32px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="16" height="16" alt="${esc(pv.path)}" /><span>16px</span></div>
          </div>
          <span style="font-size:11px">深色背景效果</span>
        </div>
        <div class="visual-stage light">
          <div class="visual-sizes">
            <div class="visual-size-item"><img src="${pv.url}" width="128" height="128" alt="${esc(pv.path)}" /><span>128px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="64" height="64" alt="${esc(pv.path)}" /><span>64px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="32" height="32" alt="${esc(pv.path)}" /><span>32px</span></div>
            <div class="visual-size-item"><img src="${pv.url}" width="16" height="16" alt="${esc(pv.path)}" /><span>16px</span></div>
          </div>
          <span style="font-size:11px">浅色背景效果</span>
        </div>
        <details class="step-group"><summary>▸ 查看 SVG 源码</summary><pre class="diff-pre" style="margin:6px">${esc(pv.text || "")}</pre></details>
      </div>`;
    } else if (pv.kind === "image") {
      els.diffBody.innerHTML = `<div class="visual-preview-card">
        <div class="visual-preview-head"><strong style="font-family:var(--mono);font-size:12px">${esc(pv.path)}</strong></div>
        <div class="visual-stage dark"><img class="visual-img-full" src="${pv.url}" alt="${esc(pv.path)}" /></div>
      </div>`;
    } else if (pv.kind === "html") {
      els.diffBody.innerHTML = `<div class="visual-preview-card">
        <div class="visual-preview-head">
          <strong style="font-family:var(--mono);font-size:12px">${esc(pv.path)}</strong>
          <a class="btn-xs btn-ok" href="${pv.url}" target="_blank" style="text-decoration:none">新标签全屏体验 ↗</a>
        </div>
        <iframe class="html-preview-frame" sandbox="allow-scripts allow-forms allow-modals" src="${pv.url}" title="${esc(pv.path)}"></iframe>
        <details class="step-group"><summary>▸ 查看 HTML 源码</summary><pre class="diff-pre" style="margin:6px">${esc(pv.text || "")}</pre></details>
      </div>`;
    } else if (pv.kind === "md") {
      els.diffBody.innerHTML = `<div class="preview-md-card">${renderMarkdown(pv.text || "")}</div>`;
    } else {
      els.diffBody.innerHTML = `<pre class="diff-pre">${esc(pv.text || "")}</pre>`;
    }
  } else if (!snap) {
    els.diffBody.innerHTML = `<div class="empty-hint">暂无 Diff 快照（可能是只读工作区或已自动回收）。</div>`;
  } else if (!snap.diffExcerpt) {
    els.diffBody.innerHTML = `<div class="empty-hint">当前工作区与基准分支无文件差异。</div>`;
  } else {
    const diffHtml = snap.diffExcerpt
      .split("\n")
      .map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc(line)}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc(line)}</span>`;
        if (line.startsWith("@@") || line.startsWith("diff ")) return `<span class="diff-hdr">${esc(line)}</span>`;
        return esc(line);
      })
      .join("\n");
    els.diffBody.innerHTML = `<pre class="diff-pre">${diffHtml}</pre>`;
  }

  const active = isTaskActive(task);
  const isolatedWt = isIsolatedWorktreeTask(task);
  const footerBtns = [];
  if (!active && isolatedWt && !task.parentTaskId) {
    footerBtns.push(`<button type="button" class="btn-xs" onclick="window.applyTaskToLocal('${esc(task.id)}')">↙ 应用到本地预览</button>`);
    if (task.detachedHead || task.branchName === "detached") {
      footerBtns.push(`<button type="button" class="btn-xs" onclick="window.promoteTaskBranch('${esc(task.id)}')">⎇ 创建分支</button>`);
    }
    if (task.status === "READY_FOR_HUMAN") {
      footerBtns.push(`<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并到主分支</button>`);
    }
    footerBtns.push(`<button type="button" class="btn-subtle" onclick="window.cleanupWorktree('${esc(task.id)}')">清理工作区</button>`);
  }
  if (footerBtns.length > 0) {
    els.diffFooterActions.classList.remove("hidden");
    els.diffFooterActions.innerHTML = footerBtns.join("");
  } else {
    els.diffFooterActions.classList.add("hidden");
  }
}

window.previewWorkspaceFile = async (relPath) => {
  const tid = state.selectedTaskId;
  if (!tid || !relPath) return;
  state.diffPanelOpen = true;
  state.diffPanelMode = "preview";
  state.previewFilePath = relPath;
  els.diffPanel.classList.remove("hidden");
  renderStageHeader();
  const url = `/tasks/${encodeURIComponent(tid)}/file?path=${encodeURIComponent(relPath)}&v=${Date.now()}`;
  const lower = relPath.toLowerCase();
  try {
    if (lower.endsWith(".svg")) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      state.previewContent = { path: relPath, kind: "svg", text, url };
    } else if (/\.(png|jpe?g|webp|gif)$/.test(lower)) {
      state.previewContent = { path: relPath, kind: "image", url };
    } else if (/\.html?$/.test(lower)) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      state.previewContent = { path: relPath, kind: "html", text, url };
    } else {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      state.previewContent = { path: relPath, kind: lower.endsWith(".md") ? "md" : "text", text, url };
    }
    renderDiffPanel();
  } catch (err) {
    showToast(`预览文件失败：${err.message}`, "err");
  }
};

window.copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制到剪贴板", "ok", 1800);
  } catch {
    showToast(text, "info", 4000);
  }
};

window.switchDiffScope = async (runId) => {
  const tid = state.selectedTaskId;
  if (!tid) return;
  state.selectedDiffRunId = runId;
  try {
    if (!runId) {
      const res = await api(`/tasks/${encodeURIComponent(tid)}/diff`);
      state.selectedDiffSnapshot = res.snapshot ?? null;
    } else {
      const res = await api(`/tasks/${encodeURIComponent(tid)}/runs/${encodeURIComponent(runId)}/diff`);
      state.selectedDiffSnapshot = {
        changedFiles: res.diff?.changedFiles || [],
        untrackedFiles: [],
        diffExcerpt: res.diff?.diffExcerpt || res.diff?.error || "",
      };
    }
    renderDiffPanel();
  } catch (err) {
    showToast(`加载 Diff 失败：${err.message}`, "err");
  }
};

// === 6. Render T3-Style Contextual Composer ===
function driverOptionsHtml(selected) {
  return [
    `<option value="" ${!selected ? "selected" : ""}>引擎：自动路由</option>`,
    ...state.drivers.map(
      (d) => `<option value="${esc(d.driverId)}" ${selected === d.driverId ? "selected" : ""}>${esc(d.driverId)}${d.inCooldown ? " (冷却)" : !d.available ? " (不可用)" : ""}</option>`,
    ),
  ].join("");
}

function renderComposer() {
  syncComposerAvailability();
  const cfg = state.brainConfig;
  els.thinkingBar.classList.toggle("hidden", !(state.view === "brain" && cfg?.thinking));

  if (state.view === "brain") {
    const session = getActiveSession();
    const scopedPrj = session.projectScopeId ? state.projectsById[session.projectScopeId] : null;
    els.composerInput.placeholder = scopedPrj
      ? `在 @${scopedPrj.name} 下告诉 Super-Agent 你想推进什么…（Enter 发送，Shift+Enter 换行）`
      : "跟 Super-Agent 聊聊想法，或直接下达开发任务…（Enter 发送，Shift+Enter 换行）";
    els.btnSend.textContent = "发送";
    els.btnResetBrain.classList.remove("hidden");
    const policyHint =
      scopedPrj?.defaultWorkspacePolicy === "local-inplace"
        ? "单任务优先就地（带快照）"
        : "工作区自动托管";
    els.composerControls.innerHTML = `
      <select class="ctrl-select" onchange="window.setSessionProjectScope(this.value)" title="为当前对话指定默认项目焦点，或保持自由对话">
        ${projectScopeOptionsHtml(session.projectScopeId || "")}
      </select>
      <span class="scope-hint-pill">${esc(policyHint)}</span>
    `;
    return;
  }

  if (state.view === "new") {
    els.composerInput.placeholder = "输入这个新工作区的目标…（Enter 立即创建并启动）";
    els.btnSend.textContent = "创建并启动";
    els.btnResetBrain.classList.add("hidden");
    els.composerControls.innerHTML = `
      <select class="ctrl-select" onchange="window.setNewMode(this.value)">
        <option value="local-readonly" ${state.newMode === "local-readonly" ? "selected" : ""}>👁 Local 只读</option>
        <option value="local-inplace" ${state.newMode === "local-inplace" ? "selected" : ""}>⚡ Local 就地</option>
        <option value="isolated-detached" ${state.newMode === "isolated-detached" ? "selected" : ""}>🌿 Detached 隔离</option>
        <option value="isolated" ${state.newMode === "isolated" ? "selected" : ""}>⎇ 独立分支 Worktree</option>
      </select>
      <select class="ctrl-select" onchange="window.setNewDriver(this.value)">${driverOptionsHtml(state.newDriverId)}</select>
      <select class="ctrl-select" onchange="window.setNewRole(this.value)">
        <option value="implement" ${state.newRole === "implement" ? "selected" : ""}>角色：开发</option>
        <option value="research" ${state.newRole === "research" ? "selected" : ""}>角色：调研</option>
        <option value="review" ${state.newRole === "review" ? "selected" : ""}>角色：审查</option>
        <option value="fix" ${state.newRole === "fix" ? "selected" : ""}>角色：修复</option>
      </select>
    `;
    return;
  }

  // Thread view: direct Follow-up Dispatch / Handoff / Peer Consult right inside the thread!
  const actionLabels = {
    dispatch: { ph: "给当前工作区追加下一步指令…（沿用本工作区上下文与热线程）", btn: "派发" },
    handoff: { ph: "输入交班说明（可简短描述重点），立即打包切换给目标引擎接力…", btn: "立即接力" },
    consult: { ph: "向异构 Peer 引擎提出审查/架构问题（不修改代码）…", btn: "发起咨询" },
  };
  const info = actionLabels[state.threadAction] || actionLabels.dispatch;
  els.composerInput.placeholder = info.ph;
  els.btnSend.textContent = info.btn;
  els.btnResetBrain.classList.add("hidden");
  els.composerControls.innerHTML = `
    <select class="ctrl-select" onchange="window.setThreadAction(this.value)">
      <option value="dispatch" ${state.threadAction === "dispatch" ? "selected" : ""}>▶ 继续执行</option>
      <option value="handoff" ${state.threadAction === "handoff" ? "selected" : ""}>⇄ 换引擎接力</option>
      <option value="consult" ${state.threadAction === "consult" ? "selected" : ""}>💬 跨模型咨询</option>
    </select>
    <select class="ctrl-select" onchange="window.setThreadDriver(this.value)">${driverOptionsHtml(state.threadDriverId)}</select>
    ${
      state.threadAction === "dispatch"
        ? `<select class="ctrl-select" onchange="window.setThreadRole(this.value)">
            <option value="implement" ${state.threadRole === "implement" ? "selected" : ""}>开发</option>
            <option value="fix" ${state.threadRole === "fix" ? "selected" : ""}>修复</option>
            <option value="review" ${state.threadRole === "review" ? "selected" : ""}>审查</option>
            <option value="research" ${state.threadRole === "research" ? "selected" : ""}>调研</option>
          </select>`
        : ""
    }
  `;
}

function syncNewModeCards() {
  document.querySelectorAll("[data-new-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-new-mode") === state.newMode);
  });
}

window.setBrainModePref = (v) => { state.brainModePref = v; };
window.setNewMode = (v) => {
  state.newMode = v;
  if (v === "local-readonly") state.newRole = "research";
  syncNewModeCards();
  renderComposer();
};
window.setNewDriver = (v) => { state.newDriverId = v; };
window.setNewRole = (v) => { state.newRole = v; };
window.setThreadAction = (v) => { state.threadAction = v; renderComposer(); };
window.setThreadDriver = (v) => { state.threadDriverId = v; };
window.setThreadRole = (v) => { state.threadRole = v; };
window.openNewThreadView = switchToNewThread;
window.openBrainView = switchToBrain;
window.toggleDiff = () => toggleDiffPanel();

// === Composer Submit ===
function composerContext() {
  if (state.view === "brain") return `brain:${state.activeSessionId || "default"}`;
  return `${state.view}:${state.view === "thread" ? state.selectedTaskId : ""}:${state.view === "thread" ? state.threadAction : ""}`;
}

function isComposerStopping() {
  return state.view === "thread" && state.threadAction !== "consult" &&
    state.tasksById[state.selectedTaskId]?.status === "STOPPING";
}

function syncComposerAvailability() {
  els.btnSend.disabled = state.composerPending || isComposerStopping();
}

async function refreshAfterSubmission(opts = {}) {
  if (await refreshAll(opts) === false) throw new Error("暂时无法刷新界面");
}

async function submitComposer(rawText) {
  const text = rawText.trim();
  if (!text || state.composerPending) return;
  if (isComposerStopping()) {
    showToast("任务正在停止，请等待执行退出后再派发", "info");
    return;
  }
  const context = composerContext();
  const inputSnapshot = els.composerInput.value;
  const inputVersion = state.composerInputVersion;
  const view = state.view;
  const tid = state.selectedTaskId;
  const action = state.threadAction;
  let accepted = false;
  const sameContext = () => composerContext() === context;
  const accept = () => {
    accepted = true;
    // A quick prompt, a new draft, or another view must never be cleared by this request.
    if (sameContext() && state.composerInputVersion === inputVersion &&
        els.composerInput.value === inputSnapshot && inputSnapshot.trim() === text) {
      els.composerInput.value = "";
      autoGrowInput();
    }
  };
  state.composerPending = true;
  syncComposerAvailability();

  try {
    if (view === "brain") {
      els.thinkingBar.classList.remove("hidden");
      els.thinkingText.textContent = "Super-Agent 思考中...";
      const payload = {
        message: text,
        sessionId: state.activeSessionId || "default",
      };
      await api("/brain/chat", { method: "POST", body: JSON.stringify(payload) });
      accept();
      await refreshAfterSubmission({ scrollToBottom: sameContext() });
      return;
    }

    if (view === "new") {
      const isDetached = state.newMode === "isolated-detached";
      const workspaceMode = isDetached ? "isolated" : state.newMode;
      const res = await api("/tasks", {
        method: "POST",
        body: JSON.stringify({
          goal: text,
          workspaceMode,
          detachedHead: isDetached,
          driverId: state.newDriverId || undefined,
          role: state.newRole,
          autoRun: true,
        }),
      });
      accept();
      showToast(`已创建工作区 ${res.task.id}，执行请求已受理`, "ok");
      await refreshAfterSubmission();
      if (sameContext() && state.composerInputVersion === inputVersion) {
        await window.openThread(res.task.id);
      }
      return;
    }

    if (!tid) return;
    if (action === "dispatch") {
      await api(`/tasks/${encodeURIComponent(tid)}/dispatch`, {
        method: "POST",
        body: JSON.stringify({
          instruction: text,
          driverId: state.threadDriverId || undefined,
          role: state.threadRole,
          async: true,
        }),
      });
      accept();
      showToast(`已向 ${tid} 提交下一步执行请求`, "ok");
      await refreshAfterSubmission();
      if (sameContext()) await loadThreadData(tid);
    } else if (action === "handoff") {
      await api(`/tasks/${encodeURIComponent(tid)}/handoff`, {
        method: "POST",
        body: JSON.stringify({
          toDriver: state.threadDriverId || undefined,
          nextStepInstruction: text,
          async: true,
        }),
      });
      accept();
      showToast(`已提交 ${tid} 跨引擎接力请求`, "ok");
      await refreshAfterSubmission();
      if (sameContext()) await loadThreadData(tid);
    } else if (action === "consult") {
      els.thinkingBar.classList.remove("hidden");
      els.thinkingText.textContent = "正在请求异构 Peer 审查...";
      const res = await api(`/tasks/${encodeURIComponent(tid)}/consult`, {
        method: "POST",
        body: JSON.stringify({
          driverId: state.threadDriverId || undefined,
          question: text,
        }),
      });
      accept();
      showToast(`收到 ${res.consultation?.driverId || "Peer"} 审查回复`, "ok");
      await refreshAfterSubmission();
      if (sameContext()) await loadThreadData(tid);
    }
  } catch (err) {
    showToast(accepted
      ? `请求已受理，但界面刷新失败，请刷新查看，勿重复提交：${err.message}`
      : `发送失败：${err.message}`, accepted ? "info" : "err", 5000);
  } finally {
    state.composerPending = false;
    syncComposerAvailability();
    els.thinkingBar.classList.toggle("hidden", !(state.view === "brain" && state.brainConfig?.thinking));
  }
}

window.sendQuickPrompt = (text) => void submitComposer(text);

// === Interactive Workspace Actions (Modal + Toast, zero native alerts!) ===
window.cancelTask = async (taskId) => {
  const ok = await openActionModal({
    title: "停止任务",
    desc: `向工作区 ${taskId} 发送停止请求？执行退出前将保持“正在停止”。`,
    confirmLabel: "确认停止",
  });
  if (!ok) return;
  let accepted = false;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ reason: "Stopped from Web UI" }),
    });
    accepted = true;
    if (res.task) state.tasksById[taskId] = res.task;
    syncComposerAvailability();
    showToast(res.task?.status === "CANCELLED" ? `已停止 ${taskId}` : `正在停止 ${taskId}，等待执行退出`,
      res.task?.status === "CANCELLED" ? "ok" : "info");
    await refreshAfterSubmission();
  } catch (err) {
    showToast(accepted ? `停止请求已受理，但界面刷新失败：${err.message}` : `停止请求失败：${err.message}`, "err");
  }
};

async function stopAllTasks() {
  const ok = await openActionModal({
    title: "紧急停止全部任务",
    desc: "向当前所有运行中的后台 Worker 发送停止请求？执行退出前将保持“正在停止”。",
    confirmLabel: "全部急停",
  });
  if (!ok) return;
  let accepted = false;
  try {
    await api("/tasks/cancel-all", { method: "POST", body: "{}" });
    accepted = true;
    showToast("已发送全部任务停止请求，正在等待执行退出", "info");
    await refreshAfterSubmission();
  } catch (err) {
    showToast(accepted ? `停止请求已受理，但界面刷新失败：${err.message}` : `停止请求失败：${err.message}`, "err");
  }
}

window.applyTaskToLocal = async (taskId) => {
  const ok = await openActionModal({
    title: "应用到主目录预览",
    desc: `将 ${taskId} 的代码改动应用到本地主目录。Kovra 会先为主目录拍摄隐藏安全快照，随时可一键撤回。`,
    confirmLabel: "应用预览",
  });
  if (!ok) return;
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
    showToast(
      files.length > 0 ? `已应用 ${files.length} 个文件到主目录，可随时一键撤回` : "该工作区相对主目录无文件差异",
      "ok",
      4500,
    );
    await refreshAll();
  } catch (err) {
    showToast(`应用失败（主目录已安全保持原状）：${err.message}`, "err", 5500);
  }
};

window.revertLocalApply = async () => {
  if (!state.lastLocalApply?.backupCheckpointRef) return;
  const ok = await openActionModal({
    title: "撤回本地预览应用",
    desc: "将主目录恢复到刚才应用前的隐藏安全快照吗？",
    confirmLabel: "确认撤回",
  });
  if (!ok) return;
  try {
    await api("/workspaces/revert-local", {
      method: "POST",
      body: JSON.stringify({ checkpointRef: state.lastLocalApply.backupCheckpointRef }),
    });
    state.lastLocalApply = null;
    showToast("已撤回本地预览，主目录已恢复", "ok");
    await refreshAll();
  } catch (err) {
    showToast(`撤回失败：${err.message}`, "err");
  }
};

window.dismissLocalApplyBanner = () => {
  state.lastLocalApply = null;
  renderAttentionStrip();
};

window.promoteTaskBranch = async (taskId) => {
  const name = await openActionModal({
    title: "从 Detached HEAD 创建分支",
    desc: "为当前隔离工作区命名一个 Git 分支，方便后续推送 PR 或持续迭代。",
    showInput: true,
    defaultValue: `kovra/${taskId}`,
    placeholder: "例如 kovra/feat-auth",
    confirmLabel: "创建分支",
  });
  if (name === null) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/create-branch`, {
      method: "POST",
      body: JSON.stringify({ branchName: name || undefined }),
    });
    showToast(`已创建分支 ${res.result?.branchName}`, "ok");
    await refreshAll();
  } catch (err) {
    showToast(`创建分支失败：${err.message}`, "err");
  }
};

window.mergeTask = async (taskId) => {
  const msg = await openActionModal({
    title: "合并到主分支",
    desc: `确认将 ${taskId} 的隔离工作区合并到主分支并自动清理临时 Worktree？可填自定义 Commit 信息（留空自动生成）。`,
    showInput: true,
    placeholder: "可选自定义 Commit 信息…",
    confirmLabel: "确认合并",
  });
  if (msg === null) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      body: JSON.stringify({ commitMessage: msg || undefined, cleanupAfterMerge: true }),
    });
    showToast(`合并成功：${res.result.sourceBranch} → ${res.result.targetBranch} (${res.result.mergedCommit})`, "ok", 4500);
    await refreshAll();
  } catch (err) {
    showToast(`合并被安全闸门拦截：${err.message}`, "err", 5500);
  }
};

window.cleanupWorktree = async (taskId) => {
  const ok = await openActionModal({
    title: "清理工作区",
    desc: `确定移除 ${taskId} 的临时 Worktree 与分支吗？（历史账本与会话记录仍会保留）`,
    confirmLabel: "确认清理",
  });
  if (!ok) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/cleanup`, { method: "POST", body: "{}" });
    showToast(`已清理工作区 ${taskId}`, "ok");
    await refreshAll();
  } catch (err) {
    showToast(`清理失败：${err.message}`, "err");
  }
};

window.rollbackRun = async (taskId, runId) => {
  const reason = await openActionModal({
    title: "回滚到隐形快照",
    desc: `将 ${taskId} 精准还原到 ${runId} 结束时的文件状态（不污染 Git 历史），后续弃用方案可记入黑名单。`,
    showInput: true,
    placeholder: "可选填写回滚原因…",
    confirmLabel: "确认回滚",
  });
  if (reason === null) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/rollback`, {
      method: "POST",
      body: JSON.stringify({ targetRunId: runId, mode: "after", reason: reason || undefined }),
    });
    showToast(`已回滚至 ${runId} 快照`, "ok");
    await refreshAll();
    await loadThreadData(taskId);
  } catch (err) {
    showToast(`回滚失败：${err.message}`, "err");
  }
};

window.answerEscalation = async (taskId, escalationId, answer) => {
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/escalations/resolve`, {
      method: "POST",
      body: JSON.stringify({ escalationId, answer, notifyBrain: true }),
    });
    showToast("已提交答复并恢复执行", "ok");
    await refreshAll();
  } catch (err) {
    showToast(`提交失败：${err.message}`, "err");
  }
};

window.submitCustomEscalation = async (taskId, escalationId) => {
  const val = document.getElementById(`esc-in-${taskId}`)?.value?.trim();
  if (!val) return;
  await window.answerEscalation(taskId, escalationId, val);
};

window.clearCooldown = async (driverId) => {
  await api(`/drivers/${encodeURIComponent(driverId)}/clear-cooldown`, { method: "POST" });
  showToast(`已解除 ${driverId} 冷却期`, "ok");
  await refreshAll();
};

// === Settings & Fleet Modal ===
function renderDriverList() {
  if (state.drivers.length === 0) {
    els.driverList.innerHTML = `<div class="muted">未注册驱动</div>`;
    return;
  }
  const stats = {};
  for (const t of state.tasks) {
    for (const r of t.runs || []) {
      const s = stats[r.driverId] || { total: 0, ok: 0, quota: 0, tok: 0 };
      s.total += 1;
      if (r.status === "COMPLETED") s.ok += 1;
      if (r.status === "FAILED_QUOTA") s.quota += 1;
      s.tok += (r.usage?.inputTokens || 0) + (r.usage?.outputTokens || 0);
      stats[r.driverId] = s;
    }
  }
  els.driverList.innerHTML = state.drivers
    .map((d) => {
      const cls = d.inCooldown ? "tag-warn" : d.available ? "tag-ok" : "tag-err";
      const label = d.inCooldown ? "冷却中" : d.available ? "探测通过" : d.probeStatus === "timeout" ? "探测超时" : d.probeStatus === "error" ? "探测异常" : "不可用";
      const st = stats[d.driverId];
      const line = st ? `累计 ${st.total} 次（成功 ${st.ok} · 429 ${st.quota} · ${fmtTokens(st.tok)} tok）` : "暂无运行记录";
      const recent = d.lastExecution
        ? `最近运行 ${d.lastExecution.runId}：${d.lastExecution.status}`
        : "尚无真实任务运行记录";
      return `<div class="driver-row">
        <div>
          <div style="font-family:var(--mono);font-size:12.5px;font-weight:600">${esc(d.driverId)}</div>
          <div class="muted">${esc(d.protocol)} · ${esc(d.version || d.reason || "")}</div>
          <div class="muted">${line}</div>
          <div class="muted">${esc(recent)}</div>
          ${d.available ? '<div class="muted">探测通过仅表示驱动检查通过，不代表连接或任务执行已验证。</div>' : ""}
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <span class="status-tag ${cls}">${label}</span>
          ${d.inCooldown ? `<button type="button" class="btn-xs" onclick="window.clearCooldown('${esc(d.driverId)}')">解除</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

function renderProjectSettingsList() {
  if (!els.projectSettingsList) return;
  if (state.projects.length === 0) {
    els.projectSettingsList.innerHTML = `<div class="muted">暂无已注册项目。</div>`;
    return;
  }
  els.projectSettingsList.innerHTML = state.projects
    .map((p) => {
      const isPrimary = p.repoPath === state.repoPath;
      const taskCount = state.tasks.filter((t) => !t.parentTaskId && (t.projectId === p.id || t.repoPath === p.repoPath)).length;
      return `<div class="project-row">
        <div class="project-row-main">
          <div style="display:flex;align-items:center;gap:6px">
            <strong>📁 ${esc(p.name)}</strong>
            ${isPrimary ? `<span class="ws-pill ws-isolated">默认仓库</span>` : ""}
            <span class="muted">${taskCount} 个任务</span>
          </div>
          <div class="project-row-path">${esc(p.repoPath)}</div>
          ${p.defaultVerifyCommand ? `<div class="muted">默认验收：<code>${esc(p.defaultVerifyCommand)}</code></div>` : ""}
        </div>
        <div class="project-row-controls">
          <select class="mini-select" onchange="window.updateProjectPolicy('${esc(p.id)}',this.value)" title="默认工作区策略">
            <option value="auto" ${p.defaultWorkspacePolicy === "auto" ? "selected" : ""}>自动沙箱</option>
            <option value="isolated" ${p.defaultWorkspacePolicy === "isolated" ? "selected" : ""}>始终隔离</option>
            <option value="local-inplace" ${p.defaultWorkspacePolicy === "local-inplace" ? "selected" : ""}>优先就地</option>
          </select>
          ${!isPrimary ? `<button type="button" class="btn-xs btn-danger" onclick="window.deleteProject('${esc(p.id)}')">移除</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

window.updateProjectPolicy = async (projectId, policy) => {
  try {
    await api(`/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      body: JSON.stringify({ defaultWorkspacePolicy: policy }),
    });
    showToast("项目工作区策略已更新", "ok");
    await refreshAll();
  } catch (err) {
    showToast(`更新失败：${err.message}`, "err");
  }
};

window.deleteProject = async (projectId) => {
  const ok = await openActionModal({
    title: "移除项目",
    desc: "仅从 Kovra 注册表中移除，不会删除磁盘文件或任务历史。",
    confirmLabel: "移除",
  });
  if (!ok) return;
  try {
    await api(`/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
    showToast("已移除项目", "ok");
    await refreshAll();
  } catch (err) {
    showToast(`移除失败：${err.message}`, "err");
  }
};

async function openSettings(tab = "projects") {
  els.settingsModal.classList.remove("hidden");
  switchSettingsTab(tab);
  renderProjectSettingsList();
  renderDriverList();
  const cfg = state.brainConfig || {};
  els.cfgBaseUrl.value = cfg.baseUrl || "";
  els.cfgApiKey.value = "";
  els.cfgModel.value = cfg.model || "";
  els.cfgHint.textContent = cfg.hasApiKey ? "已保存 API Key（留空保留原值）。" : "尚未设置 API Key。";
  await Promise.all([refreshAutonomySettings(), refreshMemorySettings()]);
}

function switchSettingsTab(tab) {
  document.querySelectorAll("[data-settings-tab]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-settings-tab") === tab);
  });
  ["projects", "memory", "fleet", "brain", "autonomy"].forEach((name) => {
    document.getElementById(`settings-${name}`)?.classList.toggle("hidden", name !== tab);
  });
  if (tab === "memory") void refreshMemorySettings();
}

function renderMemoryStats(stats) {
  if (!els.memoryStatsText || !stats) return;
  els.memoryStatsText.textContent =
    `置顶 ${stats.pinnedMemories} · 记忆 ${stats.totalMemories} · 决策 ${stats.decisions} · 避坑 ${stats.deadEnds} · 任务 ${stats.tasks}`;
}

async function refreshMemorySettings(queryOverride) {
  if (!els.memoryList) return;
  const q = (queryOverride !== undefined ? queryOverride : els.memSearchInput?.value || "").trim();
  const activeSession = getActiveSession();
  const scopedProject = activeSession?.projectScopeId
    ? state.projects.find((p) => p.id === activeSession.projectScopeId)
    : undefined;
  const repoParam = scopedProject?.repoPath || state.repoPath || "";

  try {
    if (q) {
      const res = await api(
        `/memory/recall?q=${encodeURIComponent(q)}&repoPath=${encodeURIComponent(repoParam)}&limit=16`,
      );
      renderMemoryStats(res.stats);
      const hits = res.hits || [];
      const typeLabels = {
        memory: "记忆",
        decision: "决策",
        dead_end: "避坑",
        task: "任务",
        conversation: "对话",
      };
      els.memoryList.innerHTML =
        hits.length === 0
          ? `<div class="muted">未检索到与「${esc(q)}」相关的历史记录。</div>`
          : hits
              .map((h) => {
                const actionBtn = h.taskId
                  ? `<button type="button" class="btn-xs" onclick="window.openMemoryTask('${esc(h.taskId)}')">打开任务</button>`
                  : h.sessionId
                    ? `<button type="button" class="btn-xs" onclick="window.openMemorySession('${esc(h.sessionId)}')">打开会话</button>`
                    : "";
                return `<div class="memory-row">
                  <div class="memory-row-main">
                    <div class="memory-row-head">
                      <span class="ws-pill ws-readonly">${esc(typeLabels[h.sourceType] || h.sourceType)}</span>
                      <strong>${esc(h.title)}</strong>
                      ${h.pinned ? `<span class="ws-pill ws-isolated">📌 置顶</span>` : ""}
                      <span class="muted">${fmtTime(h.updatedAt)}</span>
                    </div>
                    <div class="memory-row-body">${esc(h.snippet)}</div>
                  </div>
                  <div class="memory-row-actions">${actionBtn}</div>
                </div>`;
              })
              .join("");
      return;
    }

    const res = await api(`/memory?repoPath=${encodeURIComponent(repoParam)}&all=1&limit=80`);
    renderMemoryStats(res.stats);
    const entries = res.entries || [];
    els.memoryList.innerHTML =
      entries.length === 0
        ? `<div class="muted">暂无显式记忆。可在下方手动添加，或在上方搜索历史任务决策/避坑记录。</div>`
        : entries
            .map(
              (m) => `<div class="memory-row">
                <div class="memory-row-main">
                  <div class="memory-row-head">
                    <span class="ws-pill ${m.pinned ? "ws-isolated" : "ws-readonly"}">${m.scope === "global" ? "全局" : "项目"}</span>
                    <strong>${esc(m.key)}</strong>
                    ${m.pinned ? `<span class="ws-pill ws-isolated">📌 常驻</span>` : ""}
                    <span class="muted">召回 ${m.usageCount || 0} 次</span>
                  </div>
                  <div class="memory-row-body">${esc(m.content)}</div>
                </div>
                <div class="memory-row-actions">
                  <button type="button" class="btn-xs" onclick="window.toggleMemoryPin('${esc(m.id)}',${!m.pinned})">${m.pinned ? "取消置顶" : "置顶"}</button>
                  <button type="button" class="btn-xs btn-danger" onclick="window.deleteMemoryEntry('${esc(m.id)}')">删</button>
                </div>
              </div>`,
            )
            .join("");
  } catch (err) {
    els.memoryList.innerHTML = `<div class="muted">加载记忆失败：${esc(err.message)}</div>`;
  }
}

window.toggleMemoryPin = async (id, pinned) => {
  try {
    await api(`/memory/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned }),
    });
    showToast(pinned ? "已置顶为常驻记忆" : "已取消置顶（转为按需召回）", "ok");
    await refreshMemorySettings();
  } catch (err) {
    showToast(`操作失败：${err.message}`, "err");
  }
};

window.deleteMemoryEntry = async (id) => {
  try {
    await api(`/memory/${encodeURIComponent(id)}`, { method: "DELETE" });
    showToast("记忆已删除", "ok");
    await refreshMemorySettings();
  } catch (err) {
    showToast(`删除失败：${err.message}`, "err");
  }
};

window.openMemoryTask = async (taskId) => {
  els.settingsModal.classList.add("hidden");
  await window.openThread(taskId);
};

window.openMemorySession = async (sessionId) => {
  els.settingsModal.classList.add("hidden");
  await window.selectBrainSession(sessionId);
};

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

// === Event Bindings & Keyboard Shortcuts ===
function autoGrowInput() {
  els.composerInput.style.height = "auto";
  els.composerInput.style.height = `${Math.min(180, els.composerInput.scrollHeight)}px`;
}

els.composerInput.addEventListener("input", () => {
  state.composerInputVersion += 1;
  autoGrowInput();
});
els.composerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void submitComposer(els.composerInput.value);
  }
});
els.composerForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void submitComposer(els.composerInput.value);
});

els.navSuperBrain.addEventListener("click", switchToBrain);
els.btnNewThread.addEventListener("click", () => void window.createNewSession());
els.btnNewSessionInline?.addEventListener("click", () => void window.createNewSession());
els.btnCollapseSidebar.addEventListener("click", toggleSidebar);
els.btnExpandSidebar.addEventListener("click", toggleSidebar);
els.btnCloseDiff.addEventListener("click", () => toggleDiffPanel(false));
els.tabDiffView.addEventListener("click", () => {
  state.diffPanelMode = "diff";
  renderDiffPanel();
});
els.tabPreviewView.addEventListener("click", () => {
  state.diffPanelMode = "preview";
  const allFiles = [
    ...(state.selectedDiffSnapshot?.changedFiles || []),
    ...(state.selectedDiffSnapshot?.untrackedFiles || []),
  ];
  if (!state.previewFilePath && allFiles.length > 0) {
    const firstPreferred = allFiles.find(isVisualAssetPath) || allFiles[0];
    void window.previewWorkspaceFile(firstPreferred);
    return;
  }
  renderDiffPanel();
});
els.btnRefreshDiff.addEventListener("click", () => {
  if (state.selectedTaskId) void loadThreadData(state.selectedTaskId);
});

els.sidebarSearch.addEventListener("input", (e) => {
  state.sidebarSearch = e.target.value || "";
  renderSidebar();
});
document.querySelectorAll(".filter-pill").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.sidebarFilter = btn.getAttribute("data-filter") || "all";
    document.querySelectorAll(".filter-pill").forEach((b) => b.classList.toggle("active", b === btn));
    renderSidebar();
  });
});

document.querySelectorAll("[data-new-mode]").forEach((btn) => {
  btn.addEventListener("click", () => {
    window.setNewMode(btn.getAttribute("data-new-mode") || "isolated-detached");
  });
});

els.viewBrain.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-open-task]");
  if (btn) {
    const id = btn.getAttribute("data-open-task");
    if (id) void window.openThread(id);
  }
});

els.btnResetBrain.addEventListener("click", async () => {
  const session = getActiveSession();
  const ok = await openActionModal({
    title: "清空当前对话",
    desc: `清空对话「${session.title}」的聊天记录？（所有项目任务与长期记忆不受影响）`,
    confirmLabel: "清空对话",
  });
  if (!ok) return;
  await api("/brain/reset", {
    method: "POST",
    body: JSON.stringify({ sessionId: state.activeSessionId || "default" }),
  });
  await refreshAll({ scrollToBottom: true });
});

document.getElementById("btnAddProject")?.addEventListener("click", async () => {
  const repoPath = els.prjAddPath?.value.trim() || "";
  if (!repoPath) return;
  if (els.prjHint) els.prjHint.textContent = "正在验证并添加项目...";
  try {
    await api("/projects", {
      method: "POST",
      body: JSON.stringify({
        repoPath,
        name: els.prjAddName?.value.trim() || undefined,
        defaultWorkspacePolicy: els.prjAddPolicy?.value || "auto",
        defaultVerifyCommand: els.prjAddVerify?.value.trim() || undefined,
      }),
    });
    if (els.prjAddPath) els.prjAddPath.value = "";
    if (els.prjAddName) els.prjAddName.value = "";
    if (els.prjAddVerify) els.prjAddVerify.value = "";
    if (els.prjHint) els.prjHint.textContent = "项目已添加。";
    showToast("本地项目已注册", "ok");
    await refreshAll();
  } catch (err) {
    if (els.prjHint) els.prjHint.textContent = `添加失败：${err.message}`;
  }
});

els.btnStopAll.addEventListener("click", () => void stopAllTasks());

els.btnOpenFleet.addEventListener("click", () => void openSettings("fleet"));
els.btnOpenSettings.addEventListener("click", () => void openSettings("brain"));
document.getElementById("btnCloseSettings").addEventListener("click", () => els.settingsModal.classList.add("hidden"));
document.querySelectorAll("[data-settings-tab]").forEach((btn) => {
  btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-settings-tab") || "fleet"));
});
document.getElementById("btnClearEvents").addEventListener("click", () => {
  els.eventLog.textContent = "";
});

document.getElementById("btnSearchMemory")?.addEventListener("click", () => {
  void refreshMemorySettings();
});
document.getElementById("btnClearMemorySearch")?.addEventListener("click", () => {
  if (els.memSearchInput) els.memSearchInput.value = "";
  void refreshMemorySettings("");
});
els.memSearchInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void refreshMemorySettings();
  }
});
document.getElementById("btnAddMemory")?.addEventListener("click", async () => {
  const key = els.memAddKey?.value.trim() || "";
  const content = els.memAddContent?.value.trim() || "";
  if (!key || !content) return;
  const activeSession = getActiveSession();
  const scopedProject = activeSession?.projectScopeId
    ? state.projects.find((p) => p.id === activeSession.projectScopeId)
    : undefined;
  try {
    await api("/memory", {
      method: "POST",
      body: JSON.stringify({
        key,
        content,
        scope: els.memAddScope?.value === "global" ? "global" : "repo",
        pinned: Boolean(els.memAddPinned?.checked),
        repoPath: scopedProject?.repoPath || state.repoPath || undefined,
      }),
    });
    if (els.memAddKey) els.memAddKey.value = "";
    if (els.memAddContent) els.memAddContent.value = "";
    if (els.memAddPinned) els.memAddPinned.checked = false;
    if (els.memHint) els.memHint.textContent = "记忆已保存并写入 FTS5 索引。";
    showToast("记忆已保存", "ok");
    await refreshMemorySettings("");
  } catch (err) {
    if (els.memHint) els.memHint.textContent = `保存失败：${err.message}`;
  }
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
  showToast("超级大脑配置已保存", "ok");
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
  showToast("通知配置已保存", "ok");
});

document.getElementById("btnTestNotif").addEventListener("click", async () => {
  const res = await api("/notifications/test", { method: "POST", body: "{}" });
  els.notifHint.textContent =
    res.channels.length === 0
      ? "尚未配置任何通知 URL/Token。"
      : res.channels.map((c) => `${c.channel}:${c.ok ? "成功" : c.error}`).join(" · ");
});

// Global T3-Style Keyboard Shortcuts (Ctrl/Cmd+K search, Ctrl/Cmd+B sidebar, Ctrl/Cmd+D diff)
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (state.sidebarCollapsed) toggleSidebar();
    els.sidebarSearch.focus();
    els.sidebarSearch.select();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
    e.preventDefault();
    toggleSidebar();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
    if (state.view === "thread") {
      e.preventDefault();
      toggleDiffPanel();
    }
  } else if (e.key === "Escape") {
    if (!els.actionModal.classList.contains("hidden")) closeActionModal(false);
    else if (!els.settingsModal.classList.contains("hidden")) els.settingsModal.classList.add("hidden");
  }
});

// === Real-Time SSE Stream ===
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
  if (eventType === "quota_error") return `🚨 [${tag}] 429 限流，自动接力中...`;
  return `⚡ [${tag}] ${eventType}`;
}

function appendEventLog(line) {
  const lines = els.eventLog.textContent ? els.eventLog.textContent.split("\n").slice(0, 140) : [];
  lines.unshift(`${fmtTime(Date.now())} ${line}`);
  els.eventLog.textContent = lines.join("\n");
}

function connectSse() {
  const es = new EventSource("/events/stream");
  es.onopen = () => { els.sseStatusText.textContent = "在线"; };
  es.onerror = () => { els.sseStatusText.textContent = "重连中"; };

  const types = [
    "brain.status", "brain.message", "brain.tool_call", "brain.error", "brain.compacted", "brain.session_updated", "project.updated",
    "task.created", "task.status_changed", "task.failed", "routing.selected", "task.cancelled", "task.recovered", "task.merged",
    "workspace.applied_local", "workspace.branch_created", "workspace.auto_cleaned",
    "dag.created", "dag.node_unblocked", "dag.node_integrated", "dag.merge_conflict",
    "dag.conflict_resolved", "dag.completed", "dag.failed",
    "run.started", "run.finished", "checkpoint.captured", "checkpoint.reverted",
    "hook.blocked", "handoff.triggered", "handoff.compiled",
    "consult.started", "consult.completed", "escalation.opened", "escalation.resolved",
    "driver.cooldown", "watchdog.alert", "verification.completed", "trigger.fired", "notification.sent",
  ];
  for (const type of types) {
    es.addEventListener(type, (e) => {
      appendEventLog(`[${type}] ${e.data.slice(0, 220)}`);
      void refreshAll();
      if (
        state.view === "thread" &&
        state.selectedTaskId &&
        (type === "run.finished" || type === "run.started" || type === "verification.completed" || type === "workspace.branch_created")
      ) {
        void loadThreadData(state.selectedTaskId);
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

      if (state.view === "thread" && state.selectedTaskId === taskId) {
        state.traceEvents.push({
          taskId,
          runId: evt.runId,
          driverId: evt.driverId,
          eventType: innerType,
          payload: inner,
          createdAt: evt.timestamp || Date.now(),
        });
        if (state.traceEvents.length > 500) state.traceEvents.shift();
        renderThreadView();
      }
    } catch {
      // ignore malformed SSE event
    }
  });
}

// Initial Boot
void refreshAll({ scrollToBottom: true });
connectSse();
setInterval(() => void refreshAll(), 8000);
