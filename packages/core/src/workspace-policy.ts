import type {
  AgentRole,
  ProjectWorkspacePolicy,
  WorkspaceMode,
  WorkspaceStrategyDecision,
} from "./types.ts";

export interface ResolveWorkspaceStrategyInput {
  role: AgentRole;
  explicitMode?: WorkspaceMode;
  explicitDetached?: boolean;
  hasVerifyCommand?: boolean;
  projectPolicy?: ProjectWorkspacePolicy;
  hasActiveTasksOnRepo?: boolean;
  isRepoDirty?: boolean;
  isDag?: boolean;
}

/**
 * Deterministic workspace isolation policy engine.
 * Keeps Git Worktree / Detached HEAD mechanics invisible to end users:
 * - Explicit overrides are always honored.
 * - Read-only roles (`research`, `review`) default to zero-overhead `local-readonly`
 *   unless a `verifyCommand` is requested, in which case they auto-isolate on a clean
 *   Detached HEAD worktree so tests run without touching the main working tree or
 *   hitting read-only sandbox spawn restrictions.
 * - Concurrent work, DAGs, or dirty main working trees automatically isolate on Detached HEAD
 *   so branch lists stay clean until promoted.
 * - Single clean-repo coding tasks honor the project's policy (`auto` / `isolated` -> detached
 *   sandbox; `local-inplace` -> direct local edit guarded by write lock + hidden checkpoints).
 */
export function resolveWorkspaceStrategy(
  input: ResolveWorkspaceStrategyInput,
): WorkspaceStrategyDecision {
  if (input.explicitMode) {
    if (input.explicitMode === "isolated") {
      const detachedHead = input.explicitDetached ?? false;
      return {
        workspaceMode: "isolated",
        detachedHead,
        reason: detachedHead
          ? "Explicitly requested detached isolated worktree."
          : "Explicitly requested isolated worktree.",
      };
    }
    return {
      workspaceMode: input.explicitMode,
      detachedHead: false,
      reason: `Explicitly requested ${input.explicitMode} workspace mode.`,
    };
  }

  if (input.role === "research" || input.role === "review") {
    if (input.hasVerifyCommand) {
      return {
        workspaceMode: "isolated",
        detachedHead: input.explicitDetached ?? true,
        reason: `Role "${input.role}" requested a verification command; isolating on a detached worktree so tests run safely without touching the main working tree.`,
      };
    }
    return {
      workspaceMode: "local-readonly",
      detachedHead: false,
      reason: `Role "${input.role}" is read-only; running directly against repository without worktree overhead.`,
    };
  }

  if (input.isDag) {
    return {
      workspaceMode: "isolated",
      detachedHead: false,
      reason: "Task DAG uses an isolated parent integration branch.",
    };
  }

  if (input.hasActiveTasksOnRepo) {
    return {
      workspaceMode: "isolated",
      detachedHead: input.explicitDetached ?? true,
      reason: "Another task is active on this repository; isolating automatically to prevent conflicts.",
    };
  }

  if (input.isRepoDirty) {
    return {
      workspaceMode: "isolated",
      detachedHead: input.explicitDetached ?? true,
      reason: "Main repository has uncommitted changes; isolating automatically on a clean detached worktree.",
    };
  }

  if (input.projectPolicy === "local-inplace") {
    return {
      workspaceMode: "local-inplace",
      detachedHead: false,
      reason: "Single clean-repo task honoring project preference for direct local edits (protected by checkpoint).",
    };
  }

  return {
    workspaceMode: "isolated",
    detachedHead: input.explicitDetached ?? true,
    reason: "Defaulting to clean detached sandbox (zero branch pollution; auto-reclaimed if unchanged).",
  };
}
