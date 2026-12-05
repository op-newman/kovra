import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  CreateTaskDagInput,
  BrainChatCompleter,
  DagExecutionResult,
  DagSnapshot,
  KovraSystemEvent,
  NormalizedAgentEvent,
  TaskLedger,
  VerificationResult,
  WorkerRunInput,
} from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

interface Gate { promise: Promise<void>; resolve: () => void }
interface Start { taskId: string; key: string; role: string; prompt: string; at: number; endedAt?: number }
interface Fixture {
  runtime: ReturnType<typeof createKovraRuntime>;
  repoPath: string;
  starts: Start[];
  events: KovraSystemEvent[];
  verifications: VerificationResult[];
  gate(): Gate;
  track<T>(promise: Promise<T>): Promise<T>;
  dag(nodes: CreateTaskDagInput["nodes"], options?: Partial<CreateTaskDagInput>): Promise<DagSnapshot>;
  run(parentId: string): Promise<DagExecutionResult>;
  server(): Promise<string>;
}

function deferred(): Gate {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const WIN_TIMEOUT_SCALE = process.platform === "win32" ? 8 : 1;

async function within<T>(promise: Promise<T>, message: string, ms = 6000): Promise<T> {
  const effectiveMs = ms * WIN_TIMEOUT_SCALE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), effectiveMs);
    })]);
  } finally { clearTimeout(timer); }
}

async function until(predicate: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 6000 * WIN_TIMEOUT_SCALE;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function hasMergeHead(cwd: string): boolean {
  try { return Boolean(git(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD")); }
  catch { return false; }
}

function isBusy(error: unknown): boolean {
  return error instanceof Error && (error.name === "TaskBusyError" || /already|busy|active.*DAG/i.test(error.message));
}

function fixture(
  t: TestContext,
  handler: (input: WorkerRunInput, task: TaskLedger) => AsyncIterable<NormalizedAgentEvent>,
  options: { autoVerify?: boolean; files?: Record<string, string>; brainCompleter?: BrainChatCompleter } = {},
): Fixture {
  const repoPath = mkdtempSync(join(tmpdir(), "kovra-dag-lifecycle-"));
  git(repoPath, "init", "-b", "main");
  git(repoPath, "config", "core.autocrlf", "false");
  git(repoPath, "config", "user.name", "DAG lifecycle test");
  git(repoPath, "config", "user.email", "dag-lifecycle@example.invalid");
  writeFileSync(join(repoPath, ".gitignore"), ".kovra/\n");
  writeFileSync(join(repoPath, "README.md"), "# DAG lifecycle fixture\n");
  for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(join(repoPath, name), text);
  git(repoPath, "add", ".");
  git(repoPath, "commit", "-m", "fixture");

  const starts: Start[] = [];
  const events: KovraSystemEvent[] = [];
  const verifications: VerificationResult[] = [];
  const releases: Array<() => void> = [];
  const pending: Promise<unknown>[] = [];
  const servers: KovraDaemonServer[] = [];
  let active = 0;
  const driver = new MockDriver({ id: "codex", handler: async function* (input) {
    const task = runtime.ledger.getTask(input.taskId)!;
    const started: Start = { taskId: input.taskId, key: task.dagKey ?? "PARENT", role: input.role,
      prompt: input.prompt, at: Date.now() };
    starts.push(started);
    active += 1;
    try { yield* handler(input, task); }
    finally { active -= 1; started.endedAt = Date.now(); }
  } });
  const runtime = createKovraRuntime({ repoPath, dataDir: join(repoPath, ".kovra"), drivers: [driver],
    brainCompleter: options.brainCompleter,
    configOverrides: {
      autoVerify: options.autoVerify ?? true,
      permissionMode: "workspace-write",
      defaultRoutingPolicy: { strategy: "priority", preferredOrder: ["codex"],
        roleBindings: { implement: "codex", fix: "codex" }, maxFailovers: 0, defaultCooldownSec: 0 },
      watchdog: { stallTimeoutMs: 15000, loopThreshold: 5, defaultCooldownSec: 0 },
      brain: { enabled: false, baseUrl: "http://unused.invalid/v1", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
      notifications: { enabled: false },
    },
  });
  runtime.brain.enqueueExternalEvent = () => {};
  runtime.bus.onAll((event) => { if (event.type !== "run.event") events.push(event); });
  const runVerification = runtime.workspace.runVerification.bind(runtime.workspace);
  runtime.workspace.runVerification = async (...args) => {
    const result = await runVerification(...args);
    verifications.push(result);
    return result;
  };
  const f: Fixture = {
    runtime, repoPath, starts, events, verifications,
    gate() { const gate = deferred(); releases.push(gate.resolve); return gate; },
    track<T>(promise: Promise<T>): Promise<T> { pending.push(promise); void promise.catch(() => {}); return promise; },
    dag(nodes, overrides = {}) {
      return runtime.orchestrator.createTaskDag({ repoPath, goal: "DAG lifecycle regression", maxParallel: 2, nodes, ...overrides });
    },
    run(parentId) { return f.track(runtime.orchestrator.runTaskDag(parentId)); },
    async server() {
      const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
      servers.push(server);
      return (await server.start()).url;
    },
  };
  t.after(async () => {
    const cancellation = runtime.orchestrator.cancelAll("DAG lifecycle cleanup");
    for (const release of releases) release();
    await within(cancellation, "Cleanup cancellation did not return");
    await within(Promise.allSettled(pending), "Owned DAG execution did not drain during cleanup", 10000);
    await until(() => runtime.orchestrator.getActiveTaskIds().length === 0 && active === 0, "DAG test leaked an execution");
    for (const server of servers) await server.stop();
    for (const task of runtime.ledger.listTasks(1000)) {
      if (task.worktreePath && existsSync(task.worktreePath)) await runtime.workspace.abortMergeInWorktree(task.worktreePath);
    }
    runtime.close();
    rmSync(repoPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return f;
}

const verificationScript = `import { existsSync } from "node:fs";
if (!existsSync("fixed.txt")) { console.error("integration invariant missing"); process.exit(1); }
console.log("integration verified");\n`;

test("DAG final verification remains mandatory when worker autoVerify is disabled", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    if (input.role !== "fix") writeFileSync(join(input.worktreePath, "part.txt"), "part");
    yield { type: "completed", summary: "Worker reported completion without fixing the invariant." };
  }, { autoVerify: false, files: { "verify.mjs": verificationScript } });
  const dag = await f.dag([{ key: "part", goal: "Create part.txt" }], { verifyCommand: "node verify.mjs" });
  const result = await within(f.run(dag.parentTask.id), "DAG final gate never settled");
  assert.equal(result.ok, false, "A completion claim cannot replace the explicit parent verification gate");
  assert.notEqual(result.parentTask.status, "READY_FOR_HUMAN");
  assert.equal(f.events.some((event) => event.type === "dag.completed"), false);
  assert.ok(f.verifications.length >= 2, "Recheck the explicit gate after the repair attempt");
  assert.equal(f.verifications.at(-1)!.ok, false);
  assert.throws(() => execFileSync(process.execPath, ["verify.mjs"], { cwd: result.parentTask.worktreePath, stdio: "pipe" }));
});

test("dag.completed carries the final passing verification after a real integration repair", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, input.role === "fix" ? "fixed.txt" : "part.txt"), "done");
    yield { type: "completed", summary: "Completed the requested change." };
  }, { files: { "verify.mjs": verificationScript } });
  const dag = await f.dag([{ key: "part", goal: "Create part.txt" }], { verifyCommand: "node verify.mjs" });
  const result = await within(f.run(dag.parentTask.id), "Repaired DAG did not finish");
  assert.equal(result.ok, true);
  assert.equal(result.parentTask.status, "READY_FOR_HUMAN");
  assert.equal(f.verifications[0].ok, false);
  assert.equal(f.verifications.at(-1)!.ok, true);
  execFileSync(process.execPath, ["verify.mjs"], { cwd: result.parentTask.worktreePath, stdio: "pipe" });
  const completed = f.events.findLast((event) => event.type === "dag.completed");
  assert.ok(completed);
  const verification = completed.data.verification as { ok: boolean; exitCode: number };
  assert.equal(verification.ok, true);
  assert.equal(verification.exitCode, 0);
});

for (const action of ["runTask", "dispatch", "handoff", "verify", "alias-run", "alias-verify"] as const) {
  test(`active DAG rejects external ${action} writes without changing parent or child state`, { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let entered: Gate;
    let release: Gate;
    const f = fixture(t, async function* (input, task) {
      if (task.dagKey) { entered.resolve(); await release.promise; }
      writeFileSync(join(input.worktreePath, (task.dagKey ?? "external-parent") + ".txt"), "done");
      yield { type: "completed", summary: "Finished." };
    });
    entered = f.gate(); release = f.gate();
    const dag = await f.dag([{ key: "child", goal: "Create child.txt after the gate opens" }]);
    const alias = action.startsWith("alias")
      ? await f.runtime.orchestrator.createTask({ repoPath: f.repoPath, goal: "Alias of an active integration workspace",
          reuseWorkspaceFromTaskId: dag.parentTask.id, workspaceMode: "isolated" })
      : undefined;
    const running = f.run(dag.parentTask.id);
    await within(entered.promise, "Child worker did not start");
    const parentBefore = f.runtime.ledger.getTask(dag.parentTask.id)!;
    const childBefore = f.runtime.ledger.getTask(dag.children[0].id)!;
    const verifyCommand = 'node -e "require(\'node:fs\').writeFileSync(\'unexpected-verify.txt\',\'bad\')"';
    const attempt = action === "runTask" ? f.runtime.orchestrator.runTask(parentBefore.id)
      : action === "dispatch" ? f.runtime.orchestrator.dispatch(parentBefore.id, { instruction: "Unexpected external write" })
      : action === "handoff" ? f.runtime.orchestrator.handoffTask(parentBefore.id, { toDriver: "codex", resumeImmediately: true })
      : action === "verify" ? f.runtime.orchestrator.verify(parentBefore.id, verifyCommand)
      : action === "alias-run" ? f.runtime.orchestrator.runTask(alias!.id)
      : f.runtime.orchestrator.verify(alias!.id, verifyCommand);
    await assert.rejects(f.track<unknown>(attempt), isBusy);
    assert.equal(f.runtime.ledger.getTask(parentBefore.id)!.status, parentBefore.status);
    assert.equal(f.runtime.ledger.getTask(childBefore.id)!.status, childBefore.status);
    assert.equal(f.starts.filter((start) => start.key === "PARENT").length, 0);
    assert.equal(existsSync(join(parentBefore.worktreePath, "unexpected-verify.txt")), false);
    assert.equal(f.runtime.ledger.getTaskEvents(parentBefore.id, 100).some((event) => event.eventType === "task.failed"), false);
    if (alias) assert.equal(f.runtime.ledger.getTask(alias.id)!.status, "PENDING");
    release.resolve();
    assert.equal((await within(running, "DAG could not continue after rejected external action")).ok, true);
  });
}

function conflictFixture(
  t: TestContext,
  fix: (input: WorkerRunInput) => AsyncIterable<NormalizedAgentEvent>,
): Fixture {
  let roots: Gate;
  let rootsEntered = 0;
  const f = fixture(t, async function* (input, task) {
    if (input.role === "fix") { yield* fix(input); return; }
    rootsEntered += 1;
    if (rootsEntered === 2) roots.resolve();
    await roots.promise;
    if (task.dagKey === "beta") await new Promise((resolve) => setTimeout(resolve, 40));
    writeFileSync(join(input.worktreePath, "shared.mjs"), `export const FEATURES=["base","${task.dagKey}"];\n`);
    yield { type: "completed", summary: `Added ${task.dagKey}.` };
  }, { files: { "shared.mjs": 'export const FEATURES=["base"];\n' } });
  roots = f.gate();
  return f;
}

const conflictingNodes = [
  { key: "alpha", goal: "Add alpha to shared.mjs" },
  { key: "beta", goal: "Add beta to shared.mjs" },
];

function assertActualConflict(input: WorkerRunInput): void {
  const text = readFileSync(join(input.worktreePath, "shared.mjs"), "utf8");
  assert.match(text, /<<<<<<< HEAD/);
  assert.match(text, />>>>>>>/);
  assert.equal(hasMergeHead(input.worktreePath), true);
}

function resolveBoth(input: WorkerRunInput): void {
  writeFileSync(join(input.worktreePath, "shared.mjs"), 'export const FEATURES=["base","alpha","beta"];\n');
}

test("scheduler conflict fix remains permitted while external parent work is blocked", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = conflictFixture(t, async function* (input) {
    assertActualConflict(input);
    resolveBoth(input);
    yield { type: "completed", summary: "Preserved alpha and beta." };
  });
  const dag = await f.dag(conflictingNodes);
  const result = await within(f.run(dag.parentTask.id), "Internal conflict repair was blocked");
  assert.equal(result.ok, true);
  assert.equal(result.integratedCount, 2);
  assert.equal(f.events.some((event) => event.type === "dag.conflict_resolved"), true);
  assert.equal(f.starts.filter((start) => start.key === "PARENT" && start.role === "fix").length, 1);
  assert.equal(hasMergeHead(result.parentTask.worktreePath), false);
  const text = readFileSync(join(result.parentTask.worktreePath, "shared.mjs"), "utf8");
  assert.match(text, /alpha/);
  assert.match(text, /beta/);
  assert.doesNotMatch(text, /<<<<<<<|=======|>>>>>>>/);
});

test("a throwing conflict resolver aborts MERGE_HEAD and escalates once", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = conflictFixture(t, async function* (input) {
    assertActualConflict(input);
    throw new Error("Injected conflict resolver exception");
  });
  const dag = await f.dag(conflictingNodes);
  const result = await within(f.run(dag.parentTask.id), "Throwing conflict resolver did not settle");
  const parent = f.runtime.ledger.getTask(dag.parentTask.id)!;
  assert.equal(result.ok, false);
  assert.equal(hasMergeHead(parent.worktreePath), false, "A thrown fix must clean the same merge state as a failed fix result");
  assert.doesNotMatch(readFileSync(join(parent.worktreePath, "shared.mjs"), "utf8"), /<<<<<<<|=======|>>>>>>>/);
  assert.equal(parent.status, "WAITING_APPROVAL");
  assert.equal(parent.escalations.filter((entry) => entry.status === "OPEN").length, 1);
  assert.equal(f.events.some((event) => event.type === "dag.completed"), false);
});

async function expectCancelled(f: Fixture, parentId: string, running: Promise<DagExecutionResult>, eventOffset: number): Promise<void> {
  const result = await within(running.catch((error: unknown) => {
    // A public operation may reject cancellation instead of returning a result;
    // either contract is valid if state, ownership, and merge cleanup are safe.
    if (error instanceof Error && error.name === "ExecutionCancelledError") return { ok: false };
    throw error;
  }), "Cancelled DAG did not drain");
  await until(() => f.runtime.ledger.getTask(parentId)!.status === "CANCELLED", "Cancellation was overwritten or never confirmed");
  const parent = f.runtime.ledger.getTask(parentId)!;
  assert.equal(result.ok, false);
  assert.equal(parent.escalations.some((entry) => entry.status === "OPEN"), false);
  assert.equal(hasMergeHead(parent.worktreePath), false);
  assert.equal(f.events.slice(eventOffset).some((event) => event.taskId === parentId &&
    (event.type === "dag.completed" || event.type === "escalation.opened" ||
      (event.type === "task.status_changed" && ["WAITING_APPROVAL", "READY_FOR_HUMAN", "DONE"].includes(String(event.data.status))))), false);
  assert.equal(f.runtime.orchestrator.dag.isDagActive(parentId), false);
  assert.equal(f.runtime.orchestrator.getActiveTaskIds().includes(parentId), false);
}

test("cancelling an active conflict fix cannot resurrect approval or complete the DAG", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let entered: Gate;
  let release: Gate;
  const f = conflictFixture(t, async function* (input) {
    assertActualConflict(input);
    entered.resolve();
    await release.promise;
    yield { type: "completed", summary: "Late conflict fix completion must be ignored." };
  });
  entered = f.gate(); release = f.gate();
  const dag = await f.dag(conflictingNodes);
  const running = f.run(dag.parentTask.id);
  await within(entered.promise, "Conflict fix did not start");
  const offset = f.events.length;
  const stop = await f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel conflict repair");
  assert.equal(stop.status, "STOPPING");
  release.resolve();
  await expectCancelled(f, dag.parentTask.id, running, offset);
});

test("cancelling the real final verification process does not launch a repair or report success", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "part.txt"), "part");
    yield { type: "completed", summary: "Part done." };
  }, { files: { "verify.mjs": 'import { writeFileSync } from "node:fs"; writeFileSync("verification-started.txt","started"); setTimeout(()=>process.exit(7),10000);\n' } });
  const dag = await f.dag([{ key: "part", goal: "Create part.txt" }], { verifyCommand: "node verify.mjs" });
  const running = f.run(dag.parentTask.id);
  await until(() => existsSync(join(dag.parentTask.worktreePath, "verification-started.txt")), "Native parent verification did not start");
  const offset = f.events.length;
  await f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel final verification");
  await expectCancelled(f, dag.parentTask.id, running, offset);
  assert.equal(f.starts.some((start) => start.key === "PARENT" && start.role === "fix"), false);
});

test("cancelling final integration repair keeps cancellation instead of using a late completion", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let entered: Gate;
  let release: Gate;
  const f = fixture(t, async function* (input) {
    if (input.role === "fix") { entered.resolve(); await release.promise; }
    else writeFileSync(join(input.worktreePath, "part.txt"), "part");
    yield { type: "completed", summary: "Late repair result." };
  }, { files: { "verify.mjs": verificationScript } });
  entered = f.gate(); release = f.gate();
  const dag = await f.dag([{ key: "part", goal: "Create part.txt" }], { verifyCommand: "node verify.mjs" });
  const running = f.run(dag.parentTask.id);
  await within(entered.promise, "Final integration repair did not start");
  const offset = f.events.length;
  await f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel final repair");
  release.resolve();
  await expectCancelled(f, dag.parentTask.id, running, offset);
});

for (const phase of ["abort-merge", "resolved-source-cleanup"] as const) {
  test(`cancellation during ${phase} cannot overwrite stop with approval or completion`, { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let fixFinished = false;
    const f = conflictFixture(t, async function* (input) {
      assertActualConflict(input);
      if (phase === "resolved-source-cleanup") resolveBoth(input);
      fixFinished = true;
      yield { type: "completed", summary: "Controlled conflict fix result." };
    });
    const entered = f.gate();
    const release = f.gate();
    const dag = await f.dag(conflictingNodes);
    const betaId = dag.children.find((child) => child.dagKey === "beta")!.id;
    let held = false;
    if (phase === "abort-merge") {
      const abort = f.runtime.workspace.abortMergeInWorktree.bind(f.runtime.workspace);
      f.runtime.workspace.abortMergeInWorktree = async (...args) => {
        if (fixFinished && !held) { held = true; entered.resolve(); await release.promise; }
        return abort(...args);
      };
    } else {
      const remove = f.runtime.workspace.removeWorktree.bind(f.runtime.workspace);
      f.runtime.workspace.removeWorktree = async (...args) => {
        const beta = f.runtime.ledger.getTask(betaId);
        if (fixFinished && !held && args[1] === beta?.worktreePath) { held = true; entered.resolve(); await release.promise; }
        return remove(...args);
      };
    }
    const running = f.run(dag.parentTask.id);
    await within(entered.promise, "Target cleanup phase was not reached");
    const offset = f.events.length;
    await f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel during merge cleanup");
    release.resolve();
    await expectCancelled(f, dag.parentTask.id, running, offset);
  });
}

test("parent-only acceptance constraints and child criteria both reach the actual child prompt", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const marker = "PARENT_ONLY_DAG_CONSTRAINT_831A";
  const childMarker = "CHILD_ONLY_ACCEPTANCE_94B";
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "artifact.txt"), "artifact");
    yield { type: "completed", summary: "Artifact done." };
  });
  const dag = await f.dag([{ key: "artifact", goal: "Write artifact.txt", acceptanceCriteria: [childMarker] }], {
    goal: "Build an isolated artifact", acceptanceCriteria: [`${marker}: never add a third-party dependency.`],
  });
  assert.equal(dag.parentTask.goal.includes(marker), false, "The parent goal must not accidentally carry the tested constraint");
  assert.equal(dag.children[0].goal.includes(marker), false);
  assert.equal((await f.run(dag.parentTask.id)).ok, true);
  assert.equal(f.starts.length, 1);
  assert.match(f.starts[0].prompt, new RegExp(marker));
  assert.match(f.starts[0].prompt, new RegExp(childMarker));
});

test("external rescue dispatch retains the parent constraint and can resume blocked dependents", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const marker = "PARENT_RESCUE_SCOPE_C5D2";
  let repaired = false;
  const f = fixture(t, async function* (input, task) {
    if (task.dagKey === "a" && !repaired) throw new Error("Injected first-attempt failure");
    if (task.dagKey === "b") assert.equal(existsSync(join(input.worktreePath, "a.txt")), true);
    writeFileSync(join(input.worktreePath, task.dagKey + ".txt"), "done");
    yield { type: "completed", summary: "Rescued or downstream work done." };
  });
  const dag = await f.dag([
    { key: "a", goal: "Create a.txt" },
    { key: "b", goal: "Build b.txt using the integrated a.txt", dependsOn: ["a"] },
  ], { goal: "Rescue upstream then continue", acceptanceCriteria: [`${marker}: modify only files in this fixture.`] });
  assert.equal((await f.run(dag.parentTask.id)).ok, false);
  const child = f.runtime.ledger.listChildTasks(dag.parentTask.id).find((entry) => entry.dagKey === "a")!;
  repaired = true;
  const resumed = await f.track(f.runtime.orchestrator.dispatch(child.id, {
    driverId: "codex", instruction: "Retry the repaired upstream node with the existing scope.",
  }));
  assert.equal(resumed.status, "READY_FOR_HUMAN");
  assert.match(f.starts.filter((start) => start.key === "a").at(-1)!.prompt, new RegExp(marker));
  const healed = await f.runtime.orchestrator.dag.integrateRescuedChild(child.id);
  assert.equal(healed.integrated, true);
  assert.equal(healed.shouldResumeDag, true);
  const result = await f.run(dag.parentTask.id);
  assert.equal(result.ok, true);
  assert.equal(result.integratedCount, 2);
  assert.equal(f.starts.filter((start) => start.key === "a").length, 2);
  assert.equal(f.starts.filter((start) => start.key === "b").length, 1);
});

async function post(url: string, path: string, body: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(6000) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("an already-entered Git mutation rejects runDag and its failure does not mark the task failed", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Child done." };
  });
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  const entered = f.gate();
  const release = f.gate();
  const mutation = f.track(f.runtime.orchestrator.mutateTaskWorkspace(dag.parentTask.id, async () => {
    entered.resolve();
    await release.promise;
    throw new Error("Injected host-side Git failure");
  }));
  await within(entered.promise, "Host-side mutation did not acquire its lease");
  await assert.rejects(f.run(dag.parentTask.id), isBusy);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), false);
  assert.equal(f.starts.length, 0);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "PENDING");
  release.resolve();
  await assert.rejects(mutation, /Injected host-side Git failure/);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.failure, undefined);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "PENDING");
  assert.equal(f.runtime.ledger.getTaskEvents(dag.parentTask.id, 100).some((event) => event.eventType === "task.failed"), false);
  assert.equal((await f.run(dag.parentTask.id)).ok, true, "A rejected Git operation must release its lease");
});

test("a real merge held in beforeMerge prevents the same DAG from starting again", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Child done." };
  });
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  assert.equal((await f.run(dag.parentTask.id)).ok, true);
  const entered = f.gate();
  const release = f.gate();
  f.runtime.orchestrator.hooks.register({ name: "hold-real-parent-merge", beforeMerge: async () => {
    entered.resolve();
    await release.promise;
  } });
  const merging = f.track(f.runtime.orchestrator.mergeTask(dag.parentTask.id, { cleanupAfterMerge: false }));
  await within(entered.promise, "Real merge never entered beforeMerge");
  await assert.rejects(f.run(dag.parentTask.id), isBusy);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), false);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "READY_FOR_HUMAN");
  assert.equal(f.starts.length, 1);
  release.resolve();
  const merged = await within(merging, "Held real merge did not finish");
  assert.equal(merged.result.ok, true);
  assert.equal(existsSync(join(f.repoPath, "child.txt")), true);
  assert.equal(await f.runtime.orchestrator.mutateTaskWorkspace(dag.parentTask.id, async () => "released"), "released");
});

test("cancelling after DAG integration status prevents the Git merge from starting", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Child done." };
  });
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  let integrationCalls = 0;
  const integrate = f.runtime.workspace.integrateBranchIntoWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.integrateBranchIntoWorktree = async (...args) => {
    integrationCalls += 1;
    return integrate(...args);
  };
  let integratingNotifications = 0;
  let cancellation: Promise<TaskLedger> | undefined;
  const off = f.runtime.bus.on("task.status_changed", (event) => {
    if (event.taskId !== dag.parentTask.id || event.data.status !== "INTEGRATING") return;
    integratingNotifications += 1;
    // The first notification starts the DAG; the second precedes child integration.
    if (integratingNotifications === 2 && !cancellation) {
      cancellation = f.track(f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel before DAG merge starts"));
    }
  });
  t.after(off);

  const result = await within(f.run(dag.parentTask.id), "Cancelled DAG did not settle");
  assert.ok(cancellation);
  await cancellation;
  await until(() => f.runtime.ledger.getTask(dag.parentTask.id)!.status === "CANCELLED", "DAG cancellation did not finish");
  assert.equal(result.ok, false);
  assert.equal(integrationCalls, 0);
  assert.equal(existsSync(join(result.parentTask.worktreePath, "child.txt")), false);
});

for (const requestCount of [2, 4]) {
  test(`${requestCount} simultaneous rescue requests integrate the same child exactly once`, { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
    const f = fixture(t, async function* (input) {
      writeFileSync(join(input.worktreePath, "child.txt"), "done");
      yield { type: "completed", summary: "Child done." };
    });
    const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
    const child = dag.children[0];
    assert.equal((await f.track(f.runtime.orchestrator.runTask(child.id))).status, "READY_FOR_HUMAN");
    let integrationCalls = 0;
    const integrate = f.runtime.workspace.integrateBranchIntoWorktree.bind(f.runtime.workspace);
    f.runtime.workspace.integrateBranchIntoWorktree = async (...args) => {
      integrationCalls += 1;
      return integrate(...args);
    };

    const results = await Promise.all(Array.from({ length: requestCount }, () =>
      f.track(f.runtime.orchestrator.dag.integrateRescuedChild(child.id))));
    const latest = f.runtime.ledger.getTask(child.id)!;
    assert.equal(latest.status, "DONE");
    assert.ok(latest.integratedAt);
    assert.ok(results.every((result) => result.integrated));
    assert.equal(integrationCalls, 1);
    assert.equal(f.events.filter((event) => event.type === "dag.node_integrated").length, 1);
    assert.equal(readFileSync(join(dag.parentTask.worktreePath, "child.txt"), "utf8"), "done");
    assert.equal((await f.run(dag.parentTask.id)).ok, true);
    assert.equal(f.starts.length, 1, "Resuming the DAG must not rerun the integrated child");
  });
}

test("an idle DAG rescue integration reserves its parent against writes, verify, and old-alias HTTP cleanup", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Directly rescued child is ready." };
  });
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  const alias = await f.runtime.orchestrator.createTask({ repoPath: f.repoPath, goal: "Old parent alias",
    reuseWorkspaceFromTaskId: dag.parentTask.id });
  // Server startup deliberately reconciles stale running tasks, so start it
  // before creating live work in this runtime rather than during the held merge.
  const url = await f.server();
  assert.equal((await f.track(f.runtime.orchestrator.runTask(dag.children[0].id))).status, "READY_FOR_HUMAN");
  const entered = f.gate();
  const release = f.gate();
  const integrate = f.runtime.workspace.integrateBranchIntoWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.integrateBranchIntoWorktree = async (...args) => {
    entered.resolve();
    await release.promise;
    return integrate(...args);
  };
  let aliasRemovals = 0;
  const remove = f.runtime.workspace.removeWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.removeWorktree = async (...args) => {
    if (args[1] === alias.worktreePath) aliasRemovals += 1;
    return remove(...args);
  };
  const rescuing = f.track(f.runtime.orchestrator.dag.integrateRescuedChild(dag.children[0].id));
  await within(entered.promise, "Idle rescue did not enter real Git integration");
  assert.equal(f.runtime.orchestrator.dag.isDagActive(dag.parentTask.id), false, "The standalone rescue must not rely on an active runDag loop");
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), true);
  let idle = false;
  const waitForIdle = f.track(f.runtime.orchestrator.dag.waitForParentIdle(dag.parentTask.id).then(() => { idle = true; }));
  await assert.rejects(f.runtime.orchestrator.runTask(dag.parentTask.id), isBusy);
  await assert.rejects(f.runtime.orchestrator.verify(dag.parentTask.id, "node -e \"process.exit(0)\""), isBusy);
  const cleaned = await post(url, `/tasks/${alias.id}/cleanup`);
  assert.equal(cleaned.status, 409);
  assert.equal(aliasRemovals, 0);
  assert.equal(f.verifications.length, 0);
  assert.equal(idle, false);
  assert.equal(f.runtime.ledger.getTask(alias.id)!.worktreePath, alias.worktreePath);
  assert.equal(existsSync(alias.worktreePath), true);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "INTEGRATING");
  release.resolve();
  assert.equal((await within(rescuing, "Idle rescue integration did not finish")).integrated, true);
  await within(waitForIdle, "Idle rescue reservation did not release");
  assert.equal(idle, true);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), false);
  assert.equal((await f.run(dag.parentTask.id)).ok, true);
});

for (const action of ["run", "verify"] as const) {
  test(`a symlink in the parent directory cannot hide an integration workspace from external ${action}`, { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
    let entered: Gate;
    let release: Gate;
    const f = fixture(t, async function* (input, task) {
      if (task.dagKey) { entered.resolve(); await release.promise; }
      writeFileSync(join(input.worktreePath, task.dagKey ? "child.txt" : "unexpected-alias-write.txt"), "done");
      yield { type: "completed", summary: "Work done." };
    });
    entered = f.gate(); release = f.gate();
    const dag = await f.dag([{ key: "child", goal: "Hold the child while checking aliases" }]);
    const link = join(f.repoPath, ".kovra", "parent-directory-link");
    try {
      symlinkSync(dirname(dag.parentTask.worktreePath), link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(String((error as NodeJS.ErrnoException).code))) {
        t.skip("Directory symlinks are unavailable on this host");
        return;
      }
      throw error;
    }
    const aliasPath = join(link, basename(dag.parentTask.worktreePath));
    const alias = await f.runtime.orchestrator.createTask({ repoPath: aliasPath,
      goal: "Old task through a symlinked parent directory", workspaceMode: "local-inplace" });
    const running = f.run(dag.parentTask.id);
    await within(entered.promise, "Child did not start before checking symlink alias");
    const attempt = action === "run" ? f.runtime.orchestrator.runTask(alias.id)
      : f.runtime.orchestrator.verify(alias.id, 'node -e "require(\'node:fs\').writeFileSync(\'unexpected-alias-write.txt\',\'bad\')"');
    await assert.rejects(f.track<unknown>(attempt), isBusy);
    assert.equal(f.runtime.ledger.getTask(alias.id)!.status, "PENDING");
    assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "INTEGRATING");
    assert.equal(existsSync(join(dag.parentTask.worktreePath, "unexpected-alias-write.txt")), false);
    assert.equal(f.starts.length, 1);
    release.resolve();
    assert.equal((await running).ok, true);
  });
}

test("Brain exposes parent acceptanceCriteria in its DAG tool schema and propagates real tool arguments", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const marker = "BRAIN_PARENT_CRITERION_9F42";
  let calls = 0;
  let entered: Gate;
  let release: Gate;
  const completer: BrainChatCompleter = async ({ tools }) => {
    calls += 1;
    if (calls === 1) {
      const tool = tools.find((tool) => tool.function.name === "create_task_dag");
      assert.ok(tool);
      const parameters = tool.function.parameters as { properties: Record<string, { type?: string; items?: { type?: string } }> };
      assert.equal(parameters.properties.acceptanceCriteria?.type, "array");
      assert.equal(parameters.properties.acceptanceCriteria?.items?.type, "string");
      return { finishReason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{
        id: "dag-with-parent-constraint", type: "function", function: { name: "create_task_dag", arguments: JSON.stringify({
          goal: "Build the isolated Brain fixture artifact", acceptanceCriteria: [`${marker}: use no third-party dependencies.`],
          maxParallel: 1, nodes: [{ key: "artifact", goal: "Create artifact.txt", acceptanceCriteria: ["CHILD_CRITERION_BRAIN"] }],
        }) },
      }] } };
    }
    return { finishReason: "stop", message: { role: "assistant", content: "The DAG was accepted and will run in the background." } };
  };
  const f = fixture(t, async function* (input) {
    entered.resolve();
    await release.promise;
    writeFileSync(join(input.worktreePath, "artifact.txt"), "done");
    yield { type: "completed", summary: "Artifact done." };
  }, { brainCompleter: completer });
  entered = f.gate(); release = f.gate();
  const response = await within(f.track(f.runtime.brain.chat("Create the requested DAG with its shared acceptance constraints.")), "Fake Brain did not return a DAG receipt");
  const creation = response.toolExecutions.find((execution) => execution.tool === "create_task_dag");
  assert.ok(creation);
  assert.equal(creation.ok, true);
  const parentId = (creation.result as { parentTaskId: string }).parentTaskId;
  const parent = f.runtime.ledger.getTask(parentId)!;
  assert.equal(parent.goal.includes(marker), false);
  assert.ok(parent.acceptanceCriteria.some((criterion) => criterion.includes(marker)));
  await within(entered.promise, "Brain-created child never reached the real Worker dispatch path");
  assert.match(f.starts[0].prompt, new RegExp(marker));
  assert.match(f.starts[0].prompt, /CHILD_CRITERION_BRAIN/);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(parentId), true);
  release.resolve();
  await until(() => !f.runtime.orchestrator.dag.isParentReserved(parentId) && f.runtime.brain.getActiveWorkers().length === 0,
    "Brain-created DAG did not finish and release its reservation");
  assert.equal(f.runtime.ledger.getTask(parentId)!.status, "READY_FOR_HUMAN");
});

test("HTTP cleanup of an old parent alias is rejected while the DAG is running", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let entered: Gate;
  let release: Gate;
  const f = fixture(t, async function* (input) {
    entered.resolve();
    await release.promise;
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Child done." };
  });
  entered = f.gate(); release = f.gate();
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  const alias = await f.runtime.orchestrator.createTask({ repoPath: f.repoPath, goal: "Old alias for cleanup",
    reuseWorkspaceFromTaskId: dag.parentTask.id });
  let removes = 0;
  const remove = f.runtime.workspace.removeWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.removeWorktree = async (...args) => { removes += 1; return remove(...args); };
  const url = await f.server();
  const running = f.run(dag.parentTask.id);
  await within(entered.promise, "Child did not start before cleanup request");
  const response = await post(url, `/tasks/${alias.id}/cleanup`);
  assert.equal(response.status, 409);
  assert.equal(removes, 0);
  assert.equal(existsSync(alias.worktreePath), true);
  assert.equal(f.runtime.ledger.getTask(alias.id)!.worktreePath, alias.worktreePath);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "INTEGRATING");
  release.resolve();
  assert.equal((await running).ok, true);
});

test("HTTP cleanup already inside removeWorktree blocks runDag until its real Git mutation exits", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* () {
    yield { type: "completed", summary: "No Worker should start during cleanup." };
  });
  const dag = await f.dag([{ key: "child", goal: "Must wait for external cleanup" }]);
  const alias = await f.runtime.orchestrator.createTask({ repoPath: f.repoPath, goal: "Cleanup the idle parent alias",
    reuseWorkspaceFromTaskId: dag.parentTask.id });
  const entered = f.gate();
  const release = f.gate();
  const remove = f.runtime.workspace.removeWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.removeWorktree = async (...args) => {
    if (args[1] === alias.worktreePath) { entered.resolve(); await release.promise; }
    return remove(...args);
  };
  const url = await f.server();
  const cleaning = f.track(post(url, `/tasks/${alias.id}/cleanup`));
  await within(entered.promise, "HTTP cleanup did not enter removeWorktree");
  await assert.rejects(f.run(dag.parentTask.id), isBusy);
  assert.equal(f.starts.length, 0);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), false);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.status, "PENDING");
  release.resolve();
  assert.equal((await within(cleaning, "HTTP cleanup did not exit its Git operation")).status, 200);
  assert.equal(f.runtime.ledger.getTask(alias.id)!.worktreePath, "");
  assert.equal(existsSync(alias.worktreePath), false);
  assert.equal(f.runtime.ledger.getTask(dag.parentTask.id)!.failure, undefined);
});

test("cancelling a held beforeMerge hook never invokes mergeWorktree or changes the main checkout", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "feature.txt"), "isolated feature\n");
    yield { type: "completed", summary: "Feature prepared in its isolated worktree." };
  });
  const mainHead = git(f.repoPath, "rev-parse", "HEAD");
  const mainReadme = readFileSync(join(f.repoPath, "README.md"), "utf8");
  const task = await f.runtime.orchestrator.createTask({ repoPath: f.repoPath, goal: "Create feature.txt" });
  assert.equal((await f.track(f.runtime.orchestrator.runTask(task.id))).status, "READY_FOR_HUMAN");
  const entered = f.gate();
  const release = f.gate();
  f.runtime.orchestrator.hooks.register({ name: "cancel-held-merge", beforeMerge: async () => {
    entered.resolve();
    await release.promise;
  } });
  let mergeCalls = 0;
  const merge = f.runtime.workspace.mergeWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.mergeWorktree = async (...args) => { mergeCalls += 1; return merge(...args); };
  const merging = f.track(f.runtime.orchestrator.mergeTask(task.id, { cleanupAfterMerge: false }));
  await within(entered.promise, "Merge hook did not block before the Git mutation");
  const stop = await f.runtime.orchestrator.cancelTask(task.id, "Cancel while beforeMerge is blocked");
  assert.equal(stop.status, "STOPPING");
  release.resolve();
  await assert.rejects(merging, (error: unknown) => error instanceof Error &&
    ["ExecutionCancelledError", "AbortError"].includes(error.name));
  await until(() => f.runtime.ledger.getTask(task.id)!.status === "CANCELLED", "Cancelled merge did not confirm exit");
  assert.equal(mergeCalls, 0);
  assert.equal(git(f.repoPath, "rev-parse", "HEAD"), mainHead);
  assert.equal(readFileSync(join(f.repoPath, "README.md"), "utf8"), mainReadme);
  assert.equal(existsSync(join(f.repoPath, "feature.txt")), false);
  assert.equal(readFileSync(join(task.worktreePath, "feature.txt"), "utf8"), "isolated feature\n");
  assert.equal(f.runtime.orchestrator.getActiveTaskIds().includes(task.id), false);
  assert.equal(f.events.some((event) => event.taskId === task.id && event.type === "task.merged"), false);
});

test("failed conflict cleanup snapshots nonconflicted fix edits before recovering the pre-merge integration HEAD", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  let roots: Gate;
  let alphaIntegrated: Gate;
  let rootStarts = 0;
  let ordinaryAbortRefused = false;
  let preMergeHead = "";
  const f = fixture(t, async function* (input, task) {
    if (input.role === "fix") {
      assertActualConflict(input);
      preMergeHead = git(input.worktreePath, "rev-parse", "HEAD");
      assert.equal(readFileSync(join(input.worktreePath, "other.txt"), "utf8"), "BETA_OTHER\n");
      writeFileSync(join(input.worktreePath, "other.txt"), "FIX_DRAFT_OTHER\n");
      try { git(input.worktreePath, "merge", "--abort"); }
      catch (error) {
        ordinaryAbortRefused = true;
        assert.match(String((error as { stderr?: unknown }).stderr ?? error), /not uptodate|not up to date|could not reset|cannot abort/i);
      }
      assert.equal(ordinaryAbortRefused, true, "The fixture must exercise a real Git abort refusal");
      assert.equal(hasMergeHead(input.worktreePath), true);
      assert.equal(readFileSync(join(input.worktreePath, "other.txt"), "utf8"), "FIX_DRAFT_OTHER\n");
      throw new Error("Injected resolver failure after editing the nonconflicted incoming file");
    }
    rootStarts += 1;
    if (rootStarts === 2) roots.resolve();
    await roots.promise;
    if (task.dagKey === "beta") await alphaIntegrated.promise;
    writeFileSync(join(input.worktreePath, "shared.mjs"), `export const FEATURES=["base","${task.dagKey}"];\n`);
    if (task.dagKey === "beta") writeFileSync(join(input.worktreePath, "other.txt"), "BETA_OTHER\n");
    yield { type: "completed", summary: `Added ${task.dagKey}.` };
  }, { files: { "shared.mjs": 'export const FEATURES=["base"];\n', "other.txt": "BASE_OTHER\n" } });
  roots = f.gate();
  alphaIntegrated = f.gate();
  const dag = await f.dag(conflictingNodes);
  const alphaId = dag.children.find((child) => child.dagKey === "alpha")!.id;
  f.runtime.bus.on("dag.node_integrated", (event) => {
    if (event.taskId === alphaId) alphaIntegrated.resolve();
  });
  const abortCalls: Array<{ worktreePath: string; recoveryTaskId?: string }> = [];
  const abort = f.runtime.workspace.abortMergeInWorktree.bind(f.runtime.workspace);
  f.runtime.workspace.abortMergeInWorktree = async (...args) => {
    abortCalls.push({ worktreePath: args[0], recoveryTaskId: args[1]?.recoveryTaskId });
    return abort(...args);
  };
  const captures: Array<{ taskId: string; checkpointName: string; ok: boolean; ref?: string }> = [];
  const capture = f.runtime.workspace.captureCheckpoint.bind(f.runtime.workspace);
  f.runtime.workspace.captureCheckpoint = async (...args) => {
    const result = await capture(...args);
    if (args[0].checkpointName.startsWith("conflict-recovery-")) {
      captures.push({ taskId: args[0].taskId, checkpointName: args[0].checkpointName, ok: result.ok, ref: result.ref });
    }
    return result;
  };
  const result = await within(f.run(dag.parentTask.id), "Failed conflict recovery did not settle");
  const parent = f.runtime.ledger.getTask(dag.parentTask.id)!;
  assert.equal(ordinaryAbortRefused, true);
  assert.equal(result.ok, false);
  assert.equal(parent.status, "WAITING_APPROVAL");
  assert.equal(parent.escalations.filter((entry) => entry.status === "OPEN").length, 1);
  assert.ok(abortCalls.some((call) => call.worktreePath === parent.worktreePath && call.recoveryTaskId === parent.id));
  assert.equal(hasMergeHead(parent.worktreePath), false);
  assert.equal(git(parent.worktreePath, "ls-files", "-u"), "");
  assert.equal(git(parent.worktreePath, "rev-parse", "HEAD"), preMergeHead);
  const shared = readFileSync(join(parent.worktreePath, "shared.mjs"), "utf8");
  assert.match(shared, /alpha/);
  assert.doesNotMatch(shared, /beta|<<<<<<<|=======|>>>>>>>/);
  assert.equal(readFileSync(join(parent.worktreePath, "other.txt"), "utf8"), "BASE_OTHER\n");
  assert.ok(captures.some((saved) => saved.taskId === parent.id && saved.ok && saved.ref));
  const refs = git(parent.worktreePath, "for-each-ref", "--format=%(refname)", `refs/kovra/checkpoints/${parent.id}/`)
    .split("\n").filter((ref) => ref.includes("/conflict-recovery-"));
  assert.ok(refs.length > 0, "Recovery must leave a durable hidden checkpoint, not only an in-memory snapshot");
  assert.ok(refs.some((ref) => git(parent.worktreePath, "show", `${ref}:other.txt`) === "FIX_DRAFT_OTHER"),
    "Recovery must preserve the resolver's nonconflicted draft before restoring the worktree");
  assert.equal(f.events.some((event) => event.type === "dag.completed"), false);
});

test("a synchronous cancellation listener on parent READY prevents a commandless DAG completion event", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* (input) {
    writeFileSync(join(input.worktreePath, "child.txt"), "done");
    yield { type: "completed", summary: "Child done." };
  });
  const dag = await f.dag([{ key: "child", goal: "Create child.txt" }]);
  assert.equal(dag.parentTask.verifyCommand, undefined);
  let readyNotifications = 0;
  let cancellation: Promise<TaskLedger> | undefined;
  const off = f.runtime.bus.on("task.status_changed", (event) => {
    if (event.taskId !== dag.parentTask.id || event.data.status !== "READY_FOR_HUMAN") return;
    readyNotifications += 1;
    if (!cancellation) cancellation = f.track(f.runtime.orchestrator.cancelTask(dag.parentTask.id, "Cancel synchronously when parent becomes ready"));
  });
  t.after(off);
  const result = await within(f.run(dag.parentTask.id), "Commandless DAG did not settle after its READY listener cancelled");
  assert.ok(cancellation);
  await cancellation;
  await until(() => f.runtime.ledger.getTask(dag.parentTask.id)!.status === "CANCELLED", "READY listener cancellation did not finish");
  assert.equal(readyNotifications, 1);
  assert.equal(result.ok, false);
  assert.equal(f.events.some((event) => event.taskId === dag.parentTask.id && event.type === "dag.completed"), false);
  assert.equal(f.runtime.orchestrator.dag.isParentReserved(dag.parentTask.id), false);
  assert.equal(f.runtime.orchestrator.getActiveTaskIds().includes(dag.parentTask.id), false);
});

test("ordinary abort without a recovery owner reports Git failure and retains unresolved edits", { timeout: 20000 * WIN_TIMEOUT_SCALE }, async (t) => {
  const f = fixture(t, async function* () {
    yield { type: "completed", summary: "No Worker is needed for the adapter test." };
  }, { files: { "shared.mjs": 'export const FEATURES=["base"];\n', "other.txt": "BASE_OTHER\n" } });
  git(f.repoPath, "checkout", "-b", "incoming");
  writeFileSync(join(f.repoPath, "shared.mjs"), 'export const FEATURES=["base","beta"];\n');
  writeFileSync(join(f.repoPath, "other.txt"), "BETA_OTHER\n");
  git(f.repoPath, "add", ".");
  git(f.repoPath, "commit", "-m", "incoming beta and other");
  git(f.repoPath, "checkout", "main");
  writeFileSync(join(f.repoPath, "shared.mjs"), 'export const FEATURES=["base","alpha"];\n');
  git(f.repoPath, "add", ".");
  git(f.repoPath, "commit", "-m", "alpha on main");
  assert.throws(() => git(f.repoPath, "merge", "incoming"));
  assert.equal(hasMergeHead(f.repoPath), true);
  writeFileSync(join(f.repoPath, "other.txt"), "FIX_DRAFT_OTHER\n");
  const head = git(f.repoPath, "rev-parse", "HEAD");
  const mergeHead = git(f.repoPath, "rev-parse", "MERGE_HEAD");
  const unmergedIndex = git(f.repoPath, "ls-files", "-u");
  assert.ok(unmergedIndex);
  await assert.rejects(f.runtime.workspace.abortMergeInWorktree(f.repoPath), /merge --abort failed.*manual recovery/is);
  assert.equal(git(f.repoPath, "rev-parse", "HEAD"), head);
  assert.equal(git(f.repoPath, "rev-parse", "MERGE_HEAD"), mergeHead);
  assert.equal(git(f.repoPath, "ls-files", "-u"), unmergedIndex);
  assert.equal(readFileSync(join(f.repoPath, "other.txt"), "utf8"), "FIX_DRAFT_OTHER\n");
  assert.match(readFileSync(join(f.repoPath, "shared.mjs"), "utf8"), /<<<<<<< HEAD/);
  assert.equal(git(f.repoPath, "for-each-ref", "--format=%(refname)", "refs/kovra/checkpoints/"), "");
});
