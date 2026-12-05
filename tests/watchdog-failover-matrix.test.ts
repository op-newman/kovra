import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  AgentDriver,
  DriverHealth,
  KovraSystemEvent,
  NormalizedAgentEvent,
  WorkerRunInput,
} from "../packages/core/src/index.ts";
import { parseRetryAfterSec, RunWatchdog, TaskBusyError } from "../packages/core/src/index.ts";
import { createKovraRuntime } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function makeTempWorkspace(prefix: string): { repoDir: string; dataDir: string } {
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  return { repoDir, dataDir: join(repoDir, ".kovra") };
}

function makeAbortAwareDriver(options: {
  id: string;
  costTier?: 1 | 2 | 3;
  run: (input: WorkerRunInput) => AsyncIterable<NormalizedAgentEvent>;
  onInterrupt?: (runId: string) => Promise<void> | void;
}): AgentDriver {
  return {
    profile: {
      id: options.id,
      displayName: `Test (${options.id})`,
      protocol: "mock",
      costTier: options.costTier ?? 1,
      qualityTier: 2,
      strengths: ["implement", "fix", "review"],
    },
    async probeHealth(): Promise<DriverHealth> {
      return { driverId: options.id, available: true, protocol: "mock", version: "1.0.0" };
    },
    startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
      return options.run(input);
    },
    async interrupt(runId: string): Promise<void> {
      await options.onInterrupt?.(runId);
    },
  };
}

test("Matrix 1a: real stall timer waits for old worker exit before launching backup and emits causal events", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-1a-");
  let primaryExited = false;
  let backupStartedWhilePrimaryAlive = false;
  let releasePrimaryCleanup!: () => void;
  const primaryCleanupGate = new Promise<void>((resolve) => {
    releasePrimaryCleanup = resolve;
  });

  try {
    const primary = makeAbortAwareDriver({
      id: "claude-code",
      costTier: 1,
      run: async function* (input) {
        yield { type: "session_started" };
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) resolve();
          else input.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        // Simulate delayed process exit after receiving abort/interrupt
        setTimeout(() => releasePrimaryCleanup(), 80);
        await primaryCleanupGate;
        primaryExited = true;
      },
    });
    const backup = new MockDriver({
      id: "codex",
      costTier: 2,
      handler: async function* () {
        if (!primaryExited) backupStartedWhilePrimaryAlive = true;
        yield { type: "completed", summary: "Backup completed cleanly after primary exited" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [primary, backup],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        watchdog: { stallTimeoutMs: 220, loopThreshold: 3, defaultCooldownSec: 60 },
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["claude-code", "codex"],
          roleBindings: { implement: "claude-code" },
          maxFailovers: 2,
          defaultCooldownSec: 60,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });
    const events: KovraSystemEvent[] = [];
    runtime.bus.onAll((e) => events.push(e));

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Recover from real stall timeout",
        workspaceMode: "local-inplace",
      });
      const finished = await runtime.orchestrator.runTask(task.id);
      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(primaryExited, true);
      assert.equal(backupStartedWhilePrimaryAlive, false, "Backup must NEVER start before old worker exits");
      assert.equal(finished.runs.length, 2);
      assert.equal(finished.runs[0].status, "FAILED_STALL");
      assert.equal(finished.runs[1].status, "COMPLETED");

      // Matrix 7: verify causal event ordering & zero duplicates
      const alertIdx = events.findIndex((e) => e.type === "watchdog.alert" && e.data.reason === "STALL_TIMEOUT");
      const firstFinishIdx = events.findIndex((e) => e.type === "run.finished" && e.runId === finished.runs[0].id);
      const cooldownIdx = events.findIndex((e) => e.type === "driver.cooldown" && e.driverId === "claude-code");
      const handoffIdx = events.findIndex((e) => e.type === "handoff.triggered");
      const secondStartIdx = events.findIndex((e) => e.type === "run.started" && e.runId === finished.runs[1].id);
      const secondFinishIdx = events.findIndex((e) => e.type === "run.finished" && e.runId === finished.runs[1].id);

      assert.ok(alertIdx >= 0, "STALL_TIMEOUT must emit watchdog.alert");
      assert.ok(firstFinishIdx > alertIdx, "run.finished must follow watchdog.alert");
      assert.ok(cooldownIdx > firstFinishIdx, "driver.cooldown must follow run.finished");
      assert.ok(handoffIdx > cooldownIdx, "handoff.triggered must follow driver.cooldown");
      assert.ok(secondStartIdx > handoffIdx, "backup run.started must follow handoff.triggered");
      assert.ok(secondFinishIdx > secondStartIdx, "backup run.finished must follow run.started");
      assert.equal(events.filter((e) => e.type === "run.finished").length, 2, "Exactly one run.finished per run");
      assert.equal(events.filter((e) => e.type === "watchdog.alert").length, 1, "No duplicate watchdog.alert");
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Matrix 1b: unresponsive worker keeps execution lease locked and blocks backup until it exits", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-1b-");
  let releaseStubborn!: () => void;
  const stubbornGate = new Promise<void>((resolve) => {
    releaseStubborn = resolve;
  });
  let backupStarted = false;

  try {
    const stubborn = makeAbortAwareDriver({
      id: "claude-code",
      costTier: 1,
      run: async function* () {
        yield { type: "session_started" };
        // Deliberately ignores abort until test releases stubbornGate
        await stubbornGate;
      },
    });
    const backup = new MockDriver({
      id: "codex",
      costTier: 2,
      handler: async function* () {
        backupStarted = true;
        yield { type: "completed", summary: "Backup ran after release" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [stubborn, backup],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        watchdog: { stallTimeoutMs: 180, loopThreshold: 3, defaultCooldownSec: 60 },
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["claude-code", "codex"],
          roleBindings: { implement: "claude-code" },
          maxFailovers: 1,
          defaultCooldownSec: 60,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Unresponsive worker lease test",
        workspaceMode: "local-inplace",
      });
      const runPromise = runtime.orchestrator.runTask(task.id);
      // Wait well past stallTimeoutMs while stubborn worker still refuses to exit
      await delay(380);
      assert.equal(backupStarted, false, "Backup must not launch while stubborn primary has not exited");
      assert.throws(() => runtime.orchestrator.assertTaskAvailable(task.id), TaskBusyError);

      releaseStubborn();
      const finished = await runPromise;
      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(backupStarted, true);
    } finally {
      releaseStubborn();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Matrix 2: premature EOF (missing completed event), fatal error, and thrown stream never produce false success", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-2-");

  try {
    const eofDriver = new MockDriver({
      id: "eof-driver",
      handler: async function* () {
        yield { type: "session_started" };
        yield { type: "message", text: "Halfway through work..." };
        // Ends cleanly WITHOUT emitting `completed`!
      },
    });
    const throwingDriver = new MockDriver({
      id: "throw-driver",
      handler: async function* () {
        yield { type: "session_started" };
        throw new Error("Unexpected transport disconnect");
      },
    });
    const healthyBackup = new MockDriver({
      id: "codex",
      costTier: 2,
      handler: async function* () {
        yield { type: "completed", summary: "Recovered cleanly" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [eofDriver, throwingDriver, healthyBackup],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["eof-driver", "codex"],
          maxFailovers: 0,
          defaultCooldownSec: 10,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });

    try {
      // 2a: EOF with maxFailovers=0 MUST fail (zero false success)
      const taskNoRetry = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "EOF with no failover",
        workspaceMode: "local-inplace",
        routingPolicy: { preferredOrder: ["eof-driver"], maxFailovers: 0 },
      });
      await assert.rejects(() => runtime.orchestrator.runTask(taskNoRetry.id, { driverId: "eof-driver" }), /Exceeded max failovers/);
      const failedTask = runtime.ledger.getTask(taskNoRetry.id)!;
      assert.equal(failedTask.status, "FAILED");
      assert.equal(failedTask.runs.at(-1)?.status, "FAILED_ERROR");
      assert.match(failedTask.runs.at(-1)?.errorMessage ?? "", /without a completed event/i);

      // 2b: EOF with maxFailovers=1 fails over to healthy backup
      const taskEofFailover = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "EOF failover recovery",
        workspaceMode: "local-inplace",
        routingPolicy: { preferredOrder: ["eof-driver", "codex"], maxFailovers: 1 },
      });
      const recoveredEof = await runtime.orchestrator.runTask(taskEofFailover.id, { driverId: "eof-driver" });
      assert.equal(recoveredEof.status, "READY_FOR_HUMAN");
      assert.equal(recoveredEof.runs[0].status, "FAILED_ERROR");
      assert.equal(recoveredEof.runs[1].driverId, "codex");
      assert.equal(recoveredEof.runs[1].status, "COMPLETED");

      // 2c: Stream throw fails over cleanly and emits run.finished
      const events: KovraSystemEvent[] = [];
      runtime.bus.onAll((e) => events.push(e));
      const taskThrow = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Thrown stream failover",
        workspaceMode: "local-inplace",
        routingPolicy: { preferredOrder: ["throw-driver", "codex"], maxFailovers: 1 },
      });
      const recoveredThrow = await runtime.orchestrator.runTask(taskThrow.id, { driverId: "throw-driver" });
      assert.equal(recoveredThrow.status, "READY_FOR_HUMAN");
      assert.equal(recoveredThrow.runs[0].status, "FAILED_ERROR");
      assert.equal(
        events.some((e) => e.type === "run.finished" && e.runId === recoveredThrow.runs[0].id),
        true,
        "Thrown stream run must still emit run.finished",
      );
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Matrix 3: plain error text 429 + Retry-After respects exact cooldown, and exhausted fleet settles cleanly as FAILED", { timeout: 15000 }, async () => {
  assert.equal(parseRetryAfterSec("HTTP 429 Too Many Requests; Retry-After: 17s"), 17);
  assert.equal(parseRetryAfterSec("rate limit exceeded, try again in 2 minutes"), 120);
  assert.equal(parseRetryAfterSec("retry_delay_ms: 4500"), 5);

  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-3-");
  try {
    const rateLimited = new MockDriver({
      id: "claude-code",
      costTier: 1,
      handler: async function* () {
        yield { type: "error", fatal: false, message: "HTTP 429 Too Many Requests (Retry-After: 17s)" };
      },
    });
    const alsoLimited = new MockDriver({
      id: "codex",
      costTier: 2,
      handler: async function* () {
        yield { type: "quota_error", rawMessage: "Insufficient quota balance", retryAfterSec: 25 };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [rateLimited, alsoLimited],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        watchdog: { stallTimeoutMs: 5000, loopThreshold: 3, defaultCooldownSec: 600 },
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["claude-code", "codex"],
          roleBindings: { implement: "claude-code" },
          maxFailovers: 3,
          defaultCooldownSec: 600,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });

    try {
      const before = Date.now();
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "All drivers rate limited",
        workspaceMode: "local-inplace",
      });
      await assert.rejects(() => runtime.orchestrator.runTask(task.id), /No available agent drivers|Exceeded max failovers/i);
      const settled = runtime.ledger.getTask(task.id)!;
      assert.equal(settled.status, "FAILED", "Must never remain stuck in HANDING_OFF or RUNNING");
      assert.equal(runtime.orchestrator.getActiveTaskIds().length, 0);

      const cdClaude = runtime.ledger.getActiveCooldown("claude-code");
      const cdCodex = runtime.ledger.getActiveCooldown("codex");
      assert.ok(cdClaude, "claude-code cooldown must be recorded");
      assert.ok(cdCodex, "codex cooldown must be recorded");
      const claudeRemainSec = (cdClaude.untilTs - before) / 1000;
      const codexRemainSec = (cdCodex.untilTs - before) / 1000;
      assert.ok(claudeRemainSec >= 14 && claudeRemainSec <= 22, `Expected ~17s Retry-After cooldown, got ${claudeRemainSec}s`);
      assert.ok(codexRemainSec >= 22 && codexRemainSec <= 30, `Expected ~25s Retry-After cooldown, got ${codexRemainSec}s`);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Matrix 4: maxFailovers=0 and maxFailovers=1 enforce strict bounds and exclude failed drivers", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-4-");
  const called: string[] = [];
  const makeFailing = (id: string) =>
    new MockDriver({
      id,
      handler: async function* () {
        called.push(id);
        yield { type: "error", fatal: true, message: `${id} crashed` };
      },
    });

  try {
    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [makeFailing("d1"), makeFailing("d2"), makeFailing("d3")],
      useIsolatedWorktree: false,
      configOverrides: {
        autoVerify: false,
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["d1", "d2", "d3"],
          maxFailovers: 1,
          defaultCooldownSec: 0,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });
    const events: KovraSystemEvent[] = [];
    runtime.bus.onAll((e) => events.push(e));

    try {
      // maxFailovers=0 -> only d1 runs, zero handoff.triggered
      const t0 = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Zero failover bound",
        workspaceMode: "local-inplace",
        routingPolicy: { preferredOrder: ["d1", "d2", "d3"], maxFailovers: 0 },
      });
      await assert.rejects(() => runtime.orchestrator.runTask(t0.id), /Exceeded max failovers \(0\)/);
      assert.deepEqual(called, ["d1"]);
      assert.equal(events.filter((e) => e.taskId === t0.id && e.type === "handoff.triggered").length, 0);
      assert.equal(runtime.ledger.getTask(t0.id)!.status, "FAILED");

      // maxFailovers=1 -> d1 fails -> d2 runs and fails -> d3 NEVER starts
      runtime.ledger.clearDriverCooldown("d1");
      called.length = 0;
      const t1 = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Single failover bound",
        workspaceMode: "local-inplace",
        routingPolicy: { preferredOrder: ["d1", "d2", "d3"], maxFailovers: 1 },
      });
      await assert.rejects(() => runtime.orchestrator.runTask(t1.id), /Exceeded max failovers \(1\)/);
      assert.deepEqual(called, ["d1", "d2"], "d1 excluded after failover; d3 must not run beyond maxFailovers=1");
      assert.equal(runtime.ledger.getTask(t1.id)!.status, "FAILED");
      assert.equal(runtime.orchestrator.getActiveTaskIds().length, 0);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Matrix 5: long paginated shell reads do NOT false-trigger loop, while real loops and monologue spin DO trigger", () => {
  const budget = { spentCostUsd: 0, spentTurns: 0 };
  const wd = new RunWatchdog({
    stallTimeoutMs: 60000,
    loopThreshold: 3,
    repeatActionThreshold: 3,
    monologueThreshold: 4,
    defaultCooldownSec: 60,
  });

  // 5a: Distinct long commands (>240 chars) sharing a 200-char prefix must NOT trigger false loop
  const prefix = `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command "Get-Content -Path 'D:\\Users\\H0630\\Desktop\\super-agent\\kovra\\packages\\web\\public\\index.html' -Encoding UTF8 | Select-Object -First 80`;
  for (const skip of [0, 80, 160, 240, 320]) {
    assert.equal(
      wd.inspectEvent({ type: "tool_call", tool: "shell", args: { command: `${prefix} -Skip ${skip}"` } }, budget).action,
      "continue",
    );
    assert.equal(
      wd.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: `<!doctype html>\n<!-- chunk ${skip} -->` }, budget).action,
      "continue",
    );
  }

  // 5b: 3x identical ok:true action-observation stagnation triggers LOOP_STUCK
  let verdict = wd.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls -la" } }, budget);
  assert.equal(verdict.action, "continue");
  assert.equal(wd.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.txt\nb.txt" }, budget).action, "continue");
  wd.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls -la" } }, budget);
  assert.equal(wd.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.txt\nb.txt" }, budget).action, "continue");
  wd.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls -la" } }, budget);
  verdict = wd.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.txt\nb.txt" }, budget);
  assert.equal(verdict.action, "failover");
  assert.equal(verdict.reason, "LOOP_STUCK");

  // 5c: Monologue idle spin triggers LOOP_STUCK
  const wdMono = new RunWatchdog({
    stallTimeoutMs: 60000,
    loopThreshold: 3,
    monologueThreshold: 4,
    defaultCooldownSec: 60,
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(wdMono.inspectEvent({ type: "message", text: `thinking ${i}`, final: false }, budget).action, "continue");
  }
  const monoVerdict = wdMono.inspectEvent({ type: "message", text: "still talking", final: false }, budget);
  assert.equal(monoVerdict.action, "failover");
  assert.equal(monoVerdict.reason, "LOOP_STUCK");
});

test("Matrix 6: cancellation during watchdog alert hook prevents handoff and successor worker", { timeout: 15000 }, async () => {
  const { repoDir, dataDir } = makeTempWorkspace("kovra-wd-6-");
  let hookEntered!: () => void;
  const hookEnteredPromise = new Promise<void>((resolve) => {
    hookEntered = resolve;
  });
  let releaseHook!: () => void;
  const hookReleasePromise = new Promise<void>((resolve) => {
    releaseHook = resolve;
  });
  let backupRan = false;

  try {
    const primary = new MockDriver({
      id: "claude-code",
      costTier: 1,
      handler: async function* () {
        yield { type: "quota_error", rawMessage: "429 rate limit", retryAfterSec: 30 };
      },
    });
    const backup = new MockDriver({
      id: "codex",
      costTier: 2,
      handler: async function* () {
        backupRan = true;
        yield { type: "completed", summary: "Should never run" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [primary, backup],
      useIsolatedWorktree: false,
      hooks: [
        {
          name: "pause-on-alert",
          async onWatchdogAlert() {
            hookEntered();
            await hookReleasePromise;
          },
        },
      ],
      configOverrides: {
        autoVerify: false,
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["claude-code", "codex"],
          roleBindings: { implement: "claude-code" },
          maxFailovers: 2,
          defaultCooldownSec: 30,
        },
        brain: { enabled: false, baseUrl: "http://unused", apiKey: "", model: "unused", eventBatchWindowMs: 60000 },
        notifications: { enabled: false },
      },
    });
    const events: KovraSystemEvent[] = [];
    runtime.bus.onAll((e) => events.push(e));

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Cancel mid watchdog alert",
        workspaceMode: "local-inplace",
      });
      const running = runtime.orchestrator.runTask(task.id);
      await hookEnteredPromise;
      await runtime.orchestrator.cancelTask(task.id, "User cancelled during alert");
      releaseHook();
      const finished = await running;
      assert.equal(finished.status, "CANCELLED");
      assert.equal(backupRan, false, "Backup worker must never start after cancellation");
      assert.equal(events.some((e) => e.type === "handoff.triggered"), false, "No handoff.triggered after cancellation");
    } finally {
      releaseHook();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
