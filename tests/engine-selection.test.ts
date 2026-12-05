import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  DriverRouter,
  DriverSelectionError,
  type AgentDriver,
  type BrainChatCompleter,
  type DriverHealth,
  type NormalizedAgentEvent,
  type TaskLedger,
  type WorkerRunInput,
} from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const WIN_TIMEOUT_SCALE = process.platform === "win32" ? 6 : 1;

async function within<T>(promise: Promise<T>, label: string, ms = 3000): Promise<T> {
  const effectiveMs = ms * WIN_TIMEOUT_SCALE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), effectiveMs);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000 * WIN_TIMEOUT_SCALE;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function worker(id = "codex", handler?: (input: WorkerRunInput) => AsyncIterable<NormalizedAgentEvent>) {
  return new MockDriver({ id, handler: handler ?? (async function* () {
    yield { type: "completed", summary: "Controlled worker finished." };
  }) });
}

type RuntimeOptions = NonNullable<Parameters<typeof createKovraRuntime>[0]>;

function fixture(t: TestContext, drivers: AgentDriver[], options: Partial<RuntimeOptions> = {}) {
  const repoPath = mkdtempSync(join(tmpdir(), "kovra-engine-selection-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Engine selection test");
  git("config", "user.email", "engine-selection@example.invalid");
  writeFileSync(join(repoPath, "README.md"), "# Engine selection fixture\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  const runtime = createKovraRuntime({
    ...options, repoPath, dataDir: join(repoPath, ".kovra"), drivers,
    configOverrides: {
      ...options.configOverrides,
      autoVerify: options.configOverrides?.autoVerify ?? false,
      defaultRoutingPolicy: {
        strategy: "priority", preferredOrder: ["codex", "claude-code"], maxFailovers: 0,
        ...options.configOverrides?.defaultRoutingPolicy,
      },
      brain: {
        enabled: false, baseUrl: "http://controlled.invalid/v1", apiKey: "test-only", model: "controlled",
        eventBatchWindowMs: 60_000, ...options.configOverrides?.brain,
      },
      notifications: { enabled: false },
    },
  });
  const releases: Array<() => void> = [];
  const pending: Promise<unknown>[] = [];
  const servers: KovraDaemonServer[] = [];
  function track<T>(promise: Promise<T>): Promise<T> {
    pending.push(promise);
    void promise.catch(() => {});
    return promise;
  }
  function gate<T = void>() {
    const d = deferred<T>();
    releases.push(() => d.resolve(undefined as T));
    return d;
  }
  async function server() {
    const daemon = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    servers.push(daemon);
    return (await daemon.start()).url;
  }
  async function task(goal = "Engine selection regression", verifyCommand?: string) {
    return runtime.orchestrator.createTask({ repoPath, goal, workspaceMode: "local-readonly", verifyCommand });
  }
  t.after(async () => {
    for (const release of releases) release();
    await runtime.orchestrator.cancelAll("Engine selection test cleanup");
    await within(Promise.allSettled(pending), "Tracked execution did not finish during cleanup");
    await until(() => runtime.orchestrator.getActiveTaskIds().length === 0, "Execution lease leaked");
    for (const daemon of servers) await daemon.stop();
    runtime.close();
    rmSync(repoPath, { recursive: true, force: true });
  });
  return { runtime, repoPath, gate, track, server, task };
}

async function post(url: string, path: string, body: Record<string, unknown>) {
  const response = await fetch(`${url}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}

function assertFailed(f: ReturnType<typeof fixture>, taskId: string, code: string) {
  const task = f.runtime.ledger.getTask(taskId)!;
  assert.equal(task.status, "FAILED");
  assert.equal(task.runs.length, 0, "Routing failure must not invent a worker run");
  assert.equal(task.activeDriverId, undefined);
  assert.equal(task.activeRunId, undefined);
  assert.equal(task.failure?.code, code);
  assert.equal(task.failure?.phase, "routing");
  assert.ok(task.failure?.message);
  assert.ok(task.failure?.executionId);
  const events = f.runtime.ledger.getTaskEvents(taskId, 100);
  const failures = events.filter((event) => event.eventType === "task.failed");
  assert.equal(failures.length, 1, "Failure must be persisted exactly once");
  assert.equal((failures[0].payload as { code: string }).code, code);
  assert.equal(events.some((event) => event.eventType === "routing.selected"), false);
  assert.equal(f.runtime.orchestrator.getActiveTaskIds().includes(taskId), false);
}

const failureCases = [
  { name: "unknown driver", driverId: "missing-engine", code: "UNKNOWN_DRIVER", status: 400 },
  { name: "explicit unavailable driver", driverId: "claude-code", code: "DRIVER_UNAVAILABLE", status: 503 },
  { name: "no available candidates", driverId: undefined, code: "NO_AVAILABLE_DRIVERS", status: 503 },
];

for (const failure of failureCases) {
  for (const route of ["sync run", "sync dispatch", "async run", "async dispatch", "create autoRun"]) {
    test(`${route} records ${failure.name} without starting alternatives`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
      const codex = worker();
      const claude = worker("claude-code");
      claude.setAvailable(false);
      if (!failure.driverId) codex.setAvailable(false);
      const f = fixture(t, [codex, claude]);
      const url = await f.server();
      const seen: string[] = [];
      const off = f.runtime.bus.onAll((event) => { if (event.type === "task.failed") seen.push(event.taskId!); });
      t.after(off);
      let taskId: string;
      if (route === "create autoRun") {
        const result = await post(url, "/tasks", { goal: "Cannot select engine", workspaceMode: "local-readonly",
          autoRun: true, driverId: failure.driverId });
        assert.equal(result.status, 201);
        taskId = result.body.task.id;
      } else {
        taskId = (await f.task()).id;
        const async = route.startsWith("async");
        const result = await post(url, `/tasks/${taskId}/${route.endsWith("dispatch") ? "dispatch" : "run"}`,
          { driverId: failure.driverId, async, instruction: "Continue this task." });
        assert.equal(result.status, async ? 202 : failure.status);
        if (!async) {
          assert.equal(result.body.code, failure.code);
          assert.equal(result.body.taskId, taskId);
        } else assert.equal(result.body.accepted, true);
      }
      await until(() => f.runtime.ledger.getTask(taskId)?.status === "FAILED" &&
        !f.runtime.orchestrator.getActiveTaskIds().includes(taskId), "Async routing failure was not persisted");
      assertFailed(f, taskId, failure.code);
      assert.deepEqual(seen, [taskId]);
      assert.equal(codex.receivedPrompts.length + claude.receivedPrompts.length, 0);
      const response = await fetch(`${url}/tasks/${taskId}`);
      const json = await response.json() as { task: TaskLedger };
      assert.equal(response.status, 200);
      assert.equal(json.task.failure?.code, failure.code, "Failure must be visible through the task API");
    });
  }
}

for (const mode of ["throw", "timeout"] as const) {
  test(`router isolates a ${mode} probe in automatic selection and fleet health`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const healthy = worker("claude-code");
    const broken = worker();
    const f = fixture(t, [broken, healthy]);
    const gate = f.gate<DriverHealth>();
    broken.probeHealth = mode === "throw"
      ? async () => { throw new Error("Controlled probe failed"); }
      : () => gate.promise;
    const router = new DriverRouter(f.runtime.ledger, [broken, healthy], { probeTimeoutMs: 25 });
    const decision = await within(router.selectDriverWithDecision({ role: "implement", policy: f.runtime.config.defaultRoutingPolicy }),
      "A bad probe blocked a healthy candidate", 1000);
    assert.equal(decision.driver.profile.id, "claude-code");
    const health = await within(router.probeAll(), "Fleet health did not respect probe timeout", 1000);
    assert.equal(health.find((entry) => entry.driverId === "codex")?.probeStatus, mode === "throw" ? "error" : "timeout");
    assert.equal(health.find((entry) => entry.driverId === "claude-code")?.available, true);
    assert.ok(health.every((entry) => typeof entry.checkedAt === "number"));
  });
}

test("HTTP fleet health and Brain remain available when an unrelated probe throws", { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const codex = worker();
  const broken = worker("claude-code");
  broken.probeHealth = async () => { throw new Error("Unrelated controlled probe failure"); };
  let modelCalls = 0;
  const f = fixture(t, [codex, broken], { brainCompleter: async () => {
    modelCalls += 1;
    return { finishReason: "stop", message: { role: "assistant", content: "Healthy Brain reached." } };
  } });
  const url = await f.server();
  const response = await fetch(`${url}/drivers`);
  assert.equal(response.status, 200);
  const json = await response.json() as { drivers: DriverHealth[] };
  assert.equal(json.drivers.find((driver) => driver.driverId === "codex")?.available, true);
  assert.equal(json.drivers.find((driver) => driver.driverId === "claude-code")?.probeStatus, "error");
  const chat = await post(url, "/brain/chat", { message: "Inspect healthy drivers only." });
  assert.equal(chat.status, 200);
  assert.equal(modelCalls, 1);
});

test("an aborted Router probe rejects promptly without waiting for its timeout", { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const codex = worker();
  const f = fixture(t, [codex]);
  const entered = f.gate();
  const release = f.gate<DriverHealth>();
  codex.probeHealth = () => { entered.resolve(); return release.promise; };
  const controller = new AbortController();
  const router = new DriverRouter(f.runtime.ledger, [codex], { probeTimeoutMs: 10_000 });
  const selection = f.track(router.selectDriver({ role: "implement", policy: f.runtime.config.defaultRoutingPolicy,
    signal: controller.signal }));
  await within(entered.promise, "Probe did not begin");
  controller.abort();
  await within(assert.rejects(selection, (error: unknown) => error instanceof Error && error.name === "AbortError"),
    "Abort waited for probe timeout", 1000);
});

for (const softFallback of [false, true]) {
  test(`cancellation during ${softFallback ? "soft-exclusion " : ""}routing cannot start fallback or record failure`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const codex = worker();
    const pending = worker("claude-code");
    const f = fixture(t, [codex, pending]);
    const entered = f.gate();
    const release = f.gate<DriverHealth>();
    let codexProbes = 0;
    const originalProbe = codex.probeHealth.bind(codex);
    codex.probeHealth = () => { codexProbes += 1; return originalProbe(); };
    pending.probeHealth = () => { entered.resolve(); return release.promise; };
    const task = await f.task();
    const run = f.track(f.runtime.orchestrator.runTask(task.id, softFallback ? { preferExcludeFirstAttempt: ["codex"] } : {}));
    await within(entered.promise, "Routing probe did not begin");
    await f.runtime.orchestrator.cancelTask(task.id, "Cancel pending engine selection");
    const result = await within(run, "Cancellation waited for health probe", 1000);
    assert.equal(result.status, "CANCELLED");
    assert.equal(result.runs.length, 0);
    assert.equal(result.failure, undefined);
    assert.equal(f.runtime.ledger.getTaskEvents(task.id, 100).some((event) => event.eventType === "task.failed"), false);
    assert.equal(codex.receivedPrompts.length + pending.receivedPrompts.length, 0);
    assert.equal(codexProbes, softFallback ? 0 : 1, "Abort must not trigger the soft-exclusion retry");
  });
}

test("busy admission errors do not overwrite the running owner's state or failure history", { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const entered = deferred();
  const release = deferred();
  const codex = worker("codex", async function* () { entered.resolve(); await release.promise;
    yield { type: "completed", summary: "Original owner finished." }; });
  const f = fixture(t, [codex]);
  const cleanupRelease = f.gate();
  void cleanupRelease.promise.then(() => release.resolve());
  const url = await f.server();
  const task = await f.task();
  const first = f.track(f.runtime.orchestrator.runTask(task.id));
  await within(entered.promise, "Worker did not start");
  await assert.rejects(f.runtime.orchestrator.runTask(task.id, { driverId: "unknown" }), { name: "TaskBusyError" });
  await assert.rejects(f.runtime.orchestrator.dispatch(task.id), { name: "TaskBusyError" });
  const response = await post(url, `/tasks/${task.id}/run`, { driverId: "unknown", async: true });
  assert.equal(response.status, 409);
  const active = f.runtime.ledger.getTask(task.id)!;
  assert.equal(active.status, "RUNNING");
  assert.equal(active.failure, undefined);
  assert.equal(f.runtime.ledger.getTaskEvents(task.id, 100).some((event) => event.eventType === "task.failed"), false);
  release.resolve();
  assert.equal((await first).status, "READY_FOR_HUMAN");
  assert.equal(codex.receivedPrompts.length, 1);
});

function toolCompleter(name: string, args: () => Record<string, unknown>): BrainChatCompleter {
  let calls = 0;
  return async () => {
    calls += 1;
    if (calls === 1) return { finishReason: "tool_calls", message: { role: "assistant", content: null,
      tool_calls: [{ id: "selection-tool", type: "function", function: { name, arguments: JSON.stringify(args()) } }] } };
    return { finishReason: "stop", message: { role: "assistant", content: "Controlled selection result received." } };
  };
}

for (const tool of ["create_and_dispatch_task", "dispatch_worker"]) {
  test(`Brain ${tool} returns actual automatic selection before worker completion`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const entered = deferred();
    const release = deferred();
    const claude = worker("claude-code", async function* () { entered.resolve(); await release.promise;
      yield { type: "completed", summary: "Worker released after Brain response." }; });
    let taskId = "";
    const f = fixture(t, [worker(), claude], {
      configOverrides: { defaultRoutingPolicy: { strategy: "priority", preferredOrder: ["codex", "claude-code"],
        roleBindings: { implement: "claude-code" }, maxFailovers: 0 } },
      brainCompleter: toolCompleter(tool, () => ({ taskId, goal: "Nonblocking routing receipt",
        instruction: "Continue work", workspaceMode: "local-readonly" })),
    });
    const cleanupRelease = f.gate();
    void cleanupRelease.promise.then(() => release.resolve());
    if (tool === "dispatch_worker") taskId = (await f.task()).id;
    const response = await within(f.track(f.runtime.brain.chat("Select automatically and start working.")),
      "Brain waited for worker completion");
    const execution = response.toolExecutions.find((execution) => execution.tool === tool)!;
    assert.equal(execution.ok, true);
    const receipt = execution.result as { taskId: string; driverId: string; requestedDriverId: string;
      selection: { driverId: string; reason: string; explicit: boolean } };
    taskId = receipt.taskId;
    assert.equal(receipt.driverId, "claude-code");
    assert.equal(receipt.requestedDriverId, "auto");
    assert.equal(receipt.selection.driverId, "claude-code");
    assert.equal(receipt.selection.explicit, false);
    assert.match(receipt.selection.reason, /角色绑定/);
    await within(entered.promise, "Selected worker did not start");
    assert.equal(f.runtime.ledger.getTask(taskId)!.status, "RUNNING");
    assert.equal(f.runtime.brain.getActiveWorkers().find((worker) => worker.taskId === taskId)?.driverId, "claude-code");
    const events = f.runtime.ledger.getTaskEvents(taskId, 100);
    assert.equal(events.filter((event) => event.eventType === "routing.selected").length, 1);
    release.resolve();
    await until(() => f.runtime.orchestrator.getActiveTaskIds().length === 0, "Background worker did not finish");
    assert.equal(f.runtime.ledger.getTask(taskId)!.status, "READY_FOR_HUMAN");
  });

  test(`Brain ${tool} returns selection failure without hanging or starting alternatives`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let taskId = "";
    const codex = worker();
    const f = fixture(t, [codex], { brainCompleter: toolCompleter(tool, () => ({ taskId, goal: "Unknown engine",
      driverId: "missing-engine", instruction: "Continue", workspaceMode: "local-readonly" })) });
    if (tool === "dispatch_worker") taskId = (await f.task()).id;
    const response = await within(f.track(f.runtime.brain.chat("Use the specified engine.")), "Failed selection hung Brain");
    const execution = response.toolExecutions.find((execution) => execution.tool === tool)!;
    assert.equal(execution.ok, false);
    const error = execution.result as { taskId: string; code: string };
    taskId = error.taskId;
    assert.equal(error.code, "UNKNOWN_DRIVER");
    assertFailed(f, taskId, "UNKNOWN_DRIVER");
    assert.equal(codex.receivedPrompts.length, 0);
    assert.equal(f.runtime.brain.getActiveWorkers().length, 0);
  });

  test(`Brain ${tool} settles a selection receipt when cancelled before routing`, { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let taskId = "";
    const codex = worker();
    const f = fixture(t, [codex], { brainCompleter: toolCompleter(tool, () => ({ taskId,
      goal: "Cancel before engine selection", instruction: "Continue", workspaceMode: "local-readonly" })) });
    const entered = f.gate();
    const release = f.gate();
    f.runtime.orchestrator.hooks.register({ name: "hold-before-routing", beforeDispatch: async ({ task }) => {
      taskId = task.id;
      entered.resolve();
      await release.promise;
    } });
    if (tool === "dispatch_worker") taskId = (await f.task()).id;
    const chat = f.track(f.runtime.brain.chat("Start the task."));
    await within(entered.promise, "Brain did not reach beforeDispatch");
    await f.runtime.orchestrator.cancelTask(taskId, "User cancelled before selection");
    const result = await within(chat, "Cancellation left the selection receipt unresolved");
    const execution = result.toolExecutions.find((execution) => execution.tool === tool)!;
    assert.equal(execution.ok, false);
    assert.equal(f.runtime.ledger.getTask(taskId)!.status, "STOPPING");
    assert.equal(f.runtime.ledger.getTask(taskId)!.failure, undefined);
    assert.equal(codex.receivedPrompts.length, 0);
    assert.ok(f.runtime.orchestrator.getActiveTaskIds().includes(taskId), "Preparation must retain its lease until it exits");
    await assert.rejects(f.runtime.orchestrator.runTask(taskId), { name: "TaskBusyError" });
    release.resolve();
    await until(() => f.runtime.ledger.getTask(taskId)?.status === "CANCELLED" &&
      f.runtime.brain.getActiveWorkers().length === 0, "Cancelled preparation did not clean up");
    assert.equal(f.runtime.brain.getActiveWorkers().length, 0);
  });
}

test("a retry's verification failure replaces its earlier routing failure", { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const codex = worker();
  const f = fixture(t, [codex], { configOverrides: { autoVerify: true } });
  const task = await f.task("Retry failed routing", "controlled verification");
  await assert.rejects(f.runtime.orchestrator.runTask(task.id, { driverId: "missing-engine" }), DriverSelectionError);
  assert.equal(f.runtime.ledger.getTask(task.id)?.failure?.code, "UNKNOWN_DRIVER");
  f.runtime.workspace.runVerification = async (_path, command) => ({
    command, ok: false, exitCode: 1, durationMs: 1, stdout: "", stderr: "Controlled assertion failed", ranAt: Date.now(),
  });
  const retried = await f.runtime.orchestrator.runTask(task.id, { driverId: "codex" });
  assert.equal(retried.status, "FAILED");
  assert.equal(retried.runs.length, 1);
  assert.equal(retried.runs[0].status, "COMPLETED");
  assert.equal(retried.runs[0].verifiedOk, false);
  assert.equal(retried.failure?.code, "VERIFICATION_FAILED");
  assert.equal(retried.failure?.phase, "verification");
  assert.doesNotMatch(retried.failure!.message, /Unknown driver/);
  assert.equal(f.runtime.ledger.getTaskEvents(task.id, 100).filter((event) => event.eventType === "task.failed").length, 2);
});

test("successful manual verification and no-op workflows preserve an earlier routing failure", { timeout: 10_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, [worker()]);
  const task = await f.task();
  await assert.rejects(f.runtime.orchestrator.runTask(task.id, { driverId: "missing-engine" }));
  const original = f.runtime.ledger.getTask(task.id)!.failure;
  f.runtime.workspace.runVerification = async (_path, command) => ({
    command, ok: true, exitCode: 0, durationMs: 1, stdout: "Passed", stderr: "", ranAt: Date.now(),
  });
  assert.equal((await f.runtime.orchestrator.verify(task.id, "controlled verification")).ok, true);
  await f.runtime.orchestrator.runPipeline(task.id, []);
  await f.runtime.orchestrator.runCrossReview(task.id, { maxRounds: 0 });
  assert.equal(f.runtime.ledger.getTask(task.id)!.status, "FAILED");
  assert.deepEqual(f.runtime.ledger.getTask(task.id)!.failure, original);
  assert.equal(f.runtime.ledger.getTaskEvents(task.id, 100).filter((event) => event.eventType === "task.failed").length, 1);
});
