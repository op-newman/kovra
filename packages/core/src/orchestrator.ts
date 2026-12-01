import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
  KovraDagScheduler,
  type CreateTaskDagInput,
  type DagExecutionResult,
  type DagSnapshot,
} from "./dag-scheduler.ts";
import { EventBus } from "./event-bus.ts";
import {
  HandoffCompiler,
  renderHandoffPrompt,
  renderInitialPrompt,
} from "./handoff-compiler.ts";
import { HookBlockedError, KovraHookRegistry } from "./hooks.ts";
import type { LedgerStore } from "./ledger-store.ts";
import { DriverSelectionError, type DriverRouter, type DriverSelectionDecision } from "./router.ts";
import type {
  AgentDriver,
  AgentRole,
  ApplyLocalResult,
  ConsultationRecord,
  EscalationEntry,
  HandoffPack,
  HandoffReason,
  KovraConfig,
  MergeResult,
  NormalizedAgentEvent,
  PermissionMode,
  PromoteBranchResult,
  RoutingPolicy,
  RunDiffResult,
  RunRecord,
  TaskLedger,
  VerificationResult,
  WorkflowStageSpec,
  WorkspaceAdapter,
  WorkspaceMode,
} from "./types.ts";
import { detectWorkspaceOscillation, isQuotaErrorMessage, RunWatchdog } from "./watchdog.ts";

export interface CreateTaskInput {
  repoPath: string;
  goal: string;
  acceptanceCriteria?: string[];
  verifyCommand?: string;
  baseBranch?: string;
  workspaceMode?: WorkspaceMode;
  detachedHead?: boolean;
  reuseWorkspaceFromTaskId?: string;
  routingPolicy?: Partial<RoutingPolicy>;
  maxCostUsd?: number;
  maxTurns?: number;
}

export interface RunTaskOptions {
  driverId?: string;
  role?: AgentRole;
  permissionMode?: PermissionMode;
  handoffPack?: HandoffPack;
  roleInstruction?: string;
  excludeDrivers?: string[];
  /** Softly prefer excluding these drivers on the first attempt, but allow falling back to them if backups fail. */
  preferExcludeFirstAttempt?: string[];
  skipAutoVerify?: boolean;
  /** Initial routing receipt; does not wait for the worker to finish. */
  onDriverSelected?: (decision: DriverSelectionDecision) => void;
}

export interface DispatchOptions {
  driverId?: string;
  role?: AgentRole;
  instruction?: string;
  permissionMode?: PermissionMode;
  excludeDrivers?: string[];
  skipAutoVerify?: boolean;
  onDriverSelected?: (decision: DriverSelectionDecision) => void;
}

export interface ConsultOptions {
  driverId?: string;
  question: string;
  includeDiff?: boolean;
}

export interface EscalateOptions {
  question: string;
  reason: string;
  options?: string[];
}

export interface HandoffOptions {
  toDriver?: string;
  reason?: HandoffReason;
  nextStepInstruction?: string;
  role?: AgentRole;
  resumeImmediately?: boolean;
}

export interface CrossReviewOptions {
  reviewerDriver?: string;
  implementerDriver?: string;
  maxRounds?: number;
}

const DECISION_REGEX = /\[KOVRA_DECISION:\s*(.+?)\]/gi;
const DEAD_END_REGEX = /\[KOVRA_DEAD_END:\s*(.+?)\s*\|\s*(.+?)\]/gi;

function workspaceKey(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

interface TaskExecution {
  id: string;
  taskId: string;
  workspacePath: string;
  controller: AbortController;
  cancelReason?: string;
  done: Promise<void>;
  finish: () => void;
  operations: Set<Promise<unknown>>;
  phase: "preparation" | "routing" | "execution" | "verification";
  driverId?: string;
}

export class TaskBusyError extends Error {
  constructor(taskId: string) {
    super(`Task ${taskId} is already running or stopping; wait for it to finish before dispatching again.`);
    this.name = "TaskBusyError";
  }
}

class ExecutionCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionCancelledError";
  }
}

export class KovraOrchestrator {
  readonly ledger: LedgerStore;
  readonly router: DriverRouter;
  readonly workspace: WorkspaceAdapter;
  readonly bus: EventBus;
  readonly handoffCompiler: HandoffCompiler;
  readonly config: KovraConfig;
  readonly dag: KovraDagScheduler;
  readonly hooks: KovraHookRegistry;

  private readonly activeAbortControllers = new Map<
    string,
    { controller: AbortController; driver: AgentDriver; runId: string; execution: TaskExecution; interruptRequested?: boolean }
  >();
  private readonly activeExecutions = new Map<string, TaskExecution>();
  private readonly pendingHandoffs = new Map<string, object>();
  private readonly cancellationVersions = new Map<string, number>();
  private stopAllVersion = 0;
  private readonly stoppingTasks = new Map<string, { reason: string; done: Promise<void> }>();
  private inPlaceWriteQueue: Promise<void> = Promise.resolve();
  private readonly workspaceMutations = new Map<object, Set<string>>();

  private async withInPlaceWriteLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.inPlaceWriteQueue;
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    this.inPlaceWriteQueue = previous.then(() => gate, () => gate);
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new ExecutionCancelledError("Execution cancelled while waiting for the local write lock"));
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      if (signal?.aborted) throw new ExecutionCancelledError("Execution cancelled");
      return await fn();
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      release();
    }
  }

  getCancellationVersion(taskId: string): number {
    return this.cancellationVersions.get(taskId) ?? 0;
  }

  getCancellationSnapshot(): { all: number; tasks: ReadonlyMap<string, number> } {
    return { all: this.stopAllVersion, tasks: new Map(this.cancellationVersions) };
  }

  /** Synchronous admission check, also used before acknowledging asynchronous API/tool dispatch. */
  assertTaskAvailable(taskId: string): void {
    this.assertTaskAvailableForOwner(taskId);
  }

  private assertDagWorkspaceAvailable(task: TaskLedger, owner?: object): void {
    this.assertDagPathsAvailable(task.id, [task.worktreePath, task.repoPath], owner);
  }

  private assertDagPathsAvailable(taskId: string, paths: string[], owner?: object): void {
    const keys = new Set(paths.filter(Boolean).map(workspaceKey));
    for (const parentId of this.dag.getReservedParentTaskIds()) {
      const parent = this.requireTask(parentId);
      if ((parentId === taskId || (parent.worktreePath && keys.has(workspaceKey(parent.worktreePath)))) &&
          !(parentId === taskId && this.dag.isParentOwner(parentId, owner))) {
        throw new TaskBusyError(taskId);
      }
    }
  }

  private assertNoWorkspaceMutation(task: TaskLedger): void {
    const key = workspaceKey(task.worktreePath || task.repoPath);
    if ([...this.workspaceMutations.values()].some((paths) => paths.has(key))) throw new TaskBusyError(task.id);
  }

  private assertTaskAvailableForOwner(taskId: string, owner?: object): void {
    const task = this.requireTask(taskId);
    this.assertDagWorkspaceAvailable(task, owner);
    this.assertNoWorkspaceMutation(task);
    if (this.activeExecutions.has(taskId) || this.pendingHandoffs.has(taskId) || task.status === "STOPPING") throw new TaskBusyError(taskId);
    const workspacePath = task.worktreePath ? workspaceKey(task.worktreePath) : "";
    // Keep the existing local-inplace queue; also protect explicitly reused isolated workspaces.
    if (task.workspaceMode !== "local-inplace" && task.workspaceMode !== "local-readonly") {
      for (const execution of this.activeExecutions.values()) {
        if (workspacePath && execution.workspacePath === workspacePath) throw new TaskBusyError(taskId);
      }
      for (const pendingId of this.pendingHandoffs.keys()) {
        const pending = this.requireTask(pendingId);
        if (workspacePath && pending.worktreePath && workspaceKey(pending.worktreePath) === workspacePath) throw new TaskBusyError(taskId);
      }
    }
  }

  assertHandoffAvailable(taskId: string): void {
    const task = this.requireTask(taskId);
    this.assertDagWorkspaceAvailable(task);
    this.assertNoWorkspaceMutation(task);
    if (this.pendingHandoffs.has(taskId) || task.status === "STOPPING") throw new TaskBusyError(taskId);
    if (!this.activeExecutions.has(taskId)) this.assertTaskAvailable(taskId);
  }

  private assertExecutionCurrent(execution: TaskExecution): void {
    if (this.activeExecutions.get(execution.taskId) !== execution || execution.controller.signal.aborted) {
      throw new ExecutionCancelledError(execution.cancelReason ?? "Execution is no longer current");
    }
  }

  private async withTaskExecution<T>(taskId: string, fn: (execution: TaskExecution) => Promise<T>,
    options: { dagOwner?: object; recordFailure?: boolean } = {}): Promise<T> {
    this.assertTaskAvailableForOwner(taskId, options.dagOwner);
    const task = this.requireTask(taskId);
    let finish!: () => void;
    const execution: TaskExecution = {
      id: `execution_${randomUUID()}`,
      taskId,
      workspacePath: task.worktreePath ? workspaceKey(task.worktreePath) : "",
      controller: new AbortController(),
      done: new Promise<void>((resolveDone) => { finish = resolveDone; }),
      finish: () => finish(),
      operations: new Set(),
      phase: "preparation",
    };
    // Acquire before the first await, including dispatch/handoff preparation and local-lock waits.
    this.activeExecutions.set(taskId, execution);
    try {
      const result = await fn(execution);
      this.assertExecutionCurrent(execution);
      return result;
    } catch (err) {
      // A cancelled or superseded owner must never publish a late failure.
      this.assertExecutionCurrent(execution);
      if (!(err instanceof ExecutionCancelledError) && options.recordFailure !== false) this.recordExecutionFailure(execution, err);
      throw err;
    } finally {
      // Manual verification may join an active worker; it must settle before releasing its workspace.
      while (execution.operations.size) await Promise.allSettled([...execution.operations]);
      if (this.activeExecutions.get(taskId) === execution) {
        if (execution.cancelReason !== undefined && !this.dag.isParentReserved(taskId)) {
          const children = this.ledger.listChildTasks(taskId);
          await Promise.allSettled(children.map((child) => this.stoppingTasks.get(child.id)?.done));
          this.finishCancellation(taskId, execution.cancelReason);
        }
        this.activeExecutions.delete(taskId);
        if (execution.cancelReason !== undefined) this.finishIdleCancelledParent(taskId);
      }
      execution.finish();
    }
  }

  /** Serialize host-side Git mutations too, without treating rejected Git operations as worker failures. */
  async mutateTaskWorkspace<T>(taskId: string, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const task = this.requireTask(taskId);
    return this.withTaskExecution(taskId, (execution) =>
      this.mutateWorkspacePaths([task.worktreePath, task.repoPath], () => {
        this.assertExecutionCurrent(execution);
        return operation(execution.controller.signal);
      }, taskId), { recordFailure: false });
  }

  private async mutateWorkspacePaths<T>(paths: string[], operation: () => Promise<T>, taskId = "workspace"): Promise<T> {
    this.assertDagPathsAvailable(taskId, paths);
    const keys = new Set(paths.filter(Boolean).map(workspaceKey));
    for (const active of this.activeExecutions.values()) {
      if (active.taskId !== taskId && keys.has(active.workspacePath)) throw new TaskBusyError(taskId);
    }
    for (const pendingId of this.pendingHandoffs.keys()) {
      const task = this.requireTask(pendingId);
      if (task.worktreePath && keys.has(workspaceKey(task.worktreePath))) throw new TaskBusyError(taskId);
    }
    for (const active of this.workspaceMutations.values()) {
      if ([...keys].some((key) => active.has(key))) throw new TaskBusyError(taskId);
    }
    const token = {};
    this.workspaceMutations.set(token, keys);
    try { return await operation(); }
    finally { this.workspaceMutations.delete(token); }
  }

  private recordExecutionFailure(execution: TaskExecution, error?: unknown): void {
    this.assertExecutionCurrent(execution);
    const task = this.requireTask(execution.taskId);
    const routingError = error instanceof DriverSelectionError ? error : undefined;
    if (routingError) routingError.taskId = task.id;
    const message = error !== undefined
      ? error instanceof Error ? error.message : String(error)
      : execution.phase === "verification"
        ? `Verification failed${task.verifyCommand ? `: ${task.verifyCommand}` : ""}`
        : task.runs.at(-1)?.errorMessage ?? "Task execution ended with FAILED status";
    const failure = {
      message,
      code: routingError?.code ?? (execution.phase === "verification" ? "VERIFICATION_FAILED" : "EXECUTION_FAILED"),
      phase: execution.phase,
      driverId: routingError?.driverId ?? execution.driverId,
      at: Date.now(),
      executionId: execution.id,
    };
    // Persist before notifying subscribers, including failures before any run exists.
    this.ledger.appendEvent({ taskId: task.id, eventType: "task.failed", payload: failure, createdAt: failure.at });
    this.transitionTaskStatus(task.id, "FAILED", null, null);
    this.bus.emit({ type: "task.failed", taskId: task.id, driverId: failure.driverId,
      timestamp: failure.at, data: failure });
  }

  private requestRunInterrupt(active: NonNullable<ReturnType<typeof this.activeAbortControllers.get>>): void {
    if (active.interruptRequested) return;
    active.interruptRequested = true;
    void Promise.resolve().then(() => active.driver.interrupt?.(active.runId)).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.ledger.appendEvent({ taskId: active.execution.taskId, runId: active.runId,
        eventType: "task.cancel_error", payload: { message } });
      this.bus.emit({ type: "task.status_changed", taskId: active.execution.taskId, timestamp: Date.now(),
        data: { status: this.requireTask(active.execution.taskId).status, cancellationError: message } });
    });
  }

  private finishIdleCancelledParent(taskId: string): void {
    const parentId = this.requireTask(taskId).parentTaskId;
    if (!parentId || this.activeExecutions.has(parentId) || this.dag.isParentReserved(parentId)) return;
    if (this.requireTask(parentId).status !== "STOPPING") return;
    if (this.ledger.listChildTasks(parentId).some((child) =>
      this.activeExecutions.has(child.id) || child.status === "STOPPING")) return;
    this.finishCancellation(parentId, this.stoppingTasks.get(parentId)?.reason ?? "Parent cancellation completed");
    this.finishIdleCancelledParent(parentId);
  }

  private finishCancellation(taskId: string, reason: string): void {
    if (this.requireTask(taskId).status === "CANCELLED") return;
    this.transitionTaskStatus(taskId, "CANCELLED", null, null);
    const now = Date.now();
    this.ledger.appendEvent({ taskId, eventType: "task.cancelled", payload: { reason }, createdAt: now });
    this.bus.emit({ type: "task.cancelled", taskId, timestamp: now, data: { reason } });
  }

  private buildWorkspaceEnv(task: TaskLedger): Record<string, string> {
    const env: Record<string, string> = {
      KOVRA_ROOT_PATH: task.repoPath,
      KOVRA_WORKSPACE_PATH: task.worktreePath || task.repoPath,
      KOVRA_WORKSPACE_MODE: task.workspaceMode ?? "isolated",
    };
    if (task.workspacePort) {
      env.KOVRA_PORT = String(task.workspacePort);
      env.KOVRA_PORT_SECONDARY = String(task.workspacePort + 1);
    }
    return env;
  }

  constructor(deps: {
    ledger: LedgerStore;
    router: DriverRouter;
    workspace: WorkspaceAdapter;
    bus?: EventBus;
    handoffCompiler?: HandoffCompiler;
    hooks?: KovraHookRegistry;
    config: KovraConfig;
  }) {
    this.ledger = deps.ledger;
    this.router = deps.router;
    this.workspace = deps.workspace;
    this.bus = deps.bus ?? new EventBus();
    this.handoffCompiler = deps.handoffCompiler ?? new HandoffCompiler();
    this.hooks = deps.hooks ?? new KovraHookRegistry();
    this.config = deps.config;
    this.dag = new KovraDagScheduler(this);
  }

  async createTaskDag(input: CreateTaskDagInput): Promise<DagSnapshot> {
    return this.dag.createDag(input);
  }

  async runTaskDag(parentTaskId: string): Promise<DagExecutionResult> {
    return this.dag.runDag(parentTaskId);
  }

  getDagSnapshot(parentTaskId: string): DagSnapshot {
    return this.dag.getDagSnapshot(parentTaskId);
  }

  /**
   * Returns the exact per-run diff between a run's pre-run and post-run hidden Git checkpoints.
   */
  async getRunDiff(taskId: string, runId?: string): Promise<RunDiffResult> {
    const task = this.requireTask(taskId);
    const run = runId ? task.runs.find((r) => r.id === runId) : task.runs.at(-1);
    if (!run) {
      throw new Error(`Run not found on task ${taskId}${runId ? `: ${runId}` : ""}`);
    }
    if (!run.baseCheckpointRef || !run.checkpointRef) {
      return {
        ok: false,
        fromRef: run.baseCheckpointRef ?? "",
        toRef: run.checkpointRef ?? "",
        changedFiles: [],
        diffStat: "",
        diffExcerpt: "",
        error: `Checkpoints are not available for run ${run.id}`,
      };
    }
    return this.workspace.diffCheckpoints(task.worktreePath, run.baseCheckpointRef, run.checkpointRef);
  }

  /**
   * Restores a task's worktree to a specific run's hidden Git checkpoint (zero branch history pollution)
   * and optionally records discarded later runs as dead-ends so future agents avoid repeating them.
   */
  async rollbackToRun(
    taskId: string,
    targetRunId: string,
    options: { mode?: "after" | "before"; reason?: string; recordDeadEnd?: boolean } = {},
  ): Promise<{ task: TaskLedger; restoredRef: string; discardedRunIds: string[] }> {
    return this.mutateTaskWorkspace(taskId, (signal) => this.rollbackToRunOwned(taskId, targetRunId, options, signal));
  }

  private async rollbackToRunOwned(taskId: string, targetRunId: string,
    options: { mode?: "after" | "before"; reason?: string; recordDeadEnd?: boolean }, signal: AbortSignal): Promise<{ task: TaskLedger; restoredRef: string; discardedRunIds: string[] }> {
    const task = this.requireTask(taskId);
    if (
      task.status === "STOPPING" ||
      task.status === "RUNNING" ||
      task.status === "VERIFYING" ||
      task.status === "HANDING_OFF"
    ) {
      throw new Error(`Cannot rollback active task ${taskId} (status=${task.status}); stop it first.`);
    }

    const idx = task.runs.findIndex((r) => r.id === targetRunId);
    if (idx < 0) {
      throw new Error(`Run not found on task ${taskId}: ${targetRunId}`);
    }

    const targetRun = task.runs[idx];
    const mode = options.mode ?? "after";
    const ref = mode === "before" ? targetRun.baseCheckpointRef : targetRun.checkpointRef;
    if (!ref) {
      throw new Error(`No ${mode} checkpoint ref recorded for run ${targetRunId}`);
    }

    signal.throwIfAborted();
    const res = await this.workspace.restoreCheckpoint(task.worktreePath, ref);
    signal.throwIfAborted();
    if (!res.ok) {
      throw new Error(res.error ?? `Failed to restore checkpoint ${ref}`);
    }

    const discardedRuns = mode === "before" ? task.runs.slice(idx) : task.runs.slice(idx + 1);
    const reason = options.reason?.trim() || `Rolled back to ${mode} checkpoint of ${targetRunId}`;

    if (options.recordDeadEnd !== false && discardedRuns.length > 0) {
      for (const badRun of discardedRuns) {
        this.ledger.addDeadEnd({
          id: `de_${randomUUID().slice(0, 8)}`,
          taskId,
          runId: badRun.id,
          driver: badRun.driverId,
          approach: `${badRun.driverId}/${badRun.role} (${badRun.id}): ${(badRun.summary ?? badRun.errorMessage ?? "discarded attempt").slice(0, 140)}`,
          reason,
          createdAt: Date.now(),
        });
      }
    }

    this.transitionTaskStatus(taskId, "PENDING", null, null);
    this.ledger.appendEvent({
      taskId,
      runId: targetRunId,
      eventType: "checkpoint.reverted",
      payload: {
        targetRunId,
        mode,
        restoredRef: ref,
        discardedRunIds: discardedRuns.map((r) => r.id),
        reason,
      },
    });
    this.bus.emit({
      type: "checkpoint.reverted",
      taskId,
      runId: targetRunId,
      timestamp: Date.now(),
      data: {
        targetRunId,
        mode,
        restoredRef: ref,
        discardedRunIds: discardedRuns.map((r) => r.id),
        reason,
      },
    });

    return {
      task: this.requireTask(taskId),
      restoredRef: ref,
      discardedRunIds: discardedRuns.map((r) => r.id),
    };
  }

  async createTask(input: CreateTaskInput): Promise<TaskLedger> {
    const taskId = `task_${randomUUID().slice(0, 8)}`;
    const now = Date.now();
    this.assertDagPathsAvailable(taskId, [input.repoPath]);

    let worktreePath = input.repoPath;
    let branchName = "HEAD";
    let workspaceMode: WorkspaceMode = input.workspaceMode ?? "isolated";
    let workspacePort: number | undefined;
    let detachedHead: boolean | undefined = input.detachedHead;

    if (input.reuseWorkspaceFromTaskId) {
      const donor = this.ledger.getTask(input.reuseWorkspaceFromTaskId);
      if (!donor || !donor.worktreePath || !existsSync(donor.worktreePath)) {
        throw new Error(`Cannot reuse workspace from task ${input.reuseWorkspaceFromTaskId}: worktree not available.`);
      }
      this.assertDagWorkspaceAvailable(donor);
      worktreePath = donor.worktreePath;
      branchName = donor.branchName;
      workspaceMode = donor.workspaceMode ?? "isolated";
      workspacePort = donor.workspacePort;
      detachedHead = donor.detachedHead;
    } else {
      const wt = await this.workspace.prepareWorktree(input.repoPath, taskId, input.baseBranch, {
        mode: workspaceMode,
        detached: input.detachedHead,
      });
      worktreePath = wt.worktreePath;
      branchName = wt.branchName;
      workspacePort = wt.port;
      detachedHead = wt.detachedHead;
    }

    const routingPolicy: RoutingPolicy = {
      ...this.config.defaultRoutingPolicy,
      ...input.routingPolicy,
      preferredOrder:
        input.routingPolicy?.preferredOrder ?? this.config.defaultRoutingPolicy.preferredOrder,
    };

    const task = this.ledger.createTask({
      id: taskId,
      repoPath: input.repoPath,
      worktreePath,
      branchName,
      workspaceMode,
      workspacePort,
      detachedHead,
      goal: input.goal,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      verifyCommand: input.verifyCommand,
      status: "PENDING",
      routingPolicy,
      budget: {
        maxCostUsd: input.maxCostUsd,
        maxTurns: input.maxTurns,
        spentCostUsd: 0,
        spentTurns: 0,
      },
      createdAt: now,
      updatedAt: now,
    });

    this.bus.emit({
      type: "task.created",
      taskId: task.id,
      timestamp: now,
      data: {
        goal: task.goal,
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        workspaceMode: task.workspaceMode,
        workspacePort: task.workspacePort,
        detachedHead: task.detachedHead,
      },
    });

    return task;
  }

  async runTask(taskId: string, options: RunTaskOptions = {}): Promise<TaskLedger> {
    return this.runTaskForOwner(taskId, options);
  }

  /** Scheduler-only operation: the opaque owner is never accepted from HTTP or Brain tools. */
  async runDagParentTask(taskId: string, owner: object, options: RunTaskOptions): Promise<TaskLedger> {
    if (!this.dag.isParentOwner(taskId, owner)) throw new TaskBusyError(taskId);
    return this.runTaskForOwner(taskId, options, owner);
  }

  private async runTaskForOwner(taskId: string, options: RunTaskOptions, owner?: object): Promise<TaskLedger> {
    try {
      await this.withTaskExecution(taskId, (execution) => this.runOwnedTask(taskId, options, execution), { dagOwner: owner });
    } catch (err) {
      if (!(err instanceof ExecutionCancelledError)) throw err;
    }
    return this.requireTask(taskId);
  }

  private runOwnedTask(taskId: string, options: RunTaskOptions, execution: TaskExecution): Promise<TaskLedger> {
    if (this.requireTask(taskId).workspaceMode === "local-inplace") {
      return this.withInPlaceWriteLock(() => this.runTaskInternal(taskId, options, execution), execution.controller.signal);
    }
    return this.runTaskInternal(taskId, options, execution);
  }

  private async runTaskInternal(taskId: string, options: RunTaskOptions, execution: TaskExecution): Promise<TaskLedger> {
    this.assertExecutionCurrent(execution);
    let task = await this.ensureTaskWorktree(taskId);
    this.assertExecutionCurrent(execution);
    execution.workspacePath = workspaceKey(task.worktreePath || task.repoPath);
    const role: AgentRole = options.role ?? "implement";
    const maxFailovers = task.routingPolicy.maxFailovers ?? 3;
    const excludedDrivers = new Set<string>(options.excludeDrivers ?? []);

    // Run typed `beforeDispatch` extension hooks (may rewrite driver/permission/instruction or block).
    let effectivePermissionMode: PermissionMode =
      task.workspaceMode === "local-readonly"
        ? "read-only"
        : (options.permissionMode ?? this.config.permissionMode);
    let effectiveRoleInstruction = options.roleInstruction;
    let explicitDriverId = options.driverId;
    try {
      const hookCtx = await this.hooks.runBeforeDispatch({
        task,
        role,
        driverId: explicitDriverId,
        permissionMode: effectivePermissionMode,
        instruction: effectiveRoleInstruction,
      });
      this.assertExecutionCurrent(execution);
      explicitDriverId = hookCtx.driverId;
      effectivePermissionMode = hookCtx.permissionMode;
      effectiveRoleInstruction = hookCtx.instruction;
    } catch (err) {
      if (err instanceof HookBlockedError) {
        this.bus.emit({
          type: "hook.blocked",
          taskId,
          timestamp: Date.now(),
          data: { hookName: err.hookName, stage: err.stage, message: err.message },
        });
      }
      throw err;
    }

    let currentHandoff = options.handoffPack;
    let failoverCount = 0;

    while (true) {
      this.assertExecutionCurrent(execution);
      task = this.requireTask(taskId);

      execution.phase = "routing";
      let selection: Awaited<ReturnType<DriverRouter["selectDriverWithDecision"]>>;
      const softExcluded = failoverCount === 0 ? (options.preferExcludeFirstAttempt ?? []) : [];
      if (!explicitDriverId && softExcluded.length > 0) {
        try {
          selection = await this.router.selectDriverWithDecision({
            role,
            policy: task.routingPolicy,
            excludeDrivers: [...excludedDrivers, ...softExcluded],
            signal: execution.controller.signal,
          });
        } catch (err) {
          this.assertExecutionCurrent(execution);
          if (!(err instanceof DriverSelectionError) || err.code !== "NO_AVAILABLE_DRIVERS") throw err;
          selection = await this.router.selectDriverWithDecision({
            role,
            policy: task.routingPolicy,
            excludeDrivers: [...excludedDrivers],
            signal: execution.controller.signal,
          });
        }
      } else {
        selection = await this.router.selectDriverWithDecision({
          role,
          policy: task.routingPolicy,
          explicitDriverId,
          excludeDrivers: [...excludedDrivers],
          signal: execution.controller.signal,
        });
      }
      explicitDriverId = undefined;
      this.assertExecutionCurrent(execution);
      const { driver, decision } = selection;
      execution.driverId = driver.profile.id;
      this.ledger.appendEvent({ taskId, driverId: driver.profile.id, eventType: "routing.selected", payload: decision });
      this.bus.emit({ type: "routing.selected", taskId, driverId: driver.profile.id,
        timestamp: decision.selectedAt, data: { ...decision } });
      if (failoverCount === 0) options.onDriverSelected?.(decision);
      this.assertExecutionCurrent(execution);
      execution.phase = "execution";

      if (currentHandoff && !currentHandoff.toDriver) {
        currentHandoff.toDriver = driver.profile.id;
        this.ledger.updateHandoffTarget(currentHandoff.id, driver.profile.id);
      }

      const repoMemory = this.ledger.listMemory(task.repoPath, 15);
      const basePrompt = currentHandoff
        ? renderHandoffPrompt(currentHandoff, role, effectiveRoleInstruction)
        : renderInitialPrompt(task, role, repoMemory);
      let prompt =
        !currentHandoff && effectiveRoleInstruction
          ? `${basePrompt}\n\n## Specific Instruction\n${effectiveRoleInstruction}`
          : basePrompt;
      const parent = task.parentTaskId ? this.ledger.getTask(task.parentTaskId) : undefined;
      if (parent?.acceptanceCriteria.length) {
        prompt += `\n\n## Parent Acceptance Criteria and Shared Constraints\n` +
          `Honor shared constraints while staying scoped to your own subtask. Overall acceptance is evaluated after integration.\n` +
          parent.acceptanceCriteria.map((criterion) => `- ${criterion}`).join("\n");
      }

      const outcome = await this.executeSingleRun({
        execution,
        task,
        driver,
        role,
        prompt,
        permissionMode: effectivePermissionMode,
        handoffInId: currentHandoff?.id,
      });

      this.assertExecutionCurrent(execution);

      await this.hooks.runAfterRun({
        task: this.requireTask(taskId),
        run: outcome.run,
        outcomeKind: outcome.kind,
      });
      this.assertExecutionCurrent(execution);

      if (outcome.kind === "completed") {
        // A clean completion proves this driver is healthy again; clear any stale cooldown
        // so resumed DAG downstream nodes don't stall on an outdated error/rate-limit cooldown.
        this.ledger.clearDriverCooldown(driver.profile.id);

        let verification: VerificationResult | undefined;
        if (
          !options.skipAutoVerify &&
          this.config.autoVerify &&
          task.verifyCommand &&
          role !== "review" &&
          role !== "research"
        ) {
          execution.phase = "verification";
          this.transitionTaskStatus(taskId, "VERIFYING", null, null);
          verification = await this.workspace.runVerification(
            task.worktreePath,
            task.verifyCommand,
            undefined,
            this.buildWorkspaceEnv(task),
            execution.controller.signal,
          );
          this.assertExecutionCurrent(execution);
          outcome.run.verifiedOk = verification.ok;
          this.ledger.updateRun(outcome.run);
          this.ledger.appendEvent({
            taskId,
            runId: outcome.run.id,
            driverId: driver.profile.id,
            eventType: "verification",
            payload: verification,
          });
          this.bus.emit({
            type: "verification.completed",
            taskId,
            runId: outcome.run.id,
            driverId: driver.profile.id,
            timestamp: Date.now(),
            data: { ok: verification.ok, exitCode: verification.exitCode, command: verification.command },
          });

          if (!verification.ok && failoverCount < maxFailovers) {
            const freshTask = this.requireTask(taskId);
            const osc = detectWorkspaceOscillation(freshTask.runs);
            if (osc.oscillating) {
              this.ledger.addDeadEnd({
                id: `de_${randomUUID().slice(0, 8)}`,
                taskId,
                runId: outcome.run.id,
                driver: driver.profile.id,
                approach: `Verification fix attempt by ${driver.profile.id}`,
                reason: osc.detail ?? "Workspace oscillation / zero-progress loop detected",
                createdAt: Date.now(),
              });
              this.bus.emit({
                type: "watchdog.alert",
                taskId,
                runId: outcome.run.id,
                driverId: driver.profile.id,
                timestamp: Date.now(),
                data: {
                  action: "failover",
                  reason: "LOOP_STUCK",
                  oscillationKind: osc.kind,
                  detail: osc.detail,
                },
              });

              // Switch away from the oscillating driver if another driver is registered; otherwise stop spinning.
              const hasAlternative = this.router
                .list()
                .some((d) => d.profile.id !== driver.profile.id && !excludedDrivers.has(d.profile.id));
              if (!hasAlternative) {
                this.recordExecutionFailure(execution, new Error(`Verification failed: ${verification.command}; ${osc.detail ?? "workspace oscillation"}; no alternative driver is available.`));
                return this.requireTask(taskId);
              }
              excludedDrivers.add(driver.profile.id);
            }

            failoverCount += 1;
            const snapshot = await this.workspace.captureSnapshot(
              task.worktreePath,
              task.branchName,
              verification,
            );
            this.assertExecutionCurrent(execution);
            currentHandoff = await this.handoffCompiler.compile({
              task: this.requireTask(taskId),
              fromDriver: driver.profile.id,
              reason: osc.oscillating ? "LOOP_STUCK" : "STAGE_TRANSITION",
              snapshot,
              recentEvents: this.ledger.getTaskEvents(taskId, 40),
              repoMemory,
              nextStepInstruction: osc.oscillating
                ? `Previous driver (${driver.profile.id}) hit workspace oscillation (${osc.detail}). Take a fresh approach and fix verification command \`${verification.command}\` (exit ${verification.exitCode}).`
                : `Verification command \`${verification.command}\` failed (exit ${verification.exitCode}). Diagnose the failure output and fix the issue.`,
            });
            this.assertExecutionCurrent(execution);
            this.ledger.saveHandoff(currentHandoff);
            continue;
          }
        }

        const nextStatus = verification && !verification.ok ? "FAILED" : "READY_FOR_HUMAN";

        // Zero-Diff Auto-GC (Claude Code pattern): if a standalone detached/research/review isolated worktree
        // finished with zero file changes and zero commits ahead of base, reclaim it automatically so disk stays clean.
        const latestAfter = this.requireTask(taskId);
        const eligibleForAutoGc =
          nextStatus === "READY_FOR_HUMAN" &&
          !latestAfter.parentTaskId &&
          (latestAfter.workspaceMode ?? "isolated") === "isolated" &&
          Boolean(latestAfter.worktreePath) &&
          latestAfter.worktreePath !== latestAfter.repoPath &&
          (latestAfter.detachedHead === true || role === "research" || role === "review");
        if (eligibleForAutoGc && this.workspace.hasWorkspaceChanges) {
          const hasChanges = await this.workspace
            .hasWorkspaceChanges(latestAfter.worktreePath)
            .catch(() => true);
          this.assertExecutionCurrent(execution);
          if (!hasChanges) {
            await this.workspace
              .removeWorktree(latestAfter.repoPath, latestAfter.worktreePath, latestAfter.branchName)
              .catch(() => undefined);
            this.ledger.updateTaskState(taskId, {
              worktreePath: "",
              workspacePort: null,
            });
            this.bus.emit({
              type: "workspace.auto_cleaned",
              taskId,
              timestamp: Date.now(),
              data: {
                reason: "zero_diff",
                role,
                previousWorktreePath: latestAfter.worktreePath,
                previousBranch: latestAfter.branchName,
              },
            });
          }
        }

        this.assertExecutionCurrent(execution);
        if (nextStatus === "FAILED") {
          this.recordExecutionFailure(execution, new Error(`Verification failed: ${verification!.command} (exit ${verification!.exitCode})`));
        } else {
          this.transitionTaskStatus(taskId, nextStatus, null, null);
        }
        return this.requireTask(taskId);
      }

      if (outcome.kind === "failover") {
        failoverCount += 1;
        excludedDrivers.add(driver.profile.id);

        const isQuotaReason =
          outcome.reason === "QUOTA_EXHAUSTED" || outcome.reason === "RATE_LIMITED";
        const effectiveCooldownSec = isQuotaReason
          ? Math.max(outcome.cooldownSec ?? 0, this.config.watchdog.defaultCooldownSec)
          : (outcome.cooldownSec ?? 0);

        if (effectiveCooldownSec > 0) {
          const cd = this.ledger.setDriverCooldown(
            driver.profile.id,
            outcome.detail ?? outcome.reason,
            effectiveCooldownSec,
          );
          this.bus.emit({
            type: "driver.cooldown",
            taskId,
            driverId: driver.profile.id,
            timestamp: Date.now(),
            data: { reason: cd.reason, untilTs: cd.untilTs },
          });
        }

        if (failoverCount > maxFailovers) {
          this.transitionTaskStatus(taskId, "FAILED", null, null);
          throw new Error(
            `Exceeded max failovers (${maxFailovers}) on task ${taskId}. Last failure (${driver.profile.id}): ${outcome.detail ?? outcome.reason}`,
          );
        }

        this.transitionTaskStatus(taskId, "HANDING_OFF", null, null);

        const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
        this.assertExecutionCurrent(execution);
        const pack = await this.handoffCompiler.compile({
          task: this.requireTask(taskId),
          fromDriver: driver.profile.id,
          reason: outcome.reason,
          snapshot,
          recentEvents: this.ledger.getTaskEvents(taskId, 50),
          repoMemory,
        });
        this.assertExecutionCurrent(execution);
        this.ledger.saveHandoff(pack);

        this.bus.emit({
          type: "handoff.triggered",
          taskId,
          driverId: driver.profile.id,
          timestamp: Date.now(),
          data: { handoffId: pack.id, reason: pack.reason, fromDriver: pack.fromDriver },
        });

        currentHandoff = pack;
        continue;
      }

      if (outcome.kind === "cancelled") {
        this.transitionTaskStatus(taskId, "CANCELLED", null, null);
        return this.requireTask(taskId);
      }

      this.transitionTaskStatus(taskId, "FAILED", null, null);
      throw new Error(outcome.detail ?? `Task ${taskId} aborted`);
    }
  }

  getActiveTaskIds(): string[] {
    return [...new Set([...this.activeExecutions.keys(), ...this.pendingHandoffs.keys(), ...this.dag.getReservedParentTaskIds()])];
  }

  async cancelTask(taskId: string, reason = "Cancelled by user"): Promise<TaskLedger> {
    const task = this.requireTask(taskId);
    const existingStop = this.stoppingTasks.get(taskId);
    this.cancellationVersions.set(taskId, this.getCancellationVersion(taskId) + 1);
    if (existingStop && task.status === "STOPPING") return task;
    const execution = this.activeExecutions.get(taskId);
    if (task.status === "STOPPING" && !execution && !this.dag.isParentReserved(taskId) && !this.pendingHandoffs.has(taskId)) {
      this.ledger.appendEvent({ taskId, eventType: "task.cancel_error",
        payload: { message: "Exit is unconfirmed after restart; no live execution handle is available. The workspace remains locked." } });
      return task;
    }
    const dagDone = this.dag.waitForParentIdle(taskId);
    const children = this.ledger.listChildTasks(taskId).filter((child) =>
      !["DONE", "CANCELLED", "FAILED", "READY_FOR_HUMAN"].includes(child.status) ||
      this.activeExecutions.has(child.id),
    );
    const hasActiveWork = Boolean(execution) || this.dag.isParentReserved(taskId) || children.length > 0;
    if (execution) execution.cancelReason = reason;
    // Publish intent BEFORE abort/interrupt. Interrupt is best-effort and must not block other cancellations.
    this.transitionTaskStatus(taskId, hasActiveWork ? "STOPPING" : "CANCELLED",
      hasActiveWork ? task.activeRunId : null, hasActiveWork ? task.activeDriverId : null);
    this.ledger.appendEvent({ taskId, eventType: "task.cancel_requested", payload: { reason, executionId: execution?.id } });
    execution?.controller.abort();
    const active = this.activeAbortControllers.get(taskId);
    if (active) {
      active.controller.abort();
      this.requestRunInterrupt(active);
    }
    // Each recursive call publishes its signal synchronously before returning its quick acknowledgement.
    await Promise.allSettled(children.map((child) => this.cancelTask(child.id, `Parent DAG ${taskId} cancelled: ${reason}`)));
    if (!hasActiveWork) {
      // Preserve the real cancellation event even for a pending task with no worker.
      this.ledger.appendEvent({ taskId, eventType: "task.cancelled", payload: { reason } });
      this.bus.emit({ type: "task.cancelled", taskId, timestamp: Date.now(), data: { reason } });
      return this.requireTask(taskId);
    }
    const childStops = children.map((child) => this.stoppingTasks.get(child.id)?.done);
    const stop = { reason, done: Promise.resolve() };
    const stopped = Promise.allSettled([execution?.done, dagDone, ...childStops]).then(() => {
      if (this.stoppingTasks.get(taskId) !== stop) return;
      // A newly authorized execution may already have started after the old one settled.
      if (this.requireTask(taskId).status === "STOPPING" && !this.activeExecutions.has(taskId)) {
        this.finishCancellation(taskId, reason);
      }
      this.stoppingTasks.delete(taskId);
    });
    stop.done = stopped;
    this.stoppingTasks.set(taskId, stop);
    return this.requireTask(taskId);
  }

  async cancelAll(reason = "Emergency stop all tasks"): Promise<string[]> {
    this.stopAllVersion += 1;
    const ids = new Set<string>(this.getActiveTaskIds());
    for (const task of this.ledger.listTasks(Number.MAX_SAFE_INTEGER)) {
      if (["RUNNING", "STOPPING", "VERIFYING", "HANDING_OFF", "INTEGRATING"].includes(task.status)) ids.add(task.id);
    }
    // An interrupt failure on one driver must never prevent stopping the remaining tasks.
    await Promise.allSettled([...ids].map((id) => this.cancelTask(id, reason)));
    return [...ids];
  }

  async mergeTask(
    taskId: string,
    options: { commitMessage?: string; cleanupAfterMerge?: boolean; force?: boolean } = {},
  ): Promise<{ result: MergeResult; task: TaskLedger }> {
    return this.mutateTaskWorkspace(taskId, (signal) => this.mergeTaskOwned(taskId, options, signal));
  }

  private async mergeTaskOwned(taskId: string,
    options: { commitMessage?: string; cleanupAfterMerge?: boolean; force?: boolean }, signal: AbortSignal): Promise<{ result: MergeResult; task: TaskLedger }> {
    const task = this.requireTask(taskId);
    if (
      task.status === "STOPPING" ||
      task.status === "RUNNING" ||
      task.status === "VERIFYING" ||
      task.status === "HANDING_OFF" ||
      task.status === "INTEGRATING"
    ) {
      throw new Error(`Cannot merge active task ${taskId} (status=${task.status}); stop or wait for it first.`);
    }

    if (!options.force) {
      const children = this.ledger.listChildTasks(taskId);
      const pendingChildren = children.filter((c) => !(c.status === "DONE" && Boolean(c.integratedAt)));
      if (pendingChildren.length > 0) {
        throw new Error(
          `Cannot merge DAG parent ${taskId}: ${pendingChildren.length}/${children.length} subtasks are not yet integrated (${pendingChildren.map((c) => `${c.dagKey ?? c.id}:${c.status}`).join(", ")}).`,
        );
      }
    }

    if (!options.force && task.verifyCommand) {
      const events = this.ledger.getTaskEvents(taskId, 80);
      const lastVer = [...events].reverse().find((e) => e.eventType === "verification");
      const verPayload = lastVer?.payload as VerificationResult | undefined;
      if (!verPayload || !verPayload.ok) {
        // Run objective verification right before merge if not yet green.
        const freshVer = await this.verifyForOwner(taskId, task.verifyCommand);
        if (!freshVer.ok) {
          throw new Error(
            `Merge blocked by verification gate (\`${task.verifyCommand}\` exited ${freshVer.exitCode}). Fix failures or pass force=true.`,
          );
        }
      }
    }

    let commitMessage =
      options.commitMessage?.trim() || `feat(${task.id}): ${task.goal.slice(0, 80)}`;
    const preMergeSnapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
    signal.throwIfAborted();
    try {
      const mergeHookCtx = await this.hooks.runBeforeMerge({
        task,
        snapshot: preMergeSnapshot,
        commitMessage,
        force: options.force === true,
      });
      commitMessage = mergeHookCtx.commitMessage;
    } catch (err) {
      if (err instanceof HookBlockedError) {
        this.bus.emit({
          type: "hook.blocked",
          taskId,
          timestamp: Date.now(),
          data: { hookName: err.hookName, stage: err.stage, message: err.message },
        });
      }
      throw err;
    }

    signal.throwIfAborted();
    const result = await this.workspace.mergeWorktree({
      repoPath: task.repoPath,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      commitMessage,
      cleanupAfterMerge: options.cleanupAfterMerge !== false,
    });

    this.ledger.appendEvent({
      taskId,
      eventType: "task.merged",
      payload: result,
    });

    if (result.ok) {
      this.transitionTaskStatus(taskId, "DONE", null, null);
      if (result.cleanedUp) {
        this.ledger.updateTaskState(taskId, { worktreePath: "", workspacePort: null });
      }
      this.bus.emit({
        type: "task.merged",
        taskId,
        timestamp: Date.now(),
        data: result as unknown as Record<string, unknown>,
      });
    }

    return { result, task: this.requireTask(taskId) };
  }

  /**
   * Codex-style "Apply to Local": previews an isolated worktree's changes onto the main repository
   * working directory after capturing a Hidden-Ref safety checkpoint for 1-click revert.
   */
  async applyTaskToLocal(taskId: string): Promise<{ result: ApplyLocalResult; task: TaskLedger }> {
    return this.mutateTaskWorkspace(taskId, (signal) => this.applyTaskToLocalOwned(taskId, signal));
  }

  private async applyTaskToLocalOwned(taskId: string, signal: AbortSignal): Promise<{ result: ApplyLocalResult; task: TaskLedger }> {
    const task = this.requireTask(taskId);
    if (!this.workspace.applyWorktreeToLocal) {
      throw new Error("Workspace adapter does not support applyWorktreeToLocal.");
    }
    const result = await this.withInPlaceWriteLock(() => {
      signal.throwIfAborted();
      return this.workspace.applyWorktreeToLocal!({
        repoPath: task.repoPath,
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        taskId: task.id,
      });
    }, signal);
    this.ledger.appendEvent({
      taskId,
      eventType: "workspace.applied_local",
      payload: result,
    });
    if (result.ok) {
      this.bus.emit({
        type: "workspace.applied_local",
        taskId,
        timestamp: Date.now(),
        data: result as unknown as Record<string, unknown>,
      });
    }
    return { result, task: this.requireTask(taskId) };
  }

  /**
   * Reverts the local main repository back to a safety Hidden-Ref checkpoint captured before `applyTaskToLocal`.
   */
  async revertLocalApply(repoPath: string, checkpointRef: string): Promise<{ ok: boolean; error?: string }> {
    return this.mutateWorkspacePaths([repoPath], () => this.withInPlaceWriteLock(() => this.workspace.restoreCheckpoint(repoPath, checkpointRef)));
  }

  /**
   * Codex-style "Create branch here": promotes a detached-HEAD isolated worktree to a named Git branch.
   */
  async promoteTaskBranch(
    taskId: string,
    branchName?: string,
  ): Promise<{ result: PromoteBranchResult; task: TaskLedger }> {
    return this.mutateTaskWorkspace(taskId, (signal) => this.promoteTaskBranchOwned(taskId, branchName, signal));
  }

  private async promoteTaskBranchOwned(taskId: string, branchName: string | undefined, signal: AbortSignal): Promise<{ result: PromoteBranchResult; task: TaskLedger }> {
    const task = this.requireTask(taskId);
    if (!this.workspace.promoteDetachedToBranch) {
      throw new Error("Workspace adapter does not support promoteDetachedToBranch.");
    }
    const targetBranch = branchName?.trim() || `kovra/${task.id}`;
    signal.throwIfAborted();
    const result = await this.workspace.promoteDetachedToBranch({
      repoPath: task.repoPath,
      worktreePath: task.worktreePath,
      branchName: targetBranch,
    });
    if (result.ok && result.branchName) {
      this.ledger.updateTaskState(taskId, {
        branchName: result.branchName,
        detachedHead: false,
      });
      this.bus.emit({
        type: "workspace.branch_created",
        taskId,
        timestamp: Date.now(),
        data: { branchName: result.branchName, previousBranch: result.previousBranch },
      });
    }
    return { result, task: this.requireTask(taskId) };
  }

  /**
   * Returns a Workspace-first overview grouping tasks into the primary Local workspace
   * and active Isolated Feature/DAG workspaces.
   */
  listWorkspaces(repoPath: string): {
    repoPath: string;
    projectConfig: ReturnType<NonNullable<WorkspaceAdapter["getWorkspaceProjectConfig"]>> | null;
    local: {
      worktreePath: string;
      readonlyTasks: TaskLedger[];
      inplaceTasks: TaskLedger[];
    };
    isolated: Array<{
      id: string;
      worktreePath: string;
      branchName: string;
      detachedHead: boolean;
      port?: number;
      existsOnDisk: boolean;
      primaryTask: TaskLedger;
      tasks: TaskLedger[];
      dagChildrenCount: number;
    }>;
  } {
    const allTasks = this.ledger.listTasks(100);
    const readonlyTasks: TaskLedger[] = [];
    const inplaceTasks: TaskLedger[] = [];
    const byWorktree = new Map<string, TaskLedger[]>();
    const childCounts = new Map<string, number>();

    for (const t of allTasks) {
      if (t.parentTaskId) {
        childCounts.set(t.parentTaskId, (childCounts.get(t.parentTaskId) ?? 0) + 1);
      }
    }

    for (const t of allTasks) {
      if (t.parentTaskId) continue; // DAG children live under their parent's workspace
      const mode = t.workspaceMode ?? (t.worktreePath === t.repoPath ? "local-inplace" : "isolated");
      if (mode === "local-readonly") {
        readonlyTasks.push(t);
      } else if (mode === "local-inplace") {
        inplaceTasks.push(t);
      } else {
        const key = t.worktreePath || `cleaned:${t.id}`;
        const list = byWorktree.get(key) ?? [];
        list.push(t);
        byWorktree.set(key, list);
      }
    }

    const isolated = [...byWorktree.entries()].map(([wtKey, tasks]) => {
      const primary = tasks[0];
      const realPath = wtKey.startsWith("cleaned:") ? "" : wtKey;
      return {
        id: primary.id,
        worktreePath: realPath,
        branchName: primary.branchName,
        detachedHead: Boolean(primary.detachedHead || primary.branchName === "detached"),
        port: primary.workspacePort,
        existsOnDisk: Boolean(realPath && existsSync(realPath)),
        primaryTask: primary,
        tasks,
        dagChildrenCount: childCounts.get(primary.id) ?? 0,
      };
    });

    return {
      repoPath,
      projectConfig: this.workspace.getWorkspaceProjectConfig?.(repoPath) ?? null,
      local: {
        worktreePath: repoPath,
        readonlyTasks,
        inplaceTasks,
      },
      isolated,
    };
  }

  async handoffTask(taskId: string, options: HandoffOptions = {}): Promise<{
    pack: HandoffPack;
    task: TaskLedger;
  }> {
    this.assertHandoffAvailable(taskId);
    const previous = this.activeExecutions.get(taskId);
    const reservation = {};
    this.pendingHandoffs.set(taskId, reservation);
    try {
      if (previous) {
        const expectedVersion = this.getCancellationVersion(taskId) + 1;
        const allVersion = this.stopAllVersion;
        await this.cancelTask(taskId, "Interrupted for manual handoff");
        await previous.done;
        if (this.getCancellationVersion(taskId) !== expectedVersion || this.stopAllVersion !== allVersion) {
          throw new ExecutionCancelledError("Manual handoff cancelled while waiting for the previous execution to exit");
        }
      }
      // The old execution has settled; transfer admission synchronously without opening a second writer.
      this.pendingHandoffs.delete(taskId);
      const result = await this.withTaskExecution(taskId, async (execution) => {
        const task = await this.ensureTaskWorktree(taskId);
        this.assertExecutionCurrent(execution);
        const fromDriver = task.activeDriverId ?? task.runs.at(-1)?.driverId ?? "human";

        this.transitionTaskStatus(taskId, "HANDING_OFF", null, null);

        const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
        this.assertExecutionCurrent(execution);
        const pack = await this.handoffCompiler.compile({
          task: this.requireTask(taskId),
          fromDriver,
          toDriver: options.toDriver,
          reason: options.reason ?? "MANUAL",
          snapshot,
          recentEvents: this.ledger.getTaskEvents(taskId, 50),
          repoMemory: this.ledger.listMemory(task.repoPath, 15),
          nextStepInstruction: options.nextStepInstruction,
        });
        this.assertExecutionCurrent(execution);
        this.ledger.saveHandoff(pack);

        this.bus.emit({
          type: "handoff.compiled",
          taskId,
          driverId: fromDriver,
          timestamp: Date.now(),
          data: { handoffId: pack.id, fromDriver, toDriver: options.toDriver, reason: pack.reason },
        });

        if (options.resumeImmediately !== false) {
          const updated = await this.runOwnedTask(taskId, {
            driverId: options.toDriver,
            role: options.role ?? "implement",
            handoffPack: pack,
            preferExcludeFirstAttempt: options.toDriver ? [] : [fromDriver],
          }, execution);
          return { pack, task: updated };
        }

        return { pack, task: this.requireTask(taskId) };
      });
      return { ...result, task: this.requireTask(taskId) };
    } finally {
      if (this.pendingHandoffs.get(taskId) === reservation) this.pendingHandoffs.delete(taskId);
    }
  }

  /**
   * Primitive 1: dispatch — assign a worker (with automatic Watchdog failover) for a focused instruction.
   */
  async dispatch(taskId: string, options: DispatchOptions = {}): Promise<TaskLedger> {
    try {
      await this.withTaskExecution(taskId, async (execution) => {
        const task = await this.ensureTaskWorktree(taskId);
        this.assertExecutionCurrent(execution);
        const hasPriorContext = task.runs.length > 0 || task.consultations.length > 0 || task.escalations.length > 0;
        let handoffPack: HandoffPack | undefined;

        if (hasPriorContext) {
          const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
          this.assertExecutionCurrent(execution);
          const consultNotes = task.consultations
            .slice(-3)
            .map((c) => `[Peer ${c.driverId}] Q: ${c.question}\nA: ${c.answer}`)
            .join("\n\n");
          const humanNotes = task.escalations
            .filter((e) => e.status === "RESOLVED")
            .map((e) => `[Human Answer] ${e.question} -> ${e.answer}`)
            .join("\n");

          const combinedInstruction = [
            options.instruction ?? "Continue advancing the task.",
            consultNotes ? `Recent peer consultation notes:\n${consultNotes}` : "",
            humanNotes ? `Human decisions:\n${humanNotes}` : "",
          ]
            .filter(Boolean)
            .join("\n\n");

          handoffPack = await this.handoffCompiler.compile({
            task,
            fromDriver: task.runs.at(-1)?.driverId ?? "router",
            toDriver: options.driverId,
            reason: "STAGE_TRANSITION",
            snapshot,
            recentEvents: this.ledger.getTaskEvents(taskId, 30),
            repoMemory: this.ledger.listMemory(task.repoPath, 12),
            nextStepInstruction: combinedInstruction,
          });
          this.assertExecutionCurrent(execution);
          this.ledger.saveHandoff(handoffPack);
        }

        return this.runOwnedTask(taskId, {
          driverId: options.driverId,
          role: options.role ?? "implement",
          permissionMode: options.permissionMode,
          handoffPack,
          roleInstruction: !handoffPack ? options.instruction : undefined,
          excludeDrivers: options.excludeDrivers,
          skipAutoVerify: options.skipAutoVerify,
          onDriverSelected: options.onDriverSelected,
        }, execution);
      });
    } catch (err) {
      if (!(err instanceof ExecutionCancelledError)) throw err;
    }
    return this.requireTask(taskId);
  }

  /**
   * Primitive 3: consult — lightweight read-only heterogeneous peer consultation ("ask a peer agent").
   * Automatically handles quota/rate-limit errors by placing the limited driver in cooldown and failing over
   * to another healthy peer rather than swallowing the error as "(no response)".
   */
  async consult(taskId: string, options: ConsultOptions): Promise<ConsultationRecord> {
    const task = this.requireTask(taskId);
    const lastDriver = task.runs.at(-1)?.driverId;
    const snapshot =
      options.includeDiff !== false
        ? await this.workspace.captureSnapshot(task.worktreePath, task.branchName)
        : undefined;

    const useChinese = /[\u4e00-\u9fff]/.test(`${task.goal}\n${options.question}`);
    const promptParts = [
      `# Kovra Peer Consultation (Read-Only)`,
      `Task Goal: ${task.goal}`,
      "",
      `## Question from Peer/Router`,
      options.question,
      "",
      `Instructions: Do NOT modify files. Provide concise, concrete, high-signal technical advice. ${
        useChinese
          ? "Write your entire response in clear Simplified Chinese (keep code identifiers and paths as-is)."
          : "Respond in the same language as the question."
      }`,
    ];

    if (snapshot && (snapshot.changedFiles.length > 0 || snapshot.diffExcerpt)) {
      promptParts.push(
        "",
        "## Current Workspace Snapshot",
        `Changed files: ${snapshot.changedFiles.join(", ") || "(none)"}`,
      );
      if (snapshot.untrackedFiles.length > 0) {
        promptParts.push(`New untracked files: ${snapshot.untrackedFiles.join(", ")}`);
      }
      if (snapshot.diffExcerpt) {
        promptParts.push("```diff", snapshot.diffExcerpt, "```");
      }
    }
    const promptText = promptParts.join("\n");

    const triedDrivers = new Set<string>();
    const failoverNotes: string[] = [];
    let explicitDriverId = options.driverId;
    let lastFailure = "No available peer driver returned a valid response";

    for (let attempt = 0; attempt < 3; attempt += 1) {
      let driver: AgentDriver;
      try {
        if (explicitDriverId) {
          driver = await this.router.selectDriver({
            role: "review",
            policy: task.routingPolicy,
            explicitDriverId,
          });
          explicitDriverId = undefined;
        } else {
          // Prefer a heterogeneous peer (different from lastDriver and not yet tried).
          const preferExcluded = new Set<string>(triedDrivers);
          if (lastDriver) preferExcluded.add(lastDriver);
          try {
            driver = await this.router.selectDriver({
              role: "review",
              policy: task.routingPolicy,
              excludeDrivers: [...preferExcluded],
            });
          } catch {
            // Fallback to any healthy driver not yet tried (e.g. independent read-only review on same engine).
            driver = await this.router.selectDriver({
              role: "review",
              policy: task.routingPolicy,
              excludeDrivers: [...triedDrivers],
            });
          }
        }
      } catch (selectErr) {
        if (attempt > 0) {
          throw new Error(
            `Peer consultation failed after trying [${[...triedDrivers].join(", ")}]: ${lastFailure}`,
          );
        }
        throw selectErr;
      }

      triedDrivers.add(driver.profile.id);
      const runId = `cns_${randomUUID().slice(0, 8)}`;

      this.bus.emit({
        type: "consult.started",
        taskId,
        runId,
        driverId: driver.profile.id,
        timestamp: Date.now(),
        data: { question: options.question, attempt: attempt + 1 },
      });

      const controller = new AbortController();
      const inactivityTimeoutMs = Math.max(60_000, this.config.watchdog.stallTimeoutMs);
      const totalTimeoutMs = Math.max(300_000, inactivityTimeoutMs * 3);
      let timedOut = false;
      const triggerTimeout = (): void => {
        timedOut = true;
        controller.abort();
        void driver.interrupt?.(runId);
      };
      let idleTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
      const resetIdleTimer = (): void => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(triggerTimeout, inactivityTimeoutMs);
      };
      const hardTimer = setTimeout(triggerTimeout, totalTimeoutMs);

      let answer = "";
      let sawCompleted = false;
      let quotaFailure: { message: string; retryAfterSec?: number } | undefined;
      let fatalError: string | undefined;

      try {
        const stream = driver.startRun({
          runId,
          taskId,
          worktreePath: task.worktreePath,
          prompt: promptText,
          role: "review",
          permissionMode: "read-only",
          signal: controller.signal,
        });

        for await (const event of stream) {
          resetIdleTimer();
          if (event.type === "message") {
            answer = event.text;
          } else if (event.type === "completed") {
            sawCompleted = true;
            if (event.summary) {
              answer = event.summary;
            }
          } else if (event.type === "permission_request") {
            const allow = event.risk === "low";
            await driver.respondPermission?.(runId, event.requestId, allow);
          } else if (event.type === "quota_error") {
            quotaFailure = { message: event.rawMessage, retryAfterSec: event.retryAfterSec };
            controller.abort();
            await driver.interrupt?.(runId);
            break;
          } else if (event.type === "error") {
            if (isQuotaErrorMessage(event.message)) {
              quotaFailure = { message: event.message };
              controller.abort();
              await driver.interrupt?.(runId);
              break;
            }
            if (event.fatal) {
              fatalError = event.message;
              break;
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isQuotaErrorMessage(msg)) {
          quotaFailure = { message: msg };
        } else {
          fatalError = msg;
        }
      } finally {
        clearTimeout(idleTimer);
        clearTimeout(hardTimer);
      }

      if (timedOut && !sawCompleted) {
        lastFailure = `${driver.profile.id} consultation timed out before final answer`;
        failoverNotes.push(lastFailure);
        continue;
      }

      if (quotaFailure) {
        const cooldownSec = Math.max(
          quotaFailure.retryAfterSec ?? 0,
          this.config.watchdog.defaultCooldownSec,
        );
        const cd = this.ledger.setDriverCooldown(driver.profile.id, quotaFailure.message, cooldownSec);
        this.bus.emit({
          type: "watchdog.alert",
          taskId,
          runId,
          driverId: driver.profile.id,
          timestamp: Date.now(),
          data: { action: "failover", reason: "RATE_LIMITED", detail: quotaFailure.message },
        });
        this.bus.emit({
          type: "driver.cooldown",
          taskId,
          driverId: driver.profile.id,
          timestamp: Date.now(),
          data: { reason: cd.reason, untilTs: cd.untilTs },
        });
        lastFailure = `${driver.profile.id} rate-limited: ${quotaFailure.message}`;
        failoverNotes.push(lastFailure);
        continue;
      }

      if (fatalError) {
        lastFailure = `${driver.profile.id} error: ${fatalError}`;
        failoverNotes.push(lastFailure);
        continue;
      }

      const trimmed = answer.trim();
      if (!trimmed) {
        lastFailure = `${driver.profile.id} returned empty response`;
        failoverNotes.push(lastFailure);
        continue;
      }

      const finalAnswer =
        failoverNotes.length > 0
          ? `[Failover note: ${failoverNotes.join("; ")} — answered by ${driver.profile.id}]\n\n${trimmed}`
          : trimmed;

      const record: ConsultationRecord = {
        id: `consult_${randomUUID().slice(0, 8)}`,
        taskId,
        driverId: driver.profile.id,
        question: options.question,
        answer: finalAnswer,
        createdAt: Date.now(),
      };

      this.ledger.addConsultation(record);
      this.ledger.appendEvent({
        taskId,
        driverId: driver.profile.id,
        eventType: "consult.completed",
        payload: record,
      });
      this.bus.emit({
        type: "consult.completed",
        taskId,
        driverId: driver.profile.id,
        timestamp: record.createdAt,
        data: { consultationId: record.id, question: record.question, answer: record.answer },
      });

      return record;
    }

    throw new Error(`Peer consultation failed on task ${taskId}: ${lastFailure}`);
  }

  /**
   * Primitive 4: verify — run an objective verification command inside the task's worktree.
   * Safe to invoke even while a background run is active (will not clobber RUNNING state).
   */
  async verify(taskId: string, command?: string): Promise<VerificationResult> {
    this.assertNoWorkspaceMutation(this.requireTask(taskId));
    return this.verifyForOwner(taskId, command);
  }

  async verifyDagParent(taskId: string, owner: object, command: string): Promise<VerificationResult> {
    if (!this.dag.isParentOwner(taskId, owner)) throw new TaskBusyError(taskId);
    return this.verifyForOwner(taskId, command, owner);
  }

  private async verifyForOwner(taskId: string, command?: string, owner?: object): Promise<VerificationResult> {
    const task = this.requireTask(taskId);
    this.assertDagWorkspaceAvailable(task, owner);
    if (task.status === "STOPPING") throw new TaskBusyError(taskId);
    const cmd = command ?? task.verifyCommand;
    if (!cmd) throw new Error(`No verification command provided or configured for task ${taskId}`);
    const active = this.activeExecutions.get(taskId);
    const verifyOwned = async (execution: TaskExecution, ownStatus: boolean): Promise<VerificationResult> => {
      this.assertExecutionCurrent(execution);
      const priorStatus = this.requireTask(taskId).status;
      if (ownStatus) {
        execution.phase = "verification";
        this.transitionTaskStatus(taskId, "VERIFYING", null, null);
      }
      let result = await this.workspace.runVerification(task.worktreePath, cmd, undefined,
        this.buildWorkspaceEnv(task), execution.controller.signal);
      if (execution.controller.signal.aborted) {
        return { ...result, ok: false, exitCode: -1,
          stderr: `${result.stderr}\n${execution.cancelReason ?? "Verification cancelled"}`.trim() };
      }
      this.assertExecutionCurrent(execution);
      this.ledger.appendEvent({ taskId, eventType: "verification", payload: result });
      this.bus.emit({ type: "verification.completed", taskId, timestamp: result.ranAt,
        data: { ok: result.ok, exitCode: result.exitCode, command: result.command } });
      if (ownStatus) {
        const nextStatus = priorStatus === "VERIFYING" || priorStatus === "PENDING"
          ? (result.ok ? "READY_FOR_HUMAN" : "FAILED") : priorStatus;
        if (nextStatus === "FAILED" && !result.ok) {
          this.recordExecutionFailure(execution, new Error(`Verification failed: ${result.command} (exit ${result.exitCode})`));
        } else {
          // Keeping an earlier FAILED state is not evidence of a new failure.
          this.transitionTaskStatus(taskId, nextStatus, null, null);
        }
      }
      return result;
    };
    if (!active) return this.withTaskExecution(taskId, (execution) => verifyOwned(execution, true), { dagOwner: owner });
    this.assertExecutionCurrent(active);
    const operation = verifyOwned(active, false);
    active.operations.add(operation);
    try { return await operation; }
    finally { active.operations.delete(operation); }
  }

  /**
   * Primitive 5: escalate — pause task and request human decision/approval.
   */
  escalate(taskId: string, options: EscalateOptions): EscalationEntry {
    this.requireTask(taskId);
    const entry: EscalationEntry = {
      id: `esc_${randomUUID().slice(0, 8)}`,
      taskId,
      question: options.question,
      reason: options.reason,
      options: options.options,
      status: "OPEN",
      createdAt: Date.now(),
    };
    this.ledger.addEscalation(entry);
    this.transitionTaskStatus(taskId, "WAITING_APPROVAL", null, null);
    this.ledger.appendEvent({
      taskId,
      eventType: "escalation.opened",
      payload: entry,
    });
    this.bus.emit({
      type: "escalation.opened",
      taskId,
      timestamp: entry.createdAt,
      data: { escalationId: entry.id, question: entry.question, options: entry.options, reason: entry.reason },
    });
    void this.hooks.runOnEscalation({ task: this.requireTask(taskId), escalation: entry });
    return entry;
  }

  resolveEscalation(taskId: string, answer: string, escalationId?: string): EscalationEntry {
    const task = this.requireTask(taskId);
    const target = escalationId
      ? task.escalations.find((e) => e.id === escalationId)
      : [...task.escalations].reverse().find((e) => e.status === "OPEN");
    if (!target) {
      throw new Error(`No open escalation found for task ${taskId}`);
    }
    this.ledger.resolveEscalation(target.id, answer);
    this.transitionTaskStatus(taskId, "PENDING", null, null);
    const resolved: EscalationEntry = {
      ...target,
      status: "RESOLVED",
      answer,
      resolvedAt: Date.now(),
    };
    this.ledger.appendEvent({
      taskId,
      eventType: "escalation.resolved",
      payload: resolved,
    });
    this.bus.emit({
      type: "escalation.resolved",
      taskId,
      timestamp: resolved.resolvedAt!,
      data: { escalationId: resolved.id, answer },
    });
    return resolved;
  }

  async runPipeline(taskId: string, stages: WorkflowStageSpec[]): Promise<TaskLedger> {
    try {
      await this.withTaskExecution(taskId, async (execution) => {
        let task = this.requireTask(taskId);
        let lastDriver: string | undefined;

        for (const stage of stages) {
          this.assertExecutionCurrent(execution);
          const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
          this.assertExecutionCurrent(execution);
          const pack = lastDriver
            ? await this.handoffCompiler.compile({
                task: this.requireTask(taskId),
                fromDriver: lastDriver,
                toDriver: stage.driverId,
                reason: "STAGE_TRANSITION",
                snapshot,
                recentEvents: this.ledger.getTaskEvents(taskId, 40),
                repoMemory: this.ledger.listMemory(task.repoPath, 15),
                nextStepInstruction: stage.promptTemplate ?? `Execute stage "${stage.name}" as ${stage.role}.`,
              })
            : undefined;

          this.assertExecutionCurrent(execution);
          if (pack) {
            this.ledger.saveHandoff(pack);
          }

          task = await this.runOwnedTask(taskId, {
            driverId: stage.driverId,
            role: stage.role,
            permissionMode: stage.permissionMode,
            handoffPack: pack,
            roleInstruction: stage.promptTemplate,
            excludeDrivers: stage.excludeDrivers,
          }, execution);
          this.assertExecutionCurrent(execution);

          lastDriver = task.runs.at(-1)?.driverId;
        }

      });
    } catch (err) {
      if (!(err instanceof ExecutionCancelledError)) throw err;
    }
    return this.requireTask(taskId);
  }

  async runCrossReview(taskId: string, options: CrossReviewOptions = {}): Promise<TaskLedger> {
    try {
      await this.withTaskExecution(taskId, async (execution) => {
        const task = this.requireTask(taskId);
        const implementerId = options.implementerDriver ?? task.runs.at(-1)?.driverId;
        const maxRounds = options.maxRounds ?? 2;

        for (let round = 1; round <= maxRounds; round += 1) {
          this.assertExecutionCurrent(execution);
          const currentTask = this.requireTask(taskId);
          const snapshot = await this.workspace.captureSnapshot(currentTask.worktreePath, currentTask.branchName);
          this.assertExecutionCurrent(execution);
          const reviewPack = await this.handoffCompiler.compile({
            task: currentTask,
            fromDriver: implementerId ?? "implementer",
            toDriver: options.reviewerDriver,
            reason: "STAGE_TRANSITION",
            snapshot,
            recentEvents: this.ledger.getTaskEvents(taskId, 30),
            repoMemory: this.ledger.listMemory(currentTask.repoPath, 10),
            nextStepInstruction:
              "Perform a strict code review of the current workspace diff against the goal and acceptance criteria. " +
              "Do NOT edit files. If everything is solid, include `[REVIEW_APPROVED]` in your final response. " +
              "Otherwise include `[REVIEW_CHANGES_REQUESTED]` followed by concrete, actionable defects.",
          });
          this.assertExecutionCurrent(execution);
          this.ledger.saveHandoff(reviewPack);

          await this.runOwnedTask(taskId, {
            driverId: options.reviewerDriver,
            role: "review",
            permissionMode: "read-only",
            handoffPack: reviewPack,
            excludeDrivers: !options.reviewerDriver && implementerId ? [implementerId] : [],
          }, execution);
          this.assertExecutionCurrent(execution);

          const afterReview = this.requireTask(taskId);
          const reviewRun = afterReview.runs.at(-1);
          const reviewSummary = reviewRun?.summary ?? "";

          if (/\[REVIEW_APPROVED\]/i.test(reviewSummary) || !/\[REVIEW_CHANGES_REQUESTED\]/i.test(reviewSummary)) {
            return afterReview;
          }

          const fixSnapshot = await this.workspace.captureSnapshot(afterReview.worktreePath, afterReview.branchName);
          this.assertExecutionCurrent(execution);
          const fixPack = await this.handoffCompiler.compile({
            task: afterReview,
            fromDriver: reviewRun?.driverId ?? "reviewer",
            toDriver: implementerId,
            reason: "REVIEW_FEEDBACK",
            snapshot: fixSnapshot,
            recentEvents: this.ledger.getTaskEvents(taskId, 30),
            repoMemory: this.ledger.listMemory(afterReview.repoPath, 10),
            nextStepInstruction: `Address the following cross-model code review findings (round ${round}/${maxRounds}):\n\n${reviewSummary}`,
          });
          this.assertExecutionCurrent(execution);
          this.ledger.saveHandoff(fixPack);

          await this.runOwnedTask(taskId, {
            driverId: implementerId,
            role: "fix",
            handoffPack: fixPack,
          }, execution);
        }

      });
    } catch (err) {
      if (!(err instanceof ExecutionCancelledError)) throw err;
    }
    return this.requireTask(taskId);
  }

  private async executeSingleRun(params: {
    execution: TaskExecution;
    task: TaskLedger;
    driver: AgentDriver;
    role: AgentRole;
    prompt: string;
    permissionMode: PermissionMode;
    handoffInId?: string;
  }): Promise<
    | { kind: "completed"; run: RunRecord }
    | { kind: "failover"; run: RunRecord; reason: HandoffReason; detail?: string; cooldownSec?: number }
    | { kind: "cancelled"; run: RunRecord; detail?: string }
    | { kind: "aborted"; run: RunRecord; detail?: string }
  > {
    this.assertExecutionCurrent(params.execution);
    const runId = `run_${randomUUID().slice(0, 8)}`;
    const run: RunRecord = {
      id: runId,
      taskId: params.task.id,
      driverId: params.driver.profile.id,
      role: params.role,
      status: "RUNNING",
      startedAt: Date.now(),
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      handoffInId: params.handoffInId,
    };

    const controller = new AbortController();
    const active = { controller, driver: params.driver, runId, execution: params.execution };
    this.activeAbortControllers.set(params.task.id, active);
    const onCancel = () => {
      controller.abort();
      this.requestRunInterrupt(active);
    };
    params.execution.controller.signal.addEventListener("abort", onCancel, { once: true });
    const finishInterrupted = (): { kind: "cancelled" | "aborted"; run: RunRecord; detail: string } => {
      run.status = "INTERRUPTED";
      run.endedAt = Date.now();
      run.errorMessage = params.execution.cancelReason ?? "Interrupted by orchestrator";
      this.ledger.updateRun(run);
      this.bus.emit({ type: "run.finished", taskId: params.task.id, runId,
        driverId: params.driver.profile.id, timestamp: run.endedAt,
        data: { status: run.status, summary: run.errorMessage } });
      return { kind: params.execution.cancelReason !== undefined ? "cancelled" : "aborted", run, detail: run.errorMessage };
    };

    this.ledger.createRun(run);
    this.transitionTaskStatus(params.task.id, "RUNNING", runId, params.driver.profile.id);

    this.bus.emit({
      type: "run.started",
      taskId: params.task.id,
      runId,
      driverId: params.driver.profile.id,
      timestamp: run.startedAt,
      data: { role: params.role, handoffInId: params.handoffInId, executionId: params.execution.id },
    });

    const watchdog = new RunWatchdog(this.config.watchdog);
    let stalled = false;
    const stallTimer = setInterval(() => {
      if (watchdog.isStalled()) {
        stalled = true;
        controller.abort();
        this.requestRunInterrupt(active);
      }
    }, Math.min(5000, Math.max(500, Math.floor(this.config.watchdog.stallTimeoutMs / 4))));

    let lastMessage = "";
    let finalSummary = "";

    try {
      if (params.task.worktreePath) {
        const baseCp = await this.workspace
          .captureCheckpoint({
            worktreePath: params.task.worktreePath,
            taskId: params.task.id,
            checkpointName: `${runId}-base`,
            message: `kovra pre-run checkpoint ${runId} (${params.driver.profile.id}/${params.role})`,
          })
          .catch(() => ({ ok: false as const }));
        if (controller.signal.aborted) return finishInterrupted();
        if (baseCp.ok && baseCp.ref) {
          run.baseCheckpointRef = baseCp.ref;
          this.ledger.updateRun(run);
        }
      }
      const stream = params.driver.startRun({
        runId,
        taskId: params.task.id,
        worktreePath: params.task.worktreePath,
        prompt: params.prompt,
        role: params.role,
        permissionMode: params.permissionMode,
        maxBudgetUsd: params.task.budget.maxCostUsd,
        env: this.buildWorkspaceEnv(params.task),
        signal: controller.signal,
      });

      for await (const event of stream) {
        this.recordNormalizedEvent(params.task.id, run, event);
        if (controller.signal.aborted) {
          if (event.type === "permission_request") await params.driver.respondPermission?.(runId, event.requestId, false);
          if (event.type === "usage") {
            run.usage.inputTokens += event.inputTokens;
            run.usage.outputTokens += event.outputTokens;
            run.usage.costUsd += event.costUsd ?? 0;
          }
          continue;
        }

        if (event.type === "message") {
          lastMessage = event.text;
          this.extractStructuredAnnotations(params.task.id, run, event.text);
        } else if (event.type === "completed") {
          finalSummary = event.summary || lastMessage;
          this.extractStructuredAnnotations(params.task.id, run, finalSummary);
        } else if (event.type === "usage") {
          run.usage.inputTokens += event.inputTokens;
          run.usage.outputTokens += event.outputTokens;
          run.usage.costUsd += event.costUsd ?? 0;
          const current = this.requireTask(params.task.id);
          this.ledger.updateTaskState(params.task.id, {
            budget: {
              ...current.budget,
              spentCostUsd: current.budget.spentCostUsd + (event.costUsd ?? 0),
              spentTurns: current.budget.spentTurns + 1,
            },
          });
        } else if (event.type === "permission_request") {
          const allow =
            params.permissionMode === "full-auto" ||
            (params.permissionMode === "workspace-write" && event.risk !== "high");
          await params.driver.respondPermission?.(runId, event.requestId, allow);
        }

        const currentBudget = this.requireTask(params.task.id).budget;
        const verdict = watchdog.inspectEvent(event, currentBudget);

        if (verdict.action === "failover") {
          controller.abort();
          await params.driver.interrupt?.(runId);

          run.status =
            verdict.reason === "QUOTA_EXHAUSTED" || verdict.reason === "RATE_LIMITED"
              ? "FAILED_QUOTA"
              : verdict.reason === "LOOP_STUCK"
                ? "FAILED_LOOP"
                : "FAILED_ERROR";
          run.endedAt = Date.now();
          run.errorMessage = verdict.detail;
          await this.capturePostRunCheckpoint(params.task, run);
          if (params.execution.cancelReason !== undefined) return finishInterrupted();
          this.ledger.updateRun(run);

          this.bus.emit({
            type: "watchdog.alert",
            taskId: params.task.id,
            runId,
            driverId: params.driver.profile.id,
            timestamp: run.endedAt,
            data: { action: "failover", reason: verdict.reason, detail: verdict.detail },
          });
          await this.hooks.runOnWatchdogAlert({
            taskId: params.task.id,
            runId,
            driverId: params.driver.profile.id,
            reason: verdict.reason ?? "ERROR_RECOVERY",
            detail: verdict.detail,
          });

          return {
            kind: "failover",
            run,
            reason: verdict.reason ?? "ERROR_RECOVERY",
            detail: verdict.detail,
            cooldownSec: verdict.cooldownSec,
          };
        }

        if (verdict.action === "abort") {
          controller.abort();
          await params.driver.interrupt?.(runId);
          run.status = "FAILED_ERROR";
          run.endedAt = Date.now();
          run.errorMessage = verdict.detail;
          await this.capturePostRunCheckpoint(params.task, run);
          if (params.execution.cancelReason !== undefined) return finishInterrupted();
          this.ledger.updateRun(run);
          return { kind: "aborted", run, detail: verdict.detail };
        }
      }

      if (params.execution.cancelReason !== undefined) return finishInterrupted();
      if (stalled) {
        run.status = "FAILED_STALL";
        run.endedAt = Date.now();
        run.errorMessage = `Stalled for more than ${this.config.watchdog.stallTimeoutMs}ms`;
        await this.capturePostRunCheckpoint(params.task, run);
        if (params.execution.cancelReason !== undefined) return finishInterrupted();
        this.ledger.updateRun(run);
        return {
          kind: "failover",
          run,
          reason: "STALL_TIMEOUT",
          detail: run.errorMessage,
          cooldownSec: 60,
        };
      }

      if (controller.signal.aborted) return finishInterrupted();

      run.status = "COMPLETED";
      run.endedAt = Date.now();
      run.summary = finalSummary || lastMessage || "Completed run.";
      await this.capturePostRunCheckpoint(params.task, run);
      if (params.execution.cancelReason !== undefined) return finishInterrupted();
      this.ledger.updateRun(run);

      this.bus.emit({
        type: "run.finished",
        taskId: params.task.id,
        runId,
        driverId: params.driver.profile.id,
        timestamp: run.endedAt,
        data: { status: run.status, summary: run.summary, checkpointRef: run.checkpointRef },
      });

      return { kind: "completed", run };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      run.endedAt = Date.now();
      if (params.execution.cancelReason !== undefined) return finishInterrupted();
      if (stalled) {
        run.status = "FAILED_STALL";
        run.errorMessage = `Stalled for more than ${this.config.watchdog.stallTimeoutMs}ms`;
        await this.capturePostRunCheckpoint(params.task, run);
        if (params.execution.cancelReason !== undefined) return finishInterrupted();
        this.ledger.updateRun(run);
        return {
          kind: "failover",
          run,
          reason: "STALL_TIMEOUT",
          detail: run.errorMessage,
          cooldownSec: 60,
        };
      }
      if (controller.signal.aborted) return finishInterrupted();
      run.status = "FAILED_ERROR";
      run.errorMessage = message;
      await this.capturePostRunCheckpoint(params.task, run);
      if (params.execution.cancelReason !== undefined) return finishInterrupted();
      this.ledger.updateRun(run);
      return {
        kind: "failover",
        run,
        reason: "ERROR_RECOVERY",
        detail: message,
        cooldownSec: 30,
      };
    } finally {
      clearInterval(stallTimer);
      params.execution.controller.signal.removeEventListener("abort", onCancel);
      if (this.activeAbortControllers.get(params.task.id) === active) this.activeAbortControllers.delete(params.task.id);
    }
  }

  private async capturePostRunCheckpoint(task: TaskLedger, run: RunRecord): Promise<void> {
    if (!task.worktreePath || this.activeExecutions.get(task.id)?.controller.signal.aborted) return;
    try {
      const cp = await this.workspace.captureCheckpoint({
        worktreePath: task.worktreePath,
        taskId: task.id,
        checkpointName: run.id,
        message: `kovra post-run checkpoint ${run.id} (${run.driverId}/${run.role} ${run.status})`,
      });
      if (cp.ok && cp.ref) {
        run.checkpointRef = cp.ref;
        run.checkpointTreeSha = cp.treeSha;
        this.bus.emit({
          type: "checkpoint.captured",
          taskId: task.id,
          runId: run.id,
          driverId: run.driverId,
          timestamp: Date.now(),
          data: { ref: cp.ref, commitSha: cp.commitSha, treeSha: cp.treeSha },
        });
      }
    } catch {
      // Checkpointing is best-effort for non-git workspaces.
    }
  }

  private recordNormalizedEvent(taskId: string, run: RunRecord, event: NormalizedAgentEvent): void {
    this.ledger.appendEvent({
      taskId,
      runId: run.id,
      driverId: run.driverId,
      eventType: event.type,
      payload: event,
    });
    this.bus.emit({
      type: "run.event",
      taskId,
      runId: run.id,
      driverId: run.driverId,
      timestamp: Date.now(),
      data: event as unknown as Record<string, unknown>,
    });
  }

  private extractStructuredAnnotations(taskId: string, run: RunRecord, text: string): void {
    const current = this.requireTask(taskId);
    const existingDecisions = new Set(current.decisions.map((d) => d.summary.trim()));
    const existingDeadEnds = new Set(
      current.deadEnds.map((d) => `${d.approach.trim()}|${d.reason.trim()}`),
    );

    for (const match of text.matchAll(DECISION_REGEX)) {
      const summary = match[1]?.trim();
      if (summary && !existingDecisions.has(summary)) {
        existingDecisions.add(summary);
        this.ledger.addDecision({
          id: `dec_${randomUUID().slice(0, 8)}`,
          taskId,
          runId: run.id,
          authorDriver: run.driverId,
          summary,
          createdAt: Date.now(),
        });
      }
    }
    for (const match of text.matchAll(DEAD_END_REGEX)) {
      const approach = match[1]?.trim();
      const reason = match[2]?.trim();
      const key = approach && reason ? `${approach}|${reason}` : "";
      if (approach && reason && !existingDeadEnds.has(key)) {
        existingDeadEnds.add(key);
        this.ledger.addDeadEnd({
          id: `de_${randomUUID().slice(0, 8)}`,
          taskId,
          runId: run.id,
          driver: run.driverId,
          approach,
          reason,
          createdAt: Date.now(),
        });
      }
    }
  }

  /**
   * Ensures a task has an actual isolated worktree on disk before running, handing off, or verifying.
   * Crucially guards lazily-provisioned DAG child nodes (`worktreePath === ""`) when invoked directly
   * outside the DAG scheduler, branching cleanly from the parent integration branch HEAD.
   */
  async ensureTaskWorktree(taskId: string): Promise<TaskLedger> {
    const task = this.requireTask(taskId);
    if (task.workspaceMode === "local-readonly" || task.workspaceMode === "local-inplace") {
      if (!task.worktreePath) {
        this.ledger.updateTaskState(task.id, { worktreePath: task.repoPath });
        return this.requireTask(task.id);
      }
      return task;
    }
    if (task.worktreePath && existsSync(task.worktreePath)) {
      return task;
    }
    this.assertDagWorkspaceAvailable(task);
    const parent = task.parentTaskId ? this.ledger.getTask(task.parentTaskId) : undefined;
    const baseBranch = parent?.branchName || undefined;
    const wt = await this.workspace.prepareWorktree(task.repoPath, task.id, baseBranch, {
      mode: "isolated",
      detached: task.detachedHead,
    });
    this.ledger.updateTaskState(task.id, {
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      workspacePort: wt.port ?? null,
      detachedHead: wt.detachedHead ?? false,
    });
    return this.requireTask(task.id);
  }

  private transitionTaskStatus(
    taskId: string,
    status: TaskLedger["status"],
    activeRunId: string | null | undefined,
    activeDriverId: string | null | undefined,
  ): void {
    const execution = this.activeExecutions.get(taskId);
    if (execution?.cancelReason !== undefined && status !== "STOPPING" && status !== "CANCELLED") {
      throw new ExecutionCancelledError(execution.cancelReason);
    }
    this.ledger.updateTaskState(taskId, { status, activeRunId, activeDriverId });
    this.bus.emit({
      type: "task.status_changed",
      taskId,
      runId: activeRunId ?? undefined,
      driverId: activeDriverId ?? undefined,
      timestamp: Date.now(),
      data: { status },
    });
  }

  private requireTask(taskId: string): TaskLedger {
    const task = this.ledger.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    return task;
  }
}
