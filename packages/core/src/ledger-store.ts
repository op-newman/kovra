import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  initLedgerSchema,
  type BrainMessageRow,
  type BrainSessionRow,
  type ConsultationRow,
  type CooldownRow,
  type DaemonLeaseRow,
  type DeadEndRow,
  type DecisionRow,
  type EscalationRow,
  type EventRow,
  type HandoffRow,
  type ProjectRow,
  type RunRow,
  type TaskRow,
  type TriggerRow,
} from "./ledger-schema.ts";
import { MemoryRecallStore } from "./memory-recall-store.ts";
import type {
  BrainMessageRecord,
  BrainSessionRecord,
  ConsultationRecord,
  DeadEndEntry,
  DriverCooldown,
  EscalationEntry,
  HandoffPack,
  MemoryEntry,
  MemoryStats,
  ProjectRecord,
  ProjectWorkspacePolicy,
  RecallHit,
  RecallSearchOptions,
  RoutingPolicy,
  RunRecord,
  StoredEvent,
  TaskBudget,
  TaskDecision,
  TaskFailure,
  TaskLedger,
  TaskStatus,
  TriggerRecord,
} from "./types.ts";

export { extractRecallTokens, MemoryRecallStore } from "./memory-recall-store.ts";

export interface DaemonLeaseRecord {
  leaseKey: string;
  ownerId: string;
  pid: number;
  host: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export interface DaemonLeaseAcquireResult {
  acquired: boolean;
  lease: DaemonLeaseRecord;
  replacedDeadOwner?: DaemonLeaseRecord;
  replacedOwnerReason?: "dead_local_pid" | "expired";
  conflict?: DaemonLeaseRecord;
}

export class DaemonLeaseConflictError extends Error {
  readonly lease: DaemonLeaseRecord;
  constructor(lease: DaemonLeaseRecord) {
    super(
      `Another Kovra daemon instance already holds active lease '${lease.leaseKey}' (owner=${lease.ownerId}, pid=${lease.pid}, host=${lease.host}, expiresAt=${new Date(lease.expiresAt).toISOString()}).`,
    );
    this.name = "DaemonLeaseConflictError";
    this.lease = lease;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

function mapDaemonLeaseRow(row: DaemonLeaseRow): DaemonLeaseRecord {
  return {
    leaseKey: row.lease_key,
    ownerId: row.owner_id,
    pid: row.pid,
    host: row.host,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

export class LedgerStore {
  private readonly db: DatabaseSync;
  private readonly recall: MemoryRecallStore;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.recall = new MemoryRecallStore(this.db, {
      getBrainMeta: (key) => this.getBrainMeta(key),
      setBrainMeta: (key, value) => this.setBrainMeta(key, value),
      getProject: (id) => this.getProject(id),
      listBrainSessions: (limit) => this.listBrainSessions(limit),
    });
    initLedgerSchema(this.db);
    this.ensureDefaultBrainSession();
    this.recall.ensureRecallFts();
  }

  close(): void {
    this.db.close();
  }

  createTask(
    task: Omit<
      TaskLedger,
      "decisions" | "deadEnds" | "handoffHistory" | "runs" | "escalations" | "consultations"
    >,
  ): TaskLedger {
    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        id, repo_path, worktree_path, branch_name, workspace_mode, workspace_port, detached_head,
        goal, acceptance_criteria_json,
        verify_command, status, active_run_id, active_driver_id,
        parent_task_id, dag_key, depends_on_json, origin_session_id, project_id,
        preferred_driver_id, preferred_role,
        max_parallel, integrated_at, integration_commit,
        routing_policy_json, budget_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      task.id,
      task.repoPath,
      task.worktreePath,
      task.branchName,
      task.workspaceMode ?? null,
      task.workspacePort ?? null,
      task.detachedHead === undefined ? null : task.detachedHead ? 1 : 0,
      task.goal,
      JSON.stringify(task.acceptanceCriteria),
      task.verifyCommand ?? null,
      task.status,
      task.activeRunId ?? null,
      task.activeDriverId ?? null,
      task.parentTaskId ?? null,
      task.dagKey ?? null,
      JSON.stringify(task.dependsOn ?? []),
      task.originSessionId ?? null,
      task.projectId ?? null,
      task.preferredDriverId ?? null,
      task.preferredRole ?? null,
      task.maxParallel ?? null,
      task.integratedAt ?? null,
      task.integrationCommit ?? null,
      JSON.stringify(task.routingPolicy),
      JSON.stringify(task.budget),
      task.createdAt,
      task.updatedAt,
    );
    const created: TaskLedger = {
      ...task,
      dependsOn: task.dependsOn ?? [],
      decisions: [],
      deadEnds: [],
      handoffHistory: [],
      runs: [],
      escalations: [],
      consultations: [],
    };
    this.recall.syncTask(created.id);
    return created;
  }

  getTask(taskId: string): TaskLedger | undefined {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskRow | undefined;
    if (!row) return undefined;
    return this.hydrateTask(row);
  }

  listTasks(limit = 50): TaskLedger[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as TaskRow[];
    return rows.map((row) => this.hydrateTask(row));
  }

  listChildTasks(parentTaskId: string): TaskLedger[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC")
      .all(parentTaskId) as unknown as TaskRow[];
    return rows.map((row) => this.hydrateTask(row));
  }

  updateTaskState(
    taskId: string,
    patch: {
      status?: TaskStatus;
      activeRunId?: string | null;
      activeDriverId?: string | null;
      worktreePath?: string;
      branchName?: string;
      workspaceMode?: TaskLedger["workspaceMode"];
      workspacePort?: number | null;
      detachedHead?: boolean | null;
      integratedAt?: number | null;
      integrationCommit?: string | null;
      budget?: TaskBudget;
      routingPolicy?: RoutingPolicy;
    },
  ): void {
    const current = this.getTask(taskId);
    if (!current) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const nextStatus = patch.status ?? current.status;
    const nextActiveRun =
      patch.activeRunId === undefined ? current.activeRunId ?? null : patch.activeRunId;
    const nextActiveDriver =
      patch.activeDriverId === undefined ? current.activeDriverId ?? null : patch.activeDriverId;
    const nextWorktree = patch.worktreePath ?? current.worktreePath;
    const nextBranch = patch.branchName ?? current.branchName;
    const nextWorkspaceMode =
      patch.workspaceMode === undefined ? current.workspaceMode ?? null : patch.workspaceMode;
    const nextWorkspacePort =
      patch.workspacePort === undefined ? current.workspacePort ?? null : patch.workspacePort;
    const nextDetachedHead =
      patch.detachedHead === undefined
        ? current.detachedHead === undefined
          ? null
          : current.detachedHead
            ? 1
            : 0
        : patch.detachedHead === null
          ? null
          : patch.detachedHead
            ? 1
            : 0;
    const nextIntegratedAt =
      patch.integratedAt === undefined ? current.integratedAt ?? null : patch.integratedAt;
    const nextIntegrationCommit =
      patch.integrationCommit === undefined
        ? current.integrationCommit ?? null
        : patch.integrationCommit;
    const nextBudget = patch.budget ?? current.budget;
    const nextPolicy = patch.routingPolicy ?? current.routingPolicy;

    this.db
      .prepare(`
        UPDATE tasks
        SET status = ?, active_run_id = ?, active_driver_id = ?,
            worktree_path = ?, branch_name = ?,
            workspace_mode = ?, workspace_port = ?, detached_head = ?,
            integrated_at = ?, integration_commit = ?,
            budget_json = ?, routing_policy_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        nextStatus,
        nextActiveRun,
        nextActiveDriver,
        nextWorktree,
        nextBranch,
        nextWorkspaceMode,
        nextWorkspacePort,
        nextDetachedHead,
        nextIntegratedAt,
        nextIntegrationCommit,
        JSON.stringify(nextBudget),
        JSON.stringify(nextPolicy),
        Date.now(),
        taskId,
      );
  }

  createRun(run: RunRecord): void {
    this.db
      .prepare(`
        INSERT INTO runs (
          id, task_id, driver_id, role, status, started_at, ended_at,
          summary, error_message, usage_json, handoff_in_id,
          base_checkpoint_ref, checkpoint_ref, checkpoint_tree_sha, verified_ok
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        run.id,
        run.taskId,
        run.driverId,
        run.role,
        run.status,
        run.startedAt,
        run.endedAt ?? null,
        run.summary ?? null,
        run.errorMessage ?? null,
        JSON.stringify(run.usage),
        run.handoffInId ?? null,
        run.baseCheckpointRef ?? null,
        run.checkpointRef ?? null,
        run.checkpointTreeSha ?? null,
        run.verifiedOk === undefined ? null : run.verifiedOk ? 1 : 0,
      );
  }

  getLatestDriverRun(driverId: string): RunRecord | undefined {
    const row = this.db.prepare(`
      SELECT * FROM runs WHERE driver_id = ?
      ORDER BY started_at DESC, rowid DESC LIMIT 1
    `).get(driverId) as RunRow | undefined;
    return row ? this.hydrateRun(row) : undefined;
  }

  updateRun(run: RunRecord): void {
    this.db
      .prepare(`
        UPDATE runs
        SET status = ?, ended_at = ?, summary = ?, error_message = ?, usage_json = ?,
            base_checkpoint_ref = ?, checkpoint_ref = ?, checkpoint_tree_sha = ?, verified_ok = ?
        WHERE id = ?
      `)
      .run(
        run.status,
        run.endedAt ?? null,
        run.summary ?? null,
        run.errorMessage ?? null,
        JSON.stringify(run.usage),
        run.baseCheckpointRef ?? null,
        run.checkpointRef ?? null,
        run.checkpointTreeSha ?? null,
        run.verifiedOk === undefined ? null : run.verifiedOk ? 1 : 0,
        run.id,
      );
    if (run.summary || run.errorMessage) {
      this.recall.syncTask(run.taskId);
    }
  }

  addDecision(decision: TaskDecision): void {
    this.db
      .prepare(`
        INSERT INTO decisions (id, task_id, run_id, author_driver, summary, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        decision.id,
        decision.taskId,
        decision.runId ?? null,
        decision.authorDriver,
        decision.summary,
        decision.createdAt,
      );
    this.recall.syncDecision(decision);
  }

  addDeadEnd(deadEnd: DeadEndEntry): void {
    this.db
      .prepare(`
        INSERT INTO dead_ends (id, task_id, run_id, driver, approach, reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        deadEnd.id,
        deadEnd.taskId,
        deadEnd.runId ?? null,
        deadEnd.driver,
        deadEnd.approach,
        deadEnd.reason,
        deadEnd.createdAt,
      );
    this.recall.syncDeadEnd(deadEnd);
  }

  saveHandoff(pack: HandoffPack): void {
    this.db
      .prepare(`
        INSERT INTO handoffs (id, task_id, from_driver, to_driver, reason, pack_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        pack.id,
        pack.taskId,
        pack.fromDriver,
        pack.toDriver ?? null,
        pack.reason,
        JSON.stringify(pack),
        pack.createdAt,
      );
  }

  updateHandoffTarget(handoffId: string, toDriver: string): void {
    const row = this.db
      .prepare("SELECT pack_json FROM handoffs WHERE id = ?")
      .get(handoffId) as { pack_json: string } | undefined;
    if (!row) return;
    const pack = JSON.parse(row.pack_json) as HandoffPack;
    pack.toDriver = toDriver;
    this.db
      .prepare("UPDATE handoffs SET to_driver = ?, pack_json = ? WHERE id = ?")
      .run(toDriver, JSON.stringify(pack), handoffId);
  }

  reconcileStaleRuns(
    reason = "Interrupted by previous daemon stop/restart",
    options: { includeStopping?: boolean; deadOwnerPid?: number } = {},
  ): string[] {
    const now = Date.now();
    const statuses = options.includeStopping
      ? "('RUNNING', 'VERIFYING', 'HANDING_OFF', 'INTEGRATING', 'STOPPING')"
      : "('RUNNING', 'VERIFYING', 'HANDING_OFF', 'INTEGRATING')";
    const staleTasks = this.db
      .prepare(`
        SELECT id, status FROM tasks
        WHERE status IN ${statuses}
      `)
      .all() as unknown as Array<{ id: string; status: string }>;

    const recoveredIds: string[] = [];
    for (const row of staleTasks) {
      this.db
        .prepare(`
          UPDATE runs
          SET status = 'INTERRUPTED', ended_at = ?, error_message = COALESCE(error_message, ?)
          WHERE task_id = ? AND status = 'RUNNING'
        `)
        .run(now, reason, row.id);

      this.db
        .prepare(`
          UPDATE tasks
          SET status = 'CANCELLED', active_run_id = NULL, active_driver_id = NULL, updated_at = ?
          WHERE id = ?
        `)
        .run(now, row.id);

      this.appendEvent({
        taskId: row.id,
        eventType: "task.recovered",
        payload: {
          reason,
          previousStatus: row.status,
          newStatus: "CANCELLED",
          ...(options.deadOwnerPid !== undefined ? { deadOwnerPid: options.deadOwnerPid } : {}),
        },
        createdAt: now,
      });
      recoveredIds.push(row.id);
    }

    // Also close any orphaned RUNNING run rows whose parent task already moved on.
    this.db
      .prepare(`
        UPDATE runs
        SET status = 'INTERRUPTED', ended_at = ?, error_message = COALESCE(error_message, ?)
        WHERE status = 'RUNNING'
      `)
      .run(now, reason);

    return recoveredIds;
  }

  recoverOrphanedStoppingTask(taskId: string, reason = "Recovered orphaned STOPPING task after daemon restart"): boolean {
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT id, status FROM tasks WHERE id = ?")
      .get(taskId) as { id: string; status: string } | undefined;
    if (!existing || existing.status !== "STOPPING") return false;
    this.db
      .prepare(`
        UPDATE runs
        SET status = 'INTERRUPTED', ended_at = COALESCE(ended_at, ?), error_message = COALESCE(error_message, ?)
        WHERE task_id = ? AND status = 'RUNNING'
      `)
      .run(now, reason, taskId);
    this.db
      .prepare(`
        UPDATE tasks
        SET status = 'CANCELLED', active_run_id = NULL, active_driver_id = NULL, updated_at = ?
        WHERE id = ? AND status = 'STOPPING'
      `)
      .run(now, taskId);
    this.appendEvent({
      taskId,
      eventType: "task.recovered",
      payload: { reason, previousStatus: "STOPPING", newStatus: "CANCELLED", manual: true },
      createdAt: now,
    });
    return true;
  }

  // === Cross-Process Daemon Lease ===

  getDaemonLease(leaseKey = "daemon:primary"): DaemonLeaseRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM daemon_leases WHERE lease_key = ?")
      .get(leaseKey) as unknown as DaemonLeaseRow | undefined;
    return row ? mapDaemonLeaseRow(row) : undefined;
  }

  acquireDaemonLease(input: {
    leaseKey?: string;
    ownerId: string;
    pid?: number;
    host?: string;
    ttlMs?: number;
    now?: number;
  }): DaemonLeaseAcquireResult {
    const leaseKey = input.leaseKey ?? "daemon:primary";
    const pid = input.pid ?? process.pid;
    const host = input.host ?? hostname();
    const ttlMs = Math.max(1000, Math.floor(input.ttlMs ?? 15_000));
    const now = input.now ?? Date.now();
    const expiresAt = now + ttlMs;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existingRow = this.db
        .prepare("SELECT * FROM daemon_leases WHERE lease_key = ?")
        .get(leaseKey) as unknown as DaemonLeaseRow | undefined;

      if (existingRow) {
        const existing = mapDaemonLeaseRow(existingRow);
        if (existing.ownerId === input.ownerId) {
          this.db
            .prepare(`
              UPDATE daemon_leases
              SET pid = ?, host = ?, heartbeat_at = ?, expires_at = ?
              WHERE lease_key = ?
            `)
            .run(pid, host, now, expiresAt, leaseKey);
          this.db.exec("COMMIT");
          return {
            acquired: true,
            lease: { ...existing, pid, host, heartbeatAt: now, expiresAt },
          };
        }

        const expired = existing.expiresAt <= now;
        const deadLocalOwner = existing.host === host && !isProcessAlive(existing.pid);
        if (!expired && !deadLocalOwner) {
          this.db.exec("ROLLBACK");
          return { acquired: false, lease: existing, conflict: existing };
        }

        this.db
          .prepare(`
            UPDATE daemon_leases
            SET owner_id = ?, pid = ?, host = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?
            WHERE lease_key = ?
          `)
          .run(input.ownerId, pid, host, now, now, expiresAt, leaseKey);
        this.db.exec("COMMIT");
        return {
          acquired: true,
          lease: { leaseKey, ownerId: input.ownerId, pid, host, acquiredAt: now, heartbeatAt: now, expiresAt },
          replacedDeadOwner: existing,
          replacedOwnerReason: deadLocalOwner ? "dead_local_pid" : "expired",
        };
      }

      this.db
        .prepare(`
          INSERT INTO daemon_leases (lease_key, owner_id, pid, host, acquired_at, heartbeat_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(leaseKey, input.ownerId, pid, host, now, now, expiresAt);
      this.db.exec("COMMIT");
      return {
        acquired: true,
        lease: { leaseKey, ownerId: input.ownerId, pid, host, acquiredAt: now, heartbeatAt: now, expiresAt },
      };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  renewDaemonLease(leaseKey: string, ownerId: string, ttlMs = 15_000, now = Date.now()): boolean {
    const expiresAt = now + Math.max(1000, Math.floor(ttlMs));
    const res = this.db
      .prepare(`
        UPDATE daemon_leases
        SET heartbeat_at = ?, expires_at = ?
        WHERE lease_key = ? AND owner_id = ?
      `)
      .run(now, expiresAt, leaseKey, ownerId);
    return Number(res.changes) > 0;
  }

  releaseDaemonLease(leaseKey: string, ownerId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM daemon_leases WHERE lease_key = ? AND owner_id = ?")
      .run(leaseKey, ownerId);
    return Number(res.changes) > 0;
  }

  appendEvent(input: {
    taskId: string;
    runId?: string;
    driverId?: string;
    eventType: string;
    payload: unknown;
    createdAt?: number;
  }): number {
    const result = this.db
      .prepare(`
        INSERT INTO events (task_id, run_id, driver_id, event_type, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.taskId,
        input.runId ?? null,
        input.driverId ?? null,
        input.eventType,
        JSON.stringify(input.payload),
        input.createdAt ?? Date.now(),
      );
    return Number(result.lastInsertRowid);
  }

  getTaskEvents(taskId: string, limit = 100): StoredEvent[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM (
          SELECT * FROM events WHERE task_id = ? ORDER BY seq DESC LIMIT ?
        ) ORDER BY seq ASC
      `)
      .all(taskId, limit) as unknown as EventRow[];
    return rows.map((row) => ({
      seq: row.seq,
      taskId: row.task_id,
      runId: row.run_id ?? undefined,
      driverId: row.driver_id ?? undefined,
      eventType: row.event_type,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at,
    }));
  }

  // === Memory & Unified FTS5 Recall (delegated to MemoryRecallStore) ===

  upsertMemory(entry: MemoryEntry): MemoryEntry {
    return this.recall.upsertMemory(entry);
  }

  getMemory(idOrKey: string, repoPath?: string): MemoryEntry | undefined {
    return this.recall.getMemory(idOrKey, repoPath);
  }

  updateMemory(
    id: string,
    patch: { key?: string; content?: string; scope?: "repo" | "global"; tags?: string[]; pinned?: boolean },
  ): MemoryEntry | undefined {
    return this.recall.updateMemory(id, patch);
  }

  deleteMemory(idOrKey: string, repoPath?: string): boolean {
    return this.recall.deleteMemory(idOrKey, repoPath);
  }

  touchMemoryUsage(ids: string[], now = Date.now()): void {
    this.recall.touchMemoryUsage(ids, now);
  }

  listMemory(
    repoPath: string,
    limit = 20,
    options: { pinnedOnly?: boolean; includeAllRepos?: boolean } = {},
  ): MemoryEntry[] {
    return this.recall.listMemory(repoPath, limit, options);
  }

  getMemoryStats(repoPath?: string): MemoryStats {
    return this.recall.getMemoryStats(repoPath);
  }

  recallMemory(options: RecallSearchOptions): RecallHit[] {
    return this.recall.recallMemory(options);
  }

  rebuildRecallFts(): void {
    this.recall.rebuildRecallFts();
  }

  setDriverCooldown(driverId: string, reason: string, cooldownSec: number): DriverCooldown {
    const now = Date.now();
    const untilTs = now + cooldownSec * 1000;
    this.db
      .prepare(`
        INSERT INTO driver_cooldowns (driver_id, reason, until_ts, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(driver_id) DO UPDATE SET
          reason = excluded.reason,
          until_ts = excluded.until_ts,
          updated_at = excluded.updated_at
      `)
      .run(driverId, reason, untilTs, now);
    return { driverId, reason, untilTs, updatedAt: now };
  }

  clearDriverCooldown(driverId: string): void {
    this.db.prepare("DELETE FROM driver_cooldowns WHERE driver_id = ?").run(driverId);
  }

  getActiveCooldown(driverId: string, now = Date.now()): DriverCooldown | undefined {
    const row = this.db
      .prepare("SELECT * FROM driver_cooldowns WHERE driver_id = ?")
      .get(driverId) as CooldownRow | undefined;
    if (!row) return undefined;
    if (row.until_ts <= now) {
      this.clearDriverCooldown(driverId);
      return undefined;
    }
    return {
      driverId: row.driver_id,
      reason: row.reason,
      untilTs: row.until_ts,
      updatedAt: row.updated_at,
    };
  }

  listActiveCooldowns(now = Date.now()): DriverCooldown[] {
    const rows = this.db
      .prepare("SELECT * FROM driver_cooldowns WHERE until_ts > ? ORDER BY until_ts ASC")
      .all(now) as unknown as CooldownRow[];
    return rows.map((row) => ({
      driverId: row.driver_id,
      reason: row.reason,
      untilTs: row.until_ts,
      updatedAt: row.updated_at,
    }));
  }

  addEscalation(entry: EscalationEntry): void {
    this.db
      .prepare(`
        INSERT INTO escalations (id, task_id, question, reason, options_json, status, answer, created_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.taskId,
        entry.question,
        entry.reason,
        entry.options ? JSON.stringify(entry.options) : null,
        entry.status,
        entry.answer ?? null,
        entry.createdAt,
        entry.resolvedAt ?? null,
      );
  }

  resolveEscalation(escalationId: string, answer: string): void {
    this.db
      .prepare(`
        UPDATE escalations
        SET status = 'RESOLVED', answer = ?, resolved_at = ?
        WHERE id = ?
      `)
      .run(answer, Date.now(), escalationId);
  }

  addConsultation(record: ConsultationRecord): void {
    this.db
      .prepare(`
        INSERT INTO consultations (id, task_id, driver_id, question, answer, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.taskId,
        record.driverId,
        record.question,
        record.answer,
        record.createdAt,
      );
  }

  // === Projects (Multi-Repo Registry) ===

  ensureProjectForRepoPath(
    repoPath: string,
    defaults: { name?: string; defaultWorkspacePolicy?: ProjectWorkspacePolicy; defaultVerifyCommand?: string } = {},
  ): ProjectRecord {
    const normalized = resolve(repoPath);
    const existing = this.getProjectByRepoPath(normalized);
    if (existing) return existing;
    const now = Date.now();
    const record: ProjectRecord = {
      id: `prj_${randomUUID().slice(0, 8)}`,
      name: (defaults.name?.trim() || basename(normalized) || normalized).slice(0, 80),
      repoPath: normalized,
      defaultWorkspacePolicy: defaults.defaultWorkspacePolicy ?? "auto",
      defaultVerifyCommand: defaults.defaultVerifyCommand?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    };
    this.upsertProject(record);
    return record;
  }

  upsertProject(project: ProjectRecord): ProjectRecord {
    const normalized = resolve(project.repoPath);
    const record: ProjectRecord = { ...project, repoPath: normalized };
    this.db
      .prepare(`
        INSERT INTO projects (
          id, name, repo_path, default_workspace_policy, default_verify_command,
          created_at, updated_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo_path = excluded.repo_path,
          default_workspace_policy = excluded.default_workspace_policy,
          default_verify_command = excluded.default_verify_command,
          updated_at = excluded.updated_at,
          last_used_at = excluded.last_used_at
      `)
      .run(
        record.id,
        record.name,
        record.repoPath,
        record.defaultWorkspacePolicy,
        record.defaultVerifyCommand ?? null,
        record.createdAt,
        record.updatedAt,
        record.lastUsedAt,
      );
    return record;
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM projects WHERE id = ?")
      .get(id) as ProjectRow | undefined;
    return row ? this.hydrateProject(row) : undefined;
  }

  getProjectByRepoPath(repoPath: string): ProjectRecord | undefined {
    const normalized = resolve(repoPath);
    const row = this.db
      .prepare("SELECT * FROM projects WHERE repo_path = ?")
      .get(normalized) as ProjectRow | undefined;
    return row ? this.hydrateProject(row) : undefined;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY last_used_at DESC, created_at ASC")
      .all() as unknown as ProjectRow[];
    return rows.map((row) => this.hydrateProject(row));
  }

  updateProject(
    id: string,
    patch: { name?: string; defaultWorkspacePolicy?: ProjectWorkspacePolicy; defaultVerifyCommand?: string | null },
  ): ProjectRecord | undefined {
    const existing = this.getProject(id);
    if (!existing) return undefined;
    const now = Date.now();
    const updated: ProjectRecord = {
      ...existing,
      name: patch.name !== undefined && patch.name.trim() ? patch.name.trim().slice(0, 80) : existing.name,
      defaultWorkspacePolicy: patch.defaultWorkspacePolicy ?? existing.defaultWorkspacePolicy,
      defaultVerifyCommand:
        patch.defaultVerifyCommand === undefined
          ? existing.defaultVerifyCommand
          : patch.defaultVerifyCommand?.trim() || undefined,
      updatedAt: now,
    };
    return this.upsertProject(updated);
  }

  touchProject(id: string): void {
    this.db.prepare("UPDATE projects SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
  }

  deleteProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    this.db.prepare("UPDATE brain_sessions SET project_scope_id = NULL WHERE project_scope_id = ?").run(id);
  }

  private hydrateProject(row: ProjectRow): ProjectRecord {
    return {
      id: row.id,
      name: row.name,
      repoPath: row.repo_path,
      defaultWorkspacePolicy: (row.default_workspace_policy as ProjectWorkspacePolicy) || "auto",
      defaultVerifyCommand: row.default_verify_command ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at,
    };
  }

  // === Brain Sessions (Multi-Conversation Super-Agent) ===

  ensureDefaultBrainSession(): BrainSessionRecord {
    const existing = this.getBrainSession("default");
    if (existing) return existing;
    const now = Date.now();
    const session: BrainSessionRecord = {
      id: "default",
      title: "主控对话",
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(`
        INSERT OR IGNORE INTO brain_sessions (id, title, project_scope_id, unread_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(session.id, session.title, null, 0, session.createdAt, session.updatedAt);
    return this.getBrainSession("default") ?? session;
  }

  createBrainSession(input: { id?: string; title?: string; projectScopeId?: string } = {}): BrainSessionRecord {
    const now = Date.now();
    const session: BrainSessionRecord = {
      id: input.id ?? `ses_${randomUUID().slice(0, 8)}`,
      title: input.title?.trim() || "新对话",
      projectScopeId: input.projectScopeId || undefined,
      unreadCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(`
        INSERT INTO brain_sessions (id, title, project_scope_id, unread_count, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        session.id,
        session.title,
        session.projectScopeId ?? null,
        0,
        session.createdAt,
        session.updatedAt,
      );
    return session;
  }

  getBrainSession(id: string): BrainSessionRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM brain_sessions WHERE id = ?")
      .get(id) as BrainSessionRow | undefined;
    return row ? this.hydrateBrainSession(row) : undefined;
  }

  listBrainSessions(limit = 50): BrainSessionRecord[] {
    this.ensureDefaultBrainSession();
    const rows = this.db
      .prepare("SELECT * FROM brain_sessions ORDER BY updated_at DESC, created_at DESC LIMIT ?")
      .all(limit) as unknown as BrainSessionRow[];
    return rows.map((row) => this.hydrateBrainSession(row));
  }

  updateBrainSession(
    id: string,
    patch: { title?: string; projectScopeId?: string | null; unreadCount?: number; touch?: boolean },
  ): BrainSessionRecord | undefined {
    const existing = this.getBrainSession(id);
    if (!existing) return undefined;
    const title = patch.title !== undefined && patch.title.trim() ? patch.title.trim().slice(0, 80) : existing.title;
    const projectScopeId =
      patch.projectScopeId === undefined
        ? existing.projectScopeId
        : patch.projectScopeId || undefined;
    const unreadCount = patch.unreadCount !== undefined ? Math.max(0, patch.unreadCount) : existing.unreadCount;
    const updatedAt = patch.touch === false ? existing.updatedAt : Date.now();
    this.db
      .prepare(`
        UPDATE brain_sessions
        SET title = ?, project_scope_id = ?, unread_count = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(title, projectScopeId ?? null, unreadCount, updatedAt, id);
    return { ...existing, title, projectScopeId, unreadCount, updatedAt };
  }

  incrementBrainSessionUnread(id: string): void {
    this.db
      .prepare("UPDATE brain_sessions SET unread_count = unread_count + 1, updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  markBrainSessionRead(id: string): void {
    this.db.prepare("UPDATE brain_sessions SET unread_count = 0 WHERE id = ?").run(id);
  }

  deleteBrainSession(id: string): void {
    this.db.prepare("DELETE FROM brain_messages WHERE session_id = ?").run(id);
    this.recall.deleteBySession(id);
    this.clearBrainMeta(`rolling_compaction:${id}`);
    if (id === "default") {
      this.clearBrainMeta("rolling_compaction");
      this.updateBrainSession("default", { title: "主控对话", projectScopeId: null, unreadCount: 0 });
      return;
    }
    this.db.prepare("DELETE FROM brain_sessions WHERE id = ?").run(id);
  }

  private hydrateBrainSession(row: BrainSessionRow): BrainSessionRecord {
    return {
      id: row.id,
      title: row.title,
      projectScopeId: row.project_scope_id ?? undefined,
      unreadCount: row.unread_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  appendBrainMessage(msg: BrainMessageRecord): void {
    const sessionId = msg.sessionId || "default";
    let session = this.getBrainSession(sessionId);
    if (!session) {
      session = sessionId === "default" ? this.ensureDefaultBrainSession() : this.createBrainSession({ id: sessionId });
    }
    const inserted = this.db
      .prepare(`
        INSERT INTO brain_messages (id, session_id, role, content, tool_calls_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        sessionId,
        msg.role,
        msg.content,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.createdAt,
      );
    this.db.prepare("UPDATE brain_sessions SET updated_at = ? WHERE id = ?").run(msg.createdAt, sessionId);
    const seq = Number(inserted.lastInsertRowid);
    this.recall.syncBrainMessage(msg, session, seq);
  }

  listBrainMessages(limit = 60, sessionId = "default"): BrainMessageRecord[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM (
          SELECT * FROM brain_messages
          WHERE session_id = ?
          ORDER BY seq DESC LIMIT ?
        ) ORDER BY seq ASC
      `)
      .all(sessionId, limit) as unknown as BrainMessageRow[];
    return rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id ?? "default",
      role: row.role as BrainMessageRecord["role"],
      content: row.content,
      toolCalls: row.tool_calls_json ? (JSON.parse(row.tool_calls_json) as unknown[]) : undefined,
      createdAt: row.created_at,
    }));
  }

  listBrainMessagesAfterSeq(
    afterSeq: number,
    limit = 200,
    sessionId = "default",
  ): Array<BrainMessageRecord & { seq: number }> {
    const rows = this.db
      .prepare(`
        SELECT * FROM brain_messages
        WHERE session_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?
      `)
      .all(sessionId, afterSeq, limit) as unknown as BrainMessageRow[];
    return rows.map((row) => ({
      seq: row.seq,
      id: row.id,
      sessionId: row.session_id ?? "default",
      role: row.role as BrainMessageRecord["role"],
      content: row.content,
      toolCalls: row.tool_calls_json ? (JSON.parse(row.tool_calls_json) as unknown[]) : undefined,
      createdAt: row.created_at,
    }));
  }

  getBrainMeta<T>(key: string): T | undefined {
    const row = this.db
      .prepare("SELECT value_json FROM brain_meta WHERE key = ?")
      .get(key) as { value_json: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return undefined;
    }
  }

  setBrainMeta(key: string, value: unknown): void {
    this.db
      .prepare(`
        INSERT INTO brain_meta (key, value_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at
      `)
      .run(key, JSON.stringify(value), Date.now());
  }

  clearBrainMeta(key?: string): void {
    if (key) {
      this.db.prepare("DELETE FROM brain_meta WHERE key = ?").run(key);
    } else {
      this.db.prepare("DELETE FROM brain_meta").run();
    }
  }

  clearBrainMessages(sessionId?: string): void {
    if (sessionId) {
      this.db.prepare("DELETE FROM brain_messages WHERE session_id = ?").run(sessionId);
      this.recall.deleteBySession(sessionId);
      this.clearBrainMeta(`rolling_compaction:${sessionId}`);
      if (sessionId === "default") this.clearBrainMeta("rolling_compaction");
      this.markBrainSessionRead(sessionId);
      return;
    }
    this.db.prepare("DELETE FROM brain_messages").run();
    this.recall.clearConversations();
    this.clearBrainMeta("rolling_compaction");
    this.db.prepare("DELETE FROM brain_meta WHERE key LIKE 'rolling_compaction:%'").run();
    this.db.prepare("UPDATE brain_sessions SET unread_count = 0").run();
  }

  getSessionExcerpt(
    sessionId: string,
    aroundSeq?: number,
    radius = 4,
  ): { session?: BrainSessionRecord; messages: Array<BrainMessageRecord & { seq: number }> } {
    const session = this.getBrainSession(sessionId);
    const boundedRadius = Math.max(1, Math.min(12, Math.floor(radius)));
    if (!session) return { session: undefined, messages: [] };
    const rows =
      typeof aroundSeq === "number" && Number.isFinite(aroundSeq)
        ? (this.db
            .prepare(`
              SELECT * FROM brain_messages
              WHERE session_id = ? AND seq BETWEEN ? AND ?
              ORDER BY seq ASC
            `)
            .all(sessionId, aroundSeq - boundedRadius, aroundSeq + boundedRadius) as unknown as BrainMessageRow[])
        : (this.db
            .prepare(`
              SELECT * FROM (
                SELECT * FROM brain_messages
                WHERE session_id = ?
                ORDER BY seq DESC LIMIT ?
              ) ORDER BY seq ASC
            `)
            .all(sessionId, boundedRadius * 2 + 1) as unknown as BrainMessageRow[]);
    return {
      session,
      messages: rows.map((row) => ({
        seq: row.seq,
        id: row.id,
        sessionId: row.session_id ?? "default",
        role: row.role as BrainMessageRecord["role"],
        content: row.content,
        toolCalls: row.tool_calls_json ? (JSON.parse(row.tool_calls_json) as unknown[]) : undefined,
        createdAt: row.created_at,
      })),
    };
  }

  upsertTrigger(trigger: TriggerRecord): void {
    this.db
      .prepare(`
        INSERT INTO triggers (
          id, name, kind, enabled, interval_sec, command, prompt,
          last_run_at, last_status, last_output, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          enabled = excluded.enabled,
          interval_sec = excluded.interval_sec,
          command = excluded.command,
          prompt = excluded.prompt
      `)
      .run(
        trigger.id,
        trigger.name,
        trigger.kind,
        trigger.enabled ? 1 : 0,
        trigger.intervalSec,
        trigger.command ?? null,
        trigger.prompt ?? null,
        trigger.lastRunAt ?? null,
        trigger.lastStatus ?? null,
        trigger.lastOutput ?? null,
        trigger.createdAt,
      );
  }

  listTriggers(): TriggerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM triggers ORDER BY created_at DESC")
      .all() as unknown as TriggerRow[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind as TriggerRecord["kind"],
      enabled: r.enabled === 1,
      intervalSec: r.interval_sec,
      command: r.command ?? undefined,
      prompt: r.prompt ?? undefined,
      lastRunAt: r.last_run_at ?? undefined,
      lastStatus: (r.last_status ?? undefined) as TriggerRecord["lastStatus"],
      lastOutput: r.last_output ?? undefined,
      createdAt: r.created_at,
    }));
  }

  getTrigger(id: string): TriggerRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM triggers WHERE id = ?")
      .get(id) as TriggerRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as TriggerRecord["kind"],
      enabled: row.enabled === 1,
      intervalSec: row.interval_sec,
      command: row.command ?? undefined,
      prompt: row.prompt ?? undefined,
      lastRunAt: row.last_run_at ?? undefined,
      lastStatus: (row.last_status ?? undefined) as TriggerRecord["lastStatus"],
      lastOutput: row.last_output ?? undefined,
      createdAt: row.created_at,
    };
  }

  updateTriggerRun(id: string, status: TriggerRecord["lastStatus"], output: string): void {
    this.db
      .prepare("UPDATE triggers SET last_run_at = ?, last_status = ?, last_output = ? WHERE id = ?")
      .run(Date.now(), status ?? null, output.slice(0, 1200), id);
  }

  deleteTrigger(id: string): void {
    this.db.prepare("DELETE FROM triggers WHERE id = ?").run(id);
  }

  private hydrateRun(r: RunRow): RunRecord {
    return {
      id: r.id,
      taskId: r.task_id,
      driverId: r.driver_id,
      role: r.role as RunRecord["role"],
      status: r.status as RunRecord["status"],
      startedAt: r.started_at,
      endedAt: r.ended_at ?? undefined,
      summary: r.summary ?? undefined,
      errorMessage: r.error_message ?? undefined,
      usage: JSON.parse(r.usage_json) as RunRecord["usage"],
      handoffInId: r.handoff_in_id ?? undefined,
      baseCheckpointRef: r.base_checkpoint_ref ?? undefined,
      checkpointRef: r.checkpoint_ref ?? undefined,
      checkpointTreeSha: r.checkpoint_tree_sha ?? undefined,
      verifiedOk: r.verified_ok === null || r.verified_ok === undefined ? undefined : r.verified_ok === 1,
    };
  }

  private hydrateTask(row: TaskRow): TaskLedger {
    const runs = (
      this.db.prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY started_at ASC")
        .all(row.id) as unknown as RunRow[]
    ).map((run) => this.hydrateRun(run));
    let failure: TaskFailure | undefined;
    if (row.status === "FAILED") {
      const event = this.db.prepare(`
        SELECT * FROM events WHERE task_id = ? AND event_type = 'task.failed'
        ORDER BY seq DESC LIMIT 1
      `).get(row.id) as EventRow | undefined;
      if (event) {
        const payload = JSON.parse(event.payload_json) as Partial<TaskFailure> | null;
        if (payload && typeof payload.message === "string") {
          failure = { ...payload, message: payload.message, at: payload.at ?? event.created_at };
        }
      }
    }

    const decisions = (
      this.db
        .prepare("SELECT * FROM decisions WHERE task_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as DecisionRow[]
    ).map((d) => ({
      id: d.id,
      taskId: d.task_id,
      runId: d.run_id ?? undefined,
      authorDriver: d.author_driver,
      summary: d.summary,
      createdAt: d.created_at,
    }));

    const deadEnds = (
      this.db
        .prepare("SELECT * FROM dead_ends WHERE task_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as DeadEndRow[]
    ).map((d) => ({
      id: d.id,
      taskId: d.task_id,
      runId: d.run_id ?? undefined,
      driver: d.driver,
      approach: d.approach,
      reason: d.reason,
      createdAt: d.created_at,
    }));

    const handoffHistory = (
      this.db
        .prepare("SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as HandoffRow[]
    ).map((h) => JSON.parse(h.pack_json) as HandoffPack);

    const escalations = (
      this.db
        .prepare("SELECT * FROM escalations WHERE task_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as EscalationRow[]
    ).map((e) => ({
      id: e.id,
      taskId: e.task_id,
      question: e.question,
      reason: e.reason,
      options: e.options_json ? (JSON.parse(e.options_json) as string[]) : undefined,
      status: e.status as EscalationEntry["status"],
      answer: e.answer ?? undefined,
      createdAt: e.created_at,
      resolvedAt: e.resolved_at ?? undefined,
    }));

    const consultations = (
      this.db
        .prepare("SELECT * FROM consultations WHERE task_id = ? ORDER BY created_at ASC")
        .all(row.id) as unknown as ConsultationRow[]
    ).map((c) => ({
      id: c.id,
      taskId: c.task_id,
      driverId: c.driver_id,
      question: c.question,
      answer: c.answer,
      createdAt: c.created_at,
    }));

    return {
      id: row.id,
      repoPath: row.repo_path,
      worktreePath: row.worktree_path,
      branchName: row.branch_name,
      workspaceMode: (row.workspace_mode ?? undefined) as TaskLedger["workspaceMode"],
      workspacePort: row.workspace_port ?? undefined,
      detachedHead: row.detached_head === null || row.detached_head === undefined ? undefined : row.detached_head === 1,
      goal: row.goal,
      acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
      verifyCommand: row.verify_command ?? undefined,
      status: row.status as TaskStatus,
      failure,
      activeRunId: row.active_run_id ?? undefined,
      activeDriverId: row.active_driver_id ?? undefined,
      parentTaskId: row.parent_task_id ?? undefined,
      dagKey: row.dag_key ?? undefined,
      dependsOn: row.depends_on_json ? (JSON.parse(row.depends_on_json) as string[]) : [],
      originSessionId: row.origin_session_id ?? undefined,
      projectId: row.project_id ?? undefined,
      preferredDriverId: row.preferred_driver_id ?? undefined,
      preferredRole: (row.preferred_role ?? undefined) as TaskLedger["preferredRole"],
      maxParallel: row.max_parallel ?? undefined,
      integratedAt: row.integrated_at ?? undefined,
      integrationCommit: row.integration_commit ?? undefined,
      routingPolicy: JSON.parse(row.routing_policy_json) as RoutingPolicy,
      budget: JSON.parse(row.budget_json) as TaskBudget,
      decisions,
      deadEnds,
      handoffHistory,
      runs,
      escalations,
      consultations,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
