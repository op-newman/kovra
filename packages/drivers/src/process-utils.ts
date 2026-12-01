import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { waitForProcessGroupExit } from "../../core/src/process-cancellation.ts";

const execFileAsync = promisify(execFile);
const processGroups = new WeakSet<ChildProcess>();
const exitPromises = new WeakMap<ChildProcess, Promise<void>>();
const terminationPromises = new WeakMap<ChildProcess, Promise<void>>();

function processClosed(child: ChildProcess): Promise<void> {
  let promise = exitPromises.get(child);
  if (!promise) {
    promise = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("close", () => resolve());
    });
    exitPromises.set(child, promise);
  }
  return promise;
}

/** Resolves only after the child closes and any requested tree termination completes. */
export async function waitForProcessExit(child: ChildProcess): Promise<void> {
  await processClosed(child);
  await terminationPromises.get(child);
}

function quoteCmdToken(token: string): string {
  if (token.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(token)) return token;
  return `"${token.replaceAll('"', '\\"')}"`;
}

function buildCmdCommandLine(binaryPath: string, args: string[]): string {
  const parts = [quoteCmdToken(binaryPath), ...args.map(quoteCmdToken)];
  // cmd.exe /d /s /c strips the outermost pair of quotes when the string starts and ends with ".
  return `"${parts.join(" ")}"`;
}

export async function resolveBinary(name: string, explicitPath?: string): Promise<string | undefined> {
  if (explicitPath) {
    return existsSync(explicitPath) ? explicitPath : undefined;
  }

  const isWin = process.platform === "win32";
  const locator = isWin ? "where.exe" : "which";

  try {
    const { stdout } = await execFileAsync(locator, [name], {
      windowsHide: true,
      timeout: 5000,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && existsSync(l));

    if (candidates.length === 0) return undefined;

    if (isWin) {
      const exe = candidates.find((c) => c.toLowerCase().endsWith(".exe"));
      if (exe) return exe;
      const cmd = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
      if (cmd) return cmd;
    }

    return candidates[0];
  } catch {
    return undefined;
  }
}

export async function probeBinaryVersion(
  binaryPath: string,
  versionArgs = ["--version"],
): Promise<string | undefined> {
  try {
    const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);
    const { stdout, stderr } = isWinCmd
      ? await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn("cmd.exe", ["/d", "/s", "/c", buildCmdCommandLine(binaryPath, versionArgs)], {
            windowsHide: true,
            windowsVerbatimArguments: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          let err = "";
          const timer = setTimeout(() => {
            terminateProcess(child);
            reject(new Error("version probe timeout"));
          }, 8000);
          child.stdout?.on("data", (d: Buffer) => {
            out += d.toString("utf8");
          });
          child.stderr?.on("data", (d: Buffer) => {
            err += d.toString("utf8");
          });
          child.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.on("close", () => {
            clearTimeout(timer);
            resolve({ stdout: out, stderr: err });
          });
        })
      : await execFileAsync(binaryPath, versionArgs, {
          windowsHide: true,
          timeout: 8000,
        });
    const lines = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("WARNING:"));
    return lines[0];
  } catch {
    return undefined;
  }
}

export function spawnCrossPlatform(
  binaryPath: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): ChildProcess {
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(binaryPath);
  if (isWinCmd) {
    return spawn("cmd.exe", ["/d", "/s", "/c", buildCmdCommandLine(binaryPath, args)], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  const child = spawn(binaryPath, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    // Each worker owns its process group; cancelling it must not leave shell children writing.
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (process.platform !== "win32") processGroups.add(child);
  void processClosed(child);
  return child;
}

export function terminateProcess(child: ChildProcess): void {
  if (terminationPromises.has(child)) return;
  const closed = processClosed(child);
  if (process.platform === "win32" && child.pid && child.exitCode === null && child.signalCode === null) {
    const termination = new Promise<void>((resolve) => {
      const fallbackKill = (): void => {
        try { child.kill("SIGKILL"); } catch { /* The close event remains authoritative. */ }
        resolve();
      };
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once("error", fallbackKill);
        killer.once("close", (code) => code === 0 ? resolve() : fallbackKill());
      } catch { fallbackKill(); }
    });
    terminationPromises.set(child, Promise.all([closed, termination]).then(() => undefined));
    return;
  }

  const groupId = processGroups.has(child) ? child.pid : undefined;
  const signal = (name: NodeJS.Signals): void => {
    try {
      if (groupId) process.kill(-groupId, name);
      else if (child.exitCode === null && child.signalCode === null) child.kill(name);
    } catch { /* Already exited, or not signalable: still wait for close. */ }
  };
  const groupAlive = (): boolean => {
    if (!groupId) return false;
    try { process.kill(-groupId, 0); return true; } catch { return false; }
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    if (!groupAlive()) return;
  }

  let finishEscalation!: () => void;
  const escalation = new Promise<void>((resolve) => { finishEscalation = resolve; });
  // A shell may exit before a grandchild which ignores SIGTERM. Do not release the
  // execution until the whole group has received SIGKILL or has already disappeared.
  const timer = setTimeout(async () => {
    signal("SIGKILL");
    if (groupId) await waitForProcessGroupExit(groupId);
    finishEscalation();
  }, 1500);
  void closed.then(() => {
    if (!groupAlive()) {
      clearTimeout(timer);
      finishEscalation();
    }
  });
  terminationPromises.set(child, Promise.all([closed, escalation]).then(() => undefined));
  signal("SIGTERM");
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          const item = this.items.shift()!;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}
