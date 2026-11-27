import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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
      // Prefer native .exe, then .cmd/.bat, avoiding .ps1 PowerShell execution policy issues.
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
      ? await execFileAsync("cmd.exe", ["/d", "/s", "/c", binaryPath, ...versionArgs], {
          windowsHide: true,
          timeout: 8000,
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
    return spawn("cmd.exe", ["/d", "/s", "/c", binaryPath, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  return spawn(binaryPath, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function terminateProcess(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }, 1500).unref();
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
