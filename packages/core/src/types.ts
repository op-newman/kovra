export type TaskStatus =
  | "PENDING"
  | "BLOCKED"
  | "RUNNING"
  | "STOPPING"
  | "HANDING_OFF"
  | "WAITING_APPROVAL"
  | "VERIFYING"
  | "INTEGRATING"
  | "READY_FOR_HUMAN"
  | "DONE"
  | "CANCELLED"
  | "FAILED";

export type RunStatus =
  | "RUNNING"
  | "COMPLETED"
  | "INTERRUPTED"
  | "FAILED_QUOTA"
  | "FAILED_STALL"
  | "FAILED_LOOP"
  | "FAILED_ERROR";

export type HandoffReason =
  | "QUOTA_EXHAUSTED"
  | "RATE_LIMITED"
  | "LOOP_STUCK"
  | "STALL_TIMEOUT"
  | "STAGE_TRANSITION"
  | "REVIEW_FEEDBACK"
  | "MANUAL"
  | "ERROR_RECOVERY";

export type AgentRole =
  | "architect"
  | "implement"
  | "review"
  | "fix"
  | "verify"
  | "research";

export type PermissionMode =
  | "read-only"
  | "workspace-write"
  | "full-auto";

export type WorkspaceMode =
  | "local-readonly"
  | "local-inplace"
  | "isolated";

export type ProjectWorkspacePolicy = "auto" | "isolated" | "local-inplace";

export interface ProjectRecord {
  id: string;
  name: string;
  repoPath: string;
  defaultWorkspacePolicy: ProjectWorkspacePolicy;
  defaultVerifyCommand?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number;
}

export interface BrainSessionRecord {
  id: string;
  title: string;
  projectScopeId?: string;
  unreadCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceStrategyDecision {
  workspaceMode: WorkspaceMode;
  detachedHead: boolean;
  reason: string;
}

export interface WorkspaceProjectConfig {
  /** Extra gitignored files/dirs copied from main repo into new isolated worktrees (in addition to `.worktreeinclude`). */
  includeFiles?: string[];
  /** Relative directories symlinked/junctioned from main repo into isolated worktrees (e.g. `["node_modules"]`). */
  symlinks?: string[];
  /** Setup commands run inside a newly provisioned isolated worktree. */
  setup?: string | string[];
  setupUnix?: string | string[];
  setupWindows?: string | string[];
  /** Archive/teardown commands run right before an isolated worktree is removed. */
  archive?: string | string[];
  /** Base port for dynamic per-workspace `$KOVRA_PORT` allocation (default 4400). */
  basePort?: number;
}

export interface PrepareWorktreeOptions {
  mode?: WorkspaceMode;
  detached?: boolean;
  port?: number;
}

export interface ApplyLocalResult {
  ok: boolean;
  appliedFiles: string[];
  backupCheckpointRef?: string;
  error?: string;
}

export interface PromoteBranchResult {
  ok: boolean;
  branchName?: string;
  previousBranch?: string;
  error?: string;
}

export type RoutingStrategy =
  | "priority"
  | "cost-first"
  | "quality-first"
  | "quota-balanced";

export interface RoutingPolicy {
  strategy: RoutingStrategy;
  preferredOrder: string[];
  roleBindings?: Partial<Record<AgentRole, string>>;
  maxFailovers?: number;
  defaultCooldownSec?: number;
}

export interface TaskBudget {
  maxCostUsd?: number;
  maxTurns?: number;
  spentCostUsd: number;
  spentTurns: number;
}

export interface TaskDecision {
  id: string;
  taskId: string;
  runId?: string;
  authorDriver: string;
  summary: string;
  createdAt: number;
}

export interface DeadEndEntry {
  id: string;
  taskId: string;
  runId?: string;
  driver: string;
  approach: string;
  reason: string;
  createdAt: number;
}

export interface WorkspaceSnapshot {
  capturedAt: number;
  gitCommit: string;
  branchName: string;
  isGitRepo: boolean;
  changedFiles: string[];
  untrackedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
  lastVerification?: VerificationResult;
}

export interface VerificationResult {
  command: string;
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  ranAt: number;
}

export interface HandoffPack {
  id: string;
  taskId: string;
  fromDriver: string;
  toDriver?: string;
  reason: HandoffReason;
  createdAt: number;
  goal: string;
  acceptanceCriteria: string[];
  completedItems: string[];
  keyDecisions: string[];
  deadEnds: Array<{ approach: string; reason: string; driver: string }>;
  recentActivity: string[];
  repoMemory: string[];
  workspaceSnapshot: WorkspaceSnapshot;
  nextStepInstruction: string;
  /** High-signal LLM-synthesized semantic summary (Handoff 2.0), when available. */
  semanticSummary?: string;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface RunRecord {
  id: string;
  taskId: string;
  driverId: string;
  role: AgentRole;
  status: RunStatus;
  startedAt: number;
  endedAt?: number;
  summary?: string;
  errorMessage?: string;
  usage: RunUsage;
  handoffInId?: string;
  /** Hidden Git ref (`refs/kovra/checkpoints/<taskId>/<runId>-base`) captured before the run started. */
  baseCheckpointRef?: string;
  /** Hidden Git ref (`refs/kovra/checkpoints/<taskId>/<runId>`) captured after the run ended. */
  checkpointRef?: string;
  /** Git tree SHA of the post-run workspace snapshot (used for O(1) oscillation detection). */
  checkpointTreeSha?: string;
  /** Objective verification pass/fail outcome recorded after this run, if verification ran. */
  verifiedOk?: boolean;
}

export interface CheckpointCaptureResult {
  ok: boolean;
  ref?: string;
  commitSha?: string;
  treeSha?: string;
  error?: string;
}

export interface RunDiffResult {
  ok: boolean;
  fromRef: string;
  toRef: string;
  changedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
  error?: string;
}

export interface BrainCompactionState {
  rollingSummary: string;
  compactedUpToSeq: number;
  compactedCount: number;
  updatedAt: number;
}

export interface EscalationEntry {
  id: string;
  taskId: string;
  question: string;
  reason: string;
  options?: string[];
  status: "OPEN" | "RESOLVED";
  answer?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface ConsultationRecord {
  id: string;
  taskId: string;
  driverId: string;
  question: string;
  answer: string;
  createdAt: number;
}

export interface TaskFailure {
  message: string;
  code?: string;
  phase?: string;
  driverId?: string;
  at: number;
  executionId?: string;
}

export interface TaskLedger {
  id: string;
  repoPath: string;
  worktreePath: string;
  branchName: string;
  workspaceMode?: WorkspaceMode;
  workspacePort?: number;
  detachedHead?: boolean;
  goal: string;
  acceptanceCriteria: string[];
  verifyCommand?: string;
  status: TaskStatus;
  /** Latest recorded execution failure, exposed only while the task is FAILED. */
  failure?: TaskFailure;
  activeRunId?: string;
  activeDriverId?: string;
  parentTaskId?: string;
  dagKey?: string;
  dependsOn?: string[];
  originSessionId?: string;
  projectId?: string;
  preferredDriverId?: string;
  preferredRole?: AgentRole;
  maxParallel?: number;
  integratedAt?: number;
  integrationCommit?: string;
  routingPolicy: RoutingPolicy;
  budget: TaskBudget;
  decisions: TaskDecision[];
  deadEnds: DeadEndEntry[];
  handoffHistory: HandoffPack[];
  runs: RunRecord[];
  escalations: EscalationEntry[];
  consultations: ConsultationRecord[];
  createdAt: number;
  updatedAt: number;
}

export interface MemoryEntry {
  id: string;
  repoPath: string;
  scope: "repo" | "global";
  key: string;
  content: string;
  tags: string[];
  authorDriver: string;
  /** Pinned memories are always injected into the Brain system prompt (capped); unpinned entries live in on-demand recall. */
  pinned?: boolean;
  /** Citation/recall telemetry used for Codex-style relevance boosting and stale-memory decay. */
  usageCount?: number;
  lastUsedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type RecallSourceType = "memory" | "decision" | "dead_end" | "task" | "conversation";

export interface RecallSearchOptions {
  query: string;
  repoPath?: string;
  scope?: "repo" | "global" | "all";
  types?: RecallSourceType[];
  limit?: number;
  /** Unpinned memories unused longer than this window decay in rank (default 180 days). */
  maxUnusedDays?: number;
  /** Increment usage telemetry on returned memory entries (default true). */
  recordUsage?: boolean;
}

export interface RecallHit {
  refId: string;
  sourceType: RecallSourceType;
  title: string;
  snippet: string;
  repoPath?: string;
  scope?: "repo" | "global";
  taskId?: string;
  sessionId?: string;
  messageSeq?: number;
  pinned?: boolean;
  usageCount?: number;
  createdAt: number;
  updatedAt: number;
  score: number;
}

export interface MemoryStats {
  totalMemories: number;
  pinnedMemories: number;
  decisions: number;
  deadEnds: number;
  tasks: number;
  conversations: number;
}

export interface DriverCooldown {
  driverId: string;
  reason: string;
  untilTs: number;
  updatedAt: number;
}

export interface DriverProfile {
  id: string;
  displayName: string;
  protocol: "acp" | "headless-json" | "direct-api" | "mock";
  costTier: 1 | 2 | 3; // 1 = cheapest, 3 = premium
  qualityTier: 1 | 2 | 3; // 3 = strongest reasoning/coding
  strengths: AgentRole[];
  command?: string;
}

export interface DriverHealth {
  driverId: string;
  /** The driver probe succeeded; this does not verify a real model task. */
  available: boolean;
  probeStatus?: "available" | "unavailable" | "error" | "timeout";
  checkedAt?: number;
  lastExecution?: {
    runId: string;
    taskId: string;
    status: RunStatus;
    startedAt: number;
    endedAt?: number;
  };
  protocol: DriverProfile["protocol"];
  version?: string;
  binaryPath?: string;
  inCooldown?: boolean;
  cooldownUntil?: number;
  reason?: string;
}

export interface WorkerRunInput {
  runId: string;
  taskId: string;
  worktreePath: string;
  prompt: string;
  role: AgentRole;
  permissionMode: PermissionMode;
  model?: string;
  reasoningEffort?: string;
  maxBudgetUsd?: number;
  /** Extra workspace environment variables (e.g. KOVRA_PORT, KOVRA_ROOT_PATH, KOVRA_WORKSPACE_PATH). */
  env?: Record<string, string>;
  signal: AbortSignal;
}

export type PermissionRisk = "low" | "medium" | "high";

export type NormalizedAgentEvent =
  | { type: "session_started"; externalSessionId?: string; model?: string }
  | { type: "thinking"; text: string }
  | { type: "message"; text: string; final?: boolean }
  | { type: "tool_call"; tool: string; args?: unknown }
  | { type: "tool_result"; tool: string; ok: boolean; outputSnippet: string }
  | { type: "permission_request"; requestId: string; action: string; risk: PermissionRisk }
  | { type: "quota_error"; retryAfterSec?: number; rawMessage: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: "completed"; summary: string }
  | { type: "error"; fatal: boolean; message: string };

export interface AgentDriver {
  readonly profile: DriverProfile;
  probeHealth(): Promise<DriverHealth>;
  startRun(input: WorkerRunInput): AsyncIterable<NormalizedAgentEvent>;
  respondPermission?(runId: string, requestId: string, allow: boolean): Promise<void>;
  interrupt?(runId: string): Promise<void>;
  dispose?(): Promise<void> | void;
}

export interface MergeResult {
  ok: boolean;
  mergedCommit?: string;
  sourceBranch: string;
  targetBranch: string;
  cleanedUp: boolean;
  conflict?: boolean;
  error?: string;
}

export interface BranchIntegrationResult {
  ok: boolean;
  mergedCommit?: string;
  sourceBranch: string;
  targetBranch: string;
  conflict?: boolean;
  conflictedFiles?: string[];
  cleanedUpSource?: boolean;
  error?: string;
}

export interface WorkspaceAdapter {
  prepareWorktree(
    repoPath: string,
    taskId: string,
    baseBranch?: string,
    options?: PrepareWorktreeOptions,
  ): Promise<{
    worktreePath: string;
    branchName: string;
    isGitRepo: boolean;
    detachedHead?: boolean;
    port?: number;
    bootstrapped?: boolean;
  }>;
  captureSnapshot(
    worktreePath: string,
    branchName: string,
    lastVerification?: VerificationResult,
  ): Promise<WorkspaceSnapshot>;
  runVerification(
    worktreePath: string,
    command: string,
    timeoutMs?: number,
    env?: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<VerificationResult>;
  hasWorkspaceChanges?(worktreePath: string, baseBranch?: string): Promise<boolean>;
  applyWorktreeToLocal?(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    taskId: string;
  }): Promise<ApplyLocalResult>;
  promoteDetachedToBranch?(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
  }): Promise<PromoteBranchResult>;
  allocatePort?(repoPath: string, taskId: string): number;
  releasePort?(taskId: string): void;
  getWorkspaceProjectConfig?(repoPath: string): {
    config: WorkspaceProjectConfig;
    hasConfigFile: boolean;
    hasWorktreeInclude: boolean;
    worktreeIncludeEntries: string[];
  };
  mergeWorktree(options: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    commitMessage: string;
    cleanupAfterMerge?: boolean;
  }): Promise<MergeResult>;
  integrateBranchIntoWorktree(options: {
    repoPath: string;
    sourceWorktreePath: string;
    sourceBranch: string;
    targetWorktreePath: string;
    targetBranch: string;
    commitMessage: string;
    keepConflictState?: boolean;
    cleanupSourceWorktree?: boolean;
  }): Promise<BranchIntegrationResult>;
  finalizeMergeInWorktree(
    worktreePath: string,
    commitMessage: string,
  ): Promise<{
    ok: boolean;
    mergedCommit?: string;
    remainingConflicts?: string[];
    error?: string;
  }>;
  abortMergeInWorktree(worktreePath: string, options?: { recoveryTaskId?: string }): Promise<void>;
  captureCheckpoint(options: {
    worktreePath: string;
    taskId: string;
    checkpointName: string;
    message?: string;
  }): Promise<CheckpointCaptureResult>;
  diffCheckpoints(
    worktreePath: string,
    fromRef: string,
    toRef: string,
    maxChars?: number,
  ): Promise<RunDiffResult>;
  restoreCheckpoint(
    worktreePath: string,
    checkpointRef: string,
  ): Promise<{ ok: boolean; error?: string }>;
  removeWorktree(repoPath: string, worktreePath: string, branchName?: string): Promise<void>;
  pruneOrphanWorktreeDirs?(repoPath: string): Promise<string[]>;
}

export interface StoredEvent {
  seq: number;
  taskId: string;
  runId?: string;
  driverId?: string;
  eventType: string;
  payload: unknown;
  createdAt: number;
}

export interface KovraSystemEvent {
  type:
    | "task.created"
    | "task.failed"
    | "routing.selected"
    | "task.status_changed"
    | "task.cancelled"
    | "task.recovered"
    | "task.merged"
    | "workspace.applied_local"
    | "workspace.branch_created"
    | "workspace.auto_cleaned"
    | "dag.created"
    | "dag.node_unblocked"
    | "dag.node_integrated"
    | "dag.merge_conflict"
    | "dag.conflict_resolved"
    | "dag.completed"
    | "dag.failed"
    | "run.started"
    | "run.event"
    | "run.finished"
    | "checkpoint.captured"
    | "checkpoint.reverted"
    | "handoff.compiled"
    | "handoff.triggered"
    | "consult.started"
    | "consult.completed"
    | "escalation.opened"
    | "escalation.resolved"
    | "router.decision"
    | "brain.status"
    | "brain.message"
    | "brain.tool_call"
    | "brain.compacted"
    | "brain.error"
    | "brain.session_updated"
    | "project.updated"
    | "trigger.fired"
    | "notification.sent"
    | "driver.cooldown"
    | "daemon.lease_lost"
    | "verification.completed"
    | "watchdog.alert"
    | "hook.blocked";
  taskId?: string;
  runId?: string;
  driverId?: string;
  timestamp: number;
  data: Record<string, unknown>;
}

export interface BrainConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  autoCompactThreshold?: number;
  eventBatchWindowMs?: number;
}

export interface BrainMessageRecord {
  id: string;
  sessionId?: string;
  role: "user" | "assistant" | "system_event";
  content: string;
  toolCalls?: unknown[];
  createdAt: number;
}

export type RouterAction =
  | {
      action: "dispatch";
      driverId?: string;
      role?: AgentRole;
      instruction: string;
      reason: string;
    }
  | {
      action: "handoff";
      toDriver?: string;
      instruction: string;
      reason: string;
    }
  | {
      action: "consult";
      driverId?: string;
      question: string;
      reason: string;
    }
  | {
      action: "verify";
      command?: string;
      reason: string;
    }
  | {
      action: "escalate";
      question: string;
      options?: string[];
      reason: string;
    }
  | {
      action: "finish";
      summary: string;
      reason: string;
    };

export interface WorkflowStageSpec {
  name: string;
  role: AgentRole;
  driverId?: string;
  excludeDrivers?: string[];
  permissionMode?: PermissionMode;
  promptTemplate?: string;
  runVerificationAfter?: boolean;
}

export interface WatchdogConfig {
  stallTimeoutMs: number;
  loopThreshold: number;
  defaultCooldownSec: number;
  /** Number of identical (tool+args -> output) cycles before declaring stagnation (default 3). */
  repeatActionThreshold?: number;
  /** Number of consecutive prose/thinking events with zero tool progress before flagging idle spin (default 6). */
  monologueThreshold?: number;
}

export interface NotificationConfig {
  enabled: boolean;
  feishuWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  genericWebhookUrl?: string;
  githubWebhookSecret?: string;
}

export type TriggerKind = "command_watch" | "interval_prompt";

export interface TriggerRecord {
  id: string;
  name: string;
  kind: TriggerKind;
  enabled: boolean;
  intervalSec: number;
  command?: string;
  prompt?: string;
  lastRunAt?: number;
  lastStatus?: "OK" | "FAILED" | "FIRED";
  lastOutput?: string;
  createdAt: number;
}

export interface KovraConfig {
  dataDir: string;
  defaultRoutingPolicy: RoutingPolicy;
  watchdog: WatchdogConfig;
  permissionMode: PermissionMode;
  autoVerify: boolean;
  brain: BrainConfig;
  notifications?: NotificationConfig;
}
