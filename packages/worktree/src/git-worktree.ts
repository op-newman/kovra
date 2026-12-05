import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { waitForProcessGroupExit } from "../../core/src/process-cancellation.ts";
import type {
  ApplyLocalResult,
  BranchIntegrationResult,
  CheckpointCaptureResult,
  MergeResult,
  PrepareWorktreeOptions,
  PromoteBranchResult,
  RunDiffResult,
  VerificationResult,
  WorkspaceAdapter,
  WorkspaceProjectConfig,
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
  private readonly assignedPorts = new Map<string, number>();

  constructor(options: GitWorktreeManagerOptions = {}) {
    this.worktreesRoot = options.worktreesRoot;
    this.useIsolatedWorktree = options.useIsolatedWorktree ?? true;
    this.maxDiffChars = options.maxDiffChars ?? 6000;
  }

  getWorkspaceProjectConfig(repoPath: string): {
    config: WorkspaceProjectConfig;
    hasConfigFile: boolean;
    hasWorktreeInclude: boolean;
    worktreeIncludeEntries: string[];
  } {
    const absRepo = resolve(repoPath);
    const cfgPath = join(absRepo, ".kovra", "workspace.json");
    const includePath = join(absRepo, ".worktreeinclude");

    let config: WorkspaceProjectConfig = {};
    let hasConfigFile = false;
    if (existsSync(cfgPath)) {
      hasConfigFile = true;
      try {
        config = JSON.parse(readFileSync(cfgPath, "utf8")) as WorkspaceProjectConfig;
      } catch {
        config = {};
      }
    }

    let hasWorktreeInclude = false;
    const worktreeIncludeEntries: string[] = [];
    if (existsSync(includePath)) {
      hasWorktreeInclude = true;
      try {
        const lines = readFileSync(includePath, "utf8").split(/\r?\n/);
        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          worktreeIncludeEntries.push(trimmed);
        }
      } catch {
        // ignore unreadable .worktreeinclude
      }
    }

    return { config, hasConfigFile, hasWorktreeInclude, worktreeIncludeEntries };
  }

  allocatePort(repoPath: string, taskId: string): number {
    const existing = this.assignedPorts.get(taskId);
    if (existing !== undefined) return existing;
    const { config } = this.getWorkspaceProjectConfig(repoPath);
    const basePort = Math.max(1024, Math.min(60000, config.basePort ?? 4400));
    const used = new Set(this.assignedPorts.values());
    let candidate = basePort;
    while (used.has(candidate)) {
      candidate += 2; // reserve candidate + (candidate+1) per workspace
    }
    this.assignedPorts.set(taskId, candidate);
    return candidate;
  }

  releasePort(taskId: string): void {
    this.assignedPorts.delete(taskId);
  }

  private async runShellCommand(
    cwd: string,
    command: string,
    env: Record<string, string>,
    timeoutMs = 120_000,
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    return new Promise((resolvePromise) => {
      const child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill("SIGTERM");
          resolvePromise({ ok: false, stdout, stderr: `${stderr}\nCommand timed out`.trim() });
        }
      }, timeoutMs);
      child.stdout?.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      child.stderr?.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ ok: false, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise({ ok: (code ?? 1) === 0, stdout, stderr });
      });
    });
  }

  private async bootstrapWorktree(
    absRepo: string,
    worktreePath: string,
    port: number,
  ): Promise<boolean> {
    const { config, hasConfigFile, hasWorktreeInclude, worktreeIncludeEntries } =
      this.getWorkspaceProjectConfig(absRepo);
    if (!hasConfigFile && !hasWorktreeInclude) {
      return false;
    }

    let touched = false;
    const filesToCopy = new Set<string>([
      ...worktreeIncludeEntries,
      ...(Array.isArray(config.includeFiles) ? config.includeFiles : []),
    ]);

    for (const rel of filesToCopy) {
      const cleanRel = rel.replace(/^[/\\]+/, "");
      if (!cleanRel || cleanRel.includes("..")) continue;
      const src = join(absRepo, cleanRel);
      const dst = join(worktreePath, cleanRel);
      if (!existsSync(src) || existsSync(dst)) continue;
      try {
        mkdirSync(dirname(dst), { recursive: true });
        cpSync(src, dst, { recursive: true });
        touched = true;
      } catch {
        // best-effort copy of gitignored local file
      }
    }

    const symlinks = Array.isArray(config.symlinks) ? config.symlinks : [];
    for (const rel of symlinks) {
      const cleanRel = rel.replace(/^[/\\]+/, "");
      if (!cleanRel || cleanRel.includes("..")) continue;
      const src = join(absRepo, cleanRel);
      const dst = join(worktreePath, cleanRel);
      if (!existsSync(src) || existsSync(dst)) continue;
      try {
        mkdirSync(dirname(dst), { recursive: true });
        const st = statSync(src);
        const type = st.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file";
        try {
          symlinkSync(src, dst, type);
        } catch {
          // Graceful fallback when OS/sandbox restricts directory junctions or symlinks
          cpSync(src, dst, { recursive: true });
        }
        touched = true;
      } catch {
        // best-effort symlink/copy
      }
    }

    const setupSpec =
      process.platform === "win32"
        ? (config.setupWindows ?? config.setup)
        : (config.setupUnix ?? config.setup);
    const setupCmds = Array.isArray(setupSpec)
      ? setupSpec
      : typeof setupSpec === "string" && setupSpec.trim()
        ? [setupSpec]
        : [];

    if (setupCmds.length > 0) {
      const env = {
        KOVRA_ROOT_PATH: absRepo,
        KOVRA_WORKSPACE_PATH: worktreePath,
        KOVRA_PORT: String(port),
        KOVRA_PORT_SECONDARY: String(port + 1),
      };
      for (const cmd of setupCmds) {
        await this.runShellCommand(worktreePath, cmd, env);
        touched = true;
      }
    }

    return touched;
  }

  async prepareWorktree(
    repoPath: string,
    taskId: string,
    baseBranch?: string,
    options?: PrepareWorktreeOptions,
  ): Promise<{
    worktreePath: string;
    branchName: string;
    isGitRepo: boolean;
    detachedHead?: boolean;
    port?: number;
    bootstrapped?: boolean;
  }> {
    const absRepo = resolve(repoPath);
    const mode = options?.mode ?? "isolated";
    const gitCheck = await runGit(absRepo, ["rev-parse", "--is-inside-work-tree"]);
    const isGitRepo = gitCheck.ok && gitCheck.stdout.trim() === "true";

    if (!isGitRepo) {
      return {
        worktreePath: absRepo,
        branchName: "local-nogit",
        isGitRepo: false,
        detachedHead: false,
      };
    }

    const headCheck = await runGit(absRepo, ["rev-parse", "--verify", "HEAD"]);
    if (!headCheck.ok || !this.useIsolatedWorktree || mode === "local-readonly" || mode === "local-inplace") {
      const currentBranch = await runGit(absRepo, ["rev-parse", "--abbrev-ref", "HEAD"]);
      return {
        worktreePath: absRepo,
        branchName: currentBranch.ok ? currentBranch.stdout.trim() : "HEAD",
        isGitRepo: true,
        detachedHead: false,
      };
    }

    const detached = options?.detached === true;
    const branchName = detached ? "detached" : `kovra/${taskId}`;
    const rootDir = this.worktreesRoot ?? join(absRepo, ".kovra", "worktrees");
    mkdirSync(rootDir, { recursive: true });
    const worktreePath = join(rootDir, taskId);
    const port = options?.port ?? this.allocatePort(absRepo, taskId);

    if (existsSync(worktreePath)) {
      return { worktreePath, branchName, isGitRepo: true, detachedHead: detached, port, bootstrapped: false };
    }

    const ref = baseBranch ?? "HEAD";
    if (detached) {
      const addResult = await runGit(absRepo, ["worktree", "add", "--detach", worktreePath, ref]);
      if (!addResult.ok) {
        throw new Error(`Failed to create detached git worktree at ${worktreePath}: ${addResult.stderr}`);
      }
    } else {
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
    }

    const bootstrapped = await this.bootstrapWorktree(absRepo, worktreePath, port);
    return { worktreePath, branchName, isGitRepo: true, detachedHead: detached, port, bootstrapped };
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

    const [headRes, statusRes] = await Promise.all([
      runGit(absPath, ["rev-parse", "--short", "HEAD"]),
      runGit(absPath, ["status", "--porcelain"]),
    ]);
    // Diff against HEAD (when present) so BOTH staged (e.g. `git add`) and unstaged edits are captured!
    const diffArgs = headRes.ok ? ["diff", "HEAD"] : ["diff", "--cached"];
    const statArgs = headRes.ok ? ["diff", "HEAD", "--stat"] : ["diff", "--cached", "--stat"];
    const [statRes, diffRes] = await Promise.all([
      runGit(absPath, statArgs),
      runGit(absPath, diffArgs),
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

    // If working tree is clean on a kovra/* or detached isolated worktree,
    // compute the cumulative diff against main/master merge-base so reviewers see the full integrated work.
    if (!rawDiff && (branchName.startsWith("kovra/") || branchName === "detached" || branchName === "HEAD")) {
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
    envOverrides?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<VerificationResult> {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return { command, ok: false, exitCode: 130, durationMs: 0, stdout: "", stderr: "Verification cancelled", ranAt: Date.now() };
    }
    return new Promise<VerificationResult>((resolvePromise) => {
      const child = spawn(command, {
        cwd: worktreePath,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32",
        env: envOverrides ? { ...process.env, ...envOverrides } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let interruption: "cancelled" | "timed out" | undefined;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let stopTree: Promise<void> | undefined;
      const stop = (reason: "cancelled" | "timed out"): void => {
        if (interruption) return;
        interruption = reason;
        if (process.platform === "win32" && child.pid) {
          stopTree = new Promise<void>((resolve) => {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
            killer.once("error", () => { child.kill("SIGKILL"); resolve(); });
            killer.once("close", (code) => { if (code !== 0) child.kill("SIGKILL"); resolve(); });
          });
          return;
        }
        const sendSignal = (name: NodeJS.Signals): void => {
          try { if (child.pid) process.kill(-child.pid, name); } catch { /* Already exited. */ }
        };
        sendSignal("SIGTERM");
        stopTree = new Promise<void>((resolve) => {
          // Keep the lease during the grace period even if the shell exits first:
          // grandchildren in its group may still be alive and ignoring SIGTERM.
          forceTimer = setTimeout(async () => {
            sendSignal("SIGKILL");
            if (child.pid) await waitForProcessGroupExit(child.pid);
            resolve();
          }, 1500);
          child.once("close", () => {
            try { if (child.pid) process.kill(-child.pid, 0); }
            catch { if (forceTimer) clearTimeout(forceTimer); resolve(); }
          });
        });
      };
      const onAbort = (): void => stop("cancelled");
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => stop("timed out"), timeoutMs);
      let spawnError: Error | undefined;
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      // Node emits close after error; it is the only completion boundary here.
      child.once("error", (err) => { spawnError = err; });
      child.once("close", async (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        await stopTree;
        const exitCode = interruption === "cancelled" ? 130 : interruption === "timed out" ? 124 : (code ?? 1);
        resolvePromise({
          command,
          ok: !interruption && !spawnError && exitCode === 0,
          exitCode,
          durationMs: Date.now() - startedAt,
          stdout,
          stderr: [stderr, spawnError?.message, interruption ? `Verification ${interruption}${interruption === "timed out" ? ` after ${timeoutMs}ms` : ""}` : ""].filter(Boolean).join("\n"),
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

    const isIsolatedBranch =
      options.branchName.startsWith("kovra/") ||
      options.branchName === "detached" ||
      options.branchName === "HEAD";
    if (absRepo === absWt || !isIsolatedBranch) {
      return {
        ok: false,
        sourceBranch: options.branchName,
        targetBranch,
        cleanedUp: false,
        error: "Task is not running in an isolated Kovra Git worktree.",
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

    // Perform clean no-ff merge onto main branch (supports both named kovra/* branches and detached HEAD commits).
    let mergeRef = options.branchName;
    if (options.branchName === "detached" || options.branchName === "HEAD") {
      const wtHead = await runGit(absWt, ["rev-parse", "HEAD"]);
      if (!wtHead.ok || !wtHead.stdout.trim()) {
        return {
          ok: false,
          sourceBranch: options.branchName,
          targetBranch,
          cleanedUp: false,
          error: "Failed to resolve detached worktree HEAD commit for merge.",
        };
      }
      mergeRef = wtHead.stdout.trim();
    }

    const mergeRes = await runGit(absRepo, [
      "-c",
      "user.name=Kovra",
      "-c",
      "user.email=kovra@local",
      "merge",
      "--no-ff",
      mergeRef,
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

  async abortMergeInWorktree(worktreePath: string, options: { recoveryTaskId?: string } = {}): Promise<void> {
    const absWt = resolve(worktreePath);
    const pending = await runGit(absWt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    if (!pending.ok) {
      const unmerged = await runGit(absWt, ["ls-files", "-u"]);
      if (!unmerged.ok || unmerged.stdout.trim()) throw new Error(`Cannot confirm a clean merge index in ${absWt}: ${unmerged.stderr || unmerged.stdout}`);
      return;
    }
    // A resolver may change a non-conflicted incoming file, making ordinary
    // merge --abort refuse to overwrite it. Preserve the entire attempt first.
    const recovery = options.recoveryTaskId ? await this.captureCheckpoint({
      worktreePath: absWt, taskId: options.recoveryTaskId,
      checkpointName: `conflict-recovery-${randomUUID().slice(0, 8)}`,
      message: "Preserve interrupted DAG conflict resolution before abort",
    }) : undefined;
    if (options.recoveryTaskId && (!recovery?.ok || !recovery.ref)) {
      throw new Error(`Could not preserve interrupted merge changes; merge retained for recovery: ${recovery?.error ?? "checkpoint missing"}`);
    }
    const aborted = await runGit(absWt, ["merge", "--abort"]);
    if (!aborted.ok) {
      if (!recovery?.ok || !recovery.ref) {
        throw new Error(`Git merge --abort failed; workspace retained for manual recovery: ${aborted.stderr || aborted.stdout}. ${recovery?.error ?? "No recovery checkpoint authorized."}`);
      }
      // Only the scheduler authorizes this fallback while it exclusively owns
      // the integration worktree; HEAD is still the pre-merge integration commit.
      const reset = await runGit(absWt, ["reset", "--hard", "HEAD"]);
      if (!reset.ok) throw new Error(`Merge recovery failed; saved changes at ${recovery.ref}: ${reset.stderr || reset.stdout}`);
      const cleaned = await runGit(absWt, ["clean", "-fd", "-e", ".kovra"]);
      if (!cleaned.ok) throw new Error(`Merge cleanup failed; saved changes at ${recovery.ref}: ${cleaned.stderr || cleaned.stdout}`);
    }
    const [mergeHead, unmerged] = await Promise.all([
      runGit(absWt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]),
      runGit(absWt, ["ls-files", "-u"]),
    ]);
    if (mergeHead.ok || !unmerged.ok || unmerged.stdout.trim()) {
      throw new Error(`Merge cleanup is unconfirmed in ${absWt}${recovery?.ref ? `; recovery checkpoint ${recovery.ref}` : ""}`);
    }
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

  /**
   * Returns true if the isolated worktree has uncommitted/untracked changes (ignoring `.kovra`)
   * OR has commits ahead of the base branch (main/master). Used for Zero-Diff Auto-GC.
   */
  async hasWorkspaceChanges(worktreePath: string, baseBranch?: string): Promise<boolean> {
    const absWt = resolve(worktreePath);
    if (!existsSync(absWt)) return false;

    const statusRes = await runGit(absWt, ["status", "--porcelain"]);
    const dirtyLines = statusRes.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.endsWith(".kovra") && !l.includes(".kovra/"));
    if (dirtyLines.length > 0) return true;

    const candidates = baseBranch ? [baseBranch, "main", "master"] : ["main", "master"];
    for (const candidate of candidates) {
      const baseRes = await runGit(absWt, ["merge-base", "HEAD", candidate]);
      if (baseRes.ok && baseRes.stdout.trim()) {
        const headRes = await runGit(absWt, ["rev-parse", "HEAD"]);
        if (headRes.ok && headRes.stdout.trim() !== baseRes.stdout.trim()) {
          return true;
        }
        return false;
      }
    }
    return false;
  }

  /**
   * Codex-style "Apply to Local": safely previews an isolated worktree's changes onto the main repository
   * working directory without committing or merging branches, after capturing a Hidden-Ref safety checkpoint
   * on the main repo so the user can always revert in 1 click.
   */
  async applyWorktreeToLocal(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    taskId: string;
  }): Promise<ApplyLocalResult> {
    const absRepo = resolve(options.repoPath);
    const absWt = resolve(options.worktreePath);
    if (absRepo === absWt) {
      return { ok: false, appliedFiles: [], error: "Task is already running in the local workspace." };
    }
    if (!existsSync(absWt)) {
      return { ok: false, appliedFiles: [], error: `Worktree directory does not exist: ${absWt}` };
    }

    // 1. Capture safety Hidden-Ref Checkpoint on main repo BEFORE touching any files.
    const backupName = `pre-apply-${options.taskId}-${Date.now()}`;
    const backup = await this.captureCheckpoint({
      worktreePath: absRepo,
      taskId: "local",
      checkpointName: backupName,
      message: `kovra pre-apply safety snapshot before applying ${options.taskId}`,
    });
    if (!backup.ok || !backup.ref) {
      return {
        ok: false,
        appliedFiles: [],
        error: `Failed to capture safety checkpoint on local repo: ${backup.error ?? "unknown"}`,
      };
    }

    // 2. Capture full snapshot (including untracked files) of the isolated worktree.
    const srcSnap = await this.captureCheckpoint({
      worktreePath: absWt,
      taskId: options.taskId,
      checkpointName: `apply-src-${Date.now()}`,
      message: `kovra apply snapshot for ${options.taskId}`,
    });
    if (!srcSnap.ok || !srcSnap.ref) {
      return {
        ok: false,
        appliedFiles: [],
        backupCheckpointRef: backup.ref,
        error: `Failed to snapshot source worktree: ${srcSnap.error ?? "unknown"}`,
      };
    }
    const srcSnapRef = srcSnap.ref;

    // 3. Find merge-base between source worktree HEAD and local main repo HEAD.
    const localHead = await runGit(absRepo, ["rev-parse", "HEAD"]);
    const baseRes = localHead.ok
      ? await runGit(absWt, ["merge-base", "HEAD", localHead.stdout.trim()])
      : { ok: false, stdout: "", stderr: "" };
    const baseSha = baseRes.ok && baseRes.stdout.trim() ? baseRes.stdout.trim() : "HEAD";

    const nameStatusRes = await runGit(absRepo, ["diff", "--name-status", "-z", baseSha, srcSnap.ref]);
    if (!nameStatusRes.ok) {
      await this.restoreCheckpoint(absRepo, backup.ref);
      return {
        ok: false,
        appliedFiles: [],
        backupCheckpointRef: backup.ref,
        error: `Failed to compute worktree diff: ${nameStatusRes.stderr || nameStatusRes.stdout}`,
      };
    }

    const { config, worktreeIncludeEntries } = this.getWorkspaceProjectConfig(absRepo);
    const normalizeRel = (p: string) => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const configuredSymlinks = new Set(
      (Array.isArray(config.symlinks) ? config.symlinks : []).map(normalizeRel).filter(Boolean),
    );
    const configuredCopies = new Set(
      [
        ...worktreeIncludeEntries,
        ...(Array.isArray(config.includeFiles) ? config.includeFiles : []),
      ]
        .map(normalizeRel)
        .filter(Boolean),
    );
    const matchesConfiguredEntry = (rel: string, entries: Set<string>): boolean => {
      const norm = normalizeRel(rel);
      for (const entry of entries) {
        if (norm === entry || norm.startsWith(`${entry}/`)) return true;
      }
      return false;
    };
    const isBootstrapArtifactToSkip = async (relPath: string): Promise<boolean> => {
      const norm = normalizeRel(relPath);
      if (!norm || norm === ".kovra" || norm.startsWith(".kovra/")) return true;

      const wtFull = join(absWt, norm);
      const repoFull = join(absRepo, norm);

      // 1. Skip actual bootstrap symlinks/junctions pointing back to the matching local repo path.
      //    Verify the actual link/mode rather than trusting config alone, so a real new file created
      //    when no symlink existed is never dropped.
      let isActualBootstrapSymlink = false;
      try {
        const wtLstat = lstatSync(wtFull);
        if (wtLstat.isSymbolicLink()) {
          const linkTarget = resolve(dirname(wtFull), readlinkSync(wtFull));
          const expectedTarget = existsSync(repoFull) ? realpathSync(repoFull) : resolve(repoFull);
          const resolvedTarget = existsSync(linkTarget) ? realpathSync(linkTarget) : linkTarget;
          const samePath =
            process.platform === "win32"
              ? resolvedTarget.toLowerCase() === expectedTarget.toLowerCase()
              : resolvedTarget === expectedTarget;
          if (samePath) isActualBootstrapSymlink = true;
        }
      } catch {
        // Check snapshot tree mode below in case worktree entry was already modified or symlinked on POSIX.
      }
      if (!isActualBootstrapSymlink && configuredSymlinks.has(norm) && existsSync(repoFull)) {
        const lsRes = await runGit(
          absRepo,
          ["ls-tree", "-z", srcSnapRef, "--", norm],
          { GIT_LITERAL_PATHSPECS: "1" },
        );
        if (lsRes.ok && lsRes.stdout.startsWith("120000 ")) {
          const blobRes = await runGit(absRepo, ["cat-file", "blob", `${srcSnapRef}:${norm}`]);
          if (blobRes.ok && blobRes.stdout.trim()) {
            const linkTarget = resolve(dirname(wtFull), blobRes.stdout.trim());
            const expectedTarget = resolve(repoFull);
            const samePath =
              process.platform === "win32"
                ? linkTarget.toLowerCase() === expectedTarget.toLowerCase()
                : linkTarget === expectedTarget;
            if (samePath) isActualBootstrapSymlink = true;
          }
        }
      }
      if (isActualBootstrapSymlink) return true;

      // 2. Skip unmodified bootstrap copies (.worktreeinclude / includeFiles / symlink copy-fallback)
      //    only when the exact same file already exists byte-for-byte in the local repo.
      const inBootstrapCopyScope =
        matchesConfiguredEntry(norm, configuredCopies) || matchesConfiguredEntry(norm, configuredSymlinks);
      if (inBootstrapCopyScope && existsSync(repoFull) && existsSync(wtFull)) {
        try {
          const repoStat = lstatSync(repoFull);
          const wtStat = lstatSync(wtFull);
          if (repoStat.isFile() && wtStat.isFile() && repoStat.size === wtStat.size) {
            if (Buffer.compare(readFileSync(repoFull), readFileSync(wtFull)) === 0) {
              return true;
            }
          }
        } catch {
          // If comparison fails, err on the side of preserving user/worker changes.
        }
      }

      return false;
    };

    const tokens = nameStatusRes.stdout.split("\0");
    const appliedFiles: string[] = [];
    const literalPathspecs = new Set<string>();
    for (let i = 0; i < tokens.length; ) {
      const status = tokens[i++];
      if (!status) break;
      const code = status[0];
      if (code === "R" || code === "C") {
        const oldPath = tokens[i++];
        const newPath = tokens[i++];
        if (!oldPath || !newPath) break;
        const normOld = normalizeRel(oldPath);
        const normNew = normalizeRel(newPath);
        if (normNew.startsWith(".kovra/") || normNew === ".kovra") continue;
        // Renames/copies always originate from a tracked file in baseSha: never skip them.
        appliedFiles.push(normNew);
        literalPathspecs.add(normOld);
        literalPathspecs.add(normNew);
      } else {
        const filePath = tokens[i++];
        if (!filePath) break;
        const norm = normalizeRel(filePath);
        if (!norm || norm === ".kovra" || norm.startsWith(".kovra/")) continue;
        // Tracked modifications/deletions/typechanges (non-'A') are NEVER excluded.
        if (code === "A" && (await isBootstrapArtifactToSkip(norm))) {
          continue;
        }
        appliedFiles.push(norm);
        literalPathspecs.add(norm);
      }
    }

    if (appliedFiles.length === 0 || literalPathspecs.size === 0) {
      return {
        ok: true,
        appliedFiles: [],
        backupCheckpointRef: backup.ref,
      };
    }

    // 4. Generate patch strictly for the filtered literal paths (no glob expansion) and apply cleanly.
    const patchFile = join(tmpdir(), `kovra-apply-${randomUUID().slice(0, 10)}.patch`);
    try {
      const pathList = [...literalPathspecs];
      const patchChunks: string[] = [];
      const CHUNK_SIZE = 150;
      for (let offset = 0; offset < pathList.length; offset += CHUNK_SIZE) {
        const chunk = pathList.slice(offset, offset + CHUNK_SIZE);
        const patchRes = await runGit(
          absRepo,
          ["diff", "--binary", baseSha, srcSnap.ref, "--", ...chunk],
          { GIT_LITERAL_PATHSPECS: "1" },
        );
        if (!patchRes.ok) {
          await this.restoreCheckpoint(absRepo, backup.ref);
          return {
            ok: false,
            appliedFiles: [],
            backupCheckpointRef: backup.ref,
            error: `Failed to generate apply patch: ${patchRes.stderr || patchRes.stdout}`,
          };
        }
        if (patchRes.stdout) {
          patchChunks.push(patchRes.stdout);
        }
      }

      const fullPatch = patchChunks.join("");
      if (!fullPatch.trim()) {
        return {
          ok: true,
          appliedFiles: [],
          backupCheckpointRef: backup.ref,
        };
      }

      writeFileSync(patchFile, fullPatch, "utf8");
      const applyRes = await runGit(absRepo, ["apply", "--3way", "--whitespace=nowarn", patchFile]);
      if (!applyRes.ok) {
        // Restore main repo cleanly if partial apply failed
        await this.restoreCheckpoint(absRepo, backup.ref);
        return {
          ok: false,
          appliedFiles: [],
          backupCheckpointRef: backup.ref,
          error: `Apply conflict (reverted local workspace cleanly): ${applyRes.stderr || applyRes.stdout}`,
        };
      }
      // Reset index so applied edits appear cleanly as unstaged working tree changes in IDE
      await runGit(absRepo, ["reset", "--mixed", "HEAD"]);
      return {
        ok: true,
        appliedFiles,
        backupCheckpointRef: backup.ref,
      };
    } finally {
      try {
        if (existsSync(patchFile)) unlinkSync(patchFile);
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  /**
   * Codex-style "Create branch here": promotes a detached-HEAD isolated worktree to a named Git branch.
   */
  async promoteDetachedToBranch(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<PromoteBranchResult> {
    const absWt = resolve(options.worktreePath);
    if (!existsSync(absWt)) {
      return { ok: false, error: `Worktree does not exist: ${absWt}` };
    }
    const prevRes = await runGit(absWt, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const previousBranch = prevRes.ok ? prevRes.stdout.trim() : "HEAD";
    const safeName = options.branchName.trim().replace(/\s+/g, "-");
    if (!safeName) {
      return { ok: false, error: "Branch name must not be empty." };
    }
    const createRes = await runGit(absWt, ["checkout", "-b", safeName]);
    if (!createRes.ok) {
      return { ok: false, error: createRes.stderr || createRes.stdout || `Failed to create branch ${safeName}` };
    }
    return { ok: true, branchName: safeName, previousBranch };
  }

  async removeWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void> {
    const absRepo = resolve(repoPath);
    const absWt = resolve(worktreePath);
    const derivedTaskId =
      branchName && branchName.startsWith("kovra/")
        ? branchName.slice("kovra/".length)
        : absRepo !== absWt
          ? basename(absWt)
          : undefined;

    // Run optional `.kovra/workspace.json` archive hook right before removal.
    if (absRepo !== absWt && existsSync(absWt)) {
      const { config } = this.getWorkspaceProjectConfig(absRepo);
      const archiveCmds = Array.isArray(config.archive)
        ? config.archive
        : typeof config.archive === "string" && config.archive.trim()
          ? [config.archive]
          : [];
      const port = derivedTaskId ? this.assignedPorts.get(derivedTaskId) : undefined;
      for (const cmd of archiveCmds) {
        await this.runShellCommand(absWt, cmd, {
          KOVRA_ROOT_PATH: absRepo,
          KOVRA_WORKSPACE_PATH: absWt,
          KOVRA_PORT: String(port ?? ""),
        });
      }
    }

    if (absRepo !== absWt) {
      // Retry worktree removal on Windows where a just-finished persistent worker may briefly hold a handle.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const rmRes = await runGit(absRepo, ["worktree", "remove", "--force", absWt]);
        if (rmRes.ok || !existsSync(absWt)) break;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
      if (existsSync(absWt)) {
        try {
          rmSync(absWt, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
        } catch {
          // best-effort fallback
        }
      }
      await runGit(absRepo, ["worktree", "prune"]);
    }
    if (derivedTaskId) {
      this.releasePort(derivedTaskId);
    }
    if (branchName && branchName.startsWith("kovra/")) {
      await runGit(absRepo, ["branch", "-D", branchName]);
    }
    if (derivedTaskId) {
      // Clean up any hidden checkpoint refs belonging to this taskId (works for both named and detached worktrees).
      const safeTask = derivedTaskId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const refsRes = await runGit(absRepo, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/kovra/checkpoints/${safeTask}/`,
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

  /**
   * Removes orphaned leftover directories under `.kovra/worktrees/` that are no longer
   * registered in `git worktree list` (e.g. after transient Windows handle locks).
   */
  async pruneOrphanWorktreeDirs(repoPath: string): Promise<string[]> {
    const absRepo = resolve(repoPath);
    const rootDir = this.worktreesRoot ?? join(absRepo, ".kovra", "worktrees");
    if (!existsSync(rootDir)) return [];

    await runGit(absRepo, ["worktree", "prune"]);
    const listRes = await runGit(absRepo, ["worktree", "list", "--porcelain"]);
    if (!listRes.ok) return [];

    const activePaths = new Set<string>();
    for (const line of listRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const wtPath = resolve(line.slice("worktree ".length).trim());
        activePaths.add(process.platform === "win32" ? wtPath.toLowerCase() : wtPath);
      }
    }

    const removed: string[] = [];
    for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = resolve(rootDir, entry.name);
      const key = process.platform === "win32" ? fullPath.toLowerCase() : fullPath;
      if (activePaths.has(key)) continue;
      try {
        rmSync(fullPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
        if (!existsSync(fullPath)) {
          removed.push(entry.name);
        }
      } catch {
        // ignore still-locked directory
      }
    }
    return removed;
  }
}
