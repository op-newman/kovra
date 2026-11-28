import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import {
  HookBlockedError,
  KovraHookRegistry,
  loadWorkspaceHooks,
} from "../packages/core/src/index.ts";
import {
  createKovraRuntime,
  KovraDaemonServer,
  KovraMcpServer,
} from "../packages/daemon/src/index.ts";
import {
  CodexAppServerClient,
  CodexDriver,
  MockDriver,
} from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-mbc-test-"));
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "kovra-test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Kovra Test"], { cwd: dir, windowsHide: true });

  writeFileSync(join(dir, "index.mjs"), `export const ok = true;\n`, "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

test("CodexAppServerClient multiplexes concurrent threads, reuses warm threads, handles interactive approvals, and isolates turn/interrupt", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  const mockServerScript = join(repoDir, "mock-codex-app-server.mjs");

  // Real Node.js child process speaking exact Codex app-server v2 JSON-RPC over stdio!
  writeFileSync(
    mockServerScript,
    `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const rl = createInterface({ input: process.stdin });
let threadSeq = 0;
let turnSeq = 0;
let approvalReqSeq = 100;
const threadCwds = new Map();
const pendingApprovals = new Map();
const interruptedTurns = new Set();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client response to our server-initiated approval request
  if (msg.id !== undefined && !msg.method) {
    const fn = pendingApprovals.get(msg.id);
    if (fn) {
      pendingApprovals.delete(msg.id);
      fn(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "mock-codex/0.166.0" } });
    return;
  }
  if (msg.method === "initialized") return;

  if (msg.method === "thread/start") {
    threadSeq += 1;
    const tid = "thr_" + threadSeq;
    threadCwds.set(tid, msg.params?.cwd || process.cwd());
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid }, model: "gpt-codex-mock" } });
    return;
  }

  if (msg.method === "turn/interrupt") {
    interruptedTurns.add(msg.params?.turnId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: msg.params.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [], error: null } },
    });
    return;
  }

  if (msg.method === "turn/start") {
    turnSeq += 1;
    const threadId = msg.params.threadId;
    const turnId = "turn_" + turnSeq;
    const promptText = msg.params.input?.[0]?.text || "";
    const cwd = msg.params.cwd || threadCwds.get(threadId);
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress", items: [], error: null } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });

    if (promptText.includes("WAIT_FOREVER")) {
      return; // Waits for turn/interrupt
    }

    // Emit reasoning + commandExecution + interactive approval request!
    send({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { threadId, turnId, item: { type: "reasoning", id: "r1", summary: ["Planning change on " + threadId], content: [] } },
    });
    send({
      jsonrpc: "2.0",
      method: "item/started",
      params: { threadId, turnId, item: { type: "commandExecution", id: "cmd1", command: "echo hi", cwd, status: "inProgress" } },
    });

    const apId = approvalReqSeq++;
    pendingApprovals.set(apId, (decisionObj) => {
      if (interruptedTurns.has(turnId)) return;
      const accepted = decisionObj?.decision === "accept";
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "commandExecution",
            id: "cmd1",
            command: "echo hi",
            cwd,
            status: accepted ? "completed" : "declined",
            exitCode: accepted ? 0 : 1,
            aggregatedOutput: accepted ? "APPROVED_OK" : "DECLINED",
          },
        },
      });
      if (accepted && cwd) {
        writeFileSync(join(cwd, "from_" + turnId + ".txt"), "thread=" + threadId + " threadsTotal=" + threadSeq + "\\n", "utf8");
      }
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: { threadId, turnId, tokenUsage: { last: { inputTokens: 120, outputTokens: 45 }, total: { inputTokens: 120, outputTokens: 45 } } },
      });
      send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: { type: "agentMessage", id: "m1", text: "Done on " + threadId + " (threadsCreated=" + threadSeq + ", approved=" + accepted + ")" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed", items: [], error: null } },
      });
    });

    send({
      jsonrpc: "2.0",
      id: apId,
      method: "item/commandExecution/requestApproval",
      params: { threadId, turnId, itemId: "cmd1", command: "echo hi" },
    });
  }
});
`,
    "utf8",
  );

  try {
    let spawnCount = 0;
    const appClient = new CodexAppServerClient({
      binaryPath: process.execPath,
      cwd: repoDir,
      spawnFn: () => {
        spawnCount += 1;
        return spawn(process.execPath, [mockServerScript], {
          cwd: repoDir,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      },
    });
    const codexDriver = new CodexDriver({
      transport: "app-server",
      reuseWarmThreads: true,
      appServerClient: appClient,
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [codexDriver] });
    try {
      const task1 = await runtime.orchestrator.createTask({ repoPath: repoDir, goal: "Task 1 warm thread" });
      const task2 = await runtime.orchestrator.createTask({ repoPath: repoDir, goal: "Task 2 concurrent thread" });

      // 1. Run Task 1 and Task 2 concurrently over ONE shared persistent app-server process!
      const [res1, res2] = await Promise.all([
        runtime.orchestrator.runTask(task1.id, { driverId: "codex" }),
        runtime.orchestrator.runTask(task2.id, { driverId: "codex" }),
      ]);

      assert.equal(spawnCount, 1, "Both concurrent tasks must share ONE persistent codex app-server process");
      assert.equal(res1.status, "READY_FOR_HUMAN");
      assert.equal(res2.status, "READY_FOR_HUMAN");
      assert.match(res1.runs[0].summary ?? "", /approved=true/);
      assert.equal(res1.runs[0].usage.inputTokens, 120);
      assert.equal(res1.runs[0].usage.outputTokens, 45);

      const cachedThread1 = appClient.getCachedThreadId(task1.id);
      assert.ok(cachedThread1);

      // 2. Follow-up dispatch on Task 1 MUST reuse the warm thread (no new thread/start)!
      const res1Followup = await runtime.orchestrator.dispatch(task1.id, {
        driverId: "codex",
        instruction: "Second warm turn on same thread",
      });
      assert.equal(res1Followup.status, "READY_FOR_HUMAN");
      assert.equal(appClient.getCachedThreadId(task1.id), cachedThread1);
      assert.match(
        res1Followup.runs[1].summary ?? "",
        /threadsCreated=2/,
        "Follow-up turn on Task 1 should reuse warm thread without incrementing threadSeq",
      );

      // 3. Interrupting a hanging turn on Task 3 cancels only that turn while keeping app-server alive!
      const task3 = await runtime.orchestrator.createTask({ repoPath: repoDir, goal: "WAIT_FOREVER task" });
      const p3 = runtime.orchestrator.runTask(task3.id, { driverId: "codex" });
      await new Promise((r) => setTimeout(r, 250));
      await runtime.orchestrator.cancelTask(task3.id, "Test turn interrupt");
      const res3 = await p3;
      assert.equal(res3.status, "CANCELLED");
      assert.equal(appClient.isAlive(), true, "Interrupting one turn must NOT kill the shared app-server");
    } finally {
      await codexDriver.dispose();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Lifecycle Extension Hooks support beforeDispatch rewrite/block, afterRun audit, beforeMerge policy gate, and dynamic .kovra/hooks.mjs loading", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  mkdirSync(dataDir, { recursive: true });

  // Drop a workspace hook plugin file into `.kovra/hooks.mjs`
  writeFileSync(
    join(dataDir, "hooks.mjs"),
    `export default {
  name: "workspace-secrets-guard",
  beforeMerge(ctx) {
    const touched = [...ctx.snapshot.changedFiles, ...ctx.snapshot.untrackedFiles];
    if (touched.some((f) => f.endsWith(".env"))) {
      return { block: true, reason: "Refusing to merge .env secrets file" };
    }
  },
};
`,
    "utf8",
  );

  let seenRewrittenInstruction = "";
  const afterRunLog: string[] = [];

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix"],
      handler: async function* (input) {
        seenRewrittenInstruction = input.prompt;
        yield { type: "session_started" };
        if (input.prompt.includes("Write secret")) {
          writeFileSync(join(input.worktreePath, "prod.env"), "API_KEY=leaked\n", "utf8");
        } else {
          writeFileSync(join(input.worktreePath, "clean.mjs"), "export const v = 1;\n", "utf8");
        }
        yield { type: "completed", summary: "Done" };
      },
    });

    const runtime = createKovraRuntime({
      repoPath: repoDir,
      dataDir,
      drivers: [worker],
      hooks: [
        {
          name: "instruction-enricher-and-blocker",
          beforeDispatch(ctx) {
            if (ctx.task.goal.includes("FORBIDDEN_OP")) {
              return { block: true, reason: "Policy forbids FORBIDDEN_OP" };
            }
            return { instruction: `${ctx.instruction ?? ""}\n[HOOK_INJECTED_POLICY: strict-esm]`.trim() };
          },
          afterRun(ctx) {
            afterRunLog.push(`${ctx.task.id}:${ctx.outcomeKind}:${ctx.run.checkpointRef ? "cp" : "nocp"}`);
          },
        },
      ],
    });

    const server = new KovraDaemonServer(runtime, { port: 0 });
    const { url } = await server.start();

    try {
      // Verify `.kovra/hooks.mjs` was loaded automatically by server.start()!
      assert.equal(runtime.orchestrator.hooks.list().includes("workspace-secrets-guard"), true);

      // 1. beforeDispatch block
      const blockedTask = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Run FORBIDDEN_OP now",
      });
      await assert.rejects(
        () => runtime.orchestrator.runTask(blockedTask.id, { driverId: "codex" }),
        HookBlockedError,
      );

      // 2. beforeDispatch instruction injection + afterRun telemetry + beforeMerge block (HTTP 409)
      const secretTask = await runtime.orchestrator.createTask({
        repoPath: repoDir,
        goal: "Write secret into prod.env",
      });
      await runtime.orchestrator.runTask(secretTask.id, { driverId: "codex" });
      assert.match(seenRewrittenInstruction, /\[HOOK_INJECTED_POLICY: strict-esm\]/);
      assert.equal(afterRunLog.some((l) => l.startsWith(`${secretTask.id}:completed:cp`)), true);

      const mergeBlockedRes = await fetch(`${url}/tasks/${secretTask.id}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(mergeBlockedRes.status, 409);
      const errBody = (await mergeBlockedRes.json()) as { error: string; hookName?: string };
      assert.equal(errBody.hookName, "workspace-secrets-guard");
      assert.match(errBody.error, /Refusing to merge \.env/);

      // 3. Verify loadWorkspaceHooks standalone helper also works cleanly
      const standaloneRegistry = new KovraHookRegistry();
      const loaded = await loadWorkspaceHooks(dataDir, standaloneRegistry);
      assert.deepEqual(loaded, ["workspace-secrets-guard"]);
    } finally {
      await server.stop();
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("KovraMcpServer exposes tools and resources over JSON-RPC stdio and drives tasks + DAGs end-to-end", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");

  try {
    const worker = new MockDriver({
      id: "codex",
      costTier: 2,
      qualityTier: 3,
      strengths: ["implement", "fix", "review"],
      handler: async function* (input) {
        yield { type: "session_started" };
        if (input.prompt.includes("Create mcp_b.mjs")) {
          writeFileSync(join(input.worktreePath, "mcp_b.mjs"), "export const b = 2;\n", "utf8");
          yield { type: "completed", summary: "Created mcp_b.mjs" };
        } else if (input.prompt.includes("Create mcp_a.mjs")) {
          writeFileSync(join(input.worktreePath, "mcp_a.mjs"), "export const a = 1;\n", "utf8");
          yield { type: "completed", summary: "Created mcp_a.mjs" };
        } else {
          writeFileSync(join(input.worktreePath, "from_mcp.txt"), "hello mcp\n", "utf8");
          yield { type: "completed", summary: "Created from_mcp.txt" };
        }
      },
    });

    const runtime = createKovraRuntime({ repoPath: repoDir, dataDir, drivers: [worker] });
    const mcp = new KovraMcpServer(runtime);

    try {
      // 1. Test real stdio JSON-RPC framing over PassThrough streams
      const inStream = new PassThrough();
      const outStream = new PassThrough();
      let stdoutBuf = "";
      outStream.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
      });
      const stdioDone = mcp.startStdio(inStream, outStream);
      inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
      inStream.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      inStream.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "kovra://drivers" } })}\n`);
      inStream.end();
      await stdioDone;

      const responses = stdoutBuf
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
      assert.equal(responses.length, 3);
      assert.equal((responses[0].result.serverInfo as { name: string }).name, "kovra-mcp");
      assert.equal((responses[1].result.tools as unknown[]).length, 9);
      const drvText = (responses[2].result.contents as Array<{ text: string }>)[0].text;
      assert.match(drvText, /"codex"/);

      // 2. Drive a full Task DAG + merge to main via MCP tool calls!
      const dagCall = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "kovra_create_dag",
          arguments: {
            goal: "Create two MCP modules",
            maxParallel: 2,
            nodes: [
              { key: "a", goal: "Create mcp_a.mjs" },
              { key: "b", goal: "Create mcp_b.mjs", dependsOn: ["a"] },
            ],
          },
        },
      });
      const dagPayload = JSON.parse(
        ((dagCall?.result as { content: Array<{ text: string }> }).content[0].text),
      ) as { ok: boolean; integratedCount: number; parentTask: { id: string } };
      assert.equal(dagPayload.ok, true);
      assert.equal(dagPayload.integratedCount, 2);

      const mergeCall = await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "kovra_merge_task",
          arguments: { taskId: dagPayload.parentTask.id },
        },
      });
      const mergePayload = JSON.parse(
        ((mergeCall?.result as { content: Array<{ text: string }> }).content[0].text),
      ) as { result: { ok: boolean } };
      assert.equal(mergePayload.result.ok, true);
      assert.equal(existsSync(join(repoDir, "mcp_a.mjs")), true);
      assert.equal(existsSync(join(repoDir, "mcp_b.mjs")), true);
    } finally {
      runtime.close();
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});
