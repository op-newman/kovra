import type { HandoffReason, NormalizedAgentEvent, TaskBudget, WatchdogConfig } from "./types.ts";

export interface WatchdogVerdict {
  action: "continue" | "failover" | "abort";
  reason?: HandoffReason;
  detail?: string;
  cooldownSec?: number;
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

export class RunWatchdog {
  private readonly config: WatchdogConfig;
  private lastEventAt = Date.now();
  private readonly failureCounts = new Map<string, number>();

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

    if (event.type === "tool_result" && !event.ok) {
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
