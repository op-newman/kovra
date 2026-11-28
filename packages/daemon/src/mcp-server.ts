import { createInterface } from "node:readline";
import type { AgentRole } from "../../core/src/index.ts";
import type { KovraRuntime } from "./config.ts";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_PROTOCOL_VERSION = "2024-11-05";

const MCP_TOOLS: McpToolDef[] = [
  {
    name: "kovra_list_drivers",
    description: "List all heterogeneous coding agent drivers in Kovra's engine pool with health and cooldown status.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "kovra_list_tasks",
    description: "List recent tasks and DAG status from Kovra's SQLite ledger.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", description: "Max tasks to return (default 20)." } },
    },
  },
  {
    name: "kovra_dispatch_task",
    description:
      "Create an isolated Git worktree task and run it with a heterogeneous coding agent (with automatic Watchdog 2.0 failover and hidden-ref checkpoints).",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Clear engineering goal." },
        driverId: { type: "string", description: "Optional preferred driver ('codex', 'claude-code', 'dsh')." },
        role: { type: "string", enum: ["architect", "implement", "fix", "review", "research"] },
        verifyCommand: { type: "string", description: "Optional verification shell command." },
        acceptanceCriteria: { type: "array", items: { type: "string" } },
        async: { type: "boolean", description: "Run in background and return immediately (default false)." },
      },
      required: ["goal"],
    },
  },
  {
    name: "kovra_create_dag",
    description:
      "Create and run a multi-task dependency graph (Task DAG) with parallel worktrees, lazy downstream unlocking, and automatic conflict-resolving branch integration.",
    inputSchema: {
      type: "object",
      properties: {
        goal: { type: "string", description: "Overall parent goal." },
        verifyCommand: { type: "string", description: "Integration verification command on parent branch." },
        maxParallel: { type: "integer", description: "Max concurrent child workers (default 2)." },
        async: { type: "boolean", description: "Run DAG asynchronously (default false)." },
        nodes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              goal: { type: "string" },
              dependsOn: { type: "array", items: { type: "string" } },
              driverId: { type: "string" },
              role: { type: "string" },
              verifyCommand: { type: "string" },
            },
            required: ["key", "goal"],
          },
        },
      },
      required: ["goal", "nodes"],
    },
  },
  {
    name: "kovra_consult_peer",
    description:
      "Run a lightweight read-only peer consultation / heterogeneous code review on an existing task and its live git diff.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        question: { type: "string" },
        driverId: { type: "string", description: "Optional explicit peer driver." },
      },
      required: ["taskId", "question"],
    },
  },
  {
    name: "kovra_handoff_task",
    description:
      "Compile a Handoff 2.0 pack (live diff, decisions, dead-ends, semantic brief) and transfer an existing task to another agent.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        toDriver: { type: "string" },
        nextStepInstruction: { type: "string" },
        resumeImmediately: { type: "boolean" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "kovra_inspect_task",
    description: "Inspect a task's runs, checkpoints, decisions, dead-ends, DAG children, and live workspace diff.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "kovra_rollback_checkpoint",
    description:
      "Restore a task's worktree to an earlier run's hidden Git checkpoint without polluting git history, recording discarded attempts as dead-ends.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        targetRunId: { type: "string" },
        mode: { type: "string", enum: ["after", "before"] },
        reason: { type: "string" },
      },
      required: ["taskId", "targetRunId"],
    },
  },
  {
    name: "kovra_merge_task",
    description: "Run verification and merge-policy hooks, then safely merge a verified task worktree into the main branch.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        commitMessage: { type: "string" },
        cleanupAfterMerge: { type: "boolean" },
        force: { type: "boolean" },
      },
      required: ["taskId"],
    },
  },
];

/**
 * Zero-dependency Model Context Protocol (MCP) Server exposing Kovra's heterogeneous
 * multi-agent orchestration engine over standard JSON-RPC 2.0 `stdio`.
 * Allows Claude Code, Codex, Cursor, Zed, or any MCP client to invoke Kovra directly.
 */
export class KovraMcpServer {
  private readonly runtime: KovraRuntime;

  constructor(runtime: KovraRuntime) {
    this.runtime = runtime;
  }

  /**
   * Processes a single JSON-RPC request and returns a response (or `null` for notifications).
   */
  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = msg.id === undefined;
    const id = msg.id ?? null;

    try {
      if (msg.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: "kovra-mcp",
              version: "0.3.0",
            },
          },
        };
      }

      if (msg.method === "notifications/initialized" || msg.method === "initialized") {
        return null;
      }

      if (msg.method === "ping") {
        return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
      }

      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
      }

      if (msg.method === "tools/call") {
        const params = msg.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const data = await this.executeTool(name, args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          },
        };
      }

      if (msg.method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: "kovra://tasks",
                name: "Kovra Task Ledger",
                description: "Recent tasks, runs, checkpoints, and DAG status.",
                mimeType: "application/json",
              },
              {
                uri: "kovra://drivers",
                name: "Kovra Driver Fleet",
                description: "Heterogeneous coding agent drivers, health, and active cooldowns.",
                mimeType: "application/json",
              },
              {
                uri: "kovra://memory",
                name: "Kovra Shared Memory",
                description: "Persistent cross-agent repository knowledge and conventions.",
                mimeType: "application/json",
              },
            ],
          },
        };
      }

      if (msg.method === "resources/read") {
        const uri = String(msg.params?.uri ?? "");
        const content = await this.readResource(uri);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(content, null, 2) }],
          },
        };
      }

      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNotification) return null;
      if (msg.method === "tools/call") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Error: ${message}` }],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message },
      };
    }
  }

  /**
   * Starts the newline-delimited JSON-RPC stdio transport loop until stdin closes.
   */
  async startStdio(
    input: NodeJS.ReadableStream = process.stdin,
    output: NodeJS.WritableStream = process.stdout,
  ): Promise<void> {
    const rl = createInterface({ input, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(line) as JsonRpcRequest;
      } catch (err) {
        const errResp: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32700,
            message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
        continue;
      }
      const resp = await this.handleMessage(parsed);
      if (resp) {
        output.write(`${JSON.stringify(resp)}\n`);
      }
    }
  }

  private async readResource(uri: string): Promise<unknown> {
    if (uri === "kovra://tasks") {
      return { tasks: this.runtime.ledger.listTasks(40) };
    }
    if (uri === "kovra://drivers") {
      return { drivers: await this.runtime.router.probeAll() };
    }
    if (uri === "kovra://memory") {
      return { entries: this.runtime.ledger.listMemory(this.runtime.repoPath, 40) };
    }
    throw new Error(`Unknown Kovra resource URI: ${uri}`);
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name === "kovra_list_drivers") {
      return { drivers: await this.runtime.router.probeAll(), hooks: this.runtime.orchestrator.hooks.list() };
    }

    if (name === "kovra_list_tasks") {
      const limit = typeof args.limit === "number" ? Math.max(1, Math.min(100, args.limit)) : 20;
      const tasks = this.runtime.ledger.listTasks(limit);
      return {
        tasks: tasks.map((t) => ({
          id: t.id,
          status: t.status,
          goal: t.goal,
          branchName: t.branchName,
          parentTaskId: t.parentTaskId,
          dagKey: t.dagKey,
          runs: t.runs.length,
          handoffs: t.handoffHistory.length,
        })),
      };
    }

    if (name === "kovra_dispatch_task") {
      const goal = String(args.goal ?? "").trim();
      if (!goal) throw new Error("Field 'goal' is required");
      const task = await this.runtime.orchestrator.createTask({
        repoPath: this.runtime.repoPath,
        goal,
        verifyCommand: typeof args.verifyCommand === "string" ? args.verifyCommand : undefined,
        acceptanceCriteria: Array.isArray(args.acceptanceCriteria)
          ? args.acceptanceCriteria.map(String)
          : [],
      });
      const runOpts = {
        driverId: typeof args.driverId === "string" && args.driverId ? args.driverId : undefined,
        role: (typeof args.role === "string" ? args.role : "implement") as AgentRole,
      };
      if (args.async === true) {
        void this.runtime.orchestrator.runTask(task.id, runOpts).catch(() => {});
        return { accepted: true, taskId: task.id, branchName: task.branchName };
      }
      const finished = await this.runtime.orchestrator.runTask(task.id, runOpts);
      return {
        taskId: finished.id,
        status: finished.status,
        branchName: finished.branchName,
        lastRun: finished.runs.at(-1),
      };
    }

    if (name === "kovra_create_dag") {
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
        };
      });
      const dag = await this.runtime.orchestrator.createTaskDag({
        repoPath: this.runtime.repoPath,
        goal,
        verifyCommand: typeof args.verifyCommand === "string" ? args.verifyCommand : undefined,
        maxParallel: typeof args.maxParallel === "number" ? args.maxParallel : 2,
        nodes,
      });
      if (args.async === true) {
        void this.runtime.orchestrator.runTaskDag(dag.parentTask.id).catch(() => {});
        return { accepted: true, parentTaskId: dag.parentTask.id, nodes: dag.children.map((c) => ({ id: c.id, key: c.dagKey, status: c.status })) };
      }
      return this.runtime.orchestrator.runTaskDag(dag.parentTask.id);
    }

    if (name === "kovra_consult_peer") {
      const taskId = String(args.taskId ?? "");
      const question = String(args.question ?? "").trim();
      if (!taskId || !question) throw new Error("Fields 'taskId' and 'question' are required");
      return this.runtime.orchestrator.consult(taskId, {
        driverId: typeof args.driverId === "string" && args.driverId ? args.driverId : undefined,
        question,
      });
    }

    if (name === "kovra_handoff_task") {
      const taskId = String(args.taskId ?? "");
      if (!taskId) throw new Error("Field 'taskId' is required");
      return this.runtime.orchestrator.handoffTask(taskId, {
        toDriver: typeof args.toDriver === "string" && args.toDriver ? args.toDriver : undefined,
        nextStepInstruction:
          typeof args.nextStepInstruction === "string" ? args.nextStepInstruction : undefined,
        resumeImmediately: args.resumeImmediately !== false,
      });
    }

    if (name === "kovra_inspect_task") {
      const taskId = String(args.taskId ?? "");
      const task = this.runtime.ledger.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      const snapshot = task.worktreePath
        ? await this.runtime.workspace.captureSnapshot(task.worktreePath, task.branchName)
        : null;
      const children = this.runtime.ledger.listChildTasks(taskId);
      return { task, snapshot, dagChildren: children };
    }

    if (name === "kovra_rollback_checkpoint") {
      const taskId = String(args.taskId ?? "");
      const targetRunId = String(args.targetRunId ?? "");
      return this.runtime.orchestrator.rollbackToRun(taskId, targetRunId, {
        mode: args.mode === "before" ? "before" : "after",
        reason: typeof args.reason === "string" ? args.reason : undefined,
      });
    }

    if (name === "kovra_merge_task") {
      const taskId = String(args.taskId ?? "");
      return this.runtime.orchestrator.mergeTask(taskId, {
        commitMessage: typeof args.commitMessage === "string" ? args.commitMessage : undefined,
        cleanupAfterMerge: args.cleanupAfterMerge !== false,
        force: args.force === true,
      });
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }
}
