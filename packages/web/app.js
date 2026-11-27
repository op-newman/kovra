const state = {
  brainConfig: null,
  messages: [],
  drivers: [],
  tasks: [],
  activeWorkers: [],
  liveTickerByTask: {},
  traceTaskId: null,
  traceEvents: [],
};

const els = {
  repoPath: document.getElementById("repoPath"),
  sseStatus: document.getElementById("sseStatus"),
  brainModelLabel: document.getElementById("brainModelLabel"),
  brainDot: document.getElementById("brainDot"),
  chatFeed: document.getElementById("chatFeed"),
  thinkingBar: document.getElementById("thinkingBar"),
  chatForm: document.getElementById("chatForm"),
  chatInput: document.getElementById("chatInput"),
  btnSend: document.getElementById("btnSend"),
  driverGrid: document.getElementById("driverGrid"),
  activeWorkersBadge: document.getElementById("activeWorkersBadge"),
  btnStopAll: document.getElementById("btnStopAll"),
  taskCount: document.getElementById("taskCount"),
  taskList: document.getElementById("taskList"),
  eventLog: document.getElementById("eventLog"),
  settingsModal: document.getElementById("settingsModal"),
  cfgBaseUrl: document.getElementById("cfgBaseUrl"),
  cfgApiKey: document.getElementById("cfgApiKey"),
  cfgModel: document.getElementById("cfgModel"),
  cfgHint: document.getElementById("cfgHint"),
  modelSuggestions: document.getElementById("modelSuggestions"),
  inspectModal: document.getElementById("inspectModal"),
  inspectTitle: document.getElementById("inspectTitle"),
  inspectBody: document.getElementById("inspectBody"),
  traceModal: document.getElementById("traceModal"),
  traceTitle: document.getElementById("traceTitle"),
  traceSubtitle: document.getElementById("traceSubtitle"),
  traceBody: document.getElementById("traceBody"),
  traceFilter: document.getElementById("traceFilter"),
  traceAutoScroll: document.getElementById("traceAutoScroll"),
  autonomyModal: document.getElementById("autonomyModal"),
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

function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString();
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

async function refreshAll() {
  try {
    const [brainRes, drvRes, taskRes] = await Promise.all([
      api("/brain/state"),
      api("/drivers"),
      api("/tasks"),
    ]);
    state.brainConfig = brainRes.config;
    state.messages = brainRes.messages || [];
    state.drivers = drvRes.drivers || [];
    state.tasks = taskRes.tasks || [];
    state.activeWorkers = taskRes.activeWorkers || brainRes.activeWorkers || [];

    els.repoPath.textContent = brainRes.repoPath || "";
    renderBrainHeader();
    renderChat();
    renderDrivers();
    renderTasks();
  } catch (err) {
    appendEventLog(`[ui.error] ${err.message}`);
  }
}

function renderBrainHeader() {
  const cfg = state.brainConfig;
  if (!cfg) return;
  const ready = cfg.enabled && cfg.hasApiKey && cfg.model;
  els.brainDot.classList.toggle("off", !ready);
  els.brainModelLabel.textContent = ready ? `Brain: ${cfg.model}` : "配置 Brain API";
  els.thinkingBar.classList.toggle("hidden", !cfg.thinking);
}

function renderChat() {
  if (state.messages.length === 0) {
    els.chatFeed.innerHTML = `<div class="msg msg-assistant">
      <div class="msg-meta"><span>Kovra Super Brain</span></div>
      你好！我是 <strong>Kovra 超级大脑</strong>。你只需告诉我高层目标，我会在后台异步调度 Codex / Claude Code / DSH 在隔离 Worktree 中并行执行、自动容灾接力、跨模型互审，并在关键节点向你汇报。
    </div>`;
    return;
  }

  els.chatFeed.innerHTML = state.messages
    .map((m) => {
      const cls =
        m.role === "user" ? "msg-user" : m.role === "system_event" ? "msg-event" : "msg-assistant";
      const label =
        m.role === "user" ? "你" : m.role === "system_event" ? "后台事件唤醒" : "Super Brain";
      const chips =
        Array.isArray(m.toolCalls) && m.toolCalls.length > 0
          ? `<div class="tool-chips">${m.toolCalls
              .map(
                (t) =>
                  `<span class="tool-chip ${t.ok ? "" : "fail"}">${t.ok ? "⚡" : "✕"} ${esc(t.tool)}</span>`,
              )
              .join("")}</div>`
          : "";
      return `<div class="msg ${cls}">
        <div class="msg-meta"><span>${label}</span><span>${fmtTime(m.createdAt)}</span></div>
        ${chips}
        <div>${esc(m.content)}</div>
      </div>`;
    })
    .join("");

  els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
}

function renderDrivers() {
  const runningTasksCount = state.tasks.filter(
    (t) => t.status === "RUNNING" || t.status === "VERIFYING" || t.status === "HANDING_OFF",
  ).length;
  const activeCount = Math.max(state.activeWorkers.length, runningTasksCount);
  els.activeWorkersBadge.textContent = `${activeCount} 个后台 Worker 运行中`;
  els.btnStopAll.classList.toggle("hidden", activeCount === 0);
  if (state.drivers.length === 0) {
    els.driverGrid.innerHTML = `<div class="muted">未注册任何驱动</div>`;
    return;
  }
  els.driverGrid.innerHTML = state.drivers
    .map((d) => {
      const pillClass = d.inCooldown ? "pill-warn" : d.available ? "pill-ok" : "pill-err";
      const statusText = d.inCooldown ? "COOLDOWN" : d.available ? "READY" : "UNAVAILABLE";
      const clearBtn = d.inCooldown
        ? `<button class="btn btn-xs" onclick="window.clearCooldown('${esc(d.driverId)}')">解除冷却</button>`
        : "";
      return `<div class="driver-item">
        <div class="driver-top">
          <span class="driver-name">${esc(d.driverId)}</span>
          <span class="pill ${pillClass}">${statusText}</span>
        </div>
        <div class="muted">${esc(d.protocol)} · ${esc(d.version || d.reason || "")}</div>
        ${clearBtn}
      </div>`;
    })
    .join("");
}

function renderTasks() {
  els.taskCount.textContent = `${state.tasks.length} 个任务`;
  if (state.tasks.length === 0) {
    els.taskList.innerHTML = `<div class="muted">暂无任务。可以直接在左侧向超级大脑下发目标。</div>`;
    return;
  }

  els.taskList.innerHTML = state.tasks
    .map((t) => {
      const isActive =
        t.status === "RUNNING" || t.status === "VERIFYING" || t.status === "HANDING_OFF";
      const pillClass =
        t.status === "READY_FOR_HUMAN" || t.status === "DONE"
          ? "pill-ok"
          : t.status === "FAILED" || t.status === "CANCELLED"
            ? "pill-err"
            : isActive
              ? "pill-info"
              : "pill-warn";

      const runChain = (t.runs || []).map((r) => `${r.driverId}:${r.status}`).join(" → ") || "尚未运行";
      const openEsc = (t.escalations || []).find((e) => e.status === "OPEN");
      const escHtml = openEsc
        ? `<div class="escalation-box">
            <div class="esc-title">需要你拍板：${esc(openEsc.question)}</div>
            <div class="task-actions">
              ${(openEsc.options || [])
                .map(
                  (opt) =>
                    `<button class="btn btn-xs btn-primary" onclick="window.answerEscalation('${esc(t.id)}','${esc(openEsc.id)}',${JSON.stringify(opt).replaceAll('"', "&quot;")})">${esc(opt)}</button>`,
                )
                .join("")}
            </div>
            <div class="escalation-input">
              <input id="esc-input-${esc(t.id)}" placeholder="或输入你的决定并恢复执行..." />
              <button class="btn btn-xs btn-primary" onclick="window.submitCustomEscalation('${esc(t.id)}','${esc(openEsc.id)}')">提交</button>
            </div>
          </div>`
        : "";

      const tickerText = state.liveTickerByTask[t.id];
      const tickerHtml =
        isActive
          ? `<div class="live-ticker" id="ticker-${esc(t.id)}">${esc(tickerText || `⚡ [${t.activeDriverId || "worker"}] 执行中，点击「实时过程」查看详情...`)}</div>`
          : "";

      return `<div class="task-item">
        <div class="task-head">
          <span class="task-id">${esc(t.id)}</span>
          <span class="pill ${pillClass}">${esc(t.status)}</span>
        </div>
        <div class="task-goal">${esc(t.goal)}</div>
        ${tickerHtml}
        <div class="task-meta">
          <span>branch: ${esc(t.branchName)}</span>
          <span>runs: ${esc(runChain)}</span>
          <span>handoffs: ${(t.handoffHistory || []).length}</span>
          <span>consults: ${(t.consultations || []).length}</span>
        </div>
        ${escHtml}
        <div class="task-actions">
          ${isActive ? `<button class="btn btn-xs btn-danger" onclick="window.cancelTask('${esc(t.id)}')">■ 停止任务</button>` : ""}
          <button class="btn btn-xs" onclick="window.openTrace('${esc(t.id)}')">📺 实时过程</button>
          ${t.status === "READY_FOR_HUMAN" && t.branchName && t.branchName.startsWith("kovra/") ? `<button class="btn btn-xs btn-success" onclick="window.mergeTask('${esc(t.id)}')">✓ 合并到主分支</button>` : ""}
          <button class="btn btn-xs" onclick="window.inspectTask('${esc(t.id)}')">查看详情 / Diff</button>
          <button class="btn btn-xs" onclick="window.triggerHandoff('${esc(t.id)}')">手动接力</button>
          <button class="btn btn-xs" onclick="window.triggerConsult('${esc(t.id)}')">跨模型咨询</button>
          ${t.verifyCommand ? `<button class="btn btn-xs" onclick="window.triggerVerify('${esc(t.id)}')">运行验证</button>` : ""}
          ${!isActive && t.branchName && t.branchName.startsWith("kovra/") ? `<button class="btn btn-xs btn-ghost" onclick="window.cleanupWorktree('${esc(t.id)}')">清理 Worktree</button>` : ""}
        </div>
      </div>`;
    })
    .join("");
}

function appendEventLog(line) {
  const prev = els.eventLog.textContent;
  const lines = prev ? prev.split("\n").slice(0, 120) : [];
  lines.unshift(`${new Date().toLocaleTimeString()} ${line}`);
  els.eventLog.textContent = lines.join("\n");
}

// === Global interactive actions ===
window.clearCooldown = async (driverId) => {
  await api(`/drivers/${encodeURIComponent(driverId)}/clear-cooldown`, { method: "POST" });
  await refreshAll();
};

window.cancelTask = async (taskId) => {
  if (!confirm(`确定立即停止任务 ${taskId} 吗？`)) return;
  await api(`/tasks/${encodeURIComponent(taskId)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ reason: "Stopped from Web Mission Control" }),
  });
  appendEventLog(`[task.cancelled] task=${taskId}`);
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
  const input = document.getElementById(`esc-input-${taskId}`);
  const val = input?.value?.trim();
  if (!val) return;
  await window.answerEscalation(taskId, escalationId, val);
};

window.triggerHandoff = async (taskId) => {
  const toDriver = prompt("接力目标驱动（留空自动选择备用，或输入 codex / claude-code / dsh）：", "");
  if (toDriver === null) return;
  const note = prompt("给接任 Agent 的补充交班说明（可留空）：", "") ?? "";
  await api(`/tasks/${encodeURIComponent(taskId)}/handoff`, {
    method: "POST",
    body: JSON.stringify({ toDriver: toDriver.trim() || undefined, nextStepInstruction: note.trim() || undefined, async: true }),
  });
  appendEventLog(`[handoff.requested] task=${taskId} -> ${toDriver || "auto"}`);
  await refreshAll();
};

window.triggerConsult = async (taskId) => {
  const question = prompt("向异构 Peer 模型咨询什么问题？", "审查当前 diff 的边界条件、并发安全与潜在 Bug");
  if (!question || !question.trim()) return;
  appendEventLog(`[consult.started] task=${taskId}`);
  const res = await api(`/tasks/${encodeURIComponent(taskId)}/consult`, {
    method: "POST",
    body: JSON.stringify({ question: question.trim() }),
  });
  alert(`[${res.consultation.driverId} 咨询回复]\n\n${res.consultation.answer}`);
  await refreshAll();
};

window.triggerVerify = async (taskId) => {
  appendEventLog(`[verify.started] task=${taskId}`);
  const res = await api(`/tasks/${encodeURIComponent(taskId)}/verify`, { method: "POST", body: "{}" });
  alert(`Verify ${res.result.ok ? "PASS" : "FAIL"} (exit ${res.result.exitCode})\n\n${res.result.stdout}\n${res.result.stderr}`);
  await refreshAll();
};

window.cleanupWorktree = async (taskId) => {
  if (!confirm(`确定删除任务 ${taskId} 的临时 Git Worktree 和分支吗？（账本历史会保留）`)) return;
  try {
    await api(`/tasks/${encodeURIComponent(taskId)}/cleanup`, { method: "POST", body: "{}" });
    appendEventLog(`[worktree.cleaned] task=${taskId}`);
    await refreshAll();
  } catch (err) {
    alert(`清理失败：${err.message}`);
  }
};

window.mergeTask = async (taskId) => {
  const msg = prompt(`确认将任务 ${taskId} 合并到主分支并清理 Worktree？\n可选自定义 Commit 信息（留空自动生成）：`, "");
  if (msg === null) return;
  try {
    const res = await api(`/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: "POST",
      body: JSON.stringify({ commitMessage: msg.trim() || undefined, cleanupAfterMerge: true }),
    });
    appendEventLog(`[task.merged] ${taskId} -> ${res.result.targetBranch} (${res.result.mergedCommit})`);
    alert(`合并成功！\n${res.result.sourceBranch} → ${res.result.targetBranch}\nCommit: ${res.result.mergedCommit}`);
    els.inspectModal.classList.add("hidden");
    await refreshAll();
  } catch (err) {
    alert(`合并被安全闸门拦截：${err.message}`);
  }
};

function formatTraceSummary(driverId, eventType, payload) {
  const p = payload || {};
  const tag = driverId || "sys";
  if (eventType === "tool_call") {
    const cmd = p.args && typeof p.args === "object" && p.args.command ? p.args.command : JSON.stringify(p.args || "");
    return `🔧 [${tag}] ${p.tool || "tool"}: ${String(cmd).slice(0, 140)}`;
  }
  if (eventType === "tool_result") {
    return `${p.ok ? "✓" : "✕"} [${tag}] ${p.tool || "tool"}: ${String(p.outputSnippet || "").slice(0, 120)}`;
  }
  if (eventType === "message") {
    return `💬 [${tag}] ${String(p.text || "").slice(0, 140)}`;
  }
  if (eventType === "thinking") {
    return `🧠 [${tag}] ${String(p.text || "").slice(0, 120)}`;
  }
  if (eventType === "quota_error") {
    return `🚨 [${tag}] 429/Quota: ${String(p.rawMessage || "").slice(0, 120)}`;
  }
  if (eventType === "error") {
    return `✕ [${tag}] Error: ${String(p.message || "").slice(0, 120)}`;
  }
  if (eventType === "verification") {
    return `${p.ok ? "✅" : "❌"} [verify] ${p.command || ""} (exit ${p.exitCode})`;
  }
  return `[${tag}] ${eventType}`;
}

function renderTraceRow(evt) {
  const type = evt.eventType;
  const p = evt.payload || {};
  const filter = els.traceFilter.value;
  if (filter === "tools" && type !== "tool_call" && type !== "tool_result") return "";
  if (filter === "messages" && type !== "message" && type !== "thinking" && type !== "completed") return "";
  if (filter === "alerts" && type !== "error" && type !== "quota_error" && type !== "verification" && type !== "task.cancelled") return "";

  let cls = "t-sys";
  let title = `${evt.driverId || "sys"} · ${type}`;
  let body = "";

  if (type === "tool_call") {
    cls = "t-tool";
    const argText = p.args && typeof p.args === "object" && p.args.command
      ? p.args.command
      : JSON.stringify(p.args ?? {}, null, 2);
    title = `🔧 [${evt.driverId || "agent"}] CALL ${p.tool || "tool"}`;
    body = String(argText).slice(0, 1200);
  } else if (type === "tool_result") {
    cls = p.ok ? "t-ok" : "t-err";
    title = `${p.ok ? "✓" : "✕"} [${evt.driverId || "agent"}] RESULT ${p.tool || "tool"}`;
    body = String(p.outputSnippet || "(empty output)").slice(0, 1200);
  } else if (type === "thinking") {
    cls = "t-think";
    title = `🧠 [${evt.driverId || "agent"}] THINKING`;
    body = String(p.text || "").slice(0, 1200);
  } else if (type === "message") {
    cls = "t-msg";
    title = `💬 [${evt.driverId || "agent"}] MESSAGE`;
    body = String(p.text || "").slice(0, 2400);
  } else if (type === "completed") {
    cls = "t-ok";
    title = `🏁 [${evt.driverId || "agent"}] COMPLETED`;
    body = String(p.summary || "").slice(0, 2400);
  } else if (type === "quota_error") {
    cls = "t-err";
    title = `🚨 [${evt.driverId || "agent"}] QUOTA / 429`;
    body = String(p.rawMessage || "");
  } else if (type === "error") {
    cls = "t-err";
    title = `✕ [${evt.driverId || "agent"}] ERROR`;
    body = String(p.message || "");
  } else if (type === "usage") {
    cls = "t-sys";
    title = `📊 [${evt.driverId || "agent"}] USAGE`;
    body = `inputTokens=${p.inputTokens ?? 0}, outputTokens=${p.outputTokens ?? 0}, costUsd=${p.costUsd ?? 0}`;
  } else if (type === "verification") {
    cls = p.ok ? "t-ok" : "t-err";
    title = `${p.ok ? "✅" : "❌"} VERIFICATION (exit ${p.exitCode}, ${p.durationMs ?? 0}ms)`;
    body = `$ ${p.command}\n${String(p.stdout || "").slice(0, 1000)}\n${String(p.stderr || "").slice(0, 600)}`.trim();
  } else {
    body = JSON.stringify(p).slice(0, 800);
  }

  return `<div class="trace-row ${cls}">
    <div class="trace-head"><span>${esc(title)}</span><span>${fmtTime(evt.createdAt || Date.now())}</span></div>
    <div>${esc(body)}</div>
  </div>`;
}

function renderTraceModalBody() {
  if (!state.traceTaskId) return;
  const html = state.traceEvents.map(renderTraceRow).filter(Boolean).join("");
  els.traceBody.innerHTML = html || `<div class="muted">暂无匹配的实时执行事件...</div>`;
  if (els.traceAutoScroll.checked) {
    els.traceBody.scrollTop = els.traceBody.scrollHeight;
  }
}

window.openTrace = async (taskId) => {
  state.traceTaskId = taskId;
  state.traceEvents = [];
  els.traceTitle.textContent = `实时执行轨迹 — ${taskId}`;
  els.traceSubtitle.textContent = "加载历史事件并订阅实时流...";
  els.traceBody.innerHTML = `<div class="muted">加载中...</div>`;
  els.traceModal.classList.remove("hidden");
  try {
    const [{ task }, { events }] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/events?limit=250`),
    ]);
    els.traceSubtitle.textContent = `状态: ${task.status} | 分支: ${task.branchName} | 当前驱动: ${task.activeDriverId || "空闲"} | 目标: ${task.goal.slice(0, 80)}`;
    state.traceEvents = events || [];
    renderTraceModalBody();
  } catch (err) {
    els.traceBody.innerHTML = `<div class="pill pill-err">${esc(err.message)}</div>`;
  }
};

els.traceFilter.addEventListener("change", () => renderTraceModalBody());

window.inspectTask = async (taskId) => {
  els.inspectTitle.textContent = `任务详情 & Live Diff — ${taskId}`;
  els.inspectBody.innerHTML = `<div class="muted">加载中...</div>`;
  els.inspectModal.classList.remove("hidden");
  try {
    const [{ task }, { snapshot }] = await Promise.all([
      api(`/tasks/${encodeURIComponent(taskId)}`),
      api(`/tasks/${encodeURIComponent(taskId)}/diff`),
    ]);
    const diffHtml = (snapshot.diffExcerpt || "(当前工作区无未提交 diff)")
      .split("\n")
      .map((line) => {
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-add">${esc(line)}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-del">${esc(line)}</span>`;
        if (line.startsWith("@@") || line.startsWith("diff ")) return `<span class="diff-hdr">${esc(line)}</span>`;
        return esc(line);
      })
      .join("\n");

    const canMerge = task.status === "READY_FOR_HUMAN" && task.branchName && task.branchName.startsWith("kovra/");
    els.inspectBody.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
        <div><strong>目标：</strong>${esc(task.goal)}</div>
        ${canMerge ? `<button class="btn btn-xs btn-success" onclick="window.mergeTask('${esc(task.id)}')">✓ 验收通过并合并到主分支</button>` : ""}
      </div>
      <div class="muted">Worktree: ${esc(task.worktreePath)} | Branch: ${esc(task.branchName)} | Commit: ${esc(snapshot.gitCommit)}</div>
      <div class="muted">修改文件: ${esc((snapshot.changedFiles || []).join(", ") || "无")} | 新建文件: ${esc((snapshot.untrackedFiles || []).join(", ") || "无")}</div>
      <div><strong>关键决策 (${task.decisions.length})：</strong>${task.decisions.map((d) => `<div class="muted">- [${esc(d.authorDriver)}] ${esc(d.summary)}</div>`).join("") || '<span class="muted">无</span>'}</div>
      <div><strong>踩坑黑名单 (${task.deadEnds.length})：</strong>${task.deadEnds.map((d) => `<div class="muted">- [${esc(d.driver)}] ${esc(d.approach)}: ${esc(d.reason)}</div>`).join("") || '<span class="muted">无</span>'}</div>
      <div><strong>跨模型咨询 (${task.consultations.length})：</strong>${task.consultations.map((c) => `<div class="muted">- [${esc(c.driverId)}] ${esc(c.question)} => ${esc(c.answer.slice(0, 260))}</div>`).join("") || '<span class="muted">无</span>'}</div>
      <div><strong>Live Git Diff：</strong><pre class="diff-pre">${diffHtml}</pre></div>
    `;
  } catch (err) {
    els.inspectBody.innerHTML = `<div class="pill pill-err">${esc(err.message)}</div>`;
  }
};

// === Chat & Settings bindings ===
async function sendChat(text) {
  const msg = text.trim();
  if (!msg) return;
  els.chatInput.value = "";
  els.btnSend.disabled = true;
  els.thinkingBar.classList.remove("hidden");
  try {
    await api("/brain/chat", { method: "POST", body: JSON.stringify({ message: msg }) });
    await refreshAll();
  } catch (err) {
    appendEventLog(`[brain.error] ${err.message}`);
    alert(`超级大脑调用失败：${err.message}`);
  } finally {
    els.btnSend.disabled = false;
    els.thinkingBar.classList.add("hidden");
  }
}

els.chatForm.addEventListener("submit", (e) => {
  e.preventDefault();
  void sendChat(els.chatInput.value);
});

els.chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    void sendChat(els.chatInput.value);
  }
});

document.querySelectorAll(".chip[data-prompt]").forEach((btn) => {
  btn.addEventListener("click", () => void sendChat(btn.getAttribute("data-prompt") || ""));
});

document.getElementById("btnRefresh").addEventListener("click", () => void refreshAll());
els.btnStopAll.addEventListener("click", async () => {
  if (!confirm("确定立即急停所有运行中的后台 Worker 吗？")) return;
  const res = await api("/tasks/cancel-all", { method: "POST", body: "{}" });
  appendEventLog(`[cancel-all] stopped: ${(res.cancelledIds || []).join(", ")}`);
  await refreshAll();
});
document.getElementById("btnClearEvents").addEventListener("click", () => {
  els.eventLog.textContent = "";
});
document.getElementById("btnResetBrain").addEventListener("click", async () => {
  if (!confirm("确定清空超级大脑当前对话历史？（任务账本和长期记忆会保留）")) return;
  await api("/brain/reset", { method: "POST" });
  await refreshAll();
});

document.getElementById("btnBrainSettings").addEventListener("click", () => {
  const cfg = state.brainConfig || {};
  els.cfgBaseUrl.value = cfg.baseUrl || "";
  els.cfgApiKey.value = "";
  els.cfgModel.value = cfg.model || "";
  els.cfgHint.textContent = cfg.hasApiKey ? "当前已保存 API Key（修改其他字段可留空）。" : "尚未设置 API Key。";
  els.settingsModal.classList.remove("hidden");
});

async function refreshAutonomyPanel() {
  const [{ triggers }, { config }] = await Promise.all([
    api("/triggers"),
    api("/notifications/config"),
  ]);
  els.notifEnabled.checked = Boolean(config.enabled);
  els.notifFeishu.value = config.feishuWebhookUrl || "";
  els.notifTgToken.value = "";
  els.notifTgChat.value = config.telegramChatId || "";
  els.notifGeneric.value = config.genericWebhookUrl || "";
  els.notifGhSecret.value = "";
  els.notifHint.textContent = [
    config.feishuConfigured ? "飞书:已配置" : "飞书:未配置",
    config.telegramConfigured ? "Telegram:已配置" : "Telegram:未配置",
    config.genericWebhookConfigured ? "Webhook:已配置" : "Webhook:未配置",
    config.githubSecretConfigured ? "GitHub验签:已开启" : "GitHub验签:未设",
  ].join(" · ");

  if (!triggers || triggers.length === 0) {
    els.triggerList.innerHTML = `<div class="muted">尚未添加后台巡检触发器。</div>`;
  } else {
    els.triggerList.innerHTML = triggers
      .map(
        (t) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid var(--border)">
          <div>
            <strong>${esc(t.name)}</strong> <span class="pill ${t.enabled ? "pill-ok" : "pill-warn"}">${esc(t.kind)} / ${t.intervalSec}s</span>
            <div class="muted">${esc(t.command || t.prompt || "")} ${t.lastStatus ? `| 上次: ${t.lastStatus}` : ""}</div>
          </div>
          <div style="display:flex;gap:5px">
            <button class="btn btn-xs" onclick="window.runTriggerNow('${esc(t.id)}')">立即触发</button>
            <button class="btn btn-xs" onclick="window.toggleTrigger('${esc(t.id)}', ${!t.enabled})">${t.enabled ? "暂停" : "启用"}</button>
            <button class="btn btn-xs btn-danger" onclick="window.deleteTrigger('${esc(t.id)}')">删除</button>
          </div>
        </div>`,
      )
      .join("");
  }
}

window.runTriggerNow = async (id) => {
  const res = await api(`/triggers/${encodeURIComponent(id)}/run`, { method: "POST", body: "{}" });
  appendEventLog(`[trigger.run] ${id} wokeBrain=${res.wokeBrain}`);
  await refreshAutonomyPanel();
};
window.toggleTrigger = async (id, enabled) => {
  await api(`/triggers/${encodeURIComponent(id)}/toggle`, { method: "POST", body: JSON.stringify({ enabled }) });
  await refreshAutonomyPanel();
};
window.deleteTrigger = async (id) => {
  await api(`/triggers/${encodeURIComponent(id)}`, { method: "DELETE" });
  await refreshAutonomyPanel();
};

document.getElementById("btnAutonomy").addEventListener("click", async () => {
  els.autonomyModal.classList.remove("hidden");
  await refreshAutonomyPanel();
});

document.getElementById("btnAddTrigger").addEventListener("click", async () => {
  const name = els.trgName.value.trim();
  const kind = els.trgKind.value;
  const intervalSec = Number(els.trgInterval.value) || 300;
  const payload = els.trgPayload.value.trim();
  if (!name || !payload) {
    alert("请填写名称和命令/提示词");
    return;
  }
  await api("/triggers", {
    method: "POST",
    body: JSON.stringify({
      name,
      kind,
      intervalSec,
      command: kind === "command_watch" ? payload : undefined,
      prompt: kind === "interval_prompt" ? payload : undefined,
    }),
  });
  els.trgName.value = "";
  els.trgPayload.value = "";
  await refreshAutonomyPanel();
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
  await refreshAutonomyPanel();
  els.notifHint.textContent = "通知配置已保存！";
});

document.getElementById("btnTestNotif").addEventListener("click", async () => {
  const res = await api("/notifications/test", { method: "POST", body: "{}" });
  els.notifHint.textContent =
    res.channels.length === 0
      ? "尚未配置任何通知 URL/Token。"
      : res.channels.map((c) => `${c.channel}:${c.ok ? "成功" : c.error}`).join(" | ");
});

document.getElementById("btnFetchModels").addEventListener("click", async () => {
  els.cfgHint.textContent = "正在拉取模型列表...";
  try {
    const res = await api("/brain/models", {
      method: "POST",
      body: JSON.stringify({ baseUrl: els.cfgBaseUrl.value.trim(), apiKey: els.cfgApiKey.value.trim() }),
    });
    els.modelSuggestions.innerHTML = (res.models || [])
      .map((id) => `<option value="${esc(id)}"></option>`)
      .join("");
    els.cfgHint.textContent = `已拉取 ${(res.models || []).length} 个可用模型，请在上方输入框选择。`;
  } catch (err) {
    els.cfgHint.textContent = `拉取失败：${err.message}`;
  }
});

document.getElementById("btnSaveSettings").addEventListener("click", async () => {
  try {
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
  } catch (err) {
    els.cfgHint.textContent = `保存失败：${err.message}`;
  }
});

document.querySelectorAll("[data-close-modal]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const id = btn.getAttribute("data-close-modal");
    document.getElementById(id)?.classList.add("hidden");
    if (id === "traceModal") {
      state.traceTaskId = null;
    }
  });
});

// === SSE real-time subscriptions ===
function connectSse() {
  const es = new EventSource("/events/stream");
  es.onopen = () => {
    els.sseStatus.textContent = "SSE 实时在线";
    els.sseStatus.className = "pill pill-ok";
  };
  es.onerror = () => {
    els.sseStatus.textContent = "SSE 重连中...";
    els.sseStatus.className = "pill pill-warn";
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
    "trigger.fired",
    "notification.sent",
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
  ];
  for (const type of types) {
    es.addEventListener(type, (e) => {
      appendEventLog(`[${type}] ${e.data.slice(0, 260)}`);
      void refreshAll();
    });
  }

  // Subscribe to granular run.event WITHOUT triggering full refreshAll() — updates card ticker & Live Trace modal in real time!
  es.addEventListener("run.event", (e) => {
    try {
      const evt = JSON.parse(e.data);
      const taskId = evt.taskId;
      const inner = evt.data || {};
      const innerType = inner.type || "event";
      if (!taskId) return;

      const summary = formatTraceSummary(evt.driverId, innerType, inner);
      state.liveTickerByTask[taskId] = summary;
      const tickerEl = document.getElementById(`ticker-${taskId}`);
      if (tickerEl) {
        tickerEl.textContent = summary;
      }

      if (state.traceTaskId === taskId) {
        state.traceEvents.push({
          taskId,
          runId: evt.runId,
          driverId: evt.driverId,
          eventType: innerType,
          payload: inner,
          createdAt: evt.timestamp || Date.now(),
        });
        if (state.traceEvents.length > 400) state.traceEvents.shift();
        renderTraceModalBody();
      }
    } catch {
      // ignore malformed SSE chunk
    }
  });
}

void refreshAll();
connectSse();
setInterval(() => void refreshAll(), 6000);
