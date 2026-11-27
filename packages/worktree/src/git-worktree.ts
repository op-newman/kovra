import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  MergeResult,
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

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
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

    const combinedStat = [statRes.stdout.trim(), ...untrackedStatLines].filter(Boolean).join("\n");
    const rawDiff = [diffRes.stdout.trim(), ...untrackedDiffs].filter(Boolean).join("\n\n");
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

  async removeWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    const absRepo = resolve(repoPath);
    const absWt = resolve(worktreePath);
    if (absRepo !== absWt) {
      await runGit(absRepo, ["worktree", "remove", "--force", absWt]);
      await runGit(absRepo, ["worktree", "prune"]);
    }
    if (branchName && branchName.startsWith("kovra/")) {
      await runGit(absRepo, ["branch", "-D", branchName]);
    }
  }
}
