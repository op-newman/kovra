import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  computeKovraMetrics,
  formatMetricsMarkdown,
  formatMetricsTable,
  LedgerStore,
  type HandoffPack,
  type KovraMetricsSnapshot,
  type RunRecord,
  type TaskLedger,
  type TaskStatus,
} from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { runCli } from "../packages/cli/src/index.ts";

const ALL_STATUSES: readonly TaskStatus[] = [
  "PENDING",
  "BLOCKED",
  "RUNNING",
  "HANDING_OFF",
  "WAITING_APPROVAL",
  "VERIFYING",
  "INTEGRATING",
  "READY_FOR_HUMAN",
  "DONE",
  "CANCELLED",
  "FAILED",
];

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-metrics-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });
  writeFileSync(join(dir, "README.md"), "# kovra metrics test repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

function taskObject(overrides: Partial<TaskLedger> & { id: string; status: TaskStatus }): TaskLedger {
  const now = overrides.createdAt ?? 1_700_000_000_000;
  return {
    repoPath: "/tmp/kovra-metrics-repo",
    worktreePath: "/tmp/kovra-metrics-wt",
    branchName: `kovra/${overrides.id}`,
    goal: `Goal for ${overrides.id}`,
    acceptanceCriteria: [],
    status: overrides.status,
    routingPolicy: { strategy: "priority", preferredOrder: ["codex", "claude-code"] },
    budget: { spentCostUsd: 0, spentTurns: 0 },
    decisions: [],
    deadEnds: [],
    handoffHistory: [],
    runs: [],
    escalations: [],
    consultations: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function runObject(
  overrides: Partial<RunRecord> & {
    id: string;
    taskId: string;
    driverId: string;
    status: RunRecord["status"];
  },
): RunRecord {
  return {
    role: "implement",
    startedAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    ...overrides,
  };
}

function seedTask(
  ledger: LedgerStore,
  overrides: Partial<TaskLedger> & { id: string; status: TaskStatus },
): TaskLedger {
  return ledger.createTask(taskObject(overrides));
}

function seedRun(
  ledger: LedgerStore,
  overrides: Partial<RunRecord> & {
    id: string;
    taskId: string;
    driverId: string;
    status: RunRecord["status"];
  },
): void {
  ledger.createRun(runObject(overrides));
}

function seedHandoff(
  ledger: LedgerStore,
  input: {
    id: string;
    taskId: string;
    fromDriver: string;
    toDriver?: string;
    reason: HandoffPack["reason"];
    createdAt: number;
  },
): void {
  const pack: HandoffPack = {
    id: input.id,
    taskId: input.taskId,
    fromDriver: input.fromDriver,
    toDriver: input.toDriver,
    reason: input.reason,
    createdAt: input.createdAt,
    goal: "Carry context forward",
    acceptanceCriteria: [],
    completedItems: [],
    keyDecisions: [],
    deadEnds: [],
    recentActivity: [],
    repoMemory: [],
    workspaceSnapshot: {
      capturedAt: input.createdAt,
      gitCommit: "abc1234",
      branchName: "kovra/task",
      isGitRepo: true,
      changedFiles: [],
      untrackedFiles: [],
      diffStat: "",
      diffExcerpt: "",
    },
    nextStepInstruction: "Continue",
  };
  ledger.saveHandoff(pack);
}

function populateLedger(ledger: LedgerStore): void {
  seedTask(ledger, { id: "task_root", status: "DONE" });
  seedTask(ledger, { id: "task_a", status: "DONE", parentTaskId: "task_root", dagKey: "a" });
  seedTask(ledger, { id: "task_b", status: "FAILED", parentTaskId: "task_root", dagKey: "b" });
  seedTask(ledger, { id: "task_c", status: "PENDING" });

  seedRun(ledger, {
    id: "run_1",
    taskId: "task_root",
    driverId: "codex",
    status: "COMPLETED",
    startedAt: 1_000,
    endedAt: 1_500,
    usage: { inputTokens: 100, outputTokens: 200, costUsd: 0.5 },
    checkpointRef: "refs/kovra/checkpoints/task_root/run_1",
  });
  seedRun(ledger, {
    id: "run_2",
    taskId: "task_a",
    driverId: "codex",
    status: "FAILED_QUOTA",
    startedAt: 2_000,
    endedAt: 2_200,
    usage: { inputTokens: 50, outputTokens: 0, costUsd: 0.25 },
    baseCheckpointRef: "refs/kovra/checkpoints/task_a/run_2-base",
  });
  seedRun(ledger, {
    id: "run_3",
    taskId: "task_b",
    driverId: "claude-code",
    status: "COMPLETED",
    startedAt: 3_000,
    endedAt: 3_500,
    usage: { inputTokens: 10, outputTokens: 20, costUsd: 0.1 },
  });
  seedRun(ledger, {
    id: "run_4",
    taskId: "task_b",
    driverId: "claude-code",
    status: "INTERRUPTED",
    startedAt: 4_000,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  });

  seedHandoff(ledger, {
    id: "handoff_1",
    taskId: "task_root",
    fromDriver: "codex",
    toDriver: "claude-code",
    reason: "QUOTA_EXHAUSTED",
    createdAt: 1_500,
  });
  seedHandoff(ledger, {
    id: "handoff_2",
    taskId: "task_root",
    fromDriver: "claude-code",
    reason: "STAGE_TRANSITION",
    createdAt: 2_000,
  });
  seedHandoff(ledger, {
    id: "handoff_3",
    taskId: "task_a",
    fromDriver: "codex",
    reason: "REVIEW_FEEDBACK",
    createdAt: 3_000,
  });

  ledger.appendEvent({ taskId: "task_root", eventType: "run.started", payload: {} });
  ledger.appendEvent({ taskId: "task_root", eventType: "run.started", payload: {} });
  ledger.appendEvent({ taskId: "task_root", eventType: "run.finished", payload: {} });
}

async function captureCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = ((...values: unknown[]) => {
    stdout.push(values.map((value) => String(value)).join(" "));
  }) as typeof console.log;
  console.error = ((...values: unknown[]) => {
    stderr.push(values.map((value) => String(value)).join(" "));
  }) as typeof console.error;
  try {
    const code = await runCli(args);
    return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

test("computeKovraMetrics folds a real LedgerStore into task, run, driver, usage, handoff, checkpoint and DAG stats", () => {
  const ledger = new LedgerStore(":memory:");
  try {
    populateLedger(ledger);

    const tasks = ledger.listTasks(1000);
    const events = ledger.getTaskEvents("task_root", 100);
    const snapshot = computeKovraMetrics({ tasks, events });

    assert.equal(snapshot.totalTasks, 4);
    assert.equal(snapshot.tasksByStatus.DONE, 2);
    assert.equal(snapshot.tasksByStatus.FAILED, 1);
    assert.equal(snapshot.tasksByStatus.PENDING, 1);
    for (const status of ALL_STATUSES) {
      assert.equal(typeof snapshot.tasksByStatus[status], "number");
    }

    assert.equal(snapshot.totalRuns, 4);
    assert.deepEqual(
      snapshot.drivers.map((driver) => driver.driverId),
      ["claude-code", "codex"],
    );
    assert.deepEqual(snapshot.drivers[0], {
      driverId: "claude-code",
      runs: 2,
      completed: 1,
      quotaErrors: 0,
      avgDurationMs: 500,
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.1,
    });
    assert.deepEqual(snapshot.drivers[1], {
      driverId: "codex",
      runs: 2,
      completed: 1,
      quotaErrors: 1,
      avgDurationMs: 350,
      inputTokens: 150,
      outputTokens: 200,
      costUsd: 0.75,
    });

    assert.equal(snapshot.totalInputTokens, 160);
    assert.equal(snapshot.totalOutputTokens, 220);
    assert.equal(snapshot.totalCostUsd, 0.85);

    assert.equal(snapshot.totalHandoffs, 3);
    assert.equal(snapshot.runsWithCheckpoint, 2);

    assert.equal(snapshot.dag.parentTasks, 1);
    assert.equal(snapshot.dag.childTasks, 2);
    assert.equal(snapshot.dag.maxDepth, 1);

    assert.equal(snapshot.totalEvents, 3);
    assert.deepEqual(snapshot.eventsByType, { "run.started": 2, "run.finished": 1 });
    assert.equal(typeof snapshot.generatedAt, "number");

    const fromSource = computeKovraMetrics(ledger);
    const { generatedAt: _a, totalEvents: _b, eventsByType: _c, ...core } = snapshot;
    const { generatedAt: _d, totalEvents: _e, eventsByType: _f, ...coreFromSource } = fromSource;
    assert.deepEqual(coreFromSource, core);
    assert.equal(fromSource.totalEvents, 0);
    assert.deepEqual(fromSource.eventsByType, {});
  } finally {
    ledger.close();
  }
});

test("computeKovraMetrics handles empty, missing, duplicate and legacy data without NaN or double counting", () => {
  const empty = computeKovraMetrics([]);
  assert.equal(empty.totalTasks, 0);
  assert.equal(empty.totalRuns, 0);
  assert.deepEqual(empty.drivers, []);
  assert.equal(empty.totalHandoffs, 0);
  assert.equal(empty.runsWithCheckpoint, 0);
  assert.equal(empty.totalEvents, 0);
  assert.deepEqual(empty.eventsByType, {});
  assert.deepEqual(empty.dag, { parentTasks: 0, childTasks: 0, maxDepth: 0 });
  assert.equal(empty.totalInputTokens, 0);
  assert.equal(empty.totalOutputTokens, 0);
  assert.equal(empty.totalCostUsd, 0);
  for (const status of ALL_STATUSES) {
    assert.equal(empty.tasksByStatus[status], 0);
  }

  const memoryStore = new LedgerStore(":memory:");
  try {
    for (const input of [undefined, null, { tasks: [] }, memoryStore]) {
      const snapshot = computeKovraMetrics(input);
      assert.equal(snapshot.totalTasks, 0);
      assert.equal(snapshot.drivers.length, 0);
      assert.equal(Number.isFinite(snapshot.totalCostUsd), true);
    }
  } finally {
    memoryStore.close();
  }

  const sharedTask = taskObject({ id: "dup_task", status: "DONE" });
  const sharedRun = runObject({
    id: "dup_run",
    taskId: "dup_task",
    driverId: "codex",
    status: "COMPLETED",
    startedAt: 0,
    endedAt: 100,
    usage: { inputTokens: 5, outputTokens: 7, costUsd: 0.01 },
  });
  const deduped = computeKovraMetrics([
    { ...sharedTask, runs: [sharedRun, sharedRun] },
    sharedTask,
    sharedTask,
  ]);
  assert.equal(deduped.totalTasks, 1);
  assert.equal(deduped.totalRuns, 1);
  assert.deepEqual(
    deduped.drivers.map((driver) => driver.runs),
    [1],
  );
  assert.equal(deduped.totalInputTokens, 5);
  assert.equal(deduped.totalOutputTokens, 7);
  assert.equal(deduped.totalCostUsd, 0.01);

  const legacyRun = {
    id: "legacy_run",
    taskId: "legacy_task",
    driverId: "codex",
    role: "implement",
    status: "INTERRUPTED",
    startedAt: 10,
  } as unknown as RunRecord;
  const legacyTask = { ...taskObject({ id: "legacy_task", status: "FAILED" }), runs: [legacyRun] };
  const unknownStatusTask = {
    ...taskObject({ id: "mystery", status: "PENDING" }),
    status: "MYSTERY" as TaskStatus,
  };

  const legacySnapshot = computeKovraMetrics([legacyTask, unknownStatusTask]);
  assert.equal(legacySnapshot.totalTasks, 2);
  assert.equal(legacySnapshot.totalRuns, 1);
  assert.equal(legacySnapshot.totalInputTokens, 0);
  assert.equal(legacySnapshot.totalOutputTokens, 0);
  assert.equal(legacySnapshot.totalCostUsd, 0);
  assert.equal(legacySnapshot.drivers[0].avgDurationMs, 0);
  const statusSum = ALL_STATUSES.reduce((sum, status) => sum + legacySnapshot.tasksByStatus[status], 0);
  assert.equal(statusSum, 1);
});

test("formatMetricsMarkdown and formatMetricsTable handle empty and populated snapshots deterministically", () => {
  const emptyMarkdown = formatMetricsMarkdown({});
  assert.match(emptyMarkdown, /# Kovra Metrics Report/);
  assert.match(emptyMarkdown, /No task status distribution provided/);
  assert.match(emptyMarkdown, /No driver statistics provided/);
  assert.match(emptyMarkdown, /No DAG statistics provided/);
  assert.match(emptyMarkdown, /Total handoffs \| n\/a/);

  const emptyTable = formatMetricsTable({});
  assert.match(emptyTable, /Kovra Metrics Report/);
  assert.match(emptyTable, /\(no status data\)/);
  assert.match(emptyTable, /\(no driver data\)/);
  assert.match(emptyTable, /\(no DAG data\)/);
  assert.doesNotMatch(emptyTable, /# Kovra/);

  const ledger = new LedgerStore(":memory:");
  let snapshot: KovraMetricsSnapshot;
  try {
    populateLedger(ledger);
    snapshot = computeKovraMetrics({
      tasks: ledger.listTasks(1000),
      events: ledger.getTaskEvents("task_root", 100),
    });
  } finally {
    ledger.close();
  }

  const markdown = formatMetricsMarkdown(snapshot);
  assert.match(markdown, /## Summary/);
  assert.match(markdown, /\| Total tasks \| 4 \|/);
  assert.match(markdown, /\| Total runs \| 4 \|/);
  assert.match(markdown, /\| Total handoffs \| 3 \|/);
  assert.match(markdown, /\| DONE \| 2 \|/);
  assert.match(markdown, /claude-code/);
  assert.match(markdown, /codex/);
  assert.match(markdown, /\$0\.75/);
  assert.match(markdown, /\| Parent tasks \| 1 \|/);
  assert.match(markdown, /\| Child tasks \| 2 \|/);
  assert.equal(formatMetricsMarkdown(snapshot), markdown);

  const table = formatMetricsTable(snapshot);
  assert.match(table, /Total tasks +4/);
  assert.match(table, /Total runs +4/);
  assert.match(table, /Total handoffs +3/);
  assert.match(table, /DONE +2/);
  assert.match(table, /claude-code/);
  assert.match(table, /\$0\.75/);
  assert.match(table, /Parent tasks +1/);
  assert.match(table, /Child tasks +2/);
  assert.equal(formatMetricsTable(snapshot), table);
  assert.notEqual(table, markdown);
});

test("KovraDaemonServer GET /metrics serves the current ledger snapshot as JSON over HTTP", async () => {
  const repoDir = createTempGitRepo();
  let runtime: ReturnType<typeof createKovraRuntime> | undefined;
  let server: KovraDaemonServer | undefined;
  try {
    runtime = createKovraRuntime({ repoPath: repoDir, dataDir: join(repoDir, ".kovra"), drivers: [] });
    server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    seedTask(runtime.ledger, { id: "http_task", status: "DONE" });
    seedRun(runtime.ledger, {
      id: "http_run",
      taskId: "http_task",
      driverId: "codex",
      status: "COMPLETED",
      startedAt: 100,
      endedAt: 200,
      usage: { inputTokens: 3, outputTokens: 4, costUsd: 0.02 },
      checkpointRef: "refs/kovra/checkpoints/http_task/http_run",
    });

    const res = await fetch(`${url}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const served = (await res.json()) as KovraMetricsSnapshot;

    assert.equal(served.totalTasks, 1);
    assert.equal(served.totalRuns, 1);
    assert.equal(served.tasksByStatus.DONE, 1);
    assert.equal(served.runsWithCheckpoint, 1);
    assert.deepEqual(served.drivers, [
      {
        driverId: "codex",
        runs: 1,
        completed: 1,
        quotaErrors: 0,
        avgDurationMs: 100,
        inputTokens: 3,
        outputTokens: 4,
        costUsd: 0.02,
      },
    ]);

    const direct = computeKovraMetrics(runtime.ledger);
    const { generatedAt: _servedAt, ...servedCore } = served;
    const { generatedAt: _directAt, ...directCore } = direct;
    assert.deepEqual(servedCore, directCore);

    const missing = await fetch(`${url}/metrics/extra`);
    assert.equal(missing.status, 404);
  } finally {
    if (server) await server.stop();
    if (runtime) runtime.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("kovra stats CLI renders table, --json and --md from a live daemon and reports conflicts plus connection failures", async () => {
  const repoDir = createTempGitRepo();
  let runtime: ReturnType<typeof createKovraRuntime> | undefined;
  let server: KovraDaemonServer | undefined;
  try {
    runtime = createKovraRuntime({ repoPath: repoDir, dataDir: join(repoDir, ".kovra"), drivers: [] });
    server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    seedTask(runtime.ledger, { id: "cli_task", status: "DONE" });
    seedRun(runtime.ledger, {
      id: "cli_run",
      taskId: "cli_task",
      driverId: "codex",
      status: "COMPLETED",
      startedAt: 0,
      endedAt: 250,
      usage: { inputTokens: 11, outputTokens: 22, costUsd: 0.33 },
    });

    const conflict = await captureCli(["stats", "--json", "--md", "--url", url]);
    assert.equal(conflict.code, 1);
    assert.match(conflict.stderr, /mutually exclusive/);
    assert.equal(conflict.stdout, "");

    const jsonResult = await captureCli(["stats", "--json", "--url", url]);
    assert.equal(jsonResult.code, 0);
    const parsed = JSON.parse(jsonResult.stdout) as KovraMetricsSnapshot;
    assert.equal(parsed.totalTasks, 1);
    assert.equal(parsed.totalRuns, 1);
    assert.equal(parsed.tasksByStatus.DONE, 1);
    assert.equal(parsed.drivers[0].driverId, "codex");

    const mdResult = await captureCli(["stats", "--md", "--url", url]);
    assert.equal(mdResult.code, 0);
    assert.match(mdResult.stdout, /# Kovra Metrics Report/);
    assert.match(mdResult.stdout, /\| Total tasks \| 1 \|/);

    const tableResult = await captureCli(["stats", "--url", url]);
    assert.equal(tableResult.code, 0);
    assert.match(tableResult.stdout, /Kovra Metrics Report/);
    assert.match(tableResult.stdout, /Total tasks +1/);
    assert.doesNotMatch(tableResult.stdout, /# Kovra/);

    const { hostname, port } = new URL(url);
    const flagsResult = await captureCli(["stats", "--json", "--host", hostname, "--port", port]);
    assert.equal(flagsResult.code, 0);
    assert.equal((JSON.parse(flagsResult.stdout) as KovraMetricsSnapshot).totalTasks, 1);

    await server.stop();
    server = undefined;

    const unreachable = await captureCli(["stats", "--json", "--url", url]);
    assert.equal(unreachable.code, 1);
    assert.match(unreachable.stderr, /cannot reach Kovra daemon/);
    assert.equal(unreachable.stdout, "");
  } finally {
    if (server) await server.stop();
    if (runtime) runtime.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
