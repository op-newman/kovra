import { randomUUID } from "node:crypto";
import type { OpenAiChatMessage, OpenAiChatResponse, OpenAiToolDefinition } from "./openai-client.ts";
import type {
  AgentRole,
  HandoffPack,
  HandoffReason,
  MemoryEntry,
  StoredEvent,
  TaskLedger,
  VerificationResult,
  WorkspaceSnapshot,
} from "./types.ts";

export interface CompileHandoffInput {
  task: TaskLedger;
  fromDriver: string;
  toDriver?: string;
  reason: HandoffReason;
  snapshot: WorkspaceSnapshot;
  recentEvents: StoredEvent[];
  repoMemory: MemoryEntry[];
  nextStepInstruction?: string;
  extraNotes?: string;
}

export type HandoffSummarizer = (
  input: CompileHandoffInput,
  draft: HandoffPack,
) => Promise<Partial<HandoffPack>>;

export type HandoffCompleter = (params: {
  messages: OpenAiChatMessage[];
  tools: OpenAiToolDefinition[];
}) => Promise<OpenAiChatResponse>;

/**
 * Builds an LLM-powered Handoff 2.0 summarizer that synthesizes large diffs, verification
 * failures, and activity logs into a high-signal executive brief under a strict timeout,
 * degrading gracefully to deterministic structured handoff if offline or unconfigured.
 */
export function createLlmHandoffSummarizer(
  getCompleter: () => HandoffCompleter | undefined,
  options: { timeoutMs?: number; minSignalChars?: number } = {},
): HandoffSummarizer {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const minSignalChars = options.minSignalChars ?? 300;

  return async (input, draft) => {
    const completer = getCompleter();
    if (!completer) return {};

    const ver = input.snapshot.lastVerification;
    const signalSize =
      draft.workspaceSnapshot.diffExcerpt.length +
      draft.recentActivity.join("\n").length +
      (ver ? ver.stdout.length + ver.stderr.length : 0);

    if (signalSize < minSignalChars && draft.completedItems.length === 0) {
      return {};
    }

    const digestPayload = {
      goal: draft.goal,
      handoffReason: draft.reason,
      fromDriver: draft.fromDriver,
      toDriver: draft.toDriver ?? "auto",
      changedFiles: draft.workspaceSnapshot.changedFiles,
      untrackedFiles: draft.workspaceSnapshot.untrackedFiles,
      diffStat: draft.workspaceSnapshot.diffStat.slice(0, 1200),
      diffExcerpt: draft.workspaceSnapshot.diffExcerpt.slice(0, 4500),
      lastVerification: ver
        ? {
            command: ver.command,
            ok: ver.ok,
            exitCode: ver.exitCode,
            outputExcerpt: extractVerificationExcerpt(ver, 1600),
          }
        : null,
      keyDecisions: draft.keyDecisions.slice(-8),
      deadEnds: draft.deadEnds.slice(-8),
      recentActivity: draft.recentActivity.slice(-10),
      draftNextStep: draft.nextStepInstruction,
    };

    const callPromise = completer({
      tools: [],
      messages: [
        {
          role: "system",
          content:
            "You are Kovra's Handoff Compiler. Compress raw cross-agent state into a razor-sharp JSON handoff brief for the receiving coding agent. " +
            "Return ONLY valid JSON with keys: `semanticSummary` (3-6 concise bullet points covering what is solidly done, exact root cause of any blocker/test failure, and exact files/symbols to touch next) and `nextStepInstruction` (1-2 crisp imperative sentences). No markdown fences.",
        },
        {
          role: "user",
          content: JSON.stringify(digestPayload),
        },
      ],
    });

    const timeoutPromise = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
    });

    const res = await Promise.race([callPromise, timeoutPromise]);
    if (!res) return {};

    const raw = (res.message.content ?? "").trim();
    const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    try {
      const parsed = JSON.parse(cleaned) as {
        semanticSummary?: unknown;
        nextStepInstruction?: unknown;
      };
      const patch: Partial<HandoffPack> = {};
      if (typeof parsed.semanticSummary === "string" && parsed.semanticSummary.trim()) {
        patch.semanticSummary = parsed.semanticSummary.trim().slice(0, 2000);
      }
      if (typeof parsed.nextStepInstruction === "string" && parsed.nextStepInstruction.trim()) {
        patch.nextStepInstruction = parsed.nextStepInstruction.trim().slice(0, 800);
      }
      return patch;
    } catch {
      // If model returned crisp prose instead of JSON, use it directly as semanticSummary.
      if (cleaned.length >= 20) {
        return { semanticSummary: cleaned.slice(0, 1600) };
      }
      return {};
    }
  };
}

export class HandoffCompiler {
  private readonly summarizer?: HandoffSummarizer;

  constructor(summarizer?: HandoffSummarizer) {
    this.summarizer = summarizer;
  }

  async compile(input: CompileHandoffInput): Promise<HandoffPack> {
    const completedItems = input.task.runs
      .filter((r) => r.status === "COMPLETED" && r.summary)
      .map((r) => {
        const cpTag = r.checkpointRef ? ` (checkpoint: ${r.checkpointRef.split("/").at(-1)})` : "";
        const verTag =
          r.verifiedOk === true ? " [verified PASS]" : r.verifiedOk === false ? " [verified FAIL]" : "";
        return `[${r.driverId}/${r.role}${cpTag}${verTag}] ${truncate(r.summary ?? "", 400)}`;
      });

    const recentActivity = this.extractRecentActivity(input.recentEvents, 12);

    const defaultNextStep = this.deriveDefaultNextStep(input);

    let pack: HandoffPack = {
      id: `ho_${randomUUID().slice(0, 8)}`,
      taskId: input.task.id,
      fromDriver: input.fromDriver,
      toDriver: input.toDriver,
      reason: input.reason,
      createdAt: Date.now(),
      goal: input.task.goal,
      acceptanceCriteria: [...input.task.acceptanceCriteria],
      completedItems,
      keyDecisions: input.task.decisions.map((d) => `[${d.authorDriver}] ${d.summary}`),
      deadEnds: input.task.deadEnds.map((d) => ({
        approach: d.approach,
        reason: d.reason,
        driver: d.driver,
      })),
      recentActivity,
      repoMemory: input.repoMemory.map((m) => `${m.key}: ${m.content}`),
      workspaceSnapshot: input.snapshot,
      nextStepInstruction: input.nextStepInstruction ?? defaultNextStep,
    };

    if (this.summarizer) {
      try {
        const refined = await this.summarizer(input, pack);
        pack = { ...pack, ...refined };
      } catch {
        // Fallback cleanly to deterministic structured handoff pack.
      }
    }

    return pack;
  }

  private extractRecentActivity(events: StoredEvent[], limit: number): string[] {
    const lines: string[] = [];
    for (const evt of events.slice(-limit * 3)) {
      const p = evt.payload as Record<string, unknown> | undefined;
      if (!p) continue;
      if (evt.eventType === "message" && typeof p.text === "string" && p.text.trim()) {
        lines.push(`[${evt.driverId ?? "agent"}] ${truncate(p.text.trim(), 240)}`);
      } else if (evt.eventType === "tool_call" && typeof p.tool === "string") {
        const cmd =
          p.args && typeof p.args === "object" && "command" in p.args
            ? ` ${truncate(String((p.args as Record<string, unknown>).command ?? ""), 100)}`
            : "";
        lines.push(`[tool] ${p.tool}${cmd}`);
      } else if (evt.eventType === "tool_result" && typeof p.tool === "string") {
        const status = p.ok ? "OK" : "FAIL";
        const snippet = typeof p.outputSnippet === "string" ? truncate(p.outputSnippet, 160) : "";
        lines.push(`[tool:${status}] ${p.tool} ${snippet}`.trim());
      } else if (evt.eventType === "quota_error" && typeof p.rawMessage === "string") {
        lines.push(`[quota_error] ${truncate(p.rawMessage, 200)}`);
      } else if (evt.eventType === "error" && typeof p.message === "string") {
        lines.push(`[error] ${truncate(p.message, 200)}`);
      } else if (evt.eventType === "checkpoint.reverted" && typeof p.reason === "string") {
        lines.push(`[rollback] Reverted workspace to ${String(p.targetRunId ?? "checkpoint")}: ${truncate(p.reason, 160)}`);
      }
    }
    return lines.slice(-limit);
  }

  private deriveDefaultNextStep(input: CompileHandoffInput): string {
    if (input.extraNotes) {
      return input.extraNotes;
    }
    const ver = input.snapshot.lastVerification;
    if (ver && !ver.ok) {
      return `Fix the failing verification command (${ver.command}) and ensure all acceptance criteria pass.`;
    }
    if (input.reason === "QUOTA_EXHAUSTED" || input.reason === "RATE_LIMITED") {
      return `Previous agent (${input.fromDriver}) hit a quota/rate limit mid-task. Inspect the current workspace diff and seamlessly finish the remaining work toward the goal.`;
    }
    if (input.reason === "LOOP_STUCK") {
      return `Previous agent (${input.fromDriver}) got stuck repeating failing or stagnant attempts. Review the dead-ends below, take a fresh approach, and complete the task.`;
    }
    return "Inspect the current workspace state, avoid listed dead-ends, and complete the remaining work.";
  }
}

/**
 * Tail-preserving verification excerpt: keeps both opening context (25%) and trailing failure
 * assertions/stack traces (75%) so critical test failure lines are never truncated away.
 */
export function extractVerificationExcerpt(v: VerificationResult, maxChars = 2200): string {
  const combined = [v.stdout.trim(), v.stderr.trim()].filter(Boolean).join("\n");
  if (combined.length <= maxChars) return combined;
  const headChars = Math.floor(maxChars * 0.25);
  const tailChars = maxChars - headChars - 32;
  return `${combined.slice(0, headChars)}\n... (omitted ${combined.length - headChars - tailChars} chars) ...\n${combined.slice(-tailChars)}`;
}

function buildLanguageRule(text: string): string {
  return /[\u4e00-\u9fff]/.test(text)
    ? "- **Output Language**: The task goal is in Chinese — write ALL progress commentary, explanations, and your final summary in clear, natural **Simplified Chinese** (keep code identifiers, file paths, and commands as-is)."
    : "- **Output Language**: Match the exact language used in the task goal for all commentary and your final summary.";
}

export function renderInitialPrompt(task: TaskLedger, role: AgentRole, repoMemory: MemoryEntry[]): string {
  const sections: string[] = [
    `# Kovra Task Assignment (${task.id})`,
    `Role: **${role}**`,
    `Workspace: \`${task.worktreePath}\` (branch: \`${task.branchName}\`)`,
    "",
    "## Goal",
    task.goal,
  ];

  if (task.acceptanceCriteria.length > 0) {
    sections.push("", "## Acceptance Criteria");
    for (const item of task.acceptanceCriteria) {
      sections.push(`- ${item}`);
    }
  }

  if (task.verifyCommand) {
    sections.push("", "## Verification Command", `Run and verify before finishing: \`${task.verifyCommand}\``);
  }

  if (repoMemory.length > 0) {
    sections.push("", "## Repository Knowledge & Conventions");
    for (const mem of repoMemory) {
      sections.push(`- **${mem.key}**: ${mem.content}`);
    }
  }

  sections.push(
    "",
    "## Runtime Environment",
    process.platform === "win32"
      ? "- OS: Windows PowerShell 5.1 — separate chained commands with `;` (NOT `&&`); do not assume `rg` or global `tsc` exist; if `git` warns about dubious ownership inside a worktree, pass `-c safe.directory=*`."
      : `- OS: ${process.platform} — keep commands minimal and portable.`,
    "",
    "## Kovra Collaboration Protocol",
    buildLanguageRule(task.goal),
    "- Stay scoped to the goal and keep edits clean inside the assigned workspace.",
    "- When you make an important architectural decision, emit a line: `[KOVRA_DECISION: <concise decision>]`.",
    "- If an approach fails and should not be retried by future agents, emit: `[KOVRA_DEAD_END: <approach> | <why it failed>]`.",
    "- End with a concise, human-readable summary of what changed and how it was verified.",
  );

  return sections.join("\n");
}

export function renderHandoffPrompt(pack: HandoffPack, role: AgentRole, roleInstruction?: string): string {
  const sections: string[] = [
    `# Kovra Cross-Agent Handoff Pack (${pack.id})`,
    `- **Task ID**: \`${pack.taskId}\``,
    `- **Your Role**: **${role}**`,
    `- **Handed Off From**: \`${pack.fromDriver}\` (reason: \`${pack.reason}\`)`,
    `- **Workspace**: Branch \`${pack.workspaceSnapshot.branchName}\` at commit \`${pack.workspaceSnapshot.gitCommit}\``,
    "",
    "## Original Goal (Canonical)",
    pack.goal,
  ];

  if (pack.semanticSummary) {
    sections.push("", "## Executive Handoff Brief (Synthesized)", pack.semanticSummary);
  }

  if (pack.acceptanceCriteria.length > 0) {
    sections.push("", "## Acceptance Criteria");
    for (const c of pack.acceptanceCriteria) {
      sections.push(`- ${c}`);
    }
  }

  if (roleInstruction) {
    sections.push("", "## Role Instructions", roleInstruction);
  }

  sections.push("", "## Immediate Next Action", pack.nextStepInstruction);

  if (pack.completedItems.length > 0) {
    sections.push("", "## Already Completed (Do Not Redo)");
    for (const item of pack.completedItems) {
      sections.push(`- ${item}`);
    }
  }

  if (pack.keyDecisions.length > 0) {
    sections.push("", "## Key Decisions Made");
    for (const d of pack.keyDecisions) {
      sections.push(`- ${d}`);
    }
  }

  if (pack.deadEnds.length > 0) {
    sections.push("", "## Dead-Ends / Do Not Repeat");
    for (const de of pack.deadEnds) {
      sections.push(`- **${de.approach}** (tried by ${de.driver}): ${de.reason}`);
    }
  }

  sections.push("", "## Live Workspace Snapshot");
  if (pack.workspaceSnapshot.changedFiles.length > 0) {
    sections.push(`Modified files: ${pack.workspaceSnapshot.changedFiles.map((f) => `\`${f}\``).join(", ")}`);
  } else {
    sections.push("Modified files: (none tracked yet)");
  }
  if (pack.workspaceSnapshot.untrackedFiles.length > 0) {
    sections.push(`Untracked files: ${pack.workspaceSnapshot.untrackedFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (pack.workspaceSnapshot.diffStat.trim()) {
    sections.push("", "```text", pack.workspaceSnapshot.diffStat.trim(), "```");
  }
  if (pack.workspaceSnapshot.diffExcerpt.trim()) {
    sections.push("", "### Current Diff Excerpt", "```diff", pack.workspaceSnapshot.diffExcerpt.trim(), "```");
  }

  if (pack.workspaceSnapshot.lastVerification) {
    const v = pack.workspaceSnapshot.lastVerification;
    sections.push(
      "",
      `### Last Verification (${v.ok ? "PASS" : "FAIL"} — exit ${v.exitCode})`,
      `Command: \`${v.command}\``,
    );
    const excerpt = extractVerificationExcerpt(v, 2200);
    if (excerpt) {
      sections.push("```text", excerpt, "```");
    }
  }

  if (pack.recentActivity.length > 0) {
    sections.push("", "## Recent Activity Log");
    for (const line of pack.recentActivity) {
      sections.push(`- ${line}`);
    }
  }

  if (pack.repoMemory.length > 0) {
    sections.push("", "## Repository Knowledge");
    for (const mem of pack.repoMemory) {
      sections.push(`- ${mem}`);
    }
  }

  sections.push(
    "",
    "## Kovra Collaboration Protocol",
    buildLanguageRule(`${pack.goal}\n${roleInstruction ?? ""}\n${pack.nextStepInstruction}`),
    "- Pick up directly from the current files on disk; do NOT revert valid progress made by the previous agent.",
    "- Emit `[KOVRA_DECISION: <summary>]` for key choices and `[KOVRA_DEAD_END: <approach> | <reason>]` for failed attempts.",
  );

  return sections.join("\n");
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 3)}...`;
}
