import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AgentRole,
  EscalationEntry,
  PermissionMode,
  RunRecord,
  TaskLedger,
  WorkspaceSnapshot,
} from "./types.ts";

export interface BeforeDispatchContext {
  task: TaskLedger;
  role: AgentRole;
  driverId?: string;
  permissionMode: PermissionMode;
  instruction?: string;
}

export interface BeforeDispatchResult {
  block?: boolean;
  reason?: string;
  driverId?: string;
  permissionMode?: PermissionMode;
  instruction?: string;
}

export interface AfterRunContext {
  task: TaskLedger;
  run: RunRecord;
  outcomeKind: "completed" | "failover" | "cancelled" | "aborted";
}

export interface BeforeMergeContext {
  task: TaskLedger;
  snapshot: WorkspaceSnapshot;
  commitMessage: string;
  force: boolean;
}

export interface BeforeMergeResult {
  block?: boolean;
  reason?: string;
  commitMessage?: string;
}

export interface WatchdogAlertContext {
  taskId: string;
  runId?: string;
  driverId: string;
  reason: string;
  detail?: string;
}

export interface EscalationHookContext {
  task: TaskLedger;
  escalation: EscalationEntry;
}

export interface KovraExtensionHooks {
  /** Human-readable extension name (e.g. "security-merge-gate"). */
  name: string;
  beforeDispatch?: (
    ctx: BeforeDispatchContext,
  ) => Promise<BeforeDispatchResult | void> | BeforeDispatchResult | void;
  afterRun?: (ctx: AfterRunContext) => Promise<void> | void;
  beforeMerge?: (
    ctx: BeforeMergeContext,
  ) => Promise<BeforeMergeResult | void> | BeforeMergeResult | void;
  onWatchdogAlert?: (ctx: WatchdogAlertContext) => Promise<void> | void;
  onEscalation?: (ctx: EscalationHookContext) => Promise<void> | void;
}

export class HookBlockedError extends Error {
  readonly hookName: string;
  readonly stage: "beforeDispatch" | "beforeMerge";

  constructor(hookName: string, stage: "beforeDispatch" | "beforeMerge", reason: string) {
    super(`Blocked by hook "${hookName}" (${stage}): ${reason}`);
    this.name = "HookBlockedError";
    this.hookName = hookName;
    this.stage = stage;
  }
}

/**
 * Lightweight, Pi-inspired typed lifecycle hook registry for extending Kovra's orchestration kernel
 * without mutating core runtime code.
 */
export class KovraHookRegistry {
  private readonly extensions: KovraExtensionHooks[] = [];

  register(ext: KovraExtensionHooks): () => void {
    this.extensions.push(ext);
    return () => {
      const idx = this.extensions.indexOf(ext);
      if (idx >= 0) this.extensions.splice(idx, 1);
    };
  }

  list(): string[] {
    return this.extensions.map((e) => e.name);
  }

  async runBeforeDispatch(initial: BeforeDispatchContext): Promise<BeforeDispatchContext> {
    let ctx: BeforeDispatchContext = { ...initial };
    for (const ext of this.extensions) {
      if (!ext.beforeDispatch) continue;
      const res = await ext.beforeDispatch(ctx);
      if (!res) continue;
      if (res.block) {
        throw new HookBlockedError(ext.name, "beforeDispatch", res.reason ?? "Disallowed by policy");
      }
      ctx = {
        ...ctx,
        driverId: res.driverId !== undefined ? res.driverId : ctx.driverId,
        permissionMode: res.permissionMode !== undefined ? res.permissionMode : ctx.permissionMode,
        instruction: res.instruction !== undefined ? res.instruction : ctx.instruction,
      };
    }
    return ctx;
  }

  async runAfterRun(ctx: AfterRunContext): Promise<void> {
    for (const ext of this.extensions) {
      if (!ext.afterRun) continue;
      try {
        await ext.afterRun(ctx);
      } catch {
        // Isolate non-blocking extension errors from core run lifecycle.
      }
    }
  }

  async runBeforeMerge(initial: BeforeMergeContext): Promise<BeforeMergeContext> {
    let ctx: BeforeMergeContext = { ...initial };
    for (const ext of this.extensions) {
      if (!ext.beforeMerge) continue;
      const res = await ext.beforeMerge(ctx);
      if (!res) continue;
      if (res.block) {
        throw new HookBlockedError(ext.name, "beforeMerge", res.reason ?? "Merge rejected by policy");
      }
      if (res.commitMessage) {
        ctx = { ...ctx, commitMessage: res.commitMessage };
      }
    }
    return ctx;
  }

  async runOnWatchdogAlert(ctx: WatchdogAlertContext): Promise<void> {
    for (const ext of this.extensions) {
      if (!ext.onWatchdogAlert) continue;
      try {
        await ext.onWatchdogAlert(ctx);
      } catch {
        // Isolate non-blocking extension errors.
      }
    }
  }

  async runOnEscalation(ctx: EscalationHookContext): Promise<void> {
    for (const ext of this.extensions) {
      if (!ext.onEscalation) continue;
      try {
        await ext.onEscalation(ctx);
      } catch {
        // Isolate non-blocking extension errors.
      }
    }
  }
}

/**
 * Loads optional workspace lifecycle hooks from `<dataDir>/hooks.mjs` or `<dataDir>/hooks.ts`.
 * Supported exports: default export (single hook or array of hooks) or named `hooks` export.
 */
export async function loadWorkspaceHooks(
  dataDir: string,
  registry: KovraHookRegistry,
): Promise<string[]> {
  const candidates = [join(dataDir, "hooks.mjs"), join(dataDir, "hooks.ts")];
  const loaded: string[] = [];

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      const mod = (await import(pathToFileURL(filePath).href)) as {
        default?: KovraExtensionHooks | KovraExtensionHooks[];
        hooks?: KovraExtensionHooks | KovraExtensionHooks[];
      };
      const raw = mod.default ?? mod.hooks;
      const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
      for (const ext of list) {
        if (ext && typeof ext.name === "string") {
          registry.register(ext);
          loaded.push(ext.name);
        }
      }
    } catch {
      // Non-fatal: invalid user hook file should not crash daemon startup.
    }
  }

  return loaded;
}
