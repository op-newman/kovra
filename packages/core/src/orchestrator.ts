import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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
import type { DriverRouter } from "./router.ts";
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
}

export interface DispatchOptions {
  driverId?: string;
  role?: AgentRole;
  instruction?: string;
  permissionMode?: PermissionMode;
  excludeDrivers?: string[];
  skipAutoVerify?: boolean;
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
    { controller: AbortController; driver: AgentDriver; runId: string; cancelledByUser?: boolean }
  >();
  private inPlaceWriteQueue: Promise<void> = Promise.resolve();

  private withInPlaceWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.inPlaceWriteQueue.then(fn, fn);
    this.inPlaceWriteQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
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
    const task = this.requireTask(taskId);
    if (
      this.activeAbortControllers.has(taskId) ||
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

    const res = await this.workspace.restoreCheckpoint(task.worktreePath, ref);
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
    const initial = this.requireTask(taskId);
    if (initial.workspaceMode === "local-inplace") {
      return this.withInPlaceWriteLock(() => this.runTaskInternal(taskId, options));
    }
    return this.runTaskInternal(taskId, options);
  }

  private async runTaskInternal(taskId: string, options: RunTaskOptions = {}): Promise<TaskLedger> {
    let task = await this.ensureTaskWorktree(taskId);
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
      task = this.requireTask(taskId);

      let driver: AgentDriver;
      const softExcluded = failoverCount === 0 ? (options.preferExcludeFirstAttempt ?? []) : [];
      if (!explicitDriverId && softExcluded.length > 0) {
        try {
          driver = await this.router.selectDriver({
            role,
            policy: task.routingPolicy,
            excludeDrivers: [...excludedDrivers, ...softExcluded],
          });
        } catch {
          driver = await this.router.selectDriver({
            role,
            policy: task.routingPolicy,
            excludeDrivers: [...excludedDrivers],
          });
        }
      } else {
        driver = await this.router.selectDriver({
          role,
          policy: task.routingPolicy,
          explicitDriverId,
          excludeDrivers: [...excludedDrivers],
        });
      }
      explicitDriverId = undefined;

      if (currentHandoff && !currentHandoff.toDriver) {
        currentHandoff.toDriver = driver.profile.id;
        this.ledger.updateHandoffTarget(currentHandoff.id, driver.profile.id);
      }

      const repoMemory = this.ledger.listMemory(task.repoPath, 15);
      const basePrompt = currentHandoff
        ? renderHandoffPrompt(currentHandoff, role, effectiveRoleInstruction)
        : renderInitialPrompt(task, role, repoMemory);
      const prompt =
        !currentHandoff && effectiveRoleInstruction
          ? `${basePrompt}\n\n## Specific Instruction\n${effectiveRoleInstruction}`
          : basePrompt;

      const outcome = await this.executeSingleRun({
        task,
        driver,
        role,
        prompt,
        permissionMode: effectivePermissionMode,
        handoffInId: currentHandoff?.id,
      });

      await this.hooks.runAfterRun({
        task: this.requireTask(taskId),
        run: outcome.run,
        outcomeKind: outcome.kind,
      });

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
          this.transitionTaskStatus(taskId, "VERIFYING", null, null);
          verification = await this.workspace.runVerification(
            task.worktreePath,
            task.verifyCommand,
            undefined,
            this.buildWorkspaceEnv(task),
          );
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
                this.transitionTaskStatus(taskId, "FAILED", null, null);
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
            this.ledger.saveHandoff(currentHandoff);
            continue;
          }
        }

        const nextStatus = verification && !verification.ok ? "FAILED" : "READY_FOR_HUMAN";
        this.transitionTaskStatus(taskId, nextStatus, null, null);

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
        const pack = await this.handoffCompiler.compile({
          task: this.requireTask(taskId),
          fromDriver: driver.profile.id,
          reason: outcome.reason,
          snapshot,
          recentEvents: this.ledger.getTaskEvents(taskId, 50),
          repoMemory,
        });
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
    return [...this.activeAbortControllers.keys()];
  }

  async cancelTask(taskId: string, reason = "Cancelled by user"): Promise<TaskLedger> {
    const task = this.requireTask(taskId);
    const active = this.activeAbortControllers.get(taskId);
    if (active) {
      active.cancelledByUser = true;
      active.controller.abort();
      await active.driver.interrupt?.(active.runId);
    }

    // Mark any currently RUNNING run record as INTERRUPTED immediately.
    const now = Date.now();
    for (const run of task.runs) {
      if (run.status === "RUNNING") {
        this.ledger.updateRun({
          ...run,
          status: "INTERRUPTED",
          endedAt: now,
          errorMessage: reason,
        });
      }
    }

    this.transitionTaskStatus(taskId, "CANCELLED", null, null);
    this.ledger.appendEvent({
      taskId,
      eventType: "task.cancelled",
      payload: { reason },
      createdAt: now,
    });
    this.bus.emit({
      type: "task.cancelled",
      taskId,
      timestamp: now,
      data: { reason },
    });

    // If this is a DAG parent task, cascade cancellation to any non-terminal child tasks.
    const children = this.ledger.listChildTasks(taskId);
    for (const child of children) {
      if (
        child.status === "RUNNING" ||
        child.status === "VERIFYING" ||
        child.status === "HANDING_OFF" ||
        child.status === "PENDING" ||
        child.status === "BLOCKED" ||
        child.status === "INTEGRATING"
      ) {
        await this.cancelTask(child.id, `Parent DAG ${taskId} cancelled: ${reason}`);
      }
    }

    return this.requireTask(taskId);
  }

  async cancelAll(reason = "Emergency stop all tasks"): Promise<string[]> {
    const ids = new Set<string>(this.activeAbortControllers.keys());
    for (const task of this.ledger.listTasks(50)) {
      if (
        task.status === "RUNNING" ||
        task.status === "VERIFYING" ||
        task.status === "HANDING_OFF" ||
        task.status === "INTEGRATING"
      ) {
        ids.add(task.id);
      }
    }
    const cancelled: string[] = [];
    for (const id of ids) {
      await this.cancelTask(id, reason);
      cancelled.push(id);
    }
    return cancelled;
  }

  async mergeTask(
    taskId: string,
    options: { commitMessage?: string; cleanupAfterMerge?: boolean; force?: boolean } = {},
  ): Promise<{ result: MergeResult; task: TaskLedger }> {
    const task = this.requireTask(taskId);
    if (
      this.activeAbortControllers.has(taskId) ||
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
        const freshVer = await this.verify(taskId, task.verifyCommand);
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
    const task = this.requireTask(taskId);
    if (!this.workspace.applyWorktreeToLocal) {
      throw new Error("Workspace adapter does not support applyWorktreeToLocal.");
    }
    const result = await this.withInPlaceWriteLock(() =>
      this.workspace.applyWorktreeToLocal!({
        repoPath: task.repoPath,
        worktreePath: task.worktreePath,
        branchName: task.branchName,
        taskId: task.id,
      }),
    );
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
    return this.withInPlaceWriteLock(() => this.workspace.restoreCheckpoint(repoPath, checkpointRef));
  }

  /**
   * Codex-style "Create branch here": promotes a detached-HEAD isolated worktree to a named Git branch.
   */
  async promoteTaskBranch(
    taskId: string,
    branchName?: string,
  ): Promise<{ result: PromoteBranchResult; task: TaskLedger }> {
    const task = this.requireTask(taskId);
    if (!this.workspace.promoteDetachedToBranch) {
      throw new Error("Workspace adapter does not support promoteDetachedToBranch.");
    }
    const targetBranch = branchName?.trim() || `kovra/${task.id}`;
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
    const task = await this.ensureTaskWorktree(taskId);

    const active = this.activeAbortControllers.get(taskId);
    const fromDriver = active?.driver.profile.id ?? task.activeDriverId ?? task.runs.at(-1)?.driverId ?? "human";
    if (active) {
      active.controller.abort();
      await active.driver.interrupt?.(active.runId);
    }

    this.transitionTaskStatus(taskId, "HANDING_OFF", null, null);

    const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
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
    this.ledger.saveHandoff(pack);

    this.bus.emit({
      type: "handoff.compiled",
      taskId,
      driverId: fromDriver,
      timestamp: Date.now(),
      data: { handoffId: pack.id, fromDriver, toDriver: options.toDriver, reason: pack.reason },
    });

    if (options.resumeImmediately !== false) {
      const updated = await this.runTask(taskId, {
        driverId: options.toDriver,
        role: options.role ?? "implement",
        handoffPack: pack,
        preferExcludeFirstAttempt: options.toDriver ? [] : [fromDriver],
      });
      return { pack, task: updated };
    }

    return { pack, task: this.requireTask(taskId) };
  }

  /**
   * Primitive 1: dispatch — assign a worker (with automatic Watchdog failover) for a focused instruction.
   */
  async dispatch(taskId: string, options: DispatchOptions = {}): Promise<TaskLedger> {
    const task = await this.ensureTaskWorktree(taskId);
    const hasPriorContext = task.runs.length > 0 || task.consultations.length > 0 || task.escalations.length > 0;
    let handoffPack: HandoffPack | undefined;

    if (hasPriorContext) {
      const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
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
      this.ledger.saveHandoff(handoffPack);
    }

    return this.runTask(taskId, {
      driverId: options.driverId,
      role: options.role ?? "implement",
      permissionMode: options.permissionMode,
      handoffPack,
      roleInstruction: !handoffPack ? options.instruction : undefined,
      excludeDrivers: options.excludeDrivers,
      skipAutoVerify: options.skipAutoVerify,
    });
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
    const task = this.requireTask(taskId);
    const cmd = command ?? task.verifyCommand;
    if (!cmd) {
      throw new Error(`No verification command provided or configured for task ${taskId}`);
    }

    const isActivelyRunning = this.activeAbortControllers.has(taskId) || task.status === "RUNNING";
    const priorStatus = task.status;

    if (!isActivelyRunning) {
      this.transitionTaskStatus(taskId, "VERIFYING", null, null);
    }

    const result = await this.workspace.runVerification(
      task.worktreePath,
      cmd,
      undefined,
      this.buildWorkspaceEnv(task),
    );
    this.ledger.appendEvent({
      taskId,
      eventType: "verification",
      payload: result,
    });
    this.bus.emit({
      type: "verification.completed",
      taskId,
      timestamp: result.ranAt,
      data: { ok: result.ok, exitCode: result.exitCode, command: result.command },
    });

    if (!isActivelyRunning && !this.activeAbortControllers.has(taskId)) {
      const nextStatus = priorStatus === "VERIFYING" || priorStatus === "PENDING"
        ? (result.ok ? "READY_FOR_HUMAN" : "FAILED")
        : priorStatus;
      this.transitionTaskStatus(taskId, nextStatus, null, null);
    }

    return result;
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
    let task = this.requireTask(taskId);
    let lastDriver: string | undefined;

    for (const stage of stages) {
      const snapshot = await this.workspace.captureSnapshot(task.worktreePath, task.branchName);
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

      if (pack) {
        this.ledger.saveHandoff(pack);
      }

      task = await this.runTask(taskId, {
        driverId: stage.driverId,
        role: stage.role,
        permissionMode: stage.permissionMode,
        handoffPack: pack,
        roleInstruction: stage.promptTemplate,
        excludeDrivers: stage.excludeDrivers,
      });

      lastDriver = task.runs.at(-1)?.driverId;
    }

    return this.requireTask(taskId);
  }

  async runCrossReview(taskId: string, options: CrossReviewOptions = {}): Promise<TaskLedger> {
    const task = this.requireTask(taskId);
    const implementerId = options.implementerDriver ?? task.runs.at(-1)?.driverId;
    const maxRounds = options.maxRounds ?? 2;

    for (let round = 1; round <= maxRounds; round += 1) {
      const currentTask = this.requireTask(taskId);
      const snapshot = await this.workspace.captureSnapshot(currentTask.worktreePath, currentTask.branchName);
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
      this.ledger.saveHandoff(reviewPack);

      await this.runTask(taskId, {
        driverId: options.reviewerDriver,
        role: "review",
        permissionMode: "read-only",
        handoffPack: reviewPack,
        excludeDrivers: !options.reviewerDriver && implementerId ? [implementerId] : [],
      });

      const afterReview = this.requireTask(taskId);
      const reviewRun = afterReview.runs.at(-1);
      const reviewSummary = reviewRun?.summary ?? "";

      if (/\[REVIEW_APPROVED\]/i.test(reviewSummary) || !/\[REVIEW_CHANGES_REQUESTED\]/i.test(reviewSummary)) {
        return afterReview;
      }

      const fixSnapshot = await this.workspace.captureSnapshot(afterReview.worktreePath, afterReview.branchName);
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
      this.ledger.saveHandoff(fixPack);

      await this.runTask(taskId, {
        driverId: implementerId,
        role: "fix",
        handoffPack: fixPack,
      });
    }

    return this.requireTask(taskId);
  }

  private async executeSingleRun(params: {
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
    this.activeAbortControllers.set(params.task.id, {
      controller,
      driver: params.driver,
      runId,
    });

    this.ledger.createRun(run);
    this.transitionTaskStatus(params.task.id, "RUNNING", runId, params.driver.profile.id);

    this.bus.emit({
      type: "run.started",
      taskId: params.task.id,
      runId,
      driverId: params.driver.profile.id,
      timestamp: run.startedAt,
      data: { role: params.role, handoffInId: params.handoffInId },
    });

    const watchdog = new RunWatchdog(this.config.watchdog);
    let stalled = false;
    const stallTimer = setInterval(() => {
      if (watchdog.isStalled()) {
        stalled = true;
        controller.abort();
        void params.driver.interrupt?.(runId);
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
        if (controller.signal.aborted) {
          const wasCancelled = this.activeAbortControllers.get(params.task.id)?.cancelledByUser === true;
          run.status = "INTERRUPTED";
          run.endedAt = Date.now();
          run.errorMessage = wasCancelled ? "Cancelled by user" : "Interrupted by orchestrator";
          if (!wasCancelled) {
            this.ledger.updateRun(run);
          }
          return wasCancelled
            ? { kind: "cancelled", run, detail: run.errorMessage }
            : { kind: "aborted", run, detail: run.errorMessage };
        }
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
          this.ledger.updateRun(run);
          return { kind: "aborted", run, detail: verdict.detail };
        }
      }

      if (stalled) {
        run.status = "FAILED_STALL";
        run.endedAt = Date.now();
        run.errorMessage = `Stalled for more than ${this.config.watchdog.stallTimeoutMs}ms`;
        await this.capturePostRunCheckpoint(params.task, run);
        this.ledger.updateRun(run);
        return {
          kind: "failover",
          run,
          reason: "STALL_TIMEOUT",
          detail: run.errorMessage,
          cooldownSec: 60,
        };
      }

      if (controller.signal.aborted) {
        const wasCancelled = this.activeAbortControllers.get(params.task.id)?.cancelledByUser === true;
        run.status = "INTERRUPTED";
        run.endedAt = Date.now();
        run.errorMessage = wasCancelled ? "Cancelled by user" : "Interrupted by orchestrator";
        if (wasCancelled) {
          return { kind: "cancelled", run, detail: run.errorMessage };
        }
        await this.capturePostRunCheckpoint(params.task, run);
        this.ledger.updateRun(run);
        return { kind: "aborted", run, detail: run.errorMessage };
      }

      run.status = "COMPLETED";
      run.endedAt = Date.now();
      run.summary = finalSummary || lastMessage || "Completed run.";
      await this.capturePostRunCheckpoint(params.task, run);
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
      if (stalled) {
        run.status = "FAILED_STALL";
        run.errorMessage = `Stalled for more than ${this.config.watchdog.stallTimeoutMs}ms`;
        await this.capturePostRunCheckpoint(params.task, run);
        this.ledger.updateRun(run);
        return {
          kind: "failover",
          run,
          reason: "STALL_TIMEOUT",
          detail: run.errorMessage,
          cooldownSec: 60,
        };
      }
      if (controller.signal.aborted) {
        const wasCancelled = this.activeAbortControllers.get(params.task.id)?.cancelledByUser === true;
        run.status = "INTERRUPTED";
        run.errorMessage = wasCancelled ? "Cancelled by user" : "Interrupted by orchestrator";
        if (wasCancelled) {
          return { kind: "cancelled", run, detail: run.errorMessage };
        }
        await this.capturePostRunCheckpoint(params.task, run);
        this.ledger.updateRun(run);
        return { kind: "aborted", run, detail: run.errorMessage };
      }
      run.status = "FAILED_ERROR";
      run.errorMessage = message;
      await this.capturePostRunCheckpoint(params.task, run);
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
      this.activeAbortControllers.delete(params.task.id);
    }
  }

  private async capturePostRunCheckpoint(task: TaskLedger, run: RunRecord): Promise<void> {
    if (!task.worktreePath) return;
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
