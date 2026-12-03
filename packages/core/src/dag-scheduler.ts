import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { extractVerificationExcerpt } from "./handoff-compiler.ts";
import type { KovraOrchestrator, RunTaskOptions } from "./orchestrator.ts";
import type { AgentRole, RoutingPolicy, TaskLedger } from "./types.ts";

export interface DagNodeInput {
  /** Short unique key inside this DAG, e.g. "schema", "api", "e2e". */
  key: string;
  goal: string;
  /** Upstream node keys that must complete and integrate before this node starts. */
  dependsOn?: string[];
  driverId?: string;
  role?: AgentRole;
  verifyCommand?: string;
  acceptanceCriteria?: string[];
  routingPolicy?: Partial<RoutingPolicy>;
  maxCostUsd?: number;
}

export interface CreateTaskDagInput {
  repoPath: string;
  goal: string;
  verifyCommand?: string;
  acceptanceCriteria?: string[];
  baseBranch?: string;
  /** Maximum number of child workers executing concurrently (default 2, clamped 1..8). */
  maxParallel?: number;
  originSessionId?: string;
  projectId?: string;
  routingPolicy?: Partial<RoutingPolicy>;
  nodes: DagNodeInput[];
}

export interface DagSnapshot {
  parentTask: TaskLedger;
  children: TaskLedger[];
  summary: {
    total: number;
    integrated: number;
    running: number;
    blocked: number;
    pending: number;
    failed: number;
    cancelled: number;
  };
}

export interface DagExecutionResult {
  parentTask: TaskLedger;
  children: TaskLedger[];
  ok: boolean;
  integratedCount: number;
  failedTaskIds: string[];
  blockedTaskIds: string[];
}

export class DagValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DagValidationError";
  }
}

/**
 * Validates DAG node keys, dependency references, and acyclicity (Kahn's topological sort).
 * Returns nodes ordered topologically (upstream before downstream).
 */
export function validateAndSortDagNodes(nodes: DagNodeInput[]): DagNodeInput[] {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw new DagValidationError("Task DAG requires at least one node.");
  }

  const byKey = new Map<string, DagNodeInput>();
  for (const raw of nodes) {
    const key = String(raw.key ?? "").trim();
    const goal = String(raw.goal ?? "").trim();
    if (!key) {
      throw new DagValidationError("Every DAG node must have a non-empty 'key'.");
    }
    if (!goal) {
      throw new DagValidationError(`DAG node "${key}" must have a non-empty 'goal'.`);
    }
    if (byKey.has(key)) {
      throw new DagValidationError(`Duplicate DAG node key: "${key}".`);
    }
    byKey.set(key, {
      ...raw,
      key,
      goal,
      dependsOn: [...new Set((raw.dependsOn ?? []).map((d) => String(d).trim()).filter(Boolean))],
    });
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const key of byKey.keys()) {
    inDegree.set(key, 0);
    dependents.set(key, []);
  }

  for (const node of byKey.values()) {
    for (const dep of node.dependsOn ?? []) {
      if (dep === node.key) {
        throw new DagValidationError(`DAG node "${node.key}" cannot depend on itself.`);
      }
      if (!byKey.has(dep)) {
        throw new DagValidationError(`DAG node "${node.key}" depends on unknown key "${dep}".`);
      }
      inDegree.set(node.key, (inDegree.get(node.key) ?? 0) + 1);
      dependents.get(dep)!.push(node.key);
    }
  }

  const queue: string[] = [];
  for (const [key, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(key);
  }

  const ordered: DagNodeInput[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    ordered.push(byKey.get(current)!);
    for (const next of dependents.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  if (ordered.length !== byKey.size) {
    const cyclic = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([k]) => k);
    throw new DagValidationError(`Cycle detected in Task DAG involving nodes: ${cyclic.join(", ")}`);
  }

  return ordered;
}

export class KovraDagScheduler {
  private readonly orchestrator: KovraOrchestrator;
  private readonly integrationQueues = new Map<string, Promise<void>>();
  private readonly activeDagRuns = new Map<string, Promise<DagExecutionResult>>();
  private readonly pumpWakeups = new Map<string, () => void>();
  private readonly parentOwners = new Map<string, {
    token: object;
    references: number;
    done: Promise<void>;
    finish: () => void;
  }>();

  constructor(orchestrator: KovraOrchestrator) {
    this.orchestrator = orchestrator;
  }

  isDagActive(parentTaskId: string): boolean {
    return this.activeDagRuns.has(parentTaskId);
  }

  getReservedParentTaskIds(): string[] {
    return [...this.parentOwners.keys()];
  }

  isParentReserved(parentTaskId: string): boolean {
    return this.parentOwners.has(parentTaskId);
  }

  isParentOwner(parentTaskId: string, token?: object): boolean {
    return token !== undefined && this.parentOwners.get(parentTaskId)?.token === token;
  }

  async waitForParentIdle(parentTaskId: string): Promise<void> {
    await this.parentOwners.get(parentTaskId)?.done;
  }

  private reserveParent(parentTaskId: string): () => void {
    let owner = this.parentOwners.get(parentTaskId);
    if (!owner) {
      this.orchestrator.assertTaskAvailable(parentTaskId);
      let finish!: () => void;
      owner = { token: {}, references: 0,
        done: new Promise<void>((resolve) => { finish = resolve; }), finish: () => finish() };
      this.parentOwners.set(parentTaskId, owner);
    }
    owner.references += 1;
    const current = owner;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--current.references === 0) {
        this.parentOwners.delete(parentTaskId);
        current.finish();
      }
    };
  }

  private runParentTask(parentTaskId: string, options: RunTaskOptions): Promise<TaskLedger> {
    const owner = this.parentOwners.get(parentTaskId);
    if (!owner) throw new Error(`DAG parent is not reserved: ${parentTaskId}`);
    return this.orchestrator.runDagParentTask(parentTaskId, owner.token, options);
  }

  private verifyParent(parentTaskId: string, command: string) {
    const owner = this.parentOwners.get(parentTaskId);
    if (!owner) throw new Error(`DAG parent is not reserved: ${parentTaskId}`);
    return this.orchestrator.verifyDagParent(parentTaskId, owner.token, command);
  }

  async waitForIdle(parentTaskId: string): Promise<void> {
    await this.activeDagRuns.get(parentTaskId)?.catch(() => undefined);
  }

  /**
   * Integrates a DAG child task that was rescued outside the DAG loop (e.g. via Brain `handoff_task`
   * or `dispatch_worker`) back into its parent integration branch, then wakes up the active DAG pump
   * (or signals caller to resume the DAG if it had previously settled).
   */
  async integrateRescuedChild(childTaskId: string): Promise<{
    integrated: boolean;
    parentTaskId?: string;
    shouldResumeDag: boolean;
  }> {
    const child = this.orchestrator.ledger.getTask(childTaskId);
    if (!child || !child.parentTaskId) {
      return { integrated: false, shouldResumeDag: false };
    }
    if (isChildIntegrated(child)) {
      return {
        integrated: true,
        parentTaskId: child.parentTaskId,
        shouldResumeDag: !this.activeDagRuns.has(child.parentTaskId),
      };
    }
    if (child.status !== "READY_FOR_HUMAN") {
      return { integrated: false, parentTaskId: child.parentTaskId, shouldResumeDag: false };
    }

    const parentTaskId = child.parentTaskId;
    const release = this.reserveParent(parentTaskId);
    try {
      await this.enqueueParentIntegration(parentTaskId, () =>
        this.integrateChildIntoParent(parentTaskId, childTaskId),
      );
    } finally { release(); }

    const updatedChild = this.orchestrator.ledger.getTask(childTaskId);
    const integrated = Boolean(updatedChild && isChildIntegrated(updatedChild));
    if (integrated) {
      this.pumpWakeups.get(parentTaskId)?.();
    }
    return {
      integrated,
      parentTaskId,
      shouldResumeDag: integrated && !this.activeDagRuns.has(parentTaskId),
    };
  }

  async createDag(input: CreateTaskDagInput): Promise<DagSnapshot> {
    const orderedNodes = validateAndSortDagNodes(input.nodes);
    const maxParallel = Math.max(1, Math.min(8, Math.floor(input.maxParallel ?? 2)));
    const now = Date.now();

    const parentId = `task_${randomUUID().slice(0, 8)}`;
    const parentWt = await this.orchestrator.workspace.prepareWorktree(
      input.repoPath,
      parentId,
      input.baseBranch,
    );

    const basePolicy: RoutingPolicy = {
      ...this.orchestrator.config.defaultRoutingPolicy,
      ...input.routingPolicy,
      preferredOrder:
        input.routingPolicy?.preferredOrder ??
        this.orchestrator.config.defaultRoutingPolicy.preferredOrder,
    };

    const resolvedProject = input.projectId
      ? this.orchestrator.ledger.getProject(input.projectId)
      : this.orchestrator.ledger.getProjectByRepoPath(input.repoPath);
    const projectId = input.projectId ?? resolvedProject?.id;

    const parentTask = this.orchestrator.ledger.createTask({
      id: parentId,
      repoPath: input.repoPath,
      worktreePath: parentWt.worktreePath,
      branchName: parentWt.branchName,
      workspaceMode: "isolated",
      workspacePort: parentWt.port,
      detachedHead: parentWt.detachedHead,
      goal: input.goal,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      verifyCommand: input.verifyCommand,
      status: "PENDING",
      originSessionId: input.originSessionId,
      projectId,
      maxParallel,
      routingPolicy: basePolicy,
      budget: { spentCostUsd: 0, spentTurns: 0 },
      createdAt: now,
      updatedAt: now,
    });

    const keyToTaskId = new Map<string, string>();
    const children: TaskLedger[] = [];

    for (let i = 0; i < orderedNodes.length; i += 1) {
      const node = orderedNodes[i];
      const childId = `task_${randomUUID().slice(0, 8)}`;
      keyToTaskId.set(node.key, childId);
      const depTaskIds = (node.dependsOn ?? []).map((depKey) => keyToTaskId.get(depKey)!);
      const childPolicy: RoutingPolicy = {
        ...basePolicy,
        ...node.routingPolicy,
        preferredOrder: node.routingPolicy?.preferredOrder ?? basePolicy.preferredOrder,
      };

      // Lazy worktree creation: worktreePath/branchName stay empty until dependencies integrate
      // and the node is actually dispatched, guaranteeing it branches from the latest parent HEAD.
      const child = this.orchestrator.ledger.createTask({
        id: childId,
        repoPath: input.repoPath,
        worktreePath: "",
        branchName: "",
        goal: node.goal,
        acceptanceCriteria: node.acceptanceCriteria ?? [],
        verifyCommand: node.verifyCommand,
        status: depTaskIds.length > 0 ? "BLOCKED" : "PENDING",
        parentTaskId: parentId,
        dagKey: node.key,
        dependsOn: depTaskIds,
        originSessionId: input.originSessionId,
        projectId,
        preferredDriverId: node.driverId,
        preferredRole: node.role ?? "implement",
        routingPolicy: childPolicy,
        budget: {
          maxCostUsd: node.maxCostUsd,
          spentCostUsd: 0,
          spentTurns: 0,
        },
        createdAt: now + i + 1,
        updatedAt: now + i + 1,
      });
      children.push(child);
    }

    this.orchestrator.bus.emit({
      type: "dag.created",
      taskId: parentId,
      timestamp: Date.now(),
      data: {
        parentTaskId: parentId,
        branchName: parentTask.branchName,
        maxParallel,
        nodes: children.map((c) => ({
          id: c.id,
          key: c.dagKey,
          status: c.status,
          dependsOn: c.dependsOn ?? [],
        })),
      },
    });

    return this.getDagSnapshot(parentId);
  }

  getDagSnapshot(parentTaskId: string): DagSnapshot {
    const parentTask = this.orchestrator.ledger.getTask(parentTaskId);
    if (!parentTask) {
      throw new Error(`DAG parent task not found: ${parentTaskId}`);
    }
    const children = this.orchestrator.ledger.listChildTasks(parentTaskId);
    const summary = {
      total: children.length,
      integrated: children.filter((c) => isChildIntegrated(c)).length,
      running: children.filter(
        (c) => c.status === "RUNNING" || c.status === "STOPPING" || c.status === "VERIFYING" || c.status === "HANDING_OFF",
      ).length,
      blocked: children.filter((c) => c.status === "BLOCKED").length,
      pending: children.filter((c) => c.status === "PENDING").length,
      failed: children.filter((c) => c.status === "FAILED").length,
      cancelled: children.filter((c) => c.status === "CANCELLED").length,
    };
    return { parentTask, children, summary };
  }

  /**
   * Executes (or resumes) a Task DAG until all reachable nodes finish and integrate into the parent branch.
   * Serializes per-parent branch merges, auto-resolves merge conflicts via a `fix` worker,
   * respects `maxParallel`, and runs the parent's full integration verification gate at the end.
   */
  runDag(parentTaskId: string): Promise<DagExecutionResult> {
    const existing = this.activeDagRuns.get(parentTaskId);
    if (existing) {
      return existing;
    }
    const release = this.reserveParent(parentTaskId);
    const cancellationVersion = this.orchestrator.getCancellationVersion(parentTaskId);
    // Reserve synchronously, before status events or async preparation can reenter admission.
    const runPromise = Promise.resolve().then(() => this.executeDagInternal(parentTaskId, cancellationVersion)).finally(() => {
      this.activeDagRuns.delete(parentTaskId);
      release();
    });
    this.activeDagRuns.set(parentTaskId, runPromise);
    return runPromise;
  }

  private async executeDagInternal(parentTaskId: string, cancellationVersion: number): Promise<DagExecutionResult> {
    const initialParent = this.orchestrator.ledger.getTask(parentTaskId);
    if (!initialParent) {
      throw new Error(`DAG parent task not found: ${parentTaskId}`);
    }
    const maxParallel = Math.max(1, Math.min(8, initialParent.maxParallel ?? 2));
    const runningIds = new Set<string>();
    const inflight = new Set<Promise<void>>();

    if (this.orchestrator.getCancellationVersion(parentTaskId) !== cancellationVersion || initialParent.status === "STOPPING") {
      return this.finalizeDag(parentTaskId);
    }
    this.setTaskStatus(parentTaskId, "INTEGRATING", true);

    const launchReadyNodes = (): void => {
      const parent = this.orchestrator.ledger.getTask(parentTaskId);
      if (!parent || parent.status === "CANCELLED" || parent.status === "STOPPING" || parent.status === "WAITING_APPROVAL") {
        return;
      }

      const children = this.orchestrator.ledger.listChildTasks(parentTaskId);
      const byId = new Map(children.map((c) => [c.id, c]));

      for (const child of children) {
        if (runningIds.size >= maxParallel) break;
        if (runningIds.has(child.id)) continue;
        if (child.status !== "PENDING" && child.status !== "BLOCKED") continue;

        const deps = child.dependsOn ?? [];
        const allDepsIntegrated = deps.every((depId) => {
          const dep = byId.get(depId);
          return dep ? isChildIntegrated(dep) : false;
        });
        if (!allDepsIntegrated) continue;

        if (child.status === "BLOCKED") {
          this.setTaskStatus(child.id, "PENDING");
          this.orchestrator.bus.emit({
            type: "dag.node_unblocked",
            taskId: child.id,
            timestamp: Date.now(),
            data: { parentTaskId, dagKey: child.dagKey, dependsOn: deps },
          });
        }

        runningIds.add(child.id);
        const taskPromise = this.runSingleNodeAndIntegrate(parentTaskId, child.id, deps)
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            this.orchestrator.ledger.appendEvent({
              taskId: child.id,
              eventType: "error",
              payload: { message: msg, fatal: true },
            });
            const latest = this.orchestrator.ledger.getTask(child.id);
            if (latest && latest.status !== "CANCELLED" && latest.status !== "STOPPING") {
              this.setTaskStatus(child.id, "FAILED");
            }
          })
          .finally(() => {
            runningIds.delete(child.id);
            inflight.delete(taskPromise);
          });
        inflight.add(taskPromise);
      }
    };

    // Event-driven pump: keep launching newly unblocked nodes as inflight nodes settle
    // or when an externally-rescued child integrates and signals `pumpWakeups`.
    try {
      while (true) {
        launchReadyNodes();
        if (inflight.size === 0) break;
        let wakeResolve: (() => void) | undefined;
        const wakePromise = new Promise<void>((resolve) => {
          wakeResolve = resolve;
        });
        this.pumpWakeups.set(parentTaskId, () => wakeResolve?.());
        await Promise.race([...inflight, wakePromise]);
      }
    } finally {
      this.pumpWakeups.delete(parentTaskId);
    }

    // Drain any trailing integration operations just in case.
    const pendingMerge = this.integrationQueues.get(parentTaskId);
    if (pendingMerge) {
      await pendingMerge;
    }

    return this.finalizeDag(parentTaskId);
  }

  private async runSingleNodeAndIntegrate(
    parentTaskId: string,
    childTaskId: string,
    depTaskIds: string[],
  ): Promise<void> {
    const parent = this.orchestrator.ledger.getTask(parentTaskId);
    const child = this.orchestrator.ledger.getTask(childTaskId);
    if (!parent || !child) return;
    const parentVersion = this.orchestrator.getCancellationVersion(parentTaskId);
    const childVersion = this.orchestrator.getCancellationVersion(childTaskId);
    const cancelled = () => this.orchestrator.getCancellationVersion(parentTaskId) !== parentVersion ||
      this.orchestrator.getCancellationVersion(childTaskId) !== childVersion ||
      ["STOPPING", "CANCELLED"].includes(this.orchestrator.ledger.getTask(parentTaskId)?.status ?? "") ||
      ["STOPPING", "CANCELLED"].includes(this.orchestrator.ledger.getTask(childTaskId)?.status ?? "");
    if (cancelled()) return;

    // 1. Lazily create the child's isolated worktree branching from the LATEST parent integration HEAD.
    //    Serialized per parent repo to avoid concurrent `.git/*.lock` collisions on Windows when multiple roots launch together.
    if (!child.worktreePath || !existsSync(child.worktreePath)) {
      await this.enqueueParentIntegration(parentTaskId, async () => {
        const freshChild = this.orchestrator.ledger.getTask(childTaskId);
        const freshParent = this.orchestrator.ledger.getTask(parentTaskId);
        if (!freshChild || !freshParent || cancelled()) return;
        if (freshChild.worktreePath && existsSync(freshChild.worktreePath)) return;
        const wt = await this.orchestrator.workspace.prepareWorktree(
          freshParent.repoPath,
          freshChild.id,
          freshParent.branchName,
        );
        this.orchestrator.ledger.updateTaskState(freshChild.id, {
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          workspaceMode: "isolated",
          workspacePort: wt.port ?? null,
        });
      });
    }

    if (cancelled()) return;

    // 2. Build concise upstream sibling context so downstream workers understand integrated code.
    const upstreamInstruction = this.buildUpstreamContextInstruction(parentTaskId, childTaskId, depTaskIds);

    // 3. Execute child task via the full KovraOrchestrator (with Watchdog, 429 failover, auto-verify).
    const finished = await this.orchestrator.runTask(childTaskId, {
      driverId: child.preferredDriverId,
      role: child.preferredRole ?? "implement",
      roleInstruction: upstreamInstruction,
    });

    if (cancelled() || finished.status !== "READY_FOR_HUMAN") {
      return;
    }

    // 4. Serialize branch integration into parentTask's integration worktree.
    await this.enqueueParentIntegration(parentTaskId, () =>
      this.integrateChildIntoParent(parentTaskId, childTaskId),
    );
  }

  private enqueueParentIntegration(parentTaskId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.integrationQueues.get(parentTaskId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.integrationQueues.set(parentTaskId, settled);
    return next;
  }

  private async integrateChildIntoParent(parentTaskId: string, childTaskId: string): Promise<void> {
    const parent = this.orchestrator.ledger.getTask(parentTaskId);
    const child = this.orchestrator.ledger.getTask(childTaskId);
    if (!parent || !child) return;
    // Multiple rescue requests can queue while the same child is ready. The
    // earlier request may have integrated and cleaned it up by the time this runs.
    if (isChildIntegrated(child) || child.status !== "READY_FOR_HUMAN") return;
    if (parent.status === "CANCELLED" || parent.status === "STOPPING" || parent.status === "WAITING_APPROVAL") return;
    const parentVersion = this.orchestrator.getCancellationVersion(parentTaskId);
    const childVersion = this.orchestrator.getCancellationVersion(childTaskId);
    const cancelled = () => this.orchestrator.getCancellationVersion(parentTaskId) !== parentVersion ||
      this.orchestrator.getCancellationVersion(childTaskId) !== childVersion ||
      ["STOPPING", "CANCELLED"].includes(this.orchestrator.ledger.getTask(parentTaskId)?.status ?? "") ||
      ["STOPPING", "CANCELLED"].includes(this.orchestrator.ledger.getTask(childTaskId)?.status ?? "");

    this.setTaskStatus(parentTaskId, "INTEGRATING");
    // Status listeners can synchronously cancel the parent before Git starts.
    if (cancelled()) return;

    const label = child.dagKey ? `${child.dagKey} (${child.id})` : child.id;
    const commitMessage = `kovra: integrate ${label} - ${child.goal.slice(0, 72)}`;

    const res = await this.orchestrator.workspace.integrateBranchIntoWorktree({
      repoPath: parent.repoPath,
      sourceWorktreePath: child.worktreePath,
      sourceBranch: child.branchName,
      targetWorktreePath: parent.worktreePath,
      targetBranch: parent.branchName,
      commitMessage,
      keepConflictState: true,
      cleanupSourceWorktree: true,
    });

    if (cancelled()) {
      if (res.conflict) await this.orchestrator.workspace.abortMergeInWorktree(parent.worktreePath, { recoveryTaskId: parent.id });
      return;
    }

    if (res.ok) {
      this.orchestrator.ledger.updateTaskState(child.id, {
        status: "DONE",
        activeRunId: null,
        activeDriverId: null,
        worktreePath: res.cleanedUpSource ? "" : child.worktreePath,
        workspacePort: res.cleanedUpSource ? null : (child.workspacePort ?? null),
        integratedAt: Date.now(),
        integrationCommit: res.mergedCommit ?? null,
      });
      this.orchestrator.bus.emit({
        type: "dag.node_integrated",
        taskId: child.id,
        timestamp: Date.now(),
        data: {
          parentTaskId,
          childTaskId: child.id,
          dagKey: child.dagKey,
          mergedCommit: res.mergedCommit,
          conflictResolved: false,
        },
      });
      return;
    }

    if (!res.conflict) {
      this.orchestrator.ledger.appendEvent({
        taskId: child.id,
        eventType: "error",
        payload: { message: res.error ?? "Branch integration failed", fatal: true },
      });
      this.setTaskStatus(child.id, "FAILED");
      return;
    }

    // === Merge Conflict Auto-Resolution via `fix` Worker inside Parent Integration Worktree ===
    const conflictedFiles = res.conflictedFiles ?? [];
    this.orchestrator.bus.emit({
      type: "dag.merge_conflict",
      taskId: parentTaskId,
      timestamp: Date.now(),
      data: {
        parentTaskId,
        childTaskId: child.id,
        dagKey: child.dagKey,
        conflictedFiles,
        error: res.error,
      },
    });

    let resolved: { ok: boolean; mergedCommit?: string; error?: string };
    try {
      resolved = await this.resolveConflictWithWorker(parent, child, conflictedFiles, commitMessage);
    } catch (error) {
      resolved = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (cancelled()) {
      await this.orchestrator.workspace.abortMergeInWorktree(parent.worktreePath, { recoveryTaskId: parent.id });
      return;
    }
    if (resolved.ok) {
      await this.orchestrator.workspace.removeWorktree(
        parent.repoPath,
        child.worktreePath,
        child.branchName,
      );
      if (cancelled()) return;
      this.orchestrator.ledger.updateTaskState(child.id, {
        status: "DONE",
        activeRunId: null,
        activeDriverId: null,
        worktreePath: "",
        workspacePort: null,
        integratedAt: Date.now(),
        integrationCommit: resolved.mergedCommit ?? null,
      });
      this.setTaskStatus(parentTaskId, "INTEGRATING");
      this.orchestrator.bus.emit({
        type: "dag.conflict_resolved",
        taskId: parentTaskId,
        timestamp: Date.now(),
        data: {
          parentTaskId,
          childTaskId: child.id,
          dagKey: child.dagKey,
          conflictedFiles,
          mergedCommit: resolved.mergedCommit,
        },
      });
      this.orchestrator.bus.emit({
        type: "dag.node_integrated",
        taskId: child.id,
        timestamp: Date.now(),
        data: {
          parentTaskId,
          childTaskId: child.id,
          dagKey: child.dagKey,
          mergedCommit: resolved.mergedCommit,
          conflictResolved: true,
        },
      });
      return;
    }

    // Auto-resolution failed: cleanly abort merge so parent worktree stays healthy, then escalate.
    await this.orchestrator.workspace.abortMergeInWorktree(parent.worktreePath, { recoveryTaskId: parent.id });
    if (cancelled()) return;
    this.setTaskStatus(child.id, "FAILED");
    if (cancelled()) return;
    this.orchestrator.escalate(parentTaskId, {
      question: `Automatic merge conflict resolution failed while integrating subtask "${label}" into ${parent.branchName}. Conflicted files: ${conflictedFiles.join(", ") || "(unknown)"}. Reason: ${resolved.error ?? "unknown"}. How should we proceed?`,
      reason: `DAG merge conflict unresolved for ${child.id}`,
      options: ["Retry conflict resolution with another agent", "Pause DAG for manual resolution"],
    });
  }

  private async resolveConflictWithWorker(
    parent: TaskLedger,
    incomingChild: TaskLedger,
    conflictedFiles: string[],
    commitMessage: string,
  ): Promise<{ ok: boolean; mergedCommit?: string; error?: string }> {
    const integratedSiblings = this.orchestrator.ledger
      .listChildTasks(parent.id)
      .filter((c) => isChildIntegrated(c));

    const siblingLines = integratedSiblings
      .map((s) => {
        const decs = s.decisions.map((d) => d.summary).join("; ");
        return `- **${s.dagKey ?? s.id}**: ${s.goal}${decs ? ` (Decisions: ${decs})` : ""}`;
      })
      .join("\n");

    const incomingDecisions = incomingChild.decisions.map((d) => d.summary).join("; ");

    const conflictInstruction = [
      `## Git Merge Conflict Resolution Required`,
      `A git merge of subtask **${incomingChild.dagKey ?? incomingChild.id}** (\`${incomingChild.branchName}\`) into integration branch \`${parent.branchName}\` produced merge conflicts.`,
      "",
      `### Conflicted Files`,
      conflictedFiles.length > 0 ? conflictedFiles.map((f) => `- \`${f}\``).join("\n") : "- Check `git status` for unmerged paths.",
      "",
      `### Already Integrated Subtasks (HEAD side)`,
      siblingLines || "- Existing code on integration branch",
      "",
      `### Incoming Subtask Being Merged (${incomingChild.dagKey ?? incomingChild.id})`,
      `- Goal: ${incomingChild.goal}`,
      incomingDecisions ? `- Decisions: ${incomingDecisions}` : "",
      "",
      `### Rules`,
      `1. Open every conflicted file and resolve ALL \`<<<<<<<\`, \`=======\`, \`>>>>>>>\` markers cleanly while preserving the functionality of BOTH the already-integrated subtasks AND the incoming subtask.`,
      `2. Do NOT drop features from either side.`,
      `3. Keep all code syntactically valid and consistent with the parent goal: ${parent.goal}`,
      `4. Do NOT run \`git merge --abort\`. Simply save the cleanly resolved files (Kovra will verify zero conflict markers and finalize the merge commit).`,
    ]
      .filter(Boolean)
      .join("\n");

    const fixOutcome = await this.runParentTask(parent.id, {
      role: "fix",
      roleInstruction: conflictInstruction,
      skipAutoVerify: true,
    });

    if (fixOutcome.status !== "READY_FOR_HUMAN") {
      return { ok: false, error: `Conflict-resolution worker ended with status=${fixOutcome.status}` };
    }

    const finalRes = await this.orchestrator.workspace.finalizeMergeInWorktree(
      parent.worktreePath,
      `${commitMessage} (conflict resolved)`,
    );
    return finalRes;
  }

  private async finalizeDag(parentTaskId: string): Promise<DagExecutionResult> {
    let parent = this.orchestrator.ledger.getTask(parentTaskId);
    if (!parent) {
      throw new Error(`DAG parent task not found: ${parentTaskId}`);
    }
    const children = this.orchestrator.ledger.listChildTasks(parentTaskId);
    const integratedCount = children.filter((c) => isChildIntegrated(c)).length;
    const failedTaskIds = children
      .filter((c) => c.status === "FAILED" || c.status === "CANCELLED")
      .map((c) => c.id);
    const blockedTaskIds = children
      .filter((c) => c.status === "BLOCKED" || c.status === "PENDING")
      .map((c) => c.id);
    const cancellationVersion = this.orchestrator.getCancellationVersion(parentTaskId);
    const stopped = () => this.orchestrator.getCancellationVersion(parentTaskId) !== cancellationVersion ||
      ["STOPPING", "CANCELLED", "WAITING_APPROVAL"].includes(this.orchestrator.ledger.getTask(parentTaskId)?.status ?? "");
    const unfinished = (): DagExecutionResult => ({
      parentTask: this.orchestrator.ledger.getTask(parentTaskId)!, children, ok: false,
      integratedCount, failedTaskIds, blockedTaskIds,
    });

    if (parent.status === "CANCELLED" || parent.status === "STOPPING" || parent.status === "WAITING_APPROVAL") {
      return {
        parentTask: parent,
        children,
        ok: false,
        integratedCount,
        failedTaskIds,
        blockedTaskIds,
      };
    }

    if (integratedCount < children.length) {
      this.setTaskStatus(parentTaskId, "FAILED");
      parent = this.orchestrator.ledger.getTask(parentTaskId)!;
      this.orchestrator.bus.emit({
        type: "dag.failed",
        taskId: parentTaskId,
        timestamp: Date.now(),
        data: {
          parentTaskId,
          integratedCount,
          total: children.length,
          failedTaskIds,
          blockedTaskIds,
        },
      });
      return {
        parentTask: parent,
        children,
        ok: false,
        integratedCount,
        failedTaskIds,
        blockedTaskIds,
      };
    }

    // All child branches are integrated into `kovra/<parentId>`!
    // Run the parent task's full integration verification gate if configured.
    let parentVerificationSummary: { command: string; ok: boolean; exitCode: number; durationMs: number } | undefined;
    if (parent.verifyCommand) {
      try {
        const command = parent.verifyCommand;
        this.setTaskStatus(parentTaskId, "VERIFYING");
        let verification = await this.verifyParent(parentTaskId, command);
        if (stopped()) return unfinished();
        if (!verification.ok) {
          const failureSnippet = extractVerificationExcerpt(verification, 2200);
          const repaired = await this.runParentTask(parentTaskId, {
            role: "fix",
            // The DAG owns its mandatory gate independently of the generic autoVerify option.
            skipAutoVerify: true,
            roleInstruction:
              `All ${children.length} DAG subtasks have been merged into \`${parent.branchName}\`, ` +
              `but the final integration verification command \`${verification.command}\` failed (exit ${verification.exitCode}).\n\n` +
              `Output:\n${failureSnippet}\n\nFix the integration issue across the combined codebase so verification passes.`,
          });
          if (stopped()) return unfinished();
          if (repaired.status !== "READY_FOR_HUMAN") throw new Error(`Integration repair ended with status=${repaired.status}`);
          this.setTaskStatus(parentTaskId, "VERIFYING");
          verification = await this.verifyParent(parentTaskId, command);
          if (stopped()) return unfinished();
        }
        parentVerificationSummary = { command: verification.command, ok: verification.ok,
          exitCode: verification.exitCode, durationMs: verification.durationMs };
        if (!verification.ok) throw new Error(`Final integration verification failed: ${command} (exit ${verification.exitCode})`);
      } catch (error) {
        if (stopped()) return unfinished();
        this.setTaskStatus(parentTaskId, "FAILED");
        this.orchestrator.bus.emit({ type: "dag.failed", taskId: parentTaskId, timestamp: Date.now(),
          data: { parentTaskId, reason: error instanceof Error ? error.message : String(error),
            integratedCount, total: children.length, verification: parentVerificationSummary } });
        return unfinished();
      }
    }

    if (stopped()) return unfinished();

    this.setTaskStatus(parentTaskId, "READY_FOR_HUMAN");
    if (stopped()) return unfinished();
    parent = this.orchestrator.ledger.getTask(parentTaskId)!;

    this.orchestrator.bus.emit({
      type: "dag.completed",
      taskId: parentTaskId,
      timestamp: Date.now(),
      data: {
        parentTaskId,
        branchName: parent.branchName,
        integratedCount,
        total: children.length,
        verification: parentVerificationSummary,
      },
    });

    return {
      parentTask: parent,
      children,
      ok: true,
      integratedCount,
      failedTaskIds: [],
      blockedTaskIds: [],
    };
  }

  private buildUpstreamContextInstruction(
    parentTaskId: string,
    childTaskId: string,
    depTaskIds: string[],
  ): string | undefined {
    const parent = this.orchestrator.ledger.getTask(parentTaskId);
    const child = this.orchestrator.ledger.getTask(childTaskId);
    if (!parent || !child) return undefined;

    const lines: string[] = [
      `This subtask (**${child.dagKey ?? child.id}**) is part of a parent Task DAG (${parent.id}).`,
      `Parent Goal: ${parent.goal}`,
    ];

    if (depTaskIds.length > 0) {
      lines.push("", "### Already Integrated Upstream Dependencies (present in your worktree on disk):");
      for (const depId of depTaskIds) {
        const dep = this.orchestrator.ledger.getTask(depId);
        if (!dep) continue;
        const lastSummary = dep.runs.at(-1)?.summary?.slice(0, 300);
        const decs = dep.decisions.map((d) => d.summary).join("; ");
        lines.push(
          `- **${dep.dagKey ?? dep.id}** (commit ${dep.integrationCommit ?? "merged"}): ${dep.goal}` +
            (decs ? ` | Decisions: ${decs}` : "") +
            (lastSummary ? ` | Summary: ${lastSummary}` : ""),
        );
      }
    }

    lines.push(
      "",
      "Build cleanly on top of the current files on disk. Stay scoped to your subtask so your branch merges cleanly into the parent integration branch.",
    );

    return lines.join("\n");
  }

  private setTaskStatus(taskId: string, status: TaskLedger["status"], resumeCancelled = false): void {
    const currentStatus = this.orchestrator.ledger.getTask(taskId)?.status;
    if (currentStatus === "STOPPING" || (currentStatus === "CANCELLED" && !resumeCancelled)) return;
    this.orchestrator.ledger.updateTaskState(taskId, {
      status,
      activeRunId: null,
      activeDriverId: null,
    });
    this.orchestrator.bus.emit({
      type: "task.status_changed",
      taskId,
      timestamp: Date.now(),
      data: { status },
    });
  }
}

export function isChildIntegrated(task: TaskLedger): boolean {
  return task.status === "DONE" && Boolean(task.integratedAt);
}
