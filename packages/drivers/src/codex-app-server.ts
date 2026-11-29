import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import {
  isQuotaErrorMessage,
  type NormalizedAgentEvent,
  type PermissionMode,
  type WorkerRunInput,
} from "../../core/src/index.ts";
import { AsyncEventQueue, spawnCrossPlatform, terminateProcess } from "./process-utils.ts";

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveTurnState {
  runId: string;
  taskId: string;
  threadId: string;
  turnId?: string;
  permissionMode: PermissionMode;
  queue: AsyncEventQueue<NormalizedAgentEvent>;
  lastAssistantMessage: string;
  sawQuotaError: boolean;
  closed: boolean;
}

interface PendingApproval {
  rpcId: string | number;
  method: string;
  runId: string;
}

export interface CodexAppServerClientOptions {
  binaryPath: string;
  cwd?: string;
  extraArgs?: string[];
  /** Custom spawn function (for deterministic protocol unit tests). */
  spawnFn?: () => ChildProcess;
  requestTimeoutMs?: number;
}

/**
 * Persistent bidirectional JSON-RPC 2.0 client for `codex app-server --listen stdio://`.
 * One shared long-lived app-server process multiplexes multiple concurrent threads/turns,
 * preserves warm per-task threads, handles interactive approval server requests, and supports
 * turn-level cancellation (`turn/interrupt`) without terminating sibling threads.
 */
export class CodexAppServerClient {
  private readonly binaryPath: string;
  private readonly cwd: string;
  private readonly extraArgs: string[];
  private readonly spawnFn?: () => ChildProcess;
  private readonly requestTimeoutMs: number;

  private proc?: ChildProcess;
  private initPromise?: Promise<void>;
  private initialized = false;
  private nextId = 1;
  private readonly pendingRpcs = new Map<string | number, PendingRpc>();
  private readonly turnsByThread = new Map<string, ActiveTurnState>();
  private readonly turnsByRunId = new Map<string, ActiveTurnState>();
  private readonly threadByTaskId = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private stderrTail = "";

  constructor(options: CodexAppServerClientOptions) {
    this.binaryPath = options.binaryPath;
    this.cwd = options.cwd ?? process.cwd();
    this.extraArgs = options.extraArgs ?? [];
    this.spawnFn = options.spawnFn;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  }

  isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null && this.initialized);
  }

  getCachedThreadId(taskId: string): string | undefined {
    return this.threadByTaskId.get(taskId);
  }

  async ensureConnected(): Promise<void> {
    if (this.isAlive()) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.connectInternal().finally(() => {
      this.initPromise = undefined;
    });
    return this.initPromise;
  }

  private async connectInternal(): Promise<void> {
    this.cleanupProcess("Reconnecting");

    const proc = this.spawnFn
      ? this.spawnFn()
      : spawnCrossPlatform(this.binaryPath, ["app-server", "--listen", "stdio://", ...this.extraArgs], {
          cwd: this.cwd,
        });
    this.proc = proc;
    this.stderrTail = "";

    proc.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-2000);
    });

    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      this.handleIncomingMessage(msg);
    });

    proc.on("close", (code) => {
      const reason = `codex app-server exited (code=${code ?? -1})${this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : ""}`;
      this.failAllPending(reason);
      this.initialized = false;
      this.proc = undefined;
      this.threadByTaskId.clear();
    });

    proc.on("error", (err) => {
      this.failAllPending(`codex app-server error: ${err.message}`);
      this.initialized = false;
      this.proc = undefined;
    });

    // JSON-RPC handshake per Codex app-server v2 schema (InitializeParams)
    await this.request("initialize", {
      clientInfo: {
        name: "kovra",
        title: "Kovra Super-Agent Orchestrator",
        version: "0.3.0",
      },
      capabilities: null,
    });
    this.notify("initialized", {});
    this.initialized = true;
  }

  async *runTurn(
    input: WorkerRunInput,
    options: { defaultModel?: string; defaultEffort?: string; reuseWarmThread?: boolean } = {},
  ): AsyncIterable<NormalizedAgentEvent> {
    await this.ensureConnected();

    const sandbox =
      input.permissionMode === "read-only"
        ? "read-only"
        : input.permissionMode === "workspace-write"
          ? "workspace-write"
          : "danger-full-access";
    const approvalPolicy = input.permissionMode === "full-auto" ? "never" : "on-request";
    const model = input.model ?? options.defaultModel ?? null;
    const effort = input.reasoningEffort ?? options.defaultEffort ?? null;

    // Never reuse or overwrite a cached task thread for read-only consultations (`cns_*` / read-only)
    // or while another turn is actively running on that thread (prevents concurrent turn collision & sandbox leakage).
    const isEphemeralConsult = input.runId.startsWith("cns_") || input.permissionMode === "read-only";
    const cachedThreadId =
      options.reuseWarmThread && !isEphemeralConsult ? this.threadByTaskId.get(input.taskId) : undefined;
    let threadId = cachedThreadId && !this.turnsByThread.has(cachedThreadId) ? cachedThreadId : undefined;
    if (!threadId) {
      const threadRes = (await this.request("thread/start", {
        cwd: input.worktreePath,
        model,
        sandbox,
        approvalPolicy,
        ephemeral: isEphemeralConsult,
      })) as { thread?: { id?: string }; model?: string };

      threadId = threadRes?.thread?.id;
      if (!threadId) {
        throw new Error(`codex app-server thread/start did not return thread.id`);
      }
      if (!isEphemeralConsult) {
        this.threadByTaskId.set(input.taskId, threadId);
      }
    }

    const queue = new AsyncEventQueue<NormalizedAgentEvent>();
    const turnState: ActiveTurnState = {
      runId: input.runId,
      taskId: input.taskId,
      threadId,
      permissionMode: input.permissionMode,
      queue,
      lastAssistantMessage: "",
      sawQuotaError: false,
      closed: false,
    };

    this.turnsByThread.set(threadId, turnState);
    this.turnsByRunId.set(input.runId, turnState);

    queue.push({
      type: "session_started",
      externalSessionId: threadId,
      model: model ?? undefined,
    });

    const onAbort = (): void => {
      void this.interruptRun(input.runId);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const turnRes = (await this.request("turn/start", {
        threadId,
        cwd: input.worktreePath,
        model,
        effort,
        approvalPolicy,
        input: [{ type: "text", text: input.prompt, text_elements: [] }],
      })) as { turn?: { id?: string } };

      if (turnRes?.turn?.id) {
        turnState.turnId = turnRes.turn.id;
      }

      if (input.signal.aborted) {
        void this.interruptRun(input.runId);
      }

      for await (const evt of queue) {
        yield evt;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!input.signal.aborted) {
        if (isQuotaErrorMessage(msg)) {
          yield { type: "quota_error", rawMessage: msg };
        } else {
          yield { type: "error", fatal: true, message: msg };
        }
      }
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      this.turnsByThread.delete(threadId);
      this.turnsByRunId.delete(input.runId);
      for (const [reqId, ap] of this.pendingApprovals.entries()) {
        if (ap.runId === input.runId) {
          this.pendingApprovals.delete(reqId);
        }
      }
    }
  }

  async respondPermission(runId: string, requestId: string, allow: boolean): Promise<void> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending || pending.runId !== runId) return;
    this.pendingApprovals.delete(requestId);
    this.sendRaw({
      jsonrpc: "2.0",
      id: pending.rpcId,
      result: { decision: allow ? "accept" : "decline" },
    });
  }

  async interruptRun(runId: string): Promise<void> {
    const state = this.turnsByRunId.get(runId);
    if (!state) return;
    if (state.turnId && this.isAlive()) {
      try {
        await this.request("turn/interrupt", {
          threadId: state.threadId,
          turnId: state.turnId,
        });
      } catch {
        // best-effort turn interrupt
      }
    }
    this.closeTurn(state);
  }

  async dispose(): Promise<void> {
    const proc = this.proc;
    this.cleanupProcess("Disposed");
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        timer.unref?.();
        proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // 1. Response to our outgoing client request
    if (hasId && !hasMethod) {
      const key = msg.id as string | number;
      const pending = this.pendingRpcs.get(key);
      if (!pending) return;
      this.pendingRpcs.delete(key);
      clearTimeout(pending.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(new Error(errObj.message ?? `RPC error ${errObj.code ?? "unknown"}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated bidirectional request (e.g. approval prompt)
    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as string | number, String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
      return;
    }

    // 3. Server notification (thread/turn/item stream)
    if (hasMethod) {
      this.handleServerNotification(String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
    }
  }

  private handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const state = threadId ? this.turnsByThread.get(threadId) : undefined;

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    ) {
      const action =
        method === "item/commandExecution/requestApproval"
          ? `Execute command: ${String(params.command ?? params.itemId ?? "shell")}`
          : `Apply file changes: ${String(params.itemId ?? "patch")}`;

      if (state) {
        const requestId = `appreq_${rpcId}`;
        this.pendingApprovals.set(requestId, { rpcId, method, runId: state.runId });
        state.queue.push({
          type: "permission_request",
          requestId,
          action,
          risk: method === "item/commandExecution/requestApproval" ? "medium" : "low",
        });
        return;
      }

      // No matching active turn; decline safely.
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { decision: "decline" } });
      return;
    }

    // Unsupported interactive server request: respond cleanly so app-server never hangs.
    this.sendRaw({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Method not handled by Kovra headless client: ${method}` },
    });
  }

  private handleServerNotification(method: string, params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const state = threadId ? this.turnsByThread.get(threadId) : undefined;
    if (!state || state.closed) return;

    if (method === "turn/started") {
      const turn = (params.turn ?? {}) as Record<string, unknown>;
      if (typeof turn.id === "string") {
        state.turnId = turn.id;
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = (params.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? "");
      const isCompleted = method === "item/completed";

      if (itemType === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        state.lastAssistantMessage = item.text;
        state.queue.push({ type: "message", text: item.text, final: isCompleted });
      } else if (itemType === "reasoning") {
        const parts = [
          ...(Array.isArray(item.summary) ? item.summary.map(String) : []),
          ...(Array.isArray(item.content) ? item.content.map(String) : []),
        ].filter(Boolean);
        if (parts.length > 0) {
          state.queue.push({ type: "thinking", text: parts.join("\n") });
        }
      } else if (itemType === "commandExecution") {
        const cmd = String(item.command ?? "shell");
        if (!isCompleted) {
          state.queue.push({ type: "tool_call", tool: "shell", args: { command: cmd } });
        } else {
          const exitCode = Number(item.exitCode ?? 0);
          const output = String(item.aggregatedOutput ?? "").slice(0, 400);
          state.queue.push({
            type: "tool_result",
            tool: `shell:${cmd.slice(0, 60)}`,
            ok: exitCode === 0 && item.status !== "failed",
            outputSnippet: output,
          });
        }
      } else if (itemType === "fileChange" && isCompleted) {
        state.queue.push({
          type: "tool_result",
          tool: "file_change",
          ok: item.status !== "failed" && item.status !== "declined",
          outputSnippet: JSON.stringify(item.changes ?? item).slice(0, 300),
        });
      } else if (itemType === "mcpToolCall") {
        const name = `${String(item.server ?? "mcp")}:${String(item.tool ?? "tool")}`;
        if (!isCompleted) {
          state.queue.push({ type: "tool_call", tool: name, args: item.arguments });
        } else {
          state.queue.push({
            type: "tool_result",
            tool: name,
            ok: !item.error && item.status !== "failed",
            outputSnippet: JSON.stringify(item.result ?? item.error ?? "").slice(0, 300),
          });
        }
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const tu = (params.tokenUsage ?? {}) as Record<string, unknown>;
      const last = (tu.last ?? tu.total ?? {}) as Record<string, unknown>;
      const inputTokens = Number(last.inputTokens ?? last.input_tokens ?? 0);
      const outputTokens = Number(last.outputTokens ?? last.output_tokens ?? 0);
      if (inputTokens > 0 || outputTokens > 0) {
        state.queue.push({ type: "usage", inputTokens, outputTokens });
      }
      return;
    }

    if (method === "error") {
      const errObj = (params.error ?? params) as Record<string, unknown>;
      const message = String(errObj.message ?? JSON.stringify(errObj));
      if (!state.sawQuotaError && isQuotaErrorMessage(message)) {
        state.sawQuotaError = true;
        state.queue.push({ type: "quota_error", rawMessage: message });
      } else {
        state.queue.push({ type: "error", fatal: Boolean(params.willRetry === false), message });
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = (params.turn ?? {}) as Record<string, unknown>;
      const status = String(turn.status ?? "completed");
      if (status === "completed") {
        state.queue.push({
          type: "completed",
          summary: state.lastAssistantMessage || "Codex app-server turn completed.",
        });
      } else if (status === "failed") {
        const errObj = (turn.error ?? {}) as Record<string, unknown>;
        const message = String(errObj.message ?? "Codex turn failed");
        if (!state.sawQuotaError && isQuotaErrorMessage(message)) {
          state.sawQuotaError = true;
          state.queue.push({ type: "quota_error", rawMessage: message });
        } else if (!state.sawQuotaError) {
          state.queue.push({ type: "error", fatal: true, message });
        }
      }
      this.closeTurn(state);
    }
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error("codex app-server stdin is not writable"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`codex app-server RPC "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pendingRpcs.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params?: unknown): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc?.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private closeTurn(state: ActiveTurnState): void {
    if (state.closed) return;
    state.closed = true;
    state.queue.close();
  }

  private failAllPending(reason: string): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
      this.pendingRpcs.delete(id);
    }
    for (const state of this.turnsByRunId.values()) {
      if (!state.closed) {
        if (!state.sawQuotaError) {
          state.queue.push({ type: "error", fatal: true, message: reason });
        }
        this.closeTurn(state);
      }
    }
    this.turnsByThread.clear();
    this.turnsByRunId.clear();
    this.pendingApprovals.clear();
  }

  private cleanupProcess(reason: string): void {
    this.failAllPending(reason);
    this.initialized = false;
    this.threadByTaskId.clear();
    if (this.proc) {
      terminateProcess(this.proc);
      this.proc = undefined;
    }
  }
}
