import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  renderHandoffPrompt,
  renderInitialPrompt,
  resolveWorkspaceStrategy,
  type BrainChatCompleter,
  type HandoffPack,
  type TaskLedger,
} from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("resolveWorkspaceStrategy deterministically hides worktree details behind policy rules", () => {
  const research = resolveWorkspaceStrategy({ role: "research", projectPolicy: "local-inplace" });
  assert.equal(research.workspaceMode, "local-readonly");
  assert.equal(research.detachedHead, false);

  const researchWithVerify = resolveWorkspaceStrategy({
    role: "research",
    hasVerifyCommand: true,
    projectPolicy: "local-inplace",
  });
  assert.equal(researchWithVerify.workspaceMode, "isolated");
  assert.equal(researchWithVerify.detachedHead, true);

  const defaultCoding = resolveWorkspaceStrategy({ role: "implement", projectPolicy: "auto" });
  assert.equal(defaultCoding.workspaceMode, "isolated");
  assert.equal(defaultCoding.detachedHead, true);

  const cleanInplace = resolveWorkspaceStrategy({
    role: "implement",
    projectPolicy: "local-inplace",
    hasActiveTasksOnRepo: false,
    isRepoDirty: false,
  });
  assert.equal(cleanInplace.workspaceMode, "local-inplace");

  const dirtyOverridesInplace = resolveWorkspaceStrategy({
    role: "implement",
    projectPolicy: "local-inplace",
    isRepoDirty: true,
  });
  assert.equal(dirtyOverridesInplace.workspaceMode, "isolated");
  assert.equal(dirtyOverridesInplace.detachedHead, true);

  const concurrentOverridesInplace = resolveWorkspaceStrategy({
    role: "implement",
    projectPolicy: "local-inplace",
    hasActiveTasksOnRepo: true,
  });
  assert.equal(concurrentOverridesInplace.workspaceMode, "isolated");
  assert.equal(concurrentOverridesInplace.detachedHead, true);

  const explicit = resolveWorkspaceStrategy({
    role: "research",
    explicitMode: "isolated",
    explicitDetached: false,
  });
  assert.equal(explicit.workspaceMode, "isolated");
  assert.equal(explicit.detachedHead, false);
});

test("renderInitialPrompt stays minimal (Pi/Codex style) while preserving acceptance criteria, verify command, and repo memory", () => {
  const fakeTask = {
    id: "task_minimal",
    repoPath: "/repo",
    worktreePath: "/repo/.kovra/worktrees/task_minimal",
    branchName: "detached",
    goal: "实现轻量用户管理接口并附带单测。",
    acceptanceCriteria: ["只修改 apps/users 目录"],
    verifyCommand: "node --test",
  } as TaskLedger;
  const prompt = renderInitialPrompt(fakeTask, "implement", [
    {
      id: "m1",
      repoPath: "/repo",
      scope: "repo",
      key: "runtime",
      content: "Node 24 native ESM",
      tags: [],
      authorDriver: "kovra",
      createdAt: 1,
      updatedAt: 1,
    },
  ]);
  assert.match(prompt, /<task>\n实现轻量用户管理接口并附带单测。\n<\/task>/);
  assert.match(prompt, /只修改 apps\/users 目录/);
  assert.match(prompt, /`node --test`/);
  assert.match(prompt, /Node 24 native ESM/);
  assert.doesNotMatch(prompt, /KOVRA_DECISION|KOVRA_DEAD_END|Kovra Task Assignment/);
});

test("renderHandoffPrompt deduplicates raw diff/activity when semanticSummary exists while keeping modified-files and deadEnds", () => {
  const pack: HandoffPack = {
    id: "ho_slim",
    taskId: "task_123",
    fromDriver: "codex",
    reason: "RATE_LIMITED",
    createdAt: 1,
    goal: "Fix auth token refresh",
    acceptanceCriteria: ["All auth tests pass"],
    completedItems: ["[codex/implement] Updated token helper"],
    keyDecisions: ["[codex] Use HS256"],
    deadEnds: [{ approach: "Sync crypto", reason: "Blocks event loop", driver: "codex" }],
    recentActivity: ["[tool] shell npm test"],
    repoMemory: ["runtime: Node 24"],
    workspaceSnapshot: {
      capturedAt: 1,
      gitCommit: "abc1234",
      branchName: "detached",
      isGitRepo: true,
      changedFiles: ["src/auth.ts"],
      untrackedFiles: ["tests/auth.test.ts"],
      diffStat: "1 file changed",
      diffExcerpt: "+const x = 1;",
    },
    nextStepInstruction: "Finish edge-case tests",
    semanticSummary: "- Token refresh implemented in src/auth.ts.\n- Next: add expired token test.",
  };

  const briefPrompt = renderHandoffPrompt(pack, "implement");
  assert.match(briefPrompt, /<modified-files>\nsrc\/auth\.ts\ntests\/auth\.test\.ts \(untracked\)\n<\/modified-files>/);
  assert.match(briefPrompt, /Sync crypto/);
  assert.match(briefPrompt, /Token refresh implemented/);
  assert.doesNotMatch(briefPrompt, /Current Diff Excerpt/);
  assert.doesNotMatch(briefPrompt, /## Recent Activity/);

  const rawPrompt = renderHandoffPrompt({ ...pack, semanticSummary: undefined }, "implement");
  assert.match(rawPrompt, /Current Diff Excerpt/);
  assert.match(rawPrompt, /## Recent Activity/);
});

test("multi-session Super Brain isolates conversations, respects project scope, and routes background events back to origin session", async () => {
  const root = makeTempDir("kovra-multi-session-");
  const repoA = join(root, "alpha-app");
  const repoB = join(root, "beta-svc");
  const dataDir = join(root, ".kovra-data");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, "README.md"), "# Alpha\n");
  writeFileSync(join(repoB, "README.md"), "# Beta\n");
  writeFileSync(join(repoB, "AGENTS.md"), "BETA_AGENTS_RULE: Prefer Node 24 built-ins.\n");

  const seenPrompts: string[] = [];
  let turnIndex = 0;
  const completer: BrainChatCompleter = async ({ messages, tools }) => {
    const sys = String(messages[0]?.content ?? "");
    seenPrompts.push(sys);
    const last = messages[messages.length - 1];
    turnIndex += 1;

    // 1. Free chat in session A: attempts task without projectId while 2 projects exist -> must be told to clarify.
    if (last?.role === "user" && String(last.content).includes("模糊派单") && tools.length > 0) {
      return {
        model: "mock-brain",
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `tc_${turnIndex}`,
              type: "function",
              function: {
                name: "create_and_dispatch_task",
                arguments: JSON.stringify({ goal: "Fix login timeout" }),
              },
            },
          ],
        },
      };
    }

    // 2. Scoped session B: dispatches task without explicit projectId -> automatically targets beta-svc with project policy.
    if (last?.role === "user" && String(last.content).includes("在 beta 改接口") && tools.length > 0) {
      return {
        model: "mock-brain",
        finishReason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `tc_${turnIndex}`,
              type: "function",
              function: {
                name: "create_and_dispatch_task",
                arguments: JSON.stringify({ goal: "Update beta endpoint", role: "implement" }),
              },
            },
          ],
        },
      };
    }

    if (last?.role === "tool") {
      return {
        model: "mock-brain",
        finishReason: "stop",
        message: { role: "assistant", content: `Tool result acknowledged: ${String(last.content).slice(0, 160)}` },
      };
    }

    return {
      model: "mock-brain",
      finishReason: "stop",
      message: { role: "assistant", content: `Reply for: ${String(last?.content ?? "").slice(0, 80)}` },
    };
  };

  const mockDriver = new MockDriver({
    id: "codex",
    displayName: "Mock Codex",
    handler: () => [
      { type: "message", text: "Done on beta", final: true },
      { type: "completed", summary: "Updated beta endpoint cleanly." },
    ],
  });

  const runtime = createKovraRuntime({
    repoPath: repoA,
    dataDir,
    useIsolatedWorktree: false,
    drivers: [mockDriver],
    brainCompleter: completer,
    configOverrides: {
      brain: {
        enabled: true,
        baseUrl: "http://mock",
        apiKey: "mock",
        model: "mock-brain",
        eventBatchWindowMs: 40,
      },
    },
  });

  try {
    const projectB = runtime.ledger.ensureProjectForRepoPath(repoB, {
      name: "beta-svc",
      defaultWorkspacePolicy: "local-inplace",
    });

    const sessionA = runtime.brain.createSession({ title: "自由讨论" });
    const sessionB = runtime.brain.createSession({ projectScopeId: projectB.id });

    // Free chat with 2 registered projects must reject ambiguous task creation without projectId
    const resA = await runtime.brain.chat("帮我模糊派单修个问题", { sessionId: sessionA.id });
    assert.equal(resA.toolExecutions.length, 1);
    assert.equal(resA.toolExecutions[0].ok, false);
    assert.match(String((resA.toolExecutions[0].result as { error?: string }).error), /Multiple projects/);

    // Trivial greeting should NOT lock the fresh session title; first substantive prompt should.
    await runtime.brain.chat("你好呀", { sessionId: sessionB.id });
    assert.equal(runtime.brain.getSession(sessionB.id).title, "新对话");

    // Scoped chat on beta-svc targets beta-svc automatically and honors local-inplace policy
    const resB = await runtime.brain.chat("在 beta 改接口并整理日志", { sessionId: sessionB.id });
    assert.ok(
      seenPrompts.some((p) => p.includes("<project_instructions") && p.includes("BETA_AGENTS_RULE")),
      "Brain must auto-load AGENTS.md from the focused project into <project_context>",
    );
    assert.equal(resB.toolExecutions.length, 1);
    assert.equal(resB.toolExecutions[0].ok, true);
    const createdTaskId = String((resB.toolExecutions[0].result as { taskId: string }).taskId);
    const createdTask = runtime.ledger.getTask(createdTaskId)!;
    assert.equal(createdTask.projectId, projectB.id);
    assert.equal(createdTask.originSessionId, sessionB.id);
    assert.equal(createdTask.workspaceMode, "local-inplace");

    // Auto-title applied to fresh session B
    const refreshedB = runtime.brain.getSession(sessionB.id);
    assert.match(refreshedB.title, /在 beta 改接口/);

    // Wait for async worker completion + batched event wakeup back into session B
    await new Promise((r) => setTimeout(r, 260));

    const msgsA = runtime.brain.getHistory(20, sessionA.id);
    const msgsB = runtime.brain.getHistory(20, sessionB.id);
    assert.equal(msgsA.some((m) => m.role === "system_event"), false, "Origin routing must keep session A clean");
    assert.equal(msgsB.some((m) => m.role === "system_event"), true, "Worker completion event must route back to session B");
    assert.ok(runtime.brain.getSession(sessionB.id).unreadCount >= 1);
  } finally {
    runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("daemon HTTP endpoints manage multi-project registry and multi-session Brain state", async () => {
  const root = makeTempDir("kovra-http-sessions-");
  const repoMain = join(root, "main-repo");
  const repoExtra = join(root, "extra-repo");
  const dataDir = join(root, ".kovra-data");
  mkdirSync(repoMain, { recursive: true });
  mkdirSync(repoExtra, { recursive: true });

  const runtime = createKovraRuntime({
    repoPath: repoMain,
    dataDir,
    useIsolatedWorktree: false,
    drivers: [new MockDriver({ id: "codex", handler: () => [{ type: "completed", summary: "ok" }] })],
    brainCompleter: async ({ messages }) => ({
      model: "mock-brain",
      finishReason: "stop",
      message: { role: "assistant", content: `Echo: ${String(messages[messages.length - 1]?.content ?? "")}` },
    }),
    configOverrides: {
      brain: { enabled: true, baseUrl: "http://mock", apiKey: "mock", model: "mock-brain" },
    },
  });

  const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
  const { url } = await server.start();

  try {
    // 1. Register extra project
    const addPrjRes = await fetch(`${url}/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repoPath: repoExtra,
        name: "extra-svc",
        defaultWorkspacePolicy: "local-inplace",
        defaultVerifyCommand: "npm test",
      }),
    });
    assert.equal(addPrjRes.status, 201);
    const { project } = (await addPrjRes.json()) as { project: { id: string; name: string; defaultWorkspacePolicy: string } };
    assert.equal(project.name, "extra-svc");
    assert.equal(project.defaultWorkspacePolicy, "local-inplace");

    // 2. Patch project policy
    const patchPrjRes = await fetch(`${url}/projects/${encodeURIComponent(project.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultWorkspacePolicy: "isolated" }),
    });
    assert.equal(patchPrjRes.status, 200);
    const patchedPrj = (await patchPrjRes.json()) as { project: { defaultWorkspacePolicy: string } };
    assert.equal(patchedPrj.project.defaultWorkspacePolicy, "isolated");

    // 3. Create session scoped to extra-svc & chat inside it
    const createSesRes = await fetch(`${url}/brain/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Extra 讨论", projectScopeId: project.id }),
    });
    assert.equal(createSesRes.status, 201);
    const { session } = (await createSesRes.json()) as { session: { id: string; projectScopeId?: string } };
    assert.equal(session.projectScopeId, project.id);

    const chatRes = await fetch(`${url}/brain/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "你好，聊聊方案", sessionId: session.id }),
    });
    assert.equal(chatRes.status, 200);

    // 4. Verify state isolation between default session and custom session
    const defaultState = (await (await fetch(`${url}/brain/state`)).json()) as {
      messages: unknown[];
      sessions: unknown[];
      projects: unknown[];
    };
    const scopedState = (await (await fetch(`${url}/brain/state?sessionId=${encodeURIComponent(session.id)}`)).json()) as {
      activeSessionId: string;
      messages: unknown[];
    };
    assert.equal(defaultState.messages.length, 0);
    assert.equal(scopedState.activeSessionId, session.id);
    assert.equal(scopedState.messages.length, 2);
    assert.ok(defaultState.sessions.length >= 2);
    assert.equal(defaultState.projects.length, 2);

    // 5. Switch session back to free chat (projectScopeId: null)
    const patchSesRes = await fetch(`${url}/brain/sessions/${encodeURIComponent(session.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectScopeId: null }),
    });
    assert.equal(patchSesRes.status, 200);
    const updatedSes = (await patchSesRes.json()) as { session: { projectScopeId?: string } };
    assert.equal(updatedSes.session.projectScopeId, undefined);

    // 6. Delete non-primary project & custom session cleanly
    const delPrjRes = await fetch(`${url}/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
    assert.equal(delPrjRes.status, 200);
    const delSesRes = await fetch(`${url}/brain/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
    assert.equal(delSesRes.status, 200);
  } finally {
    await server.stop();
    runtime.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("research task with explicit verifyCommand auto-isolates on detached worktree and executes auto-verification", async () => {
  const repoDir = makeTempDir("kovra-research-verify-");
  const dataDir = join(repoDir, ".kovra");
  execSync("git init -b main", { cwd: repoDir, stdio: "ignore" });
  execSync('git config user.email "test@kovra.local"', { cwd: repoDir, stdio: "ignore" });
  execSync('git config user.name "Kovra Test"', { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "check.mjs"), "console.log('verify-ok');\n", "utf8");
  execSync("git add -A && git commit -m init", { cwd: repoDir, stdio: "ignore" });

  let seenPermissionMode = "";
  let turn = 0;
  const mockCompleter: BrainChatCompleter = async () => {
    turn += 1;
    if (turn === 1) {
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_res_verify",
              type: "function",
              function: {
                name: "create_and_dispatch_task",
                arguments: JSON.stringify({
                  goal: "Run diagnostic verification without touching main",
                  role: "research",
                  verifyCommand: "node check.mjs",
                }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      };
    }
    return {
      message: { role: "assistant", content: "Dispatched." },
      finishReason: "stop",
    };
  };

  const runtime = createKovraRuntime({
    repoPath: repoDir,
    dataDir,
    drivers: [
      new MockDriver({
        id: "codex",
        displayName: "Mock Codex",
        handler: async function* (input) {
          seenPermissionMode = input.permissionMode;
          yield { type: "completed", summary: "Diagnostic run complete." };
        },
      }),
    ],
    brainCompleter: mockCompleter,
  });

  try {
    const res = await runtime.brain.chat("帮我只读调研并验证 check.mjs");
    const created = res.toolExecutions.find((t) => t.tool === "create_and_dispatch_task");
    assert.ok(created?.ok);
    const result = created.result as { taskId: string; workspaceMode: string; detachedHead: boolean };
    assert.equal(result.workspaceMode, "isolated");
    assert.equal(result.detachedHead, true);

    // Wait for async worker + verification to complete.
    let finalTask = runtime.ledger.getTask(result.taskId);
    for (let i = 0; i < 60 && finalTask && !["READY_FOR_HUMAN", "FAILED"].includes(finalTask.status); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      finalTask = runtime.ledger.getTask(result.taskId);
    }
    assert.equal(finalTask?.status, "READY_FOR_HUMAN");
    assert.notEqual(seenPermissionMode, "read-only");
    assert.equal(finalTask?.runs.at(-1)?.verifiedOk, true);
    const verEvents = runtime.ledger.getTaskEvents(result.taskId, 30).filter((e) => e.eventType === "verification");
    assert.equal(verEvents.length, 1);
  } finally {
    runtime.close();
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
