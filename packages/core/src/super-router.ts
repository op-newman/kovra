import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extractVerificationExcerpt } from "./handoff-compiler.ts";
import type { KovraOrchestrator } from "./orchestrator.ts";
import type {
  DriverHealth,
  RouterAction,
  TaskLedger,
  VerificationResult,
  WorkspaceSnapshot,
} from "./types.ts";

export interface RouterContext {
  task: TaskLedger;
  snapshot: WorkspaceSnapshot;
  drivers: DriverHealth[];
  playbook: string;
  step: number;
  maxSteps: number;
  lastVerification?: VerificationResult;
}

export type RouterDecider = (context: RouterContext) => Promise<RouterAction>;

export interface AutoRunOptions {
  routerDriverId?: string;
  maxSteps?: number;
  playbookPath?: string;
  decider?: RouterDecider;
}

export class SuperAgentRouter {
  private readonly orchestrator: KovraOrchestrator;
  private readonly customDecider?: RouterDecider;

  constructor(orchestrator: KovraOrchestrator, customDecider?: RouterDecider) {
    this.orchestrator = orchestrator;
    this.customDecider = customDecider;
  }

  async runAutonomous(taskId: string, options: AutoRunOptions = {}): Promise<{
    task: TaskLedger;
    actions: RouterAction[];
    summary: string;
  }> {
    const maxSteps = options.maxSteps ?? 8;
    const actions: RouterAction[] = [];
    let lastVerification: VerificationResult | undefined;
    let consecutiveVerifyFails = 0;
    const cancellationVersion = this.orchestrator.getCancellationVersion(taskId);
    const cancelled = () => this.orchestrator.getCancellationVersion(taskId) !== cancellationVersion ||
      ["STOPPING", "CANCELLED"].includes(this.orchestrator.ledger.getTask(taskId)?.status ?? "");
    const cancelledResult = () => ({ task: this.orchestrator.ledger.getTask(taskId)!, actions,
      summary: "任务已请求停止，未再启动后续步骤。" });

    for (let step = 1; step <= maxSteps; step += 1) {
      const task = this.orchestrator.ledger.getTask(taskId);
      if (!task) {
        throw new Error(`Task not found: ${taskId}`);
      }

      if (cancelled()) return cancelledResult();

      // If there is an unresolved human escalation, stop cleanly and wait.
      const openEscalation = task.escalations.find((e) => e.status === "OPEN");
      if (openEscalation) {
        return {
          task,
          actions,
          summary: `Waiting for human input on escalation ${openEscalation.id}: ${openEscalation.question}`,
        };
      }

      const snapshot = await this.orchestrator.workspace.captureSnapshot(
        task.worktreePath,
        task.branchName,
        lastVerification,
      );
      const drivers = await this.orchestrator.router.probeAll();
      const playbook = this.loadPlaybook(task.repoPath, options.playbookPath);

      let action: RouterAction;

      // Fast-Path Rule (zero Router LLM cost):
      // If objective verification just failed, immediately loop back to fix before calling Router again.
      if (lastVerification && !lastVerification.ok && consecutiveVerifyFails <= 2) {
        const prevDriver = task.runs.at(-1)?.driverId;
        const shouldSwitch = consecutiveVerifyFails >= 2;
        action = shouldSwitch
          ? {
              action: "handoff",
              instruction: `Verification \`${lastVerification.command}\` failed twice on ${prevDriver ?? "previous driver"}. Take a fresh look at the failure output and fix it.`,
              reason: "fast-path: repeated verification failure -> heterogeneous handoff",
            }
          : {
              action: "dispatch",
              driverId: prevDriver,
              role: "fix",
              instruction: `Fix failing verification command \`${lastVerification.command}\` (exit ${lastVerification.exitCode}).`,
              reason: "fast-path: verification failed -> fix loop",
            };
      } else {
        const ctx: RouterContext = {
          task,
          snapshot,
          drivers,
          playbook,
          step,
          maxSteps,
          lastVerification,
        };
        const decider = options.decider ?? this.customDecider ?? ((c) => this.decideWithDriver(c, options.routerDriverId));
        action = await decider(ctx);
      }

      if (cancelled()) return cancelledResult();
      actions.push(action);
      this.orchestrator.ledger.appendEvent({
        taskId,
        eventType: "router.decision",
        payload: { step, action },
      });
      this.orchestrator.bus.emit({
        type: "router.decision",
        taskId,
        timestamp: Date.now(),
        data: { step, ...action },
      });

      if (action.action === "dispatch") {
        lastVerification = undefined;
        await this.orchestrator.dispatch(taskId, {
          driverId: action.driverId,
          role: action.role ?? "implement",
          instruction: action.instruction,
          skipAutoVerify: true,
        });
        continue;
      }

      if (action.action === "handoff") {
        lastVerification = undefined;
        await this.orchestrator.handoffTask(taskId, {
          toDriver: action.toDriver,
          reason: "STAGE_TRANSITION",
          nextStepInstruction: action.instruction,
          resumeImmediately: true,
        });
        continue;
      }

      if (action.action === "consult") {
        await this.orchestrator.consult(taskId, {
          driverId: action.driverId,
          question: action.question,
          includeDiff: true,
        });
        continue;
      }

      if (action.action === "verify") {
        const cmd = action.command ?? task.verifyCommand;
        if (!cmd) {
          continue;
        }
        lastVerification = await this.orchestrator.verify(taskId, cmd);
        if (lastVerification.ok) {
          consecutiveVerifyFails = 0;
        } else {
          consecutiveVerifyFails += 1;
        }
        continue;
      }

      if (action.action === "escalate") {
        const escalation = this.orchestrator.escalate(taskId, {
          question: action.question,
          options: action.options,
          reason: action.reason,
        });
        return {
          task: this.orchestrator.ledger.getTask(taskId)!,
          actions,
          summary: `Escalated to human (${escalation.id}): ${escalation.question}`,
        };
      }

      if (action.action === "finish") {
        // Hard Gate: if task defines a verifyCommand and it hasn't passed since last edit, enforce verification before finish.
        if (task.verifyCommand && (!lastVerification || !lastVerification.ok)) {
          lastVerification = await this.orchestrator.verify(taskId, task.verifyCommand);
          if (!lastVerification.ok) {
            consecutiveVerifyFails += 1;
            continue;
          }
        }
        if (cancelled()) return cancelledResult();
        this.orchestrator.ledger.updateTaskState(taskId, {
          status: "READY_FOR_HUMAN",
          activeRunId: null,
          activeDriverId: null,
        });
        this.orchestrator.bus.emit({
          type: "task.status_changed",
          taskId,
          timestamp: Date.now(),
          data: { status: "READY_FOR_HUMAN", summary: action.summary },
        });
        return {
          task: this.orchestrator.ledger.getTask(taskId)!,
          actions,
          summary: action.summary,
        };
      }
    }

    if (cancelled()) return cancelledResult();
    // Hard Gate: maxSteps hit -> escalate instead of looping endlessly.
    const esc = this.orchestrator.escalate(taskId, {
      question: `Router reached maxSteps (${maxSteps}) without finishing. Please inspect current progress and advise next step.`,
      reason: "router_max_steps",
    });
    return {
      task: this.orchestrator.ledger.getTask(taskId)!,
      actions,
      summary: `Reached maxSteps (${maxSteps}); opened escalation ${esc.id}.`,
    };
  }

  private loadPlaybook(repoPath: string, customPath?: string): string {
    const candidates = [
      customPath,
      join(this.orchestrator.config.dataDir, "playbook.md"),
      join(repoPath, ".kovra", "playbook.md"),
    ].filter((p): p is string => Boolean(p));

    for (const p of candidates) {
      if (existsSync(p)) {
        try {
          return readFileSync(p, "utf8").trim();
        } catch {
          // ignore
        }
      }
    }
    return "";
  }

  private async decideWithDriver(ctx: RouterContext, preferredRouterDriverId?: string): Promise<RouterAction> {
    const routerDriver = await this.orchestrator.router.selectDriver({
      role: "research",
      policy: ctx.task.routingPolicy,
      explicitDriverId: preferredRouterDriverId,
    });

    const prompt = buildRouterPrompt(ctx);
    const controller = new AbortController();
    const runId = `rtr_${randomUUID().slice(0, 8)}`;

    let rawOutput = "";
    const stream = routerDriver.startRun({
      runId,
      taskId: ctx.task.id,
      worktreePath: ctx.task.worktreePath,
      prompt,
      role: "research",
      permissionMode: "read-only",
      signal: controller.signal,
    });

    for await (const event of stream) {
      if (event.type === "message") {
        rawOutput = event.text;
      } else if (event.type === "completed" && event.summary) {
        rawOutput = event.summary;
      }
    }

    return parseRouterAction(rawOutput);
  }
}

export function buildRouterPrompt(ctx: RouterContext): string {
  const readyDrivers = ctx.drivers
    .filter((d) => d.available && !d.inCooldown)
    .map((d) => `- ${d.driverId} (${d.protocol}) ${d.version ?? ""}`.trim())
    .join("\n");

  const runsSummary =
    ctx.task.runs.length === 0
      ? "(none yet)"
      : ctx.task.runs
          .map((r) => `- ${r.driverId} [${r.role}] -> ${r.status}: ${(r.summary ?? r.errorMessage ?? "").slice(0, 200)}`)
          .join("\n");

  const consultSummary =
    ctx.task.consultations.length === 0
      ? "(none yet)"
      : ctx.task.consultations
          .slice(-4)
          .map((c) => `- [consult:${c.driverId}] Q: ${c.question} | A: ${c.answer.slice(0, 260)}`)
          .join("\n");

  const resolvedEscalations = ctx.task.escalations
    .filter((e) => e.status === "RESOLVED")
    .map((e) => `- Human answered "${e.question}" -> ${e.answer}`)
    .join("\n");

  const verifyBlock = ctx.lastVerification
    ? `Last Verification (${ctx.lastVerification.ok ? "PASS" : "FAIL"}, exit ${ctx.lastVerification.exitCode}): ${ctx.lastVerification.command}\n${extractVerificationExcerpt(ctx.lastVerification, 1400)}`
    : ctx.task.verifyCommand
      ? `Verify command configured (not yet verified on latest changes): ${ctx.task.verifyCommand}`
      : "No verify command configured.";

  const verifyShell = process.platform === "win32" ? "cmd.exe" : "sh";

  return `You are Kovra Super-Agent Router (step ${ctx.step}/${ctx.maxSteps}).
Do not write code directly. Choose the single best next primitive action to move this task forward.

<environment_context>
  <os>${process.platform}</os>
  <verify_shell>${verifyShell}</verify_shell>
</environment_context>

## Available Healthy Drivers
${readyDrivers || "(none)"}

## Task Goal
${ctx.task.goal}

## Acceptance Criteria
${ctx.task.acceptanceCriteria.map((c) => `- ${c}`).join("\n") || "(none)"}

## Runs So Far
${runsSummary}

## Peer Consultations So Far
${consultSummary}

${resolvedEscalations ? `## Human Answers\n${resolvedEscalations}\n` : ""}
## Workspace State
Changed files: ${ctx.snapshot.changedFiles.join(", ") || "(none)"}
Untracked files: ${ctx.snapshot.untrackedFiles.join(", ") || "(none)"}
Diff stat:
${ctx.snapshot.diffStat || "(clean)"}

## Verification State
${verifyBlock}

${ctx.playbook ? `## Team Playbook (Soft Guidelines)\n${ctx.playbook}\n` : ""}
## Output Contract
Respond with ONLY a single JSON object (no markdown prose outside JSON) matching ONE of these 6 primitives:
1. {"action":"dispatch","driverId":"<optional>","role":"implement|architect|fix|research","instruction":"<clear task>","reason":"<why>"}
2. {"action":"consult","driverId":"<optional heterogeneous peer>","question":"<specific review/design question>","reason":"<why>"}
3. {"action":"handoff","toDriver":"<optional>","instruction":"<next step>","reason":"<why>"}
4. {"action":"verify","command":"<optional override>","reason":"<why>"}
5. {"action":"escalate","question":"<question for human>","options":["opt1","opt2"],"reason":"<why>"}
6. {"action":"finish","summary":"<concise completion summary>","reason":"<why>"}`;
}

export function parseRouterAction(raw: string): RouterAction {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Router failed to emit valid JSON action. Raw output: ${trimmed.slice(0, 300)}`);
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
  const action = String(parsed.action ?? "");
  const reason = String(parsed.reason ?? "router decision");

  if (action === "dispatch") {
    return {
      action: "dispatch",
      driverId: typeof parsed.driverId === "string" && parsed.driverId ? parsed.driverId : undefined,
      role: (typeof parsed.role === "string" ? parsed.role : "implement") as RouterAction & { action: "dispatch" } extends { role?: infer R } ? R : never,
      instruction: String(parsed.instruction ?? "Proceed with the task."),
      reason,
    };
  }
  if (action === "handoff") {
    return {
      action: "handoff",
      toDriver: typeof parsed.toDriver === "string" && parsed.toDriver ? parsed.toDriver : undefined,
      instruction: String(parsed.instruction ?? "Continue from current workspace state."),
      reason,
    };
  }
  if (action === "consult") {
    return {
      action: "consult",
      driverId: typeof parsed.driverId === "string" && parsed.driverId ? parsed.driverId : undefined,
      question: String(parsed.question ?? "Review current workspace changes and flag any defects."),
      reason,
    };
  }
  if (action === "verify") {
    return {
      action: "verify",
      command: typeof parsed.command === "string" && parsed.command ? parsed.command : undefined,
      reason,
    };
  }
  if (action === "escalate") {
    return {
      action: "escalate",
      question: String(parsed.question ?? "Human input required."),
      options: Array.isArray(parsed.options) ? parsed.options.map(String) : undefined,
      reason,
    };
  }
  if (action === "finish") {
    return {
      action: "finish",
      summary: String(parsed.summary ?? "Task completed."),
      reason,
    };
  }
  throw new Error(`Unknown router action "${action}" in payload: ${candidate.slice(0, 300)}`);
}
