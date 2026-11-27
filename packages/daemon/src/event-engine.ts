import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  EventBus,
  KovraSuperBrain,
  LedgerStore,
  TriggerKind,
  TriggerRecord,
  WorkspaceAdapter,
} from "../../core/src/index.ts";

export interface CreateTriggerInput {
  name: string;
  kind: TriggerKind;
  intervalSec: number;
  command?: string;
  prompt?: string;
  enabled?: boolean;
}

export interface GitHubWebhookOutcome {
  accepted: boolean;
  actionTaken: "ignored" | "queued_for_brain";
  summary: string;
}

export class SuperAgentEventEngine {
  private readonly ledger: LedgerStore;
  private readonly workspace: WorkspaceAdapter;
  private readonly brain: KovraSuperBrain;
  private readonly bus: EventBus;
  private readonly repoPath: string;
  private readonly runningTriggers = new Set<string>();
  private tickTimer?: ReturnType<typeof setInterval>;

  constructor(deps: {
    ledger: LedgerStore;
    workspace: WorkspaceAdapter;
    brain: KovraSuperBrain;
    bus: EventBus;
    repoPath: string;
  }) {
    this.ledger = deps.ledger;
    this.workspace = deps.workspace;
    this.brain = deps.brain;
    this.bus = deps.bus;
    this.repoPath = deps.repoPath;
  }

  start(pollIntervalMs = 5000): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.tickTimer.unref?.();
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  createTrigger(input: CreateTriggerInput): TriggerRecord {
    if (input.kind === "command_watch" && !input.command?.trim()) {
      throw new Error("Trigger kind 'command_watch' requires a shell 'command'");
    }
    if (input.kind === "interval_prompt" && !input.prompt?.trim()) {
      throw new Error("Trigger kind 'interval_prompt' requires a 'prompt'");
    }
    const record: TriggerRecord = {
      id: `trg_${randomUUID().slice(0, 8)}`,
      name: input.name.trim(),
      kind: input.kind,
      enabled: input.enabled !== false,
      intervalSec: Math.max(10, Math.floor(input.intervalSec || 300)),
      command: input.command?.trim(),
      prompt: input.prompt?.trim(),
      createdAt: Date.now(),
    };
    this.ledger.upsertTrigger(record);
    return record;
  }

  toggleTrigger(id: string, enabled: boolean): TriggerRecord {
    const existing = this.ledger.getTrigger(id);
    if (!existing) throw new Error(`Trigger not found: ${id}`);
    const updated: TriggerRecord = { ...existing, enabled };
    this.ledger.upsertTrigger(updated);
    return updated;
  }

  deleteTrigger(id: string): void {
    this.ledger.deleteTrigger(id);
  }

  listTriggers(): TriggerRecord[] {
    return this.ledger.listTriggers();
  }

  async runTriggerNow(id: string): Promise<{
    trigger: TriggerRecord;
    wokeBrain: boolean;
    output: string;
  }> {
    const trigger = this.ledger.getTrigger(id);
    if (!trigger) throw new Error(`Trigger not found: ${id}`);
    return this.executeTrigger(trigger);
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const triggers = this.ledger.listTriggers();
    for (const trg of triggers) {
      if (!trg.enabled) continue;
      if (this.runningTriggers.has(trg.id)) continue;
      const elapsedMs = now - (trg.lastRunAt ?? 0);
      if (elapsedMs >= trg.intervalSec * 1000) {
        void this.executeTrigger(trg);
      }
    }
  }

  private async executeTrigger(trigger: TriggerRecord): Promise<{
    trigger: TriggerRecord;
    wokeBrain: boolean;
    output: string;
  }> {
    this.runningTriggers.add(trigger.id);
    try {
      if (trigger.kind === "command_watch" && trigger.command) {
        // L0 Fast-Path Watcher: zero LLM cost while command stays green!
        const res = await this.workspace.runVerification(this.repoPath, trigger.command, 90_000);
        const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n").slice(0, 1000);
        if (res.ok) {
          this.ledger.updateTriggerRun(trigger.id, "OK", combined || "exit 0");
          this.bus.emit({
            type: "trigger.fired",
            timestamp: Date.now(),
            data: { triggerId: trigger.id, name: trigger.name, kind: trigger.kind, ok: true, alert: false },
          });
          return { trigger: this.ledger.getTrigger(trigger.id)!, wokeBrain: false, output: combined || "OK" };
        }

        // Command failed -> wake up Super Brain!
        this.ledger.updateTriggerRun(trigger.id, "FAILED", combined || `exit ${res.exitCode}`);
        const summary =
          `L0 Command Watch "${trigger.name}" failed (exit ${res.exitCode}) on command \`${trigger.command}\`.\n` +
          `Output:\n${combined}\n\n` +
          (trigger.prompt || "Investigate the failure in an isolated Git worktree, propose or implement a fix, and verify.");
        this.brain.enqueueExternalEvent(`trigger:${trigger.name}`, summary);
        this.bus.emit({
          type: "trigger.fired",
          timestamp: Date.now(),
          data: { triggerId: trigger.id, name: trigger.name, kind: trigger.kind, ok: false, alert: true, summary },
        });
        return { trigger: this.ledger.getTrigger(trigger.id)!, wokeBrain: true, output: combined };
      }

      // interval_prompt: periodic proactive Brain instruction
      const instruction = trigger.prompt || `Periodic patrol trigger "${trigger.name}" fired.`;
      this.ledger.updateTriggerRun(trigger.id, "FIRED", instruction);
      this.brain.enqueueExternalEvent(`schedule:${trigger.name}`, instruction);
      this.bus.emit({
        type: "trigger.fired",
        timestamp: Date.now(),
        data: { triggerId: trigger.id, name: trigger.name, kind: trigger.kind, ok: true, alert: false, summary: instruction },
      });
      return { trigger: this.ledger.getTrigger(trigger.id)!, wokeBrain: true, output: instruction };
    } finally {
      this.runningTriggers.delete(trigger.id);
    }
  }

  /**
   * Native GitHub Webhook handler with optional HMAC-SHA256 verification and L0 noise filtering.
   */
  handleGitHubWebhook(params: {
    eventType: string;
    payload: Record<string, unknown>;
    rawBody: string;
    signatureHeader?: string;
    secret?: string;
  }): GitHubWebhookOutcome {
    if (params.secret) {
      const valid = verifyGitHubSignature(params.rawBody, params.signatureHeader, params.secret);
      if (!valid) {
        throw new Error("Invalid GitHub webhook signature (X-Hub-Signature-256 mismatch)");
      }
    }

    const evt = params.eventType;
    const payload = params.payload;
    const repo = ((payload.repository ?? {}) as { full_name?: string }).full_name ?? "unknown-repo";

    // 1. CI / Workflow failure (highest-signal Super-Agent event!)
    if (evt === "workflow_run" || evt === "check_run") {
      const obj = (payload[evt] ?? {}) as Record<string, unknown>;
      const conclusion = String(obj.conclusion ?? "");
      if (conclusion !== "failure" && conclusion !== "timed_out") {
        return {
          accepted: true,
          actionTaken: "ignored",
          summary: `Ignored ${evt} with conclusion=${conclusion || "pending"} (L0 Fast-Path filter).`,
        };
      }
      const name = String(obj.name ?? evt);
      const branch = String(obj.head_branch ?? ((obj.check_suite as Record<string, unknown> | undefined)?.head_branch ?? ""));
      const htmlUrl = String(obj.html_url ?? "");
      const summary = `GitHub CI failure in ${repo} (${branch || "unknown branch"}): "${name}" concluded with ${conclusion}. URL: ${htmlUrl}. Investigate and prepare a fix in an isolated worktree.`;
      this.brain.enqueueExternalEvent(`github:${evt}`, summary);
      this.bus.emit({
        type: "trigger.fired",
        timestamp: Date.now(),
        data: { source: "github", eventType: evt, alert: true, name: `GitHub ${evt}`, summary },
      });
      return { accepted: true, actionTaken: "queued_for_brain", summary };
    }

    // 2. GitHub Issues opened / labeled
    if (evt === "issues") {
      const action = String(payload.action ?? "");
      if (action !== "opened" && action !== "labeled") {
        return { accepted: true, actionTaken: "ignored", summary: `Ignored issues action=${action}.` };
      }
      const issue = (payload.issue ?? {}) as Record<string, unknown>;
      const summary = `GitHub Issue #${String(issue.number ?? "?")} (${action}) in ${repo}: "${String(issue.title ?? "")}"\nBody: ${String(issue.body ?? "").slice(0, 600)}`;
      this.brain.enqueueExternalEvent("github:issues", summary);
      this.bus.emit({
        type: "trigger.fired",
        timestamp: Date.now(),
        data: { source: "github", eventType: evt, alert: true, name: `Issue #${String(issue.number ?? "?")}`, summary },
      });
      return { accepted: true, actionTaken: "queued_for_brain", summary };
    }

    // 3. Issue / PR comments
    if (evt === "issue_comment" || evt === "pull_request_review_comment") {
      if (payload.action !== "created") {
        return { accepted: true, actionTaken: "ignored", summary: `Ignored ${evt} action=${String(payload.action)}.` };
      }
      const comment = (payload.comment ?? {}) as Record<string, unknown>;
      const user = ((comment.user ?? {}) as { login?: string }).login ?? "user";
      const target = (payload.issue ?? payload.pull_request ?? {}) as Record<string, unknown>;
      const summary = `GitHub comment by @${user} on #${String(target.number ?? "?")} (${repo}): "${String(comment.body ?? "").slice(0, 600)}"`;
      this.brain.enqueueExternalEvent(`github:${evt}`, summary);
      return { accepted: true, actionTaken: "queued_for_brain", summary };
    }

    // 4. Pull Request opened / synchronized
    if (evt === "pull_request") {
      const action = String(payload.action ?? "");
      if (action !== "opened" && action !== "synchronize") {
        return { accepted: true, actionTaken: "ignored", summary: `Ignored pull_request action=${action}.` };
      }
      const pr = (payload.pull_request ?? {}) as Record<string, unknown>;
      const summary = `GitHub PR #${String(pr.number ?? "?")} (${action}) in ${repo}: "${String(pr.title ?? "")}"`;
      this.brain.enqueueExternalEvent("github:pull_request", summary);
      return { accepted: true, actionTaken: "queued_for_brain", summary };
    }

    return {
      accepted: true,
      actionTaken: "ignored",
      summary: `Ignored unsupported GitHub event "${evt}".`,
    };
  }
}

export function verifyGitHubSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
