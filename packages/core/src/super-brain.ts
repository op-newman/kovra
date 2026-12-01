import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OpenAiCompatibleClient,
  type OpenAiChatMessage,
  type OpenAiChatResponse,
  type OpenAiToolCall,
  type OpenAiToolDefinition,
} from "./openai-client.ts";
import type { KovraOrchestrator } from "./orchestrator.ts";
import { DriverSelectionError, type DriverSelectionDecision } from "./router.ts";
import type {
  AgentRole,
  BrainCompactionState,
  BrainConfig,
  BrainMessageRecord,
  TaskLedger,
} from "./types.ts";

export interface BrainToolExecution {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  result: unknown;
}

export interface BrainTurnResult {
  reply: string;
  toolExecutions: BrainToolExecution[];
  model?: string;
}

export type BrainChatCompleter = (params: {
  messages: OpenAiChatMessage[];
  tools: OpenAiToolDefinition[];
}) => Promise<OpenAiChatResponse>;

export interface ActiveWorkerInfo {
  taskId: string;
  driverId?: string;
  role: AgentRole;
  startedAt: number;
  goal: string;
}

const BRAIN_TOOLS: OpenAiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "create_and_dispatch_task",
      description:
        "Create a new isolated Git worktree task and asynchronously launch a heterogeneous coding worker (codex, claude-code, or dsh) in the background. Use this for coding, debugging, refactoring, or research tasks so the Brain stays non-blocking.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Clear, self-contained engineering goal for the worker." },
          driverId: {
            type: "string",
            description: "Optional preferred driver ('codex', 'claude-code', 'dsh'). Omit for automatic policy routing.",
          },
          role: {
            type: "string",
            enum: ["architect", "implement", "fix", "research", "review"],
            description: "Worker role. Defaults to 'implement'.",
          },
          workspaceMode: {
            type: "string",
            enum: ["local-readonly", "local-inplace", "isolated"],
            description:
              "Workspace isolation mode: 'local-readonly' (zero worktree overhead, default for research/review), 'local-inplace' (direct edit on main repo with hidden checkpoint safety net), or 'isolated' (Git worktree sandbox, default for coding).",
          },
          detached: {
            type: "boolean",
            description:
              "When workspaceMode is 'isolated', create the worktree on Detached HEAD so git branch list stays clean until promoted.",
          },
          reuseTaskId: {
            type: "string",
            description:
              "Optional existing task ID whose isolated Feature worktree should be reused instead of creating a brand-new worktree.",
          },
          verifyCommand: {
            type: "string",
            description: "Optional shell command to objectively verify the worktree (e.g. 'npm test').",
          },
          acceptanceCriteria: {
            type: "array",
            items: { type: "string" },
            description: "Concrete acceptance criteria the worker must satisfy.",
          },
        },
        required: ["goal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_task_dag",
      description:
        "Decompose a complex multi-module engineering goal into a dependency-aware Task DAG with a shared parent integration branch. Independent subtasks run in parallel in isolated worktrees, automatically merge into the parent branch (with auto conflict resolution), lazily unlock downstream dependents onto the latest integrated code, and run final integration verification.",
      parameters: {
        type: "object",
        properties: {
          goal: { type: "string", description: "Overall epic/parent goal." },
          acceptanceCriteria: {
            type: "array", items: { type: "string" },
            description: "Parent acceptance criteria and shared constraints propagated to all child workers. Keep each child's own acceptance criteria scoped to that child.",
          },
          verifyCommand: {
            type: "string",
            description: "Optional full integration verification command executed on the parent branch after all subtasks merge.",
          },
          maxParallel: {
            type: "integer",
            description: "Maximum parallel subtasks running at once (default 2, max 8).",
          },
          nodes: {
            type: "array",
            description: "Ordered or dependency-linked subtask nodes.",
            items: {
              type: "object",
              properties: {
                key: { type: "string", description: "Short unique node key (e.g. 'schema', 'api', 'tests')." },
                goal: { type: "string", description: "Self-contained subtask goal." },
                dependsOn: {
                  type: "array",
                  items: { type: "string" },
                  description: "Keys of upstream nodes that must complete and integrate first.",
                },
                driverId: { type: "string" },
                role: { type: "string", enum: ["architect", "implement", "fix", "research", "review"] },
                verifyCommand: { type: "string" },
                acceptanceCriteria: { type: "array", items: { type: "string" } },
              },
              required: ["key", "goal"],
            },
          },
        },
        required: ["goal", "nodes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "dispatch_worker",
      description:
        "Asynchronously dispatch a follow-up worker run on an existing task's worktree (e.g. fix review findings, continue next step).",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          instruction: { type: "string", description: "Focused instruction for this run." },
          driverId: { type: "string", description: "Optional explicit driver id." },
          role: { type: "string", enum: ["architect", "implement", "fix", "research", "review"] },
        },
        required: ["taskId", "instruction"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "handoff_task",
      description:
        "Compile a structured Handoff Pack (with live git diff, decisions, dead-ends) and asynchronously transfer an existing task to another heterogeneous agent.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          toDriver: { type: "string", description: "Target driver id (e.g. 'codex', 'claude-code', 'dsh'). Omit to auto-pick a different healthy driver." },
          nextStepInstruction: { type: "string", description: "Clear handoff guidance for the receiving agent." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "consult_peer",
      description:
        "Lightweight read-only consultation with a heterogeneous peer agent on an existing task and its live git diff (does not modify files). Pass async=true for deeper reviews so the Brain stays non-blocking and wakes up automatically when consultation completes.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          question: { type: "string", description: "Specific technical question or review request." },
          driverId: { type: "string", description: "Optional peer driver id; defaults to a different driver from the last author." },
          async: { type: "boolean", description: "Run consultation asynchronously in background (recommended for reviews to avoid blocking user chat)." },
        },
        required: ["taskId", "question"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "verify_task",
      description: "Run an objective verification command (tests/build/lint) inside a task's worktree and return pass/fail output.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          command: { type: "string", description: "Optional command override; uses task's verifyCommand if omitted." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "escalate_to_human",
      description:
        "Pause a task in WAITING_APPROVAL when human judgment is genuinely needed (ambiguous requirements, irreversible high-risk action, or unresolved disagreement between models).",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          question: { type: "string" },
          reason: { type: "string" },
          options: { type: "array", items: { type: "string" } },
        },
        required: ["taskId", "question", "reason"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_task",
      description:
        "Get detailed task ledger state, runs (with full summary of latest run up to 5000 chars), decisions, dead-ends, consultations, and live git diff snapshot for a task.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_run_output",
      description:
        "Read the full un-truncated report/summary produced by a specific worker run (up to 16000 chars). Defaults to the latest run of the task.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          runId: { type: "string", description: "Optional specific run id; defaults to latest run." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_task",
      description: "Immediately stop/interrupt a running background task and terminate its worker process.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          reason: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_repo_memory",
      description: "Persist a reusable repository convention, user preference, or agent-routing lesson into long-term shared memory.",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string" },
          content: { type: "string" },
          scope: { type: "string", enum: ["repo", "global"] },
        },
        required: ["key", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_run_diff",
      description:
        "Inspect the exact workspace diff produced by a single worker run using Kovra's hidden Git checkpoints.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          runId: { type: "string", description: "Optional specific run id; defaults to latest run." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rollback_task_checkpoint",
      description:
        "Restore a task's worktree back to a healthy earlier run's hidden Git checkpoint (without polluting git history) and record discarded later runs as dead-ends so the next worker starts from a clean state.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          targetRunId: { type: "string", description: "Run ID whose checkpoint should be restored." },
          mode: {
            type: "string",
            enum: ["after", "before"],
            description: "'after' restores the state right after targetRunId finished (default); 'before' restores state right before targetRunId started.",
          },
          reason: { type: "string", description: "Why the later attempt is being rolled back." },
        },
        required: ["taskId", "targetRunId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "apply_to_local",
      description:
        "Preview an isolated worktree's changes onto the user's local main repository working tree (Codex-style Apply to Local) with an automatic hidden safety checkpoint for 1-click undo.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_branch_from_workspace",
      description:
        "Promote a detached-HEAD isolated worktree to a named Git branch (Codex-style 'Create branch here').",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          branchName: { type: "string", description: "Optional branch name (defaults to kovra/<taskId>)." },
        },
        required: ["taskId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clear_driver_cooldown",
      description: "Clear an active rate-limit cooldown for a driver when the user asks to retry it.",
      parameters: {
        type: "object",
        properties: {
          driverId: { type: "string" },
        },
        required: ["driverId"],
      },
    },
  },
];

export class KovraSuperBrain {
  private readonly orchestrator: KovraOrchestrator;
  private readonly repoPath: string;
  private config: BrainConfig;
  private customCompleter?: BrainChatCompleter;

  private readonly activeWorkers = new Map<string, ActiveWorkerInfo>();
  private readonly pendingSystemEvents: Array<{ source: string; summary: string; taskId?: string; createdAt: number }> = [];
  private readonly inspectedTaskTimestamps = new Map<string, number>();
  private batchTimer?: ReturnType<typeof setTimeout>;
  private processingQueue: Promise<unknown> = Promise.resolve();
  private thinking = false;

  constructor(deps: {
    orchestrator: KovraOrchestrator;
    repoPath: string;
    config: BrainConfig;
    completer?: BrainChatCompleter;
  }) {
    this.orchestrator = deps.orchestrator;
    this.repoPath = deps.repoPath;
    this.config = { ...deps.config };
    this.customCompleter = deps.completer;
  }

  getConfigSummary(): Omit<BrainConfig, "apiKey"> & { hasApiKey: boolean; thinking: boolean } {
    return {
      enabled: this.config.enabled,
      baseUrl: this.config.baseUrl,
      model: this.config.model,
      autoCompactThreshold: this.config.autoCompactThreshold,
      eventBatchWindowMs: this.config.eventBatchWindowMs,
      hasApiKey: Boolean(this.config.apiKey),
      thinking: this.thinking,
    };
  }

  updateConfig(patch: Partial<BrainConfig>): void {
    this.config = { ...this.config, ...patch };
  }

  getActiveWorkers(): ActiveWorkerInfo[] {
    return [...this.activeWorkers.values()];
  }

  markWorkerStopped(taskId: string): void {
    this.activeWorkers.delete(taskId);
  }

  clearAllActiveWorkers(): void {
    this.activeWorkers.clear();
  }

  getHistory(limit = 60): BrainMessageRecord[] {
    return this.orchestrator.ledger.listBrainMessages(limit);
  }

  getCompactionState(): BrainCompactionState | undefined {
    return this.orchestrator.ledger.getBrainMeta<BrainCompactionState>("rolling_compaction");
  }

  resetHistory(): void {
    this.orchestrator.ledger.clearBrainMessages();
    this.orchestrator.bus.emit({
      type: "brain.status",
      timestamp: Date.now(),
      data: { thinking: false, reset: true },
    });
  }

  /**
   * Queue an asynchronous system/worker/external event for batched Brain processing (DeepSeek Super-Agent batching).
   */
  enqueueExternalEvent(source: string, summary: string, taskId?: string): void {
    if (!this.config.enabled && !this.customCompleter) return;
    if (!this.customCompleter && (!this.config.baseUrl || !this.config.model)) return;

    this.pendingSystemEvents.push({ source, summary, taskId, createdAt: Date.now() });
    if (this.batchTimer) return;

    const delayMs = this.config.eventBatchWindowMs ?? 1000;
    this.batchTimer = setTimeout(() => {
      this.batchTimer = undefined;
      const batch = this.pendingSystemEvents.splice(0, this.pendingSystemEvents.length);
      if (batch.length === 0) return;

      const cancellation = this.orchestrator.getCancellationSnapshot();
      void this.enqueueSerialized(async () => {
        // Deduplicate events for tasks that the Brain already inspected after the event occurred.
        const fresh = batch.filter((item) => {
          if (!item.taskId) return true;
          const inspectedAt = this.inspectedTaskTimestamps.get(item.taskId) ?? 0;
          return item.createdAt > inspectedAt;
        });
        if (fresh.length === 0) return;
        const digest = `Background events arrived (${fresh.length}):\n${fresh
          .map((item) => `- [${item.source}] ${item.summary}`)
          .join("\n")}\n\nDecide whether to take a follow-up action (e.g. inspect full output, consult peer, verify, handoff, dispatch next step) or summarize concise progress to the user.`;
        return this.runBrainTurn("event", digest, cancellation);
      }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        const errorRecord: BrainMessageRecord = {
          id: `bm_${randomUUID().slice(0, 8)}`,
          role: "assistant",
          content: `⚠️ 后台事件唤醒处理中断：${message}\n你可以在聊天框发送“继续汇总当前任务进展”让我重试。`,
          createdAt: Date.now(),
        };
        this.orchestrator.ledger.appendBrainMessage(errorRecord);
        this.orchestrator.bus.emit({
          type: "brain.message",
          timestamp: errorRecord.createdAt,
          data: errorRecord as unknown as Record<string, unknown>,
        });
        this.orchestrator.bus.emit({
          type: "brain.error",
          timestamp: Date.now(),
          data: { message },
        });
      });
    }, delayMs);
    this.batchTimer.unref?.();
  }

  /**
   * User sends a direct message to the Super Brain (serialized cleanly with background event turns).
   */
  async chat(userMessage: string): Promise<BrainTurnResult> {
    const cancellation = this.orchestrator.getCancellationSnapshot();
    return this.enqueueSerialized(() => this.runBrainTurn("user", userMessage, cancellation));
  }

  private enqueueSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.processingQueue.then(fn, fn);
    this.processingQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async runBrainTurn(kind: "user" | "event", content: string,
    cancellation = this.orchestrator.getCancellationSnapshot()): Promise<BrainTurnResult> {
    if (!this.customCompleter && (!this.config.baseUrl || !this.config.model)) {
      throw new Error("Super Brain LLM is not configured. Set baseUrl, apiKey, and model in .kovra/config.json or Web UI.");
    }

    this.thinking = true;
    this.orchestrator.bus.emit({
      type: "brain.status",
      timestamp: Date.now(),
      data: { thinking: true, trigger: kind },
    });

    try {
      const userRecord: BrainMessageRecord = {
        id: `bm_${randomUUID().slice(0, 8)}`,
        role: kind === "user" ? "user" : "system_event",
        content,
        createdAt: Date.now(),
      };
      this.orchestrator.ledger.appendBrainMessage(userRecord);
      this.orchestrator.bus.emit({
        type: "brain.message",
        timestamp: userRecord.createdAt,
        data: userRecord as unknown as Record<string, unknown>,
      });

      const completer = this.getCompleter();
      const { compaction, recentMessages } = await this.loadCompactedContext(completer);
      const systemPrompt = await this.buildSystemPrompt(compaction);

      const messages: OpenAiChatMessage[] = [
        { role: "system", content: systemPrompt },
        ...recentMessages.map((m): OpenAiChatMessage => ({
          role: m.role === "assistant" ? "assistant" : "user",
          content: m.role === "system_event" ? `[SYSTEM EVENT]\n${m.content}` : m.content,
        })),
      ];

      const toolExecutions: BrainToolExecution[] = [];
      let finalReply = "";
      let usedModel: string | undefined = this.config.model;

      // Multi-step tool loop inside a single Brain turn (capped at 12 tool rounds).
      for (let round = 0; round < 12; round += 1) {
        const res = await completer({ messages, tools: BRAIN_TOOLS });
        usedModel = res.model ?? usedModel;

        const assistantMsg = res.message;
        const toolCalls = assistantMsg.tool_calls ?? [];

        if (toolCalls.length === 0) {
          finalReply = (assistantMsg.content ?? "").trim() || "(done)";
          break;
        }

        messages.push(assistantMsg);

        // Execute parallelizable read-only tool calls concurrently (`Promise.all`) while keeping
        // mutating calls strictly ordered and preserving exact tool_call_id response order.
        const READ_ONLY_TOOLS = new Set(["inspect_task", "get_run_output", "get_run_diff"]);
        const allReadOnly = toolCalls.length > 1 && toolCalls.every((tc) => READ_ONLY_TOOLS.has(tc.function.name));
        const execResults = allReadOnly
          ? await Promise.all(toolCalls.map((tc) => this.executeToolCall(tc, cancellation)))
          : [];
        if (!allReadOnly) {
          for (const tc of toolCalls) {
            execResults.push(await this.executeToolCall(tc, cancellation));
          }
        }

        for (let i = 0; i < toolCalls.length; i += 1) {
          const tc = toolCalls[i];
          const execResult = execResults[i];
          toolExecutions.push(execResult);

          this.orchestrator.bus.emit({
            type: "brain.tool_call",
            timestamp: Date.now(),
            data: execResult as unknown as Record<string, unknown>,
          });

          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.function.name,
            content: JSON.stringify(execResult.result),
          });
        }
      }

      // If all tool rounds were consumed without a final prose reply, force one no-tool summary turn.
      if (!finalReply) {
        try {
          messages.push({
            role: "user",
            content:
              "Tool call budget reached for this turn. Do not call any more tools—give the user a concise, clear status report of what you dispatched or inspected.",
          });
          const summaryRes = await completer({ messages, tools: [] });
          finalReply = (summaryRes.message.content ?? "").trim();
        } catch {
          // fallback below
        }
      }

      if (!finalReply) {
        finalReply = "已完成工具调度，详细进展见右侧任务面板。";
      }

      const replyRecord: BrainMessageRecord = {
        id: `bm_${randomUUID().slice(0, 8)}`,
        role: "assistant",
        content: finalReply,
        toolCalls: toolExecutions.length > 0 ? toolExecutions : undefined,
        createdAt: Date.now(),
      };
      this.orchestrator.ledger.appendBrainMessage(replyRecord);
      this.orchestrator.bus.emit({
        type: "brain.message",
        timestamp: replyRecord.createdAt,
        data: replyRecord as unknown as Record<string, unknown>,
      });

      return {
        reply: finalReply,
        toolExecutions,
        model: usedModel,
      };
    } finally {
      this.thinking = false;
      this.orchestrator.bus.emit({
        type: "brain.status",
        timestamp: Date.now(),
        data: { thinking: false },
      });
    }
  }

  private getCompleter(): BrainChatCompleter {
    if (this.customCompleter) {
      return this.customCompleter;
    }
    const client = new OpenAiCompatibleClient({
      baseUrl: this.config.baseUrl,
      apiKey: this.config.apiKey,
      model: this.config.model,
    });
    return (params) => client.chatCompletion(params);
  }

  private async executeToolCall(tc: OpenAiToolCall,
    cancellation?: { all: number; tasks: ReadonlyMap<string, number> }): Promise<BrainToolExecution> {
    let args: Record<string, unknown> = {};
    try {
      args = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
    } catch {
      return {
        tool: tc.function.name,
        args: {},
        ok: false,
        result: { error: `Invalid JSON arguments: ${tc.function.arguments}` },
      };
    }

    try {
      const name = tc.function.name;
      const assertCurrentTurn = () => {
        if (!cancellation || !["create_and_dispatch_task", "create_task_dag", "dispatch_worker", "handoff_task", "verify_task", "cancel_task"].includes(name)) return;
        const current = this.orchestrator.getCancellationSnapshot();
        const taskId = typeof args.taskId === "string" ? args.taskId : typeof args.reuseTaskId === "string" ? args.reuseTaskId : undefined;
        if (current.all !== cancellation.all || (taskId &&
            (current.tasks.get(taskId) ?? 0) !== (cancellation.tasks.get(taskId) ?? 0))) {
          throw new Error("This Brain turn predates a stop request; its task action was cancelled. A new user request is required to resume.");
        }
      };
      assertCurrentTurn();

      if (name === "create_and_dispatch_task") {
        const goal = String(args.goal ?? "").trim();
        const role = (typeof args.role === "string" ? args.role : "implement") as AgentRole;
        const driverId = typeof args.driverId === "string" && args.driverId ? args.driverId : undefined;
        const explicitMode =
          args.workspaceMode === "local-readonly" ||
          args.workspaceMode === "local-inplace" ||
          args.workspaceMode === "isolated"
            ? args.workspaceMode
            : undefined;
        const workspaceMode =
          explicitMode ?? (role === "research" || role === "review" ? "local-readonly" : "isolated");
        const task = await this.orchestrator.createTask({
          repoPath: this.repoPath,
          goal,
          workspaceMode,
          detachedHead: args.detached === true,
          reuseWorkspaceFromTaskId:
            typeof args.reuseTaskId === "string" && args.reuseTaskId.trim()
              ? args.reuseTaskId.trim()
              : undefined,
          verifyCommand: typeof args.verifyCommand === "string" ? args.verifyCommand : undefined,
          acceptanceCriteria: Array.isArray(args.acceptanceCriteria)
            ? args.acceptanceCriteria.map(String)
            : [],
        });

        try {
          assertCurrentTurn();
          if (this.orchestrator.getCancellationVersion(task.id) !== 0) throw new Error("New task was cancelled before dispatch");
        }
        catch (err) { await this.orchestrator.cancelTask(task.id, "Task creation interrupted by stop request"); throw err; }
        const selection = await this.launchAsyncWorker(task, { driverId, role });

        return {
          tool: name,
          args,
          ok: true,
          result: {
            taskId: task.id,
            branchName: task.branchName,
            worktreePath: task.worktreePath,
            workspaceMode: task.workspaceMode,
            workspacePort: task.workspacePort,
            detachedHead: task.detachedHead,
            dispatchedAsync: true,
            driverId: selection.driverId,
            requestedDriverId: driverId ?? "auto",
            selection,
            role,
          },
        };
      }

      if (name === "create_task_dag") {
        const goal = String(args.goal ?? "").trim();
        const rawNodes = Array.isArray(args.nodes) ? args.nodes : [];
        const nodes = rawNodes.map((n) => {
          const obj = (n ?? {}) as Record<string, unknown>;
          return {
            key: String(obj.key ?? "").trim(),
            goal: String(obj.goal ?? "").trim(),
            dependsOn: Array.isArray(obj.dependsOn) ? obj.dependsOn.map(String) : [],
            driverId: typeof obj.driverId === "string" && obj.driverId ? obj.driverId : undefined,
            role: (typeof obj.role === "string" ? obj.role : "implement") as AgentRole,
            verifyCommand: typeof obj.verifyCommand === "string" ? obj.verifyCommand : undefined,
            acceptanceCriteria: Array.isArray(obj.acceptanceCriteria)
              ? obj.acceptanceCriteria.map(String)
              : [],
          };
        });

        const snapshot = await this.orchestrator.createTaskDag({
          repoPath: this.repoPath,
          goal,
          acceptanceCriteria: Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria.map(String) : [],
          verifyCommand: typeof args.verifyCommand === "string" ? args.verifyCommand : undefined,
          maxParallel: typeof args.maxParallel === "number" ? args.maxParallel : 2,
          nodes,
        });

        try {
          assertCurrentTurn();
          if (this.orchestrator.getCancellationVersion(snapshot.parentTask.id) !== 0) throw new Error("New DAG was cancelled before dispatch");
        }
        catch (err) { await this.orchestrator.cancelTask(snapshot.parentTask.id, "DAG creation interrupted by stop request"); throw err; }
        this.launchAsyncDag(snapshot.parentTask);

        return {
          tool: name,
          args,
          ok: true,
          result: {
            taskId: snapshot.parentTask.id,
            parentTaskId: snapshot.parentTask.id,
            branchName: snapshot.parentTask.branchName,
            maxParallel: snapshot.parentTask.maxParallel,
            dispatchedAsync: true,
            nodes: snapshot.children.map((c) => ({
              id: c.id,
              key: c.dagKey,
              status: c.status,
              dependsOn: c.dependsOn ?? [],
            })),
          },
        };
      }

      if (name === "dispatch_worker") {
        const taskId = String(args.taskId ?? "");
        const task = this.orchestrator.ledger.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        const role = (typeof args.role === "string" ? args.role : "implement") as AgentRole;
        const driverId = typeof args.driverId === "string" && args.driverId ? args.driverId : undefined;
        const instruction = String(args.instruction ?? "Continue task.");

        const selection = await this.launchAsyncWorker(task, { driverId, role, instruction, useDispatch: true });

        return {
          tool: name,
          args,
          ok: true,
          result: { taskId, dispatchedAsync: true, driverId: selection.driverId,
            requestedDriverId: driverId ?? "auto", selection, role },
        };
      }

      if (name === "handoff_task") {
        const taskId = String(args.taskId ?? "");
        const task = this.orchestrator.ledger.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        const toDriver = typeof args.toDriver === "string" && args.toDriver ? args.toDriver : undefined;
        const nextStepInstruction =
          typeof args.nextStepInstruction === "string" ? args.nextStepInstruction : undefined;

        this.launchAsyncHandoff(task, { toDriver, nextStepInstruction });

        return {
          tool: name,
          args,
          ok: true,
          result: { taskId, handoffStartedAsync: true, toDriver: toDriver ?? "auto" },
        };
      }

      if (name === "consult_peer") {
        const taskId = String(args.taskId ?? "");
        const question = String(args.question ?? "");
        const driverId = typeof args.driverId === "string" && args.driverId ? args.driverId : undefined;
        if (args.async === true) {
          void this.orchestrator
            .consult(taskId, { driverId, question, includeDiff: true })
            .then((record) => {
              this.enqueueExternalEvent(
                "consult.completed",
                `Peer consultation on ${taskId} by ${record.driverId} finished: "${record.answer.slice(0, 600)}"`,
                taskId,
              );
            })
            .catch((err) => {
              this.enqueueExternalEvent(
                "consult.failed",
                `Peer consultation on ${taskId} failed: ${err instanceof Error ? err.message : String(err)}`,
                taskId,
              );
            });
          return { tool: name, args, ok: true, result: { taskId, consultStartedAsync: true, driverId: driverId ?? "auto" } };
        }
        const record = await this.orchestrator.consult(taskId, {
          driverId,
          question,
          includeDiff: true,
        });
        return { tool: name, args, ok: true, result: record };
      }

      if (name === "verify_task") {
        const taskId = String(args.taskId ?? "");
        const command = typeof args.command === "string" && args.command ? args.command : undefined;
        const result = await this.orchestrator.verify(taskId, command);
        return {
          tool: name,
          args,
          ok: true,
          result: {
            ok: result.ok,
            exitCode: result.exitCode,
            command: result.command,
            stdout: result.stdout.slice(0, 1200),
            stderr: result.stderr.slice(0, 1200),
          },
        };
      }

      if (name === "escalate_to_human") {
        const taskId = String(args.taskId ?? "");
        const entry = this.orchestrator.escalate(taskId, {
          question: String(args.question ?? "Need human decision"),
          reason: String(args.reason ?? "brain escalation"),
          options: Array.isArray(args.options) ? args.options.map(String) : undefined,
        });
        return { tool: name, args, ok: true, result: entry };
      }

      if (name === "inspect_task") {
        const taskId = String(args.taskId ?? "");
        const task = this.orchestrator.ledger.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        this.inspectedTaskTimestamps.set(taskId, Date.now());
        const snapshot = task.worktreePath
          ? await this.orchestrator.workspace.captureSnapshot(task.worktreePath, task.branchName)
          : null;
        const dagChildren = this.orchestrator.ledger.listChildTasks(taskId);
        const lastRunIdx = task.runs.length - 1;
        return {
          tool: name,
          args,
          ok: true,
          result: {
            id: task.id,
            status: task.status,
            goal: task.goal,
            branchName: task.branchName,
            parentTaskId: task.parentTaskId,
            dagKey: task.dagKey,
            dependsOn: task.dependsOn,
            integrationCommit: task.integrationCommit,
            dagChildren:
              dagChildren.length > 0
                ? dagChildren.map((c) => ({
                    id: c.id,
                    key: c.dagKey,
                    status: c.status,
                    dependsOn: c.dependsOn ?? [],
                    integrationCommit: c.integrationCommit,
                  }))
                : undefined,
            runs: task.runs.map((r, idx) => ({
              id: r.id,
              driver: r.driverId,
              role: r.role,
              status: r.status,
              summaryChars: r.summary?.length ?? 0,
              summary: r.summary?.slice(0, idx === lastRunIdx ? 5000 : 800),
              error: r.errorMessage,
            })),
            decisions: task.decisions.map((d) => d.summary),
            deadEnds: task.deadEnds.map((d) => `${d.approach}: ${d.reason}`),
            handoffs: task.handoffHistory.map((h) => `${h.fromDriver}->${h.toDriver ?? "auto"}(${h.reason})`),
            consultations: task.consultations.slice(-3),
            escalations: task.escalations,
            changedFiles: snapshot?.changedFiles ?? [],
            diffStat: snapshot?.diffStat ?? "",
            diffExcerpt: snapshot?.diffExcerpt.slice(0, 3200) ?? "",
          },
        };
      }

      if (name === "get_run_output") {
        const taskId = String(args.taskId ?? "");
        const task = this.orchestrator.ledger.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        this.inspectedTaskTimestamps.set(taskId, Date.now());
        const runId = typeof args.runId === "string" && args.runId ? args.runId : undefined;
        const run = runId ? task.runs.find((r) => r.id === runId) : task.runs.at(-1);
        if (!run) throw new Error(`Run not found on task ${taskId}`);
        return {
          tool: name,
          args,
          ok: true,
          result: {
            taskId,
            runId: run.id,
            driver: run.driverId,
            role: run.role,
            status: run.status,
            summary: (run.summary ?? "").slice(0, 16_000),
            error: run.errorMessage,
          },
        };
      }

      if (name === "cancel_task") {
        const taskId = String(args.taskId ?? "");
        const reason = typeof args.reason === "string" ? args.reason : "Cancelled by Super Brain";
        const updated = await this.orchestrator.cancelTask(taskId, reason);
        if (updated.status === "CANCELLED") this.activeWorkers.delete(taskId);
        return {
          tool: name,
          args,
          ok: true,
          result: { taskId: updated.id, status: updated.status, reason },
        };
      }

      if (name === "save_repo_memory") {
        const now = Date.now();
        const entry = {
          id: `mem_${randomUUID().slice(0, 8)}`,
          repoPath: this.repoPath,
          scope: (args.scope === "global" ? "global" : "repo") as "repo" | "global",
          key: String(args.key ?? "note"),
          content: String(args.content ?? ""),
          tags: [],
          authorDriver: "kovra-brain",
          createdAt: now,
          updatedAt: now,
        };
        this.orchestrator.ledger.upsertMemory(entry);
        return { tool: name, args, ok: true, result: entry };
      }

      if (name === "get_run_diff") {
        const taskId = String(args.taskId ?? "");
        const runId = typeof args.runId === "string" && args.runId ? args.runId : undefined;
        const diff = await this.orchestrator.getRunDiff(taskId, runId);
        return { tool: name, args, ok: diff.ok, result: diff };
      }

      if (name === "rollback_task_checkpoint") {
        const taskId = String(args.taskId ?? "");
        const targetRunId = String(args.targetRunId ?? "");
        const mode = args.mode === "before" ? "before" : "after";
        const reason = typeof args.reason === "string" ? args.reason : undefined;
        const res = await this.orchestrator.rollbackToRun(taskId, targetRunId, { mode, reason });
        return {
          tool: name,
          args,
          ok: true,
          result: {
            taskId: res.task.id,
            status: res.task.status,
            restoredRef: res.restoredRef,
            discardedRunIds: res.discardedRunIds,
          },
        };
      }

      if (name === "apply_to_local") {
        const taskId = String(args.taskId ?? "");
        const applied = await this.orchestrator.applyTaskToLocal(taskId);
        return { tool: name, args, ok: applied.result.ok, result: applied.result };
      }

      if (name === "create_branch_from_workspace") {
        const taskId = String(args.taskId ?? "");
        const branchName = typeof args.branchName === "string" ? args.branchName : undefined;
        const promoted = await this.orchestrator.promoteTaskBranch(taskId, branchName);
        return { tool: name, args, ok: promoted.result.ok, result: promoted.result };
      }

      if (name === "clear_driver_cooldown") {
        const driverId = String(args.driverId ?? "");
        this.orchestrator.ledger.clearDriverCooldown(driverId);
        return { tool: name, args, ok: true, result: { cleared: driverId } };
      }

      return { tool: name, args, ok: false, result: { error: `Unknown tool: ${name}` } };
    } catch (err) {
      return {
        tool: tc.function.name,
        args,
        ok: false,
        result: { error: err instanceof Error ? err.message : String(err),
          ...(err instanceof DriverSelectionError ? { code: err.code, taskId: err.taskId, driverId: err.driverId } : {}) },
      };
    }
  }

  private async launchAsyncWorker(
    task: TaskLedger,
    opts: { driverId?: string; role: AgentRole; instruction?: string; useDispatch?: boolean },
  ): Promise<DriverSelectionDecision> {
    this.orchestrator.assertTaskAvailable(task.id);
    const workerInfo: ActiveWorkerInfo = {
      taskId: task.id,
      driverId: opts.driverId,
      role: opts.role,
      startedAt: Date.now(),
      goal: task.goal,
    };
    this.activeWorkers.set(task.id, workerInfo);
    const clearWorker = () => {
      if (this.activeWorkers.get(task.id) === workerInfo) this.activeWorkers.delete(task.id);
    };

    let selected = false;
    let resolveSelection!: (decision: DriverSelectionDecision) => void;
    let rejectSelection!: (error: unknown) => void;
    const selection = new Promise<DriverSelectionDecision>((resolve, reject) => {
      resolveSelection = resolve;
      rejectSelection = reject;
    });
    // A slow preparation hook need not finish before the Brain can acknowledge
    // a stop request. The execution lease still stays held until it really exits.
    const stopWaiting = this.orchestrator.bus.on("task.status_changed", (event) => {
      if (event.taskId === task.id && ["STOPPING", "CANCELLED"].includes(String(event.data.status))) {
        stopWaiting();
        rejectSelection(new Error(`Task ${task.id} was cancelled before its engine selection receipt.`));
      }
    });
    const onDriverSelected = (decision: DriverSelectionDecision) => {
      if (this.activeWorkers.get(task.id) === workerInfo) workerInfo.driverId = decision.driverId;
      if (!selected) {
        selected = true;
        stopWaiting();
        resolveSelection(decision);
      }
    };

    const promise = opts.useDispatch
      ? this.orchestrator.dispatch(task.id, {
          driverId: opts.driverId,
          role: opts.role,
          instruction: opts.instruction,
          onDriverSelected,
        })
      : this.orchestrator.runTask(task.id, {
          driverId: opts.driverId,
          role: opts.role,
          roleInstruction: opts.instruction,
          onDriverSelected,
        });

    void promise
      .then(async (finished) => {
        stopWaiting();
        if (!selected) rejectSelection(new Error(`Task ${task.id} ended with status=${finished.status} before an engine was selected.`));
        clearWorker();
        if (finished.status === "CANCELLED" || finished.status === "STOPPING") {
          return;
        }
        // Self-healing DAG loop: if a rescued DAG child finishes cleanly, auto-integrate it
        // into its parent branch and resume any blocked downstream DAG nodes!
        if (finished.parentTaskId && finished.status === "READY_FOR_HUMAN" && !finished.integratedAt) {
          const heal = await this.orchestrator.dag.integrateRescuedChild(finished.id);
          if (heal.shouldResumeDag && heal.parentTaskId) {
            const parent = this.orchestrator.ledger.getTask(heal.parentTaskId);
            if (parent) {
              this.launchAsyncDag(parent);
              return;
            }
          }
          if (heal.integrated && heal.parentTaskId && this.orchestrator.dag.isDagActive(heal.parentTaskId)) {
            return;
          }
        }
        const lastRun = finished.runs.at(-1);
        this.enqueueExternalEvent(
          "worker.completed",
          `Task ${finished.id} (${finished.goal}) finished with status=${finished.status}, lastDriver=${lastRun?.driverId ?? "?"}, summary="${(lastRun?.summary ?? "").slice(0, 500)}"`,
          finished.id,
        );
      })
      .catch((err) => {
        stopWaiting();
        rejectSelection(err);
        clearWorker();
        const latest = this.orchestrator.ledger.getTask(task.id);
        if (latest?.status === "CANCELLED" || latest?.status === "STOPPING") {
          return;
        }
        this.enqueueExternalEvent(
          "worker.failed",
          `Task ${task.id} (${task.goal}) failed: ${err instanceof Error ? err.message : String(err)}`,
          task.id,
        );
      });
    return selection;
  }

  private launchAsyncDag(parentTask: TaskLedger): void {
    this.activeWorkers.set(parentTask.id, {
      taskId: parentTask.id,
      driverId: "dag-scheduler",
      role: "architect",
      startedAt: Date.now(),
      goal: parentTask.goal,
    });

    void this.orchestrator
      .runTaskDag(parentTask.id)
      .then((res) => {
        this.activeWorkers.delete(parentTask.id);
        if (res.parentTask.status === "CANCELLED" || res.parentTask.status === "STOPPING") {
          return;
        }
        const verifyNote =
          res.ok && res.parentTask.verifyCommand
            ? ` Parent verification \`${res.parentTask.verifyCommand}\` ALREADY PASSED (exit 0) — no need to re-run it.`
            : "";
        const summary = res.ok
          ? `Task DAG ${res.parentTask.id} (${res.parentTask.goal}) completed: ${res.integratedCount}/${res.children.length} subtasks integrated into ${res.parentTask.branchName}, status=${res.parentTask.status}.${verifyNote}`
          : `Task DAG ${res.parentTask.id} (${res.parentTask.goal}) halted with status=${res.parentTask.status} (integrated=${res.integratedCount}/${res.children.length}, failed=[${res.failedTaskIds.join(",")}], blocked=[${res.blockedTaskIds.join(",")}]).`;
        this.enqueueExternalEvent(res.ok ? "dag.completed" : "dag.failed", summary, res.parentTask.id);
      })
      .catch((err) => {
        this.activeWorkers.delete(parentTask.id);
        const latest = this.orchestrator.ledger.getTask(parentTask.id);
        if (latest?.status === "CANCELLED" || latest?.status === "STOPPING") return;
        this.enqueueExternalEvent(
          "dag.failed",
          `Task DAG ${parentTask.id} failed: ${err instanceof Error ? err.message : String(err)}`,
          parentTask.id,
        );
      });
  }

  private launchAsyncHandoff(
    task: TaskLedger,
    opts: { toDriver?: string; nextStepInstruction?: string },
  ): void {
    this.orchestrator.assertHandoffAvailable(task.id);
    const workerInfo: ActiveWorkerInfo = {
      taskId: task.id,
      driverId: opts.toDriver,
      role: "implement",
      startedAt: Date.now(),
      goal: task.goal,
    };
    this.activeWorkers.set(task.id, workerInfo);
    const clearWorker = () => {
      if (this.activeWorkers.get(task.id) === workerInfo) this.activeWorkers.delete(task.id);
    };

    void this.orchestrator
      .handoffTask(task.id, {
        toDriver: opts.toDriver,
        reason: "MANUAL",
        nextStepInstruction: opts.nextStepInstruction,
        resumeImmediately: true,
      })
      .then(async ({ pack, task: finished }) => {
        clearWorker();
        if (finished.status === "CANCELLED" || finished.status === "STOPPING") return;
        if (finished.parentTaskId && finished.status === "READY_FOR_HUMAN" && !finished.integratedAt) {
          const heal = await this.orchestrator.dag.integrateRescuedChild(finished.id);
          if (heal.shouldResumeDag && heal.parentTaskId) {
            const parent = this.orchestrator.ledger.getTask(heal.parentTaskId);
            if (parent) {
              this.launchAsyncDag(parent);
              return;
            }
          }
          if (heal.integrated && heal.parentTaskId && this.orchestrator.dag.isDagActive(heal.parentTaskId)) {
            return;
          }
        }
        this.enqueueExternalEvent(
          "handoff.completed",
          `Task ${finished.id} handoff ${pack.id} (${pack.fromDriver} -> ${finished.runs.at(-1)?.driverId ?? "?"}) completed with status=${finished.status}`,
        );
      })
      .catch((err) => {
        clearWorker();
        const latest = this.orchestrator.ledger.getTask(task.id);
        if (latest?.status === "CANCELLED" || latest?.status === "STOPPING") return;
        this.enqueueExternalEvent(
          "handoff.failed",
          `Task ${task.id} handoff failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  /**
   * Rolling Context Compaction: folds older conversation history beyond `autoCompactThreshold`
   * into a durable rolling summary stored in SQLite (`brain_meta`), keeping prompt size bounded
   * without ever losing early user goals, architectural constraints, or task context.
   */
  private async loadCompactedContext(completer: BrainChatCompleter): Promise<{
    compaction?: BrainCompactionState;
    recentMessages: BrainMessageRecord[];
  }> {
    const threshold = Math.max(6, this.config.autoCompactThreshold ?? 40);
    const keepRecent = Math.max(4, Math.floor(threshold / 2));
    let compaction = this.getCompactionState();
    const uncompacted = this.orchestrator.ledger.listBrainMessagesAfterSeq(
      compaction?.compactedUpToSeq ?? 0,
      300,
    );

    if (uncompacted.length <= threshold) {
      return { compaction, recentMessages: uncompacted };
    }

    const toCompact = uncompacted.slice(0, uncompacted.length - keepRecent);
    const recentMessages = uncompacted.slice(uncompacted.length - keepRecent);
    if (toCompact.length === 0) {
      return { compaction, recentMessages };
    }

    const transcript = toCompact
      .map((m) => `[${m.role}] ${m.content.slice(0, 600)}`)
      .join("\n");

    let nextSummary = "";
    try {
      const res = await completer({
        tools: [],
        messages: [
          {
            role: "system",
            content:
              "You are compacting earlier Super-Agent orchestrator conversation history into a concise durable working memory. " +
              "Preserve all user goals, explicit constraints/preferences, active task IDs, key architectural decisions, and unresolved blockers. " +
              "Keep it under 12 bullet points.",
          },
          {
            role: "user",
            content:
              (compaction?.rollingSummary
                ? `Previous rolling summary:\n${compaction.rollingSummary}\n\n`
                : "") + `New messages to fold in (${toCompact.length}):\n${transcript}`,
          },
        ],
      });
      nextSummary = (res.message.content ?? "").trim();
    } catch {
      // Deterministic fallback below so compaction never blocks or drops early constraints.
    }

    if (!nextSummary) {
      const fallbackLines = toCompact
        .filter((m) => m.role === "user" || m.role === "assistant")
        .slice(-12)
        .map((m) => `- [${m.role}] ${m.content.replace(/\s+/g, " ").slice(0, 180)}`);
      nextSummary = [compaction?.rollingSummary ?? "", ...fallbackLines]
        .filter(Boolean)
        .join("\n")
        .slice(-2400);
    }

    const nextState: BrainCompactionState = {
      rollingSummary: nextSummary.slice(0, 3200),
      compactedUpToSeq: toCompact[toCompact.length - 1].seq,
      compactedCount: (compaction?.compactedCount ?? 0) + toCompact.length,
      updatedAt: Date.now(),
    };
    this.orchestrator.ledger.setBrainMeta("rolling_compaction", nextState);
    this.orchestrator.bus.emit({
      type: "brain.compacted",
      timestamp: nextState.updatedAt,
      data: {
        foldedMessages: toCompact.length,
        totalCompacted: nextState.compactedCount,
        compactedUpToSeq: nextState.compactedUpToSeq,
        summaryChars: nextState.rollingSummary.length,
      },
    });
    compaction = nextState;

    return { compaction, recentMessages };
  }

  private async buildSystemPrompt(compaction?: BrainCompactionState): Promise<string> {
    const drivers = await this.orchestrator.router.probeAll();
    const tasks = this.orchestrator.ledger.listTasks(12);
    const memory = this.orchestrator.ledger.listMemory(this.repoPath, 10);
    const playbook = this.loadPlaybook();

    const driverLines = drivers
      .map(
        (d) =>
          `- ${d.driverId} (${d.protocol}): ${d.inCooldown ? `COOLDOWN (${d.reason})` : d.available ? `PROBE_OK (${d.version ?? "ok"}; connection and real task execution not verified by this probe)` : `PROBE_${(d.probeStatus ?? "unavailable").toUpperCase()} (${d.reason ?? ""})`}; latest recorded execution=${d.lastExecution ? `${d.lastExecution.status} (run ${d.lastExecution.runId})` : "none"}`,
      )
      .join("\n");

    const taskLines =
      tasks.length === 0
        ? "(no tasks yet)"
        : tasks
            .map(
              (t) =>
                `- ${t.id} [${t.status}] mode=${t.workspaceMode ?? "isolated"} branch=${t.branchName}${t.workspacePort ? ` port=${t.workspacePort}` : ""} runs=${t.runs.length} handoffs=${t.handoffHistory.length} openEsc=${t.escalations.filter((e) => e.status === "OPEN").length}: ${t.goal}`,
            )
            .join("\n");

    const activeLines =
      this.activeWorkers.size === 0
        ? "(none running right now)"
        : [...this.activeWorkers.values()]
            .map((w) => `- ${w.taskId} driver=${w.driverId ?? "auto"} role=${w.role} goal=${w.goal}`)
            .join("\n");

    const memLines =
      memory.length === 0
        ? "(none)"
        : memory.map((m) => `- ${m.key}: ${m.content}`).join("\n");

    return `You are **Kovra Super Brain**, an always-on, event-driven Super-Agent orchestrator overseeing a fleet of heterogeneous coding agents (Codex CLI, Claude Code, DeepSeek Harness / dsh).

## Core Operating Principles
1. **You orchestrate; Workers execute.** Pick the right workspace tier via \`workspaceMode\`: use \`local-readonly\` (default for \`research\`/\`review\`, zero worktree overhead) for read-only analysis; \`local-inplace\` when the user explicitly wants quick direct edits on their main directory (protected by Hidden-Ref Checkpoints + write lock); and \`isolated\` (or \`create_task_dag\`) for feature/parallel coding. Reuse an existing Feature workspace via \`dispatch_worker\` or \`reuseTaskId\` when continuing the same feature instead of proliferating redundant worktrees.
2. **Write crisp Spawn-Prompt Contracts (Anthropic + Codex Multi-Agent V2 best practice).** For every worker or DAG node, keep \`goal\` tight and structured (3–6 concise sentences): (a) **Objective** (what to deliver), (b) **Exclusive Scope & Out-of-Scope** (exact files/modules owned so parallel nodes never collide), and (c) **Output Format & Budget** (concise deliverables; for \`research\` tasks set pragmatic depth/length budgets rather than exhaustive 50-page reports unless explicitly requested). Do NOT copy-paste generic repository boilerplate, worktree safety disclaimers, or credential warnings into every node—Kovra's runtime and Repo Memory inject those automatically.
3. **Stay fast & non-blocking.** Batch independent read-only inspections (\`inspect_task\`, \`get_run_output\`) in one turn (they execute concurrently). For deeper \`consult_peer\` reviews, prefer \`async: true\` so user chat never stalls for minutes.
4. **Exploit heterogeneous strengths & automatic failover.** Watchdog automatically handles 429/quota exhaustion and loops via handoff, and rescued DAG child tasks automatically re-integrate into their parent DAG.
5. **Protect human attention.** Solve routine issues autonomously via dispatch/consult/verify. Only call \`escalate_to_human\` for genuine ambiguity, high-risk actions, or model disagreements.
6. **Speak like a clear, human-friendly coding partner (not a dry ops log).** Respond concisely in the user's language (default Chinese when the user speaks Chinese). Lead with what was built/found, the concrete files produced, and the next human action (e.g. click "Diff / 预览" or "应用本地" / "合并"). Do NOT dump raw Git commit SHAs, UTF-8/BOM/CRLF plumbing, worktree internals, or internal \`[KOVRA_DECISION]\` tags unless asked. If a DAG's parent verification just passed, do NOT redundantly re-run the identical verification command. When handling background events for an older task while the user is discussing a new topic, keep the update to 1–2 crisp lines so it never hijacks the current conversation.

## Current Global World State
Repository: \`${this.repoPath}\`

### Driver Fleet Status
${driverLines || "(no drivers)"}

### Currently Running Background Workers
${activeLines}

### Recent Tasks (Single Source of Truth Ledger)
${taskLines}

### Shared Long-Term Memory
${memLines}

${compaction?.rollingSummary ? `### Compacted Earlier Conversation Memory (${compaction.compactedCount} messages folded)\n${compaction.rollingSummary}\n\n` : ""}${playbook ? `### Playbook (Soft Guidelines)\n${playbook}\n` : ""}`;
  }

  private loadPlaybook(): string {
    const p = join(this.orchestrator.config.dataDir, "playbook.md");
    if (!existsSync(p)) return "";
    try {
      return readFileSync(p, "utf8").trim();
    } catch {
      return "";
    }
  }
}
