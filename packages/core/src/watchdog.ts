import type {
  HandoffReason,
  NormalizedAgentEvent,
  RunRecord,
  TaskBudget,
  WatchdogConfig,
} from "./types.ts";

export interface WatchdogVerdict {
  action: "continue" | "failover" | "abort";
  reason?: HandoffReason;
  detail?: string;
  cooldownSec?: number;
}

export interface OscillationDetectionResult {
  oscillating: boolean;
  kind?: "zero_progress" | "cycle";
  matchingRunId?: string;
  detail?: string;
}

const QUOTA_PATTERNS: RegExp[] = [
  /\b429\b/i,
  /rate[\s_-]?limit/i,
  /quota[\s_-]?exceeded/i,
  /usage[\s_-]?limit/i,
  /insufficient[\s_-]?quota/i,
  /credit[\s_-]?balance/i,
  /out of (credits|quota|usage)/i,
  /too many requests/i,
  /limit reached/i,
  /额度(不足|用完|已用尽|超限)/,
  /限流/,
];

export function isQuotaErrorMessage(message: string): boolean {
  return QUOTA_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Cross-run workspace oscillation detector powered by hidden-ref Git tree SHAs.
 * Detects:
 *  - `zero_progress`: two consecutive non-passing runs produced the exact same tree SHA.
 *  - `cycle`: A -> B -> A oscillation where the latest failing run reverted back to an earlier failed tree SHA.
 */
export function detectWorkspaceOscillation(runs: RunRecord[]): OscillationDetectionResult {
  const candidates = runs.filter((r) => Boolean(r.checkpointTreeSha) && r.verifiedOk !== true);
  if (candidates.length < 2) {
    return { oscillating: false };
  }

  const latest = candidates[candidates.length - 1];
  const prev = candidates[candidates.length - 2];

  if (latest.checkpointTreeSha === prev.checkpointTreeSha) {
    return {
      oscillating: true,
      kind: "zero_progress",
      matchingRunId: prev.id,
      detail: `Consecutive failing runs (${prev.id} and ${latest.id}) produced identical workspace tree ${latest.checkpointTreeSha?.slice(0, 10)} (zero progress).`,
    };
  }

  for (let i = candidates.length - 3; i >= 0; i -= 1) {
    if (candidates[i].checkpointTreeSha === latest.checkpointTreeSha) {
      return {
        oscillating: true,
        kind: "cycle",
        matchingRunId: candidates[i].id,
        detail: `Workspace oscillation cycle detected: run ${latest.id} returned to the exact failed tree ${latest.checkpointTreeSha?.slice(0, 10)} from earlier run ${candidates[i].id}.`,
      };
    }
  }

  return { oscillating: false };
}

export class RunWatchdog {
  private readonly config: WatchdogConfig;
  private lastEventAt = Date.now();
  private readonly failureCounts = new Map<string, number>();
  private lastToolCallSig = "";
  private lastCycleSig = "";
  private consecutiveCycleCount = 0;
  private consecutiveMonologues = 0;

  constructor(config: WatchdogConfig) {
    this.config = config;
  }

  touch(): void {
    this.lastEventAt = Date.now();
  }

  isStalled(now = Date.now()): boolean {
    return now - this.lastEventAt > this.config.stallTimeoutMs;
  }

  inspectEvent(event: NormalizedAgentEvent, budget: TaskBudget): WatchdogVerdict {
    this.touch();

    if (event.type === "quota_error") {
      return {
        action: "failover",
        reason: event.retryAfterSec ? "RATE_LIMITED" : "QUOTA_EXHAUSTED",
        detail: event.rawMessage,
        cooldownSec: event.retryAfterSec ?? this.config.defaultCooldownSec,
      };
    }

    if (event.type === "error") {
      if (isQuotaErrorMessage(event.message)) {
        return {
          action: "failover",
          reason: "QUOTA_EXHAUSTED",
          detail: event.message,
          cooldownSec: this.config.defaultCooldownSec,
        };
      }
      if (event.fatal) {
        return {
          action: "failover",
          reason: "ERROR_RECOVERY",
          detail: event.message,
          cooldownSec: 60,
        };
      }
    }

    if (event.type === "tool_call") {
      this.consecutiveMonologues = 0;
      const argsStr = safeStringify(event.args).slice(0, 180);
      this.lastToolCallSig = `${event.tool}:${argsStr}`;
    }

    if (event.type === "tool_result") {
      this.consecutiveMonologues = 0;

      // 1. Repeated identical failing tool call loop
      if (!event.ok) {
        const signature = `${event.tool}:${event.outputSnippet.slice(0, 120)}`;
        const count = (this.failureCounts.get(signature) ?? 0) + 1;
        this.failureCounts.set(signature, count);
        if (count >= this.config.loopThreshold) {
          return {
            action: "failover",
            reason: "LOOP_STUCK",
            detail: `Repeated tool failure (${count}x) on ${event.tool}: ${event.outputSnippet.slice(0, 120)}`,
            cooldownSec: 120,
          };
        }
      }

      // 2. Action-Observation stagnation loop (even when tool returns ok=true, e.g. repeating identical `ls`/`grep`)
      const cycleSig = `${this.lastToolCallSig || event.tool}=>${event.ok ? "ok" : "err"}:${event.outputSnippet.slice(0, 140)}`;
      if (cycleSig === this.lastCycleSig) {
        this.consecutiveCycleCount += 1;
      } else {
        this.lastCycleSig = cycleSig;
        this.consecutiveCycleCount = 1;
      }
      const repeatThreshold = Math.max(2, this.config.repeatActionThreshold ?? 3);
      if (this.consecutiveCycleCount >= repeatThreshold) {
        return {
          action: "failover",
          reason: "LOOP_STUCK",
          detail: `Action-observation stagnation (${this.consecutiveCycleCount}x identical cycles): ${cycleSig.slice(0, 160)}`,
          cooldownSec: 90,
        };
      }
    }

    // 3. Monologue idle spin (consecutive non-final messages without invoking any tool)
    if (event.type === "message") {
      if (event.final) {
        this.consecutiveMonologues = 0;
      } else {
        this.consecutiveMonologues += 1;
        const monoThreshold = Math.max(3, this.config.monologueThreshold ?? 6);
        if (this.consecutiveMonologues >= monoThreshold) {
          return {
            action: "failover",
            reason: "LOOP_STUCK",
            detail: `Agent monologue idle spin (${this.consecutiveMonologues} consecutive messages with zero tool progress).`,
            cooldownSec: 90,
          };
        }
      }
    }

    if (event.type === "completed") {
      this.consecutiveMonologues = 0;
    }

    if (event.type === "usage") {
      const projectedCost = budget.spentCostUsd + (event.costUsd ?? 0);
      if (budget.maxCostUsd !== undefined && projectedCost > budget.maxCostUsd) {
        return {
          action: "abort",
          detail: `Task budget exceeded: $${projectedCost.toFixed(4)} > $${budget.maxCostUsd.toFixed(4)}`,
        };
      }
    }

    return { action: "continue" };
  }
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? "");
  } catch {
    return String(value);
  }
}
