import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DaemonLeaseConflictError, type KovraSystemEvent } from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function makeTempDir(prefix: string): { repoDir: string; dataDir: string } {
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  return { repoDir, dataDir: join(repoDir, ".kovra") };
}

test("Daemon SQLite lease rejects a second concurrent daemon on the same ledger and releases cleanly on stop", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempDir("kovra-lease-conflict-");
  try {
    const rt1 = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [], useIsolatedWorktree: false });
    const rt2 = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [], useIsolatedWorktree: false });
    const server1 = new KovraDaemonServer(rt1, { host: "127.0.0.1", port: 0, leaseTtlMs: 10_000 });
    const server2 = new KovraDaemonServer(rt2, { host: "127.0.0.1", port: 0, leaseTtlMs: 10_000 });

    try {
      const { url } = await server1.start();
      const healthRes = await fetch(`${url}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; lease: { pid: number; ownerId: string } | null };
      assert.equal(health.ok, true);
      assert.ok(health.lease && health.lease.pid === process.pid, "GET /health must expose active daemon lease");

      // Second daemon targeting the same DB must fail immediately with DaemonLeaseConflictError
      await assert.rejects(() => server2.start(), DaemonLeaseConflictError);

      // Clean shutdown releases lease so server2 can take ownership immediately
      await server1.stop();
      assert.equal(rt1.ledger.getDaemonLease(), undefined, "stop() must release daemon lease");

      const started2 = await server2.start();
      assert.ok(started2.port > 0);
      await server2.stop();
    } finally {
      await server1.stop().catch(() => {});
      await server2.stop().catch(() => {});
      rt1.close();
      rt2.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Dead daemon lease takeover reconciles orphaned RUNNING and STOPPING tasks and supports POST /tasks/:id/resume", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempDir("kovra-lease-recovery-");
  try {
    // 1. Simulate a crashed daemon leaving a dead-PID lease + orphaned RUNNING & STOPPING tasks
    const crashedRt = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [], useIsolatedWorktree: false });
    const deadPid = 999_999_999;
    const acquired = crashedRt.ledger.acquireDaemonLease({
      ownerId: "daemon_crashed_owner",
      pid: deadPid,
      ttlMs: 60_000,
    });
    assert.equal(acquired.acquired, true);

    const runningTask = await crashedRt.orchestrator.createTask({
      repoPath: repoDir,
      goal: "Task interrupted by crash",
      workspaceMode: "local-inplace",
    });
    crashedRt.ledger.createRun({
      id: "run_crashed_1",
      taskId: runningTask.id,
      driverId: "codex",
      role: "implement",
      status: "RUNNING",
      startedAt: Date.now() - 30_000,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    });
    crashedRt.ledger.updateTaskState(runningTask.id, {
      status: "RUNNING",
      activeRunId: "run_crashed_1",
      activeDriverId: "codex",
    });

    const stoppingTask = await crashedRt.orchestrator.createTask({
      repoPath: repoDir,
      goal: "Stopping task left behind by dead daemon",
      workspaceMode: "local-inplace",
    });
    crashedRt.ledger.updateTaskState(stoppingTask.id, { status: "STOPPING" });
    crashedRt.close();

    // 2. Fresh daemon boots -> detects dead PID lease -> takes over -> reconciles BOTH RUNNING & STOPPING!
    const resumedPrompts: string[] = [];
    const driver = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        resumedPrompts.push(input.prompt);
        writeFileSync(join(input.worktreePath, "resumed.txt"), "recovered-ok\n", "utf8");
        yield { type: "completed", summary: "Resumed and completed after crash" };
      },
    });
    const freshRt = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [driver],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });
    const freshServer = new KovraDaemonServer(freshRt, { host: "127.0.0.1", port: 0 });
    const { url } = await freshServer.start();

    try {
      const recRunning = freshRt.ledger.getTask(runningTask.id)!;
      const recStopping = freshRt.ledger.getTask(stoppingTask.id)!;
      assert.equal(recRunning.status, "CANCELLED");
      assert.equal(recRunning.runs[0].status, "INTERRUPTED");
      assert.equal(recStopping.status, "CANCELLED", "Dead-owner takeover must reconcile orphaned STOPPING tasks");

      const stoppingEvents = freshRt.ledger.getTaskEvents(stoppingTask.id, 10);
      const recoverEvt = stoppingEvents.find((e) => e.eventType === "task.recovered");
      assert.ok(recoverEvt, "Recovery audit event must be recorded");
      assert.equal((recoverEvt.payload as Record<string, unknown>).deadOwnerPid, deadPid);

      // 3. Resume the recovered task over HTTP POST /tasks/:id/resume
      const resumeRes = await fetch(`${url}/tasks/${runningTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "Finish the interrupted feature cleanly" }),
      });
      assert.equal(resumeRes.status, 200);
      const resumeBody = (await resumeRes.json()) as { ok: boolean; task: { status: string; runs: unknown[] } };
      assert.equal(resumeBody.ok, true);
      assert.equal(resumeBody.task.status, "READY_FOR_HUMAN");
      assert.equal(resumeBody.task.runs.length, 2);
      assert.ok(resumedPrompts[0]?.includes("Finish the interrupted feature cleanly"));

      // 4. Orphaned STOPPING task without dead-owner takeover requires explicit forceRecoverStopping=true
      const manualStopTask = await freshRt.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Manually forced stopping recovery",
        workspaceMode: "local-inplace",
      });
      freshRt.ledger.updateTaskState(manualStopTask.id, { status: "STOPPING" });

      const blockedRes = await fetch(`${url}/tasks/${manualStopTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(blockedRes.status, 409, "Orphaned STOPPING must not resume silently without forceRecoverStopping");

      const forcedRes = await fetch(`${url}/tasks/${manualStopTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forceRecoverStopping: true }),
      });
      assert.equal(forcedRes.status, 200);
      const forcedBody = (await forcedRes.json()) as { ok: boolean; task: { status: string } };
      assert.equal(forcedBody.ok, true);
      assert.equal(forcedBody.task.status, "READY_FOR_HUMAN");
    } finally {
      await freshServer.stop();
      freshRt.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Expired remote-host daemon lease is taken over cleanly", () => {
  const { repoDir, dataDir } = makeTempDir("kovra-lease-expired-");
  try {
    const rt = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [], useIsolatedWorktree: false });
    try {
      const now = Date.now();
      const first = rt.ledger.acquireDaemonLease({
        ownerId: "remote_owner",
        pid: 12345,
        host: "other-machine.local",
        ttlMs: 5000,
        now: now - 10_000,
      });
      assert.equal(first.acquired, true);

      const second = rt.ledger.acquireDaemonLease({
        ownerId: "local_owner",
        pid: process.pid,
        ttlMs: 10_000,
        now,
      });
      assert.equal(second.acquired, true);
      assert.equal(second.replacedDeadOwner?.ownerId, "remote_owner");
      assert.equal(second.replacedOwnerReason, "expired");
      assert.equal(rt.ledger.getDaemonLease()?.ownerId, "local_owner");
    } finally {
      rt.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Expired lease takeover preserves STOPPING invariant, resume rejects DONE/busy-DAG, and heartbeat detects lease loss", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempDir("kovra-lease-guards-");
  try {
    // 1. Seed an expired remote lease + an orphaned STOPPING task (owner PID NOT confirmed dead locally)
    const seedRt = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [], useIsolatedWorktree: false });
    seedRt.ledger.acquireDaemonLease({
      ownerId: "remote_frozen_owner",
      pid: 55555,
      host: "remote-box.local",
      ttlMs: 2000,
      now: Date.now() - 10_000,
    });
    const stoppingTask = await seedRt.orchestrator.createTask({
      repoPath: repoDir,
      goal: "STOPPING task under expired remote lease",
      workspaceMode: "local-inplace",
    });
    seedRt.ledger.updateTaskState(stoppingTask.id, { status: "STOPPING" });

    const doneTask = await seedRt.orchestrator.createTask({
      repoPath: repoDir,
      goal: "Already finished task",
      workspaceMode: "local-inplace",
    });
    seedRt.ledger.updateTaskState(doneTask.id, { status: "DONE" });
    seedRt.close();

    // 2. Start daemon with short leaseTtlMs so we can test heartbeat lease loss quickly
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    const slowDriver = new MockDriver({
      id: "codex",
      handler: async function* () {
        yield { type: "session_started" };
        await workerGate;
        yield { type: "completed", summary: "slow done" };
      },
    });
    const rt = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [slowDriver],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });
    const leaseEvents: KovraSystemEvent[] = [];
    rt.bus.onAll((e) => {
      if (e.type === "daemon.lease_lost") leaseEvents.push(e);
    });
    const server = new KovraDaemonServer(rt, { host: "127.0.0.1", port: 0, leaseTtlMs: 2000 });
    const { url } = await server.start();

    try {
      // Expired (not dead local PID) takeover must NOT auto-clear STOPPING
      assert.equal(
        rt.ledger.getTask(stoppingTask.id)?.status,
        "STOPPING",
        "Expired remote/unconfirmed lease must preserve STOPPING until explicit forceRecoverStopping",
      );

      // Resuming a DONE task must return 409
      const doneRes = await fetch(`${url}/tasks/${doneTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(doneRes.status, 409, "POST /tasks/:id/resume must reject DONE tasks with 409");

      // Create a 1-node DAG, start it async, and assert a second async resume returns 409
      const dag = await rt.orchestrator.createTaskDag({
        repoPath: repoDir,
        goal: "Busy DAG resume guard",
        nodes: [{ key: "a", goal: "Slow DAG child" }],
      });
      const firstResume = await fetch(`${url}/tasks/${dag.parentTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ async: true }),
      });
      assert.equal(firstResume.status, 202);

      // Wait briefly until DAG registers active
      for (let i = 0; i < 40 && !rt.orchestrator.dag.isDagActive(dag.parentTask.id); i += 1) {
        await delay(25);
      }
      const busyResume = await fetch(`${url}/tasks/${dag.parentTask.id}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ async: true }),
      });
      assert.equal(busyResume.status, 409, "Async DAG resume while already running must return 409");

      releaseWorker();
      for (let i = 0; i < 80 && rt.orchestrator.dag.isDagActive(dag.parentTask.id); i += 1) {
        await delay(25);
      }

      // Simulate lease stolen by another daemon after expiry -> heartbeat must detect & report leaseLost
      const stolen = rt.ledger.acquireDaemonLease({
        ownerId: "daemon_usurper",
        pid: process.pid,
        ttlMs: 30_000,
        now: Date.now() + 60_000,
      });
      assert.equal(stolen.acquired, true);

      for (let i = 0; i < 40 && leaseEvents.length === 0; i += 1) {
        await delay(50);
      }
      assert.equal(leaseEvents.length, 1, "Heartbeat must emit daemon.lease_lost when renewal fails");
      const healthRes = await fetch(`${url}/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { ok: boolean; leaseLost: boolean };
      assert.equal(health.ok, false);
      assert.equal(health.leaseLost, true);
    } finally {
      releaseWorker();
      await server.stop();
      rt.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
