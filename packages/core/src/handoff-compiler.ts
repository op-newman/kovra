import { randomUUID } from "node:crypto";
import type {
  AgentRole,
  HandoffPack,
  HandoffReason,
  MemoryEntry,
  StoredEvent,
  TaskLedger,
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

export type HandoffSummarizer = (input: CompileHandoffInput, draft: HandoffPack) => Promise<Partial<HandoffPack>>;

export class HandoffCompiler {
  private readonly summarizer?: HandoffSummarizer;

  constructor(summarizer?: HandoffSummarizer) {
    this.summarizer = summarizer;
  }

  async compile(input: CompileHandoffInput): Promise<HandoffPack> {
    const completedItems = input.task.runs
      .filter((r) => r.status === "COMPLETED" && r.summary)
      .map((r) => `[${r.driverId}/${r.role}] ${r.summary}`);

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
    for (const evt of events.slice(-limit * 2)) {
      const p = evt.payload as Record<string, unknown> | undefined;
      if (!p) continue;
      if (evt.eventType === "message" && typeof p.text === "string" && p.text.trim()) {
        lines.push(`[${evt.driverId ?? "agent"}] ${truncate(p.text.trim(), 240)}`);
      } else if (evt.eventType === "tool_call" && typeof p.tool === "string") {
        lines.push(`[tool] ${p.tool}`);
      } else if (evt.eventType === "tool_result" && typeof p.tool === "string") {
        const status = p.ok ? "OK" : "FAIL";
        const snippet = typeof p.outputSnippet === "string" ? truncate(p.outputSnippet, 160) : "";
        lines.push(`[tool:${status}] ${p.tool} ${snippet}`.trim());
      } else if (evt.eventType === "quota_error" && typeof p.rawMessage === "string") {
        lines.push(`[quota_error] ${truncate(p.rawMessage, 200)}`);
      } else if (evt.eventType === "error" && typeof p.message === "string") {
        lines.push(`[error] ${truncate(p.message, 200)}`);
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
      return `Previous agent (${input.fromDriver}) got stuck repeating failing attempts. Review the dead-ends below, take a fresh approach, and complete the task.`;
    }
    return "Inspect the current workspace state, avoid listed dead-ends, and complete the remaining work.";
  }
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
    "## Kovra Collaboration Protocol",
    "- Stay scoped to the goal and keep edits clean inside the assigned workspace.",
    "- When you make an important architectural decision, emit a line: `[KOVRA_DECISION: <concise decision>]`.",
    "- If an approach fails and should not be retried by future agents, emit: `[KOVRA_DEAD_END: <approach> | <why it failed>]`.",
    "- End with a concise summary of what changed and how it was verified.",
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
    const combined = [v.stdout.trim(), v.stderr.trim()].filter(Boolean).join("\n");
    if (combined) {
      sections.push("```text", truncate(combined, 1800), "```");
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
    "- Pick up directly from the current files on disk; do NOT revert valid progress made by the previous agent.",
    "- Emit `[KOVRA_DECISION: <summary>]` for key choices and `[KOVRA_DEAD_END: <approach> | <reason>]` for failed attempts.",
  );

  return sections.join("\n");
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 3)}...`;
}
