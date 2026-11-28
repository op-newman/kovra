import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  formatMetricsMarkdown,
  formatMetricsTable,
  type KovraMetricsSnapshot,
  type KovraSystemEvent,
  type PermissionMode,
} from "../../core/src/index.ts";
import {
  createKovraRuntime,
  initKovraWorkspace,
  KovraDaemonServer,
  KovraMcpServer,
} from "../../daemon/src/index.ts";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean | string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      const key = token.slice(2, eqIdx);
      const val = token.slice(eqIdx + 1);
      pushFlag(flags, key, val);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      pushFlag(flags, key, next);
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function pushFlag(flags: Record<string, string | boolean | string[]>, key: string, val: string): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = val;
  } else if (Array.isArray(existing)) {
    existing.push(val);
  } else if (typeof existing === "string") {
    flags[key] = [existing, val];
  } else {
    flags[key] = val;
  }
}

function getStringFlag(flags: ParsedArgs["flags"], key: string): string | undefined {
  const val = flags[key];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

function getListFlag(flags: ParsedArgs["flags"], key: string): string[] {
  const val = flags[key];
  if (typeof val === "string") return [val];
  if (Array.isArray(val)) return val;
  return [];
}

/** Treats a flag as enabled unless it is explicitly present as a falsy string. */
function hasFlag(flags: ParsedArgs["flags"], key: string): boolean {
  const val = flags[key];
  if (val === undefined) return false;
  if (typeof val === "string") return val !== "false" && val !== "0";
  return true;
}

const DEFAULT_DAEMON_URL = "http://127.0.0.1:4318";

/**
 * `kovra stats` renders the metrics snapshot served by a running daemon's
 * `GET /metrics` endpoint. It never starts or mutates anything: it only reads.
 */
async function runStatsCommand(flags: ParsedArgs["flags"]): Promise<number> {
  const asJson = hasFlag(flags, "json");
  const asMarkdown = hasFlag(flags, "md");
  if (asJson && asMarkdown) {
    console.error("Error: --json and --md are mutually exclusive. Pick one output format.");
    return 1;
  }

  const host = getStringFlag(flags, "host");
  const port = getStringFlag(flags, "port");
  const explicitUrl = getStringFlag(flags, "url");
  const baseUrl = (
    explicitUrl ?? (host || port ? `http://${host ?? "127.0.0.1"}:${port ?? 4318}` : DEFAULT_DAEMON_URL)
  ).replace(/\/+$/, "");

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/metrics`, { headers: { Accept: "application/json" } });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Error: cannot reach Kovra daemon at ${baseUrl}: ${reason}`);
    console.error("Start it with: kovra daemon start [--port <4318>]");
    return 1;
  }

  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).trim();
    } catch {
      // ignore unreadable bodies
    }
    const suffix = detail ? `: ${detail.slice(0, 300)}` : "";
    console.error(`Error: GET ${baseUrl}/metrics failed with HTTP ${response.status}${suffix}`);
    return 1;
  }

  let snapshot: KovraMetricsSnapshot;
  try {
    snapshot = (await response.json()) as KovraMetricsSnapshot;
  } catch (err) {
    console.error(
      `Error: invalid JSON metrics response from ${baseUrl}/metrics: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  if (asJson) {
    console.log(JSON.stringify(snapshot, null, 2));
  } else if (asMarkdown) {
    console.log(formatMetricsMarkdown(snapshot));
  } else {
    console.log(formatMetricsTable(snapshot));
  }
  return 0;
}

function printUsage(): void {
  console.log(`Kovra — Heterogeneous Super-Agent Orchestrator

Usage:
  kovra init [--repo <path>]
  kovra drivers [--repo <path>]
  kovra auto "<goal>" [--router-driver <id>] [--verify "<cmd>"] [--max-steps <n>]
                      [--criteria "<item>"] [--no-worktree] [--repo <path>]
  kovra run "<goal>" [--driver <codex|claude-code|dsh>] [--verify "<cmd>"]
                     [--criteria "<item>"] [--review] [--reviewer <id>]
                     [--permission <read-only|workspace-write|full-auto>]
                     [--no-worktree] [--repo <path>]
  kovra consult <task-id> "<question>" [--with <driver>] [--repo <path>]
  kovra handoff <task-id> [--to <driver>] [--note "<next step>"] [--compile-only] [--repo <path>]
  kovra answer <task-id> "<reply>" [--resume] [--router-driver <id>] [--repo <path>]
  kovra review <task-id> [--by <driver>] [--rounds <n>] [--repo <path>]
  kovra status [task-id] [--repo <path>]
  kovra stats [--json | --md] [--url <http://127.0.0.1:4318>] [--host <h>] [--port <p>]
              Fetch runtime observability metrics from a running daemon's GET /metrics
  kovra logs <task-id> [--limit <n>] [--repo <path>]
  kovra memory list [--repo <path>]
  kovra memory add <key> "<content>" [--repo <path>]
  kovra cooldown clear <driver-id> [--repo <path>]
  kovra daemon start [--port <4318>] [--host <127.0.0.1>] [--repo <path>]
  kovra mcp [--repo <path>]   Start Kovra MCP Server over stdio (JSON-RPC 2.0)
`);
}

function attachConsoleLogger(bus: { onAll: (fn: (evt: KovraSystemEvent) => void) => () => void }): void {
  bus.onAll((evt) => {
    const prefix = `[kovra:${evt.type}]`;
    if (evt.type === "run.started") {
      console.log(`${prefix} task=${evt.taskId} driver=${evt.driverId} role=${String(evt.data.role)}`);
    } else if (evt.type === "run.event") {
      const innerType = String(evt.data.type ?? "");
      if (innerType === "message" && typeof evt.data.text === "string") {
        console.log(`  [${evt.driverId}] ${evt.data.text.slice(0, 240)}`);
      } else if (innerType === "tool_call") {
        console.log(`  [${evt.driverId}:tool] ${String(evt.data.tool)}`);
      } else if (innerType === "quota_error") {
        console.log(`  [${evt.driverId}:QUOTA] ${String(evt.data.rawMessage ?? "")}`);
      } else if (innerType === "error") {
        console.log(`  [${evt.driverId}:ERROR] ${String(evt.data.message ?? "")}`);
      }
    } else if (evt.type === "watchdog.alert") {
      console.log(`${prefix} driver=${evt.driverId} action=${String(evt.data.action)} reason=${String(evt.data.reason)}`);
    } else if (evt.type === "handoff.triggered" || evt.type === "handoff.compiled") {
      console.log(
        `${prefix} handoff=${String(evt.data.handoffId)} from=${String(evt.data.fromDriver)} reason=${String(evt.data.reason)}`,
      );
    } else if (evt.type === "verification.completed") {
      console.log(
        `${prefix} ok=${String(evt.data.ok)} exit=${String(evt.data.exitCode)} cmd=${String(evt.data.command)}`,
      );
    } else if (evt.type === "router.decision") {
      console.log(
        `${prefix} step=${String(evt.data.step)} action=${String(evt.data.action)} reason=${String(evt.data.reason ?? "")}`,
      );
    } else if (evt.type === "consult.completed") {
      console.log(
        `${prefix} peer=${evt.driverId} q=${String(evt.data.question ?? "").slice(0, 80)}`,
      );
    } else if (evt.type === "escalation.opened") {
      console.log(`${prefix} WAITING_APPROVAL: ${String(evt.data.question ?? "")}`);
    } else if (evt.type === "run.finished") {
      console.log(`${prefix} driver=${evt.driverId} status=${String(evt.data.status)}`);
    }
  });
}

export async function runCli(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];

  if (!cmd || cmd === "help" || flags.help) {
    printUsage();
    return 0;
  }

  const repoPath = resolve(getStringFlag(flags, "repo") ?? process.cwd());

  if (cmd === "init") {
    const { configPath, playbookPath } = initKovraWorkspace(repoPath);
    console.log(`Initialized Kovra config at ${configPath}`);
    console.log(`Playbook (soft Router guidelines) at ${playbookPath}`);
    return 0;
  }

  if (cmd === "stats") {
    return await runStatsCommand(flags);
  }

  const runtime = createKovraRuntime({
    repoPath,
    useIsolatedWorktree: flags["no-worktree"] !== true,
  });

  try {
    if (cmd === "drivers") {
      const healthList = await runtime.router.probeAll();
      console.log("Registered Agent Drivers:\n");
      for (const d of healthList) {
        const badge = d.inCooldown ? "COOLDOWN" : d.available ? "READY" : "UNAVAILABLE";
        const detail = d.version ?? d.reason ?? "";
        const bin = d.binaryPath ? ` -> ${d.binaryPath}` : "";
        console.log(`  [${badge.padEnd(11)}] ${d.driverId.padEnd(12)} (${d.protocol}) ${detail}${bin}`);
      }
      return 0;
    }

    if (cmd === "auto") {
      const goal = positional.slice(1).join(" ").trim();
      if (!goal) {
        console.error('Error: missing goal. Usage: kovra auto "<goal>"');
        return 1;
      }
      attachConsoleLogger(runtime.bus);
      const task = await runtime.orchestrator.createTask({
        repoPath,
        goal,
        acceptanceCriteria: getListFlag(flags, "criteria"),
        verifyCommand: getStringFlag(flags, "verify"),
        baseBranch: getStringFlag(flags, "base"),
      });
      console.log(`Created task ${task.id} in worktree ${task.worktreePath} (branch: ${task.branchName})`);
      const maxStepsRaw = getStringFlag(flags, "max-steps");
      const result = await runtime.superRouter.runAutonomous(task.id, {
        routerDriverId: getStringFlag(flags, "router-driver"),
        maxSteps: maxStepsRaw ? Number(maxStepsRaw) : 8,
      });
      console.log(`\nSuper-Agent finished task ${result.task.id} (${result.task.status})`);
      console.log(`Summary: ${result.summary}`);
      console.log(`Actions taken: ${result.actions.map((a) => a.action).join(" -> ")}`);
      return result.task.status === "FAILED" ? 1 : 0;
    }

    if (cmd === "consult") {
      const taskId = positional[1];
      const question = positional.slice(2).join(" ").trim();
      if (!taskId || !question) {
        console.error('Usage: kovra consult <task-id> "<question>" [--with <driver>]');
        return 1;
      }
      const record = await runtime.orchestrator.consult(taskId, {
        driverId: getStringFlag(flags, "with"),
        question,
      });
      console.log(`[Peer Consultation by ${record.driverId}]\n${record.answer}`);
      return 0;
    }

    if (cmd === "answer") {
      const taskId = positional[1];
      const reply = positional.slice(2).join(" ").trim();
      if (!taskId || !reply) {
        console.error('Usage: kovra answer <task-id> "<reply>" [--resume]');
        return 1;
      }
      const resolved = runtime.orchestrator.resolveEscalation(taskId, reply);
      console.log(`Resolved escalation ${resolved.id} on ${taskId}.`);
      if (flags.resume === true) {
        attachConsoleLogger(runtime.bus);
        const result = await runtime.superRouter.runAutonomous(taskId, {
          routerDriverId: getStringFlag(flags, "router-driver"),
        });
        console.log(`Resumed task ${result.task.id}: ${result.task.status} — ${result.summary}`);
      }
      return 0;
    }

    if (cmd === "run") {
      const goal = positional.slice(1).join(" ").trim();
      if (!goal) {
        console.error('Error: missing goal. Usage: kovra run "<goal>"');
        return 1;
      }

      attachConsoleLogger(runtime.bus);

      const task = await runtime.orchestrator.createTask({
        repoPath,
        goal,
        acceptanceCriteria: getListFlag(flags, "criteria"),
        verifyCommand: getStringFlag(flags, "verify"),
        baseBranch: getStringFlag(flags, "base"),
      });

      console.log(`Created task ${task.id} in worktree ${task.worktreePath} (branch: ${task.branchName})`);

      const permFlag = getStringFlag(flags, "permission") as PermissionMode | undefined;
      let finalTask = await runtime.orchestrator.runTask(task.id, {
        driverId: getStringFlag(flags, "driver"),
        permissionMode: permFlag,
      });

      if (flags.review === true) {
        console.log(`\nStarting heterogeneous cross-model review for ${task.id}...`);
        finalTask = await runtime.orchestrator.runCrossReview(task.id, {
          reviewerDriver: getStringFlag(flags, "reviewer"),
        });
      }

      console.log(`\nTask ${finalTask.id} finished with status: ${finalTask.status}`);
      console.log(`Worktree: ${finalTask.worktreePath}`);
      console.log(`Runs: ${finalTask.runs.length} | Handoffs: ${finalTask.handoffHistory.length}`);
      return finalTask.status === "FAILED" ? 1 : 0;
    }

    if (cmd === "status") {
      const taskId = positional[1];
      if (!taskId) {
        const tasks = runtime.ledger.listTasks(30);
        if (tasks.length === 0) {
          console.log("No Kovra tasks recorded yet.");
          return 0;
        }
        for (const t of tasks) {
          console.log(
            `${t.id}  [${t.status.padEnd(15)}]  runs=${t.runs.length}  handoffs=${t.handoffHistory.length}  ${t.goal}`,
          );
        }
        return 0;
      }

      const task = runtime.ledger.getTask(taskId);
      if (!task) {
        console.error(`Task not found: ${taskId}`);
        return 1;
      }
      console.log(`Task:       ${task.id}`);
      console.log(`Status:     ${task.status}`);
      console.log(`Goal:       ${task.goal}`);
      console.log(`Branch:     ${task.branchName}`);
      console.log(`Worktree:   ${task.worktreePath}`);
      console.log(`Decisions:  ${task.decisions.length}`);
      for (const d of task.decisions) {
        console.log(`  - [${d.authorDriver}] ${d.summary}`);
      }
      console.log(`Dead-Ends:  ${task.deadEnds.length}`);
      for (const de of task.deadEnds) {
        console.log(`  - [${de.driver}] ${de.approach} -> ${de.reason}`);
      }
      console.log(`Runs (${task.runs.length}):`);
      for (const r of task.runs) {
        console.log(`  - ${r.id} driver=${r.driverId} role=${r.role} status=${r.status} ${r.errorMessage ?? ""}`.trim());
      }
      console.log(`Handoffs (${task.handoffHistory.length}):`);
      for (const h of task.handoffHistory) {
        console.log(`  - ${h.id} ${h.fromDriver} -> ${h.toDriver ?? "auto"} (${h.reason})`);
      }
      if (task.consultations.length > 0) {
        console.log(`Consultations (${task.consultations.length}):`);
        for (const c of task.consultations) {
          console.log(`  - ${c.id} [${c.driverId}] Q: ${c.question}`);
        }
      }
      if (task.escalations.length > 0) {
        console.log(`Escalations (${task.escalations.length}):`);
        for (const e of task.escalations) {
          console.log(`  - ${e.id} [${e.status}] ${e.question}${e.answer ? ` -> ${e.answer}` : ""}`);
        }
      }
      return 0;
    }

    if (cmd === "handoff") {
      const taskId = positional[1];
      if (!taskId) {
        console.error("Error: missing task-id. Usage: kovra handoff <task-id> [--to <driver>]");
        return 1;
      }
      attachConsoleLogger(runtime.bus);
      const { pack, task } = await runtime.orchestrator.handoffTask(taskId, {
        toDriver: getStringFlag(flags, "to"),
        nextStepInstruction: getStringFlag(flags, "note"),
        resumeImmediately: flags["compile-only"] !== true,
      });
      console.log(`Handoff ${pack.id} compiled (from=${pack.fromDriver} -> to=${pack.toDriver ?? "auto"}).`);
      console.log(`Task ${task.id} status: ${task.status}`);
      return 0;
    }

    if (cmd === "review") {
      const taskId = positional[1];
      if (!taskId) {
        console.error("Error: missing task-id. Usage: kovra review <task-id> [--by <driver>]");
        return 1;
      }
      attachConsoleLogger(runtime.bus);
      const roundsRaw = getStringFlag(flags, "rounds");
      const task = await runtime.orchestrator.runCrossReview(taskId, {
        reviewerDriver: getStringFlag(flags, "by"),
        maxRounds: roundsRaw ? Number(roundsRaw) : 2,
      });
      console.log(`Cross-review finished for ${task.id}. Status: ${task.status}`);
      return 0;
    }

    if (cmd === "logs") {
      const taskId = positional[1];
      if (!taskId) {
        console.error("Error: missing task-id.");
        return 1;
      }
      const limit = Number(getStringFlag(flags, "limit") ?? 50);
      const events = runtime.ledger.getTaskEvents(taskId, limit);
      for (const evt of events) {
        const ts = new Date(evt.createdAt).toISOString();
        console.log(`#${evt.seq} ${ts} [${evt.driverId ?? "sys"}] ${evt.eventType} ${JSON.stringify(evt.payload)}`);
      }
      return 0;
    }

    if (cmd === "memory") {
      const sub = positional[1];
      if (sub === "list") {
        const entries = runtime.ledger.listMemory(repoPath, 50);
        if (entries.length === 0) {
          console.log("No repository memory entries yet.");
          return 0;
        }
        for (const e of entries) {
          console.log(`- [${e.scope}] ${e.key}: ${e.content} (by ${e.authorDriver})`);
        }
        return 0;
      }
      if (sub === "add") {
        const key = positional[2];
        const content = positional.slice(3).join(" ").trim();
        if (!key || !content) {
          console.error('Usage: kovra memory add <key> "<content>"');
          return 1;
        }
        const now = Date.now();
        runtime.ledger.upsertMemory({
          id: `mem_${randomUUID().slice(0, 8)}`,
          repoPath,
          scope: "repo",
          key,
          content,
          tags: [],
          authorDriver: "human",
          createdAt: now,
          updatedAt: now,
        });
        console.log(`Saved memory entry "${key}".`);
        return 0;
      }
      console.error("Unknown memory subcommand. Use 'list' or 'add'.");
      return 1;
    }

    if (cmd === "cooldown" && positional[1] === "clear") {
      const driverId = positional[2];
      if (!driverId) {
        console.error("Usage: kovra cooldown clear <driver-id>");
        return 1;
      }
      runtime.ledger.clearDriverCooldown(driverId);
      console.log(`Cleared cooldown for driver "${driverId}".`);
      return 0;
    }

    if (cmd === "mcp") {
      const { loadWorkspaceHooks } = await import("../../core/src/index.ts");
      await loadWorkspaceHooks(runtime.config.dataDir, runtime.orchestrator.hooks);
      const mcp = new KovraMcpServer(runtime);
      await mcp.startStdio();
      return 0;
    }

    if (cmd === "daemon" && positional[1] === "start") {
      const host = getStringFlag(flags, "host") ?? "127.0.0.1";
      const port = Number(getStringFlag(flags, "port") ?? 4318);
      const server = new KovraDaemonServer(runtime, { host, port });
      const info = await server.start();
      console.log(`Kovra Daemon running at ${info.url}`);
      console.log(`Mission Control UI: ${info.url}/`);
      console.log(`SSE Event Stream:   ${info.url}/events/stream`);
      await new Promise<void>((resolvePromise) => {
        const shutdown = async () => {
          await server.stop();
          resolvePromise();
        };
        process.once("SIGINT", () => void shutdown());
        process.once("SIGTERM", () => void shutdown());
      });
      return 0;
    }

    console.error(`Unknown command: ${cmd}`);
    printUsage();
    return 1;
  } finally {
    runtime.close();
  }
}
