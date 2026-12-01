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
  waitForProcessExit,
} from "./process-utils.ts";

export interface ClaudeCodeDriverOptions {
  binaryPath?: string;
  model?: string;
  extraArgs?: string[];
  /** Emit quota_error immediately after this many consecutive 429 api_retry events (default: 2). */
  fastFailoverOnRetryAttempt?: number;
}

export class ClaudeCodeDriver implements AgentDriver {
  readonly profile: DriverProfile = {
    id: "claude-code",
    displayName: "Claude Code CLI",
    protocol: "headless-json",
    costTier: 3,
    qualityTier: 3,
    strengths: ["architect", "implement", "review", "fix"],
    command: "claude",
  };

  private readonly explicitBinaryPath?: string;
  private readonly defaultModel?: string;
  private readonly extraArgs: string[];
  private readonly fastFailoverOnRetryAttempt: number;
  private readonly activeProcesses = new Map<string, () => Promise<void>>();

  constructor(options: ClaudeCodeDriverOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.defaultModel = options.model;
    this.extraArgs = options.extraArgs ?? [];
    this.fastFailoverOnRetryAttempt = options.fastFailoverOnRetryAttempt ?? 2;
  }

  async probeHealth(): Promise<DriverHealth> {
    const binaryPath = await resolveBinary("claude", this.explicitBinaryPath);
    if (!binaryPath) {
      return {
        driverId: this.profile.id,
        available: false,
        protocol: this.profile.protocol,
        reason: 'Binary "claude" not found in PATH',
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
    await this.activeProcesses.get(runId)?.();
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    if (input.signal.aborted) return;
    const binaryPath = await resolveBinary("claude", this.explicitBinaryPath);
    if (!binaryPath) {
      yield { type: "error", fatal: true, message: 'Claude Code CLI ("claude") not found in PATH' };
      return;
    }

    const permMode =
      input.permissionMode === "read-only"
        ? "plan"
        : input.permissionMode === "full-auto"
          ? "bypassPermissions"
          : "acceptEdits";

    if (input.signal.aborted) return;

    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      permMode,
      "--no-session-persistence",
    ];

    const model = input.model ?? this.defaultModel;
    if (model) {
      args.push("--model", model);
    }

    if (input.maxBudgetUsd !== undefined) {
      args.push("--max-budget-usd", String(input.maxBudgetUsd));
    }

    args.push(...this.extraArgs);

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

    // Pipe prompt through stdin.
    child.stdin?.write(input.prompt);
    child.stdin?.end();

    let lastText = "";
    let stderrText = "";
    let sawTerminalResult = false;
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
      if (!trimmed.startsWith("{")) return;

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(evt.type ?? "");
      if (type === "system" && evt.subtype === "init") {
        queue.push({
          type: "session_started",
          externalSessionId: typeof evt.session_id === "string" ? evt.session_id : undefined,
          model: typeof evt.model === "string" ? evt.model : undefined,
        });
        return;
      }

      if (type === "system" && evt.subtype === "api_retry") {
        const status = Number(evt.error_status ?? 0);
        const errCode = String(evt.error ?? "");
        const attempt = Number(evt.attempt ?? 1);
        const delayMs = Number(evt.retry_delay_ms ?? 0);
        const isRateLimit = status === 429 || isQuotaErrorMessage(errCode);
        if (isRateLimit && !sawQuotaError && attempt >= this.fastFailoverOnRetryAttempt) {
          sawQuotaError = true;
          queue.push({
            type: "quota_error",
            retryAfterSec: delayMs > 0 ? Math.ceil(delayMs / 1000) : undefined,
            rawMessage: `Claude Code api_retry attempt ${attempt}: HTTP ${status} (${errCode})`,
          });
          kill();
        }
        return;
      }

      if (type === "assistant") {
        const message = (evt.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const rawBlock of content) {
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "thinking" && typeof block.thinking === "string") {
            queue.push({ type: "thinking", text: block.thinking });
          } else if (block.type === "text" && typeof block.text === "string") {
            lastText = block.text;
            queue.push({ type: "message", text: block.text });
          } else if (block.type === "tool_use") {
            queue.push({
              type: "tool_call",
              tool: String(block.name ?? "tool"),
              args: block.input,
            });
          }
        }
        return;
      }

      if (type === "user") {
        const message = (evt.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const rawBlock of content) {
          const block = rawBlock as Record<string, unknown>;
          if (block.type === "tool_result") {
            const snippet =
              typeof block.content === "string"
                ? block.content.slice(0, 350)
                : JSON.stringify(block.content ?? "").slice(0, 350);
            queue.push({
              type: "tool_result",
              tool: String(block.tool_use_id ?? "tool"),
              ok: block.is_error !== true,
              outputSnippet: snippet,
            });
          }
        }
        return;
      }

      if (type === "result") {
        sawTerminalResult = true;
        const usage = (evt.usage ?? {}) as Record<string, unknown>;
        const costUsd = typeof evt.total_cost_usd === "number" ? evt.total_cost_usd : undefined;
        if (usage.input_tokens || usage.output_tokens || costUsd !== undefined) {
          queue.push({
            type: "usage",
            inputTokens: Number(usage.input_tokens ?? 0),
            outputTokens: Number(usage.output_tokens ?? 0),
            costUsd,
          });
        }

        const resultText = typeof evt.result === "string" ? evt.result : lastText;
        if (evt.is_error === true) {
          if (isQuotaErrorMessage(resultText)) {
            sawQuotaError = true;
            queue.push({ type: "quota_error", rawMessage: resultText });
          } else {
            queue.push({ type: "error", fatal: true, message: resultText || "Claude Code returned error result" });
          }
        } else {
          queue.push({
            type: "completed",
            summary: resultText || "Claude Code run completed.",
          });
        }
      }
    });

    child.on("close", (code) => {
      if (input.signal.aborted) {
        queue.close();
        return;
      }
      if (!sawTerminalResult && !sawQuotaError) {
        if (code === 0) {
          queue.push({ type: "completed", summary: lastText || "Claude Code run completed." });
        } else {
          const msg = stderrText.trim() || `Claude Code exited with code ${code ?? -1}`;
          if (isQuotaErrorMessage(msg)) {
            queue.push({ type: "quota_error", rawMessage: msg });
          } else {
            queue.push({ type: "error", fatal: true, message: msg });
          }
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
