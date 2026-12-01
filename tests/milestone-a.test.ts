import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createLlmHandoffSummarizer,
  detectWorkspaceOscillation,
  extractVerificationExcerpt,
  HandoffCompiler,
  renderHandoffPrompt,
  RunWatchdog,
  type OpenAiChatMessage,
} from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-ma-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });

  writeFileSync(join(dir, "app.mjs"), `export const VERSION = "v0";\n`, "utf8");
  writeFileSync(join(dir, "legacy.txt"), `old file to delete\n`, "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

test("hidden-ref checkpoints capture exact per-run diffs without polluting git log and support exact rollback + cleanup", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  let callCount = 0;

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        callCount += 1;
        yield { type: "session_started" };
        if (callCount === 1) {
          // Run 1: clean edits (modify app.mjs, create helper.mjs, delete legacy.txt)
          writeFileSync(join(input.worktreePath, "app.mjs"), `export const VERSION = "v1-good";\n`, "utf8");
          writeFileSync(join(input.worktreePath, "helper.mjs"), `export const ok = true;\n`, "utf8");
          unlinkSync(join(input.worktreePath, "legacy.txt"));
          yield { type: "completed", summary: "Run 1 built v1-good cleanly." };
        } else {
          // Run 2: destructive bad edits (corrupt app.mjs + leave junk.tmp)
          writeFileSync(join(input.worktreePath, "app.mjs"), `export const VERSION = "BROKEN-V2";\n`, "utf8");
          writeFileSync(join(input.worktreePath, "junk.tmp"), `bad temp garbage\n`, "utf8");
          yield { type: "completed", summary: "Run 2 broke app.mjs and added junk.tmp." };
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const server = new KovraDaemonServer(runtime, { port: 0 });
    const { url } = await server.start();

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Upgrade app.mjs safely",
      });

      const initialCommitCount = Number(
        execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: task.worktreePath, encoding: "utf8" }).trim(),
      );

      // Run 1
      const afterRun1 = await runtime.orchestrator.runTask(task.id, { driverId: "codex" });
      assert.equal(afterRun1.runs.length, 1);
      const run1 = afterRun1.runs[0];
      assert.ok(run1.baseCheckpointRef?.startsWith("refs/kovra/checkpoints/"));
      assert.ok(run1.checkpointRef?.startsWith("refs/kovra/checkpoints/"));
      assert.ok(run1.checkpointTreeSha && run1.checkpointTreeSha.length >= 40);

      // Run 2 (bad edit)
      const afterRun2 = await runtime.orchestrator.dispatch(task.id, {
        driverId: "codex",
        instruction: "Try risky refactor",
      });
      assert.equal(afterRun2.runs.length, 2);
      const run2 = afterRun2.runs[1];

      // 1. ZERO branch commit pollution!
      const afterCommitCount = Number(
        execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: task.worktreePath, encoding: "utf8" }).trim(),
      );
      assert.equal(afterCommitCount, initialCommitCount, "Hidden checkpoints must NOT add commits to branch HEAD");

      // 2. Per-run diffs are completely isolated via HTTP API!
      const diff1Res = await fetch(`${url}/tasks/${task.id}/runs/${run1.id}/diff`);
      assert.equal(diff1Res.status, 200);
      const { diff: diff1 } = (await diff1Res.json()) as { diff: { ok: boolean; changedFiles: string[]; diffExcerpt: string } };
      assert.equal(diff1.ok, true);
      assert.equal(diff1.changedFiles.includes("helper.mjs"), true);
      assert.equal(diff1.changedFiles.includes("legacy.txt"), true);
      assert.equal(diff1.changedFiles.includes("junk.tmp"), false);

      const diff2Res = await fetch(`${url}/tasks/${task.id}/runs/${run2.id}/diff`);
      assert.equal(diff2Res.status, 200);
      const { diff: diff2 } = (await diff2Res.json()) as { diff: { ok: boolean; changedFiles: string[]; diffExcerpt: string } };
      assert.equal(diff2.ok, true);
      assert.equal(diff2.changedFiles.includes("app.mjs"), true);
      assert.equal(diff2.changedFiles.includes("junk.tmp"), true);
      assert.equal(diff2.changedFiles.includes("helper.mjs"), false);

      // 3. Roll back to Run 1's healthy checkpoint via HTTP API!
      const rbRes = await fetch(`${url}/tasks/${task.id}/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetRunId: run1.id, reason: "Run 2 corrupted app.mjs" }),
      });
      assert.equal(rbRes.status, 200);
      const rbBody = (await rbRes.json()) as { ok: boolean; discardedRunIds: string[]; task: { deadEnds: Array<{ reason: string }> } };
      assert.equal(rbBody.ok, true);
      assert.deepEqual(rbBody.discardedRunIds, [run2.id]);
      assert.equal(rbBody.task.deadEnds.length, 1);
      assert.match(rbBody.task.deadEnds[0].reason, /Run 2 corrupted app\.mjs/);

      // Verify worktree files match Run 1 EXACTLY (add, modify, delete, and junk cleanup)!
      assert.match(readFileSync(join(task.worktreePath, "app.mjs"), "utf8"), /v1-good/);
      assert.equal(existsSync(join(task.worktreePath, "helper.mjs")), true);
      assert.equal(existsSync(join(task.worktreePath, "legacy.txt")), false);
      assert.equal(existsSync(join(task.worktreePath, "junk.tmp")), false);

      // 4. Cleaning up the worktree also purges hidden checkpoint refs (zero leaked refs)!
      await runtime.workspace.removeWorktree(task.repoPath, task.worktreePath, task.branchName);
      const leftoverRefs = execFileSync(
        "git",
        ["for-each-ref", `refs/kovra/checkpoints/${task.id}/`],
        { cwd: repoDir, encoding: "utf8" },
      ).trim();
      assert.equal(leftoverRefs, "", "Cleanup must delete all hidden checkpoint refs for the task");
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Watchdog 2.0 detects action-observation stagnation, monologue spin, and cross-run workspace oscillation failover", async () => {
  const budget = { spentCostUsd: 0, spentTurns: 0 };

  // 1. Action-Observation stagnation (even with ok=true)
  const wd1 = new RunWatchdog({
    stallTimeoutMs: 60_000,
    loopThreshold: 5,
    defaultCooldownSec: 60,
    repeatActionThreshold: 3,
  });
  let verdict = wd1.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls" } }, budget);
  assert.equal(verdict.action, "continue");
  verdict = wd1.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.ts\nb.ts" }, budget);
  assert.equal(verdict.action, "continue");
  wd1.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls" } }, budget);
  wd1.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.ts\nb.ts" }, budget);
  wd1.inspectEvent({ type: "tool_call", tool: "shell", args: { command: "ls" } }, budget);
  verdict = wd1.inspectEvent({ type: "tool_result", tool: "shell", ok: true, outputSnippet: "a.ts\nb.ts" }, budget);
  assert.equal(verdict.action, "failover");
  assert.equal(verdict.reason, "LOOP_STUCK");
  assert.match(verdict.detail ?? "", /stagnation/i);

  // 2. Monologue idle spin
  const wd2 = new RunWatchdog({
    stallTimeoutMs: 60_000,
    loopThreshold: 5,
    defaultCooldownSec: 60,
    monologueThreshold: 4,
  });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(wd2.inspectEvent({ type: "message", text: `Thinking aloud ${i}` }, budget).action, "continue");
  }
  const monoVerdict = wd2.inspectEvent({ type: "message", text: "Still talking without calling tools" }, budget);
  assert.equal(monoVerdict.action, "failover");
  assert.equal(monoVerdict.reason, "LOOP_STUCK");
  assert.match(monoVerdict.detail ?? "", /monologue/i);

  // 3. Cross-run workspace oscillation pure unit check (A -> B -> A)
  const oscCycle = detectWorkspaceOscillation([
    { id: "r1", taskId: "t", driverId: "codex", role: "implement", status: "COMPLETED", startedAt: 1, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, checkpointTreeSha: "aaa111", verifiedOk: false },
    { id: "r2", taskId: "t", driverId: "codex", role: "implement", status: "COMPLETED", startedAt: 2, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, checkpointTreeSha: "bbb222", verifiedOk: false },
    { id: "r3", taskId: "t", driverId: "codex", role: "implement", status: "COMPLETED", startedAt: 3, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }, checkpointTreeSha: "aaa111", verifiedOk: false },
  ]);
  assert.equal(oscCycle.oscillating, true);
  assert.equal(oscCycle.kind, "cycle");
  assert.equal(oscCycle.matchingRunId, "r1");

  // 4. End-to-end zero-progress oscillation auto-failover from stuck codex -> healthy claude-code!
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  try {
    const stuckCodex = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        yield { type: "session_started" };
        // Always writes the exact same broken content -> identical treeSha across runs!
        writeFileSync(join(input.worktreePath, "app.mjs"), `export const VERSION = "still-broken";\n`, "utf8");
        yield { type: "completed", summary: "Tried fixing app.mjs" };
      },
    });
    const fixerClaude = new MockDriver({
      id: "claude-code",
      costTier: 3,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        yield { type: "session_started" };
        writeFileSync(join(input.worktreePath, "app.mjs"), `export const VERSION = "FIXED";\n`, "utf8");
        yield { type: "completed", summary: "Fixed VERSION to FIXED" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [stuckCodex, fixerClaude],
    });
    const alerts: Array<Record<string, unknown>> = [];
    runtime.bus.on("watchdog.alert", (e) => alerts.push(e.data));

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Set VERSION to FIXED",
        verifyCommand: 'node -e "import(\'./app.mjs\').then(m => { if (m.VERSION !== \'FIXED\') process.exit(1); })"',
      });
      const finished = await runtime.orchestrator.runTask(task.id);
      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(finished.runs.at(-1)?.driverId, "claude-code", "Oscillation must trigger failover to claude-code");
      assert.equal(alerts.some((a) => a.oscillationKind === "zero_progress"), true);
      assert.equal(finished.deadEnds.length >= 1, true);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Handoff Compiler 2.0 preserves verification failure tail and synthesizes LLM semantic summary with graceful fallback", async () => {
  const noisyHead = "startup warning line\n".repeat(250);
  const crucialTail = "AssertionError: expected 42 to equal 99 at math.test.ts:48\n";
  const excerpt = extractVerificationExcerpt(
    {
      command: "node --test",
      ok: false,
      exitCode: 1,
      durationMs: 120,
      stdout: noisyHead,
      stderr: crucialTail,
      ranAt: Date.now(),
    },
    600,
  );
  assert.match(excerpt, /AssertionError: expected 42 to equal 99/, "Must preserve trailing failure assertion");

  const compiler = new HandoffCompiler(
    createLlmHandoffSummarizer(
      () => async () => ({
        finishReason: "stop",
        message: {
          role: "assistant",
          content: JSON.stringify({
            semanticSummary: "- Core parser done.\n- Remaining bug: off-by-one in math.test.ts:48.",
            nextStepInstruction: "Fix off-by-one error in math.mjs and re-run node --test.",
          }),
        },
      }),
      { minSignalChars: 10 },
    ),
  );

  const pack = await compiler.compile({
    task: {
      id: "task_h2",
      repoPath: "/tmp/repo",
      worktreePath: "/tmp/wt",
      branchName: "kovra/task_h2",
      goal: "Fix math parser",
      acceptanceCriteria: [],
      status: "HANDING_OFF",
      routingPolicy: { strategy: "priority", preferredOrder: ["codex"] },
      budget: { spentCostUsd: 0, spentTurns: 0 },
      decisions: [],
      deadEnds: [],
      handoffHistory: [],
      runs: [],
      escalations: [],
      consultations: [],
      createdAt: 1,
      updatedAt: 1,
    },
    fromDriver: "claude-code",
    toDriver: "codex",
    reason: "RATE_LIMITED",
    snapshot: {
      capturedAt: Date.now(),
      gitCommit: "abc1234",
      branchName: "kovra/task_h2",
      isGitRepo: true,
      changedFiles: ["math.mjs"],
      untrackedFiles: [],
      diffStat: "math.mjs | 4 ++--",
      diffExcerpt: "diff --git a/math.mjs b/math.mjs\n+export const x = 42;",
    },
    recentEvents: [],
    repoMemory: [],
  });

  assert.match(pack.semanticSummary ?? "", /off-by-one/);
  assert.match(pack.nextStepInstruction, /Fix off-by-one/);
  const rendered = renderHandoffPrompt(pack, "fix");
  assert.match(rendered, /## Executive Handoff Brief \(Synthesized\)/);

  // Verify graceful fallback when summarizer throws
  const failingCompiler = new HandoffCompiler(
    createLlmHandoffSummarizer(
      () => async () => {
        throw new Error("Upstream LLM offline");
      },
      { minSignalChars: 10 },
    ),
  );
  const fallbackPack = await failingCompiler.compile({
    task: {
      id: "task_h2b",
      repoPath: "/tmp/repo",
      worktreePath: "/tmp/wt",
      branchName: "kovra/task_h2b",
      goal: "Fix math parser",
      acceptanceCriteria: [],
      status: "HANDING_OFF",
      routingPolicy: { strategy: "priority", preferredOrder: ["codex"] },
      budget: { spentCostUsd: 0, spentTurns: 0 },
      decisions: [],
      deadEnds: [],
      handoffHistory: [],
      runs: [],
      escalations: [],
      consultations: [],
      createdAt: 1,
      updatedAt: 1,
    },
    fromDriver: "claude-code",
    reason: "RATE_LIMITED",
    snapshot: {
      capturedAt: Date.now(),
      gitCommit: "abc1234",
      branchName: "kovra/task_h2b",
      isGitRepo: true,
      changedFiles: [],
      untrackedFiles: [],
      diffStat: "",
      diffExcerpt: "x".repeat(500),
    },
    recentEvents: [],
    repoMemory: [],
  });
  assert.equal(fallbackPack.semanticSummary, undefined);
  assert.match(fallbackPack.nextStepInstruction, /hit a quota\/rate limit/i);
});

test("Super Brain Rolling Context Compaction folds older turns into durable SQLite memory without losing early constraints", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  const seenSystemPrompts: string[] = [];
  const seenMessageCounts: number[] = [];

  try {
    const mockCompleter = async ({ messages }: { messages: OpenAiChatMessage[] }) => {
      const sys = String(messages[0]?.content ?? "");
      if (sys.includes("compacting earlier Super-Agent orchestrator conversation history")) {
        const userPayload = String(messages[1]?.content ?? "");
        const hasRule = userPayload.includes("CRITICAL_RULE: Never touch billing.ts");
        return {
          finishReason: "stop",
          message: {
            role: "assistant" as const,
            content: hasRule
              ? "- User constraint preserved: CRITICAL_RULE: Never touch billing.ts.\n- Earlier turns completed cleanly."
              : "- Earlier turns compacted.",
          },
        };
      }
      seenSystemPrompts.push(sys);
      seenMessageCounts.push(messages.length);
      return {
        finishReason: "stop",
        message: { role: "assistant" as const, content: `Ack turn ${seenSystemPrompts.length}` },
      };
    };

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [],
      configOverrides: {
        brain: {
          enabled: true,
          baseUrl: "http://mock",
          apiKey: "mock",
          model: "mock-brain",
          autoCompactThreshold: 6,
          eventBatchWindowMs: 50,
        },
      },
      brainCompleter: mockCompleter,
    });

    const compactedEvents: Array<Record<string, unknown>> = [];
    runtime.bus.on("brain.compacted", (e) => compactedEvents.push(e.data));

    try {
      await runtime.brain.chat("CRITICAL_RULE: Never touch billing.ts. Let's plan step 1.");
      await runtime.brain.chat("Proceed to step 2.");
      await runtime.brain.chat("Proceed to step 3.");
      await runtime.brain.chat("Proceed to step 4.");
      await runtime.brain.chat("Proceed to step 5.");

      const compState = runtime.brain.getCompactionState();
      assert.ok(compState, "Rolling compaction state must be persisted in SQLite");
      assert.ok(compState.compactedCount >= 3, `Expected >=3 compacted messages, got ${compState.compactedCount}`);
      assert.match(compState.rollingSummary, /CRITICAL_RULE: Never touch billing\.ts/);
      assert.equal(compactedEvents.length >= 1, true, "brain.compacted event must fire");

      // Latest turn's system prompt must inject the compacted memory while keeping message array bounded!
      const lastSys = seenSystemPrompts[seenSystemPrompts.length - 1];
      assert.match(lastSys, /Compacted Earlier Conversation Memory/);
      assert.match(lastSys, /CRITICAL_RULE: Never touch billing\.ts/);
      assert.ok(
        seenMessageCounts[seenMessageCounts.length - 1] <= 7,
        `Expected bounded prompt messages <=7 after compaction, got ${seenMessageCounts[seenMessageCounts.length - 1]}`,
      );
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
