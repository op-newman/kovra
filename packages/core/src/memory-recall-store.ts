import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  BrainMessageRow,
  DeadEndRow,
  DecisionRow,
  MemoryRow,
  RecallFtsRow,
} from "./ledger-schema.ts";
import type {
  BrainMessageRecord,
  BrainSessionRecord,
  DeadEndEntry,
  MemoryEntry,
  MemoryStats,
  ProjectRecord,
  RecallHit,
  RecallSearchOptions,
  RecallSourceType,
  TaskDecision,
} from "./types.ts";

export interface MemoryRecallStoreHost {
  getBrainMeta<T>(key: string): T | undefined;
  setBrainMeta(key: string, value: unknown): void;
  getProject(id: string): ProjectRecord | undefined;
  listBrainSessions(limit?: number): BrainSessionRecord[];
}

/**
 * Memory 2.0 + Unified SQLite FTS5 Recall Engine (trigram + short-token LIKE fallback,
 * hot/cold pinned separation, and Codex-style usage telemetry & staleness decay).
 */
export class MemoryRecallStore {
  private readonly db: DatabaseSync;
  private readonly host: MemoryRecallStoreHost;

  constructor(db: DatabaseSync, host: MemoryRecallStoreHost) {
    this.db = db;
    this.host = host;
  }

  ensureRecallFts(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS recall_fts USING fts5(
        ref_id UNINDEXED,
        source_type UNINDEXED,
        repo_path UNINDEXED,
        scope UNINDEXED,
        task_id UNINDEXED,
        session_id UNINDEXED,
        message_seq UNINDEXED,
        created_at UNINDEXED,
        updated_at UNINDEXED,
        title,
        body,
        tokenize='trigram'
      );
    `);

    const version = this.host.getBrainMeta<number>("recall_fts_version");
    const ftsCount = Number(
      (this.db.prepare("SELECT COUNT(*) AS c FROM recall_fts").get() as { c: number } | undefined)?.c ?? 0,
    );
    const hasSourceData =
      Number((this.db.prepare("SELECT COUNT(*) AS c FROM memory").get() as { c: number } | undefined)?.c ?? 0) > 0 ||
      Number((this.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number } | undefined)?.c ?? 0) > 0 ||
      Number((this.db.prepare("SELECT COUNT(*) AS c FROM decisions").get() as { c: number } | undefined)?.c ?? 0) > 0 ||
      Number((this.db.prepare("SELECT COUNT(*) AS c FROM dead_ends").get() as { c: number } | undefined)?.c ?? 0) > 0;

    if (version !== 1 || (ftsCount === 0 && hasSourceData)) {
      this.rebuildRecallFts();
      this.host.setBrainMeta("recall_fts_version", 1);
    }
  }

  upsertMemory(entry: MemoryEntry): MemoryEntry {
    const existingById = this.db
      .prepare("SELECT * FROM memory WHERE id = ?")
      .get(entry.id) as MemoryRow | undefined;
    const existingByKey = existingById
      ? existingById
      : this.findMemoryRowByKey(entry.key, entry.scope, entry.repoPath);

    if (existingByKey) {
      const nextPinned = entry.pinned !== undefined ? (entry.pinned ? 1 : 0) : (existingByKey.pinned ?? 0);
      const nextUsage = entry.usageCount !== undefined ? entry.usageCount : (existingByKey.usage_count ?? 0);
      const nextLastUsed = entry.lastUsedAt !== undefined ? entry.lastUsedAt : (existingByKey.last_used_at ?? null);
      this.db
        .prepare(`
          UPDATE memory
          SET content = ?, tags_json = ?, author_driver = ?, pinned = ?, usage_count = ?, last_used_at = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          entry.content,
          JSON.stringify(entry.tags ?? []),
          entry.authorDriver,
          nextPinned,
          nextUsage,
          nextLastUsed,
          entry.updatedAt,
          existingByKey.id,
        );
      const saved = this.getMemory(existingByKey.id)!;
      this.syncMemory(saved);
      return saved;
    }

    const pinnedInt = entry.pinned ? 1 : 0;
    const usageCount = entry.usageCount ?? 0;
    this.db
      .prepare(`
        INSERT INTO memory (
          id, repo_path, scope, key, content, tags_json, author_driver,
          pinned, usage_count, last_used_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.repoPath,
        entry.scope,
        entry.key,
        entry.content,
        JSON.stringify(entry.tags ?? []),
        entry.authorDriver,
        pinnedInt,
        usageCount,
        entry.lastUsedAt ?? null,
        entry.createdAt,
        entry.updatedAt,
      );
    const saved = this.getMemory(entry.id)!;
    this.syncMemory(saved);
    return saved;
  }

  getMemory(idOrKey: string, repoPath?: string): MemoryEntry | undefined {
    const byId = this.db
      .prepare("SELECT * FROM memory WHERE id = ?")
      .get(idOrKey) as MemoryRow | undefined;
    if (byId) return this.hydrateMemory(byId);
    if (repoPath) {
      const byRepoKey = this.findMemoryRowByKey(idOrKey, "repo", repoPath);
      if (byRepoKey) return this.hydrateMemory(byRepoKey);
    }
    const byGlobalKey = this.findMemoryRowByKey(idOrKey, "global", repoPath ?? "");
    if (byGlobalKey) return this.hydrateMemory(byGlobalKey);
    const anyKey = this.db
      .prepare("SELECT * FROM memory WHERE key = ? ORDER BY updated_at DESC LIMIT 1")
      .get(idOrKey) as MemoryRow | undefined;
    return anyKey ? this.hydrateMemory(anyKey) : undefined;
  }

  updateMemory(
    id: string,
    patch: { key?: string; content?: string; scope?: "repo" | "global"; tags?: string[]; pinned?: boolean },
  ): MemoryEntry | undefined {
    const existing = this.getMemory(id);
    if (!existing) return undefined;
    const nextKey = patch.key !== undefined && patch.key.trim() ? patch.key.trim() : existing.key;
    const nextContent = patch.content !== undefined ? patch.content : existing.content;
    const nextScope = patch.scope ?? existing.scope;
    const nextTags = patch.tags ?? existing.tags;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : Boolean(existing.pinned);
    const now = Date.now();
    this.db
      .prepare(`
        UPDATE memory
        SET key = ?, content = ?, scope = ?, tags_json = ?, pinned = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(nextKey, nextContent, nextScope, JSON.stringify(nextTags), nextPinned ? 1 : 0, now, existing.id);
    const updated = this.getMemory(existing.id)!;
    this.syncMemory(updated);
    return updated;
  }

  deleteMemory(idOrKey: string, repoPath?: string): boolean {
    const target = this.getMemory(idOrKey, repoPath);
    if (!target) return false;
    this.db.prepare("DELETE FROM memory WHERE id = ?").run(target.id);
    this.deleteRef(`memory:${target.id}`);
    return true;
  }

  touchMemoryUsage(ids: string[], now = Date.now()): void {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return;
    const stmt = this.db.prepare(`
      UPDATE memory
      SET usage_count = COALESCE(usage_count, 0) + 1, last_used_at = ?
      WHERE id = ?
    `);
    for (const id of unique) {
      stmt.run(now, id);
    }
  }

  listMemory(
    repoPath: string,
    limit = 20,
    options: { pinnedOnly?: boolean; includeAllRepos?: boolean } = {},
  ): MemoryEntry[] {
    const pinnedClause = options.pinnedOnly ? "AND COALESCE(pinned, 0) = 1" : "";
    let rows: MemoryRow[];
    if (options.includeAllRepos) {
      rows = this.db
        .prepare(`
          SELECT * FROM memory
          WHERE 1 = 1 ${pinnedClause}
          ORDER BY COALESCE(pinned, 0) DESC, COALESCE(usage_count, 0) DESC, updated_at DESC
          LIMIT ?
        `)
        .all(limit) as unknown as MemoryRow[];
    } else {
      const repoWhere =
        process.platform === "win32"
          ? "(LOWER(repo_path) = LOWER(?) OR scope = 'global')"
          : "(repo_path = ? OR scope = 'global')";
      rows = this.db
        .prepare(`
          SELECT * FROM memory
          WHERE ${repoWhere} ${pinnedClause}
          ORDER BY COALESCE(pinned, 0) DESC, COALESCE(usage_count, 0) DESC, updated_at DESC
          LIMIT ?
        `)
        .all(repoPath, limit) as unknown as MemoryRow[];
    }
    return rows.map((row) => this.hydrateMemory(row));
  }

  getMemoryStats(repoPath?: string): MemoryStats {
    const countOf = (sql: string, ...params: Array<string | number>): number => {
      const row = this.db.prepare(sql).get(...params) as { c: number } | undefined;
      return Number(row?.c ?? 0);
    };
    const repoFilter = repoPath
      ? process.platform === "win32"
        ? "(LOWER(repo_path) = LOWER(?) OR scope = 'global')"
        : "(repo_path = ? OR scope = 'global')"
      : "1 = 1";
    const memParams = repoPath ? [repoPath] : [];
    return {
      totalMemories: countOf(`SELECT COUNT(*) AS c FROM memory WHERE ${repoFilter}`, ...memParams),
      pinnedMemories: countOf(
        `SELECT COUNT(*) AS c FROM memory WHERE ${repoFilter} AND COALESCE(pinned, 0) = 1`,
        ...memParams,
      ),
      decisions: countOf("SELECT COUNT(*) AS c FROM decisions"),
      deadEnds: countOf("SELECT COUNT(*) AS c FROM dead_ends"),
      tasks: countOf("SELECT COUNT(*) AS c FROM tasks"),
      conversations: countOf(
        "SELECT COUNT(*) AS c FROM recall_fts WHERE source_type = 'conversation'",
      ),
    };
  }

  recallMemory(options: RecallSearchOptions): RecallHit[] {
    const query = (options.query ?? "").trim();
    const limit = Math.max(1, Math.min(30, Math.floor(options.limit ?? 8)));
    if (!query) return [];

    const allowedTypes = new Set<RecallSourceType>(
      options.types && options.types.length > 0
        ? options.types
        : ["memory", "decision", "dead_end", "task", "conversation"],
    );
    const scope = options.scope ?? "all";
    const repoPath = options.repoPath?.trim() || undefined;
    const maxUnusedDays = options.maxUnusedDays ?? 180;
    const tokens = extractRecallTokens(query);
    if (tokens.length === 0) return [];

    const candidates = new Map<string, { row: RecallFtsRow; bm25Score: number }>();
    const ftsTokens = tokens.filter((t) => t.length >= 3);
    const shortTokens = tokens.filter((t) => t.length < 3);

    if (ftsTokens.length > 0) {
      const matchExpr = ftsTokens
        .slice(0, 10)
        .map((t) => `"${t.replace(/"/g, '""')}"`)
        .join(" OR ");
      try {
        const rows = this.db
          .prepare(`
            SELECT ref_id, source_type, repo_path, scope, task_id, session_id, message_seq,
                   created_at, updated_at, title, body, bm25(recall_fts, 2.0, 1.0) AS bm25_score
            FROM recall_fts
            WHERE recall_fts MATCH ?
            ORDER BY bm25_score ASC
            LIMIT 80
          `)
          .all(matchExpr) as unknown as RecallFtsRow[];
        for (const row of rows) {
          candidates.set(row.ref_id, { row, bm25Score: Number(row.bm25_score ?? 0) });
        }
      } catch {
        // Malformed FTS5 query falls through safely to LIKE fallback below.
      }
    }

    const likeTokens = shortTokens.length > 0 ? shortTokens : candidates.size === 0 ? tokens.slice(0, 4) : [];
    if (likeTokens.length > 0) {
      const clauses = likeTokens
        .slice(0, 8)
        .map(() => "(LOWER(title) LIKE LOWER(?) OR LOWER(body) LIKE LOWER(?))");
      const params: string[] = [];
      for (const tok of likeTokens.slice(0, 8)) {
        const pat = `%${tok}%`;
        params.push(pat, pat);
      }
      const rows = this.db
        .prepare(`
          SELECT ref_id, source_type, repo_path, scope, task_id, session_id, message_seq,
                 created_at, updated_at, title, body
          FROM recall_fts
          WHERE ${clauses.join(" OR ")}
          LIMIT 80
        `)
        .all(...params) as unknown as RecallFtsRow[];
      for (const row of rows) {
        if (!candidates.has(row.ref_id)) {
          candidates.set(row.ref_id, { row, bm25Score: 0 });
        }
      }
    }

    if (candidates.size === 0) return [];

    const memoryMetaById = new Map<string, { pinned: boolean; usageCount: number; lastUsedAt?: number }>();
    const memIds = [...candidates.values()]
      .filter((c) => c.row.source_type === "memory")
      .map((c) => c.row.ref_id.replace(/^memory:/, ""));
    if (memIds.length > 0) {
      const placeholders = memIds.map(() => "?").join(",");
      const metaRows = this.db
        .prepare(`SELECT id, pinned, usage_count, last_used_at FROM memory WHERE id IN (${placeholders})`)
        .all(...memIds) as unknown as Array<{
        id: string;
        pinned: number | null;
        usage_count: number | null;
        last_used_at: number | null;
      }>;
      for (const m of metaRows) {
        memoryMetaById.set(m.id, {
          pinned: Boolean(m.pinned),
          usageCount: Number(m.usage_count ?? 0),
          lastUsedAt: m.last_used_at ?? undefined,
        });
      }
    }

    const now = Date.now();
    const maxUnusedMs = Math.max(1, maxUnusedDays) * 86_400_000;
    const typeWeights: Record<RecallSourceType, number> = {
      memory: 1.4,
      dead_end: 1.35,
      decision: 1.25,
      task: 1.0,
      conversation: 0.85,
    };

    const scored: RecallHit[] = [];
    for (const { row, bm25Score } of candidates.values()) {
      const sourceType = row.source_type as RecallSourceType;
      if (!allowedTypes.has(sourceType)) continue;

      const rowScope = (row.scope || "repo") as "repo" | "global";
      const rowRepo = row.repo_path || undefined;
      if (scope === "global" && rowScope !== "global") continue;
      if (scope === "repo" && repoPath && rowScope !== "global" && rowRepo && !sameRepoPath(rowRepo, repoPath)) {
        continue;
      }

      const combinedLower = `${row.title}\n${row.body}`.toLowerCase();
      let matchedTokens = 0;
      let titleMatches = 0;
      const titleLower = row.title.toLowerCase();
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (combinedLower.includes(lower)) {
          matchedTokens += 1;
          if (titleLower.includes(lower)) titleMatches += 1;
        }
      }
      if (matchedTokens === 0) continue;

      const coverageScore = (matchedTokens / tokens.length) * 3.0 + titleMatches * 0.6;
      const ftsBoost = bm25Score < 0 ? Math.min(2.0, Math.log1p(Math.abs(bm25Score)) * 0.5) : 0;
      let repoBoost = 0;
      if (repoPath && rowRepo && sameRepoPath(rowRepo, repoPath)) repoBoost = 1.2;
      else if (rowScope === "global") repoBoost = 0.4;

      const updatedAt = Number(row.updated_at) || Number(row.created_at) || now;
      const ageDays = Math.max(0, (now - updatedAt) / 86_400_000);
      const recencyBoost = Math.max(0, 0.8 - Math.log1p(ageDays) * 0.18);

      let pinned: boolean | undefined;
      let usageCount: number | undefined;
      let telemetryBoost = 0;
      if (sourceType === "memory") {
        const memId = row.ref_id.replace(/^memory:/, "");
        const meta = memoryMetaById.get(memId);
        if (meta) {
          pinned = meta.pinned;
          usageCount = meta.usageCount;
          if (meta.pinned) telemetryBoost += 0.9;
          telemetryBoost += Math.min(1.4, Math.log1p(meta.usageCount) * 0.45);
          const lastActivity = meta.lastUsedAt ?? updatedAt;
          if (!meta.pinned && now - lastActivity > maxUnusedMs) {
            telemetryBoost -= 2.0;
          }
        }
      }

      const score = Number(
        (coverageScore + ftsBoost + repoBoost + recencyBoost + typeWeights[sourceType] + telemetryBoost).toFixed(3),
      );

      scored.push({
        refId: row.ref_id,
        sourceType,
        title: row.title,
        snippet: buildRecallSnippet(row.body, tokens, 180),
        repoPath: rowRepo,
        scope: rowScope,
        taskId: row.task_id || undefined,
        sessionId: row.session_id || undefined,
        messageSeq: Number(row.message_seq) > 0 ? Number(row.message_seq) : undefined,
        pinned,
        usageCount,
        createdAt: Number(row.created_at) || updatedAt,
        updatedAt,
        score,
      });
    }

    scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const hits = scored.slice(0, limit);

    if (options.recordUsage !== false) {
      const hitMemoryIds = hits
        .filter((h) => h.sourceType === "memory")
        .map((h) => h.refId.replace(/^memory:/, ""));
      this.touchMemoryUsage(hitMemoryIds, now);
      for (const hit of hits) {
        if (hit.sourceType === "memory") {
          hit.usageCount = (hit.usageCount ?? 0) + 1;
        }
      }
    }

    return hits;
  }

  rebuildRecallFts(): void {
    this.db.exec("DELETE FROM recall_fts;");
    const memories = this.db.prepare("SELECT * FROM memory").all() as unknown as MemoryRow[];
    for (const row of memories) {
      this.syncMemory(this.hydrateMemory(row));
    }

    const tasks = this.db.prepare("SELECT id FROM tasks").all() as unknown as Array<{ id: string }>;
    for (const t of tasks) {
      this.syncTask(t.id);
    }

    const decisions = this.db.prepare("SELECT * FROM decisions").all() as unknown as DecisionRow[];
    for (const d of decisions) {
      this.syncDecision({
        id: d.id,
        taskId: d.task_id,
        runId: d.run_id ?? undefined,
        authorDriver: d.author_driver,
        summary: d.summary,
        createdAt: d.created_at,
      });
    }

    const deadEnds = this.db.prepare("SELECT * FROM dead_ends").all() as unknown as DeadEndRow[];
    for (const de of deadEnds) {
      this.syncDeadEnd({
        id: de.id,
        taskId: de.task_id,
        runId: de.run_id ?? undefined,
        driver: de.driver,
        approach: de.approach,
        reason: de.reason,
        createdAt: de.created_at,
      });
    }

    const sessions = new Map<string, BrainSessionRecord>();
    for (const s of this.host.listBrainSessions(200)) sessions.set(s.id, s);
    const msgs = this.db
      .prepare("SELECT * FROM brain_messages WHERE role IN ('user', 'assistant') ORDER BY seq ASC")
      .all() as unknown as BrainMessageRow[];
    for (const m of msgs) {
      const sid = m.session_id ?? "default";
      const session = sessions.get(sid);
      this.syncBrainMessage(
        {
          id: m.id,
          sessionId: sid,
          role: m.role as BrainMessageRecord["role"],
          content: m.content,
          createdAt: m.created_at,
        },
        session,
        m.seq,
      );
    }
  }

  syncMemory(entry: MemoryEntry): void {
    const body = entry.tags.length > 0 ? `${entry.content}\ntags: ${entry.tags.join(", ")}` : entry.content;
    this.upsertFtsRow({
      refId: `memory:${entry.id}`,
      sourceType: "memory",
      repoPath: entry.repoPath,
      scope: entry.scope,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      title: entry.key,
      body,
    });
  }

  syncTask(taskId: string): void {
    const taskRow = this.db
      .prepare("SELECT id, repo_path, goal, acceptance_criteria_json, verify_command, status, created_at, updated_at FROM tasks WHERE id = ?")
      .get(taskId) as
      | {
          id: string;
          repo_path: string;
          goal: string;
          acceptance_criteria_json: string;
          verify_command: string | null;
          status: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!taskRow) return;
    const runs = this.db
      .prepare("SELECT driver_id, role, status, summary, error_message FROM runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 3")
      .all(taskId) as unknown as Array<{
      driver_id: string;
      role: string;
      status: string;
      summary: string | null;
      error_message: string | null;
    }>;
    const criteria = (JSON.parse(taskRow.acceptance_criteria_json || "[]") as string[]).join("; ");
    const runText = runs
      .map((r) => [r.driver_id, r.status, r.summary?.slice(0, 600), r.error_message?.slice(0, 400)].filter(Boolean).join(" "))
      .join("\n");
    const body = [
      taskRow.goal,
      `status=${taskRow.status}`,
      criteria ? `criteria: ${criteria}` : "",
      taskRow.verify_command ? `verify: ${taskRow.verify_command}` : "",
      runText,
    ]
      .filter(Boolean)
      .join("\n");
    const shortGoal = taskRow.goal.length > 96 ? `${taskRow.goal.slice(0, 95)}…` : taskRow.goal;
    this.upsertFtsRow({
      refId: `task:${taskRow.id}`,
      sourceType: "task",
      repoPath: taskRow.repo_path,
      scope: "repo",
      taskId: taskRow.id,
      createdAt: taskRow.created_at,
      updatedAt: taskRow.updated_at,
      title: `${taskRow.id}: ${shortGoal}`,
      body: body || taskRow.goal,
    });
  }

  syncDecision(decision: TaskDecision): void {
    const taskRow = this.db
      .prepare("SELECT repo_path, goal FROM tasks WHERE id = ?")
      .get(decision.taskId) as { repo_path: string; goal: string } | undefined;
    this.upsertFtsRow({
      refId: `decision:${decision.id}`,
      sourceType: "decision",
      repoPath: taskRow?.repo_path ?? "",
      scope: "repo",
      taskId: decision.taskId,
      createdAt: decision.createdAt,
      updatedAt: decision.createdAt,
      title: `Decision (${decision.taskId}): ${taskRow?.goal?.slice(0, 80) ?? decision.authorDriver}`,
      body: decision.summary,
    });
  }

  syncDeadEnd(deadEnd: DeadEndEntry): void {
    const taskRow = this.db
      .prepare("SELECT repo_path FROM tasks WHERE id = ?")
      .get(deadEnd.taskId) as { repo_path: string } | undefined;
    this.upsertFtsRow({
      refId: `dead_end:${deadEnd.id}`,
      sourceType: "dead_end",
      repoPath: taskRow?.repo_path ?? "",
      scope: "repo",
      taskId: deadEnd.taskId,
      createdAt: deadEnd.createdAt,
      updatedAt: deadEnd.createdAt,
      title: `Dead-end (${deadEnd.taskId}): ${deadEnd.approach}`,
      body: `${deadEnd.approach} — ${deadEnd.reason}`,
    });
  }

  syncBrainMessage(
    msg: BrainMessageRecord,
    session: BrainSessionRecord | undefined,
    seq: number,
  ): void {
    if (msg.role !== "user" && msg.role !== "assistant") return;
    const text = (msg.content ?? "").trim();
    if (text.length < 14) return;
    const project = session?.projectScopeId ? this.host.getProject(session.projectScopeId) : undefined;
    this.upsertFtsRow({
      refId: `msg:${msg.id}`,
      sourceType: "conversation",
      repoPath: project?.repoPath ?? "",
      scope: project ? "repo" : "global",
      sessionId: msg.sessionId ?? "default",
      messageSeq: seq,
      createdAt: msg.createdAt,
      updatedAt: msg.createdAt,
      title: `${session?.title ?? "对话"} (${msg.role})`,
      body: text,
    });
  }

  deleteBySession(sessionId: string): void {
    this.db
      .prepare("DELETE FROM recall_fts WHERE source_type = 'conversation' AND session_id = ?")
      .run(sessionId);
  }

  clearConversations(): void {
    this.db.prepare("DELETE FROM recall_fts WHERE source_type = 'conversation'").run();
  }

  private findMemoryRowByKey(key: string, scope: string, repoPath: string): MemoryRow | undefined {
    if (scope === "global") {
      return this.db
        .prepare("SELECT * FROM memory WHERE scope = 'global' AND key = ? LIMIT 1")
        .get(key) as MemoryRow | undefined;
    }
    const query =
      process.platform === "win32"
        ? "SELECT * FROM memory WHERE scope = ? AND key = ? AND LOWER(repo_path) = LOWER(?) LIMIT 1"
        : "SELECT * FROM memory WHERE scope = ? AND key = ? AND repo_path = ? LIMIT 1";
    return this.db.prepare(query).get(scope, key, repoPath) as MemoryRow | undefined;
  }

  private hydrateMemory(row: MemoryRow): MemoryEntry {
    return {
      id: row.id,
      repoPath: row.repo_path,
      scope: row.scope as MemoryEntry["scope"],
      key: row.key,
      content: row.content,
      tags: JSON.parse(row.tags_json || "[]") as string[],
      authorDriver: row.author_driver,
      pinned: Boolean(row.pinned),
      usageCount: Number(row.usage_count ?? 0),
      lastUsedAt: row.last_used_at ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private upsertFtsRow(row: {
    refId: string;
    sourceType: RecallSourceType;
    repoPath?: string;
    scope?: "repo" | "global";
    taskId?: string;
    sessionId?: string;
    messageSeq?: number;
    createdAt: number;
    updatedAt: number;
    title: string;
    body: string;
  }): void {
    this.db.prepare("DELETE FROM recall_fts WHERE ref_id = ?").run(row.refId);
    this.db
      .prepare(`
        INSERT INTO recall_fts (
          ref_id, source_type, repo_path, scope, task_id, session_id, message_seq,
          created_at, updated_at, title, body
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        row.refId,
        row.sourceType,
        row.repoPath ?? "",
        row.scope ?? "repo",
        row.taskId ?? "",
        row.sessionId ?? "",
        row.messageSeq ?? 0,
        row.createdAt,
        row.updatedAt,
        row.title.slice(0, 300),
        row.body.slice(0, 4000),
      );
  }

  private deleteRef(refId: string): void {
    this.db.prepare("DELETE FROM recall_fts WHERE ref_id = ?").run(refId);
  }
}

const ZH_STOP_RE =
  /(?:之前|上次|以前|那个|这个|我们|你们|帮我|请问|一下|怎么|什么|为什么|有没有|记得|关于|可以|需要|然后|还是|已经|不要|不是|里的|中的|的|了|在|是|和|与|或|把|给|用|吗|呢|啊|吧)/g;

function sameRepoPath(a: string, b: string): boolean {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function extractRecallTokens(query: string): string[] {
  const cleaned = query.trim();
  if (!cleaned) return [];
  const tokens: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    const t = tok.trim();
    if (t.length < 2) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(t);
  };

  for (const m of cleaned.matchAll(/[A-Za-z0-9_./:-]{2,}/g)) {
    const raw = m[0].replace(/^[./:-]+|[./:-]+$/g, "");
    if (raw.length >= 2) add(raw);
  }

  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    if (run.length <= 4) {
      add(run);
    }
    const stripped = run.replace(ZH_STOP_RE, " ").trim();
    const parts = stripped.split(/\s+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      if (part.length <= 4) {
        add(part);
      } else {
        add(part);
        for (let i = 0; i <= part.length - 2 && tokens.length < 16; i += 2) {
          add(part.slice(i, i + 2));
        }
      }
    }
    if (parts.length === 0 && run.length >= 2) {
      add(run.slice(0, 4));
    }
  }

  return tokens.slice(0, 14);
}

function buildRecallSnippet(body: string, tokens: string[], maxChars = 180): string {
  const flat = body.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  const lower = flat.toLowerCase();
  let bestIdx = -1;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok.toLowerCase());
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }
  if (bestIdx === -1 || bestIdx < Math.floor(maxChars * 0.4)) {
    return `${flat.slice(0, maxChars - 1)}…`;
  }
  const start = Math.max(0, bestIdx - Math.floor(maxChars * 0.35));
  const slice = flat.slice(start, start + maxChars - 2);
  return `${start > 0 ? "…" : ""}${slice}${start + slice.length < flat.length ? "…" : ""}`;
}
