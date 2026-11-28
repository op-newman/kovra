import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  BranchIntegrationResult,
  CheckpointCaptureResult,
  MergeResult,
  RunDiffResult,
  VerificationResult,
  WorkspaceAdapter,
  WorkspaceSnapshot,
} from "../../core/src/index.ts";

const execFileAsync = promisify(execFile);

export interface GitWorktreeManagerOptions {
  worktreesRoot?: string;
  useIsolatedWorktree?: boolean;
  maxDiffChars?: number;
}

async function runGit(
  cwd: string,
  args: string[],
  envOverrides?: Record<string, string>,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "",
    };
  }
}

export class GitWorktreeManager implements WorkspaceAdapter {
  private readonly worktreesRoot?: string;
  private readonly useIsolatedWorktree: boolean;
  private readonly maxDiffChars: number;

  constructor(options: GitWorktreeManagerOptions = {}) {
    this.worktreesRoot = options.worktreesRoot;
    this.useIsolatedWorktree = options.useIsolatedWorktree ?? true;
    this.maxDiffChars = options.maxDiffChars ?? 6000;
  }

  async prepareWorktree(
    repoPath: string,
    taskId: string,
    baseBranch?: string,
  ): Promise<{ worktreePath: string; branchName: string; isGitRepo: boolean }> {
    const absRepo = resolve(repoPath);
    const gitCheck = await runGit(absRepo, ["rev-parse", "--is-inside-work-tree"]);
    const isGitRepo = gitCheck.ok && gitCheck.stdout.trim() === "true";

    if (!isGitRepo) {
      return {
        worktreePath: absRepo,
        branchName: "local-nogit",
        isGitRepo: false,
      };
    }

    const headCheck = await runGit(absRepo, ["rev-parse", "--verify", "HEAD"]);
    if (!headCheck.ok || !this.useIsolatedWorktree) {
      const currentBranch = await runGit(absRepo, ["rev-parse", "--abbrev-ref", "HEAD"]);
      return {
        worktreePath: absRepo,
        branchName: currentBranch.ok ? currentBranch.stdout.trim() : "HEAD",
        isGitRepo: true,
      };
    }

    const branchName = `kovra/${taskId}`;
    const rootDir = this.worktreesRoot ?? join(absRepo, ".kovra", "worktrees");
    mkdirSync(rootDir, { recursive: true });
    const worktreePath = join(rootDir, taskId);

    if (existsSync(worktreePath)) {
      return { worktreePath, branchName, isGitRepo: true };
    }

    const ref = baseBranch ?? "HEAD";
    const addResult = await runGit(absRepo, ["worktree", "add", "-b", branchName, worktreePath, ref]);
    if (!addResult.ok) {
      // Fallback: if branch already exists, attach without -b.
      const attachResult = await runGit(absRepo, ["worktree", "add", worktreePath, branchName]);
      if (!attachResult.ok) {
        throw new Error(
          `Failed to create git worktree at ${worktreePath}: ${addResult.stderr || attachResult.stderr}`,
        );
      }
    }

    return { worktreePath, branchName, isGitRepo: true };
  }

  async captureSnapshot(
    worktreePath: string,
    branchName: string,
    lastVerification?: VerificationResult,
  ): Promise<WorkspaceSnapshot> {
    const absPath = resolve(worktreePath);
    const gitCheck = await runGit(absPath, ["rev-parse", "--is-inside-work-tree"]);
    const isGitRepo = gitCheck.ok && gitCheck.stdout.trim() === "true";

    if (!isGitRepo) {
      return {
        capturedAt: Date.now(),
        gitCommit: "nogit",
        branchName,
        isGitRepo: false,
        changedFiles: [],
        untrackedFiles: [],
        diffStat: "",
        diffExcerpt: "",
        lastVerification,
      };
    }

    const [headRes, statusRes, statRes, diffRes] = await Promise.all([
      runGit(absPath, ["rev-parse", "--short", "HEAD"]),
      runGit(absPath, ["status", "--porcelain"]),
      runGit(absPath, ["diff", "--stat"]),
      runGit(absPath, ["diff"]),
    ]);

    const changedFiles: string[] = [];
    const untrackedFiles: string[] = [];

    for (const rawLine of statusRes.stdout.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const status = rawLine.slice(0, 2);
      const filePath = rawLine.slice(3).trim();
      if (status === "??") {
        untrackedFiles.push(filePath);
      } else if (filePath) {
        changedFiles.push(filePath);
      }
    }

    const untrackedDiffs: string[] = [];
    const untrackedStatLines: string[] = [];
    for (const relPath of untrackedFiles) {
      if (relPath.startsWith(".kovra/") || relPath.startsWith(".kovra\\")) continue;
      const fullPath = join(absPath, relPath);
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size > 64 * 1024) {
          untrackedStatLines.push(` ${relPath} | (new file, ${st.size} bytes)`);
          continue;
        }
        const buf = readFileSync(fullPath);
        // Skip binary files containing NUL bytes
        if (buf.includes(0)) {
          untrackedStatLines.push(` ${relPath} | (new binary file, ${buf.length} bytes)`);
          continue;
        }
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        untrackedStatLines.push(` ${relPath} | ${lines.length} ${"+".repeat(Math.min(lines.length, 20))} (new file)`);
        const body = lines.map((l) => `+${l}`).join("\n");
        untrackedDiffs.push(
          `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}`,
        );
      } catch {
        // ignore unreadable untracked path
      }
    }

    let combinedStat = [statRes.stdout.trim(), ...untrackedStatLines].filter(Boolean).join("\n");
    let rawDiff = [diffRes.stdout.trim(), ...untrackedDiffs].filter(Boolean).join("\n\n");

    // If working tree is clean on a kovra/* branch (e.g. integrated DAG parent with committed child merges),
    // compute the cumulative diff against main/master merge-base so reviewers see the full integrated work.
    if (!rawDiff && branchName.startsWith("kovra/")) {
      for (const candidate of ["main", "master"]) {
        const baseRes = await runGit(absPath, ["merge-base", "HEAD", candidate]);
        if (baseRes.ok && baseRes.stdout.trim()) {
          const baseSha = baseRes.stdout.trim();
          const headFull = await runGit(absPath, ["rev-parse", "HEAD"]);
          if (headFull.ok && headFull.stdout.trim() !== baseSha) {
            const [bStat, bDiff, bNames] = await Promise.all([
              runGit(absPath, ["diff", "--stat", `${baseSha}..HEAD`]),
              runGit(absPath, ["diff", `${baseSha}..HEAD`]),
              runGit(absPath, ["diff", "--name-only", `${baseSha}..HEAD`]),
            ]);
            combinedStat = bStat.stdout.trim();
            rawDiff = bDiff.stdout.trim();
            for (const f of bNames.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)) {
              if (!changedFiles.includes(f)) changedFiles.push(f);
            }
          }
          break;
        }
      }
    }

    const diffExcerpt =
      rawDiff.length > this.maxDiffChars
        ? `${rawDiff.slice(0, this.maxDiffChars)}\n... (truncated ${rawDiff.length - this.maxDiffChars} chars)`
        : rawDiff;

    return {
      capturedAt: Date.now(),
      gitCommit: headRes.ok ? headRes.stdout.trim() : "unborn",
      branchName,
      isGitRepo: true,
      changedFiles,
      untrackedFiles,
      diffStat: combinedStat,
      diffExcerpt,
      lastVerification,
    };
  }

  async runVerification(
    worktreePath: string,
    command: string,
    timeoutMs = 120_000,
  ): Promise<VerificationResult> {
    const startedAt = Date.now();
    return new Promise<VerificationResult>((resolvePromise) => {
      const child = spawn(command, {
        cwd: worktreePath,
        shell: true,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let finished = false;

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          child.kill("SIGTERM");
          resolvePromise({
            command,
            ok: false,
            exitCode: 124,
            durationMs: Date.now() - startedAt,
            stdout,
            stderr: `${stderr}\nVerification timed out after ${timeoutMs}ms`.trim(),
            ranAt: Date.now(),
          });
        }
      }, timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolvePromise({
          command,
          ok: false,
          exitCode: 1,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr: err.message,
          ranAt: Date.now(),
        });
      });

      child.on("close", (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        const exitCode = code ?? 1;
        resolvePromise({
          command,
          ok: exitCode === 0,
          exitCode,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr,
          ranAt: Date.now(),
        });
      });
    });
  }

  async mergeWorktree(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    commitMessage: string;
    cleanupAfterMerge?: boolean;
  }): Promise<MergeResult> {
    const absRepo = resolve(options.repoPath);
    const absWt = resolve(options.worktreePath);

    const branchRes = await runGit(absRepo, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const targetBranch = branchRes.ok ? branchRes.stdout.trim() : "main";

    if (absRepo === absWt || !options.branchName.startsWith("kovra/")) {
      return {
        ok: false,
        sourceBranch: options.branchName,
        targetBranch,
        cleanedUp: false,
        error: "Task is not running in an isolated kovra/ Git worktree.",
      };
    }

    if (!existsSync(absWt)) {
      return {
        ok: false,
        sourceBranch: options.branchName,
        targetBranch,
        cleanedUp: false,
        error: `Worktree directory no longer exists: ${absWt}`,
      };
    }

    // Safety guard: never merge into a dirty main working tree.
    const mainStatus = await runGit(absRepo, ["status", "--porcelain"]);
    const dirtyMainLines = mainStatus.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.endsWith(".kovra") && !l.includes(".kovra/"));
    if (dirtyMainLines.length > 0) {
      return {
        ok: false,
        sourceBranch: options.branchName,
        targetBranch,
        cleanedUp: false,
        error: `Main repository (${targetBranch}) has uncommitted changes (${dirtyMainLines.length} files). Commit or stash them before merging.`,
      };
    }

    // Commit any staged/unstaged/untracked changes inside the isolated worktree onto its branch.
    const wtStatus = await runGit(absWt, ["status", "--porcelain"]);
    if (wtStatus.stdout.trim().length > 0) {
      const addRes = await runGit(absWt, ["add", "-A"]);
      if (!addRes.ok) {
        return {
          ok: false,
          sourceBranch: options.branchName,
          targetBranch,
          cleanedUp: false,
          error: `Failed to stage worktree changes: ${addRes.stderr}`,
        };
      }
      const commitRes = await runGit(absWt, [
        "-c",
        "user.name=Kovra",
        "-c",
        "user.email=kovra@local",
        "commit",
        "-m",
        options.commitMessage,
      ]);
      if (!commitRes.ok && !/nothing to commit/i.test(`${commitRes.stdout}\n${commitRes.stderr}`)) {
        return {
          ok: false,
          sourceBranch: options.branchName,
          targetBranch,
          cleanedUp: false,
          error: `Failed to commit worktree branch: ${commitRes.stderr || commitRes.stdout}`,
        };
      }
    }

    // Perform clean no-ff merge onto main branch.
    const mergeRes = await runGit(absRepo, [
      "-c",
      "user.name=Kovra",
      "-c",
      "user.email=kovra@local",
      "merge",
      "--no-ff",
      options.branchName,
      "-m",
      `Merge ${options.branchName}: ${options.commitMessage}`,
    ]);

    if (!mergeRes.ok) {
      await runGit(absRepo, ["merge", "--abort"]);
      const combined = `${mergeRes.stdout}\n${mergeRes.stderr}`.trim();
      const isConflict = /CONFLICT|Automatic merge failed/i.test(combined);
      return {
        ok: false,
        sourceBranch: options.branchName,
        targetBranch,
        cleanedUp: false,
        conflict: isConflict,
        error: isConflict
          ? `Merge conflict detected (aborted cleanly, main untouched): ${combined.slice(0, 600)}`
          : `Git merge failed: ${combined.slice(0, 600)}`,
      };
    }

    const headAfter = await runGit(absRepo, ["rev-parse", "--short", "HEAD"]);
    const mergedCommit = headAfter.ok ? headAfter.stdout.trim() : undefined;

    let cleanedUp = false;
    if (options.cleanupAfterMerge !== false) {
      await this.removeWorktree(absRepo, absWt, options.branchName);
      cleanedUp = true;
    }

    return {
      ok: true,
      mergedCommit,
      sourceBranch: options.branchName,
      targetBranch,
      cleanedUp,
    };
  }

  async integrateBranchIntoWorktree(options: {
    repoPath: string;
    sourceWorktreePath: string;
    sourceBranch: string;
    targetWorktreePath: string;
    targetBranch: string;
    commitMessage: string;
    keepConflictState?: boolean;
    cleanupSourceWorktree?: boolean;
  }): Promise<BranchIntegrationResult> {
    const absRepo = resolve(options.repoPath);
    const absSource = resolve(options.sourceWorktreePath);
    const absTarget = resolve(options.targetWorktreePath);

    if (!existsSync(absTarget)) {
      return {
        ok: false,
        sourceBranch: options.sourceBranch,
        targetBranch: options.targetBranch,
        error: `Target integration worktree does not exist: ${absTarget}`,
      };
    }

    // 1. Commit any pending edits inside the child worktree onto its branch.
    if (existsSync(absSource)) {
      const srcStatus = await runGit(absSource, ["status", "--porcelain"]);
      if (srcStatus.stdout.trim().length > 0) {
        const addRes = await runGit(absSource, ["add", "-A"]);
        if (!addRes.ok) {
          return {
            ok: false,
            sourceBranch: options.sourceBranch,
            targetBranch: options.targetBranch,
            error: `Failed to stage child worktree changes: ${addRes.stderr}`,
          };
        }
        const commitRes = await runGit(absSource, [
          "-c",
          "user.name=Kovra",
          "-c",
          "user.email=kovra@local",
          "commit",
          "-m",
          options.commitMessage,
        ]);
        if (!commitRes.ok && !/nothing to commit/i.test(`${commitRes.stdout}\n${commitRes.stderr}`)) {
          return {
            ok: false,
            sourceBranch: options.sourceBranch,
            targetBranch: options.targetBranch,
            error: `Failed to commit child branch ${options.sourceBranch}: ${commitRes.stderr || commitRes.stdout}`,
          };
        }
      }
    }

    // 2. Ensure target integration worktree is clean (never merge onto a half-resolved merge).
    const mergeHeadCheck = await runGit(absTarget, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    if (mergeHeadCheck.ok) {
      return {
        ok: false,
        sourceBranch: options.sourceBranch,
        targetBranch: options.targetBranch,
        error: `Target integration worktree (${options.targetBranch}) already has an unresolved merge in progress.`,
      };
    }

    const targetStatus = await runGit(absTarget, ["status", "--porcelain"]);
    if (targetStatus.stdout.trim().length > 0) {
      await runGit(absTarget, ["add", "-A"]);
      await runGit(absTarget, [
        "-c",
        "user.name=Kovra",
        "-c",
        "user.email=kovra@local",
        "commit",
        "-m",
        `kovra: checkpoint integration branch before merging ${options.sourceBranch}`,
      ]);
    }

    // 3. Merge child branch into parent integration worktree.
    const mergeRes = await runGit(absTarget, [
      "-c",
      "user.name=Kovra",
      "-c",
      "user.email=kovra@local",
      "merge",
      "--no-ff",
      options.sourceBranch,
      "-m",
      `Merge ${options.sourceBranch} into ${options.targetBranch}: ${options.commitMessage}`,
    ]);

    if (!mergeRes.ok) {
      const unmergedRes = await runGit(absTarget, ["diff", "--name-only", "--diff-filter=U"]);
      const conflictedFiles = unmergedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const combined = `${mergeRes.stdout}\n${mergeRes.stderr}`.trim();
      const isConflict =
        conflictedFiles.length > 0 || /CONFLICT|Automatic merge failed/i.test(combined);

      if (!isConflict || !options.keepConflictState) {
        await runGit(absTarget, ["merge", "--abort"]);
      }

      return {
        ok: false,
        sourceBranch: options.sourceBranch,
        targetBranch: options.targetBranch,
        conflict: isConflict,
        conflictedFiles,
        error: isConflict
          ? `Merge conflict integrating ${options.sourceBranch} into ${options.targetBranch}: ${conflictedFiles.join(", ") || combined.slice(0, 400)}`
          : `Git merge failed: ${combined.slice(0, 500)}`,
      };
    }

    const headAfter = await runGit(absTarget, ["rev-parse", "--short", "HEAD"]);
    const mergedCommit = headAfter.ok ? headAfter.stdout.trim() : undefined;

    let cleanedUpSource = false;
    if (options.cleanupSourceWorktree === true && absSource !== absRepo && absSource !== absTarget) {
      await this.removeWorktree(absRepo, absSource, options.sourceBranch);
      cleanedUpSource = true;
    }

    return {
      ok: true,
      mergedCommit,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
      cleanedUpSource,
    };
  }

  async finalizeMergeInWorktree(
    worktreePath: string,
    commitMessage: string,
  ): Promise<{
    ok: boolean;
    mergedCommit?: string;
    remainingConflicts?: string[];
    error?: string;
  }> {
    const absWt = resolve(worktreePath);

    // 1. Collect all unmerged or modified paths and verify NO conflict markers remain on disk.
    const [unmergedRes, changedRes] = await Promise.all([
      runGit(absWt, ["diff", "--name-only", "--diff-filter=U"]),
      runGit(absWt, ["status", "--porcelain"]),
    ]);
    const filesToCheck = new Set<string>();
    for (const f of unmergedRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)) {
      filesToCheck.add(f);
    }
    for (const rawLine of changedRes.stdout.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      const relPath = rawLine.slice(3).trim();
      if (relPath) filesToCheck.add(relPath);
    }

    const markerFiles: string[] = [];
    for (const relPath of filesToCheck) {
      const fullPath = join(absWt, relPath);
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size > 512 * 1024) continue;
        const content = readFileSync(fullPath, "utf8");
        if (/^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/m.test(content)) {
          markerFiles.push(relPath);
        }
      } catch {
        // ignore deleted/unreadable files
      }
    }
    if (markerFiles.length > 0) {
      return {
        ok: false,
        remainingConflicts: markerFiles,
        error: `Leftover conflict markers detected in: ${markerFiles.join(", ")}`,
      };
    }

    // 2. Stage resolved files (handles workers that resolved conflict markers without running `git add`)
    //    and complete the merge commit if MERGE_HEAD or pending edits exist.
    const mergeHead = await runGit(absWt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    if (mergeHead.ok || changedRes.stdout.trim().length > 0) {
      const addRes = await runGit(absWt, ["add", "-A"]);
      if (!addRes.ok) {
        return { ok: false, error: `Failed to stage resolved merge files: ${addRes.stderr}` };
      }
      // Double-check index has zero remaining unmerged entries after staging.
      const stillUnmerged = await runGit(absWt, ["diff", "--name-only", "--diff-filter=U"]);
      const unmergedList = stillUnmerged.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (unmergedList.length > 0) {
        return {
          ok: false,
          remainingConflicts: unmergedList,
          error: `Unresolved merge entries remain in index: ${unmergedList.join(", ")}`,
        };
      }
      const commitRes = await runGit(absWt, [
        "-c",
        "user.name=Kovra",
        "-c",
        "user.email=kovra@local",
        "commit",
        "-m",
        commitMessage,
      ]);
      if (!commitRes.ok && !/nothing to commit/i.test(`${commitRes.stdout}\n${commitRes.stderr}`)) {
        return { ok: false, error: `Failed to finalize merge commit: ${commitRes.stderr || commitRes.stdout}` };
      }
    }

    const headAfter = await runGit(absWt, ["rev-parse", "--short", "HEAD"]);
    return {
      ok: true,
      mergedCommit: headAfter.ok ? headAfter.stdout.trim() : undefined,
    };
  }

  async abortMergeInWorktree(worktreePath: string): Promise<void> {
    const absWt = resolve(worktreePath);
    await runGit(absWt, ["merge", "--abort"]);
  }

  /**
   * Captures a zero-pollution workspace checkpoint using a private temporary Git index
   * and a hidden Git ref (`refs/kovra/checkpoints/<taskId>/<checkpointName>`).
   * Never mutates `HEAD`, the active branch history, or the user's staging index.
   */
  async captureCheckpoint(options: {
    worktreePath: string;
    taskId: string;
    checkpointName: string;
    message?: string;
  }): Promise<CheckpointCaptureResult> {
    const absWt = resolve(options.worktreePath);
    if (!existsSync(absWt)) {
      return { ok: false, error: `Worktree does not exist: ${absWt}` };
    }
    const gitCheck = await runGit(absWt, ["rev-parse", "--is-inside-work-tree"]);
    if (!gitCheck.ok || gitCheck.stdout.trim() !== "true") {
      return { ok: false, error: "Workspace is not a Git repository" };
    }

    const headRes = await runGit(absWt, ["rev-parse", "--verify", "HEAD"]);
    const parentSha = headRes.ok ? headRes.stdout.trim() : undefined;
    const safeTask = options.taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
    const safeName = options.checkpointName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const ref = `refs/kovra/checkpoints/${safeTask}/${safeName}`;

    // Fast path: if worktree has zero uncommitted/untracked changes (ignoring .kovra),
    // point the hidden checkpoint ref straight at HEAD without touching a temporary index.
    if (parentSha) {
      const statusRes = await runGit(absWt, ["status", "--porcelain"]);
      const dirtyLines = statusRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.endsWith(".kovra") && !l.includes(".kovra/"));
      if (dirtyLines.length === 0) {
        const [treeRes, refRes] = await Promise.all([
          runGit(absWt, ["rev-parse", "HEAD^{tree}"]),
          runGit(absWt, ["update-ref", ref, parentSha]),
        ]);
        if (refRes.ok && treeRes.ok) {
          return {
            ok: true,
            ref,
            commitSha: parentSha,
            treeSha: treeRes.stdout.trim(),
          };
        }
      }
    }

    const tempIndexPath = join(tmpdir(), `kovra-idx-${randomUUID().slice(0, 12)}`);
    const env = { GIT_INDEX_FILE: tempIndexPath };

    try {
      if (parentSha) {
        await runGit(absWt, ["read-tree", parentSha], env);
      }
      const addRes = await runGit(absWt, ["add", "-A"], env);
      if (!addRes.ok) {
        return { ok: false, error: `Failed to snapshot worktree into private index: ${addRes.stderr}` };
      }
      // Always exclude internal .kovra metadata from snapshots even if unignored.
      await runGit(absWt, ["rm", "-rf", "--cached", "--ignore-unmatch", ".kovra"], env);

      const treeRes = await runGit(absWt, ["write-tree"], env);
      if (!treeRes.ok || !treeRes.stdout.trim()) {
        return { ok: false, error: `git write-tree failed: ${treeRes.stderr}` };
      }
      const treeSha = treeRes.stdout.trim();

      const commitArgs = [
        "-c",
        "user.name=Kovra",
        "-c",
        "user.email=kovra@local",
        "commit-tree",
        treeSha,
        ...(parentSha ? ["-p", parentSha] : []),
        "-m",
        options.message ?? `kovra checkpoint ${options.taskId}/${options.checkpointName}`,
      ];
      const commitRes = await runGit(absWt, commitArgs);
      if (!commitRes.ok || !commitRes.stdout.trim()) {
        return { ok: false, error: `git commit-tree failed: ${commitRes.stderr}` };
      }
      const commitSha = commitRes.stdout.trim();

      const refRes = await runGit(absWt, ["update-ref", ref, commitSha]);
      if (!refRes.ok) {
        return { ok: false, error: `git update-ref failed: ${refRes.stderr}` };
      }

      return { ok: true, ref, commitSha, treeSha };
    } finally {
      try {
        if (existsSync(tempIndexPath)) unlinkSync(tempIndexPath);
      } catch {
        // best-effort temp index cleanup
      }
    }
  }

  /**
   * Computes exact per-run diff between two hidden checkpoint refs (or any two Git refs).
   */
  async diffCheckpoints(
    worktreePath: string,
    fromRef: string,
    toRef: string,
    maxChars = this.maxDiffChars,
  ): Promise<RunDiffResult> {
    const absWt = resolve(worktreePath);
    if (!existsSync(absWt)) {
      return {
        ok: false,
        fromRef,
        toRef,
        changedFiles: [],
        diffStat: "",
        diffExcerpt: "",
        error: `Worktree does not exist: ${absWt}`,
      };
    }

    const [namesRes, statRes, diffRes] = await Promise.all([
      runGit(absWt, ["diff", "--name-only", fromRef, toRef]),
      runGit(absWt, ["diff", "--stat", fromRef, toRef]),
      runGit(absWt, ["diff", fromRef, toRef]),
    ]);

    if (!diffRes.ok) {
      return {
        ok: false,
        fromRef,
        toRef,
        changedFiles: [],
        diffStat: "",
        diffExcerpt: "",
        error: diffRes.stderr || `Failed to diff ${fromRef}..${toRef}`,
      };
    }

    const changedFiles = namesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rawDiff = diffRes.stdout.trim();
    const diffExcerpt =
      rawDiff.length > maxChars
        ? `${rawDiff.slice(0, maxChars)}\n... (truncated ${rawDiff.length - maxChars} chars)`
        : rawDiff;

    return {
      ok: true,
      fromRef,
      toRef,
      changedFiles,
      diffStat: statRes.stdout.trim(),
      diffExcerpt,
    };
  }

  /**
   * Restores a worktree's files to match a hidden checkpoint ref EXACTLY (handling additions,
   * modifications, deletions, and untracked files) without altering `HEAD` commit history.
   */
  async restoreCheckpoint(
    worktreePath: string,
    checkpointRef: string,
  ): Promise<{ ok: boolean; error?: string }> {
    const absWt = resolve(worktreePath);
    if (!existsSync(absWt)) {
      return { ok: false, error: `Worktree does not exist: ${absWt}` };
    }

    const verifyRef = await runGit(absWt, ["rev-parse", "--verify", checkpointRef]);
    if (!verifyRef.ok) {
      return { ok: false, error: `Checkpoint ref not found: ${checkpointRef}` };
    }

    // 1. Make working directory + index match the checkpoint tree exactly (handles adds, edits, deletes).
    const readTreeRes = await runGit(absWt, ["read-tree", "--reset", "-u", checkpointRef]);
    if (!readTreeRes.ok) {
      return { ok: false, error: `Failed to restore checkpoint tree: ${readTreeRes.stderr}` };
    }

    // 2. Remove any untracked files created after the checkpoint (preserving .kovra).
    await runGit(absWt, ["clean", "-fd", "-e", ".kovra"]);

    // 3. Reset index back to HEAD without modifying restored files, so `git diff` reflects checkpoint vs HEAD.
    const headCheck = await runGit(absWt, ["rev-parse", "--verify", "HEAD"]);
    if (headCheck.ok) {
      await runGit(absWt, ["reset", "--mixed", "HEAD"]);
    }

    return { ok: true };
  }

  async removeWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    const absRepo = resolve(repoPath);
    const absWt = resolve(worktreePath);
    if (absRepo !== absWt) {
      await runGit(absRepo, ["worktree", "remove", "--force", absWt]);
      await runGit(absRepo, ["worktree", "prune"]);
    }
    if (branchName && branchName.startsWith("kovra/")) {
      await runGit(absRepo, ["branch", "-D", branchName]);
      // Clean up any hidden checkpoint refs belonging to this taskId.
      const taskId = branchName.slice("kovra/".length).replace(/[^a-zA-Z0-9._-]/g, "_");
      const refsRes = await runGit(absRepo, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/kovra/checkpoints/${taskId}/`,
      ]);
      if (refsRes.ok) {
        for (const ref of refsRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)) {
          await runGit(absRepo, ["update-ref", "-d", ref]);
        }
      }
    }
  }
}
