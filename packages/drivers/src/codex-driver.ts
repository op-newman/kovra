import { createInterface } from "node:readline";
import {
  isQuotaErrorMessage,
  type AgentDriver,
  type AgentRole,
  type DriverHealth,
  type DriverProfile,
  type NormalizedAgentEvent,
  type WorkerRunInput,
} from "../../core/src/index.ts";
import { CodexAppServerClient } from "./codex-app-server.ts";
import {
  AsyncEventQueue,
  probeBinaryVersion,
  resolveBinary,
  spawnCrossPlatform,
  terminateProcess,
  waitForProcessExit,
} from "./process-utils.ts";

export interface CodexDriverOptions {
  binaryPath?: string;
  model?: string;
  extraArgs?: string[];
  /**
   * Execution transport:
   * - "auto" (default): uses persistent bidirectional `codex app-server` when available, falling back seamlessly to `codex exec --json`.
   * - "app-server": forces persistent JSON-RPC `codex app-server`.
   * - "exec": forces one-shot `codex exec --json` child process per run.
   */
  transport?: "auto" | "app-server" | "exec";
  /** Reuse warm app-server thread across follow-up turns on the same task (default true). */
  reuseWarmThreads?: boolean;
  /**
   * Role-tiered Codex reasoning effort (inspired by Codex Multi-Agent V2):
   * defaults to `{ research: "low", review: "medium", verify: "low" }` so lightweight
   * exploration/review turns stay fast while heavy coding/architecture runs keep full reasoning.
   */
  effortByRole?: Partial<Record<AgentRole, string>>;
  /** Optional pre-built app-server client (for testing). */
  appServerClient?: CodexAppServerClient;
}

const DEFAULT_EFFORT_BY_ROLE: Partial<Record<AgentRole, string>> = {
  research: "low",
  review: "medium",
  verify: "low",
};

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
  private readonly transport: "auto" | "app-server" | "exec";
  private readonly reuseWarmThreads: boolean;
  private readonly effortByRole: Partial<Record<AgentRole, string>>;
  private appServerClient?: CodexAppServerClient;
  private appServerDisabled = false;
  private readonly activeProcesses = new Map<string, () => Promise<void>>();
  private readonly appServerRunIds = new Set<string>();

  constructor(options: CodexDriverOptions = {}) {
    this.explicitBinaryPath = options.binaryPath;
    this.defaultModel = options.model;
    this.extraArgs = options.extraArgs ?? [];
    this.transport = options.transport ?? "auto";
    this.reuseWarmThreads = options.reuseWarmThreads ?? true;
    this.effortByRole = { ...DEFAULT_EFFORT_BY_ROLE, ...options.effortByRole };
    this.appServerClient = options.appServerClient;
  }

  async probeHealth(): Promise<DriverHealth> {
    if (this.appServerClient) {
      return {
        driverId: this.profile.id,
        available: true,
        protocol: "acp",
        version: "codex-app-server",
      };
    }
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
      protocol: this.transport === "exec" ? "headless-json" : "acp",
      binaryPath,
      version,
    };
  }

  async respondPermission(runId: string, requestId: string, allow: boolean): Promise<void> {
    if (this.appServerRunIds.has(runId) && this.appServerClient) {
      await this.appServerClient.respondPermission(runId, requestId, allow);
    }
  }

  async interrupt(runId: string): Promise<void> {
    if (this.appServerRunIds.has(runId) && this.appServerClient) {
      await this.appServerClient.interruptRun(runId);
      return;
    }
    await this.activeProcesses.get(runId)?.();
  }

  async dispose(): Promise<void> {
    await this.appServerClient?.dispose();
    this.appServerClient = undefined;
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    if (input.signal.aborted) return;
    // 1. Prefer persistent bidirectional `codex app-server` when enabled (T3 Code pattern).
    const wantAppServer =
      this.transport === "app-server" || (this.transport === "auto" && !this.appServerDisabled);

    if (wantAppServer) {
      let client = this.appServerClient;
      if (!client) {
        const binaryPath = await resolveBinary("codex", this.explicitBinaryPath);
        if (!binaryPath) {
          yield { type: "error", fatal: true, message: 'Codex CLI ("codex") not found in PATH' };
          return;
        }
        client = new CodexAppServerClient({
          binaryPath,
          cwd: input.worktreePath,
          extraArgs: this.extraArgs,
        });
        this.appServerClient = client;
      }

      try {
        await client.ensureConnected();
        if (input.signal.aborted) return;
        this.appServerRunIds.add(input.runId);
        try {
          for await (const evt of client.runTurn(input, {
            defaultModel: this.defaultModel,
            defaultEffort: this.effortByRole[input.role],
            reuseWarmThread: this.reuseWarmThreads,
          })) {
            yield evt;
          }
          return;
        } finally {
          this.appServerRunIds.delete(input.runId);
        }
      } catch (err) {
        if (input.signal.aborted) return;
        if (this.transport === "app-server") {
          yield {
            type: "error",
            fatal: true,
            message: `codex app-server failed: ${err instanceof Error ? err.message : String(err)}`,
          };
          return;
        }
        // In "auto" mode, transparently fall back to one-shot `codex exec --json`.
        this.appServerDisabled = true;
        await this.appServerClient?.dispose();
        this.appServerClient = undefined;
      }
    }

    // 2. Fallback / explicit one-shot `codex exec --json` mode.
    const binaryPath = await resolveBinary("codex", this.explicitBinaryPath);
    if (!binaryPath) {
      yield { type: "error", fatal: true, message: 'Codex CLI ("codex") not found in PATH' };
      return;
    }

    if (input.signal.aborted) return;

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
