import type { LedgerStore } from "./ledger-store.ts";
import type { AgentDriver, AgentRole, DriverHealth, RoutingPolicy } from "./types.ts";

export interface DriverSelectionRequest {
  role: AgentRole;
  policy: RoutingPolicy;
  explicitDriverId?: string;
  excludeDrivers?: string[];
}

export class DriverRouter {
  private readonly drivers = new Map<string, AgentDriver>();
  private readonly ledger: LedgerStore;

  constructor(ledger: LedgerStore, drivers: AgentDriver[] = []) {
    this.ledger = ledger;
    for (const driver of drivers) {
      this.register(driver);
    }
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

  async probeAll(): Promise<DriverHealth[]> {
    const results = await Promise.all(
      this.list().map(async (driver) => {
        const health = await driver.probeHealth();
        const cooldown = this.ledger.getActiveCooldown(driver.profile.id);
        if (cooldown) {
          return {
            ...health,
            inCooldown: true,
            cooldownUntil: cooldown.untilTs,
            reason: `Cooldown until ${new Date(cooldown.untilTs).toISOString()} (${cooldown.reason})`,
          };
        }
        return { ...health, inCooldown: false };
      }),
    );
    return results;
  }

  async selectDriver(request: DriverSelectionRequest): Promise<AgentDriver> {
    const excluded = new Set(request.excludeDrivers ?? []);

    if (request.explicitDriverId) {
      const explicit = this.drivers.get(request.explicitDriverId);
      if (!explicit) {
        throw new Error(`Unknown driver: ${request.explicitDriverId}`);
      }
      const health = await explicit.probeHealth();
      if (!health.available) {
        throw new Error(`Driver ${request.explicitDriverId} is unavailable: ${health.reason ?? "probe failed"}`);
      }
      return explicit;
    }

    const candidates: Array<{ driver: AgentDriver; score: number }> = [];
    const roleBoundId = request.policy.roleBindings?.[request.role];

    for (const driver of this.drivers.values()) {
      const id = driver.profile.id;
      if (excluded.has(id)) continue;
      if (this.ledger.getActiveCooldown(id)) continue;

      const health = await driver.probeHealth();
      if (!health.available) continue;

      let score = 0;

      if (roleBoundId && roleBoundId === id) {
        score += 1000;
      }

      if (driver.profile.strengths.includes(request.role)) {
        score += 200;
      }

      const orderIdx = request.policy.preferredOrder.indexOf(id);
      if (orderIdx >= 0) {
        score += Math.max(10, 150 - orderIdx * 30);
      }

      if (request.policy.strategy === "cost-first") {
        score += (4 - driver.profile.costTier) * 80;
      } else if (request.policy.strategy === "quality-first") {
        score += driver.profile.qualityTier * 80;
      } else if (request.policy.strategy === "quota-balanced") {
        score += 50;
      }

      candidates.push({ driver, score });
    }

    if (candidates.length === 0) {
      const cooldowns = this.ledger.listActiveCooldowns();
      const cooldownSummary = cooldowns.map((c) => `${c.driverId}(${c.reason})`).join(", ");
      throw new Error(
        `No available agent drivers for role "${request.role}"` +
          (excluded.size > 0 ? ` (excluded: ${[...excluded].join(", ")})` : "") +
          (cooldownSummary ? ` [cooldowns: ${cooldownSummary}]` : ""),
      );
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].driver;
  }
}
