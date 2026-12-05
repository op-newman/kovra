import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-wsv2-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });

  writeFileSync(join(dir, ".gitignore"), `.kovra/\n.env.local\nvendor_cache/\nbootstrapped.txt\narchive_ran.txt\n`, "utf8");
  writeFileSync(join(dir, "app.mjs"), `export const version = 1;\n`, "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

test("Workspace v2: 3-tier modes (local-readonly, local-inplace mutex + rollback, detached isolated + Zero-Diff Auto-GC)", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    let readonlyPerm = "";
    let inplaceActive = 0;
    let maxInplaceActive = 0;
    const seenPorts: string[] = [];

    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "research", "review", "fix"],
      handler: async function* (input) {
        yield { type: "session_started" };
        if (input.env?.KOVRA_PORT) {
          seenPorts.push(input.env.KOVRA_PORT);
        }
        if (input.prompt.includes("READONLY_AUDIT")) {
          readonlyPerm = input.permissionMode;
          yield { type: "completed", summary: "Readonly audit finished without touching files." };
          return;
        }
        if (input.prompt.includes("INPLACE_EDIT")) {
          inplaceActive += 1;
          maxInplaceActive = Math.max(maxInplaceActive, inplaceActive);
          try {
            await new Promise((r) => setTimeout(r, 120));
            const tag = input.prompt.includes("INPLACE_EDIT_2") ? 2 : 1;
            writeFileSync(join(input.worktreePath, "app.mjs"), `export const version = ${tag + 10};\n`, "utf8");
            yield { type: "completed", summary: `Inplace edit ${tag} done.` };
          } finally {
            inplaceActive -= 1;
          }
          return;
        }
        if (input.prompt.includes("DETACHED_NOOP")) {
          // Make zero changes -> should trigger Zero-Diff Auto-GC!
          yield { type: "completed", summary: "Inspected detached worktree, no edits needed." };
          return;
        }
        yield { type: "completed", summary: "ok" };
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const events: string[] = [];
    runtime.bus.onAll((e) => events.push(e.type));

    try {
      // 1. local-readonly: zero worktree created, runs on repoDir with permissionMode="read-only"
      const roTask = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "READONLY_AUDIT inspect repo",
        workspaceMode: "local-readonly",
      });
      assert.equal(roTask.worktreePath, repoDir);
      assert.equal(roTask.workspaceMode, "local-readonly");
      assert.equal(existsSync(join(dataDir, "worktrees", roTask.id)), false);
      const roDone = await runtime.orchestrator.runTask(roTask.id, { role: "research" });
      assert.equal(roDone.status, "READY_FOR_HUMAN");
      assert.equal(readonlyPerm, "read-only");

      // 2. local-inplace: serializes concurrent in-place writers via mutex + supports Hidden-Ref rollback!
      const ip1 = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "INPLACE_EDIT_1 quick fix",
        workspaceMode: "local-inplace",
      });
      const ip2 = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "INPLACE_EDIT_2 quick fix",
        workspaceMode: "local-inplace",
      });
      const [ip1Done, ip2Done] = await Promise.all([
        runtime.orchestrator.runTask(ip1.id),
        runtime.orchestrator.runTask(ip2.id),
      ]);
      assert.equal(maxInplaceActive, 1, "Concurrent local-inplace write runs must serialize via mutex");
      assert.equal(ip1Done.status, "READY_FOR_HUMAN");
      assert.equal(ip2Done.status, "READY_FOR_HUMAN");
      assert.match(readFileSync(join(repoDir, "app.mjs"), "utf8"), /version = 12/);

      // Rollback main repo back to BEFORE ip1 using Hidden-Ref Checkpoint!
      await runtime.orchestrator.rollbackToRun(ip1.id, ip1Done.runs[0].id, { mode: "before" });
      assert.match(readFileSync(join(repoDir, "app.mjs"), "utf8"), /version = 1;/);

      // 3. Detached-HEAD isolated worktree: does NOT pollute `git branch`, allocates KOVRA_PORT, and Zero-Diff Auto-GC cleans it!
      const branchesBefore = execFileSync("git", ["branch", "--list"], { cwd: repoDir, encoding: "utf8", windowsHide: true });
      const detTask = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "DETACHED_NOOP inspect code",
        workspaceMode: "isolated",
        detachedHead: true,
      });
      assert.equal(detTask.detachedHead, true);
      assert.equal(detTask.branchName, "detached");
      assert.ok(detTask.workspacePort && detTask.workspacePort >= 4400);
      assert.equal(existsSync(detTask.worktreePath), true);
      const branchesDuring = execFileSync("git", ["branch", "--list"], { cwd: repoDir, encoding: "utf8", windowsHide: true });
      assert.equal(branchesDuring, branchesBefore, "Detached-HEAD worktree must NOT pollute git branch list");

      const detDone = await runtime.orchestrator.runTask(detTask.id);
      assert.equal(detDone.status, "READY_FOR_HUMAN");
      assert.equal(detDone.worktreePath, "", "Zero-Diff Auto-GC must clear worktreePath after reclaiming empty worktree");
      assert.equal(existsSync(detTask.worktreePath), false, "Empty detached worktree must be removed from disk");
      assert.equal(events.includes("workspace.auto_cleaned"), true);
      assert.equal(seenPorts.includes(String(detTask.workspacePort)), true);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Workspace v2: .worktreeinclude + .kovra/workspace.json bootstrap (symlinks, setup, archive, $KOVRA_PORT) + Apply-to-Local & Undo + Create Branch + Reuse", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(repoDir, "vendor_cache"), { recursive: true });
  writeFileSync(join(repoDir, "vendor_cache", "lib.txt"), "cached-dep-v1\n", "utf8");
  writeFileSync(join(repoDir, ".env.local"), "SECRET_TOKEN=xyz123\n", "utf8");
  writeFileSync(join(repoDir, ".worktreeinclude"), "# local secrets\n.env.local\n", "utf8");
  writeFileSync(
    join(dataDir, "workspace.json"),
    JSON.stringify(
      {
        basePort: 4550,
        symlinks: ["vendor_cache"],
        setup: 'node -e "require(\'fs\').writeFileSync(\'bootstrapped.txt\', process.env.KOVRA_PORT || \'\')"',
        archive: 'node -e "require(\'fs\').writeFileSync(require(\'path\').join(process.env.KOVRA_ROOT_PATH, \'archive_ran.txt\'), process.env.KOVRA_PORT || \'ok\')"',
      },
      null,
      2,
    ),
    "utf8",
  );

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement"],
      handler: async function* (input) {
        yield { type: "session_started" };
        writeFileSync(join(input.worktreePath, "app.mjs"), `export const version = 99;\n`, "utf8");
        writeFileSync(join(input.worktreePath, "new_feature.mjs"), `export const feature = "ws-v2";\n`, "utf8");
        yield { type: "completed", summary: "Updated app.mjs and added new_feature.mjs" };
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const server = new KovraDaemonServer(runtime, { port: 0 });
    const { url } = await server.start();

    try {
      // 1. Create detached isolated worktree -> verify .worktreeinclude, symlink/junction, setup script, and $KOVRA_PORT
      const createRes = await fetch(`${url}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goal: "Build feature in bootstrapped detached worktree",
          workspaceMode: "isolated",
          detachedHead: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const { task } = (await createRes.json()) as {
        task: { id: string; worktreePath: string; branchName: string; workspacePort: number; detachedHead: boolean };
      };

      assert.equal(task.detachedHead, true);
      assert.equal(task.workspacePort, 4550);
      assert.equal(readFileSync(join(task.worktreePath, ".env.local"), "utf8"), "SECRET_TOKEN=xyz123\n");
      assert.equal(readFileSync(join(task.worktreePath, "vendor_cache", "lib.txt"), "utf8"), "cached-dep-v1\n");
      assert.equal(readFileSync(join(task.worktreePath, "bootstrapped.txt"), "utf8"), "4550");

      // Second isolated worktree must get a distinct port (4552)
      const task2 = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Second parallel workspace for port check",
        workspaceMode: "isolated",
        detachedHead: true,
      });
      assert.equal(task2.workspacePort, 4552);

      // Run task 1 so it edits app.mjs and creates new_feature.mjs
      await runtime.orchestrator.runTask(task.id);

      // Verify staged new SVG file is captured by captureSnapshot (`git diff HEAD`) AND served cleanly by GET /tasks/:id/file!
      writeFileSync(join(task.worktreePath, "logo.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="20"/></svg>\n`, "utf8");
      execFileSync("git", ["add", "logo.svg"], { cwd: task.worktreePath, windowsHide: true });
      const stagedSnap = await runtime.workspace.captureSnapshot(task.worktreePath, task.branchName);
      assert.equal(stagedSnap.changedFiles.includes("logo.svg"), true);
      assert.match(stagedSnap.diffExcerpt, /logo\.svg/, "captureSnapshot must include staged (`git add`) files via git diff HEAD");

      const svgRes = await fetch(`${url}/tasks/${task.id}/file?path=logo.svg`);
      assert.equal(svgRes.status, 200);
      assert.match(svgRes.headers.get("content-type") ?? "", /image\/svg\+xml/);
      assert.match(await svgRes.text(), /<svg/);

      const travRes = await fetch(`${url}/tasks/${task.id}/file?path=../secret.txt`);
      assert.equal(travRes.status, 400);

      // Remove staged logo.svg before testing apply-local below
      execFileSync("git", ["rm", "-f", "logo.svg"], { cwd: task.worktreePath, windowsHide: true });

      // 2. Codex-style "Apply to Local" over HTTP -> previews edits onto main repo + captures safety checkpoint!
      const applyRes = await fetch(`${url}/tasks/${task.id}/apply-local`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(applyRes.status, 200);
      const applyBody = (await applyRes.json()) as {
        ok: boolean;
        result: { appliedFiles: string[]; backupCheckpointRef: string };
      };
      assert.equal(applyBody.ok, true);
      assert.equal(applyBody.result.appliedFiles.includes("app.mjs"), true);
      assert.equal(applyBody.result.appliedFiles.includes("new_feature.mjs"), true);
      assert.ok(applyBody.result.backupCheckpointRef);
      assert.match(readFileSync(join(repoDir, "app.mjs"), "utf8"), /version = 99/);
      assert.equal(existsSync(join(repoDir, "new_feature.mjs")), true);

      // 3. 1-Click Revert Local Apply -> main repo restored cleanly!
      const revertRes = await fetch(`${url}/workspaces/revert-local`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkpointRef: applyBody.result.backupCheckpointRef }),
      });
      assert.equal(revertRes.status, 200);
      assert.match(readFileSync(join(repoDir, "app.mjs"), "utf8"), /version = 1;/);
      assert.equal(existsSync(join(repoDir, "new_feature.mjs")), false);

      // 4. Codex-style "Create branch here" from Detached HEAD
      const branchRes = await fetch(`${url}/tasks/${task.id}/create-branch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchName: "kovra/feat-ws-v2" }),
      });
      assert.equal(branchRes.status, 200);
      const branchBody = (await branchRes.json()) as { ok: boolean; task: { branchName: string; detachedHead: boolean } };
      assert.equal(branchBody.task.branchName, "kovra/feat-ws-v2");
      assert.equal(branchBody.task.detachedHead, false);

      // 5. Feature Workspace Reuse (follow-up task shares existing worktree without creating a new one)
      const followUp = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Follow-up task reusing Feature workspace",
        reuseWorkspaceFromTaskId: task.id,
      });
      assert.equal(followUp.worktreePath, task.worktreePath);
      assert.equal(followUp.branchName, "kovra/feat-ws-v2");
      assert.equal(followUp.workspacePort, 4550);

      // 6. GET /workspaces returns grouped workbench data + projectConfig
      const wsRes = await fetch(`${url}/workspaces`);
      assert.equal(wsRes.status, 200);
      const wsBody = (await wsRes.json()) as {
        projectConfig: { hasConfigFile: boolean; hasWorktreeInclude: boolean };
        isolated: Array<{ worktreePath: string; tasks: unknown[] }>;
      };
      assert.equal(wsBody.projectConfig.hasConfigFile, true);
      assert.equal(wsBody.projectConfig.hasWorktreeInclude, true);
      const sharedWs = wsBody.isolated.find((w) => w.worktreePath === task.worktreePath);
      assert.ok(sharedWs && sharedWs.tasks.length === 2, "Reused workspace must group both tasks together");

      // 7. Archive hook fires on worktree cleanup via HTTP /cleanup AND clears ledger worktreePath + workspacePort
      const cleanupRes = await fetch(`${url}/tasks/${task2.id}/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(cleanupRes.status, 200);
      assert.equal(readFileSync(join(repoDir, "archive_ran.txt"), "utf8"), "4552");
      const cleanedTask2 = runtime.ledger.getTask(task2.id)!;
      assert.equal(cleanedTask2.worktreePath, "", "/cleanup must clear worktreePath in SQLite ledger");
      assert.equal(cleanedTask2.workspacePort, undefined, "/cleanup must clear workspacePort in SQLite ledger");

      // 8. pruneOrphanWorktreeDirs removes unregistered zombie directories while keeping live worktrees intact
      const zombieDir = join(dataDir, "worktrees", "task_zombie99");
      mkdirSync(zombieDir, { recursive: true });
      writeFileSync(join(zombieDir, "stale.txt"), "orphan\n", "utf8");
      const pruned = await runtime.workspace.pruneOrphanWorktreeDirs!(repoDir);
      assert.equal(pruned.includes("task_zombie99"), true);
      assert.equal(existsSync(zombieDir), false);
      assert.equal(existsSync(task.worktreePath), true, "Live registered worktree must NOT be pruned");
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("Apply-to-Local skips unignored bootstrap copies/symlinks while preserving missing-symlink new files and tracked special-char edits", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "kovra-wsv2-edge-"));
  execFileSync("git", ["init"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: repoDir, windowsHide: true });
  // Deliberately omit .env.local and vendor_cache from .gitignore to test unignored bootstrap collision handling!
  writeFileSync(join(repoDir, ".gitignore"), `.kovra/\n`, "utf8");
  mkdirSync(join(repoDir, "src", "[id]"), { recursive: true });
  writeFileSync(join(repoDir, "src", "[id]", "page.mjs"), "export const id = 1;\n", "utf8");
  mkdirSync(join(repoDir, "shared_cfg"), { recursive: true });
  writeFileSync(join(repoDir, "shared_cfg", "tracked.mjs"), "export const tracked = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, windowsHide: true });

  const dataDir = join(repoDir, ".kovra");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(repoDir, "vendor_cache"), { recursive: true });
  writeFileSync(join(repoDir, "vendor_cache", "lib.txt"), "cached-dep-v1\n", "utf8");
  writeFileSync(join(repoDir, ".env.local"), "SECRET=keep-me\n", "utf8");
  writeFileSync(join(repoDir, ".worktreeinclude"), ".env.local\n", "utf8");
  writeFileSync(
    join(dataDir, "workspace.json"),
    JSON.stringify({
      symlinks: ["vendor_cache", "missing_cache"],
      includeFiles: ["shared_cfg"],
    }),
    "utf8",
  );

  try {
    const worker = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        // 1. Legitimate new file under a configured symlink path that did NOT exist at bootstrap time
        mkdirSync(join(input.worktreePath, "missing_cache"), { recursive: true });
        writeFileSync(join(input.worktreePath, "missing_cache", "generated.mjs"), "export const ok = true;\n", "utf8");
        // 2. Tracked edit in a directory matching includeFiles
        writeFileSync(join(input.worktreePath, "shared_cfg", "tracked.mjs"), "export const tracked = 2;\n", "utf8");
        // 3. Tracked edit in a path containing glob metacharacters `[id]`
        writeFileSync(join(input.worktreePath, "src", "[id]", "page.mjs"), "export const id = 2;\n", "utf8");
        yield { type: "completed", summary: "Applied all edge edits" };
      },
    });
    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Test apply-local bootstrap and literal pathspec edge cases",
        workspaceMode: "isolated",
        detachedHead: true,
      });
      await runtime.orchestrator.runTask(task.id);
      const { result } = await runtime.orchestrator.applyTaskToLocal(task.id);
      assert.equal(result.ok, true, `Expected Apply-to-Local to succeed, got: ${result.error}`);
      assert.equal(result.appliedFiles.includes("missing_cache/generated.mjs"), true);
      assert.equal(result.appliedFiles.includes("shared_cfg/tracked.mjs"), true);
      assert.equal(result.appliedFiles.includes("src/[id]/page.mjs"), true);
      assert.equal(result.appliedFiles.includes(".env.local"), false, "Unmodified bootstrap copy must be skipped");
      assert.equal(result.appliedFiles.includes("vendor_cache"), false, "Bootstrap symlink must be skipped");
      assert.match(readFileSync(join(repoDir, "missing_cache", "generated.mjs"), "utf8"), /ok = true/);
      assert.match(readFileSync(join(repoDir, "shared_cfg", "tracked.mjs"), "utf8"), /tracked = 2/);
      assert.match(readFileSync(join(repoDir, "src", "[id]", "page.mjs"), "utf8"), /id = 2/);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
