import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BrainMessageRecord,
  ConsultationRecord,
  DeadEndEntry,
  DriverCooldown,
  EscalationEntry,
  HandoffPack,
  MemoryEntry,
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

interface TaskRow {
  id: string;
  repo_path: string;
  worktree_path: string;
  branch_name: string;
  workspace_mode: string | null;
  workspace_port: number | null;
  detached_head: number | null;
  goal: string;
  acceptance_criteria_json: string;
  verify_command: string | null;
  status: string;
  active_run_id: string | null;
  active_driver_id: string | null;
  parent_task_id: string | null;
  dag_key: string | null;
  depends_on_json: string | null;
  preferred_driver_id: string | null;
  preferred_role: string | null;
  max_parallel: number | null;
  integrated_at: number | null;
  integration_commit: string | null;
  routing_policy_json: string;
  budget_json: string;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  id: string;
  task_id: string;
  driver_id: string;
  role: string;
  status: string;
  started_at: number;
  ended_at: number | null;
  summary: string | null;
  error_message: string | null;
  usage_json: string;
  handoff_in_id: string | null;
  base_checkpoint_ref: string | null;
  checkpoint_ref: string | null;
  checkpoint_tree_sha: string | null;
  verified_ok: number | null;
}

interface DecisionRow {
  id: string;
  task_id: string;
  run_id: string | null;
  author_driver: string;
  summary: string;
  created_at: number;
}

interface DeadEndRow {
  id: string;
  task_id: string;
  run_id: string | null;
  driver: string;
  approach: string;
  reason: string;
  created_at: number;
}

interface HandoffRow {
  id: string;
  task_id: string;
  from_driver: string;
  to_driver: string | null;
  reason: string;
  pack_json: string;
  created_at: number;
}

interface EventRow {
  seq: number;
  task_id: string;
  run_id: string | null;
  driver_id: string | null;
  event_type: string;
  payload_json: string;
  created_at: number;
}

interface MemoryRow {
  id: string;
  repo_path: string;
  scope: string;
  key: string;
  content: string;
  tags_json: string;
  author_driver: string;
  created_at: number;
  updated_at: number;
}

interface CooldownRow {
  driver_id: string;
  reason: string;
  until_ts: number;
  updated_at: number;
}

interface EscalationRow {
  id: string;
  task_id: string;
  question: string;
  reason: string;
  options_json: string | null;
  status: string;
  answer: string | null;
  created_at: number;
  resolved_at: number | null;
}

interface ConsultationRow {
  id: string;
  task_id: string;
  driver_id: string;
  question: string;
  answer: string;
  created_at: number;
}

interface BrainMessageRow {
  seq: number;
  id: string;
  role: string;
  content: string;
  tool_calls_json: string | null;
  created_at: number;
}

interface TriggerRow {
  id: string;
  name: string;
  kind: string;
  enabled: number;
  interval_sec: number;
  command: string | null;
  prompt: string | null;
  last_run_at: number | null;
  last_status: string | null;
  last_output: string | null;
  created_at: number;
}

export class LedgerStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        workspace_mode TEXT,
        workspace_port INTEGER,
        detached_head INTEGER,
        goal TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        verify_command TEXT,
        status TEXT NOT NULL,
        active_run_id TEXT,
        active_driver_id TEXT,
        parent_task_id TEXT,
        dag_key TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        preferred_driver_id TEXT,
        preferred_role TEXT,
        max_parallel INTEGER,
        integrated_at INTEGER,
        integration_commit TEXT,
        routing_policy_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        driver_id TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        summary TEXT,
        error_message TEXT,
        usage_json TEXT NOT NULL,
        handoff_in_id TEXT,
        base_checkpoint_ref TEXT,
        checkpoint_ref TEXT,
        checkpoint_tree_sha TEXT,
        verified_ok INTEGER
      );

      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_id TEXT,
        author_driver TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dead_ends (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_id TEXT,
        driver TEXT NOT NULL,
        approach TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        from_driver TEXT NOT NULL,
        to_driver TEXT,
        reason TEXT NOT NULL,
        pack_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        run_id TEXT,
        driver_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_id, seq);

      CREATE TABLE IF NOT EXISTS memory (
        id TEXT PRIMARY KEY,
        repo_path TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        author_driver TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_repo ON memory(repo_path, updated_at DESC);

      CREATE TABLE IF NOT EXISTS driver_cooldowns (
        driver_id TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        until_ts INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS escalations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        reason TEXT NOT NULL,
        options_json TEXT,
        status TEXT NOT NULL,
        answer TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS consultations (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        driver_id TEXT NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brain_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS brain_meta (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS triggers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        interval_sec INTEGER NOT NULL,
        command TEXT,
        prompt TEXT,
        last_run_at INTEGER,
        last_status TEXT,
        last_output TEXT,
        created_at INTEGER NOT NULL
      );
    `);

    // Safe forward-compatible migrations for existing .kovra/kovra.db files
    this.ensureColumn("tasks", "workspace_mode", "TEXT");
    this.ensureColumn("tasks", "workspace_port", "INTEGER");
    this.ensureColumn("tasks", "detached_head", "INTEGER");
    this.ensureColumn("tasks", "parent_task_id", "TEXT");
    this.ensureColumn("tasks", "dag_key", "TEXT");
    this.ensureColumn("tasks", "depends_on_json", "TEXT NOT NULL DEFAULT '[]'");
    this.ensureColumn("tasks", "preferred_driver_id", "TEXT");
    this.ensureColumn("tasks", "preferred_role", "TEXT");
    this.ensureColumn("tasks", "max_parallel", "INTEGER");
    this.ensureColumn("tasks", "integrated_at", "INTEGER");
    this.ensureColumn("tasks", "integration_commit", "TEXT");
    this.ensureColumn("runs", "base_checkpoint_ref", "TEXT");
    this.ensureColumn("runs", "checkpoint_ref", "TEXT");
    this.ensureColumn("runs", "checkpoint_tree_sha", "TEXT");
    this.ensureColumn("runs", "verified_ok", "INTEGER");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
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
        parent_task_id, dag_key, depends_on_json, preferred_driver_id, preferred_role,
        max_parallel, integrated_at, integration_commit,
        routing_policy_json, budget_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    return {
      ...task,
      dependsOn: task.dependsOn ?? [],
      decisions: [],
      deadEnds: [],
      handoffHistory: [],
      runs: [],
      escalations: [],
      consultations: [],
    };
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

  reconcileStaleRuns(reason = "Interrupted by previous daemon stop/restart"): string[] {
    const now = Date.now();
    const staleTasks = this.db
      .prepare(`
        SELECT id FROM tasks
        WHERE status IN ('RUNNING', 'VERIFYING', 'HANDING_OFF', 'INTEGRATING')
      `)
      .all() as unknown as Array<{ id: string }>;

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
        payload: { reason, previousStatus: "stale", newStatus: "CANCELLED" },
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

  upsertMemory(entry: MemoryEntry): void {
    this.db
      .prepare(`
        INSERT INTO memory (id, repo_path, scope, key, content, tags_json, author_driver, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          tags_json = excluded.tags_json,
          updated_at = excluded.updated_at
      `)
      .run(
        entry.id,
        entry.repoPath,
        entry.scope,
        entry.key,
        entry.content,
        JSON.stringify(entry.tags),
        entry.authorDriver,
        entry.createdAt,
        entry.updatedAt,
      );
  }

  listMemory(repoPath: string, limit = 20): MemoryEntry[] {
    const query =
      process.platform === "win32"
        ? `
        SELECT * FROM memory
        WHERE LOWER(repo_path) = LOWER(?) OR scope = 'global'
        ORDER BY updated_at DESC
        LIMIT ?
      `
        : `
        SELECT * FROM memory
        WHERE repo_path = ? OR scope = 'global'
        ORDER BY updated_at DESC
        LIMIT ?
      `;
    const rows = this.db.prepare(query).all(repoPath, limit) as unknown as MemoryRow[];
    return rows.map((row) => ({
      id: row.id,
      repoPath: row.repo_path,
      scope: row.scope as MemoryEntry["scope"],
      key: row.key,
      content: row.content,
      tags: JSON.parse(row.tags_json) as string[],
      authorDriver: row.author_driver,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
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

  appendBrainMessage(msg: BrainMessageRecord): void {
    this.db
      .prepare(`
        INSERT INTO brain_messages (id, role, content, tool_calls_json, created_at)
        VALUES (?, ?, ?, ?, ?)
      `)
      .run(
        msg.id,
        msg.role,
        msg.content,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.createdAt,
      );
  }

  listBrainMessages(limit = 60): BrainMessageRecord[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM (
          SELECT * FROM brain_messages ORDER BY seq DESC LIMIT ?
        ) ORDER BY seq ASC
      `)
      .all(limit) as unknown as BrainMessageRow[];
    return rows.map((row) => ({
      id: row.id,
      role: row.role as BrainMessageRecord["role"],
      content: row.content,
      toolCalls: row.tool_calls_json ? (JSON.parse(row.tool_calls_json) as unknown[]) : undefined,
      createdAt: row.created_at,
    }));
  }

  listBrainMessagesAfterSeq(afterSeq: number, limit = 200): Array<BrainMessageRecord & { seq: number }> {
    const rows = this.db
      .prepare(`
        SELECT * FROM brain_messages
        WHERE seq > ?
        ORDER BY seq ASC
        LIMIT ?
      `)
      .all(afterSeq, limit) as unknown as BrainMessageRow[];
    return rows.map((row) => ({
      seq: row.seq,
      id: row.id,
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

  clearBrainMessages(): void {
    this.db.prepare("DELETE FROM brain_messages").run();
    this.clearBrainMeta("rolling_compaction");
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
