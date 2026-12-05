import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LedgerStore, type BrainChatCompleter } from "../packages/core/src/index.ts";
import { createKovraRuntime, KovraDaemonServer } from "../packages/daemon/src/index.ts";
import { MockDriver } from "../packages/drivers/src/index.ts";

function createTempGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "kovra-memory-"));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@kovra.local"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "Kovra Test"', { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# Memory Test Repo\n", "utf8");
  execSync("git add -A && git commit -m init", { cwd: dir, stdio: "ignore" });
  return dir;
}

test("LedgerStore FTS5 recall searches bilingual memory, decisions, dead-ends, tasks, and cross-session chats with usage decay", () => {
  const dir = mkdtempSync(join(tmpdir(), "kovra-mem-ledger-"));
  const dbPath = join(dir, "kovra.db");
  const repoA = join(dir, "repo-a");
  const repoB = join(dir, "repo-b");

  try {
    const ledger = new LedgerStore(dbPath);
    try {
      const now = Date.now();
      const oldTs = now - 240 * 86_400_000;

      // Key-based upsert updates in place instead of duplicating.
      const first = ledger.upsertMemory({
        id: "mem_1",
        repoPath: repoA,
        scope: "repo",
        key: "auth-guard",
        content: "旧的登录方案",
        tags: ["auth"],
        pinned: true,
        authorDriver: "human",
        createdAt: now,
        updatedAt: now,
      });
      const updated = ledger.upsertMemory({
        id: "mem_2_ignored_id",
        repoPath: repoA,
        scope: "repo",
        key: "auth-guard",
        content: "所有登录鉴权必须统一走 authGuard 中间件",
        tags: ["auth", "middleware"],
        authorDriver: "kovra-brain",
        createdAt: now,
        updatedAt: now + 100,
      });
      assert.equal(updated.id, first.id);
      assert.equal(updated.pinned, true);
      assert.equal(ledger.listMemory(repoA, 20).length, 1);

      // Stale unused cold memory vs fresh cold memory on same topic (Codex-style decay).
      ledger.upsertMemory({
        id: "mem_stale",
        repoPath: repoA,
        scope: "repo",
        key: "legacy-cache-note",
        content: "cache策略使用旧版 memoryStore 缓存实现",
        tags: ["cache"],
        pinned: false,
        usageCount: 0,
        lastUsedAt: oldTs,
        authorDriver: "human",
        createdAt: oldTs,
        updatedAt: oldTs,
      });
      ledger.upsertMemory({
        id: "mem_fresh",
        repoPath: repoA,
        scope: "repo",
        key: "modern-cache-note",
        content: "cache策略改用 LRU 缓存并限制上限",
        tags: ["cache"],
        pinned: false,
        usageCount: 4,
        lastUsedAt: now,
        authorDriver: "human",
        createdAt: now,
        updatedAt: now,
      });

      // Other repo memory should not leak into repo-scoped query.
      ledger.upsertMemory({
        id: "mem_other_repo",
        repoPath: repoB,
        scope: "repo",
        key: "repo-b-only",
        content: "repoB 专属部署脚本 deploy_b.sh",
        tags: [],
        pinned: false,
        authorDriver: "human",
        createdAt: now,
        updatedAt: now,
      });

      // Add a task, decision, dead-end, and cross-session conversation.
      ledger.createTask({
        id: "task_win01",
        repoPath: repoA,
        worktreePath: repoA,
        branchName: "kovra/win01",
        goal: "修复 Windows verifyCommand 执行失败问题",
        acceptanceCriteria: ["npm test passes on cmd.exe"],
        verifyCommand: "npm test",
        status: "READY_FOR_HUMAN",
        routingPolicy: { strategy: "priority", preferredOrder: ["codex"] },
        budget: { spentCostUsd: 0, spentTurns: 1 },
        createdAt: now,
        updatedAt: now,
      });
      ledger.addDecision({
        id: "dec_1",
        taskId: "task_win01",
        authorDriver: "codex",
        summary: "在 Windows cmd.exe 环境下统一使用 && 串联验证命令",
        createdAt: now,
      });
      ledger.addDeadEnd({
        id: "de_1",
        taskId: "task_win01",
        driver: "codex",
        approach: "使用分号拼接 npm install; npm test",
        reason: 'cmd.exe 把分号当成参数，报 Unknown command: "install;"',
        createdAt: now,
      });

      const sesA = ledger.createBrainSession({ id: "ses_alpha", title: "订单状态机讨论" });
      ledger.appendBrainMessage({
        id: "bm_1",
        sessionId: sesA.id,
        role: "user",
        content: "我们定一下订单状态机方案：待支付 -> 已支付 -> 已发货 -> 已完成，禁止跳过已支付直接发货。",
        createdAt: now,
      });
      ledger.appendBrainMessage({
        id: "bm_2",
        sessionId: sesA.id,
        role: "assistant",
        content: "好的，订单状态机采用显式枚举表 transitionMap 校验每次流转。",
        createdAt: now + 10,
      });

      // 1. Short 2-char Chinese query ("登录") hits via short-token fallback!
      const zh2Hits = ledger.recallMemory({ query: "登录", repoPath: repoA, scope: "repo" });
      assert.ok(zh2Hits.some((h) => h.refId === `memory:${first.id}`), "2-char CJK query should match");
      assert.equal(ledger.getMemory(first.id)?.usageCount, 1, "usageCount should increment on recall");

      // 2. 2-char Chinese query ("分号") + code symbol ("cmd.exe") hits dead-end & decision!
      const pitfallHits = ledger.recallMemory({ query: "Windows 分号 cmd.exe", repoPath: repoA });
      assert.ok(pitfallHits.some((h) => h.sourceType === "dead_end" && h.taskId === "task_win01"));
      assert.ok(pitfallHits.some((h) => h.sourceType === "decision" && h.taskId === "task_win01"));

      // 3. Cross-session conversation recall + Chain of Recall step 2 (getSessionExcerpt).
      const convHits = ledger.recallMemory({
        query: "订单状态机 transitionMap",
        types: ["conversation"],
      });
      assert.ok(convHits.length >= 1);
      assert.equal(convHits[0].sessionId, "ses_alpha");
      assert.ok(convHits[0].messageSeq && convHits[0].messageSeq > 0);
      const excerpt = ledger.getSessionExcerpt(convHits[0].sessionId!, convHits[0].messageSeq, 2);
      assert.equal(excerpt.session?.id, "ses_alpha");
      assert.equal(excerpt.messages.length, 2);

      // 4. Stale unused memory ranks below fresh used memory.
      const cacheHits = ledger.recallMemory({
        query: "cache 策略",
        repoPath: repoA,
        types: ["memory"],
        recordUsage: false,
      });
      assert.equal(cacheHits.length, 2);
      assert.equal(cacheHits[0].refId, "memory:mem_fresh");
      assert.equal(cacheHits[1].refId, "memory:mem_stale");

      // 5. Repo isolation when scope='repo'.
      const isolatedHits = ledger.recallMemory({ query: "deploy_b.sh", repoPath: repoA, scope: "repo" });
      assert.equal(isolatedHits.length, 0);

      // 6. Delete removes from both table and FTS5 index.
      assert.equal(ledger.deleteMemory("legacy-cache-note", repoA), true);
      const afterDel = ledger.recallMemory({ query: "memoryStore", repoPath: repoA, types: ["memory"] });
      assert.equal(afterDel.length, 0);

      // 7. Stats reflect all indexed layers.
      const stats = ledger.getMemoryStats(repoA);
      assert.equal(stats.pinnedMemories, 1);
      assert.equal(stats.totalMemories, 2);
      assert.equal(stats.decisions, 1);
      assert.equal(stats.deadEnds, 1);
      assert.equal(stats.tasks, 1);
      assert.ok(stats.conversations >= 2);
    } finally {
      ledger.close();
    }

    // 8. Re-open DB and verify persistence + rebuildRecallFts works seamlessly.
    const reopened = new LedgerStore(dbPath);
    try {
      reopened.rebuildRecallFts();
      const hits = reopened.recallMemory({ query: "authGuard", repoPath: repoA, recordUsage: false });
      assert.ok(hits.some((h) => h.title === "auth-guard"));
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SuperBrain injects only pinned hot memories + cold key index and supports Chain of Recall tools", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  const capturedSystemPrompts: string[] = [];
  let turnStep = 0;

  const mockCompleter: BrainChatCompleter = async ({ messages }) => {
    const sys = messages.find((m) => m.role === "system")?.content ?? "";
    capturedSystemPrompts.push(sys);
    turnStep += 1;

    if (turnStep === 1) {
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_recall_1",
              type: "function",
              function: {
                name: "recall_memory",
                arguments: JSON.stringify({ query: "状态机" }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      };
    }

    if (turnStep === 2) {
      const toolMsg = messages.at(-1)?.content ?? "{}";
      const parsed = JSON.parse(toolMsg) as { hits: Array<{ sessionId?: string; messageSeq?: number }> };
      const hit = parsed.hits.find((h) => h.sessionId);
      assert.ok(hit?.sessionId, "recall_memory should return conversation hit with sessionId");
      return {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_excerpt_2",
              type: "function",
              function: {
                name: "get_session_excerpt",
                arguments: JSON.stringify({
                  sessionId: hit.sessionId,
                  aroundSeq: hit.messageSeq,
                  radius: 2,
                }),
              },
            },
          ],
        },
        finishReason: "tool_calls",
      };
    }

    return {
      message: {
        role: "assistant",
        content: "已从历史会话召回：订单状态机使用 transitionMap。",
      },
      finishReason: "stop",
    };
  };

  const runtime = createKovraRuntime({
    repoPath: repoDir,
    dataDir,
    drivers: [new MockDriver({ id: "codex", displayName: "Mock Codex", handler: () => [{ type: "completed", summary: "ok" }] })],
    brainCompleter: mockCompleter,
  });

  try {
    const now = Date.now();
    // Seed 1 pinned hot memory and 2 unpinned cold memories.
    runtime.ledger.upsertMemory({
      id: "mem_pin",
      repoPath: repoDir,
      scope: "repo",
      key: "core-iron-law",
      content: "禁止引入重型依赖 lodash",
      tags: [],
      pinned: true,
      authorDriver: "human",
      createdAt: now,
      updatedAt: now,
    });
    runtime.ledger.upsertMemory({
      id: "mem_cold",
      repoPath: repoDir,
      scope: "repo",
      key: "cold-secret-detail",
      content: "COLD_BODY_ONLY_VISIBLE_VIA_RECALL_XYZ",
      tags: [],
      pinned: false,
      authorDriver: "human",
      createdAt: now,
      updatedAt: now,
    });

    // Seed another session with a discussion to be recalled from a brand-new session.
    const oldSession = runtime.ledger.createBrainSession({ title: "昨日方案会" });
    runtime.ledger.appendBrainMessage({
      id: "bm_old_1",
      sessionId: oldSession.id,
      role: "user",
      content: "订单状态机必须用 transitionMap 声明允许的流转边。",
      createdAt: now,
    });

    const newSession = runtime.brain.createSession({ title: "今天的新对话" });
    const res = await runtime.brain.chat("按昨天定好的状态机方案继续", { sessionId: newSession.id });
    assert.ok(res.reply.includes("transitionMap"));
    assert.equal(res.toolExecutions.length, 2);
    assert.equal(res.toolExecutions[0].tool, "recall_memory");
    assert.equal(res.toolExecutions[1].tool, "get_session_excerpt");

    // Verify hot/cold prompt discipline: pinned body present, cold body NOT dumped into system prompt, cold key indexed!
    const firstSys = capturedSystemPrompts[0];
    assert.ok(firstSys.includes("core-iron-law: 禁止引入重型依赖 lodash"));
    assert.ok(firstSys.includes("cold-secret-detail"));
    assert.ok(!firstSys.includes("COLD_BODY_ONLY_VISIBLE_VIA_RECALL_XYZ"));
  } finally {
    runtime.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("Daemon HTTP /memory CRUD and /memory/recall endpoints work end-to-end", async () => {
  const repoDir = createTempGitRepo();
  const dataDir = join(repoDir, ".kovra");
  const runtime = createKovraRuntime({
    repoPath: repoDir,
    dataDir,
    drivers: [new MockDriver({ id: "codex", displayName: "Mock Codex", handler: () => [{ type: "completed", summary: "ok" }] })],
  });
  const server = new KovraDaemonServer(runtime, { host: "127.0.0.1", port: 0 });
  const { url } = await server.start();

  try {
    // Create memory (unpinned)
    const createRes = await fetch(`${url}/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        key: "err-code-format",
        content: "接口错误码统一使用 ERR_XXX 格式",
        scope: "repo",
        pinned: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { entry: { id: string; pinned: boolean } };
    assert.equal(created.entry.pinned, false);

    // Pin via PATCH
    const patchRes = await fetch(`${url}/memory/${created.entry.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pinned: true }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { entry: { pinned: boolean } };
    assert.equal(patched.entry.pinned, true);

    // Recall via GET /memory/recall (recordUsage defaults false for UI search)
    const recallRes = await fetch(`${url}/memory/recall?q=${encodeURIComponent("ERR_XXX 错误码")}`);
    assert.equal(recallRes.status, 200);
    const recalled = (await recallRes.json()) as {
      hits: Array<{ title: string; sourceType: string }>;
      stats: { pinnedMemories: number };
    };
    assert.equal(recalled.stats.pinnedMemories, 1);
    assert.ok(recalled.hits.some((h) => h.title === "err-code-format" && h.sourceType === "memory"));

    // Delete via DELETE /memory/:id
    const delRes = await fetch(`${url}/memory/${created.entry.id}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);

    const listRes = await fetch(`${url}/memory`);
    const listed = (await listRes.json()) as { entries: unknown[] };
    assert.equal(listed.entries.length, 0);
  } finally {
    await server.stop();
    runtime.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});
