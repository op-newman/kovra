import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DagValidationError, validateAndSortDagNodes } from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-dag-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });

  writeFileSync(
    join(dir, "shared.mjs"),
    `export const FEATURES = [\n  "base",\n];\n`,
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("validateAndSortDagNodes rejects cycles, duplicates, and dangling dependencies", () => {
  assert.throws(
    () =>
      validateAndSortDagNodes([
        { key: "a", goal: "Task A", dependsOn: ["c"] },
        { key: "b", goal: "Task B", dependsOn: ["a"] },
        { key: "c", goal: "Task C", dependsOn: ["b"] },
      ]),
    DagValidationError,
  );

  assert.throws(
    () =>
      validateAndSortDagNodes([
        { key: "a", goal: "Task A" },
        { key: "a", goal: "Duplicate A" },
      ]),
    DagValidationError,
  );

  assert.throws(
    () => validateAndSortDagNodes([{ key: "a", goal: "Task A", dependsOn: ["missing"] }]),
    DagValidationError,
  );

  const sorted = validateAndSortDagNodes([
    { key: "c", goal: "Integrate", dependsOn: ["a", "b"] },
    { key: "b", goal: "Module B" },
    { key: "a", goal: "Module A" },
  ]);
  assert.equal(sorted[sorted.length - 1].key, "c");
});

test("diamond Task DAG runs roots in parallel, lazily provisions downstream worktree on latest parent HEAD, verifies, and merges to main", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  let sawUpstreamContextInC = false;
  let peakParallel = 0;
  let currentRunning = 0;

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        currentRunning += 1;
        peakParallel = Math.max(peakParallel, currentRunning);
        try {
          yield { type: "session_started", externalSessionId: `dag-${input.runId}` };
          if (input.prompt.includes("Combine moduleA and moduleB into combined.mjs")) {
            // Downstream node C MUST already see both moduleA.mjs and moduleB.mjs on disk!
            assert.equal(existsSync(join(input.worktreePath, "moduleA.mjs")), true);
            assert.equal(existsSync(join(input.worktreePath, "moduleB.mjs")), true);
            sawUpstreamContextInC =
              input.prompt.includes("Export getA()") && input.prompt.includes("Export getB()");
            writeFileSync(
              join(input.worktreePath, "combined.mjs"),
              `import { getA } from "./moduleA.mjs";\nimport { getB } from "./moduleB.mjs";\nexport const COMBINED = getA() + "+" + getB();\nif (COMBINED !== "A_OK+B_OK") throw new Error("mismatch");\nconsole.log(COMBINED);\n`,
              "utf8",
            );
            yield { type: "completed", summary: "Created combined.mjs using moduleA and moduleB." };
          } else if (input.prompt.includes("Create moduleA.mjs")) {
            await sleep(900);
            writeFileSync(
              join(input.worktreePath, "moduleA.mjs"),
              `export function getA() { return "A_OK"; }\n`,
              "utf8",
            );
            yield {
              type: "completed",
              summary: "Created moduleA.mjs. [KOVRA_DECISION: Export getA() as named ESM function]",
            };
          } else if (input.prompt.includes("Create moduleB.mjs")) {
            await sleep(900);
            writeFileSync(
              join(input.worktreePath, "moduleB.mjs"),
              `export function getB() { return "B_OK"; }\n`,
              "utf8",
            );
            yield {
              type: "completed",
              summary: "Created moduleB.mjs. [KOVRA_DECISION: Export getB() as named ESM function]",
            };
          }
        } finally {
          currentRunning -= 1;
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    try {
      const dag = await runtime.orchestrator.createTaskDag({
        repoPath: repoDir,
        goal: "Build diamond module graph A+B -> C",
        verifyCommand: "node combined.mjs",
        maxParallel: 2,
        nodes: [
          { key: "modA", goal: "Create moduleA.mjs exporting getA()" },
          { key: "modB", goal: "Create moduleB.mjs exporting getB()" },
          {
            key: "combine",
            goal: "Combine moduleA and moduleB into combined.mjs",
            dependsOn: ["modA", "modB"],
          },
        ],
      });

      const nodeCInitial = dag.children.find((c) => c.dagKey === "combine")!;
      assert.equal(nodeCInitial.status, "BLOCKED");
      assert.equal(nodeCInitial.worktreePath, "", "Dependent node worktree must be provisioned lazily");

      const execRes = await runtime.orchestrator.runTaskDag(dag.parentTask.id);
      assert.equal(execRes.ok, true);
      assert.equal(execRes.integratedCount, 3);
      assert.equal(execRes.parentTask.status, "READY_FOR_HUMAN");
      assert.equal(sawUpstreamContextInC, true, "Downstream prompt must include upstream decisions");
      assert.equal(peakParallel, 2, "Root nodes modA and modB should run concurrently");

      // Parent snapshot should display the cumulative integrated diff against base branch.
      const snap = await runtime.workspace.captureSnapshot(
        execRes.parentTask.worktreePath,
        execRes.parentTask.branchName,
      );
      assert.match(snap.diffExcerpt, /moduleA\.mjs/);
      assert.match(snap.diffExcerpt, /moduleB\.mjs/);
      assert.match(snap.diffExcerpt, /combined\.mjs/);

      // Merge the single integrated parent branch onto main with 1 click!
      const merged = await runtime.orchestrator.mergeTask(execRes.parentTask.id);
      assert.equal(merged.result.ok, true);
      assert.equal(merged.task.status, "DONE");
      assert.equal(existsSync(join(repoDir, "moduleA.mjs")), true);
      assert.equal(existsSync(join(repoDir, "moduleB.mjs")), true);
      assert.equal(existsSync(join(repoDir, "combined.mjs")), true);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Task DAG automatically resolves real Git merge conflicts between parallel subtasks via fix worker", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  let sawConflictMarkers = false;

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        yield { type: "session_started", externalSessionId: `conflict-${input.runId}` };
        if (input.role === "fix" && input.prompt.includes("Git Merge Conflict Resolution Required")) {
          const conflicted = readFileSync(join(input.worktreePath, "shared.mjs"), "utf8");
          sawConflictMarkers = conflicted.includes("<<<<<<<") && conflicted.includes(">>>>>>>");
          assert.equal(sawConflictMarkers, true, "Fix worker must see real Git conflict markers on disk");

          // Resolve cleanly preserving BOTH alpha and beta features (without calling `git add` directly!)
          writeFileSync(
            join(input.worktreePath, "shared.mjs"),
            `export const FEATURES = [\n  "base",\n  "alpha",\n  "beta",\n];\n`,
            "utf8",
          );
          yield { type: "completed", summary: "Resolved shared.mjs merge conflict preserving alpha and beta." };
          return;
        }

        if (input.prompt.includes("Add alpha feature")) {
          writeFileSync(
            join(input.worktreePath, "shared.mjs"),
            `export const FEATURES = [\n  "base",\n  "alpha",\n];\n`,
            "utf8",
          );
          yield { type: "completed", summary: "Added alpha to shared.mjs" };
        } else if (input.prompt.includes("Add beta feature")) {
          await sleep(60);
          writeFileSync(
            join(input.worktreePath, "shared.mjs"),
            `export const FEATURES = [\n  "base",\n  "beta",\n];\n`,
            "utf8",
          );
          yield { type: "completed", summary: "Added beta to shared.mjs" };
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const events: string[] = [];
    runtime.bus.onAll((e) => events.push(e.type));

    try {
      const dag = await runtime.orchestrator.createTaskDag({
        repoPath: repoDir,
        goal: "Add both alpha and beta features into shared.mjs",
        verifyCommand:
          'node -e "import(\'./shared.mjs\').then(m => { if (!m.FEATURES.includes(\'alpha\') || !m.FEATURES.includes(\'beta\')) process.exit(1); })"',
        maxParallel: 2,
        nodes: [
          { key: "alpha", goal: "Add alpha feature to shared.mjs" },
          { key: "beta", goal: "Add beta feature to shared.mjs" },
        ],
      });

      const res = await runtime.orchestrator.runTaskDag(dag.parentTask.id);
      assert.equal(res.ok, true);
      assert.equal(res.integratedCount, 2);
      assert.equal(res.parentTask.status, "READY_FOR_HUMAN");
      assert.equal(sawConflictMarkers, true);
      assert.equal(events.includes("dag.merge_conflict"), true);
      assert.equal(events.includes("dag.conflict_resolved"), true);

      const finalShared = readFileSync(join(res.parentTask.worktreePath, "shared.mjs"), "utf8");
      assert.match(finalShared, /"alpha"/);
      assert.match(finalShared, /"beta"/);
      assert.doesNotMatch(finalShared, /<<<<<<</);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Task DAG enforces maxParallel concurrency cap across 4 root nodes", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  let active = 0;
  let maxObserved = 0;

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement"],
      handler: async function* (input) {
        active += 1;
        maxObserved = Math.max(maxObserved, active);
        try {
          yield { type: "session_started" };
          await sleep(900);
          const m = /file_(\d+)\.txt/.exec(input.prompt);
          const idx = m ? m[1] : input.taskId;
          writeFileSync(join(input.worktreePath, `file_${idx}.txt`), `ok ${idx}\n`, "utf8");
          yield { type: "completed", summary: `Created file_${idx}.txt` };
        } finally {
          active -= 1;
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    try {
      const dag = await runtime.orchestrator.createTaskDag({
        repoPath: repoDir,
        goal: "Generate 4 independent files with maxParallel=2",
        maxParallel: 2,
        nodes: [
          { key: "n1", goal: "Create file_1.txt" },
          { key: "n2", goal: "Create file_2.txt" },
          { key: "n3", goal: "Create file_3.txt" },
          { key: "n4", goal: "Create file_4.txt" },
        ],
      });

      const res = await runtime.orchestrator.runTaskDag(dag.parentTask.id);
      assert.equal(res.ok, true);
      assert.equal(res.integratedCount, 4);
      assert.equal(maxObserved, 2, `Expected peak concurrency == 2, observed ${maxObserved}`);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Task DAG isolates upstream failure (blocking dependents while letting independent siblings integrate) and exposes HTTP /dags API", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  let downstreamExecuted = false;

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        yield { type: "session_started" };
        if (input.prompt.includes("Failing node A")) {
          writeFileSync(join(input.worktreePath, "broken.txt"), "bad\n", "utf8");
          yield { type: "completed", summary: "Wrote broken file" };
        } else if (input.prompt.includes("Independent node B")) {
          writeFileSync(join(input.worktreePath, "sibling_b.txt"), "healthy\n", "utf8");
          yield { type: "completed", summary: "Wrote sibling_b.txt" };
        } else if (input.prompt.includes("Blocked node C")) {
          downstreamExecuted = true;
          yield { type: "completed", summary: "Should never run" };
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const server = new KovraDaemonServer(runtime, { port: 0 });
    const { url } = await server.start();

    try {
      // 1. Verify HTTP 400 on cyclic DAG
      const badRes = await fetch(`${url}/dags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Bad cycle",
          nodes: [
            { key: "x", goal: "X", dependsOn: ["y"] },
            { key: "y", goal: "Y", dependsOn: ["x"] },
          ],
        }),
      });
      assert.equal(badRes.status, 400);

      // 2. Create DAG over HTTP: A (fails verify) -> C (blocked), plus independent B (succeeds)
      const createRes = await fetch(`${url}/dags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Partial failure isolation test",
          maxParallel: 2,
          nodes: [
            { key: "a", goal: "Failing node A", verifyCommand: "node -e \"process.exit(1)\"" },
            { key: "b", goal: "Independent node B" },
            { key: "c", goal: "Blocked node C", dependsOn: ["a"] },
          ],
        }),
      });
      assert.equal(createRes.status, 201);
      const { dag } = (await createRes.json()) as { dag: { parentTask: { id: string } } };

      const runRes = await fetch(`${url}/dags/${dag.parentTask.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(runRes.status, 200);
      const { result } = (await runRes.json()) as {
        result: { ok: boolean; integratedCount: number; failedTaskIds: string[]; blockedTaskIds: string[] };
      };

      assert.equal(result.ok, false);
      assert.equal(result.integratedCount, 1, "Independent sibling B must still integrate cleanly");
      assert.equal(result.failedTaskIds.length, 1);
      assert.equal(result.blockedTaskIds.length, 1);
      assert.equal(downstreamExecuted, false, "Blocked downstream node C must never execute");

      const snapRes = await fetch(`${url}/dags/${dag.parentTask.id}`);
      assert.equal(snapRes.status, 200);
      const snapBody = (await snapRes.json()) as { dag: { summary: { integrated: number; failed: number; blocked: number } } };
      assert.equal(snapBody.dag.summary.integrated, 1);
      assert.equal(snapBody.dag.summary.failed, 1);
      assert.equal(snapBody.dag.summary.blocked, 1);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
