/**
 * Runtime observability metrics for Kovra.
 *
 * `computeKovraMetrics` folds the persisted ledger data structures
 * (`TaskLedger`, `RunRecord`, `HandoffPack`, the hidden checkpoint refs and the
 * DAG parent/child links) into a single aggregate {@link KovraMetricsSnapshot}.
 *
 * Design rules:
 * - Every counter is derived from authoritative embedded ledger fields. Tasks,
 *   runs and handoff packs are de-duplicated by id so one logical entity is
 *   counted exactly once, even if the input list repeats it.
 * - Missing or optional historical data is treated as zero / absent. Nothing is
 *   estimated: token and cost totals are summed from recorded `usage` only, and
 *   every numeric field is guaranteed to be a finite number (never `NaN`).
 * - Only aggregate counts and numeric usage totals are exposed. Free-text
 *   fields (goal, summaries, prompts, error messages, handoff packs, diffs) are
 *   never read or copied, so no sensitive content leaks into the snapshot.
 *
 * This module is intentionally dependency-free apart from type-only imports, so
 * it can run in Node 24 native erasable-TypeScript without a build step.
 */
import type { RunRecord, StoredEvent, TaskLedger, TaskStatus } from "./types.ts";

/** Every {@link TaskStatus}, used to build a dense, zero-filled distribution. */
const TASK_STATUSES: readonly TaskStatus[] = [
  "PENDING",
  "BLOCKED",
  "RUNNING",
  "STOPPING",
  "HANDING_OFF",
  "WAITING_APPROVAL",
  "VERIFYING",
  "INTEGRATING",
  "READY_FOR_HUMAN",
  "DONE",
  "CANCELLED",
  "FAILED",
];

const KNOWN_TASK_STATUSES: ReadonlySet<string> = new Set(TASK_STATUSES);

/** Bucket name used when a run record is missing its `driverId`. */
const UNKNOWN_DRIVER = "(unknown)";

/** Per-driver rollup of run activity. */
export interface KovraDriverMetrics {
  /** Driver id exactly as recorded on `RunRecord.driverId`. */
  driverId: string;
  /** Total distinct runs attributed to this driver. */
  runs: number;
  /** Runs whose final status is `COMPLETED`. */
  completed: number;
  /** Runs whose final status is `FAILED_QUOTA` (quota / rate-limit exhaustion). */
  quotaErrors: number;
  /**
   * Mean wall-clock duration in milliseconds, computed only over runs that have
   * both `startedAt` and `endedAt` with `endedAt >= startedAt`. Runs without a
   * usable duration are excluded; `0` when no run qualifies.
   */
  avgDurationMs: number;
  /** Summed `usage.inputTokens` (missing usage counts as `0`). */
  inputTokens: number;
  /** Summed `usage.outputTokens` (missing usage counts as `0`). */
  outputTokens: number;
  /** Summed `usage.costUsd`, rounded to 6 decimals. Never estimated. */
  costUsd: number;
}

/** DAG parent/child topology statistics. */
export interface KovraDagMetrics {
  /** Distinct tasks in the ledger that are the direct parent of at least one other task. */
  parentTasks: number;
  /** Tasks in the ledger that declare a non-empty `parentTaskId`. */
  childTasks: number;
  /**
   * Longest resolvable parent->child chain, counted in edges. Links that point to
   * a task outside the supplied ledger are not traversable and are ignored here,
   * so a flat ledger yields `0`.
   */
  maxDepth: number;
}

/** Aggregate, serialization-friendly Kovra metrics snapshot. */
export interface KovraMetricsSnapshot {
  /** Unix epoch (ms) at which the snapshot was computed. */
  generatedAt: number;
  /** Number of distinct tasks. */
  totalTasks: number;
  /**
   * Status distribution over distinct tasks. Every {@link TaskStatus} key is
   * present and defaults to `0`, so consumers can index without guards.
   */
  tasksByStatus: Record<TaskStatus, number>;
  /** Number of distinct runs across all tasks. */
  totalRuns: number;
  /** Per-driver rollups, ordered by `runs` (desc) then `driverId` (asc). */
  drivers: KovraDriverMetrics[];
  /** Number of distinct handoff packs recorded across `TaskLedger.handoffHistory`. */
  totalHandoffs: number;
  /**
   * Number of distinct runs that captured a hidden checkpoint ref, i.e. have a
   * non-empty `checkpointRef` (post-run) and/or `baseCheckpointRef` (pre-run).
   */
  runsWithCheckpoint: number;
  /** Number of supplied events. `0` when no event stream was provided. */
  totalEvents: number;
  /** Event counts keyed by `StoredEvent.eventType`. Empty when no stream was provided. */
  eventsByType: Record<string, number>;
  /** DAG parent/child topology statistics. */
  dag: KovraDagMetrics;
  /** Summed `usage.inputTokens` across all runs. */
  totalInputTokens: number;
  /** Summed `usage.outputTokens` across all runs. */
  totalOutputTokens: number;
  /** Summed `usage.costUsd` across all runs, rounded to 6 decimals. */
  totalCostUsd: number;
}

/** A ledger snapshot carrying tasks and, optionally, the raw event stream. */
export interface KovraLedgerSnapshot {
  tasks: readonly TaskLedger[];
  events?: readonly StoredEvent[];
}

/**
 * Structural, dependency-free view of a `LedgerStore` (e.g. `runtime.ledger`).
 * Only `listTasks` is required; the engine requests the full ledger via a very
 * large limit.
 */
export interface KovraTaskSource {
  listTasks(limit?: number): TaskLedger[];
}

/**
 * Any ledger input accepted by {@link computeKovraMetrics}: a plain array of
 * task ledgers, a snapshot object, or a `LedgerStore`-like source.
 */
export type KovraMetricsInput = readonly TaskLedger[] | KovraLedgerSnapshot | KovraTaskSource;

interface NormalizedLedgerInput {
  tasks: readonly TaskLedger[];
  events: readonly StoredEvent[];
}

interface DriverAccumulator {
  driverId: string;
  runs: number;
  completed: number;
  quotaErrors: number;
  durationSumMs: number;
  durationCount: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function toFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Rounds a USD amount to 6 decimals to keep float noise out of the snapshot. */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function runDurationMs(run: RunRecord): number | undefined {
  const { startedAt, endedAt } = run;
  if (typeof startedAt !== "number" || typeof endedAt !== "number") return undefined;
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return undefined;
  const duration = endedAt - startedAt;
  return duration >= 0 ? duration : undefined;
}

function runHasCheckpoint(run: RunRecord): boolean {
  return isNonEmptyString(run.checkpointRef) || isNonEmptyString(run.baseCheckpointRef);
}

function normalizeInput(ledger: KovraMetricsInput | undefined | null): NormalizedLedgerInput {
  if (!ledger) return { tasks: [], events: [] };
  if (Array.isArray(ledger)) return { tasks: ledger, events: [] };

  const source = ledger as {
    listTasks?: (limit?: number) => TaskLedger[];
    tasks?: readonly TaskLedger[];
    events?: readonly StoredEvent[];
  };

  if (typeof source.listTasks === "function") {
    const tasks = source.listTasks(Number.MAX_SAFE_INTEGER);
    return { tasks: Array.isArray(tasks) ? tasks : [], events: [] };
  }

  return {
    tasks: Array.isArray(source.tasks) ? source.tasks : [],
    events: Array.isArray(source.events) ? source.events : [],
  };
}

/**
 * Computes the aggregate {@link KovraMetricsSnapshot} for a ledger.
 *
 * @param ledger A task list, a `{ tasks, events }` snapshot, or a
 *   `LedgerStore`-like source. An empty, `null` or absent ledger yields a valid,
 *   all-zero snapshot.
 */
export function computeKovraMetrics(
  ledger: KovraMetricsInput | null | undefined = [],
): KovraMetricsSnapshot {
  const { tasks: rawTasks, events } = normalizeInput(ledger);

  const tasks = new Map<string, TaskLedger>();
  for (const task of rawTasks) {
    if (!task || !isNonEmptyString(task.id)) continue;
    if (!tasks.has(task.id)) tasks.set(task.id, task);
  }

  const tasksByStatus: Record<TaskStatus, number> = {
    PENDING: 0,
    BLOCKED: 0,
    RUNNING: 0,
    STOPPING: 0,
    HANDING_OFF: 0,
    WAITING_APPROVAL: 0,
    VERIFYING: 0,
    INTEGRATING: 0,
    READY_FOR_HUMAN: 0,
    DONE: 0,
    CANCELLED: 0,
    FAILED: 0,
  };

  const seenRunIds = new Set<string>();
  const seenHandoffIds = new Set<string>();
  const driverAccumulators = new Map<string, DriverAccumulator>();
  const parentTaskIds = new Set<string>();

  let totalRuns = 0;
  let totalHandoffs = 0;
  let runsWithCheckpoint = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;

  for (const task of tasks.values()) {
    if (KNOWN_TASK_STATUSES.has(task.status)) {
      tasksByStatus[task.status] += 1;
    }

    for (const handoff of task.handoffHistory ?? []) {
      const handoffId = handoff && isNonEmptyString(handoff.id) ? handoff.id : undefined;
      if (handoffId !== undefined) {
        if (seenHandoffIds.has(handoffId)) continue;
        seenHandoffIds.add(handoffId);
      }
      totalHandoffs += 1;
    }

    if (isNonEmptyString(task.parentTaskId)) {
      parentTaskIds.add(task.parentTaskId);
    }

    for (const run of task.runs ?? []) {
      if (!run || !isNonEmptyString(run.id)) continue;
      if (seenRunIds.has(run.id)) continue;
      seenRunIds.add(run.id);
      totalRuns += 1;

      const driverId = isNonEmptyString(run.driverId) ? run.driverId : UNKNOWN_DRIVER;
      const accumulator = getDriverAccumulator(driverAccumulators, driverId);
      accumulator.runs += 1;
      if (run.status === "COMPLETED") accumulator.completed += 1;
      if (run.status === "FAILED_QUOTA") accumulator.quotaErrors += 1;

      const durationMs = runDurationMs(run);
      if (durationMs !== undefined) {
        accumulator.durationSumMs += durationMs;
        accumulator.durationCount += 1;
      }

      const usage = run.usage;
      const inputTokens = toFiniteNumber(usage?.inputTokens);
      const outputTokens = toFiniteNumber(usage?.outputTokens);
      const costUsd = toFiniteNumber(usage?.costUsd);
      accumulator.inputTokens += inputTokens;
      accumulator.outputTokens += outputTokens;
      accumulator.costUsd += costUsd;
      totalInputTokens += inputTokens;
      totalOutputTokens += outputTokens;
      totalCostUsd += costUsd;

      if (runHasCheckpoint(run)) runsWithCheckpoint += 1;
    }
  }

  const drivers: KovraDriverMetrics[] = [];
  for (const accumulator of driverAccumulators.values()) {
    drivers.push({
      driverId: accumulator.driverId,
      runs: accumulator.runs,
      completed: accumulator.completed,
      quotaErrors: accumulator.quotaErrors,
      avgDurationMs:
        accumulator.durationCount > 0
          ? Math.round(accumulator.durationSumMs / accumulator.durationCount)
          : 0,
      inputTokens: accumulator.inputTokens,
      outputTokens: accumulator.outputTokens,
      costUsd: roundUsd(accumulator.costUsd),
    });
  }
  drivers.sort(
    (a, b) => b.runs - a.runs || (a.driverId < b.driverId ? -1 : a.driverId > b.driverId ? 1 : 0),
  );

  const eventsByType: Record<string, number> = {};
  let totalEvents = 0;
  for (const event of events) {
    if (!event || !isNonEmptyString(event.eventType)) continue;
    totalEvents += 1;
    eventsByType[event.eventType] = (eventsByType[event.eventType] ?? 0) + 1;
  }

  let childTasks = 0;
  for (const task of tasks.values()) {
    if (isNonEmptyString(task.parentTaskId)) childTasks += 1;
  }

  let parentTasks = 0;
  for (const parentTaskId of parentTaskIds) {
    if (tasks.has(parentTaskId)) parentTasks += 1;
  }

  let maxDepth = 0;
  for (const taskId of tasks.keys()) {
    const depth = resolveDepth(tasks, taskId);
    if (depth > maxDepth) maxDepth = depth;
  }

  return {
    generatedAt: Date.now(),
    totalTasks: tasks.size,
    tasksByStatus,
    totalRuns,
    drivers,
    totalHandoffs,
    runsWithCheckpoint,
    totalEvents,
    eventsByType,
    dag: { parentTasks, childTasks, maxDepth },
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: roundUsd(totalCostUsd),
  };
}

function getDriverAccumulator(
  accumulators: Map<string, DriverAccumulator>,
  driverId: string,
): DriverAccumulator {
  const existing = accumulators.get(driverId);
  if (existing) return existing;
  const created: DriverAccumulator = {
    driverId,
    runs: 0,
    completed: 0,
    quotaErrors: 0,
    durationSumMs: 0,
    durationCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };
  accumulators.set(driverId, created);
  return created;
}

/**
 * Counts the parent->child edges above `taskId` that resolve inside the supplied
 * ledger. Cycles and dangling references terminate the walk.
 */
function resolveDepth(tasks: Map<string, TaskLedger>, taskId: string): number {
  let depth = 0;
  const visited = new Set<string>([taskId]);
  let parentId = tasks.get(taskId)?.parentTaskId;
  while (isNonEmptyString(parentId) && tasks.has(parentId) && !visited.has(parentId)) {
    visited.add(parentId);
    depth += 1;
    parentId = tasks.get(parentId)?.parentTaskId;
  }
  return depth;
}