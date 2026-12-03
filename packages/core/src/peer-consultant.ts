import { randomUUID } from "node:crypto";
import type { EventBus } from "./event-bus.ts";
import type { LedgerStore } from "./ledger-store.ts";
import type { DriverRouter } from "./router.ts";
import type {
  AgentDriver,
  ConsultationRecord,
  KovraConfig,
  TaskLedger,
  WorkspaceAdapter,
} from "./types.ts";
import { isQuotaErrorMessage } from "./watchdog.ts";

export interface PeerConsultDeps {
  ledger: LedgerStore;
  router: DriverRouter;
  workspace: WorkspaceAdapter;
  bus: EventBus;
  config: KovraConfig;
}

export interface PeerConsultInput {
  task: TaskLedger;
  driverId?: string;
  question: string;
  includeDiff?: boolean;
}

/**
 * Lightweight read-only heterogeneous peer consultation ("ask a peer agent").
 * Automatically handles quota/rate-limit errors by placing the limited driver in cooldown
 * and failing over to another healthy peer rather than swallowing the error.
 */
export async function runPeerConsultation(
  deps: PeerConsultDeps,
  input: PeerConsultInput,
): Promise<ConsultationRecord> {
  const { task } = input;
  const taskId = task.id;
  const lastDriver = task.runs.at(-1)?.driverId;
  const snapshot =
    input.includeDiff !== false
      ? await deps.workspace.captureSnapshot(task.worktreePath, task.branchName)
      : undefined;

  const useChinese = /[\u4e00-\u9fff]/.test(`${task.goal}\n${input.question}`);
  const promptParts = [
    `<consultation mode="read-only">`,
    `Task Goal: ${task.goal}`,
    "",
    `Question: ${input.question}`,
    "</consultation>",
  ];

  if (snapshot && (snapshot.changedFiles.length > 0 || snapshot.untrackedFiles.length > 0 || snapshot.diffExcerpt)) {
    const files = [
      ...snapshot.changedFiles,
      ...snapshot.untrackedFiles.map((f) => `${f} (untracked)`),
    ];
    if (files.length > 0) {
      promptParts.push("", `<modified-files>\n${files.join("\n")}\n</modified-files>`);
    }
    if (snapshot.diffExcerpt) {
      promptParts.push("", "```diff", snapshot.diffExcerpt, "```");
    }
  }

  promptParts.push(
    "",
    `Do not modify files. Give concise, concrete technical feedback and cite file paths clearly. ${
      useChinese ? "Respond in Simplified Chinese." : "Respond in the same language as the question."
    }`,
  );
  const promptText = promptParts.join("\n");

  const triedDrivers = new Set<string>();
  const failoverNotes: string[] = [];
  let explicitDriverId = input.driverId;
  let lastFailure = "No available peer driver returned a valid response";

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let driver: AgentDriver;
    try {
      if (explicitDriverId) {
        driver = await deps.router.selectDriver({
          role: "review",
          policy: task.routingPolicy,
          explicitDriverId,
        });
        explicitDriverId = undefined;
      } else {
        const preferExcluded = new Set<string>(triedDrivers);
        if (lastDriver) preferExcluded.add(lastDriver);
        try {
          driver = await deps.router.selectDriver({
            role: "review",
            policy: task.routingPolicy,
            excludeDrivers: [...preferExcluded],
          });
        } catch {
          driver = await deps.router.selectDriver({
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

    deps.bus.emit({
      type: "consult.started",
      taskId,
      runId,
      driverId: driver.profile.id,
      timestamp: Date.now(),
      data: { question: input.question, attempt: attempt + 1 },
    });

    const controller = new AbortController();
    const inactivityTimeoutMs = Math.max(60_000, deps.config.watchdog.stallTimeoutMs);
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
        deps.config.watchdog.defaultCooldownSec,
      );
      const cd = deps.ledger.setDriverCooldown(driver.profile.id, quotaFailure.message, cooldownSec);
      deps.bus.emit({
        type: "watchdog.alert",
        taskId,
        runId,
        driverId: driver.profile.id,
        timestamp: Date.now(),
        data: { action: "failover", reason: "RATE_LIMITED", detail: quotaFailure.message },
      });
      deps.bus.emit({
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
      question: input.question,
      answer: finalAnswer,
      createdAt: Date.now(),
    };

    deps.ledger.addConsultation(record);
    deps.ledger.appendEvent({
      taskId,
      driverId: driver.profile.id,
      eventType: "consult.completed",
      payload: record,
    });
    deps.bus.emit({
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
