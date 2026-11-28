const { escapeHtml: esc, renderMarkdown } = window.KovraMarkdown;

const state = {
  repoPath: "",
  brainConfig: null,
  messages: [],
  drivers: [],
  tasks: [],
  tasksById: {},
  activeWorkers: [],
  liveTickerByTask: {},
  drawerOpen: false,
  drawerTab: "tasks",
  selectedTaskId: null,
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
  drawerTaskCount: document.getElementById("drawerTaskCount"),
  btnStopAll: document.getElementById("btnStopAll"),
  drawerTaskList: document.getElementById("drawerTaskList"),
  diffPanelContent: document.getElementById("diffPanelContent"),
  traceHeaderMeta: document.getElementById("traceHeaderMeta"),
  traceFilter: document.getElementById("traceFilter"),
  traceAutoScroll: document.getElementById("traceAutoScroll"),
  traceStream: document.getElementById("traceStream"),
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

function isTaskActive(t) {
  return t.status === "RUNNING" || t.status === "VERIFYING" || t.status === "HANDING_OFF";
}

function statusTagClass(status) {
  if (status === "READY_FOR_HUMAN" || status === "DONE") return "tag-ok";
  if (status === "FAILED" || status === "CANCELLED") return "tag-err";
  if (status === "RUNNING" || status === "VERIFYING" || status === "HANDING_OFF") return "tag-info";
  return "tag-warn";
}

function statusLabel(status) {
  const map = {
    PENDING: "待执行",
    RUNNING: "运行中",
    HANDING_OFF: "接力中",
    VERIFYING: "验证中",
    WAITING_APPROVAL: "待你拍板",
    READY_FOR_HUMAN: "待验收",
    DONE: "已合并",
    CANCELLED: "已停止",
    FAILED: "失败",
  };
  return map[status] || status;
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
    const [brainRes, drvRes, taskRes] = await Promise.all([
      api("/brain/state"),
      api("/drivers"),
      api("/tasks"),
    ]);
    state.repoPath = brainRes.repoPath || "";
    state.brainConfig = brainRes.config;
    state.messages = brainRes.messages || [];
    state.drivers = drvRes.drivers || [];
    state.tasks = taskRes.tasks || [];
    state.activeWorkers = taskRes.activeWorkers || brainRes.activeWorkers || [];
    state.tasksById = {};
    for (const t of state.tasks) state.tasksById[t.id] = t;

    renderTopbar();
    renderConversation(opts.scrollToBottom === true);
    renderAttentionStrip();
    if (state.drawerOpen) {
      renderDrawerTasks();
      renderDrawerDrivers();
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

// === Conversation Stream (Clean, Editorial, Progressive Disclosure) ===
function extractReferencedTaskIds(msg) {
  const ids = new Set();
  if (Array.isArray(msg.toolCalls)) {
    for (const tc of msg.toolCalls) {
      const id = tc?.result?.taskId || tc?.args?.taskId;
      if (typeof id === "string" && state.tasksById[id]) ids.add(id);
    }
  }
  return [...ids];
}

function renderFocusTaskCard(task, opts = {}) {
  const active = isTaskActive(task);
  const openEsc = (task.escalations || []).find((e) => e.status === "OPEN");
  const canMerge =
    task.status === "READY_FOR_HUMAN" && task.branchName && task.branchName.startsWith("kovra/");
  const cardStateCls = openEsc
    ? "state-approval"
    : active
      ? "state-running"
      : task.status === "READY_FOR_HUMAN"
        ? "state-ready"
        : task.status === "FAILED"
          ? "state-failed"
          : "";

  const driverTag = task.activeDriverId || (task.runs?.at(-1)?.driverId ?? "");
  const ticker = active
    ? `<div class="focus-ticker" id="ticker-${esc(task.id)}">${esc(
        state.liveTickerByTask[task.id] || `⚡ [${driverTag || "worker"}] 正在后台执行...`,
      )}</div>`
    : "";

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
        <span class="focus-card-title" title="${esc(task.goal)}">${esc(task.goal)}</span>
      </div>
      <div class="focus-card-actions">
        ${active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(task.id)}')">■ 停止</button>` : ""}
        <button type="button" class="btn-xs" onclick="window.openTaskDrawer('${esc(task.id)}','trace')">过程</button>
        <button type="button" class="btn-xs" onclick="window.openTaskDrawer('${esc(task.id)}','diff')">Diff</button>
        ${canMerge && !opts.hideMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并</button>` : ""}
      </div>
    </div>
    ${ticker}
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
      <p>直接描述目标即可。超级大脑会在隔离 Git Worktree 里异步调度 Codex / Claude Code 并行执行、自动容灾接力与验证；其余细节默认收起，只在需要你关注或验收时浮现。</p>
    </div>`;
    return;
  }

  // Deduplicate inline task cards so each task renders inline once at its latest assistant mention.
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

      // Assistant turn
      const tools = Array.isArray(m.toolCalls) ? m.toolCalls : [];
      const toolDisclosure =
        tools.length > 0
          ? `<details class="tool-disclosure">
              <summary>▸ 后台执行了 ${tools.length} 项调度操作（点击展开详情）</summary>
              <div class="tool-disclosure-body">${tools
                .map((tc) => {
                  const taskRef = tc?.result?.taskId || tc?.args?.taskId || "";
                  return `<div class="tool-line"><span class="${tc.ok ? "ok" : "err"}">${tc.ok ? "✓" : "✕"}</span><span>${esc(tc.tool)}</span>${taskRef ? `<span class="muted">${esc(taskRef)}</span>` : ""}</div>`;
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

// === Attention Strip above Composer (ONLY shows live running tasks or open escalations!) ===
function renderAttentionStrip() {
  const needsAttention = state.tasks.filter(
    (t) => isTaskActive(t) || t.status === "WAITING_APPROVAL",
  );
  if (needsAttention.length === 0) {
    els.attentionStrip.classList.add("hidden");
    els.attentionStrip.innerHTML = "";
    return;
  }
  els.attentionStrip.classList.remove("hidden");
  els.attentionStrip.innerHTML = needsAttention
    .slice(0, 3)
    .map((t) => renderFocusTaskCard(t, { hideMerge: true }))
    .join("");
}

// === Right Slide-Over Drawer (Hidden by Default) ===
function openDrawer(tab = "tasks") {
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
  ["tasks", "diff", "trace", "system"].forEach((name) => {
    document.getElementById(`panel-${name}`)?.classList.toggle("hidden", name !== tab);
  });
}

window.openTaskDrawer = async (taskId, tab = "diff") => {
  state.selectedTaskId = taskId;
  openDrawer(tab);
  if (tab === "diff") {
    await loadDiffPanel(taskId);
  } else if (tab === "trace") {
    await loadTracePanel(taskId);
  }
};

function renderDrawerTasks() {
  els.drawerTaskCount.textContent = `${state.tasks.length} 个任务`;
  const runningCount = state.tasks.filter(isTaskActive).length;
  els.btnStopAll.classList.toggle("hidden", runningCount === 0);

  if (state.tasks.length === 0) {
    els.drawerTaskList.innerHTML = `<div class="empty-hint">暂无任务记录。</div>`;
    return;
  }

  els.drawerTaskList.innerHTML = state.tasks
    .map((t) => {
      const active = isTaskActive(t);
      const canMerge = t.status === "READY_FOR_HUMAN" && t.branchName?.startsWith("kovra/");
      const canClean = !active && t.branchName?.startsWith("kovra/");
      const runChain = (t.runs || []).map((r) => `${r.driverId}:${r.status}`).join(" → ") || "待运行";
      return `<div class="drawer-task-row">
        <div class="focus-card-row">
          <span class="drawer-task-meta">${esc(t.id)}</span>
          <span class="status-tag ${statusTagClass(t.status)}">${statusLabel(t.status)}</span>
        </div>
        <div class="drawer-task-goal">${esc(t.goal)}</div>
        <div class="drawer-task-meta">${esc(t.branchName)} · ${esc(runChain)}</div>
        <div class="drawer-task-actions">
          ${active ? `<button type="button" class="btn-xs btn-danger" onclick="window.cancelTask('${esc(t.id)}')">■ 停止</button>` : ""}
          <button type="button" class="btn-xs" onclick="window.openTaskDrawer('${esc(t.id)}','trace')">过程</button>
          <button type="button" class="btn-xs" onclick="window.openTaskDrawer('${esc(t.id)}','diff')">Diff</button>
          ${canMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(t.id)}')">✓ 合并</button>` : ""}
          <button type="button" class="btn-xs" onclick="window.triggerHandoff('${esc(t.id)}')">接力</button>
          <button type="button" class="btn-xs" onclick="window.triggerConsult('${esc(t.id)}')">咨询</button>
          ${canClean ? `<button type="button" class="btn-subtle" onclick="window.cleanupWorktree('${esc(t.id)}')">清理</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

function renderDrawerDrivers() {
  if (state.drivers.length === 0) {
    els.driverList.innerHTML = `<div class="muted">未注册驱动</div>`;
    return;
  }
  els.driverList.innerHTML = state.drivers
    .map((d) => {
      const cls = d.inCooldown ? "tag-warn" : d.available ? "tag-ok" : "tag-err";
      const label = d.inCooldown ? "冷却中" : d.available ? "就绪" : "不可用";
      return `<div class="driver-row">
        <div>
          <div style="font-family:var(--mono);font-size:12.5px;font-weight:600">${esc(d.driverId)}</div>
          <div class="muted">${esc(d.protocol)} · ${esc(d.version || d.reason || "")}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px">
          <span class="status-tag ${cls}">${label}</span>
          ${d.inCooldown ? `<button type="button" class="btn-xs" onclick="window.clearCooldown('${esc(d.driverId)}')">解除</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

async function loadDiffPanel(taskId) {
  els.diffPanelContent.innerHTML = `<div class="empty-hint">加载 ${esc(taskId)} 的 Diff...</div>`;
  try {
    const [{ task }, { snapshot }] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/diff`),
    ]);
    const canMerge = task.status === "READY_FOR_HUMAN" && task.branchName?.startsWith("kovra/");
    const diffHtml = (snapshot.diffExcerpt || "(当前工作区无未提交 diff)")
      .split("\n")
      .map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc(line)}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc(line)}</span>`;
        if (line.startsWith("@@") || line.startsWith("diff ")) return `<span class="diff-hdr">${esc(line)}</span>`;
        return esc(line);
      })
      .join("\n");

    els.diffPanelContent.innerHTML = `
      <div class="focus-card-row">
        <strong style="font-family:var(--mono);font-size:12.5px">${esc(task.id)} · ${esc(task.branchName)}</strong>
        ${canMerge ? `<button type="button" class="btn-xs btn-ok" onclick="window.mergeTask('${esc(task.id)}')">✓ 合并到主分支</button>` : ""}
      </div>
      <div class="muted">修改：${esc((snapshot.changedFiles || []).join(", ") || "无")} | 新建：${esc((snapshot.untrackedFiles || []).join(", ") || "无")}</div>
      ${
        task.decisions.length > 0
          ? `<details class="tool-disclosure" style="margin-left:0"><summary>▸ 关键决策 (${task.decisions.length})</summary><div class="tool-disclosure-body">${task.decisions
              .map((d) => `<div>[${esc(d.authorDriver)}] ${esc(d.summary)}</div>`)
              .join("")}</div></details>`
          : ""
      }
      ${
        task.deadEnds.length > 0
          ? `<details class="tool-disclosure" style="margin-left:0"><summary>▸ 踩坑黑名单 (${task.deadEnds.length})</summary><div class="tool-disclosure-body">${task.deadEnds
              .map((d) => `<div>[${esc(d.driver)}] ${esc(d.approach)} → ${esc(d.reason)}</div>`)
              .join("")}</div></details>`
          : ""
      }
      <pre class="diff-pre">${diffHtml}</pre>
    `;
  } catch (err) {
    els.diffPanelContent.innerHTML = `<div class="empty-hint">加载失败：${esc(err.message)}</div>`;
  }
}

// === Live Worker Trace Panel ===
function formatTicker(driverId, eventType, payload) {
  const p = payload || {};
  const tag = driverId || "worker";
  if (eventType === "tool_call") {
    const cmd = p.args && typeof p.args === "object" && p.args.command ? p.args.command : JSON.stringify(p.args || "");
    return `🔧 [${tag}] ${p.tool || "tool"}: ${String(cmd).slice(0, 110)}`;
  }
  if (eventType === "tool_result") {
    return `${p.ok ? "✓" : "✕"} [${tag}] ${p.tool || "tool"}`;
  }
  if (eventType === "message") return `💬 [${tag}] ${String(p.text || "").slice(0, 110)}`;
  if (eventType === "thinking") return `🧠 [${tag}] ${String(p.text || "").slice(0, 110)}`;
  if (eventType === "quota_error") return `🚨 [${tag}] 429 限流，准备自动接力...`;
  return `⚡ [${tag}] ${eventType}`;
}

function renderTraceItem(evt) {
  const type = evt.eventType;
  const p = evt.payload || {};
  const filter = els.traceFilter.value;
  if (filter === "tools" && type !== "tool_call" && type !== "tool_result") return "";
  if (filter === "messages" && type !== "message" && type !== "thinking" && type !== "completed") return "";
  if (filter === "alerts" && type !== "error" && type !== "quota_error" && type !== "verification" && type !== "task.cancelled") return "";

  let cls = "";
  let title = `${evt.driverId || "sys"} · ${type}`;
  let body = "";

  if (type === "tool_call") {
    cls = "t-tool";
    title = `🔧 ${evt.driverId || "agent"} · ${p.tool || "tool"}`;
    body = p.args && typeof p.args === "object" && p.args.command ? String(p.args.command) : JSON.stringify(p.args ?? {}, null, 2);
  } else if (type === "tool_result") {
    cls = p.ok ? "t-ok" : "t-err";
    title = `${p.ok ? "✓" : "✕"} ${evt.driverId || "agent"} · ${p.tool || "result"}`;
    body = String(p.outputSnippet || "(empty)");
  } else if (type === "thinking") {
    cls = "t-think";
    title = `🧠 ${evt.driverId || "agent"} · thinking`;
    body = String(p.text || "");
  } else if (type === "message") {
    cls = "t-msg";
    title = `💬 ${evt.driverId || "agent"}`;
    body = String(p.text || "");
  } else if (type === "completed") {
    cls = "t-ok";
    title = `🏁 ${evt.driverId || "agent"} · completed`;
    body = String(p.summary || "");
  } else if (type === "quota_error" || type === "error") {
    cls = "t-err";
    title = `🚨 ${evt.driverId || "agent"} · ${type}`;
    body = String(p.rawMessage || p.message || "");
  } else if (type === "verification") {
    cls = p.ok ? "t-ok" : "t-err";
    title = `${p.ok ? "✅" : "❌"} verify (exit ${p.exitCode})`;
    body = `$ ${p.command}\n${String(p.stdout || "").slice(0, 800)}\n${String(p.stderr || "").slice(0, 500)}`.trim();
  } else if (type === "usage") {
    title = `📊 usage`;
    body = `in=${p.inputTokens ?? 0}, out=${p.outputTokens ?? 0}, cost=$${p.costUsd ?? 0}`;
  } else {
    body = JSON.stringify(p);
  }

  return `<div class="trace-item ${cls}">
    <div class="trace-item-head"><span>${esc(title)}</span><span>${fmtTime(evt.createdAt || Date.now())}</span></div>
    <div>${esc(body.slice(0, 1400))}</div>
  </div>`;
}

function renderTraceStream() {
  if (!state.selectedTaskId) return;
  const html = state.traceEvents.map(renderTraceItem).filter(Boolean).join("");
  els.traceStream.innerHTML = html || `<div class="empty-hint">暂无匹配的实时事件。</div>`;
  if (els.traceAutoScroll.checked) {
    els.traceStream.scrollTop = els.traceStream.scrollHeight;
  }
}

async function loadTracePanel(taskId) {
  els.traceHeaderMeta.textContent = `${taskId} · 加载中...`;
  try {
    const [{ task }, { events }] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/events?limit=250`),
    ]);
    els.traceHeaderMeta.textContent = `${task.id} · ${statusLabel(task.status)}`;
    state.traceEvents = events || [];
    renderTraceStream();
  } catch (err) {
    els.traceStream.innerHTML = `<div class="empty-hint">加载失败：${esc(err.message)}</div>`;
  }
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
};

window.clearCooldown = async (driverId) => {
  await api(`/drivers/${encodeURIComponent(driverId)}/clear-cooldown`, { method: "POST" });
  await refreshAll();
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

// Delegate clicks on inline task ID pills inside Markdown replies
els.chatFeed.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-open-task]");
  if (btn) {
    const id = btn.getAttribute("data-open-task");
    if (id) void window.openTaskDrawer(id, "diff");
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
  if (running) void window.openTaskDrawer(running.id, "trace");
  else openDrawer("tasks");
});

els.btnCloseDrawer.addEventListener("click", closeDrawer);

document.querySelectorAll(".inspector-tabs .tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.getAttribute("data-tab") || "tasks";
    switchDrawerTab(tab);
    if (tab === "diff" && state.selectedTaskId) void loadDiffPanel(state.selectedTaskId);
    if (tab === "trace" && state.selectedTaskId) void loadTracePanel(state.selectedTaskId);
  });
});

els.traceFilter.addEventListener("change", renderTraceStream);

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
    "run.started",
    "run.finished",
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
        el.textContent = summary;
      });

      if (state.drawerOpen && state.drawerTab === "trace" && state.selectedTaskId === taskId) {
        state.traceEvents.push({
          taskId,
          runId: evt.runId,
          driverId: evt.driverId,
          eventType: innerType,
          payload: inner,
          createdAt: evt.timestamp || Date.now(),
        });
        if (state.traceEvents.length > 400) state.traceEvents.shift();
        renderTraceStream();
      }
    } catch {
      // ignore
    }
  });
}

void refreshAll({ scrollToBottom: true });
connectSse();
setInterval(() => void refreshAll(), 8000);
