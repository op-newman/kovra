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

export interface AcpDriverOptions {
  profile: DriverProfile;
  command: string;
  args: string[];
  binaryPath?: string;
  versionArgs?: string[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface ActiveAcpSession {
  kill: () => void;
  exited: Promise<void>;
  respondPermission: (requestId: string, allow: boolean) => void;
}

export class AcpAgentDriver implements AgentDriver {
  readonly profile: DriverProfile;
  private readonly command: string;
  private readonly args: string[];
  private readonly explicitBinaryPath?: string;
  private readonly versionArgs: string[];
  private readonly activeSessions = new Map<string, ActiveAcpSession>();

  constructor(options: AcpDriverOptions) {
    this.profile = options.profile;
    this.command = options.command;
    this.args = options.args;
    this.explicitBinaryPath = options.binaryPath;
    this.versionArgs = options.versionArgs ?? ["--version"];
  }

  async probeHealth(): Promise<DriverHealth> {
    const binaryPath = await resolveBinary(this.command, this.explicitBinaryPath);
    if (!binaryPath) {
      return {
        driverId: this.profile.id,
        available: false,
        protocol: "acp",
        reason: `Binary "${this.command}" not found in PATH`,
      };
    }
    const version = await probeBinaryVersion(binaryPath, this.versionArgs);
    return {
      driverId: this.profile.id,
      available: true,
      protocol: "acp",
      binaryPath,
      version,
    };
  }

  async respondPermission(runId: string, requestId: string, allow: boolean): Promise<void> {
    this.activeSessions.get(runId)?.respondPermission(requestId, allow);
  }

  async interrupt(runId: string): Promise<void> {
    const session = this.activeSessions.get(runId);
    if (!session) return;
    session.kill();
    await session.exited;
  }

  async *startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent> {
    if (input.signal.aborted) return;
    const binaryPath = await resolveBinary(this.command, this.explicitBinaryPath);
    if (!binaryPath) {
      yield {
        type: "error",
        fatal: true,
        message: `ACP binary "${this.command}" not found in PATH`,
      };
      return;
    }

    if (input.signal.aborted) return;
    const child = spawnCrossPlatform(binaryPath, this.args, { cwd: input.worktreePath });
    const closed = waitForProcessExit(child);
    const queue = new AsyncEventQueue<NormalizedAgentEvent>();
    const pendingRpc = new Map<number, PendingRpc>();
    const pendingPermissionIds = new Map<string, string | number>();
    let nextRpcId = 1;
    let accumulatedText = "";

    const sendJson = (payload: Record<string, unknown>): void => {
      if (!child.stdin || child.stdin.destroyed) return;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const callRpc = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (input.signal.aborted) return Promise.reject(new Error("ACP run cancelled"));
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        pendingRpc.set(id, { resolve, reject });
        sendJson({ jsonrpc: "2.0", id, method, params });
      });
    };

    const cleanup = (): void => {
      terminateProcess(child);
    };

    this.activeSessions.set(input.runId, {
      kill: cleanup,
      exited: closed,
      respondPermission: (requestId, allow) => {
        const rpcId = pendingPermissionIds.get(requestId);
        if (rpcId === undefined) return;
        pendingPermissionIds.delete(requestId);
        sendJson({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            outcome: allow
              ? { outcome: "selected", optionId: "allow_once" }
              : { outcome: "cancelled" },
          },
        });
      },
    });

    input.signal.addEventListener("abort", cleanup, { once: true });

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrBuf += text;
      if (isQuotaErrorMessage(text)) {
        queue.push({ type: "quota_error", rawMessage: text.trim() });
      }
    });

    const rl = createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }

      // Response to our RPC request
      if (msg.id !== undefined && !msg.method) {
        const pending = pendingRpc.get(Number(msg.id));
        if (pending) {
          pendingRpc.delete(Number(msg.id));
          if (msg.error) {
            const errObj = msg.error as { message?: string };
            pending.reject(new Error(errObj.message ?? JSON.stringify(msg.error)));
          } else {
            pending.resolve(msg.result);
          }
        }
        return;
      }

      // Server-initiated permission request
      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const reqKey = String(msg.id);
        pendingPermissionIds.set(reqKey, msg.id as string | number);
        const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
        const action = String(toolCall.title ?? toolCall.kind ?? "tool execution");
        const isHighRisk = /delete|rm\s|push|drop|sudo|reset\s--hard/i.test(action);
        queue.push({
          type: "permission_request",
          requestId: reqKey,
          action,
          risk: isHighRisk ? "high" : "medium",
        });
        return;
      }

      // Server notifications (ACP session/update)
      if (msg.method === "session/update") {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        const update = (params.update ?? params) as Record<string, unknown>;
        const updateType = String(update.sessionUpdate ?? update.type ?? "");

        if (updateType === "agent_message_chunk" || updateType === "agent_message") {
          const content = update.content as { text?: string } | undefined;
          const text = content?.text ?? (typeof update.text === "string" ? update.text : "");
          if (text) {
            accumulatedText += text;
            queue.push({ type: "message", text: accumulatedText });
          }
        } else if (updateType === "agent_thought_chunk") {
          const content = update.content as { text?: string } | undefined;
          if (content?.text) {
            queue.push({ type: "thinking", text: content.text });
          }
        } else if (updateType === "tool_call") {
          queue.push({
            type: "tool_call",
            tool: String(update.title ?? update.toolName ?? "tool"),
            args: update.rawInput ?? update.input,
          });
        } else if (updateType === "tool_call_update") {
          const status = String(update.status ?? "");
          if (status === "completed" || status === "failed") {
            queue.push({
              type: "tool_result",
              tool: String(update.title ?? update.toolCallId ?? "tool"),
              ok: status === "completed",
              outputSnippet: JSON.stringify(update.rawOutput ?? update.content ?? "").slice(0, 300),
            });
          }
        }
      }
    });

    child.on("error", (err) => {
      for (const pending of pendingRpc.values()) pending.reject(err);
      pendingRpc.clear();
      if (!input.signal.aborted) queue.push({ type: "error", fatal: true, message: err.message });
      queue.close();
    });

    child.on("close", (code) => {
      for (const p of pendingRpc.values()) {
        p.reject(new Error(`ACP process exited with code ${code ?? -1}`));
      }
      pendingRpc.clear();
      queue.close();
    });

    // Kick off ACP handshake + prompt in background while yielding events.
    void (async () => {
      try {
        await callRpc("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
          clientInfo: { name: "kovra", version: "0.1.0" },
        });

        const sessionRes = (await callRpc("session/new", {
          cwd: input.worktreePath,
          mcpServers: [],
        })) as { sessionId?: string };

        const sessionId = sessionRes?.sessionId ?? input.runId;
        queue.push({ type: "session_started", externalSessionId: sessionId });

        const promptRes = (await callRpc("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: input.prompt }],
        })) as { stopReason?: string } | undefined;

        queue.push({
          type: "completed",
          summary: accumulatedText.trim() || `ACP run completed (${promptRes?.stopReason ?? "end_turn"}).`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const combined = `${message}\n${stderrBuf}`.trim();
        if (isQuotaErrorMessage(combined)) {
          queue.push({ type: "quota_error", rawMessage: combined });
        } else if (!input.signal.aborted) {
          queue.push({ type: "error", fatal: true, message: combined });
        }
      } finally {
        cleanup();
        await closed;
        await waitForProcessExit(child);
        queue.close();
      }
    })();

    try {
      for await (const event of queue) {
        yield event;
      }
    } finally {
      input.signal.removeEventListener("abort", cleanup);
      cleanup();
      await closed;
      await waitForProcessExit(child);
      this.activeSessions.delete(input.runId);
      rl.close();
    }
  }
}
