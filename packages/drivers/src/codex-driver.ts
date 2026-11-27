import { createInterface } from "node:readline";
import {
  isQuotaErrorMessage,
  type AgentDriver,
  type DriverHealth,
  type DriverProfile,
  type NormalizedAgentEvent,
  type WorkerRunInput,
} from "../../core/src/index.ts";
import {
  AsyncEventQueue,
  probeBinaryVersion,
  resolveBinary,
  spawnCrossPlatform,
  terminateProcess,
} from "./process-utils.ts";

export interface CodexDriverOptions {
  binaryPath?: string;
  model?: string;
  extraArgs?: string[];
}

export class CodexDriver implements AgentDriver {
  readonly profile: DriverProfile = {
    id: "codex",
    displayName: "Codex CLI",
    protocol: "headless-json",
    costTier: 2,
    qualityTier: 3,
    strengths: ["implement", "review", "fix", "verify"],
    command: "codex",
  };

  private readonly explicitBinaryPath?: string;
  private readonly defaultModel?: string;
  private readonly extraArgs: string[];
  private readonly activeProcesses = new Map<string, () => void>();

  constructor(options: CodexDriverOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.defaultModel = options.model;
    this.extraArgs = options.extraArgs ?? [];
  }

  async probeHealth(): Promise<DriverHealth> {
    const binaryPath = await resolveBinary("codex", this.explicitBinaryPath);
    if (!binaryPath) {
      return {
        driverId: this.profile.id,
        available: false,
        protocol: this.profile.protocol,
        reason: 'Binary "codex" not found in PATH',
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

  async interrupt(runId: string): Promise<void> {
    this.activeProcesses.get(runId)?.();
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    const binaryPath = await resolveBinary("codex", this.explicitBinaryPath);
    if (!binaryPath) {
      yield { type: "error", fatal: true, message: 'Codex CLI ("codex") not found in PATH' };
      return;
    }

    const args = ["exec", "--json", "--skip-git-repo-check", "-C", input.worktreePath];

    if (input.permissionMode === "read-only") {
      args.push("-s", "read-only");
    } else if (input.permissionMode === "workspace-write") {
      args.push("-s", "workspace-write");
    } else {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }

    const model = input.model ?? this.defaultModel;
    if (model) {
      args.push("-m", model);
    }

    args.push(...this.extraArgs, "-");

    const child = spawnCrossPlatform(binaryPath, args, { cwd: input.worktreePath });
    const queue = new AsyncEventQueue<NormalizedAgentEvent>();

    const kill = (): void => {
      this.activeProcesses.delete(input.runId);
      terminateProcess(child);
    };
    this.activeProcesses.set(input.runId, kill);
    input.signal.addEventListener("abort", kill, { once: true });

    // Send prompt through stdin so multiline prompts / Windows quotes never break.
    child.stdin?.write(input.prompt);
    child.stdin?.end();

    let lastAssistantMessage = "";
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
      if (!trimmed.startsWith("{")) {
        if (!sawQuotaError && isQuotaErrorMessage(trimmed)) {
          sawQuotaError = true;
          queue.push({ type: "quota_error", rawMessage: trimmed });
        }
        return;
      }

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(evt.type ?? "");
      if (type === "thread.started") {
        queue.push({
          type: "session_started",
          externalSessionId: typeof evt.thread_id === "string" ? evt.thread_id : undefined,
        });
        return;
      }

      if (type === "item.started" || type === "item.completed") {
        const item = (evt.item ?? {}) as Record<string, unknown>;
        const itemType = String(item.type ?? "");

        if (itemType === "agent_message" && typeof item.text === "string") {
          lastAssistantMessage = item.text;
          queue.push({ type: "message", text: item.text, final: type === "item.completed" });
        } else if (itemType === "reasoning" && typeof item.text === "string") {
          queue.push({ type: "thinking", text: item.text });
        } else if (itemType === "command_execution") {
          const cmd = String(item.command ?? "shell");
          if (type === "item.started") {
            queue.push({ type: "tool_call", tool: "shell", args: { command: cmd } });
          } else {
            const exitCode = Number(item.exit_code ?? 0);
            const output = String(item.aggregated_output ?? "").slice(0, 400);
            queue.push({
              type: "tool_result",
              tool: `shell:${cmd.slice(0, 60)}`,
              ok: exitCode === 0,
              outputSnippet: output,
            });
          }
        } else if (itemType === "file_change") {
          queue.push({
            type: "tool_result",
            tool: "file_change",
            ok: item.status !== "failed",
            outputSnippet: JSON.stringify(item.changes ?? item).slice(0, 300),
          });
        }
        return;
      }

      if (type === "turn.completed") {
        const usage = (evt.usage ?? {}) as Record<string, unknown>;
        if (usage.input_tokens || usage.output_tokens) {
          queue.push({
            type: "usage",
            inputTokens: Number(usage.input_tokens ?? 0),
            outputTokens: Number(usage.output_tokens ?? 0),
          });
        }
        return;
      }

      if (type === "error" || type === "turn.failed") {
        const errObj = (evt.error ?? evt) as Record<string, unknown>;
        const msg = String(errObj.message ?? JSON.stringify(errObj));
        if (isQuotaErrorMessage(msg)) {
          sawQuotaError = true;
          queue.push({ type: "quota_error", rawMessage: msg });
        } else {
          queue.push({ type: "error", fatal: type === "turn.failed", message: msg });
        }
      }
    });

    child.on("close", (code) => {
      this.activeProcesses.delete(input.runId);
      if (input.signal.aborted) {
        queue.close();
        return;
      }
      if (code === 0) {
        queue.push({
          type: "completed",
          summary: lastAssistantMessage || "Codex run completed.",
        });
      } else if (!sawQuotaError) {
        const msg = stderrText.trim() || `Codex exited with code ${code ?? -1}`;
        if (isQuotaErrorMessage(msg)) {
          queue.push({ type: "quota_error", rawMessage: msg });
        } else {
          queue.push({ type: "error", fatal: true, message: msg });
        }
      }
      queue.close();
    });

    child.on("error", (err) => {
      this.activeProcesses.delete(input.runId);
      queue.push({ type: "error", fatal: true, message: err.message });
      queue.close();
    });

    for await (const event of queue) {
      yield event;
    }
  }
}
