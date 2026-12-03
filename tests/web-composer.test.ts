import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const appSource = readFileSync(new URL("../packages/web/app.js", import.meta.url), "utf8");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function createUi() {
  const nodes = new Map<string, ReturnType<typeof createNode>>();
  function createNode() {
    const classes = new Set<string>(["hidden"]);
    const listeners = new Map<string, (event?: unknown) => unknown>();
    return {
      value: "", disabled: false, textContent: "", innerHTML: "", placeholder: "", title: "",
      scrollHeight: 25, style: { height: "" },
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
        toggle(name: string, force?: boolean) {
          const add = force ?? !classes.has(name);
          if (add) classes.add(name); else classes.delete(name);
          return add;
        },
      },
      addEventListener(name: string, listener: (event?: unknown) => unknown) { listeners.set(name, listener); },
      dispatch(name: string) { return listeners.get(name)?.(); },
      focus() {},
    };
  }
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, createNode());
    return nodes.get(id)!;
  };
  const toasts: Array<{ message: string; kind: string }> = [];
  const calls: Array<{ path: string; body: string | undefined }> = [];
  const opened: string[] = [];
  let request: (path: string, options: { body?: string }) => Promise<unknown> = async () => ({});
  let refresh: () => Promise<boolean | void> = async () => true;
  const ctx = createContext({
    window: { KovraMarkdown: { escapeHtml: (text: unknown) => String(text), renderMarkdown: (text: string) => text } },
    document: { getElementById: node, querySelectorAll: () => [], addEventListener() {} },
    setTimeout: () => 1,
    fetch: async () => { throw new Error("unexpected real fetch"); },
    mockRequest: async (path: string, options: { body?: string }) => {
      calls.push({ path, body: options.body });
      return request(path, options);
    },
    mockRefresh: () => refresh(),
    mockToast: (message: string, kind: string) => toasts.push({ message, kind }),
    mockOpen: async (id: string) => { opened.push(id); },
  });
  runInContext(appSource.slice(0, appSource.indexOf("// Initial Boot")), ctx);
  runInContext(`
    api = mockRequest;
    refreshAll = mockRefresh;
    showToast = mockToast;
    openActionModal = async () => true;
    loadThreadData = async () => {};
    window.openThread = mockOpen;
    globalThis.ui = { state, els, submitComposer, renderComposer, renderStageHeader,
      renderDriverList, renderThreadView, renderInlineThreadRefCard,
      isTaskActive, statusLabel, stopAllTasks, cancelTask: window.cancelTask };
  `, ctx);
  const ui = ctx.ui as {
    state: Record<string, any>;
    els: Record<string, ReturnType<typeof createNode>>;
    submitComposer(text: string): Promise<void>;
    renderComposer(): void;
    renderStageHeader(): void;
    renderDriverList(): void;
    renderThreadView(): void;
    renderInlineThreadRefCard(task: Record<string, unknown>): string;
    isTaskActive(task: { status: string }): boolean;
    statusLabel(status: string): string;
    stopAllTasks(): Promise<void>;
    cancelTask(taskId: string): Promise<void>;
  };
  return { ui, calls, toasts, opened,
    setRequest(fn: typeof request) { request = fn; },
    setRefresh(fn: typeof refresh) { refresh = fn; },
    input(text: string) { ui.els.composerInput.value = text; ui.els.composerInput.dispatch("input"); },
  };
}

test("fleet separates a passed health probe from recorded task execution", () => {
  const { ui } = createUi();
  ui.state.drivers = [{ driverId: "codex", protocol: "mock", available: true }];
  ui.renderDriverList();
  assert.match(ui.els.driverList.innerHTML, /探测通过/);
  assert.match(ui.els.driverList.innerHTML, /尚无真实任务运行记录/);
  assert.match(ui.els.driverList.innerHTML, /不代表连接或任务执行已验证/);
  assert.doesNotMatch(ui.els.driverList.innerHTML, />就绪</);
  ui.state.drivers[0].lastExecution = { runId: "run_recorded", status: "FAILED_ERROR" };
  ui.renderDriverList();
  assert.match(ui.els.driverList.innerHTML, /run_recorded：FAILED_ERROR/);
});

test("fleet shows a probe timeout without hiding healthy engines", () => {
  const { ui } = createUi();
  ui.state.drivers = [
    { driverId: "slow", protocol: "mock", available: false, probeStatus: "timeout", reason: "Probe timed out" },
    { driverId: "codex", protocol: "mock", available: true },
  ];
  ui.renderDriverList();
  assert.match(ui.els.driverList.innerHTML, /探测超时/);
  assert.match(ui.els.driverList.innerHTML, /Probe timed out/);
  assert.match(ui.els.driverList.innerHTML, /codex/);
  assert.match(ui.els.driverList.innerHTML, /探测通过/);
});

test("routing failures with no run remain visible in the task and Brain card", () => {
  const { ui } = createUi();
  const task = { id: "task_failed", goal: "Select an engine", status: "FAILED", runs: [],
    failure: { code: "UNKNOWN_DRIVER", message: "Unknown driver: missing-engine" } };
  ui.state.tasks = [task];
  ui.state.tasksById = { [task.id]: task };
  ui.state.selectedTaskId = task.id;
  ui.renderThreadView();
  assert.match(ui.els.runSwitcher.innerHTML, /未能启动 Agent/);
  assert.match(ui.els.sessionStream.innerHTML, /UNKNOWN_DRIVER/);
  assert.match(ui.els.sessionStream.innerHTML, /Unknown driver: missing-engine/);
  assert.match(ui.renderInlineThreadRefCard(task), /失败原因：Unknown driver: missing-engine/);
});

test("composer preserves the full draft when the API rejects", async () => {
  const h = createUi();
  const draft = "  只改后端\n保留现有接口，不新增依赖。  ";
  h.input(draft);
  h.setRequest(async () => { throw new Error("network unavailable"); });
  await h.ui.submitComposer(draft);
  assert.equal(h.ui.els.composerInput.value, draft);
  assert.equal(h.ui.els.btnSend.disabled, false);
  assert.equal(h.ui.state.composerPending, false);
  assert.match(h.toasts.at(-1)!.message, /发送失败.*network unavailable/);
});

test("an accepted submission stays accepted when the subsequent refresh fails", async () => {
  const h = createUi();
  h.input("执行这个修改");
  h.setRefresh(async () => { throw new Error("refresh unavailable"); });
  await h.ui.submitComposer(h.ui.els.composerInput.value);
  assert.equal(h.calls.length, 1);
  assert.equal(h.ui.els.composerInput.value, "");
  assert.match(h.toasts.at(-1)!.message, /请求已受理.*勿重复提交/);
  assert.doesNotMatch(h.toasts.at(-1)!.message, /发送失败/);
});

test("refreshAll's reported refresh failure is also distinguished from a rejected API", async () => {
  const h = createUi();
  h.input("执行这个修改");
  h.setRefresh(async () => false);
  await h.ui.submitComposer(h.ui.els.composerInput.value);
  assert.equal(h.ui.els.composerInput.value, "");
  assert.match(h.toasts.at(-1)!.message, /请求已受理.*刷新失败/);
});

test("pending submissions cannot be sent twice and cannot clear a newer draft", async () => {
  const h = createUi();
  const gate = deferred<unknown>();
  h.setRequest(() => gate.promise);
  h.input("第一条需求");
  const first = h.ui.submitComposer(h.ui.els.composerInput.value);
  assert.equal(h.ui.els.composerInput.value, "第一条需求");
  assert.equal(h.ui.els.btnSend.disabled, true);
  await h.ui.submitComposer("重复的需求");
  assert.equal(h.calls.length, 1);
  h.input("发送期间写下的新需求");
  gate.resolve({});
  await first;
  assert.equal(h.ui.els.composerInput.value, "发送期间写下的新需求");
  assert.equal(h.ui.els.btnSend.disabled, false);
});

test("editing a pending draft back to identical text still protects the new input", async () => {
  const h = createUi();
  const gate = deferred<unknown>();
  h.setRequest(() => gate.promise);
  h.input("同样的文字");
  const pending = h.ui.submitComposer(h.ui.els.composerInput.value);
  h.input("临时编辑");
  h.input("同样的文字");
  gate.resolve({});
  await pending;
  assert.equal(h.ui.els.composerInput.value, "同样的文字");
});

test("a rejected old request preserves the new view's draft and stop guard", async () => {
  const h = createUi();
  const gate = deferred<unknown>();
  h.setRequest(() => gate.promise);
  h.input("大脑中的原始需求");
  const pending = h.ui.submitComposer(h.ui.els.composerInput.value);
  h.ui.state.view = "thread";
  h.ui.state.selectedTaskId = "task_other";
  h.ui.state.tasksById.task_other = { status: "STOPPING" };
  h.input("另一个任务的新草稿");
  gate.reject(new Error("offline"));
  await pending;
  assert.equal(h.ui.els.composerInput.value, "另一个任务的新草稿");
  assert.equal(h.ui.els.btnSend.disabled, true);
});

test("a quick prompt does not clear an unrelated unsent composer draft", async () => {
  const h = createUi();
  h.input("尚未发送的需求");
  await h.ui.submitComposer("快速查询进度");
  assert.equal(h.ui.els.composerInput.value, "尚未发送的需求");
  assert.equal(JSON.parse(h.calls[0].body!).message, "快速查询进度");
});

test("creating a task does not navigate away from a view selected while waiting", async () => {
  const h = createUi();
  const gate = deferred<unknown>();
  h.setRequest(() => gate.promise);
  h.ui.state.view = "new";
  h.input("新建任务");
  const pending = h.ui.submitComposer(h.ui.els.composerInput.value);
  h.ui.state.view = "brain";
  h.input("新的讨论草稿");
  gate.resolve({ task: { id: "task_created" } });
  await pending;
  assert.equal(h.calls[0].path, "/tasks");
  assert.deepEqual(h.opened, []);
  assert.equal(h.ui.els.composerInput.value, "新的讨论草稿");
});

test("STOPPING remains active and blocks follow-up dispatch and workspace apply actions", async () => {
  const h = createUi();
  const task = {
    id: "task_stopping", status: "STOPPING", goal: "待退出的任务", workspaceMode: "isolated",
    worktreePath: "/tmp/worktree", repoPath: "/tmp/repo", branchName: "kovra/task_stopping",
  };
  h.ui.state.view = "thread";
  h.ui.state.selectedTaskId = task.id;
  h.ui.state.tasksById[task.id] = task;
  h.ui.renderComposer();
  h.ui.renderStageHeader();
  assert.equal(h.ui.isTaskActive(task), true);
  assert.equal(h.ui.statusLabel(task.status), "正在停止");
  assert.equal(h.ui.els.btnSend.disabled, true);
  assert.doesNotMatch(h.ui.els.stageActions.innerHTML, /applyTaskToLocal|mergeTask|promoteTaskBranch/);
  h.input("继续执行");
  await h.ui.submitComposer(h.ui.els.composerInput.value);
  assert.equal(h.calls.length, 0);
  assert.equal(h.ui.els.composerInput.value, "继续执行");
  h.ui.state.threadAction = "handoff";
  await h.ui.submitComposer(h.ui.els.composerInput.value);
  assert.equal(h.calls.length, 0);
});

test("cancel only reports stopped after the API confirms CANCELLED", async () => {
  const h = createUi();
  h.setRequest(async () => ({ task: { id: "task_one", status: "STOPPING" } }));
  await h.ui.cancelTask("task_one");
  assert.equal(h.calls[0].path, "/tasks/task_one/cancel");
  assert.match(h.toasts.at(-1)!.message, /正在停止/);
  assert.doesNotMatch(h.toasts.at(-1)!.message, /已停止/);
  h.setRequest(async () => ({ task: { id: "task_one", status: "CANCELLED" } }));
  await h.ui.cancelTask("task_one");
  assert.match(h.toasts.at(-1)!.message, /已停止/);
});

test("cancel-all reports the request without asserting that every worker has exited", async () => {
  const h = createUi();
  h.setRequest(async () => ({ ok: true, cancelledIds: ["task_one"] }));
  await h.ui.stopAllTasks();
  assert.equal(h.calls[0].path, "/tasks/cancel-all");
  assert.match(h.toasts.at(-1)!.message, /停止请求.*等待执行退出/);
  assert.doesNotMatch(h.toasts.at(-1)!.message, /已急停|已停止/);
});

test("brain composer renders project scope selector instead of manual worktree modes", () => {
  const h = createUi();
  h.ui.state.view = "brain";
  h.ui.state.projects = [
    { id: "prj_a", name: "alpha", repoPath: "/tmp/alpha", defaultWorkspacePolicy: "auto" },
    { id: "prj_b", name: "beta", repoPath: "/tmp/beta", defaultWorkspacePolicy: "local-inplace" },
  ];
  h.ui.state.projectsById = { prj_a: h.ui.state.projects[0], prj_b: h.ui.state.projects[1] };
  h.ui.state.sessions = [{ id: "default", title: "主控对话", projectScopeId: "prj_b", unreadCount: 0 }];
  h.ui.state.activeSessionId = "default";
  h.ui.renderComposer();
  assert.match(h.ui.els.composerControls.innerHTML, /焦点：自由对话/);
  assert.match(h.ui.els.composerControls.innerHTML, /@beta/);
  assert.doesNotMatch(h.ui.els.composerControls.innerHTML, /优先 Detached 隔离/);
});

test("switching brain conversations while sending preserves the other conversation's draft", async () => {
  const h = createUi();
  const gate = deferred<unknown>();
  h.setRequest(() => gate.promise);
  h.ui.state.view = "brain";
  h.ui.state.activeSessionId = "ses_1";
  h.input("会话 1 的消息");
  const pending = h.ui.submitComposer(h.ui.els.composerInput.value);
  h.ui.state.activeSessionId = "ses_2";
  h.input("会话 2 的新草稿");
  gate.resolve({});
  await pending;
  assert.equal(JSON.parse(h.calls[0].body!).sessionId, "ses_1");
  assert.equal(h.ui.els.composerInput.value, "会话 2 的新草稿");
});
