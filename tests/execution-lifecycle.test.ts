import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentDriver, NormalizedAgentEvent, RouterAction, WorkerRunInput } from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const WIN_TIMEOUT_SCALE = process.platform === "win32" ? 6 : 1;

async function within<T>(promise: Promise<T>, message: string, ms = 4000): Promise<T> {
  const effectiveMs = ms * WIN_TIMEOUT_SCALE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), effectiveMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Unlike MockDriver's normal wrapper, this controlled driver deliberately forwards
// late events after abort. The orchestration layer must fence them itself.
function controlledDriver(
  handler: (input: WorkerRunInput) => AsyncIterable<NormalizedAgentEvent>,
  interrupt?: AgentDriver["interrupt"],
): AgentDriver {
  const mock = new MockDriver({ id: "codex", handler });
  return {
    profile: mock.profile,
    probeHealth: () => mock.probeHealth(),
    startRun: handler,
    interrupt,
  };
}

type RuntimeOptions = NonNullable<Parameters<typeof createKovraRuntime>[0]>;

function fixture(t: TestContext, driver: AgentDriver, options: Partial<RuntimeOptions> = {}) {
  const repoPath = mkdtempSync(join(tmpdir(), "kovra-lifecycle-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Kovra lifecycle test");
  git("config", "user.email", "lifecycle@example.invalid");
  writeFileSync(join(repoPath, "README.md"), "# Lifecycle fixture\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  const runtime = createKovraRuntime({
    ...options,
    repoPath,
    dataDir: join(repoPath, ".kovra"),
    drivers: [driver],
    configOverrides: {
      autoVerify: false,
      ...options.configOverrides,
      brain: {
        enabled: false,
        baseUrl: "http://mock.invalid/v1",
        apiKey: "test-key",
        model: "mock-brain",
        eventBatchWindowMs: 60_000,
        ...options.configOverrides?.brain,
      },
    },
  });
  const releases: Array<() => void> = [];
  const runs: Promise<unknown>[] = [];
  function gate<T = void>() {
    const d = deferred<T>();
    releases.push(() => d.resolve(undefined as T));
    return d;
  }
  function track<T>(promise: Promise<T>): Promise<T> {
    runs.push(promise);
    void promise.catch(() => {});
    return promise;
  }
  t.after(async () => {
    for (const release of releases) release();
    await within(runtime.orchestrator.cancelAll("lifecycle test cleanup"), "Cleanup cancellation did not return", 2000).catch(() => {});
    await within(Promise.allSettled(runs), "Test execution did not release", 5000);
    runtime.close();
    rmSync(repoPath, { recursive: true, force: true });
  });
  return { runtime, repoPath, gate, track, releaseOnCleanup: (release: () => void) => releases.push(release) };
}

function isBusy(error: unknown): boolean {
  return error instanceof Error &&
    (error.name === "TaskBusyError" || /busy|already|active|in progress/i.test(error.message));
}

test("execution lease rejects duplicate runTask and dispatch before async hooks finish", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const driver = controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "Done." };
  });
  const { runtime, repoPath, gate, track } = fixture(t, driver);
  const entered = gate();
  const release = gate();
  let hookCalls = 0;
  runtime.orchestrator.hooks.register({
    name: "hold-before-dispatch",
    beforeDispatch: async () => {
      hookCalls += 1;
      entered.resolve();
      await release.promise;
    },
  });
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Only one execution" });
  const first = track(runtime.orchestrator.runTask(task.id));
  await within(entered.promise, "beforeDispatch was not reached");
  await assert.rejects(runtime.orchestrator.runTask(task.id), isBusy);
  await assert.rejects(runtime.orchestrator.dispatch(task.id, { instruction: "Duplicate" }), isBusy);
  assert.equal(hookCalls, 1);
  assert.equal(starts, 0);
  release.resolve();
  assert.equal((await first).status, "READY_FOR_HUMAN");
  assert.equal(starts, 1);
  assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 1);
});

test("continuation dispatch owns the execution before snapshot and handoff preparation", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const driver = controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "Done." };
  });
  const { runtime, repoPath, gate, track } = fixture(t, driver);
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Continue the same task" });
  await runtime.orchestrator.runTask(task.id);
  const entered = gate();
  const release = gate();
  const capture = runtime.workspace.captureSnapshot.bind(runtime.workspace);
  let captures = 0;
  runtime.workspace.captureSnapshot = async (...args) => {
    captures += 1;
    entered.resolve();
    await release.promise;
    return capture(...args);
  };
  const continuation = track(runtime.orchestrator.dispatch(task.id, { instruction: "Continue" }));
  await within(entered.promise, "Continuation did not prepare its snapshot");
  await assert.rejects(runtime.orchestrator.dispatch(task.id, { instruction: "Duplicate" }), isBusy);
  await assert.rejects(runtime.orchestrator.runTask(task.id), isBusy);
  assert.equal(captures, 1, "A rejected duplicate must not prepare a second continuation");
  release.resolve();
  assert.equal((await continuation).status, "READY_FOR_HUMAN");
  assert.equal(starts, 2);
});

test("cancel keeps an uncooperative worker STOPPING and fences its late completion before restart", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const entered = deferred<WorkerRunInput>();
  const release = deferred();
  let starts = 0;
  const driver = controlledDriver(async function* (input) {
    starts += 1;
    if (starts === 1) {
      entered.resolve(input);
      await release.promise;
    }
    yield { type: "completed", summary: "Late success must not revive a cancelled task." };
  });
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, driver);
  releaseOnCleanup(() => release.resolve());
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Late worker completion" });
  const statusEvents: string[] = [];
  const unsubscribe = runtime.bus.onAll((event) => {
    if (event.taskId === task.id && event.type === "task.status_changed") {
      statusEvents.push(String(event.data.status));
    }
  });
  t.after(unsubscribe);
  const first = track(runtime.orchestrator.runTask(task.id));
  const input = await within(entered.promise, "Worker did not start");
  try {
    const cancelled = await within(runtime.orchestrator.cancelTask(task.id), "Cancel waited for the worker to exit");
    assert.equal(input.signal.aborted, true);
    assert.equal(cancelled.status, "STOPPING");
    assert.ok(runtime.orchestrator.getActiveTaskIds().includes(task.id));
    await assert.rejects(runtime.orchestrator.runTask(task.id), isBusy);
    await assert.rejects(runtime.orchestrator.dispatch(task.id), isBusy);
    const cancelEventIndex = statusEvents.length;
    release.resolve();
    const stopped = await first;
    assert.equal(stopped.status, "CANCELLED");
    assert.equal(stopped.runs[0].status, "INTERRUPTED");
    assert.equal(statusEvents.slice(cancelEventIndex).includes("READY_FOR_HUMAN"), false);
    assert.equal(runtime.orchestrator.getActiveTaskIds().includes(task.id), false);
    const restarted = await runtime.orchestrator.runTask(task.id);
    assert.equal(restarted.status, "READY_FOR_HUMAN");
    assert.equal(restarted.runs.length, 2);
    assert.equal(restarted.runs[0].status, "INTERRUPTED");
    assert.equal(restarted.runs[1].status, "COMPLETED");
  } finally {
    release.resolve();
  }
});

test("cancelling lazy worktree preparation prevents the first worker from starting", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "Must not start." };
  }));
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Lazy workspace" });
  runtime.ledger.updateTaskState(task.id, { worktreePath: "" });
  const entered = gate();
  const release = gate();
  runtime.workspace.prepareWorktree = async () => {
    entered.resolve();
    await release.promise;
    return { worktreePath: task.worktreePath, branchName: task.branchName, isGitRepo: true };
  };
  const run = track(runtime.orchestrator.runTask(task.id));
  await within(entered.promise, "Lazy prepare did not start");
  await assert.rejects(runtime.orchestrator.runTask(task.id), isBusy);
  await runtime.orchestrator.cancelTask(task.id);
  release.resolve();
  assert.equal((await run).status, "CANCELLED");
  assert.equal(starts, 0);
  assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 0);
});

test("cancelling a task waiting for the local write lock never starts its worker", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const entered = deferred();
  const release = deferred();
  let starts = 0;
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    entered.resolve();
    await release.promise;
    yield { type: "completed", summary: "Done." };
  }));
  releaseOnCleanup(() => release.resolve());
  const first = await runtime.orchestrator.createTask({ repoPath, goal: "Holds local lock", workspaceMode: "local-inplace" });
  const second = await runtime.orchestrator.createTask({ repoPath, goal: "Waits for local lock", workspaceMode: "local-inplace" });
  const firstRun = track(runtime.orchestrator.runTask(first.id));
  await within(entered.promise, "First local worker did not start");
  const queued = track(runtime.orchestrator.runTask(second.id));
  try {
    await runtime.orchestrator.cancelTask(second.id);
    release.resolve();
    assert.equal((await firstRun).status, "READY_FOR_HUMAN");
    assert.equal((await queued).status, "CANCELLED");
    assert.equal(starts, 1);
    assert.equal(runtime.ledger.getTask(second.id)!.runs.length, 0);
  } finally {
    release.resolve();
  }
});

test("verification shares cancellation and cannot trigger a fix retry after cancellation", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "Ready to verify." };
  }), { configOverrides: { autoVerify: true } });
  const entered = gate<AbortSignal | undefined>();
  const release = gate();
  let verifications = 0;
  runtime.workspace.runVerification = async (_path, command, _timeout, _env, signal?: AbortSignal) => {
    verifications += 1;
    entered.resolve(signal);
    await release.promise;
    return { command, ok: false, exitCode: 1, durationMs: 1, stdout: "", stderr: "Controlled verification failure", ranAt: Date.now() };
  };
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Cancel verification", verifyCommand: "controlled-check" });
  const run = track(runtime.orchestrator.runTask(task.id));
  const signal = await within(entered.promise, "Verification did not begin");
  assert.equal(runtime.ledger.getTask(task.id)!.status, "VERIFYING");
  await runtime.orchestrator.cancelTask(task.id);
  assert.ok(signal, "The verification adapter must receive the execution's AbortSignal");
  assert.equal(signal.aborted, true);
  assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
  await assert.rejects(runtime.orchestrator.dispatch(task.id), isBusy);
  release.resolve();
  assert.equal((await run).status, "CANCELLED");
  assert.equal(starts, 1);
  assert.equal(verifications, 1);
});

test("cancellation during an afterRun hook cannot start automatic verification", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
    yield { type: "completed", summary: "Worker finished before cancellation." };
  }), { configOverrides: { autoVerify: true } });
  const entered = gate();
  const release = gate();
  runtime.orchestrator.hooks.register({
    name: "hold-after-run",
    afterRun: async () => {
      entered.resolve();
      await release.promise;
    },
  });
  let verifications = 0;
  const verify = runtime.workspace.runVerification.bind(runtime.workspace);
  runtime.workspace.runVerification = async (...args) => {
    verifications += 1;
    return verify(...args);
  };
  const task = await runtime.orchestrator.createTask({
    repoPath,
    goal: "Cancel between worker and verification",
    verifyCommand: "node -e \"console.log('verified')\"",
  });
  const run = track(runtime.orchestrator.runTask(task.id));
  await within(entered.promise, "afterRun hook was not reached");
  await runtime.orchestrator.cancelTask(task.id);
  assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
  release.resolve();
  assert.equal((await run).status, "CANCELLED");
  assert.equal(verifications, 0);
});

test("cancellation while a failover handoff compiles prevents replacement dispatch", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    yield { type: "quota_error", rawMessage: "Controlled usage limit reached" };
  }));
  const entered = gate();
  const release = gate();
  const compile = runtime.orchestrator.handoffCompiler.compile.bind(runtime.orchestrator.handoffCompiler);
  runtime.orchestrator.handoffCompiler.compile = async (...args) => {
    entered.resolve();
    await release.promise;
    return compile(...args);
  };
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Cancel before replacement worker" });
  const run = track(runtime.orchestrator.runTask(task.id));
  await within(entered.promise, "Failover did not reach handoff compilation");
  await runtime.orchestrator.cancelTask(task.id);
  assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
  release.resolve();
  assert.equal((await run).status, "CANCELLED");
  assert.equal(starts, 1);
});

test("direct HTTP cancellation bypasses a blocked Brain turn without pretending the worker exited", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const workerEntered = deferred<WorkerRunInput>();
  const workerRelease = deferred();
  const brainEntered = deferred();
  const brainRelease = deferred();
  let brainFinished = false;
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* (input) {
    workerEntered.resolve(input);
    await workerRelease.promise;
    yield { type: "completed", summary: "Delayed worker." };
  }), {
    brainCompleter: async () => {
      brainEntered.resolve();
      await brainRelease.promise;
      brainFinished = true;
      return { finishReason: "stop", model: "controlled", message: { role: "assistant", content: "Old Brain turn finished." } };
    },
  });
  releaseOnCleanup(() => workerRelease.resolve());
  releaseOnCleanup(() => brainRelease.resolve());
  const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
  const { url } = await server.start();
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Stop independently of Brain" });
  const run = track(runtime.orchestrator.runTask(task.id));
  const input = await within(workerEntered.promise, "Worker did not start");
  const chat = track(runtime.brain.chat("Hold this Brain turn."));
  await within(brainEntered.promise, "Brain turn did not begin");
  try {
    const response = await within(fetch(`${url}/tasks/${task.id}/cancel`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Direct stop while Brain is blocked" }),
    }), "Cancel HTTP request was blocked behind Brain");
    assert.ok(response.status === 200 || response.status === 202);
    const body = await response.json() as { task: { status: string } };
    assert.equal(body.task.status, "STOPPING");
    assert.equal(input.signal.aborted, true);
    assert.equal(brainFinished, false);
  } finally {
    brainRelease.resolve();
    workerRelease.resolve();
    await Promise.allSettled([chat, run]);
    await server.stop();
  }
  assert.equal(runtime.ledger.getTask(task.id)!.status, "CANCELLED");
});

test("cancelAll still signals every task when a driver interrupt rejects", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const inputs = new Map<string, WorkerRunInput>();
  const entered = deferred();
  const release = deferred();
  const interrupts = new Set<string>();
  const driver = controlledDriver(async function* (input) {
    inputs.set(input.taskId, input);
    if (inputs.size === 2) entered.resolve();
    await release.promise;
    yield { type: "completed", summary: "Late result." };
  }, async (runId) => {
    interrupts.add(runId);
    throw new Error("Synthetic interrupt transport failure");
  });
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, driver);
  releaseOnCleanup(() => release.resolve());
  const tasks = await Promise.all(["First", "Second"].map((goal) => runtime.orchestrator.createTask({ repoPath, goal })));
  const runs = tasks.map((task) => track(runtime.orchestrator.runTask(task.id)));
  await within(entered.promise, "Both workers did not start");
  try {
    const cancelled = await within(runtime.orchestrator.cancelAll("Stop both"), "cancelAll waited for a delayed worker");
    for (const task of tasks) {
      assert.ok(cancelled.includes(task.id));
      assert.equal(inputs.get(task.id)!.signal.aborted, true);
      assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
    }
    assert.equal(interrupts.size, 2, "An interrupt failure must not skip the other task");
    release.resolve();
    for (const task of await Promise.all(runs)) assert.equal(task.status, "CANCELLED");
  } finally {
    release.resolve();
  }
});

test("parent cancellation reaches all DAG children even if the first interrupt fails", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const inputs = new Map<string, WorkerRunInput>();
  const entered = deferred();
  const release = deferred();
  const driver = controlledDriver(async function* (input) {
    inputs.set(input.taskId, input);
    if (inputs.size === 2) entered.resolve();
    await release.promise;
    yield { type: "completed", summary: "Late DAG child result." };
  }, async () => { throw new Error("Synthetic DAG child interrupt failure"); });
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, driver);
  releaseOnCleanup(() => release.resolve());
  const dag = await runtime.orchestrator.createTaskDag({
    repoPath,
    goal: "Cancel every child",
    nodes: [{ key: "a", goal: "Child A" }, { key: "b", goal: "Child B" }],
  });
  const runs = dag.children.map((task) => track(runtime.orchestrator.runTask(task.id)));
  await within(entered.promise, "Both DAG children did not begin");
  try {
    await within(runtime.orchestrator.cancelTask(dag.parentTask.id), "Parent cancellation did not return");
    for (const child of dag.children) {
      assert.equal(inputs.get(child.id)!.signal.aborted, true);
      assert.equal(runtime.ledger.getTask(child.id)!.status, "STOPPING");
    }
    release.resolve();
    for (const task of await Promise.all(runs)) assert.equal(task.status, "CANCELLED");
    assert.equal(runtime.ledger.getTask(dag.parentTask.id)!.status, "CANCELLED");
  } finally {
    release.resolve();
  }
});

test("cancelling runTaskDag while lazy preparation is blocked never starts the child", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let starts = 0;
  const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "This child must not start." };
  }));
  const dag = await runtime.orchestrator.createTaskDag({
    repoPath,
    goal: "Cancel the DAG during lazy child preparation",
    nodes: [{ key: "first", goal: "Child has not started" }],
  });
  const entered = gate();
  const release = gate();
  const parentStopped = gate();
  const unsubscribe = runtime.bus.onAll((event) => {
    if (event.taskId === dag.parentTask.id && event.type === "task.status_changed" && event.data.status === "CANCELLED") {
      parentStopped.resolve();
    }
  });
  t.after(unsubscribe);
  const prepare = runtime.workspace.prepareWorktree.bind(runtime.workspace);
  runtime.workspace.prepareWorktree = async (...args) => {
    if (args[1] === dag.children[0].id) {
      entered.resolve();
      await release.promise;
    }
    return prepare(...args);
  };
  const execution = track(runtime.orchestrator.runTaskDag(dag.parentTask.id));
  await within(entered.promise, "The DAG did not enter lazy preparation");
  await within(runtime.orchestrator.cancelTask(dag.parentTask.id), "Parent cancel waited for lazy preparation");
  assert.equal(runtime.ledger.getTask(dag.parentTask.id)!.status, "STOPPING");
  release.resolve();
  const result = await execution;
  assert.equal(result.ok, false);
  assert.equal(starts, 0);
  assert.equal(runtime.ledger.getTask(dag.children[0].id)!.runs.length, 0);
  assert.equal(runtime.ledger.getTask(dag.children[0].id)!.status, "CANCELLED");
  await within(parentStopped.promise, "The drained DAG never confirmed cancellation");
  assert.equal(runtime.ledger.getTask(dag.parentTask.id)!.status, "CANCELLED");
});

test("cancelling the first pipeline stage prevents all later stages", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const entered = deferred<WorkerRunInput>();
  const release = deferred();
  let starts = 0;
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* (input) {
    starts += 1;
    entered.resolve(input);
    await release.promise;
    yield { type: "completed", summary: "Delayed first stage." };
  }));
  releaseOnCleanup(() => release.resolve());
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Cancel a multi-stage pipeline" });
  const pipeline = track(runtime.orchestrator.runPipeline(task.id, [
    { name: "implement", role: "implement", driverId: "codex" },
    { name: "review", role: "review", driverId: "codex" },
  ]));
  const input = await within(entered.promise, "The first pipeline stage did not start");
  await runtime.orchestrator.cancelTask(task.id);
  assert.equal(input.signal.aborted, true);
  assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
  release.resolve();
  assert.equal((await pipeline).status, "CANCELLED");
  assert.equal(starts, 1);
  assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 1);
});

for (const actionName of ["dispatch", "finish"] as const) {
  test(`Router rejects a late ${actionName} decision after cancellation`, { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let starts = 0;
    const { runtime, repoPath, gate, track } = fixture(t, controlledDriver(async function* () {
      starts += 1;
      yield { type: "completed", summary: "A stale Router must not launch this worker." };
    }));
    const entered = gate();
    const release = gate();
    const task = await runtime.orchestrator.createTask({ repoPath, goal: "Cancel while Router decides" });
    const action: RouterAction = actionName === "dispatch"
      ? { action: "dispatch", driverId: "codex", instruction: "This decision is stale", reason: "controlled decision" }
      : { action: "finish", summary: "This finish decision is stale", reason: "controlled decision" };
    const router = track(runtime.superRouter.runAutonomous(task.id, {
      maxSteps: 1,
      decider: async () => {
        entered.resolve();
        await release.promise;
        return action;
      },
    }));
    await within(entered.promise, "Router did not enter the controlled decider");
    await runtime.orchestrator.cancelTask(task.id);
    release.resolve();
    const result = await router;
    assert.equal(result.task.status, "CANCELLED");
    assert.equal(runtime.ledger.getTask(task.id)!.status, "CANCELLED");
    assert.equal(starts, 0);
    assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 0);
    assert.equal(result.actions.length, 0, "A stale decision must not be recorded as an accepted action");
  });
}

test("repeated cancel cannot confirm an ownerless persisted STOPPING task has exited", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const { runtime, repoPath } = fixture(t, controlledDriver(async function* () {
    yield { type: "completed", summary: "Must not launch while termination is unconfirmed." };
  }));
  const task = await runtime.orchestrator.createTask({ repoPath, goal: "Unconfirmed stop from an earlier runtime" });
  runtime.ledger.updateTaskState(task.id, { status: "STOPPING" });
  assert.equal(runtime.orchestrator.getActiveTaskIds().includes(task.id), false);
  assert.equal((await runtime.orchestrator.cancelTask(task.id, "Retry stop")).status, "STOPPING");
  assert.equal((await runtime.orchestrator.cancelTask(task.id, "Retry stop again")).status, "STOPPING");
  assert.equal(runtime.ledger.getTask(task.id)!.status, "STOPPING");
  await assert.rejects(runtime.orchestrator.runTask(task.id), isBusy);
  assert.equal(runtime.ledger.getTaskEvents(task.id, 100).some((event) => event.eventType === "task.cancelled"), false);
});

for (const cancelWhileWaiting of [false, true]) {
  test(cancelWhileWaiting
    ? "explicit cancel during a pending handoff prevents its replacement worker"
    : "a running-task handoff waits for the old execution to exit before replacement", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const entered = deferred<WorkerRunInput>();
    const interrupted = deferred();
    const release = deferred();
    let starts = 0;
    const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* (input) {
      starts += 1;
      if (starts === 1) {
        input.signal.addEventListener("abort", () => interrupted.resolve(), { once: true });
        entered.resolve(input);
        await release.promise;
      }
      yield { type: "completed", summary: "Controlled handoff worker." };
    }));
    releaseOnCleanup(() => release.resolve());
    const task = await runtime.orchestrator.createTask({ repoPath, goal: "Transfer execution ownership safely" });
    const first = track(runtime.orchestrator.runTask(task.id));
    await within(entered.promise, "The original worker did not begin");
    const handoff = track(runtime.orchestrator.handoffTask(task.id, {
      toDriver: "codex",
      nextStepInstruction: "Continue only after the original worker has exited.",
    }));
    await within(interrupted.promise, "Handoff did not interrupt the original execution");
    assert.equal(starts, 1, "Replacement must not overlap the original worker");
    await assert.rejects(runtime.orchestrator.dispatch(task.id), isBusy);
    if (cancelWhileWaiting) await runtime.orchestrator.cancelTask(task.id, "User cancelled the pending handoff");
    release.resolve();
    const results = await Promise.allSettled([first, handoff]);
    if (cancelWhileWaiting) {
      assert.equal(starts, 1);
      assert.equal(runtime.ledger.getTask(task.id)!.status, "CANCELLED");
      const handoffResult = results[1];
      if (handoffResult.status === "rejected") {
        assert.match(String(handoffResult.reason), /cancel|stop|no longer current/i);
      }
    } else {
      assert.equal(results[1].status, "fulfilled", "A valid running-task handoff must succeed");
      assert.equal(starts, 2);
      const finished = runtime.ledger.getTask(task.id)!;
      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(finished.runs.length, 2);
      assert.equal(finished.runs[0].status, "INTERRUPTED");
      assert.equal(finished.runs[1].status, "COMPLETED");
    }
  });
}

test("a Brain tool decision returned after UI cancellation cannot revive the cancelled task", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const brainEntered = deferred();
  const brainRelease = deferred();
  let taskId = "";
  let completerCalls = 0;
  let starts = 0;
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    yield { type: "completed", summary: "This stale dispatch must be refused." };
  }), {
    brainCompleter: async () => {
      completerCalls += 1;
      if (completerCalls === 1) {
        brainEntered.resolve();
        await brainRelease.promise;
        return {
          finishReason: "tool_calls",
          model: "controlled",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "stale-dispatch",
              type: "function",
              function: { name: "dispatch_worker", arguments: JSON.stringify({ taskId, instruction: "Old decision" }) },
            }],
          },
        };
      }
      return { finishReason: "stop", model: "controlled", message: { role: "assistant", content: "The task was stopped." } };
    },
  });
  releaseOnCleanup(() => brainRelease.resolve());
  const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
  const { url } = await server.start();
  try {
    const task = await runtime.orchestrator.createTask({ repoPath, goal: "Reject an obsolete Brain dispatch" });
    taskId = task.id;
    const chat = track(runtime.brain.chat("Continue the task after thinking."));
    await within(brainEntered.promise, "The old Brain turn did not begin");
    const response = await fetch(`${url}/tasks/${task.id}/cancel`, { method: "POST", body: "{}" });
    assert.ok(response.status === 200 || response.status === 202);
    await response.json();
    brainRelease.resolve();
    const result = await chat;
    const staleDispatch = result.toolExecutions.find((execution) => execution.tool === "dispatch_worker");
    assert.ok(staleDispatch, "The controlled completer returned a dispatch tool call");
    assert.equal(staleDispatch.ok, false);
    assert.equal(starts, 0);
    assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 0);
    assert.equal(runtime.ledger.getTask(task.id)!.status, "CANCELLED");
  } finally {
    brainRelease.resolve();
    await server.stop();
  }
});

test("asynchronous HTTP dispatch rejects a busy task instead of acknowledging a second writer", { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const entered = deferred();
  const release = deferred();
  let starts = 0;
  const { runtime, repoPath, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* () {
    starts += 1;
    entered.resolve();
    await release.promise;
    yield { type: "completed", summary: "Done." };
  }));
  releaseOnCleanup(() => release.resolve());
  const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
  const { url } = await server.start();
  try {
    const task = await runtime.orchestrator.createTask({ repoPath, goal: "Reject duplicate HTTP dispatch" });
    const execution = track(runtime.orchestrator.runTask(task.id));
    await within(entered.promise, "Worker did not start");
    const response = await fetch(`${url}/tasks/${task.id}/dispatch`, {
      method: "POST", body: JSON.stringify({ instruction: "Duplicate", async: true }),
    });
    assert.equal(response.status, 409);
    assert.equal(starts, 1);
    assert.equal(runtime.ledger.getTask(task.id)!.runs.length, 1);
    release.resolve();
    await execution;
  } finally {
    release.resolve();
    await server.stop();
  }
});

for (const phase of ["old-brain-turn", "new-task-created"] as const) {
  test(`stop fences create-and-dispatch at ${phase}`, { timeout: 15_000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const entered = deferred();
    const release = deferred();
    let calls = 0;
    let starts = 0;
    const { runtime, track, releaseOnCleanup } = fixture(t, controlledDriver(async function* () {
      starts += 1;
      yield { type: "completed", summary: "This obsolete action must not execute." };
    }), {
      brainCompleter: async () => {
        if (calls++ === 0) {
          entered.resolve();
          if (phase === "old-brain-turn") await release.promise;
          return { finishReason: "tool_calls", message: { role: "assistant", content: null,
            tool_calls: [{ id: "create-after-stop", type: "function", function: {
              name: "create_and_dispatch_task", arguments: JSON.stringify({ goal: "Obsolete creation", workspaceMode: "isolated" }),
            } }],
          } };
        }
        return { finishReason: "stop", message: { role: "assistant", content: "Stopped." } };
      },
    });
    releaseOnCleanup(() => release.resolve());
    const unsubscribe = runtime.bus.onAll((event) => {
      if (phase === "new-task-created" && event.type === "task.created" && event.taskId) {
        track(runtime.orchestrator.cancelTask(event.taskId, "Cancelled immediately on creation"));
      }
    });
    t.after(unsubscribe);
    const chat = track(runtime.brain.chat("Create and run this task."));
    await within(entered.promise, "Brain turn did not start");
    if (phase === "old-brain-turn") await runtime.orchestrator.cancelAll("Stop all before an old model response");
    release.resolve();
    const result = await chat;
    const creation = result.toolExecutions.find((execution) => execution.tool === "create_and_dispatch_task");
    assert.equal(creation?.ok, false);
    assert.equal(starts, 0);
    const tasks = runtime.ledger.listTasks(10);
    assert.equal(tasks.length, phase === "old-brain-turn" ? 0 : 1);
    for (const task of tasks) {
      assert.equal(task.status, "CANCELLED");
      assert.equal(task.runs.length, 0);
    }
  });
}
