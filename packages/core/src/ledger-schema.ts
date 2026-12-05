import type { DatabaseSync } from "node:sqlite";

export interface TaskRow {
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
  origin_session_id: string | null;
  project_id: string | null;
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

export interface RunRow {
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

export interface DecisionRow {
  id: string;
  task_id: string;
  run_id: string | null;
  author_driver: string;
  summary: string;
  created_at: number;
}

export interface DeadEndRow {
  id: string;
  task_id: string;
  run_id: string | null;
  driver: string;
  approach: string;
  reason: string;
  created_at: number;
}

export interface HandoffRow {
  id: string;
  task_id: string;
  from_driver: string;
  to_driver: string | null;
  reason: string;
  pack_json: string;
  created_at: number;
}

export interface EventRow {
  seq: number;
  task_id: string;
  run_id: string | null;
  driver_id: string | null;
  event_type: string;
  payload_json: string;
  created_at: number;
}

export interface MemoryRow {
  id: string;
  repo_path: string;
  scope: string;
  key: string;
  content: string;
  tags_json: string;
  author_driver: string;
  pinned: number | null;
  usage_count: number | null;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RecallFtsRow {
  ref_id: string;
  source_type: string;
  repo_path: string;
  scope: string;
  task_id: string;
  session_id: string;
  message_seq: number | string;
  created_at: number | string;
  updated_at: number | string;
  title: string;
  body: string;
  bm25_score?: number;
}

export interface CooldownRow {
  driver_id: string;
  reason: string;
  until_ts: number;
  updated_at: number;
}

export interface EscalationRow {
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

export interface ConsultationRow {
  id: string;
  task_id: string;
  driver_id: string;
  question: string;
  answer: string;
  created_at: number;
}

export interface BrainMessageRow {
  seq: number;
  id: string;
  session_id: string | null;
  role: string;
  content: string;
  tool_calls_json: string | null;
  created_at: number;
}

export interface BrainSessionRow {
  id: string;
  title: string;
  project_scope_id: string | null;
  unread_count: number;
  created_at: number;
  updated_at: number;
}

export interface ProjectRow {
  id: string;
  name: string;
  repo_path: string;
  default_workspace_policy: string;
  default_verify_command: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number;
}

export interface TriggerRow {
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

export interface DaemonLeaseRow {
  lease_key: string;
  owner_id: string;
  pid: number;
  host: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
}

export function ensureLedgerColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as unknown as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function initLedgerSchema(db: DatabaseSync): void {
  db.exec(`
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
      pinned INTEGER NOT NULL DEFAULT 0,
      usage_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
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
      session_id TEXT NOT NULL DEFAULT 'default',
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS brain_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      project_scope_id TEXT,
      unread_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      repo_path TEXT UNIQUE NOT NULL,
      default_workspace_policy TEXT NOT NULL DEFAULT 'auto',
      default_verify_command TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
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

    CREATE TABLE IF NOT EXISTS daemon_leases (
      lease_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      pid INTEGER NOT NULL,
      host TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);

  // Safe forward-compatible migrations for existing .kovra/kovra.db files
  ensureLedgerColumn(db, "tasks", "workspace_mode", "TEXT");
  ensureLedgerColumn(db, "tasks", "workspace_port", "INTEGER");
  ensureLedgerColumn(db, "tasks", "detached_head", "INTEGER");
  ensureLedgerColumn(db, "tasks", "parent_task_id", "TEXT");
  ensureLedgerColumn(db, "tasks", "dag_key", "TEXT");
  ensureLedgerColumn(db, "tasks", "depends_on_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureLedgerColumn(db, "tasks", "preferred_driver_id", "TEXT");
  ensureLedgerColumn(db, "tasks", "preferred_role", "TEXT");
  ensureLedgerColumn(db, "tasks", "max_parallel", "INTEGER");
  ensureLedgerColumn(db, "tasks", "integrated_at", "INTEGER");
  ensureLedgerColumn(db, "tasks", "integration_commit", "TEXT");
  ensureLedgerColumn(db, "tasks", "origin_session_id", "TEXT");
  ensureLedgerColumn(db, "tasks", "project_id", "TEXT");
  ensureLedgerColumn(db, "brain_messages", "session_id", "TEXT NOT NULL DEFAULT 'default'");
  ensureLedgerColumn(db, "runs", "base_checkpoint_ref", "TEXT");
  ensureLedgerColumn(db, "runs", "checkpoint_ref", "TEXT");
  ensureLedgerColumn(db, "runs", "checkpoint_tree_sha", "TEXT");
  ensureLedgerColumn(db, "runs", "verified_ok", "INTEGER");
  ensureLedgerColumn(db, "memory", "pinned", "INTEGER NOT NULL DEFAULT 0");
  ensureLedgerColumn(db, "memory", "usage_count", "INTEGER NOT NULL DEFAULT 0");
  ensureLedgerColumn(db, "memory", "last_used_at", "INTEGER");

  db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_brain_messages_session_seq ON brain_messages(session_id, seq);");
  db.exec("CREATE INDEX IF NOT EXISTS idx_memory_pinned ON memory(pinned DESC, usage_count DESC, updated_at DESC);");
}
