// SQLite store mirroring docs/mention-bot-design.md §2 "Minimal data model".
// One database; every lookup is scoped. Uses built-in node:sqlite.

import { DatabaseSync } from "node:sqlite";
import type {
  Audience,
  Checkpoint,
  CheckpointState,
  Job,
  Memory,
  Post,
  PostStatus,
  ReferenceEdge,
  RequestBoundary,
  RunRecord,
  Schedule,
  ScheduleRun,
  Skill,
} from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  scope      TEXT NOT NULL,
  post_id    TEXT NOT NULL,
  root_id    TEXT,
  parent_id  TEXT,
  author_id  TEXT NOT NULL,
  revision   INTEGER NOT NULL,
  audience   TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  body       TEXT NOT NULL,
  PRIMARY KEY (scope, post_id)
);
CREATE INDEX IF NOT EXISTS idx_posts_parent ON posts(scope, parent_id);
CREATE INDEX IF NOT EXISTS idx_posts_root   ON posts(scope, root_id);

CREATE TABLE IF NOT EXISTS ref_edges (
  scope           TEXT NOT NULL,
  source_id       TEXT NOT NULL,
  kind            TEXT NOT NULL,
  target_id       TEXT NOT NULL,
  source_revision INTEGER NOT NULL,
  PRIMARY KEY (scope, source_id, kind, target_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  bot              TEXT NOT NULL,
  scope            TEXT NOT NULL,
  trigger_id       TEXT NOT NULL,
  trigger_revision INTEGER NOT NULL,
  target_id        TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  platform         TEXT NOT NULL,
  parent_id        TEXT,
  quote_ids        TEXT NOT NULL,
  requester        TEXT NOT NULL,
  audience         TEXT NOT NULL,
  status           TEXT NOT NULL,
  lease_until      TEXT,
  draft            TEXT,
  external_reply_id TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (bot, scope, trigger_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  job_bot        TEXT NOT NULL,
  job_scope      TEXT NOT NULL,
  job_trigger    TEXT NOT NULL,
  attempt        INTEGER NOT NULL,
  prompt_version TEXT NOT NULL,
  selected       TEXT NOT NULL,
  exclusions     TEXT NOT NULL,
  checkpoint_id  INTEGER,
  tool_refs      TEXT NOT NULL,
  tokens_in      INTEGER,
  tokens_out     INTEGER,
  latency_ms     INTEGER,
  outcome        TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  scope           TEXT NOT NULL,
  bot             TEXT NOT NULL,
  through_post_id TEXT NOT NULL,
  policy_version  TEXT NOT NULL,
  source_digest   TEXT NOT NULL,
  state           TEXT NOT NULL,
  status          TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  UNIQUE (scope, bot, through_post_id, policy_version, source_digest)
);

CREATE TABLE IF NOT EXISTS checkpoint_sources (
  checkpoint_id INTEGER NOT NULL REFERENCES checkpoints(id),
  post_id       TEXT NOT NULL,
  revision      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cp_sources_post ON checkpoint_sources(post_id);

-- subject '' is bot-wide knowledge (NULL would defeat the UNIQUE constraint).
CREATE TABLE IF NOT EXISTS memories (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  scope           TEXT NOT NULL,
  bot             TEXT NOT NULL,
  subject         TEXT NOT NULL,
  body            TEXT NOT NULL,
  until           TEXT,
  source_post_id  TEXT,
  source_revision INTEGER,
  UNIQUE (scope, bot, subject, body)
);

CREATE TABLE IF NOT EXISTS instructions (
  scope TEXT NOT NULL,
  bot   TEXT NOT NULL,
  body  TEXT NOT NULL,
  PRIMARY KEY (scope, bot)
);

CREATE TABLE IF NOT EXISTS skills (
  scope       TEXT NOT NULL,
  bot         TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL,
  body        TEXT NOT NULL,
  enabled     INTEGER NOT NULL,
  PRIMARY KEY (scope, bot, name)
);

CREATE TABLE IF NOT EXISTS schedules (
  scope         TEXT NOT NULL,
  bot           TEXT NOT NULL,
  name          TEXT NOT NULL,
  owner_id      TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  every_minutes INTEGER NOT NULL,
  next_run_at   TEXT NOT NULL,
  enabled       INTEGER NOT NULL,
  PRIMARY KEY (scope, bot, name)
);

CREATE TABLE IF NOT EXISTS schedule_runs (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  scope  TEXT NOT NULL,
  bot    TEXT NOT NULL,
  name   TEXT NOT NULL,
  due_at TEXT NOT NULL,
  draft  TEXT,
  error  TEXT
);
`;

interface PostRow {
  scope: string;
  post_id: string;
  root_id: string | null;
  parent_id: string | null;
  author_id: string;
  revision: number;
  audience: string;
  status: string;
  created_at: string;
  body: string;
}

function rowToPost(r: PostRow): Post {
  return {
    scope: r.scope,
    postId: r.post_id,
    rootId: r.root_id,
    parentId: r.parent_id,
    authorId: r.author_id,
    revision: r.revision,
    audience: r.audience as Audience,
    status: r.status as PostStatus,
    createdAt: r.created_at,
    body: r.body,
  };
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Insert or update a post. A body change bumps the revision; returns the stored post. */
  upsertPost(p: Omit<Post, "revision">): Post {
    const prev = this.getPost(p.scope, p.postId);
    const revision = prev ? (prev.body === p.body ? prev.revision : prev.revision + 1) : 1;
    this.db.prepare(
      `INSERT INTO posts (scope, post_id, root_id, parent_id, author_id, revision, audience, status, created_at, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, post_id) DO UPDATE SET
         root_id = excluded.root_id, parent_id = excluded.parent_id,
         revision = excluded.revision, audience = excluded.audience,
         status = excluded.status, body = excluded.body`,
    ).run(p.scope, p.postId, p.rootId, p.parentId, p.authorId, revision,
      p.audience, p.status, p.createdAt, p.body);
    return { ...p, revision };
  }

  getPost(scope: string, postId: string): Post | null {
    const r = this.db.prepare(
      "SELECT * FROM posts WHERE scope = ? AND post_id = ?",
    ).get(scope, postId) as PostRow | undefined;
    return r ? rowToPost(r) : null;
  }

  /** Revision history of one post (for corrections that edit the same source). */
  postHistory(scope: string, postId: string): Post[] {
    // Revisions overwrite the row; the current row is all we keep in this store.
    const p = this.getPost(scope, postId);
    return p ? [p] : [];
  }

  addReference(e: ReferenceEdge): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO ref_edges (scope, source_id, kind, target_id, source_revision)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(e.scope, e.sourceId, e.kind, e.targetId, e.sourceRevision);
  }

  referencesOf(scope: string, sourceId: string): ReferenceEdge[] {
    return this.db.prepare(
      `SELECT scope, source_id AS sourceId, kind, target_id AS targetId,
              source_revision AS sourceRevision FROM ref_edges WHERE scope = ? AND source_id = ?`,
    ).all(scope, sourceId) as unknown as ReferenceEdge[];
  }

  // -- jobs -----------------------------------------------------------------

  upsertJob(b: RequestBoundary): Job {
    const now = new Date().toISOString();
    this.db.prepare(
      `INSERT INTO jobs (bot, scope, trigger_id, trigger_revision, target_id, conversation_id,
                         platform, parent_id, quote_ids, requester, audience, status,
                         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
       ON CONFLICT (bot, scope, trigger_id) DO NOTHING`,
    ).run(b.bot, b.scope, b.triggerId, b.triggerRevision, b.targetId, b.conversationId,
      b.platform, b.parentId, JSON.stringify(b.quoteIds), b.requester, b.audience, now, now);
    return this.getJob(b.bot, b.scope, b.triggerId)!;
  }

  getJob(bot: string, scope: string, triggerId: string): Job | null {
    const r = this.db.prepare(
      `SELECT * FROM jobs WHERE bot = ? AND scope = ? AND trigger_id = ?`,
    ).get(bot, scope, triggerId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      bot: r.bot as string,
      scope: r.scope as string,
      platform: r.platform as string,
      triggerId: r.trigger_id as string,
      triggerRevision: r.trigger_revision as number,
      targetId: r.target_id as string,
      conversationId: r.conversation_id as string,
      parentId: (r.parent_id as string | null) ?? null,
      quoteIds: JSON.parse(r.quote_ids as string) as string[],
      requester: r.requester as string,
      audience: r.audience as Audience,
      status: r.status as Job["status"],
      leaseUntil: (r.lease_until as string | null) ?? null,
      draft: (r.draft as string | null) ?? null,
      externalReplyId: (r.external_reply_id as string | null) ?? null,
      createdAt: r.created_at as string,
      updatedAt: r.updated_at as string,
    };
  }

  updateJob(bot: string, scope: string, triggerId: string, patch: Partial<Job>): void {
    const job = this.getJob(bot, scope, triggerId);
    if (!job) throw new Error(`no job ${bot}/${scope}/${triggerId}`);
    const next = { ...job, ...patch };
    this.db.prepare(
      `UPDATE jobs SET trigger_revision = ?, target_id = ?, parent_id = ?, quote_ids = ?,
                       status = ?, lease_until = ?, draft = ?, external_reply_id = ?, updated_at = ?
       WHERE bot = ? AND scope = ? AND trigger_id = ?`,
    ).run(next.triggerRevision, next.targetId, next.parentId, JSON.stringify(next.quoteIds),
      next.status, next.leaseUntil, next.draft, next.externalReplyId,
      new Date().toISOString(), bot, scope, triggerId);
  }

  // -- runs -----------------------------------------------------------------

  addRun(r: Omit<RunRecord, "id" | "createdAt">): void {
    this.db.prepare(
      `INSERT INTO runs (job_bot, job_scope, job_trigger, attempt, prompt_version, selected,
                         exclusions, checkpoint_id, tool_refs, tokens_in, tokens_out, latency_ms, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.jobBot, r.jobScope, r.jobTrigger, r.attempt, r.promptVersion,
      JSON.stringify(r.selected), JSON.stringify(r.exclusions), r.checkpointId,
      JSON.stringify(r.toolRefs), r.tokensIn, r.tokensOut, r.latencyMs, r.outcome,
      new Date().toISOString());
  }

  runsFor(bot: string, scope: string, triggerId: string): Omit<RunRecord, "id" | "createdAt">[] {
    const rows = this.db.prepare(
      `SELECT * FROM runs WHERE job_bot = ? AND job_scope = ? AND job_trigger = ? ORDER BY id`,
    ).all(bot, scope, triggerId) as Record<string, unknown>[];
    return rows.map((r) => ({
      jobBot: r.job_bot as string,
      jobScope: r.job_scope as string,
      jobTrigger: r.job_trigger as string,
      attempt: r.attempt as number,
      promptVersion: r.prompt_version as string,
      selected: JSON.parse(r.selected as string) as RunRecord["selected"],
      exclusions: JSON.parse(r.exclusions as string) as RunRecord["exclusions"],
      checkpointId: (r.checkpoint_id as number | null) ?? null,
      toolRefs: JSON.parse(r.tool_refs as string) as string[],
      tokensIn: (r.tokens_in as number | null) ?? null,
      tokensOut: (r.tokens_out as number | null) ?? null,
      latencyMs: (r.latency_ms as number | null) ?? null,
      outcome: r.outcome as string,
    }));
  }

  // -- checkpoints (schema live; lifecycle is milestone 3) -------------------

  addCheckpoint(scope: string, bot: string, throughPostId: string, policyVersion: string,
    sourceDigest: string, state: CheckpointState, status: Checkpoint["status"]): number {
    const r = this.db.prepare(
      `INSERT INTO checkpoints (scope, bot, through_post_id, policy_version, source_digest, state, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(scope, bot, throughPostId, policyVersion, sourceDigest,
      JSON.stringify(state), status, new Date().toISOString());
    return Number(r.lastInsertRowid);
  }

  activeCheckpoint(scope: string, bot: string, postId: string): Checkpoint | null {
    const r = this.db.prepare(
      `SELECT * FROM checkpoints
       WHERE scope = ? AND bot = ? AND through_post_id = ? AND status = 'active'
       ORDER BY id DESC LIMIT 1`,
    ).get(scope, bot, postId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: r.id as number,
      scope: r.scope as string,
      bot: r.bot as string,
      throughPostId: r.through_post_id as string,
      policyVersion: r.policy_version as string,
      sourceDigest: r.source_digest as string,
      state: JSON.parse(r.state as string) as CheckpointState,
      status: r.status as Checkpoint["status"],
      createdAt: r.created_at as string,
    };
  }

  invalidateCheckpointsTouching(scope: string, postId: string): void {
    this.db.prepare(
      `UPDATE checkpoints SET status = 'invalid'
       WHERE scope = ? AND status = 'active' AND id IN (
         SELECT checkpoint_id FROM checkpoint_sources WHERE post_id = ?)`,
    ).run(scope, postId);
  }

  // -- memory ----------------------------------------------------------------

  /** Save a fact; saving the same text again refreshes its expiry and source. */
  remember(m: {
    scope: string;
    bot: string;
    subject: string | null;
    body: string;
    until?: string | null;
    source?: { postId: string; revision: number };
  }): number {
    // One line, so a fact cannot imitate a section of the prompt envelope.
    const body = m.body.replace(/\s+/g, " ").trim();
    if (!body || body.length > 500) throw new Error("memory must be 1-500 characters");
    if (m.subject === "") throw new Error("memory subject must be a user ID or null");
    const until = m.until ?? null;
    if (until !== null) {
      const day = new Date(`${until}T00:00:00Z`);
      if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== until) {
        throw new Error("until must be a YYYY-MM-DD date");
      }
    }
    const row = this.db.prepare(
      `INSERT INTO memories (scope, bot, subject, body, until, source_post_id, source_revision)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, bot, subject, body) DO UPDATE SET
         until = excluded.until, source_post_id = excluded.source_post_id,
         source_revision = excluded.source_revision
       RETURNING id`,
    ).get(m.scope, m.bot, m.subject ?? "", body, until,
      m.source?.postId ?? null, m.source?.revision ?? null) as { id: number };
    return row.id;
  }

  /** Delete one fact owned by exactly this subject. */
  forget(scope: string, bot: string, subject: string | null, id: number): boolean {
    const r = this.db.prepare(
      "DELETE FROM memories WHERE id = ? AND scope = ? AND bot = ? AND subject = ?",
    ).run(id, scope, bot, subject ?? "");
    return r.changes === 1;
  }

  /**
   * The only read path for memory, so the access rule lives here: bot-wide facts
   * for everyone, personal facts only for their subject on a private request.
   * Expired facts and facts whose source post was deleted or edited stay out.
   */
  memoriesFor(b: RequestBoundary, now = new Date()): Memory[] {
    const rows = this.db.prepare(
      `SELECT m.id, m.subject, m.body, m.until FROM memories m
       LEFT JOIN posts p ON p.scope = m.scope AND p.post_id = m.source_post_id
       WHERE m.scope = ? AND m.bot = ?
         AND (m.subject = '' OR (? = 'private' AND m.subject = ?))
         AND (m.until IS NULL OR m.until >= ?)
         AND (m.source_post_id IS NULL OR (p.status = 'visible' AND p.revision = m.source_revision))
       ORDER BY m.id DESC`,
    ).all(b.scope, b.bot, b.audience, b.requester, now.toISOString().slice(0, 10)) as unknown as
      (Omit<Memory, "subject"> & { subject: string })[];
    return rows.map((r) => ({ id: r.id, subject: r.subject || null, body: r.body, until: r.until }));
  }

  // -- instructions and skills (operator-written) ----------------------------

  setInstructions(scope: string, bot: string, body: string): void {
    if (body.length > 3_000) throw new Error("instructions are limited to 3000 characters");
    this.db.prepare(
      `INSERT INTO instructions (scope, bot, body) VALUES (?, ?, ?)
       ON CONFLICT (scope, bot) DO UPDATE SET body = excluded.body`,
    ).run(scope, bot, body);
  }

  instructionsFor(scope: string, bot: string): string {
    const r = this.db.prepare(
      "SELECT body FROM instructions WHERE scope = ? AND bot = ?",
    ).get(scope, bot) as { body: string } | undefined;
    return r?.body ?? "";
  }

  putSkill(s: Omit<Skill, "enabled"> & { enabled?: boolean }): void {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s.name)) throw new Error("skill name must be lowercase-hyphenated");
    const description = s.description.replace(/\s+/g, " ").trim();
    if (!description || description.length > 200) throw new Error("skill description must be 1-200 characters");
    if (s.body.length > 16_000) throw new Error("skill body is limited to 16000 characters");
    this.db.prepare(
      `INSERT INTO skills (scope, bot, name, description, body, enabled) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, bot, name) DO UPDATE SET
         description = excluded.description, body = excluded.body, enabled = excluded.enabled`,
    ).run(s.scope, s.bot, s.name, description, s.body, s.enabled ? 1 : 0);
  }

  enabledSkills(scope: string, bot: string): { name: string; description: string }[] {
    return this.db.prepare(
      "SELECT name, description FROM skills WHERE scope = ? AND bot = ? AND enabled = 1 ORDER BY name",
    ).all(scope, bot) as unknown as { name: string; description: string }[];
  }

  skillBody(scope: string, bot: string, name: string): string | null {
    const r = this.db.prepare(
      "SELECT body FROM skills WHERE scope = ? AND bot = ? AND name = ? AND enabled = 1",
    ).get(scope, bot, name) as { body: string } | undefined;
    return r?.body ?? null;
  }

  // -- schedules --------------------------------------------------------------

  putSchedule(s: Omit<Schedule, "enabled"> & { enabled?: boolean }): void {
    if (!s.ownerId) throw new Error("schedule needs an owner");
    if (!Number.isInteger(s.everyMinutes) || s.everyMinutes < 1) {
      throw new Error("everyMinutes must be a positive integer");
    }
    this.db.prepare(
      `INSERT INTO schedules (scope, bot, name, owner_id, prompt, every_minutes, next_run_at, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, bot, name) DO UPDATE SET
         owner_id = excluded.owner_id, prompt = excluded.prompt, every_minutes = excluded.every_minutes,
         next_run_at = excluded.next_run_at, enabled = excluded.enabled`,
    ).run(s.scope, s.bot, s.name, s.ownerId, s.prompt, s.everyMinutes,
      new Date(s.nextRunAt).toISOString(), s.enabled ? 1 : 0);
  }

  /**
   * Take every due, enabled schedule and move it to its next future slot before
   * it runs, so concurrent callers never run one occurrence twice. Missed
   * occurrences collapse into one.
   */
  claimDueSchedules(scope: string, bot: string, now: Date): Schedule[] {
    const rows = this.db.prepare(
      `SELECT * FROM schedules
       WHERE scope = ? AND bot = ? AND enabled = 1 AND next_run_at <= ? ORDER BY next_run_at, name`,
    ).all(scope, bot, now.toISOString()) as Record<string, unknown>[];
    const advance = this.db.prepare(
      "UPDATE schedules SET next_run_at = ? WHERE scope = ? AND bot = ? AND name = ? AND next_run_at = ?",
    );
    const claimed: Schedule[] = [];
    for (const r of rows) {
      const due = r.next_run_at as string;
      const every = r.every_minutes as number;
      const step = every * 60_000;
      const next = Date.parse(due) + (Math.floor((now.getTime() - Date.parse(due)) / step) + 1) * step;
      if (advance.run(new Date(next).toISOString(), scope, bot, r.name as string, due).changes !== 1) continue;
      claimed.push({
        scope, bot,
        name: r.name as string,
        ownerId: r.owner_id as string,
        prompt: r.prompt as string,
        everyMinutes: every,
        nextRunAt: due,
        enabled: true,
      });
    }
    return claimed;
  }

  addScheduleRun(scope: string, bot: string, name: string, run: ScheduleRun): void {
    this.db.prepare(
      "INSERT INTO schedule_runs (scope, bot, name, due_at, draft, error) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(scope, bot, name, run.dueAt, run.draft, run.error);
  }

  scheduleRuns(scope: string, bot: string, name: string): ScheduleRun[] {
    const rows = this.db.prepare(
      "SELECT due_at, draft, error FROM schedule_runs WHERE scope = ? AND bot = ? AND name = ? ORDER BY id",
    ).all(scope, bot, name) as { due_at: string; draft: string | null; error: string | null }[];
    return rows.map((r) => ({ dueAt: r.due_at, draft: r.draft, error: r.error }));
  }
}
