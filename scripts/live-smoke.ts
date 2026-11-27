import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKovraRuntime } from "../packages/daemon/src/index.ts";
import { ClaudeCodeDriver, CodexDriver } from "../packages/drivers/src/index.ts";

async function smokeDriver(name: string, driver: CodexDriver | ClaudeCodeDriver): Promise<void> {
  console.log(`\n=== Live Smoke Test: ${name} ===`);
  const health = await driver.probeHealth();
  console.log("Health:", health);
  if (!health.available) {
    console.log(`Skipping ${name} (unavailable).`);
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  try {
    const stream = driver.startRun({
      runId: `smoke_${name}`,
      taskId: "smoke",
      worktreePath: process.cwd(),
      prompt: "Reply with exactly `KOVRA_SMOKE_OK` and nothing else. Do not run any tools.",
      role: "research",
      permissionMode: "read-only",
      signal: controller.signal,
    });

    for await (const evt of stream) {
      if (evt.type === "session_started") {
        console.log(`  [session_started] id=${evt.externalSessionId ?? "?"} model=${evt.model ?? "?"}`);
      } else if (evt.type === "message") {
        console.log(`  [message] ${evt.text.slice(0, 200)}`);
      } else if (evt.type === "usage") {
        console.log(`  [usage] in=${evt.inputTokens} out=${evt.outputTokens} cost=${evt.costUsd ?? 0}`);
      } else if (evt.type === "quota_error") {
        console.log(`  [quota_error] ${evt.rawMessage}`);
      } else if (evt.type === "error") {
        console.log(`  [error] fatal=${evt.fatal} ${evt.message}`);
      } else if (evt.type === "completed") {
        console.log(`  [completed] ${evt.summary.slice(0, 200)}`);
      }
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function liveFailoverDemo(): Promise<void> {
  console.log("\n=== Live Auto-Failover Demo: claude-code -> codex ===");
  const tmpDir = mkdtempSync(join(tmpdir(), "kovra-live-"));
  const runtime = createKovraRuntime({
    repoPath: tmpDir,
    dataDir: join(tmpDir, ".kovra"),
    useIsolatedWorktree: false,
    drivers: [new ClaudeCodeDriver(), new CodexDriver()],
    configOverrides: {
      defaultRoutingPolicy: {
        strategy: "priority",
        preferredOrder: ["claude-code", "codex"],
        maxFailovers: 2,
        defaultCooldownSec: 120,
      },
      permissionMode: "read-only",
      autoVerify: false,
    },
  });

  runtime.bus.onAll((evt) => {
    if (evt.type !== "run.event") {
      console.log(`  [${evt.type}] driver=${evt.driverId ?? "-"} ${JSON.stringify(evt.data)}`);
    }
  });

  try {
    const task = await runtime.orchestrator.createTask({
      repoPath: tmpDir,
      goal: "Reply with exactly `KOVRA_LIVE_FAILOVER_OK` and do not run any shell or file tools.",
    });
    const finalTask = await runtime.orchestrator.runTask(task.id, {
      driverId: "claude-code",
      role: "research",
      permissionMode: "read-only",
    });
    console.log("\nFinal Task Status:", finalTask.status);
    console.log("Runs:", finalTask.runs.map((r) => `${r.driverId}:${r.status}`));
    console.log("Handoffs:", finalTask.handoffHistory.map((h) => `${h.fromDriver}(${h.reason})`));
    console.log("Final Output:", finalTask.runs.at(-1)?.summary);
  } finally {
    runtime.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const target = process.argv[2] ?? "all";
if (target === "failover") {
  await liveFailoverDemo();
} else {
  if (target === "all" || target === "codex") {
    await smokeDriver("codex", new CodexDriver());
  }
  if (target === "all" || target === "claude") {
    await smokeDriver("claude-code", new ClaudeCodeDriver());
  }
}
