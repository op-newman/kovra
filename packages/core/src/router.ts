import type { LedgerStore } from "./ledger-store.ts";
import type { AgentDriver, AgentRole, DriverHealth, RoutingPolicy } from "./types.ts";

export interface DriverSelectionRequest {
  role: AgentRole;
  policy: RoutingPolicy;
  explicitDriverId?: string;
  excludeDrivers?: string[];
  signal?: AbortSignal;
}

export interface DriverSelectionDecision {
  driverId: string;
  role: AgentRole;
  strategy: RoutingPolicy["strategy"];
  explicit: boolean;
  reason: string;
  selectedAt: number;
  score?: number;
}

export type DriverSelectionErrorCode = "UNKNOWN_DRIVER" | "DRIVER_UNAVAILABLE" | "NO_AVAILABLE_DRIVERS";

export class DriverSelectionError extends Error {
  readonly code: DriverSelectionErrorCode;
  readonly statusCode: number;
  readonly driverId?: string;
  taskId?: string;

  constructor(code: DriverSelectionErrorCode, message: string, driverId?: string) {
    super(message);
    this.name = "DriverSelectionError";
    this.code = code;
    this.statusCode = code === "UNKNOWN_DRIVER" ? 400 : 503;
    this.driverId = driverId;
  }
}

export class DriverRouter {
  private readonly drivers = new Map<string, AgentDriver>();
  private readonly ledger: LedgerStore;
  private readonly probeTimeoutMs: number;

  constructor(ledger: LedgerStore, drivers: AgentDriver[] = [], options: { probeTimeoutMs?: number } = {}) {
    this.ledger = ledger;
    this.probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs! > 0
      ? Math.ceil(options.probeTimeoutMs!) : 5000;
    for (const driver of drivers) this.register(driver);
  }

  register(driver: AgentDriver): void {
    this.drivers.set(driver.profile.id, driver);
  }

  get(driverId: string): AgentDriver | undefined {
    return this.drivers.get(driverId);
  }

  list(): AgentDriver[] {
    return [...this.drivers.values()];
  }

  private async probeDriver(driver: AgentDriver, signal?: AbortSignal): Promise<DriverHealth> {
    signal?.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Error(`Health probe timed out after ${this.probeTimeoutMs}ms`);
    let health: DriverHealth;
    try {
      const raw = await Promise.race([
        Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return driver.probeHealth();
        }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timeout), this.probeTimeoutMs); }),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(signal?.reason ?? new DOMException("Driver selection cancelled", "AbortError"));
          signal?.addEventListener("abort", onAbort, { once: true });
          if (signal?.aborted) onAbort();
        }),
      ]);
      signal?.throwIfAborted();
      health = {
        ...raw,
        // A plugin must not change the identity of the driver being probed.
        driverId: driver.profile.id,
        protocol: driver.profile.protocol,
        available: raw.available === true,
        probeStatus: raw.available === true ? "available" : "unavailable",
        checkedAt: Date.now(),
      };
    } catch (err) {
      // Cancellation belongs to the execution, not to this driver's health.
      signal?.throwIfAborted();
      health = {
        driverId: driver.profile.id,
        protocol: driver.profile.protocol,
        available: false,
        probeStatus: err === timeout ? "timeout" : "error",
        reason: err instanceof Error ? err.message : String(err),
        checkedAt: Date.now(),
      };
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
    const latest = this.ledger.getLatestDriverRun(driver.profile.id);
    return {
      ...health,
      // This is observed task history, not a claim that the current connection
      // or a future run is verified by a binary/version probe.
      lastExecution: latest ? {
        runId: latest.id,
        taskId: latest.taskId,
        status: latest.status,
        startedAt: latest.startedAt,
        endedAt: latest.endedAt,
      } : undefined,
    };
  }

  async probeAll(signal?: AbortSignal): Promise<DriverHealth[]> {
    return Promise.all(this.list().map(async (driver) => {
      const health = await this.probeDriver(driver, signal);
      const cooldown = this.ledger.getActiveCooldown(driver.profile.id);
      return cooldown ? {
        ...health,
        inCooldown: true,
        cooldownUntil: cooldown.untilTs,
        reason: [health.reason, `Cooldown until ${new Date(cooldown.untilTs).toISOString()} (${cooldown.reason})`]
          .filter(Boolean).join("; "),
      } : { ...health, inCooldown: false };
    }));
  }

  async selectDriver(request: DriverSelectionRequest): Promise<AgentDriver> {
    return (await this.selectDriverWithDecision(request)).driver;
  }

  async selectDriverWithDecision(request: DriverSelectionRequest): Promise<{
    driver: AgentDriver;
    decision: DriverSelectionDecision;
  }> {
    request.signal?.throwIfAborted();
    const excluded = new Set(request.excludeDrivers ?? []);
    if (request.explicitDriverId) {
      const explicit = this.drivers.get(request.explicitDriverId);
      if (!explicit) throw new DriverSelectionError("UNKNOWN_DRIVER", `Unknown driver: ${request.explicitDriverId}`, request.explicitDriverId);
      const health = await this.probeDriver(explicit, request.signal);
      request.signal?.throwIfAborted();
      if (!health.available) {
        throw new DriverSelectionError("DRIVER_UNAVAILABLE",
          `Driver ${request.explicitDriverId} is unavailable: ${health.reason ?? "probe failed"}`, request.explicitDriverId);
      }
      return { driver: explicit, decision: {
        driverId: explicit.profile.id,
        role: request.role,
        strategy: request.policy.strategy,
        explicit: true,
        reason: `明确指定 ${explicit.profile.id}；已通过引擎探测，执行结果尚待实际运行。`,
        selectedAt: Date.now(),
      } };
    }

    // Start every eligible probe before awaiting any one plugin. A slow or
    // rejected probe cannot prevent the healthy candidates from being checked.
    const eligible = this.list().filter((driver) =>
      !excluded.has(driver.profile.id) && !this.ledger.getActiveCooldown(driver.profile.id));
    const probes = await Promise.all(eligible.map(async (driver) => ({
      driver, health: await this.probeDriver(driver, request.signal),
    })));
    request.signal?.throwIfAborted();
    const candidates: Array<{ driver: AgentDriver; score: number; factors: string[] }> = [];
    const roleBoundId = request.policy.roleBindings?.[request.role];
    for (const { driver, health } of probes) {
      const id = driver.profile.id;
      // Respect exclusions/cooldowns added while an asynchronous probe ran.
      if (!health.available || excluded.has(id) || this.ledger.getActiveCooldown(id)) continue;
      let score = 0;
      const factors: string[] = [];
      if (roleBoundId === id) { score += 1000; factors.push("角色绑定 +1000"); }
      if (driver.profile.strengths.includes(request.role)) { score += 200; factors.push("角色匹配 +200"); }
      const orderIdx = request.policy.preferredOrder.indexOf(id);
      if (orderIdx >= 0) {
        const bonus = Math.max(10, 150 - orderIdx * 30);
        score += bonus; factors.push(`优先顺序第${orderIdx + 1}位 +${bonus}`);
      }
      if (request.policy.strategy === "cost-first") {
        const bonus = (4 - driver.profile.costTier) * 80;
        score += bonus; factors.push(`成本档位${driver.profile.costTier} +${bonus}`);
      } else if (request.policy.strategy === "quality-first") {
        const bonus = driver.profile.qualityTier * 80;
        score += bonus; factors.push(`质量档位${driver.profile.qualityTier} +${bonus}`);
      } else if (request.policy.strategy === "quota-balanced") {
        // Preserve the existing score semantics; this is not a quota measurement.
        score += 50; factors.push("既有 quota-balanced 固定分 +50（未测量余额）");
      }
      candidates.push({ driver, score, factors });
    }
    if (candidates.length === 0) {
      const cooldownSummary = this.ledger.listActiveCooldowns().map(c => `${c.driverId}(${c.reason})`).join(", ");
      const failures = probes.filter(x => !x.health.available)
        .map(x => `${x.driver.profile.id}: ${x.health.reason ?? x.health.probeStatus}`).join("; ");
      throw new DriverSelectionError("NO_AVAILABLE_DRIVERS",
        `No available agent drivers for role "${request.role}"` +
        (excluded.size ? ` (excluded: ${[...excluded].join(", ")})` : "") +
        (cooldownSummary ? ` [cooldowns: ${cooldownSummary}]` : "") +
        (failures ? ` [probes: ${failures}]` : ""));
    }
    // Stable sort retains registration order for ties, matching the old router.
    candidates.sort((a, b) => b.score - a.score);
    const selected = candidates[0];
    return { driver: selected.driver, decision: {
      driverId: selected.driver.profile.id,
      role: request.role,
      strategy: request.policy.strategy,
      explicit: false,
      reason: `自动路由（${request.policy.strategy}）：${selected.factors.join("；") || "无额外加分"}；总分 ${selected.score}。`,
      selectedAt: Date.now(),
      score: selected.score,
    } };
  }
}
