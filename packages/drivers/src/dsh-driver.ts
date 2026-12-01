import { createInterface } from "node:readline";
import {
  isQuotaErrorMessage,
  type AgentDriver,
  type DriverHealth,
  type DriverProfile,
  type NormalizedAgentEvent,
  type WorkerRunInput,
} from "../../core/src/index.ts";
import { AcpAgentDriver } from "./acp-client.ts";
import {
  AsyncEventQueue,
  probeBinaryVersion,
  resolveBinary,
  spawnCrossPlatform,
  terminateProcess,
  waitForProcessExit,
} from "./process-utils.ts";

export interface DshDriverOptions {
  binaryPath?: string;
  mode?: "acp" | "headless";
  profileName?: string;
  extraArgs?: string[];
}

export class DshDriver implements AgentDriver {
  readonly profile: DriverProfile;
  private readonly mode: "acp" | "headless";
  private readonly explicitBinaryPath?: string;
  private readonly profileName: string;
  private readonly extraArgs: string[];
  private readonly acpDelegate?: AcpAgentDriver;
  private readonly activeProcesses = new Map<string, () => Promise<void>>();

  constructor(options: DshDriverOptions = {}) {
    this.mode = options.mode ?? "acp";
    this.explicitBinaryPath = options.binaryPath;
    this.profileName = options.profileName ?? (this.mode === "acp" ? "acp" : "headless");
    this.extraArgs = options.extraArgs ?? [];

    this.profile = {
      id: "dsh",
      displayName: "DeepSeek Harness (dsh)",
      protocol: this.mode === "acp" ? "acp" : "headless-json",
      costTier: 1,
      qualityTier: 2,
      strengths: ["implement", "research", "fix", "verify"],
      command: "dsh",
    };

    if (this.mode === "acp") {
      this.acpDelegate = new AcpAgentDriver({
        profile: this.profile,
        command: "dsh",
        args: ["--profile", this.profileName, ...this.extraArgs],
        binaryPath: this.explicitBinaryPath,
      });
    }
  }

  async probeHealth(): Promise<DriverHealth> {
    if (this.acpDelegate) {
      return this.acpDelegate.probeHealth();
    }
    const binaryPath = await resolveBinary("dsh", this.explicitBinaryPath);
    if (!binaryPath) {
      return {
        driverId: this.profile.id,
        available: false,
        protocol: this.profile.protocol,
        reason: 'Binary "dsh" not found in PATH',
      };
    }
    const version = await probeBinaryVersion(binaryPath, ["--version"]);
    return {
      driverId: this.profile.id,
      available: true,
      protocol: this.profile.protocol,
      binaryPath,
      version,
    };
  }

  async respondPermission(runId: string, requestId: string, allow: boolean): Promise<void> {
    await this.acpDelegate?.respondPermission(runId, requestId, allow);
  }

  async interrupt(runId: string): Promise<void> {
    if (this.acpDelegate) {
      await this.acpDelegate.interrupt(runId);
      return;
    }
    await this.activeProcesses.get(runId)?.();
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    if (input.signal.aborted) return;
    if (this.acpDelegate) {
      yield* this.acpDelegate.startRun(input);
      return;
    }

    const binaryPath = await resolveBinary("dsh", this.explicitBinaryPath);
    if (!binaryPath) {
      yield { type: "error", fatal: true, message: 'DeepSeek Harness ("dsh") not found in PATH' };
      return;
    }

    if (input.signal.aborted) return;

    const args = ["--profile", this.profileName, ...this.extraArgs, input.prompt];
    const child = spawnCrossPlatform(binaryPath, args, {
      cwd: input.worktreePath,
      env: input.env ? { ...process.env, ...input.env } : undefined,
    });
    const queue = new AsyncEventQueue<NormalizedAgentEvent>();
    const closed = waitForProcessExit(child);

    const kill = (): Promise<void> => {
      terminateProcess(child);
      return waitForProcessExit(child);
    };
    this.activeProcesses.set(input.runId, kill);
    input.signal.addEventListener("abort", kill, { once: true });

    let stdoutLines: string[] = [];
    let stderrText = "";
    let sawQuotaError = false;

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrText += text;
      if (!sawQuotaError && isQuotaErrorMessage(text)) {
        sawQuotaError = true;
        queue.push({ type: "quota_error", rawMessage: text.trim() });
      }
    });

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      stdoutLines.push(trimmed);
      if (isQuotaErrorMessage(trimmed)) {
        sawQuotaError = true;
        queue.push({ type: "quota_error", rawMessage: trimmed });
        return;
      }
      queue.push({ type: "message", text: trimmed });
    });

    child.on("close", (code) => {
      if (input.signal.aborted) {
        queue.close();
        return;
      }
      if (code === 0) {
        queue.push({
          type: "completed",
          summary: stdoutLines.join("\n") || "DSH headless run completed.",
        });
      } else if (!sawQuotaError) {
        const msg = stderrText.trim() || `dsh exited with code ${code ?? -1}`;
        if (isQuotaErrorMessage(msg)) {
          queue.push({ type: "quota_error", rawMessage: msg });
        } else {
          queue.push({ type: "error", fatal: true, message: msg });
        }
      }
      queue.close();
    });

    child.on("error", (err) => {
      queue.push({ type: "error", fatal: true, message: err.message });
      queue.close();
    });

    try {
      for await (const event of queue) {
        yield event;
      }
    } finally {
      input.signal.removeEventListener("abort", kill);
      if (input.signal.aborted || (child.exitCode === null && child.signalCode === null)) terminateProcess(child);
      await closed;
      await waitForProcessExit(child);
      this.activeProcesses.delete(input.runId);
      rl.close();
    }
  }
}
