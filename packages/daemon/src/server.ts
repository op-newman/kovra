import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeKovraMetrics,
  DaemonLeaseConflictError,
  DagValidationError,
  DriverSelectionError,
  HookBlockedError,
  TaskBusyError,
  loadWorkspaceHooks,
  OpenAiCompatibleClient,
  type AgentRole,
  type KovraSystemEvent,
  type ProjectWorkspacePolicy,
  type RecallSourceType,
} from "../../core/src/index.ts";
import type { KovraRuntime } from "./config.ts";

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  leaseTtlMs?: number;
  enforceLease?: boolean;
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(THIS_DIR, "..", "..", "web");

export class KovraDaemonServer {
  private readonly runtime: KovraRuntime;
  private readonly host: string;
  private readonly port: number;
  private readonly leaseTtlMs: number;
  private readonly enforceLease: boolean;
  private readonly ownerId = `daemon_${randomUUID().slice(0, 10)}`;
  private readonly leaseKey = "daemon:primary";
  private leaseHeartbeat?: ReturnType<typeof setInterval>;
  private leaseAcquired = false;
  private leaseLost = false;
  private server?: Server;
  private readonly startedAt = Date.now();
  private readonly sseClients = new Set<ServerResponse>();
  private unsubscribeBus?: () => void;

  constructor(runtime: KovraRuntime, options: DaemonServerOptions = {}) {
    this.runtime = runtime;
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 4318;
    this.leaseTtlMs = Math.max(2000, Math.floor(options.leaseTtlMs ?? 15_000));
    this.enforceLease = options.enforceLease !== false;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    let confirmedDeadOwnerPid: number | undefined;
    this.leaseLost = false;
    if (this.enforceLease) {
      const leaseRes = this.runtime.ledger.acquireDaemonLease({
        leaseKey: this.leaseKey,
        ownerId: this.ownerId,
        ttlMs: this.leaseTtlMs,
      });
      if (!leaseRes.acquired) {
        throw new DaemonLeaseConflictError(leaseRes.conflict ?? leaseRes.lease);
      }
      this.leaseAcquired = true;
      if (leaseRes.replacedOwnerReason === "dead_local_pid") {
        confirmedDeadOwnerPid = leaseRes.replacedDeadOwner?.pid;
      }
      const renewIntervalMs = Math.max(500, Math.floor(this.leaseTtlMs / 3));
      this.leaseHeartbeat = setInterval(() => {
        try {
          const renewed = this.runtime.ledger.renewDaemonLease(this.leaseKey, this.ownerId, this.leaseTtlMs);
          if (!renewed && !this.leaseLost) {
            this.leaseLost = true;
            this.leaseAcquired = false;
            if (this.leaseHeartbeat) {
              clearInterval(this.leaseHeartbeat);
              this.leaseHeartbeat = undefined;
            }
            const currentLease = this.runtime.ledger.getDaemonLease(this.leaseKey);
            this.runtime.bus.emit({
              type: "daemon.lease_lost",
              timestamp: Date.now(),
              data: {
                leaseKey: this.leaseKey,
                ownerId: this.ownerId,
                currentOwnerId: currentLease?.ownerId ?? null,
                currentPid: currentLease?.pid ?? null,
              },
            });
          }
        } catch {
          // Ledger may already be closing during shutdown.
        }
      }, renewIntervalMs);
      this.leaseHeartbeat.unref?.();
    }

    try {
      // Reconcile any stale RUNNING / VERIFYING / HANDING_OFF tasks from a previous crash/stop,
      // and reconcile orphaned STOPPING tasks ONLY when the previous local daemon owner PID is confirmed dead.
      this.runtime.ledger.reconcileStaleRuns(
        confirmedDeadOwnerPid !== undefined
          ? `Interrupted by dead daemon owner (pid=${confirmedDeadOwnerPid})`
          : "Interrupted by previous daemon stop/restart",
        {
          includeStopping: confirmedDeadOwnerPid !== undefined,
          deadOwnerPid: confirmedDeadOwnerPid,
        },
      );
      await this.runtime.workspace.pruneOrphanWorktreeDirs?.(this.runtime.repoPath).catch(() => []);
      await loadWorkspaceHooks(this.runtime.config.dataDir, this.runtime.orchestrator.hooks);
      this.runtime.notifier.start();
      this.runtime.eventEngine.start();

      this.unsubscribeBus = this.runtime.bus.onAll((event) => {
        this.broadcastSse(event);
      });

      this.server = createServer((req, res) => {
        void this.handleRequest(req, res);
      });

      await new Promise<void>((resolvePromise, reject) => {
        this.server!.once("error", reject);
        this.server!.listen(this.port, this.host, () => {
          this.server!.off("error", reject);
          resolvePromise();
        });
      });

      const address = this.server.address();
      const actualPort = typeof address === "object" && address ? address.port : this.port;
      return {
        host: this.host,
        port: actualPort,
        url: `http://${this.host}:${actualPort}`,
      };
    } catch (err) {
      this.releaseLease();
      throw err;
    }
  }

  private releaseLease(): void {
    if (this.leaseHeartbeat) {
      clearInterval(this.leaseHeartbeat);
      this.leaseHeartbeat = undefined;
    }
    if (this.leaseAcquired) {
      this.leaseAcquired = false;
      try {
        this.runtime.ledger.releaseDaemonLease(this.leaseKey, this.ownerId);
      } catch {
        // Ledger may already be closed.
      }
    }
  }

  async stop(): Promise<void> {
    this.runtime.eventEngine.stop();
    this.runtime.notifier.stop();
    this.unsubscribeBus?.();
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
    if (this.server) {
      await new Promise<void>((resolvePromise) => {
        this.server!.close(() => resolvePromise());
      });
      this.server = undefined;
    }
    this.releaseLease();
  }

  private broadcastSse(event: KovraSystemEvent): void {
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}:${this.port}`);
    const method = req.method ?? "GET";
    const path = url.pathname;

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Static Web Mission Control assets
      if (method === "GET" && (path === "/" || path === "/index.html")) {
        serveStaticFile(res, join(WEB_DIR, "index.html"), "text/html; charset=utf-8");
        return;
      }
      if (method === "GET" && path === "/styles.css") {
        serveStaticFile(res, join(WEB_DIR, "styles.css"), "text/css; charset=utf-8");
        return;
      }
      if (method === "GET" && path === "/app.js") {
        serveStaticFile(res, join(WEB_DIR, "app.js"), "application/javascript; charset=utf-8");
        return;
      }
      if (method === "GET" && path === "/markdown.js") {
        serveStaticFile(res, join(WEB_DIR, "markdown.js"), "application/javascript; charset=utf-8");
        return;
      }

      if (method === "GET" && path === "/health") {
        sendJson(res, 200, {
          ok: !this.leaseLost,
          service: "kovra-daemon",
          version: "0.2.0",
          uptimeMs: Date.now() - this.startedAt,
          repoPath: this.runtime.repoPath,
          dataDir: this.runtime.config.dataDir,
          brain: this.runtime.brain.getConfigSummary(),
          lease: this.runtime.ledger.getDaemonLease(this.leaseKey) ?? null,
          leaseLost: this.leaseLost,
        });
        return;
      }

      if (method === "GET" && path === "/metrics") {
        sendJson(res, 200, computeKovraMetrics(this.runtime.ledger));
        return;
      }

      // === Super Brain Endpoints ===
      if (method === "GET" && path === "/projects") {
        this.runtime.ledger.ensureProjectForRepoPath(this.runtime.repoPath);
        const projects = this.runtime.ledger.listProjects();
        sendJson(res, 200, { projects, defaultRepoPath: this.runtime.repoPath });
        return;
      }

      if (method === "POST" && path === "/projects") {
        const body = await readJsonBody(req);
        if (typeof body.repoPath !== "string" || !body.repoPath.trim()) {
          sendJson(res, 400, { error: "Field 'repoPath' is required" });
          return;
        }
        const resolvedPath = resolve(body.repoPath.trim());
        if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
          sendJson(res, 400, { error: `Directory does not exist: ${resolvedPath}` });
          return;
        }
        const policy: ProjectWorkspacePolicy =
          body.defaultWorkspacePolicy === "isolated" || body.defaultWorkspacePolicy === "local-inplace"
            ? body.defaultWorkspacePolicy
            : "auto";
        const project = this.runtime.ledger.ensureProjectForRepoPath(resolvedPath, {
          name: typeof body.name === "string" ? body.name : undefined,
          defaultWorkspacePolicy: policy,
          defaultVerifyCommand: typeof body.defaultVerifyCommand === "string" ? body.defaultVerifyCommand : undefined,
        });
        this.runtime.bus.emit({
          type: "project.updated",
          timestamp: Date.now(),
          data: { action: "upserted", project },
        });
        sendJson(res, 201, { project });
        return;
      }

      const projectMatch = /^\/projects\/([^/]+)$/.exec(path);
      if (method === "PATCH" && projectMatch) {
        const projectId = decodeURIComponent(projectMatch[1]);
        const body = await readJsonBody(req);
        const policy: ProjectWorkspacePolicy | undefined =
          body.defaultWorkspacePolicy === "auto" ||
          body.defaultWorkspacePolicy === "isolated" ||
          body.defaultWorkspacePolicy === "local-inplace"
            ? body.defaultWorkspacePolicy
            : undefined;
        const updated = this.runtime.ledger.updateProject(projectId, {
          name: typeof body.name === "string" ? body.name : undefined,
          defaultWorkspacePolicy: policy,
          defaultVerifyCommand:
            body.defaultVerifyCommand === null
              ? null
              : typeof body.defaultVerifyCommand === "string"
                ? body.defaultVerifyCommand
                : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { error: `Project not found: ${projectId}` });
          return;
        }
        this.runtime.bus.emit({
          type: "project.updated",
          timestamp: Date.now(),
          data: { action: "updated", project: updated },
        });
        sendJson(res, 200, { project: updated });
        return;
      }

      if (method === "DELETE" && projectMatch) {
        const projectId = decodeURIComponent(projectMatch[1]);
        const existing = this.runtime.ledger.getProject(projectId);
        if (!existing) {
          sendJson(res, 404, { error: `Project not found: ${projectId}` });
          return;
        }
        if (resolve(existing.repoPath) === resolve(this.runtime.repoPath)) {
          sendJson(res, 400, { error: "Cannot remove the daemon's primary startup repository project." });
          return;
        }
        this.runtime.ledger.deleteProject(projectId);
        this.runtime.bus.emit({
          type: "project.updated",
          timestamp: Date.now(),
          data: { action: "deleted", projectId },
        });
        sendJson(res, 200, { ok: true, deleted: projectId });
        return;
      }

      if (method === "GET" && path === "/brain/sessions") {
        sendJson(res, 200, { sessions: this.runtime.brain.listSessions(60) });
        return;
      }

      if (method === "POST" && path === "/brain/sessions") {
        const body = await readJsonBody(req);
        const session = this.runtime.brain.createSession({
          title: typeof body.title === "string" ? body.title : undefined,
          projectScopeId: typeof body.projectScopeId === "string" ? body.projectScopeId : undefined,
        });
        sendJson(res, 201, { session });
        return;
      }

      const sessionReadMatch = /^\/brain\/sessions\/([^/]+)\/read$/.exec(path);
      if (method === "POST" && sessionReadMatch) {
        const sessionId = decodeURIComponent(sessionReadMatch[1]);
        this.runtime.brain.markSessionRead(sessionId);
        sendJson(res, 200, { ok: true, sessionId });
        return;
      }

      const sessionMatch = /^\/brain\/sessions\/([^/]+)$/.exec(path);
      if (method === "PATCH" && sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        const body = await readJsonBody(req);
        const session = this.runtime.brain.updateSession(sessionId, {
          title: typeof body.title === "string" ? body.title : undefined,
          projectScopeId:
            body.projectScopeId === null
              ? null
              : typeof body.projectScopeId === "string"
                ? body.projectScopeId
                : undefined,
        });
        sendJson(res, 200, { session });
        return;
      }

      if (method === "DELETE" && sessionMatch) {
        const sessionId = decodeURIComponent(sessionMatch[1]);
        this.runtime.brain.deleteSession(sessionId);
        sendJson(res, 200, { ok: true, deleted: sessionId });
        return;
      }

      if (method === "GET" && path === "/brain/state") {
        const requestedSessionId = url.searchParams.get("sessionId")?.trim() || "default";
        const activeSession = this.runtime.brain.getSession(requestedSessionId);
        this.runtime.ledger.ensureProjectForRepoPath(this.runtime.repoPath);
        sendJson(res, 200, {
          config: this.runtime.brain.getConfigSummary(),
          compaction: this.runtime.brain.getCompactionState(activeSession.id) ?? null,
          activeWorkers: this.runtime.brain.getActiveWorkers(),
          activeSessionId: activeSession.id,
          sessions: this.runtime.brain.listSessions(60),
          projects: this.runtime.ledger.listProjects(),
          messages: this.runtime.brain.getHistory(80, activeSession.id),
          repoPath: this.runtime.repoPath,
        });
        return;
      }

      if (method === "POST" && path === "/brain/chat") {
        const body = await readJsonBody(req);
        if (typeof body.message !== "string" || !body.message.trim()) {
          sendJson(res, 400, { error: "Field 'message' is required" });
          return;
        }
        const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
        const projectScopeId =
          body.projectScopeId === null
            ? null
            : typeof body.projectScopeId === "string"
              ? body.projectScopeId.trim() || null
              : undefined;
        const result = await this.runtime.brain.chat(body.message.trim(), {
          sessionId,
          projectScopeId,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && path === "/brain/config") {
        const body = await readJsonBody(req);
        const patch: Record<string, unknown> = {};
        if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
          patch.baseUrl = body.baseUrl.trim();
        }
        if (typeof body.model === "string" && body.model.trim()) {
          patch.model = body.model.trim();
        }
        if (typeof body.apiKey === "string" && body.apiKey.trim()) {
          patch.apiKey = body.apiKey.trim();
        }
        if (typeof body.enabled === "boolean") {
          patch.enabled = body.enabled;
        } else if (patch.baseUrl || patch.model || patch.apiKey) {
          patch.enabled = true;
        }
        this.runtime.updateBrainConfig(patch);
        sendJson(res, 200, { ok: true, config: this.runtime.brain.getConfigSummary() });
        return;
      }

      if (method === "POST" && path === "/brain/models") {
        const body = await readJsonBody(req);
        const baseUrl =
          typeof body.baseUrl === "string" && body.baseUrl.trim()
            ? body.baseUrl.trim()
            : this.runtime.config.brain.baseUrl;
        const apiKey =
          typeof body.apiKey === "string" && body.apiKey.trim()
            ? body.apiKey.trim()
            : this.runtime.config.brain.apiKey;
        const client = new OpenAiCompatibleClient({
          baseUrl,
          apiKey,
          model: this.runtime.config.brain.model,
        });
        const models = await client.listModels();
        sendJson(res, 200, { models });
        return;
      }

      if (method === "POST" && path === "/brain/reset") {
        const body = await readJsonBody(req).catch(() => ({} as Record<string, unknown>));
        const sessionId = typeof body.sessionId === "string" && body.sessionId.trim() ? body.sessionId.trim() : undefined;
        this.runtime.brain.resetHistory(sessionId);
        sendJson(res, 200, { ok: true, sessionId: sessionId ?? "all" });
        return;
      }

      if (method === "POST" && path === "/events/webhook") {
        const body = await readJsonBody(req);
        const source = typeof body.source === "string" ? body.source : "webhook";
        const summary =
          typeof body.summary === "string" ? body.summary : JSON.stringify(body).slice(0, 800);
        this.runtime.brain.enqueueExternalEvent(source, summary);
        sendJson(res, 202, { accepted: true, source });
        return;
      }

      if (method === "POST" && path === "/events/github") {
        const rawBody = await readRawBody(req);
        let payload: Record<string, unknown> = {};
        try {
          payload = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        } catch (err) {
          throw new HttpBadRequestError(`Invalid GitHub JSON payload: ${err instanceof Error ? err.message : String(err)}`);
        }
        const eventType = String(req.headers["x-github-event"] ?? payload.eventType ?? "unknown");
        const sig = typeof req.headers["x-hub-signature-256"] === "string"
          ? req.headers["x-hub-signature-256"]
          : undefined;
        const outcome = this.runtime.eventEngine.handleGitHubWebhook({
          eventType,
          payload,
          rawBody,
          signatureHeader: sig,
          secret: this.runtime.notifier.getRawConfig().githubWebhookSecret,
        });
        sendJson(res, outcome.actionTaken === "queued_for_brain" ? 202 : 200, outcome);
        return;
      }

      // === Proactive Triggers ===
      if (method === "GET" && path === "/triggers") {
        sendJson(res, 200, { triggers: this.runtime.eventEngine.listTriggers() });
        return;
      }

      if (method === "POST" && path === "/triggers") {
        const body = await readJsonBody(req);
        if (typeof body.name !== "string" || !body.name.trim()) {
          throw new HttpBadRequestError("Field 'name' is required");
        }
        const kind = body.kind === "interval_prompt" ? "interval_prompt" : "command_watch";
        const trigger = this.runtime.eventEngine.createTrigger({
          name: body.name,
          kind,
          intervalSec: typeof body.intervalSec === "number" ? body.intervalSec : 300,
          command: typeof body.command === "string" ? body.command : undefined,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          enabled: body.enabled !== false,
        });
        sendJson(res, 201, { trigger });
        return;
      }

      const triggerRunMatch = /^\/triggers\/([^/]+)\/run$/.exec(path);
      if (method === "POST" && triggerRunMatch) {
        const id = decodeURIComponent(triggerRunMatch[1]);
        const result = await this.runtime.eventEngine.runTriggerNow(id);
        sendJson(res, 200, result);
        return;
      }

      const triggerToggleMatch = /^\/triggers\/([^/]+)\/toggle$/.exec(path);
      if (method === "POST" && triggerToggleMatch) {
        const id = decodeURIComponent(triggerToggleMatch[1]);
        const body = await readJsonBody(req);
        const trigger = this.runtime.eventEngine.toggleTrigger(id, body.enabled !== false);
        sendJson(res, 200, { trigger });
        return;
      }

      const triggerDeleteMatch = /^\/triggers\/([^/]+)$/.exec(path);
      if (method === "DELETE" && triggerDeleteMatch) {
        const id = decodeURIComponent(triggerDeleteMatch[1]);
        this.runtime.eventEngine.deleteTrigger(id);
        sendJson(res, 200, { ok: true, id });
        return;
      }

      // === Notification Channels ===
      if (method === "GET" && path === "/notifications/config") {
        sendJson(res, 200, { config: this.runtime.notifier.getConfigSummary() });
        return;
      }

      if (method === "POST" && path === "/notifications/config") {
        const body = await readJsonBody(req);
        const patch: Record<string, unknown> = {};
        if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
        if (typeof body.feishuWebhookUrl === "string") patch.feishuWebhookUrl = body.feishuWebhookUrl.trim() || undefined;
        if (typeof body.telegramBotToken === "string" && body.telegramBotToken.trim()) {
          patch.telegramBotToken = body.telegramBotToken.trim();
        }
        if (typeof body.telegramChatId === "string") patch.telegramChatId = body.telegramChatId.trim() || undefined;
        if (typeof body.genericWebhookUrl === "string") patch.genericWebhookUrl = body.genericWebhookUrl.trim() || undefined;
        if (typeof body.githubWebhookSecret === "string" && body.githubWebhookSecret.trim()) {
          patch.githubWebhookSecret = body.githubWebhookSecret.trim();
        }
        this.runtime.updateNotificationConfig(patch);
        sendJson(res, 200, { ok: true, config: this.runtime.notifier.getConfigSummary() });
        return;
      }

      if (method === "POST" && path === "/notifications/test") {
        const result = await this.runtime.notifier.send({
          level: "info",
          title: "Kovra 通知连通性测试",
          body: `来自 ${this.runtime.repoPath} 的测试消息，主动触达通道已正常工作！`,
        });
        sendJson(res, 200, result);
        return;
      }

      // === Drivers ===
      if (method === "GET" && path === "/drivers") {
        const health = await this.runtime.router.probeAll();
        sendJson(res, 200, { drivers: health });
        return;
      }

      const clearCdMatch = /^\/drivers\/([^/]+)\/clear-cooldown$/.exec(path);
      if (method === "POST" && clearCdMatch) {
        const driverId = decodeURIComponent(clearCdMatch[1]);
        this.runtime.ledger.clearDriverCooldown(driverId);
        sendJson(res, 200, { ok: true, driverId });
        return;
      }

      // === SSE Stream ===
      if (method === "GET" && path === "/events/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        this.sseClients.add(res);
        for (const evt of this.runtime.bus.getRecent(40)) {
          res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        }
        req.on("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }

      // === Task DAGs (Multi-Task Dependency Graphs & Sub-branch Integration) ===
      if (method === "POST" && path === "/dags") {
        const body = await readJsonBody(req);
        if (typeof body.goal !== "string" || !body.goal.trim()) {
          sendJson(res, 400, { error: "Field 'goal' is required" });
          return;
        }
        if (!Array.isArray(body.nodes) || body.nodes.length === 0) {
          sendJson(res, 400, { error: "Field 'nodes' must be a non-empty array" });
          return;
        }
        const nodes = body.nodes.map((n) => {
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
        const dag = await this.runtime.orchestrator.createTaskDag({
          repoPath: typeof body.repoPath === "string" ? body.repoPath : this.runtime.repoPath,
          goal: body.goal.trim(),
          verifyCommand: typeof body.verifyCommand === "string" ? body.verifyCommand : undefined,
          acceptanceCriteria: Array.isArray(body.acceptanceCriteria)
            ? body.acceptanceCriteria.map(String)
            : [],
          baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
          maxParallel: typeof body.maxParallel === "number" ? body.maxParallel : 2,
          nodes,
        });
        if (body.autoRun === true) {
          void this.runtime.orchestrator.runTaskDag(dag.parentTask.id).catch(() => {});
        }
        sendJson(res, 201, { dag });
        return;
      }

      const dagGetMatch = /^\/dags\/([^/]+)$/.exec(path);
      if (method === "GET" && dagGetMatch) {
        const parentTaskId = decodeURIComponent(dagGetMatch[1]);
        const dag = this.runtime.orchestrator.getDagSnapshot(parentTaskId);
        sendJson(res, 200, { dag });
        return;
      }

      const dagRunMatch = /^\/dags\/([^/]+)\/run$/.exec(path);
      if (method === "POST" && dagRunMatch) {
        const parentTaskId = decodeURIComponent(dagRunMatch[1]);
        const body = await readJsonBody(req);
        if (body.async === true) {
          void this.runtime.orchestrator.runTaskDag(parentTaskId).catch(() => {});
          sendJson(res, 202, { accepted: true, parentTaskId });
          return;
        }
        const result = await this.runtime.orchestrator.runTaskDag(parentTaskId);
        sendJson(res, 200, { result });
        return;
      }

      // === Workspaces (Workspace v2 Workbench API) ===
      if (method === "GET" && path === "/workspaces") {
        sendJson(res, 200, this.runtime.orchestrator.listWorkspaces(this.runtime.repoPath));
        return;
      }

      if (method === "POST" && path === "/workspaces/revert-local") {
        const body = await readJsonBody(req);
        if (typeof body.checkpointRef !== "string" || !body.checkpointRef.trim()) {
          sendJson(res, 400, { error: "Field 'checkpointRef' is required" });
          return;
        }
        const reverted = await this.runtime.orchestrator.revertLocalApply(
          this.runtime.repoPath,
          body.checkpointRef.trim(),
        );
        if (!reverted.ok) {
          sendJson(res, 409, reverted);
          return;
        }
        sendJson(res, 200, reverted);
        return;
      }

      // === Tasks ===
      if (method === "GET" && path === "/tasks") {
        const tasks = this.runtime.ledger.listTasks(50);
        sendJson(res, 200, { tasks, activeWorkers: this.runtime.brain.getActiveWorkers() });
        return;
      }

      if (method === "POST" && path === "/tasks") {
        const body = await readJsonBody(req);
        if (typeof body.goal !== "string" || !body.goal.trim()) {
          sendJson(res, 400, { error: "Field 'goal' is required" });
          return;
        }
        const workspaceMode =
          body.workspaceMode === "local-readonly" ||
          body.workspaceMode === "local-inplace" ||
          body.workspaceMode === "isolated"
            ? body.workspaceMode
            : undefined;
        const explicitProject =
          typeof body.projectId === "string" && body.projectId.trim()
            ? this.runtime.ledger.getProject(body.projectId.trim())
            : undefined;
        const taskRepoPath = explicitProject?.repoPath ?? (typeof body.repoPath === "string" ? body.repoPath : this.runtime.repoPath);
        const task = await this.runtime.orchestrator.createTask({
          repoPath: taskRepoPath,
          projectId: explicitProject?.id,
          originSessionId: typeof body.originSessionId === "string" ? body.originSessionId : undefined,
          goal: body.goal.trim(),
          workspaceMode,
          detachedHead: body.detachedHead === true || body.detached === true,
          reuseWorkspaceFromTaskId:
            typeof body.reuseWorkspaceFromTaskId === "string" && body.reuseWorkspaceFromTaskId.trim()
              ? body.reuseWorkspaceFromTaskId.trim()
              : undefined,
          acceptanceCriteria: Array.isArray(body.acceptanceCriteria)
            ? body.acceptanceCriteria.map(String)
            : [],
          verifyCommand: typeof body.verifyCommand === "string" ? body.verifyCommand : undefined,
          baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : undefined,
        });
        if (body.autoRun === true) {
          void this.runtime.orchestrator
            .runTask(task.id, {
              driverId: typeof body.driverId === "string" && body.driverId ? body.driverId : undefined,
              role: (typeof body.role === "string" ? body.role : undefined) as AgentRole | undefined,
            })
            .catch(() => {});
        }
        sendJson(res, 201, { task });
        return;
      }

      if (method === "POST" && path === "/tasks/cancel-all") {
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" ? body.reason : "Emergency stop from Web UI";
        const cancelledIds = await this.runtime.orchestrator.cancelAll(reason);
        for (const taskId of cancelledIds) {
          if (this.runtime.ledger.getTask(taskId)?.status === "CANCELLED") this.runtime.brain.markWorkerStopped(taskId);
        }
        sendJson(res, 200, { ok: true, cancelledIds });
        return;
      }

      const cancelMatch = /^\/tasks\/([^/]+)\/cancel$/.exec(path);
      if (method === "POST" && cancelMatch) {
        const taskId = decodeURIComponent(cancelMatch[1]);
        const body = await readJsonBody(req);
        const reason = typeof body.reason === "string" ? body.reason : "Cancelled by user";
        const task = await this.runtime.orchestrator.cancelTask(taskId, reason);
        if (task.status === "CANCELLED") this.runtime.brain.markWorkerStopped(taskId);
        sendJson(res, 200, { ok: true, task });
        return;
      }

      const cleanupMatch = /^\/tasks\/([^/]+)\/cleanup$/.exec(path);
      if (method === "POST" && cleanupMatch) {
        const taskId = decodeURIComponent(cleanupMatch[1]);
        const task = this.runtime.ledger.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: `Task not found: ${taskId}` });
          return;
        }
        if (
          this.runtime.orchestrator.getActiveTaskIds().includes(taskId) ||
          task.status === "STOPPING" ||
          task.status === "RUNNING" ||
          task.status === "VERIFYING" ||
          task.status === "HANDING_OFF" ||
          task.status === "INTEGRATING"
        ) {
          sendJson(res, 409, { error: `Cannot clean up active task ${taskId}; stop it first.` });
          return;
        }
        if (task.worktreePath) {
          await this.runtime.orchestrator.mutateTaskWorkspace(taskId, async () => {
            await this.runtime.workspace.removeWorktree(task.repoPath, task.worktreePath, task.branchName);
            this.runtime.ledger.updateTaskState(taskId, {
              worktreePath: "",
              workspacePort: null,
            });
          });
        }
        sendJson(res, 200, { ok: true, taskId, removedWorktree: task.worktreePath, removedBranch: task.branchName });
        return;
      }

      const applyLocalMatch = /^\/tasks\/([^/]+)\/apply-local$/.exec(path);
      if (method === "POST" && applyLocalMatch) {
        const taskId = decodeURIComponent(applyLocalMatch[1]);
        const { result, task } = await this.runtime.orchestrator.applyTaskToLocal(taskId);
        if (!result.ok) {
          sendJson(res, 409, { ok: false, result, task, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, result, task });
        return;
      }

      const createBranchMatch = /^\/tasks\/([^/]+)\/create-branch$/.exec(path);
      if (method === "POST" && createBranchMatch) {
        const taskId = decodeURIComponent(createBranchMatch[1]);
        const body = await readJsonBody(req);
        const branchName = typeof body.branchName === "string" ? body.branchName : undefined;
        const { result, task } = await this.runtime.orchestrator.promoteTaskBranch(taskId, branchName);
        if (!result.ok) {
          sendJson(res, 409, { ok: false, result, task, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, result, task });
        return;
      }

      const resumeMatch = /^\/tasks\/([^/]+)\/resume$/.exec(path);
      if (method === "POST" && resumeMatch) {
        const taskId = decodeURIComponent(resumeMatch[1]);
        const body = await readJsonBody(req);
        const existing = this.runtime.ledger.getTask(taskId);
        if (!existing) {
          sendJson(res, 404, { error: `Task not found: ${taskId}` });
          return;
        }
        if (existing.status === "DONE") {
          sendJson(res, 409, { error: `Task ${taskId} is already DONE and cannot be resumed.` });
          return;
        }
        const activeTaskIds = this.runtime.orchestrator.getActiveTaskIds();
        if (existing.status === "STOPPING") {
          const isLive = activeTaskIds.includes(taskId);
          if (isLive || body.forceRecoverStopping !== true) {
            sendJson(res, 409, {
              error: isLive
                ? `Task ${taskId} is actively stopping; wait for exit confirmation before resuming.`
                : `Task ${taskId} is in STOPPING without a live handle; pass forceRecoverStopping=true to explicitly recover and resume.`,
            });
            return;
          }
          this.runtime.ledger.recoverOrphanedStoppingTask(
            taskId,
            "Explicitly recovered orphaned STOPPING task before resume",
          );
        }

        const children = this.runtime.ledger.listChildTasks(taskId);
        if (children.length > 0) {
          if (body.forceRecoverStopping === true) {
            for (const child of children) {
              if (child.status === "STOPPING" && !activeTaskIds.includes(child.id)) {
                this.runtime.ledger.recoverOrphanedStoppingTask(
                  child.id,
                  "Explicitly recovered orphaned STOPPING DAG child before parent resume",
                );
              }
            }
          }
          if (body.async === true) {
            if (this.runtime.orchestrator.dag.isDagActive(taskId)) {
              sendJson(res, 409, { error: `DAG ${taskId} is already running.` });
              return;
            }
            this.runtime.orchestrator.assertTaskAvailable(taskId);
            void this.runtime.orchestrator.runTaskDag(taskId).catch(() => {});
            sendJson(res, 202, { ok: true, taskId, resumed: "dag", async: true });
            return;
          }
          const dagResult = await this.runtime.orchestrator.runTaskDag(taskId);
          sendJson(res, 200, { ok: dagResult.ok, taskId, resumed: "dag", result: dagResult });
          return;
        }

        const driverId = typeof body.driverId === "string" && body.driverId ? body.driverId : undefined;
        const role = (typeof body.role === "string" ? body.role : undefined) as AgentRole | undefined;
        const instruction =
          typeof body.instruction === "string" && body.instruction.trim()
            ? body.instruction.trim()
            : "Resume the interrupted task from the current workspace state and ledger history.";
        if (body.async === true) {
          this.runtime.orchestrator.assertTaskAvailable(taskId);
          void this.runtime.orchestrator
            .dispatch(taskId, { driverId, role, instruction })
            .catch(() => {});
          sendJson(res, 202, { ok: true, taskId, resumed: "task", async: true });
          return;
        }
        const task = await this.runtime.orchestrator.dispatch(taskId, { driverId, role, instruction });
        sendJson(res, 200, { ok: true, taskId, resumed: "task", task });
        return;
      }

      const mergeMatch = /^\/tasks\/([^/]+)\/merge$/.exec(path);
      if (method === "POST" && mergeMatch) {
        const taskId = decodeURIComponent(mergeMatch[1]);
        const body = await readJsonBody(req);
        const { result, task } = await this.runtime.orchestrator.mergeTask(taskId, {
          commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
          cleanupAfterMerge: body.cleanupAfterMerge !== false,
          force: body.force === true,
        });
        if (!result.ok) {
          sendJson(res, 409, { ok: false, result, task, error: result.error });
          return;
        }
        sendJson(res, 200, { ok: true, result, task });
        return;
      }

      const taskMatch = /^\/tasks\/([^/]+)$/.exec(path);
      if (method === "GET" && taskMatch) {
        const task = this.runtime.ledger.getTask(decodeURIComponent(taskMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        sendJson(res, 200, { task });
        return;
      }

      const runDiffMatch = /^\/tasks\/([^/]+)\/runs\/([^/]+)\/diff$/.exec(path);
      if (method === "GET" && runDiffMatch) {
        const taskId = decodeURIComponent(runDiffMatch[1]);
        const runId = decodeURIComponent(runDiffMatch[2]);
        const diff = await this.runtime.orchestrator.getRunDiff(taskId, runId);
        sendJson(res, 200, { taskId, runId, diff });
        return;
      }

      const rollbackMatch = /^\/tasks\/([^/]+)\/rollback$/.exec(path);
      if (method === "POST" && rollbackMatch) {
        const taskId = decodeURIComponent(rollbackMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.targetRunId !== "string" || !body.targetRunId.trim()) {
          sendJson(res, 400, { error: "Field 'targetRunId' is required" });
          return;
        }
        const resObj = await this.runtime.orchestrator.rollbackToRun(taskId, body.targetRunId.trim(), {
          mode: body.mode === "before" ? "before" : "after",
          reason: typeof body.reason === "string" ? body.reason : undefined,
          recordDeadEnd: body.recordDeadEnd !== false,
        });
        sendJson(res, 200, { ok: true, ...resObj });
        return;
      }

      const fileMatch = /^\/tasks\/([^/]+)\/file$/.exec(path);
      if (method === "GET" && fileMatch) {
        const task = this.runtime.ledger.getTask(decodeURIComponent(fileMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        const rel = (url.searchParams.get("path") ?? "").trim().replace(/^[/\\]+/, "");
        if (!rel || rel.includes("..")) {
          sendJson(res, 400, { error: "Invalid file path" });
          return;
        }
        const rootDir = resolve(task.worktreePath || task.repoPath);
        const absFile = resolve(rootDir, rel);
        const rootPrefix = rootDir.endsWith("\\") || rootDir.endsWith("/") ? rootDir : `${rootDir}${process.platform === "win32" ? "\\" : "/"}`;
        if (absFile !== rootDir && !absFile.toLowerCase().startsWith(rootPrefix.toLowerCase())) {
          sendJson(res, 403, { error: "Path escapes task workspace" });
          return;
        }
        if (!existsSync(absFile)) {
          sendJson(res, 404, { error: `File not found in workspace: ${rel}` });
          return;
        }
        const ext = extname(absFile).toLowerCase();
        const mimeMap: Record<string, string> = {
          ".svg": "image/svg+xml; charset=utf-8",
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".gif": "image/gif",
          ".md": "text/markdown; charset=utf-8",
          ".json": "application/json; charset=utf-8",
          ".html": "text/html; charset=utf-8",
          ".css": "text/css; charset=utf-8",
          ".js": "text/javascript; charset=utf-8",
          ".mjs": "text/javascript; charset=utf-8",
          ".ts": "text/plain; charset=utf-8",
        };
        const contentType = mimeMap[ext] ?? "text/plain; charset=utf-8";
        const buf = readFileSync(absFile);
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
        });
        res.end(buf);
        return;
      }

      const diffMatch = /^\/tasks\/([^/]+)\/diff$/.exec(path);
      if (method === "GET" && diffMatch) {
        const task = this.runtime.ledger.getTask(decodeURIComponent(diffMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: "Task not found" });
          return;
        }
        if (!task.worktreePath) {
          sendJson(res, 200, {
            taskId: task.id,
            snapshot: null,
            reason: "Worktree not yet provisioned (waiting on upstream DAG dependencies)",
          });
          return;
        }
        const snapshot = await this.runtime.workspace.captureSnapshot(
          task.worktreePath,
          task.branchName,
        );
        sendJson(res, 200, { taskId: task.id, snapshot });
        return;
      }

      const runMatch = /^\/tasks\/([^/]+)\/run$/.exec(path);
      if (method === "POST" && runMatch) {
        const taskId = decodeURIComponent(runMatch[1]);
        const body = await readJsonBody(req);
        this.runtime.orchestrator.assertTaskAvailable(taskId);
        if (body.async === true) {
          void this.runtime.orchestrator
            .runTask(taskId, {
              driverId: typeof body.driverId === "string" ? body.driverId : undefined,
            })
            .catch(() => {});
          sendJson(res, 202, { accepted: true, taskId });
          return;
        }
        const task = await this.runtime.orchestrator.runTask(taskId, {
          driverId: typeof body.driverId === "string" ? body.driverId : undefined,
        });
        sendJson(res, 200, { task });
        return;
      }

      const dispatchMatch = /^\/tasks\/([^/]+)\/dispatch$/.exec(path);
      if (method === "POST" && dispatchMatch) {
        const taskId = decodeURIComponent(dispatchMatch[1]);
        const body = await readJsonBody(req);
        this.runtime.orchestrator.assertTaskAvailable(taskId);
        const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
        if (!instruction) {
          sendJson(res, 400, { error: "Field 'instruction' is required" });
          return;
        }
        const dispatchOpts = {
          driverId: typeof body.driverId === "string" && body.driverId ? body.driverId : undefined,
          role: (typeof body.role === "string" ? body.role : "implement") as AgentRole,
          instruction,
        };
        if (body.async === true) {
          void this.runtime.orchestrator.dispatch(taskId, dispatchOpts).catch(() => {});
          sendJson(res, 202, { accepted: true, taskId });
          return;
        }
        const task = await this.runtime.orchestrator.dispatch(taskId, dispatchOpts);
        sendJson(res, 200, { task });
        return;
      }

      const handoffMatch = /^\/tasks\/([^/]+)\/handoff$/.exec(path);
      if (method === "POST" && handoffMatch) {
        const taskId = decodeURIComponent(handoffMatch[1]);
        const body = await readJsonBody(req);
        this.runtime.orchestrator.assertHandoffAvailable(taskId);
        if (body.async === true) {
          void this.runtime.orchestrator
            .handoffTask(taskId, {
              toDriver: typeof body.toDriver === "string" && body.toDriver ? body.toDriver : undefined,
              nextStepInstruction:
                typeof body.nextStepInstruction === "string" ? body.nextStepInstruction : undefined,
              resumeImmediately: body.resumeImmediately !== false,
            })
            .catch(() => {});
          sendJson(res, 202, { accepted: true, taskId });
          return;
        }
        const result = await this.runtime.orchestrator.handoffTask(taskId, {
          toDriver: typeof body.toDriver === "string" && body.toDriver ? body.toDriver : undefined,
          nextStepInstruction:
            typeof body.nextStepInstruction === "string" ? body.nextStepInstruction : undefined,
          resumeImmediately: body.resumeImmediately !== false,
        });
        sendJson(res, 200, result);
        return;
      }

      const verifyMatch = /^\/tasks\/([^/]+)\/verify$/.exec(path);
      if (method === "POST" && verifyMatch) {
        const taskId = decodeURIComponent(verifyMatch[1]);
        const body = await readJsonBody(req);
        const result = await this.runtime.orchestrator.verify(
          taskId,
          typeof body.command === "string" && body.command ? body.command : undefined,
        );
        sendJson(res, 200, { result });
        return;
      }

      const reviewMatch = /^\/tasks\/([^/]+)\/review$/.exec(path);
      if (method === "POST" && reviewMatch) {
        const taskId = decodeURIComponent(reviewMatch[1]);
        const body = await readJsonBody(req);
        const task = await this.runtime.orchestrator.runCrossReview(taskId, {
          reviewerDriver: typeof body.reviewerDriver === "string" ? body.reviewerDriver : undefined,
          maxRounds: typeof body.maxRounds === "number" ? body.maxRounds : 2,
        });
        sendJson(res, 200, { task });
        return;
      }

      const consultMatch = /^\/tasks\/([^/]+)\/consult$/.exec(path);
      if (method === "POST" && consultMatch) {
        const taskId = decodeURIComponent(consultMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.question !== "string" || !body.question.trim()) {
          sendJson(res, 400, { error: "Field 'question' is required" });
          return;
        }
        const consultation = await this.runtime.orchestrator.consult(taskId, {
          driverId: typeof body.driverId === "string" && body.driverId ? body.driverId : undefined,
          question: body.question.trim(),
          includeDiff: body.includeDiff !== false,
        });
        sendJson(res, 200, { consultation });
        return;
      }

      const autoMatch = /^\/tasks\/([^/]+)\/auto$/.exec(path);
      if (method === "POST" && autoMatch) {
        const taskId = decodeURIComponent(autoMatch[1]);
        const body = await readJsonBody(req);
        const result = await this.runtime.superRouter.runAutonomous(taskId, {
          routerDriverId: typeof body.routerDriverId === "string" ? body.routerDriverId : undefined,
          maxSteps: typeof body.maxSteps === "number" ? body.maxSteps : 8,
        });
        sendJson(res, 200, result);
        return;
      }

      const resolveEscMatch = /^\/tasks\/([^/]+)\/escalations\/resolve$/.exec(path);
      if (method === "POST" && resolveEscMatch) {
        const taskId = decodeURIComponent(resolveEscMatch[1]);
        const body = await readJsonBody(req);
        if (typeof body.answer !== "string" || !body.answer.trim()) {
          sendJson(res, 400, { error: "Field 'answer' is required" });
          return;
        }
        const escalation = this.runtime.orchestrator.resolveEscalation(
          taskId,
          body.answer.trim(),
          typeof body.escalationId === "string" ? body.escalationId : undefined,
        );
        if (body.notifyBrain !== false) {
          this.runtime.brain.enqueueExternalEvent(
            "human.escalation_resolved",
            `Human resolved escalation on task ${taskId} ("${escalation.question}") with answer: "${escalation.answer}". Resume or dispatch next step as appropriate.`,
          );
        }
        sendJson(res, 200, { escalation });
        return;
      }

      const eventsMatch = /^\/tasks\/([^/]+)\/events$/.exec(path);
      if (method === "GET" && eventsMatch) {
        const taskId = decodeURIComponent(eventsMatch[1]);
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const events = this.runtime.ledger.getTaskEvents(taskId, Number.isFinite(limit) ? limit : 100);
        sendJson(res, 200, { events });
        return;
      }

      if (method === "GET" && path === "/memory") {
        const repoPath = url.searchParams.get("repoPath") ?? this.runtime.repoPath;
        const includeAllRepos = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        const pinnedOnly = url.searchParams.get("pinned") === "1" || url.searchParams.get("pinned") === "true";
        const limit = Number(url.searchParams.get("limit") ?? 100);
        const entries = this.runtime.ledger.listMemory(
          repoPath,
          Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 100,
          { pinnedOnly, includeAllRepos },
        );
        const stats = this.runtime.ledger.getMemoryStats(includeAllRepos ? undefined : repoPath);
        sendJson(res, 200, { entries, stats });
        return;
      }

      if (method === "GET" && path === "/memory/recall") {
        const q = (url.searchParams.get("q") ?? "").trim();
        const repoPath = url.searchParams.get("repoPath") ?? this.runtime.repoPath;
        const scopeParam = url.searchParams.get("scope");
        const scope =
          scopeParam === "repo" || scopeParam === "global" || scopeParam === "all" ? scopeParam : "all";
        const typesParam = url.searchParams.get("types");
        const validTypes = new Set<RecallSourceType>(["memory", "decision", "dead_end", "task", "conversation"]);
        const types = typesParam
          ? (typesParam
              .split(",")
              .map((s) => s.trim())
              .filter((t) => validTypes.has(t as RecallSourceType)) as RecallSourceType[])
          : undefined;
        const limit = Number(url.searchParams.get("limit") ?? 12);
        const recordUsage = url.searchParams.get("recordUsage") === "1" || url.searchParams.get("recordUsage") === "true";
        const hits = q
          ? this.runtime.ledger.recallMemory({
              query: q,
              repoPath,
              scope,
              types: types && types.length > 0 ? types : undefined,
              limit: Number.isFinite(limit) ? limit : 12,
              recordUsage,
            })
          : [];
        const stats = this.runtime.ledger.getMemoryStats(repoPath);
        sendJson(res, 200, { query: q, hits, stats });
        return;
      }

      if (method === "POST" && path === "/memory") {
        const body = await readJsonBody(req);
        if (typeof body.key !== "string" || !body.key.trim() || typeof body.content !== "string") {
          sendJson(res, 400, { error: "Fields 'key' and 'content' are required" });
          return;
        }
        const now = Date.now();
        const saved = this.runtime.ledger.upsertMemory({
          id: `mem_${randomUUID().slice(0, 8)}`,
          repoPath: typeof body.repoPath === "string" && body.repoPath.trim() ? body.repoPath.trim() : this.runtime.repoPath,
          scope: (body.scope === "global" ? "global" : "repo") as "repo" | "global",
          key: body.key.trim(),
          content: body.content,
          tags: Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : [],
          pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
          authorDriver: typeof body.authorDriver === "string" ? body.authorDriver : "human",
          createdAt: now,
          updatedAt: now,
        });
        sendJson(res, 201, { entry: saved });
        return;
      }

      const memPatchMatch = /^\/memory\/([^/]+)$/.exec(path);
      if (method === "PATCH" && memPatchMatch) {
        const id = decodeURIComponent(memPatchMatch[1]);
        const body = await readJsonBody(req);
        const updated = this.runtime.ledger.updateMemory(id, {
          key: typeof body.key === "string" ? body.key : undefined,
          content: typeof body.content === "string" ? body.content : undefined,
          scope: body.scope === "global" || body.scope === "repo" ? body.scope : undefined,
          tags: Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : undefined,
          pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
        });
        if (!updated) {
          sendJson(res, 404, { error: `Memory not found: ${id}` });
          return;
        }
        sendJson(res, 200, { entry: updated });
        return;
      }

      const memDelMatch = /^\/memory\/([^/]+)$/.exec(path);
      if (method === "DELETE" && memDelMatch) {
        const id = decodeURIComponent(memDelMatch[1]);
        const deleted = this.runtime.ledger.deleteMemory(id);
        if (!deleted) {
          sendJson(res, 404, { error: `Memory not found: ${id}` });
          return;
        }
        sendJson(res, 200, { ok: true, id });
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${path}` });
    } catch (err) {
      if (err instanceof DriverSelectionError) {
        sendJson(res, err.statusCode, { error: err.message, code: err.code,
          taskId: err.taskId, driverId: err.driverId });
        return;
      }
      if (err instanceof HttpBadRequestError || err instanceof DagValidationError) {
        sendJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof TaskBusyError || (err instanceof Error && err.name === "ExecutionCancelledError")) {
        sendJson(res, 409, { error: err.message });
        return;
      }
      if (err instanceof HookBlockedError) {
        sendJson(res, 409, { error: err.message, hookName: err.hookName, stage: err.stage });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (
        /^Task not found\b/i.test(message) ||
        /^Run not found\b/i.test(message) ||
        /^DAG parent task not found\b/i.test(message) ||
        /^Trigger not found\b/i.test(message) ||
        /^No open escalation found\b/i.test(message)
      ) {
        sendJson(res, 404, { error: message });
        return;
      }
      if (/^Invalid GitHub webhook signature\b/i.test(message)) {
        sendJson(res, 401, { error: message });
        return;
      }
      if (
        /^Cannot merge active task\b/i.test(message) ||
        /^Cannot merge DAG parent\b/i.test(message) ||
        /^Cannot rollback active task\b/i.test(message) ||
        /^Merge blocked by verification gate\b/i.test(message)
      ) {
        sendJson(res, 409, { error: message });
        return;
      }
      if (
        /^Unknown driver\b/i.test(message) ||
        /^No verification command\b/i.test(message) ||
        /^No (after|before) checkpoint ref\b/i.test(message) ||
        /^Trigger kind\b/i.test(message)
      ) {
        sendJson(res, 400, { error: message });
        return;
      }
      if (/^No available agent drivers\b/i.test(message)) {
        sendJson(res, 503, { error: message });
        return;
      }
      sendJson(res, 500, { error: message });
    }
  }
}

class HttpBadRequestError extends Error {}

function serveStaticFile(res: ServerResponse, filePath: string, contentType: string): void {
  if (!existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(`Asset not found: ${filePath}`);
    return;
  }
  const content = readFileSync(filePath, "utf8");
  res.writeHead(200, { "Content-Type": contentType });
  res.end(content);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data, null, 2));
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpBadRequestError("Request body must be a JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpBadRequestError) throw err;
    throw new HttpBadRequestError(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`);
  }
}
