import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });

  writeFileSync(
    join(dir, "math.mjs"),
    "export function add(a, b) { return a - b; }\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "check.mjs"),
    `import assert from "node:assert/strict";
import { add } from "./math.mjs";
assert.equal(add(2, 3), 5);
console.log("ALL_CHECKS_PASSED");
`,
    "utf8",
  );

  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

test("automatic quota failover handoff (codex -> dsh) preserves git worktree, decisions, and dead-ends", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const codexMock = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        // Partial edit on disk inside isolated worktree before hitting quota limit.
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "// WIP by codex\nexport function add(a, b) { return a + b + 1; }\n",
          "utf8",
        );
        yield { type: "session_started", externalSessionId: "codex-sess-1" };
        yield {
          type: "message",
          text:
            "Started fixing add(). [KOVRA_DECISION: Keep ESM export signature intact] " +
            "[KOVRA_DEAD_END: Bitwise addition helper | Breaks float inputs]",
        };
        yield {
          type: "quota_error",
          rawMessage: "HTTP 429: Codex usage limit reached for current window",
        };
      },
    });

    const dshMock = new MockDriver({
      id: "dsh",
      costTier: 1,
      qualityTier: 2,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        yield { type: "session_started", externalSessionId: "dsh-sess-2" };
        // Verify we are looking at codex's exact WIP file on disk.
        const currentCode = readFileSync(join(input.worktreePath, "math.mjs"), "utf8");
        assert.match(currentCode, /WIP by codex/);

        // Complete the fix cleanly.
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "// Finished by dsh after handoff\nexport function add(a, b) { return a + b; }\n",
          "utf8",
        );
        yield { type: "usage", inputTokens: 800, outputTokens: 200, costUsd: 0.002 };
        yield { type: "completed", summary: "Completed add() fix and verified." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [codexMock, dshMock],
      configOverrides: {
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["codex", "dsh"],
          maxFailovers: 2,
          defaultCooldownSec: 300,
        },
      },
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix the add(a, b) bug so check.mjs passes",
        acceptanceCriteria: ["add(2, 3) === 5", "Preserve ESM export"],
        verifyCommand: "node check.mjs",
      });

      const finished = await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(finished.runs.length, 2);
      assert.equal(finished.runs[0].driverId, "codex");
      assert.equal(finished.runs[0].status, "FAILED_QUOTA");
      assert.equal(finished.runs[1].driverId, "dsh");
      assert.equal(finished.runs[1].status, "COMPLETED");

      // Handoff pack persisted & injected into dsh prompt
      assert.equal(finished.handoffHistory.length, 1);
      assert.equal(finished.handoffHistory[0].reason, "QUOTA_EXHAUSTED");
      assert.equal(finished.handoffHistory[0].toDriver, "dsh");
      assert.equal(dshMock.receivedPrompts.length, 1);
      const handoffPrompt = dshMock.receivedPrompts[0];
      assert.match(handoffPrompt, /Keep ESM export signature intact/);
      assert.match(handoffPrompt, /Bitwise addition helper/);
      assert.match(handoffPrompt, /math\.mjs/);

      // Codex should be placed in active cooldown
      assert.ok(runtime.ledger.getActiveCooldown("codex"));

      // Original repo untouched while worktree has the passing fix!
      assert.match(readFileSync(join(repoDir, "math.mjs"), "utf8"), /a - b/);
      assert.match(readFileSync(join(finished.worktreePath, "math.mjs"), "utf8"), /return a \+ b;/);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("heterogeneous cross-model review loop (claude-code <-> codex) converges cleanly", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    let claudeRuns = 0;
    const claudeMock = new MockDriver({
      id: "claude-code",
      costTier: 3,
      qualityTier: 3,
      strengths: ["architect", "implement", "fix"],
      handler: async function* (input) {
        claudeRuns += 1;
        if (claudeRuns === 1) {
          writeFileSync(
            join(input.worktreePath, "math.mjs"),
            "export function add(a, b) { return Number(a) + Number(b); }\n",
            "utf8",
          );
          yield { type: "completed", summary: "Implemented add() with Number coercion." };
        } else {
          assert.match(input.prompt, /NaN guard/i);
          writeFileSync(
            join(input.worktreePath, "math.mjs"),
            "export function add(a, b) {\n  if (typeof a !== 'number' || typeof b !== 'number') throw new TypeError('numbers required');\n  return a + b;\n}\n",
            "utf8",
          );
          yield { type: "completed", summary: "Added strict type check per review feedback." };
        }
      },
    });

    let codexReviews = 0;
    const codexMock = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["review", "verify"],
      handler: async function* (input) {
        codexReviews += 1;
        assert.equal(input.permissionMode, "read-only");
        if (codexReviews === 1) {
          yield {
            type: "completed",
            summary: "[REVIEW_CHANGES_REQUESTED] Missing strict type / NaN guard for non-number inputs.",
          };
        } else {
          yield {
            type: "completed",
            summary: "[REVIEW_APPROVED] Type guard and arithmetic look solid.",
          };
        }
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [claudeMock, codexMock],
      configOverrides: {
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["claude-code", "codex"],
        },
      },
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix add() with defensive validation",
        verifyCommand: "node check.mjs",
      });

      await runtime.orchestrator.runTask(task.id, { driverId: "claude-code" });
      const reviewed = await runtime.orchestrator.runCrossReview(task.id, { maxRounds: 2 });

      assert.equal(reviewed.status, "READY_FOR_HUMAN");
      // Run sequence: claude implement -> codex review (changes requested) -> claude fix -> codex review (approved)
      assert.deepEqual(
        reviewed.runs.map((r) => `${r.driverId}:${r.role}`),
        ["claude-code:implement", "codex:review", "claude-code:fix", "codex:review"],
      );
      assert.equal(codexReviews, 2);
      assert.equal(claudeRuns, 2);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("watchdog detects stuck tool-failure loops and fails over to a healthy backup driver", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const stuckDriver = new MockDriver({
      id: "codex",
      handler: async function* () {
        for (let i = 0; i < 5; i += 1) {
          yield {
            type: "tool_result",
            tool: "shell:npm test",
            ok: false,
            outputSnippet: "SyntaxError: Unexpected token",
          };
        }
      },
    });

    const rescueDriver = new MockDriver({
      id: "claude-code",
      handler: async function* (input) {
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "export function add(a, b) { return a + b; }\n",
          "utf8",
        );
        yield { type: "completed", summary: "Resolved loop and fixed math.mjs." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [stuckDriver, rescueDriver],
      configOverrides: {
        watchdog: {
          stallTimeoutMs: 60_000,
          loopThreshold: 3,
          defaultCooldownSec: 120,
        },
      },
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix math.mjs without looping",
        verifyCommand: "node check.mjs",
      });
      const finished = await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      assert.equal(finished.status, "READY_FOR_HUMAN");
      assert.equal(finished.runs[0].status, "FAILED_LOOP");
      assert.equal(finished.runs[1].driverId, "claude-code");
      assert.equal(finished.runs[1].status, "COMPLETED");
      assert.equal(finished.handoffHistory[0].reason, "LOOP_STUCK");
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("KovraDaemonServer exposes HTTP control plane for drivers, tasks, memory, and handoff", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const fastDriver = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "export function add(a, b) { return a + b; }\n",
          "utf8",
        );
        yield { type: "completed", summary: "Fixed via daemon API." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [fastDriver],
    });
    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      const healthRes = await fetch(`${url}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; service: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, "kovra-daemon");

      const driversRes = await fetch(`${url}/drivers`);
      const driversJson = (await driversRes.json()) as { drivers: Array<{ driverId: string }> };
      assert.equal(driversJson.drivers[0].driverId, "codex");

      const memRes = await fetch(`${url}/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoPath: repoDir,
          key: "test-convention",
          content: "Always run node check.mjs after editing math.mjs",
        }),
      });
      assert.equal(memRes.status, 201);

      const createRes = await fetch(`${url}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repoPath: repoDir,
          goal: "Fix math.mjs via daemon",
          verifyCommand: "node check.mjs",
        }),
      });
      assert.equal(createRes.status, 201);
      const { task } = (await createRes.json()) as { task: { id: string } };

      const runRes = await fetch(`${url}/tasks/${task.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ driverId: "codex" }),
      });
      assert.equal(runRes.status, 200);
      const runJson = (await runRes.json()) as { task: { status: string } };
      assert.equal(runJson.task.status, "READY_FOR_HUMAN");
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("SuperAgentRouter dynamically composes dispatch -> consult -> verify (with fast-path fix) -> finish without static templates", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    let codexCalls = 0;
    const codexMock = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        codexCalls += 1;
        if (codexCalls === 1) {
          // First attempt still has an off-by-one bug so verify fails!
          writeFileSync(
            join(input.worktreePath, "math.mjs"),
            "export function add(a, b) { return a + b + 10; }\n",
            "utf8",
          );
          yield { type: "completed", summary: "Drafted initial add() update." };
        } else {
          // Fast-path fix receives peer consultation + failing verification.
          writeFileSync(
            join(input.worktreePath, "math.mjs"),
            "export function add(a, b) { return a + b; }\n",
            "utf8",
          );
          yield { type: "completed", summary: "Removed +10 bug and fixed add()." };
        }
      },
    });

    const claudeMock = new MockDriver({
      id: "claude-code",
      costTier: 3,
      qualityTier: 3,
      strengths: ["review", "architect"],
      handler: async function* (input) {
        assert.equal(input.permissionMode, "read-only");
        assert.match(input.prompt, /a \+ b \+ 10/);
        yield {
          type: "completed",
          summary: "Bug spotted in diff: remove the stray `+ 10` offset in add().",
        };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [codexMock, claudeMock],
      configOverrides: {
        defaultRoutingPolicy: {
          strategy: "priority",
          preferredOrder: ["codex", "claude-code"],
        },
      },
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix add() in math.mjs",
        verifyCommand: "node check.mjs",
      });

      let deciderTurns = 0;
      const result = await runtime.superRouter.runAutonomous(task.id, {
        maxSteps: 8,
        decider: async (ctx) => {
          deciderTurns += 1;
          if (ctx.task.runs.length === 0) {
            return {
              action: "dispatch",
              driverId: "codex",
              role: "implement",
              instruction: "Fix add(a, b) in math.mjs",
              reason: "start implementation",
            };
          }
          if (ctx.task.consultations.length === 0) {
            return {
              action: "consult",
              question: "Check math.mjs diff for arithmetic defects.",
              reason: "get heterogeneous second opinion before verify",
            };
          }
          if (!ctx.lastVerification) {
            return {
              action: "verify",
              reason: "run objective test gate",
            };
          }
          return {
            action: "finish",
            summary: "Verified passing after heterogeneous consult + fast-path fix.",
            reason: "verification passed",
          };
        },
      });

      assert.equal(result.task.status, "READY_FOR_HUMAN");
      // Consult automatically picked claude-code (different from codex)!
      assert.equal(result.task.consultations.length, 1);
      assert.equal(result.task.consultations[0].driverId, "claude-code");
      assert.match(result.task.consultations[0].answer, /stray `\+ 10`/);

      // Action sequence proves fast-path intercepted failed verify without extra decider turn:
      // dispatch(codex) -> consult(claude) -> verify(FAIL) -> [fast-path] dispatch(fix) -> verify(PASS) -> finish
      assert.deepEqual(
        result.actions.map((a) => a.action),
        ["dispatch", "consult", "verify", "dispatch", "verify", "finish"],
      );
      // Decider only called 5 times because step 4 was handled by zero-cost Fast-Path!
      assert.equal(deciderTurns, 5);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("escalate pauses task in WAITING_APPROVAL and resumes cleanly once human answers", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const worker = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        assert.match(input.prompt, /Keep synchronous API/);
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "export function add(a, b) { return a + b; }\n",
          "utf8",
        );
        yield { type: "completed", summary: "Implemented using synchronous API per human decision." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [worker],
    });

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Refactor math.mjs API",
        verifyCommand: "node check.mjs",
      });

      const firstPass = await runtime.superRouter.runAutonomous(task.id, {
        decider: async () => ({
          action: "escalate",
          question: "Should add() remain synchronous or become async?",
          options: ["Keep synchronous API", "Make async"],
          reason: "API breaking change ambiguity",
        }),
      });

      assert.equal(firstPass.task.status, "WAITING_APPROVAL");
      assert.equal(firstPass.task.escalations.length, 1);
      assert.equal(firstPass.task.escalations[0].status, "OPEN");

      // Human answers via resolveEscalation
      runtime.orchestrator.resolveEscalation(task.id, "Keep synchronous API");

      const secondPass = await runtime.superRouter.runAutonomous(task.id, {
        decider: async (ctx) => {
          if (ctx.task.runs.length === 0) {
            return {
              action: "dispatch",
              driverId: "codex",
              instruction: "Apply fix following the human decision.",
              reason: "escalation resolved",
            };
          }
          return {
            action: "finish",
            summary: "Done after human guidance.",
            reason: "completed",
          };
        },
      });

      assert.equal(secondPass.task.status, "READY_FOR_HUMAN");
      assert.equal(secondPass.task.escalations[0].status, "RESOLVED");
      assert.equal(secondPass.task.escalations[0].answer, "Keep synchronous API");
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("KovraSuperBrain asynchronously dispatches workers, wakes up on completion, and serves Web UI + Brain APIs", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const codexWorker = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        writeFileSync(
          join(input.worktreePath, "math.mjs"),
          "export function add(a, b) { return a + b; }\n",
          "utf8",
        );
        yield { type: "completed", summary: "Fixed add() in math.mjs cleanly." };
      },
    });

    let brainTurn = 0;
    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [codexWorker],
      configOverrides: {
        brain: {
          enabled: true,
          baseUrl: "http://mock-brain/v1",
          apiKey: "mock-key",
          model: "gpt-6.1-sol",
          eventBatchWindowMs: 50,
        },
      },
      brainCompleter: async ({ messages }) => {
        brainTurn += 1;
        const lastMsg = messages[messages.length - 1];
        if (brainTurn === 1) {
          return {
            finishReason: "tool_calls",
            model: "gpt-6.1-sol",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: {
                    name: "create_and_dispatch_task",
                    arguments: JSON.stringify({
                      goal: "Fix add() in math.mjs",
                      driverId: "codex",
                      verifyCommand: "node check.mjs",
                    }),
                  },
                },
              ],
            },
          };
        }
        if (lastMsg.role === "tool") {
          return {
            finishReason: "stop",
            model: "gpt-6.1-sol",
            message: {
              role: "assistant",
              content: "已异步派发 Codex 在隔离 Worktree 中修复 math.mjs，完成后我会自动汇报。",
            },
          };
        }
        // Proactive wakeup turn after background worker finishes!
        return {
          finishReason: "stop",
          model: "gpt-6.1-sol",
          message: {
            role: "assistant",
            content: "后台 Codex 已完成修复并通过 node check.mjs 验证，可以验收合并了。",
          },
        };
      },
    });

    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      // Static Web UI assets served cleanly
      const htmlRes = await fetch(`${url}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /Kovra/i);

      const jsRes = await fetch(`${url}/app.js`);
      assert.equal(jsRes.status, 200);

      const mdRes = await fetch(`${url}/markdown.js`);
      assert.equal(mdRes.status, 200);

      // Chat with Super Brain via HTTP API
      const chatRes = await fetch(`${url}/brain/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "帮我修一下 math.mjs 的加法 Bug" }),
      });
      assert.equal(chatRes.status, 200);
      const chatJson = (await chatRes.json()) as {
        reply: string;
        toolExecutions: Array<{ tool: string; ok: boolean; result: { taskId: string } }>;
      };
      assert.match(chatJson.reply, /已异步派发 Codex/);
      assert.equal(chatJson.toolExecutions[0].tool, "create_and_dispatch_task");
      assert.equal(chatJson.toolExecutions[0].ok, true);
      const taskId = chatJson.toolExecutions[0].result.taskId;

      // Wait briefly for background worker + batched Brain wakeup to finish
      let ready = false;
      for (let i = 0; i < 40; i += 1) {
        const stRes = await fetch(`${url}/brain/state`);
        const stJson = (await stRes.json()) as { messages: Array<{ role: string; content: string }> };
        if (stJson.messages.some((m) => m.content.includes("后台 Codex 已完成修复"))) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(ready, true, "Super Brain should proactively wake up and report after background worker finishes");

      // Check live diff endpoint
      const diffRes = await fetch(`${url}/tasks/${taskId}/diff`);
      assert.equal(diffRes.status, 200);
      const diffJson = (await diffRes.json()) as { snapshot: { diffExcerpt: string } };
      assert.match(diffJson.snapshot.diffExcerpt, /return a \+ b/);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("cancelTask stops an active running worker cleanly and verify() does not clobber RUNNING state", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const longDriver = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        yield { type: "session_started", externalSessionId: "long-1" };
        // Wait until aborted by cancelTask
        await new Promise<void>((resolve) => {
          if (input.signal.aborted) return resolve();
          input.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [longDriver],
    });
    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Long running background task",
        verifyCommand: "node -e \"console.log('ok')\"",
      });

      const runPromise = runtime.orchestrator.runTask(task.id, { driverId: "codex" });
      await new Promise((r) => setTimeout(r, 120));

      // Trigger manual verify while run is actively RUNNING — status & activeDriver must remain intact!
      const verRes = await fetch(`${url}/tasks/${task.id}/verify`, { method: "POST", body: "{}" });
      assert.equal(verRes.status, 200);
      const midTask = runtime.ledger.getTask(task.id)!;
      assert.equal(midTask.status, "RUNNING");
      assert.equal(midTask.activeDriverId, "codex");

      // Now stop the task via HTTP cancel endpoint
      const cancelRes = await fetch(`${url}/tasks/${task.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "User clicked Stop" }),
      });
      assert.equal(cancelRes.status, 200);

      const finalTask = await runPromise;
      assert.equal(finalTask.status, "CANCELLED");
      assert.equal(finalTask.runs[0].status, "INTERRUPTED");
      assert.equal(finalTask.activeDriverId, undefined);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("reconcileStaleRuns recovers orphaned RUNNING tasks automatically on daemon startup", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const runtime1 = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [] });
    const task = await runtime1.orchestrator.createTask({
      repoPath: repoDir,
      goal: "Orphaned task from simulated crash",
    });
    runtime1.ledger.createRun({
      id: "run_orphan_1",
      taskId: task.id,
      driverId: "codex",
      role: "implement",
      status: "RUNNING",
      startedAt: Date.now() - 60_000,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    });
    runtime1.ledger.updateTaskState(task.id, {
      status: "RUNNING",
      activeRunId: "run_orphan_1",
      activeDriverId: "codex",
    });
    runtime1.close();

    // Simulate fresh daemon boot on the same DB
    const runtime2 = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [] });
    const server2 = new KovraDaemonServer(runtime2, { host: "127.0.0.1", port: 0 });
    await server2.start();
    try {
      const recovered = runtime2.ledger.getTask(task.id)!;
      assert.equal(recovered.status, "CANCELLED");
      assert.equal(recovered.activeRunId, undefined);
      assert.equal(recovered.runs[0].status, "INTERRUPTED");
      assert.ok(recovered.runs[0].endedAt);
    } finally {
      await server2.stop();
      runtime2.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("captureSnapshot includes synthetic diff for untracked files, HTTP returns 400/404 properly, and /cleanup removes worktree", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const newFileDriver = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        writeFileSync(join(input.worktreePath, "new-feature.txt"), "hello kovra\nline 2\n", "utf8");
        yield { type: "completed", summary: "Created new-feature.txt." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [newFileDriver],
    });
    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      // HTTP 400 on malformed JSON
      const badJson = await fetch(`${url}/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken",
      });
      assert.equal(badJson.status, 400);

      // HTTP 404 on unknown task
      const badCancel = await fetch(`${url}/tasks/task_missing/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(badCancel.status, 404);

      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Create new-feature.txt",
      });
      await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      // Untracked file must appear in synthetic diffExcerpt
      const diffRes = await fetch(`${url}/tasks/${task.id}/diff`);
      assert.equal(diffRes.status, 200);
      const diffJson = (await diffRes.json()) as {
        snapshot: { untrackedFiles: string[]; diffExcerpt: string; diffStat: string };
      };
      assert.ok(diffJson.snapshot.untrackedFiles.includes("new-feature.txt"));
      assert.match(diffJson.snapshot.diffExcerpt, /new file mode 100644/);
      assert.match(diffJson.snapshot.diffExcerpt, /\+hello kovra/);
      assert.match(diffJson.snapshot.diffStat, /new-feature\.txt/);

      // Cleanup worktree endpoint removes isolated worktree cleanly
      const cleanRes = await fetch(`${url}/tasks/${task.id}/cleanup`, { method: "POST", body: "{}" });
      assert.equal(cleanRes.status, 200);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("consult() handles quota_error by placing limited peer in cooldown and failing over instead of returning '(no response)'", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const claudeLimited = new MockDriver({
      id: "claude-code",
      strengths: ["review"],
      handler: async function* () {
        yield { type: "quota_error", rawMessage: "Claude Code api_retry attempt 2: HTTP 429 (rate_limit)" };
      },
    });

    const codexHealthy = new MockDriver({
      id: "codex",
      strengths: ["implement", "review"],
      handler: async function* (input) {
        if (input.role === "implement") {
          writeFileSync(join(input.worktreePath, "math.mjs"), "export function add(a, b) { return a + b; }\n", "utf8");
          yield { type: "completed", summary: "Implemented add()." };
          return;
        }
        yield { type: "completed", summary: "Peer review OK: add() handles arithmetic cleanly." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [claudeLimited, codexHealthy],
    });

    const events: string[] = [];
    runtime.bus.onAll((e) => events.push(`${e.type}:${e.driverId ?? "-"}`));

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix add()",
        verifyCommand: "node check.mjs",
      });
      await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      const record = await runtime.orchestrator.consult(task.id, {
        question: "Review math.mjs diff",
      });

      // Must NOT return '(no response)'; must have put claude-code into cooldown and failed over to codex.
      assert.equal(record.driverId, "codex");
      assert.match(record.answer, /Failover note: claude-code rate-limited/);
      assert.match(record.answer, /Peer review OK/);
      assert.ok(runtime.ledger.getActiveCooldown("claude-code"));
      assert.ok(events.includes("consult.started:claude-code"));
      assert.ok(events.includes("driver.cooldown:claude-code"));
      assert.ok(events.includes("consult.started:codex"));
      assert.ok(events.includes("consult.completed:codex"));
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("KovraSuperBrain persists visible error message when background wakeup turn fails", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [],
      configOverrides: {
        brain: {
          enabled: true,
          baseUrl: "http://mock/v1",
          apiKey: "mock",
          model: "gpt-6.1-sol",
          eventBatchWindowMs: 30,
        },
      },
      brainCompleter: async () => {
        throw new Error("Simulated Brain LLM 120s timeout");
      },
    });

    try {
      runtime.brain.enqueueExternalEvent("worker.completed", "Task task_demo finished.");
      let foundErrorMsg = false;
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const msgs = runtime.brain.getHistory(10);
        if (msgs.some((m) => m.role === "assistant" && m.content.includes("Simulated Brain LLM 120s timeout"))) {
          foundErrorMsg = true;
          break;
        }
      }
      assert.equal(foundErrorMsg, true, "Expected visible error notice in brain_messages");
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("manual auto-handoff falls back to healthy original driver when backup hits 429, and Windows repoMemory matches case-insensitively", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    let codexCalls = 0;
    const codexMock = new MockDriver({
      id: "codex",
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        codexCalls += 1;
        if (codexCalls === 1) {
          yield { type: "completed", summary: "Initial pass before manual handoff." };
          return;
        }
        // Fallback pass after claude-code hit 429 must include repoMemory!
        assert.match(input.prompt, /avoid-flaky-shim/);
        writeFileSync(join(input.worktreePath, "math.mjs"), "export function add(a, b) { return a + b; }\n", "utf8");
        yield { type: "completed", summary: "Finished on fallback codex." };
      },
    });

    const claudeLimited = new MockDriver({
      id: "claude-code",
      strengths: ["implement", "fix"],
      handler: async function* () {
        yield { type: "quota_error", rawMessage: "HTTP 429 rate_limit" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [codexMock, claudeLimited],
      configOverrides: { autoVerify: false },
    });

    try {
      // Save memory with opposite drive-letter case on Windows
      const altCaseRepo =
        process.platform === "win32" && /^[a-zA-Z]:/.test(repoDir)
          ? (repoDir[0] === repoDir[0].toLowerCase()
              ? repoDir[0].toUpperCase()
              : repoDir[0].toLowerCase()) + repoDir.slice(1)
          : repoDir;

      runtime.ledger.upsertMemory({
        id: "mem_case_test",
        repoPath: altCaseRepo,
        scope: "repo",
        key: "avoid-flaky-shim",
        content: "Use direct Node file writes on Windows",
        tags: [],
        authorDriver: "human",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Fix add()",
      });
      await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      // Auto handoff (toDriver omitted): tries claude-code first -> 429 -> falls back to healthy codex!
      const { task: resumed } = await runtime.orchestrator.handoffTask(task.id, {
        nextStepInstruction: "Finish fixing add()",
        resumeImmediately: true,
      });

      assert.equal(resumed.status, "READY_FOR_HUMAN");
      assert.deepEqual(
        resumed.runs.map((r) => `${r.driverId}:${r.status}`),
        ["codex:COMPLETED", "claude-code:FAILED_QUOTA", "codex:COMPLETED"],
      );
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("mergeWorktree enforces dirty-main safety guard, merges verified worktree to main, marks DONE, and cleans up", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const devDriver = new MockDriver({
      id: "codex",
      handler: async function* (input) {
        writeFileSync(join(input.worktreePath, "math.mjs"), "export function add(a, b) { return a + b; }\n", "utf8");
        writeFileSync(join(input.worktreePath, "feature.txt"), "shipped from worktree\n", "utf8");
        yield { type: "completed", summary: "Fixed math.mjs and added feature.txt." };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [devDriver],
    });
    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      const task = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Ship math fix + feature.txt",
        verifyCommand: "node check.mjs",
      });
      await runtime.orchestrator.runTask(task.id, { driverId: "codex" });

      // Dirty main safety guard: must refuse merge with HTTP 409!
      const dirtyFile = join(repoDir, "dirty-main.tmp");
      writeFileSync(dirtyFile, "uncommitted edit on main", "utf8");
      const blockedRes = await fetch(`${url}/tasks/${task.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(blockedRes.status, 409);
      unlinkSync(dirtyFile);

      // Clean main: merge must succeed, mark DONE, land changes on main, and clean up worktree!
      const mergeRes = await fetch(`${url}/tasks/${task.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commitMessage: "feat: fix add and ship feature.txt" }),
      });
      assert.equal(mergeRes.status, 200);
      const mergeJson = (await mergeRes.json()) as {
        ok: boolean;
        result: { mergedCommit?: string; cleanedUp: boolean };
        task: { status: string };
      };
      assert.equal(mergeJson.ok, true);
      assert.equal(mergeJson.result.cleanedUp, true);
      assert.ok(mergeJson.result.mergedCommit);
      assert.equal(mergeJson.task.status, "DONE");

      // Verify main branch now has the merged code & worktree is removed
      assert.match(readFileSync(join(repoDir, "math.mjs"), "utf8"), /return a \+ b;/);
      assert.equal(readFileSync(join(repoDir, "feature.txt"), "utf8").trim(), "shipped from worktree");
      assert.equal(existsSync(task.worktreePath), false);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("SuperAgentEventEngine filters GitHub webhooks with HMAC, runs L0 command_watch triggers, and dispatches notifications", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  const receivedNotifications: Array<{ title: string; level: string }> = [];

  // Local mock webhook receiver to verify real outbound HTTP notification dispatch
  const hookServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { title: string; level: string };
    receivedNotifications.push(json);
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve) => hookServer.listen(0, "127.0.0.1", () => resolve()));
  const hookAddr = hookServer.address() as { port: number };
  const hookUrl = `http://127.0.0.1:${hookAddr.port}/hook`;

  try {
    let brainWakeups = 0;
    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [],
      configOverrides: {
        brain: {
          enabled: true,
          baseUrl: "http://mock/v1",
          apiKey: "mock",
          model: "gpt-6.1-sol",
          eventBatchWindowMs: 40,
        },
        notifications: {
          enabled: true,
          genericWebhookUrl: hookUrl,
          githubWebhookSecret: "top-secret-key",
        },
      },
      brainCompleter: async () => {
        brainWakeups += 1;
        return {
          finishReason: "stop",
          model: "gpt-6.1-sol",
          message: { role: "assistant", content: "Acknowledged background event." },
        };
      },
    });
    const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      // 1. GitHub Webhook invalid signature -> HTTP 401
      const badSigRes = await fetch(`${url}/events/github`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-Hub-Signature-256": "sha256=deadbeef",
        },
        body: JSON.stringify({ workflow_run: { conclusion: "failure" } }),
      });
      assert.equal(badSigRes.status, 401);

      // 2. GitHub Webhook passing CI -> ignored at L0 (0 Brain wakeups!)
      const passBody = JSON.stringify({
        repository: { full_name: "tf/kovra" },
        workflow_run: { name: "CI", conclusion: "success", head_branch: "main" },
      });
      const passSig = `sha256=${createHmac("sha256", "top-secret-key").update(passBody).digest("hex")}`;
      const passRes = await fetch(`${url}/events/github`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-Hub-Signature-256": passSig,
        },
        body: passBody,
      });
      assert.equal(passRes.status, 200);
      assert.equal(((await passRes.json()) as { actionTaken: string }).actionTaken, "ignored");

      // 3. GitHub Webhook failing CI -> queued for Brain + pushes notification!
      const failBody = JSON.stringify({
        repository: { full_name: "tf/kovra" },
        workflow_run: { name: "CI Build", conclusion: "failure", head_branch: "main", html_url: "https://github.com/tf/kovra/actions/runs/1" },
      });
      const failSig = `sha256=${createHmac("sha256", "top-secret-key").update(failBody).digest("hex")}`;
      const failRes = await fetch(`${url}/events/github`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "workflow_run",
          "X-Hub-Signature-256": failSig,
        },
        body: failBody,
      });
      assert.equal(failRes.status, 202);

      // 4. L0 command_watch passing -> wokeBrain=false; failing -> wokeBrain=true
      const trgPassRes = await fetch(`${url}/triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "healthy-check", kind: "command_watch", intervalSec: 600, command: "node -e \"process.exit(0)\"" }),
      });
      const { trigger: trgPass } = (await trgPassRes.json()) as { trigger: { id: string } };
      const runPass = (await (await fetch(`${url}/triggers/${trgPass.id}/run`, { method: "POST", body: "{}" })).json()) as { wokeBrain: boolean };
      assert.equal(runPass.wokeBrain, false);

      const trgFailRes = await fetch(`${url}/triggers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "broken-check", kind: "command_watch", intervalSec: 600, command: "node -e \"console.error('boom'); process.exit(1)\"" }),
      });
      const { trigger: trgFail } = (await trgFailRes.json()) as { trigger: { id: string } };
      const runFail = (await (await fetch(`${url}/triggers/${trgFail.id}/run`, { method: "POST", body: "{}" })).json()) as { wokeBrain: boolean };
      assert.equal(runFail.wokeBrain, true);

      // Wait briefly for batched Brain wakeup & outbound notification webhooks
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(brainWakeups >= 1, "Expected Super Brain to wake up from CI/trigger failure");
      assert.ok(receivedNotifications.length >= 2, `Expected outbound alert notifications, got ${receivedNotifications.length}`);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    await new Promise<void>((resolve) => hookServer.close(() => resolve()));
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
