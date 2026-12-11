import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { ActionMode, TrackedSession, TriggerEvent, TriggerKind } from "./types.ts";

export type JobKind = "triggers" | "resume";

export interface TriggerDelivery {
  lastDeliveredAt: string;
  deliveries: number;
}

export interface PrJob {
  prKey: string;
  repo: string;
  prNumber: number;
  kind: JobKind;
  mode: ActionMode;
  triggers: TriggerEvent[];
  enqueuedAt: string;
  notBefore: string;
  deferReason: string | null;
}

interface JobRow {
  pr_key: string;
  repo: string;
  pr_number: number;
  kind: JobKind;
  mode: ActionMode;
  triggers_json: string;
  enqueued_at: string;
  not_before: string;
  defer_reason: string | null;
}

function rowToJob(row: JobRow): PrJob {
  return {
    prKey: row.pr_key,
    repo: row.repo,
    prNumber: row.pr_number,
    kind: row.kind,
    mode: row.mode,
    triggers: JSON.parse(row.triggers_json) as TriggerEvent[],
    enqueuedAt: row.enqueued_at,
    notBefore: row.not_before,
    deferReason: row.defer_reason,
  };
}

interface SessionRow {
  pr_key: string;
  repo: string;
  pr_number: number;
  pr_url: string;
  head_ref_name: string;
  base_ref_name: string;
  head_sha: string;
  mode: ActionMode;
  thread_id: string;
  thread_link: string | null;
  project_path: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  model_profile: string;
  environment: string;
  status: "active" | "cleaned_up" | "failed";
  created_at: string;
  updated_at: string;
  last_dispatched_at: string;
  cleaned_up_at: string | null;
}

function rowToSession(row: SessionRow): TrackedSession {
  return {
    prKey: row.pr_key,
    repo: row.repo,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    headRefName: row.head_ref_name,
    baseRefName: row.base_ref_name,
    headSha: row.head_sha,
    mode: row.mode,
    threadId: row.thread_id,
    threadLink: row.thread_link,
    projectPath: row.project_path,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    modelProfile: row.model_profile,
    environment: row.environment,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastDispatchedAt: row.last_dispatched_at,
    cleanedUpAt: row.cleaned_up_at,
  };
}

export class StateStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.run("PRAGMA journal_mode = WAL;");
    this.db.run("PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS pr_sessions (
        pr_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        pr_url TEXT NOT NULL,
        head_ref_name TEXT NOT NULL,
        base_ref_name TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        mode TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_link TEXT,
        project_path TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        model_profile TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_dispatched_at TEXT NOT NULL,
        cleaned_up_at TEXT
      );

      CREATE TABLE IF NOT EXISTS processed_triggers (
        pr_key TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        deliveries INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (pr_key, dedupe_key)
      );

      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        received_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pr_jobs (
        pr_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        kind TEXT NOT NULL,
        mode TEXT NOT NULL,
        triggers_json TEXT NOT NULL,
        enqueued_at TEXT NOT NULL,
        not_before TEXT NOT NULL,
        defer_reason TEXT
      );

      CREATE TABLE IF NOT EXISTS review_rerequests (
        rerequest_key TEXT PRIMARY KEY,
        pr_key TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pr_sessions_status ON pr_sessions(status);
      CREATE INDEX IF NOT EXISTS idx_processed_triggers_created ON processed_triggers(created_at);
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received ON webhook_deliveries(received_at);
    `);
    this.addColumnIfMissing("processed_triggers", "deliveries", "deliveries INTEGER NOT NULL DEFAULT 1");
    this.addColumnIfMissing("pr_sessions", "environment", `environment TEXT NOT NULL DEFAULT '${hostname().replaceAll("'", "")}'`);
  }

  private addColumnIfMissing(table: string, column: string, ddl: string): void {
    const cols = this.db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.run(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | null {
    const row = this.db
      .query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?")
      .get(key);
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.run(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [key, value],
    );
  }

  nextRoundRobinIndex(modulo: number): number {
    if (modulo <= 0) return 0;
    const current = Number.parseInt(this.getMeta("round_robin_index") ?? "0", 10);
    const idx = Number.isFinite(current) ? current % modulo : 0;
    this.setMeta("round_robin_index", String((idx + 1) % modulo));
    return idx;
  }

  recordDeliveryIfNew(deliveryId: string, eventType: string): boolean {
    const existing = this.db
      .query<{ delivery_id: string }, [string]>(
        "SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ?",
      )
      .get(deliveryId);
    if (existing) return false;

    this.db.run(
      "INSERT INTO webhook_deliveries (delivery_id, event_type, received_at) VALUES (?, ?, ?)",
      [deliveryId, eventType, new Date().toISOString()],
    );
    return true;
  }

  hasRerequestedReview(key: string): boolean {
    return Boolean(
      this.db
        .query<{ rerequest_key: string }, [string]>(
          "SELECT rerequest_key FROM review_rerequests WHERE rerequest_key = ?",
        )
        .get(key),
    );
  }

  markReviewRerequested(key: string, prKey: string): void {
    this.db.run(
      "INSERT OR IGNORE INTO review_rerequests (rerequest_key, pr_key, created_at) VALUES (?, ?, ?)",
      [key, prKey, new Date().toISOString()],
    );
  }

  getTriggerDelivery(prKey: string, dedupeKey: string): TriggerDelivery | null {
    const row = this.db
      .query<{ created_at: string; deliveries: number }, [string, string]>(
        "SELECT created_at, deliveries FROM processed_triggers WHERE pr_key = ? AND dedupe_key = ?",
      )
      .get(prKey, dedupeKey);
    return row ? { lastDeliveredAt: row.created_at, deliveries: row.deliveries } : null;
  }

  markTriggerProcessed(
    prKey: string,
    dedupeKey: string,
    kind: TriggerKind,
    source: "webhook" | "poll",
    failedAt?: string,
  ): number {
    const now = new Date();
    const failureTime = failedAt ? Date.parse(failedAt) : NaN;
    const deliveredAt = failureTime > now.getTime() ? new Date(failureTime) : now;
    return this.db.query<{ deliveries: number }, [string, string, string, string, string]>(
      `INSERT INTO processed_triggers (pr_key, dedupe_key, kind, source, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(pr_key, dedupe_key) DO UPDATE SET
         source = excluded.source,
         created_at = excluded.created_at,
         deliveries = processed_triggers.deliveries + 1
       RETURNING deliveries`,
    ).get(prKey, dedupeKey, kind, source, deliveredAt.toISOString())!.deliveries;
  }

  getSession(prKey: string): TrackedSession | null {
    const row = this.db
      .query<SessionRow, [string]>("SELECT * FROM pr_sessions WHERE pr_key = ?")
      .get(prKey);
    return row ? rowToSession(row) : null;
  }

  getActiveSession(prKey: string): TrackedSession | null {
    const row = this.db
      .query<SessionRow, [string]>(
        "SELECT * FROM pr_sessions WHERE pr_key = ? AND status = 'active'",
      )
      .get(prKey);
    return row ? rowToSession(row) : null;
  }

  listActiveSessions(): TrackedSession[] {
    const rows = this.db
      .query<SessionRow, []>(
        "SELECT * FROM pr_sessions WHERE status = 'active' ORDER BY updated_at DESC",
      )
      .all();
    return rows.map(rowToSession);
  }

  listAllSessions(limit = 100): TrackedSession[] {
    const rows = this.db
      .query<SessionRow, [number]>(
        "SELECT * FROM pr_sessions ORDER BY updated_at DESC LIMIT ?",
      )
      .all(limit);
    return rows.map(rowToSession);
  }

  countActiveSessions(): number {
    const row = this.db
      .query<{ c: number }, []>(
        "SELECT COUNT(*) as c FROM pr_sessions WHERE status = 'active'",
      )
      .get();
    return row?.c ?? 0;
  }

  upsertSession(session: TrackedSession): void {
    this.db.run(
      `INSERT INTO pr_sessions (
        pr_key, repo, pr_number, pr_url, head_ref_name, base_ref_name, head_sha,
        mode, thread_id, thread_link, project_path, worktree_path, worktree_branch,
        model_profile, environment, status, created_at, updated_at, last_dispatched_at, cleaned_up_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pr_key) DO UPDATE SET
        pr_url = excluded.pr_url,
        head_ref_name = excluded.head_ref_name,
        base_ref_name = excluded.base_ref_name,
        head_sha = excluded.head_sha,
        mode = excluded.mode,
        thread_id = excluded.thread_id,
        thread_link = excluded.thread_link,
        project_path = excluded.project_path,
        worktree_path = excluded.worktree_path,
        worktree_branch = excluded.worktree_branch,
        model_profile = excluded.model_profile,
        environment = excluded.environment,
        status = excluded.status,
        updated_at = excluded.updated_at,
        last_dispatched_at = excluded.last_dispatched_at,
        cleaned_up_at = excluded.cleaned_up_at`,
      [
        session.prKey,
        session.repo,
        session.prNumber,
        session.prUrl,
        session.headRefName,
        session.baseRefName,
        session.headSha,
        session.mode,
        session.threadId,
        session.threadLink,
        session.projectPath,
        session.worktreePath,
        session.worktreeBranch,
        session.modelProfile,
        session.environment,
        session.status,
        session.createdAt,
        session.updatedAt,
        session.lastDispatchedAt,
        session.cleanedUpAt,
      ],
    );
  }

  markSessionCleanedUp(prKey: string): void {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE pr_sessions
       SET status = 'cleaned_up', updated_at = ?, cleaned_up_at = ?
       WHERE pr_key = ?`,
      [now, now, prKey],
    );
  }

  markSessionFailed(prKey: string): void {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE pr_sessions SET status = 'failed', updated_at = ? WHERE pr_key = ?`,
      [now, prKey],
    );
  }

  upsertJob(job: {
    prKey: string;
    repo: string;
    prNumber: number;
    kind: JobKind;
    mode: ActionMode;
    triggers: TriggerEvent[];
  }): PrJob {
    const existing = this.getJob(job.prKey);
    const merged = existing ? [...existing.triggers] : [];
    for (const t of job.triggers) {
      if (!merged.some((m) => m.dedupeKey === t.dedupeKey)) merged.push(t);
    }
    const kind: JobKind = merged.length > 0 ? "triggers" : job.kind;
    const mode: ActionMode =
      job.mode === "full-send" || existing?.mode === "full-send" ? "full-send" : "full-stop";
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO pr_jobs (pr_key, repo, pr_number, kind, mode, triggers_json, enqueued_at, not_before, defer_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(pr_key) DO UPDATE SET
         kind = excluded.kind,
         mode = excluded.mode,
         triggers_json = excluded.triggers_json`,
      [job.prKey, job.repo, job.prNumber, kind, mode, JSON.stringify(merged), now, now],
    );
    return this.getJob(job.prKey)!;
  }

  getJob(prKey: string): PrJob | null {
    const row = this.db
      .query<JobRow, [string]>("SELECT * FROM pr_jobs WHERE pr_key = ?")
      .get(prKey);
    return row ? rowToJob(row) : null;
  }

  listJobs(): PrJob[] {
    return this.db
      .query<JobRow, []>(
        "SELECT * FROM pr_jobs ORDER BY CASE mode WHEN 'full-send' THEN 0 ELSE 1 END, enqueued_at",
      )
      .all()
      .map(rowToJob);
  }

  listReadyJobs(nowIso: string): PrJob[] {
    return this.listJobs().filter((j) => j.notBefore <= nowIso);
  }

  deferJob(prKey: string, notBefore: string, reason: string): void {
    this.db.run("UPDATE pr_jobs SET not_before = ?, defer_reason = ? WHERE pr_key = ?", [
      notBefore,
      reason,
      prKey,
    ]);
  }

  deleteJob(prKey: string): void {
    this.db.run("DELETE FROM pr_jobs WHERE pr_key = ?", [prKey]);
  }

  removeJobTriggers(prKey: string, dedupeKeys: ReadonlySet<string>): void {
    const existing = this.getJob(prKey);
    if (!existing) return;
    const remaining = existing.triggers.filter((t) => !dedupeKeys.has(t.dedupeKey));
    if (remaining.length === 0) {
      this.deleteJob(prKey);
      return;
    }
    const mode: ActionMode = remaining.some((t) => t.mode === "full-send")
      ? "full-send"
      : "full-stop";
    this.db.run("UPDATE pr_jobs SET mode = ?, triggers_json = ? WHERE pr_key = ?", [
      mode,
      JSON.stringify(remaining),
      prKey,
    ]);
  }

  pruneOldRecords(maxAgeDays = 30, deliveryMaxAgeDays = 3): void {
    const triggerCutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    const deliveryCutoff = new Date(
      Date.now() - Math.min(maxAgeDays, deliveryMaxAgeDays) * 86_400_000,
    ).toISOString();
    this.db.run("DELETE FROM webhook_deliveries WHERE received_at < ?", [deliveryCutoff]);
    this.db.run("DELETE FROM processed_triggers WHERE created_at < ?", [triggerCutoff]);
    this.db.run("DELETE FROM review_rerequests WHERE created_at < ?", [triggerCutoff]);
    this.db.run("PRAGMA wal_checkpoint(PASSIVE);");
  }
}
