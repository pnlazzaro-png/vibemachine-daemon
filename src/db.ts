// SQLite (node:sqlite): sessions, their numbered event lines, enrolled devices.
import fs from "node:fs";
import nodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dbPath } from "./config.js";
import { withoutImageBytes } from "./trim.js";

export type SessionStatus = "starting" | "running" | "waiting" | "idle" | "ended" | "failed";

export interface SessionRow {
  id: string;
  title: string;
  cwd: string;
  model: string | null;
  /** `--effort` for the child: low, medium, high, xhigh, max; null is the CLI's default. */
  effort: string | null;
  permission_mode: string;
  status: SessionStatus;
  summary: string | null;
  cost_usd: number;
  turns: number;
  /** When it was swiped out of the phone's list; null while it is in it. A new prompt brings it back. */
  archived_at: string | null;
  continue_at?: string | null;
  /** Which agent runs it: null is Claude Code (every session before 2026-12-05), else `codex` or `antigravity`. */
  agent: string | null;
  /** The agent's own id for the conversation, where it isn't ours (Codex's thread), to load it again. */
  agent_thread: string | null;
  /** The project (its folder) a queued task's session belongs to: the session itself runs in a
   *  worktree of it (queue.ts). Null for a session started in its project's own folder. */
  origin: string | null;
  last_seq: number;
  created_at: string;
  updated_at: string;
}

/** A piece of work in a project's queue (queue.ts). */
export type TaskStatus = "queued" | "running" | "reviewing" | "review" | "done" | "failed" | "discarded";

export interface TaskRow {
  id: string;
  /** The project's own folder. */
  cwd: string;
  prompt: string;
  title: string;
  /** Who is to run it; null leaves it to the first agent that is ready on the Mac. */
  agent: string | null;
  status: TaskStatus;
  /** The session that ran it, once started. */
  session_id: string | null;
  /** Its branch and worktree, while they exist; the commit the branch was cut from. */
  branch: string | null;
  worktree: string | null;
  base: string | null;
  /** What it came to: the change in a line ("3 files changed, …"), or why it failed. */
  note: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** What its agent may do unasked: "ask", "safe" (edits, tests and git) or "free" (anything). Null
   *  follows autopilot's "tasks run without asking". */
  permission: string | null;
  /** The agent that looks the work over before it comes to the user (a hand-off), if any; the
   *  session it did so in; and what it said. */
  reviewer: string | null;
  review_session_id: string | null;
  verdict: string | null;
  /** A single explicit team launch, and any pinned settings for this worker. */
  team_id: string | null;
  team_mode: string | null;
  model: string | null;
  effort: string | null;
}

export interface EventRow {
  seq: number;
  session_id: string;
  ts: string;
  type: string;
  subtype: string | null;
  json: string;
}

export interface CaptureRow {
  id: string;
  session_id: string;
  turn: number;
  screen: string;
  /** A simulator shot before or after a build, or an image Claude read ("look"). */
  kind: "before" | "after" | "look";
  path: string;
  width: number;
  height: number;
  created_at: string;
}

/** A file the phone sent with a prompt; the bytes live under DATA_DIR/attachments. */
export interface AttachmentRow {
  id: string;
  session_id: string;
  turn: number;
  name: string;
  media_type: string;
  path: string;
  size: number;
  created_at: string;
}

export interface DeviceRow {
  id: string;
  name: string;
  public_key: string; // base64 X9.63 (04 || X || Y)
  created_at: string;
  last_seen: string | null;
  /** APNs device token (hex) and which APNs environment it belongs to. */
  push_token: string | null;
  push_environment: string | null;
  push_error: string | null;
  /** ActivityKit push-to-start token, so the daemon can start a Live Activity from the Mac. */
  activity_start_token: string | null;
  /** Which pushes this phone wants, as JSON (notifier.ts `pushKinds`); null for the defaults. */
  push_kinds: string | null;
}

export interface ActivityTokenRow {
  device_id: string;
  session_id: string;
  token: string;
  environment: string;
  updated_at: string;
}

/**
 * The schema's version, kept in SQLite's user_version. Bump it with any change below that alters
 * existing tables; on the first open after a bump the database is copied to `<file>.before-v<N>`
 * first (`VACUUM INTO`, so the copy is compact), keeping only the newest copy. A database from
 * before versioning (user_version 0) has version 1's schema and is just marked. Version 2 (2026-10-31):
 * sessions.archived_at. Version 3 (2026-12-08): sessions.agent, sessions.agent_thread, codex_files,
 * usage.agent. Version 4 (2026-12-10): tasks, settings, sessions.origin (the queue and autopilot).
 * Version 5 (2026-12-11): tasks.permission, reviewer, review_session_id, verdict.
 * Version 6 adds sessions.continue_at, a one-shot UTC deadline.
 * Version 7 groups team runs and remembers worker settings on tasks.
 */
export const SCHEMA_VERSION = 7;

export class Store {
  readonly db: DatabaseSync;

  constructor(path = dbPath, schemaVersion = SCHEMA_VERSION) {
    this.db = new DatabaseSync(path);
    // The CLI is a second connection (`vibemachine pair`, `forget`): a write of its that overlaps one
    // of the daemon's would otherwise fail at once with "database is locked", in the middle of a turn.
    this.db.exec("PRAGMA busy_timeout = 5000");
    const found = (this.db.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version;
    const existing = (this.db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sessions'`).get() as { n: number }).n > 0;
    if (path !== ":memory:" && existing && found > 0 && found < schemaVersion) {
      try {
        this.backup(path, schemaVersion);
      } catch (error) {
        this.db.close();
        throw error;
      }
    }
    if (found > schemaVersion) console.warn(`db: written by a newer daemon (schema ${found}, this one knows ${schemaVersion}); run vibemachine update`);
    // The streams, prompts and push tokens are the user's alone: owner-only, whatever the umask was.
    if (path !== ":memory:") {
      for (const f of [path, `${path}-wal`, `${path}-shm`]) {
        try {
          fs.chmodSync(f, 0o600);
        } catch {
          /* not made yet */
        }
      }
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        model TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'default',
        status TEXT NOT NULL,
        summary TEXT,
        cost_usd REAL NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_recent ON sessions(updated_at DESC, id);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        subtype TEXT,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq);
      CREATE INDEX IF NOT EXISTS events_replay ON events(session_id, seq)
        WHERE type != 'stream_event' AND NOT (type = 'system' AND subtype IS 'thinking_tokens');
      CREATE INDEX IF NOT EXISTS events_turn_ends ON events(session_id, seq)
        WHERE type = 'result' OR (type = 'host' AND subtype = 'turn_ended');
      CREATE INDEX IF NOT EXISTS events_previews ON events(seq) WHERE type = 'preview';
      CREATE INDEX IF NOT EXISTS events_pictures ON events(session_id, seq) WHERE type IN ('preview','look');
      CREATE TABLE IF NOT EXISTS send_receipts (
        device TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
        result TEXT, PRIMARY KEY(device, operation)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        public_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen TEXT
      );
      CREATE TABLE IF NOT EXISTS pairing_codes (
        code TEXT PRIMARY KEY,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS captures (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        screen TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS captures_session ON captures(session_id, turn);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        prompt TEXT NOT NULL,
        title TEXT NOT NULL,
        agent TEXT,
        status TEXT NOT NULL,
        session_id TEXT,
        branch TEXT,
        worktree TEXT,
        base TEXT,
        note TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity_tokens (
        device_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        token TEXT NOT NULL,
        environment TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (device_id, session_id)
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        path TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attachments_session ON attachments(session_id, turn);
      -- The usage ledger (usage.ts): every API call Claude Code made on this Mac, read from its
      -- transcripts, one row per message id; the prompts, tool calls and turns around them; and
      -- the transcript files themselves, with how far each has been read.
      CREATE TABLE IF NOT EXISTS usage (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        source TEXT NOT NULL,
        model TEXT NOT NULL,
        ts TEXT NOT NULL,
        day TEXT NOT NULL,
        input INTEGER NOT NULL,
        output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL,
        cache_write_5m INTEGER NOT NULL,
        cache_write_1h INTEGER NOT NULL,
        thinking INTEGER NOT NULL,
        cost_usd REAL,
        sidechain INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS usage_day ON usage(day);
      CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
      CREATE INDEX IF NOT EXISTS usage_session ON usage(session_id, ts);
      CREATE TABLE IF NOT EXISTS activity (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        cwd TEXT NOT NULL,
        source TEXT NOT NULL,
        ts TEXT NOT NULL,
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool TEXT,
        stage TEXT,
        ok INTEGER,
        value INTEGER,
        done_ts TEXT
      );
      CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);
      CREATE INDEX IF NOT EXISTS activity_session ON activity(session_id, ts);
      CREATE TABLE IF NOT EXISTS transcripts (
        session_id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        source TEXT NOT NULL,
        title TEXT,
        first_ts TEXT NOT NULL,
        last_ts TEXT NOT NULL
      );
      -- What a Codex session file has said so far (codexusage.ts): its lines don't name their
      -- conversation or model, so a scan picking up mid-file carries on from this.
      CREATE TABLE IF NOT EXISTS codex_files (
        path TEXT PRIMARY KEY,
        thread TEXT,
        session_id TEXT,
        cwd TEXT,
        source TEXT NOT NULL,
        model TEXT,
        titled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS usage_files (
        path TEXT PRIMARY KEY,
        offset INTEGER NOT NULL,
        size INTEGER NOT NULL,
        mtime REAL NOT NULL
      );
    `);
    // Columns added after the first release.
    this.addColumns("devices", ["push_token", "push_environment", "push_error", "activity_start_token", "push_kinds"]);
    this.addColumns("sessions", ["effort", "archived_at", "agent", "agent_thread", "origin", "continue_at"]);
    this.addColumns("tasks", ["permission", "reviewer", "review_session_id", "verdict", "team_id", "team_mode", "model", "effort"]);
    this.db.exec("CREATE INDEX IF NOT EXISTS tasks_team ON tasks(team_id) WHERE team_id IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(session_id) WHERE session_id IS NOT NULL");
    this.db.exec("CREATE INDEX IF NOT EXISTS tasks_reviewer ON tasks(review_session_id) WHERE review_session_id IS NOT NULL");
    // When a tool finished (the ship times need it): the ledger reads every transcript again to
    // fill it in for the rows it already has (inserts are ignored, the updates land).
    if (this.addColumns("activity", ["done_ts"]).length > 0) this.db.exec(`DELETE FROM usage_files`);
    // Whose call it was, for the Stats page's figures by agent: null is Claude Code's. The rows from
    // before the column are told by what they are: Codex's by its models, Antigravity's by its sessions.
    if (this.addColumns("usage", ["agent"]).length > 0) {
      this.db.exec(`UPDATE usage SET agent = 'antigravity' WHERE session_id IN (SELECT id FROM sessions WHERE agent = 'antigravity')`);
      this.db.exec(`UPDATE usage SET agent = 'codex' WHERE agent IS NULL AND (model LIKE 'gpt-%' OR session_id IN (SELECT id FROM sessions WHERE agent = 'codex') OR session_id IN (SELECT session_id FROM codex_files))`);
    }
    if (found < schemaVersion) this.db.exec(`PRAGMA user_version = ${Math.floor(schemaVersion)}`);
  }

  /** Build the next copy privately, on the same volume. If the disk fills up,
   * the current database and the previous good copy both stay in place. */
  private backup(path: string, version: number): void {
    const dir = nodePath.dirname(path);
    const prefix = nodePath.basename(path) + ".before-v";
    const target = nodePath.join(dir, prefix + version);
    const temp = fs.mkdtempSync(nodePath.join(dir, ".vm-backup-"));
    try {
      const copy = nodePath.join(temp, "copy.sqlite");
      this.db.prepare("VACUUM INTO ?").run(copy);
      fs.chmodSync(copy, 0o600);
      const fd = fs.openSync(copy, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(copy, target);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.startsWith(prefix)) continue;
      const suffix = file.name.slice(prefix.length);
      if (/^[1-9]\d*$/.test(suffix) && Number(suffix) < version) {
        fs.rmSync(nodePath.join(dir, file.name), { force: true });
      }
    }
    console.log(`db: copied to ${target} before the schema moves to version ${version}`);
  }

  /** Adds the columns the table lacks; returns the ones it added. */
  private addColumns(table: string, columns: string[]): string[] {
    const have = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    const added: string[] = [];
    for (const column of columns) {
      if (have.has(column)) continue;
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      added.push(column);
    }
    return added;
  }

  // Sessions

  setContinueAt(ids: string[], at: string | null): void {
    this.db.prepare(`UPDATE sessions SET continue_at = ? WHERE id IN (${ids.map(() => "?").join(",")})`).run(at, ...ids);
  }

  dueContinuations(now: string): SessionRow[] {
    return this.db.prepare("SELECT * FROM sessions WHERE continue_at <= ?").all(now) as unknown as SessionRow[];
  }

  insertSession(s: Omit<SessionRow, "cost_usd" | "turns" | "last_seq" | "summary" | "updated_at" | "effort" | "archived_at" | "agent" | "agent_thread" | "origin"> & { effort?: string | null; agent?: string | null; origin?: string | null }): SessionRow {
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, cwd, model, effort, permission_mode, status, created_at, updated_at, agent, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.title, s.cwd, s.model, s.effort ?? null, s.permission_mode, s.status, s.created_at, s.created_at, s.agent ?? null, s.origin ?? null);
    return this.getSession(s.id)!;
  }

  // The queue (queue.ts)

  insertTask(t: Pick<TaskRow, "id" | "cwd" | "prompt" | "title" | "agent" | "created_at"> & Partial<Pick<TaskRow, "permission" | "reviewer">>): TaskRow {
    this.db.prepare(`INSERT INTO tasks (id, cwd, prompt, title, agent, status, created_at, permission, reviewer) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)`).run(t.id, t.cwd, t.prompt, t.title, t.agent, t.created_at, t.permission ?? null, t.reviewer ?? null);
    return this.getTask(t.id)!;
  }

  /** Include finished and discarded runs so replaying a lost response can never launch them again. */
  teamTasks(id: string): TaskRow[] {
    return this.db.prepare("SELECT * FROM tasks WHERE team_id = ? ORDER BY rowid").all(id) as unknown as TaskRow[];
  }

  taskForSession(session: string): TaskRow | undefined {
    return this.db.prepare("SELECT * FROM tasks WHERE session_id = ? OR review_session_id = ? LIMIT 1").get(session, session) as TaskRow | undefined;
  }

  getTask(id: string): TaskRow | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as TaskRow | undefined;
  }

  /** Every task not thrown away, in the order they were queued: the order they are taken in. (By
   *  the row's own number, not the clock: two queued in the same millisecond were once taken by
   *  their ids, the newer first.) */
  listTasks(): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks WHERE status != 'discarded' ORDER BY rowid`).all() as unknown as TaskRow[];
  }

  updateTask(id: string, fields: Partial<Omit<TaskRow, "id" | "cwd" | "prompt" | "created_at">>): TaskRow | undefined {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (keys.length > 0) {
      this.db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...keys.map((k) => fields[k] ?? null), id);
    }
    return this.getTask(id);
  }

  /** How many tasks were started at or after `iso`, the thrown-away ones too (autopilot's cap for a day). */
  tasksStartedSince(iso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE started_at >= ?`).get(iso) as { n: number }).n;
  }

  deleteTask(id: string): void {
    this.db.prepare(`DELETE FROM tasks WHERE id = ?`).run(id);
  }

  getSetting(key: string): string | null {
    return (this.db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key) as { value: string } | undefined)?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as SessionRow | undefined;
  }

  /** Sessions mid-turn: starting, running, or waiting on a permission. */
  liveSessions(): number {
    return (this.db.prepare(`SELECT count(*) AS n FROM sessions WHERE status IN ('starting', 'running', 'waiting')`).get() as { n: number }).n;
  }

  /** Worktree activity belongs to the original project. Include folders opened before discovery existed. */
  recentProjects(): { folder: string; used: string }[] {
    return this.db.prepare(`SELECT COALESCE(origin, cwd) AS folder, max(updated_at) AS used
      FROM sessions WHERE archived_at IS NULL GROUP BY folder ORDER BY used DESC LIMIT 50`).all() as { folder: string; used: string }[];
  }

  listSessions(limit = 100): SessionRow[] {
    // Keep the first paint small without ever hiding a permission, active turn or timer.
    // The phone also needs to distinguish one session from several, even after a bulk archive.
    return this.db.prepare(`
      SELECT * FROM sessions WHERE rowid IN (
        SELECT rowid FROM sessions ORDER BY updated_at DESC, id LIMIT ?
      ) OR status IN ('starting', 'running', 'waiting') OR continue_at IS NOT NULL OR rowid IN (
        SELECT rowid FROM sessions WHERE archived_at IS NULL ORDER BY updated_at DESC, id LIMIT 2
      ) ORDER BY updated_at DESC, id`).all(limit) as unknown as SessionRow[];
  }

  /** An append-only session id's row number is stable while work is resumed or archived.
   * Using an offset into updated_at here would skip rows as their order changes. */
  sessionHistory(before = Number.MAX_SAFE_INTEGER): { sessions: SessionRow[]; next: number | null } {
    const rows = this.db.prepare("SELECT rowid AS cursor, * FROM sessions WHERE rowid < ? ORDER BY rowid DESC LIMIT 201")
      .all(before) as unknown as (SessionRow & { cursor: number })[];
    const next = rows.length > 200 ? rows[199]!.cursor : null;
    return { sessions: rows.slice(0, 200).map(({ cursor, ...row }) => row), next };
  }

  updateSession(id: string, patch: Partial<Pick<SessionRow, "status" | "summary" | "cost_usd" | "turns" | "title" | "last_seq" | "model" | "effort" | "permission_mode" | "agent_thread">>): SessionRow | undefined {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return this.getSession(id);
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const values = keys.map((k) => patch[k] ?? null);
    this.db.prepare(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, new Date().toISOString(), id);
    return this.getSession(id);
  }

  /** In or out of the list, without moving it in the list's order (updated_at stays). */
  setArchived(id: string, archived: boolean): SessionRow | undefined {
    this.db.prepare(`UPDATE sessions SET continue_at = NULL, archived_at = ? WHERE id = ?`).run(archived ? new Date().toISOString() : null, id);
    return this.getSession(id);
  }

  // Events

  appendEvent(sessionId: string, event: Record<string, unknown>): EventRow {
    const ts = new Date().toISOString();
    const type = typeof event.type === "string" ? event.type : "unknown";
    const subtype = typeof event.subtype === "string" ? event.subtype : null;
    const json = JSON.stringify(event);
    const info = this.db
      .prepare(`INSERT INTO events (session_id, ts, type, subtype, json) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, ts, type, subtype, json);
    const seq = Number(info.lastInsertRowid);
    this.db.prepare(`UPDATE sessions SET last_seq = ?, updated_at = ? WHERE id = ?`).run(seq, ts, sessionId);
    return { seq, session_id: sessionId, ts, type, subtype, json };
  }

  eventsSince(sessionId: string, since: number, limit = 2000): EventRow[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(sessionId, since, limit) as unknown as EventRow[];
  }

  /** Permission requests the stream opened and never closed with a host permission_response. */
  openPermissionRequests(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT json_extract(json, '$.request_id') AS id FROM events
         WHERE session_id = ? AND type = 'control_request' AND json_extract(json, '$.request.subtype') = 'can_use_tool'
           AND json_extract(json, '$.request_id') NOT IN (
             SELECT json_extract(json, '$.request_id') FROM events
             WHERE session_id = ? AND type = 'host' AND subtype = 'permission_response')`,
      )
      .all(sessionId, sessionId) as { id: string | null }[];
    return rows.map((r) => r.id).filter((id): id is string => typeof id === "string");
  }

  /** Desktop and CLI readings don't belong to any phone session. Keep only the
   * latest windows and observation time, with no thread, project or conversation. */
  rememberCodexLimits(at: string, line: Record<string, unknown>): boolean {
    const time = Date.parse(at);
    if (!Number.isFinite(time) || time > Date.now() + 60_000) return false;
    const last = this.lastLimitsOf("codex");
    // The ledger can catch up on several files in any order. A real reset may
    // have LOWER usage. Compare observation times, never percentages.
    if (last && time < Date.parse(last.ts)) return false;
    const ts = new Date(time).toISOString();
    const json = JSON.stringify({ type: "rate_limit_event", agent: "codex", rate_limit_info: line.rate_limit_info });
    if (last?.ts !== ts || last.json !== json) this.setSetting("plan.codex", JSON.stringify({ ts, json }));
    return true;
  }

  /** Plan usage, the open session and Autopilot must all read the same windows.
   * Older installations have only the events in phone sessions. */
  lastLimitsOf(agent: "claude" | "codex" | "antigravity"): Pick<EventRow, "ts" | "json"> | undefined {
    if (agent === "codex") {
      const saved = this.getSetting("plan.codex");
      if (saved) {
        try {
          const row = JSON.parse(saved) as { ts: string; json: string };
          if (Number.isFinite(Date.parse(row.ts)) && JSON.parse(row.json).agent === agent) return row;
        } catch { /* Fall through to the last session event. */ }
      }
    }
    const where = agent === "claude" ? `json NOT LIKE '%"agent":"codex"%' AND json NOT LIKE '%"agent":"antigravity"%'` : `json LIKE '%"agent":"${agent}"%'`;
    return this.db.prepare(`SELECT ts, json FROM events WHERE type = 'rate_limit_event' AND ${where} ORDER BY ts DESC, seq DESC LIMIT 1`).get() as Pick<EventRow, "ts" | "json"> | undefined;
  }

  lastEventOfTypeAnywhere(type: string): EventRow | undefined {
    return this.db.prepare(`SELECT * FROM events WHERE type = ? ORDER BY ts DESC LIMIT 1`).get(type) as EventRow | undefined;
  }

  /** The latest line of a type for a session (used to recover a pending permission after restart). */
  lastEventOfType(sessionId: string, type: string): EventRow | undefined {
    return this.db
      .prepare(`SELECT * FROM events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT 1`)
      .get(sessionId, type) as EventRow | undefined;
  }

  // Captures (simulator screenshots; the files live under DATA_DIR/captures)

  insertCapture(c: Omit<CaptureRow, "created_at">): CaptureRow {
    this.db
      .prepare(`INSERT INTO captures (id, session_id, turn, screen, kind, path, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.session_id, c.turn, c.screen, c.kind, c.path, c.width, c.height, new Date().toISOString());
    return this.getCapture(c.id)!;
  }

  getCapture(id: string): CaptureRow | undefined {
    return this.db.prepare(`SELECT * FROM captures WHERE id = ?`).get(id) as CaptureRow | undefined;
  }

  /** The newest simulator capture of a screen for any session in a cwd: the next turn's "before". */
  latestCapture(cwd: string, screen: string): CaptureRow | undefined {
    return this.db
      .prepare(
        `SELECT c.* FROM captures c JOIN sessions s ON s.id = c.session_id
         WHERE s.cwd = ? AND c.screen = ? AND c.kind != 'look' ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
      )
      .get(cwd, screen) as CaptureRow | undefined;
  }

  /** The newest capture of a screen in a cwd other than `except` (the one just taken): what it showed before. */
  latestCaptureBefore(cwd: string, screen: string, except: string): CaptureRow | undefined {
    return this.db
      .prepare(
        `SELECT c.* FROM captures c JOIN sessions s ON s.id = c.session_id
         WHERE s.cwd = ? AND c.screen = ? AND c.kind != 'look' AND c.id != ? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`,
      )
      .get(cwd, screen, except) as CaptureRow | undefined;
  }

  /** The newest picture a session has (an after shot or a look, never a before): its face in the phone's session list. */
  sessionThumb(sessionId: string): { id: string; width: number; height: number } | null {
    const row = this.db
      .prepare(`SELECT id, width, height FROM captures WHERE session_id = ? AND kind != 'before' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get(sessionId) as { id: string; width: number; height: number } | undefined;
    return row ? { id: row.id, width: row.width, height: row.height } : null;
  }

  /** How a session's last turns went, oldest first: how long each took and whether it ended well. */
  turnTrail(sessionId: string, limit = 12): { ms: number; ok: boolean }[] {
    const rows = this.db
      .prepare(
        `SELECT json_extract(json, '$.duration_ms') AS ms, subtype FROM events
         WHERE session_id = ? AND type = 'result' ORDER BY seq DESC LIMIT ?`,
      )
      .all(sessionId, limit) as { ms: number | null; subtype: string | null }[];
    return rows.reverse().map((r) => ({ ms: Math.max(0, Math.round(r.ms ?? 0)), ok: r.subtype === "success" }));
  }

  /**
   * How full a session's context window stood when its last turn ended: the tokens its last call to
   * the model sent and got back (the session's own calls, not a subagent's), and the window of the
   * model that ran, as the turn's result reported it. As the phone's stream reckons it
   * (StreamReducer's `contextUsed`). Null before its first reply.
   */
  sessionContext(sessionId: string): { tokens: number; window: number | null } | null {
    const usage = this.db
      .prepare(
        `SELECT json_extract(json, '$.message.usage') AS usage FROM events
         WHERE session_id = ? AND type = 'assistant' AND json_extract(json, '$.parent_tool_use_id') IS NULL
           AND json_extract(json, '$.message.usage') IS NOT NULL
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { usage: string } | undefined;
    if (!usage) return null;
    const tokens = contextTokens(JSON.parse(usage.usage) as Record<string, unknown>);
    if (tokens <= 0) return null;
    const result = this.db
      .prepare(
        `SELECT json_extract(json, '$.modelUsage') AS models FROM events
         WHERE session_id = ? AND type = 'result' AND json_extract(json, '$.modelUsage') IS NOT NULL
         ORDER BY seq DESC LIMIT 1`,
      )
      .get(sessionId) as { models: string } | undefined;
    return { tokens, window: result ? contextWindow(JSON.parse(result.models) as Record<string, unknown>) : null };
  }

  deleteCapture(id: string): void {
    this.db.prepare(`DELETE FROM captures WHERE id = ?`).run(id);
  }

  // Attachments (files the phone sent with a prompt; under DATA_DIR/attachments)

  insertAttachment(a: Omit<AttachmentRow, "created_at">): AttachmentRow {
    this.db
      .prepare(`INSERT INTO attachments (id, session_id, turn, name, media_type, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.session_id, a.turn, a.name, a.media_type, a.path, a.size, new Date().toISOString());
    return this.getAttachment(a.id)!;
  }

  getAttachment(id: string): AttachmentRow | undefined {
    return this.db.prepare(`SELECT * FROM attachments WHERE id = ?`).get(id) as AttachmentRow | undefined;
  }

  // Devices and pairing

  insertDevice(d: Pick<DeviceRow, "id" | "name" | "public_key">): DeviceRow {
    this.db
      .prepare(`INSERT OR REPLACE INTO devices (id, name, public_key, created_at, last_seen) VALUES (?, ?, ?, ?, NULL)`)
      .run(d.id, d.name, d.public_key, new Date().toISOString());
    return this.getDevice(d.id)!;
  }

  getDevice(id: string): DeviceRow | undefined {
    return this.db.prepare(`SELECT * FROM devices WHERE id = ?`).get(id) as DeviceRow | undefined;
  }

  listDevices(): DeviceRow[] {
    return this.db.prepare(`SELECT * FROM devices ORDER BY created_at`).all() as unknown as DeviceRow[];
  }

  touchDevice(id: string): void {
    this.db.prepare(`UPDATE devices SET last_seen = ? WHERE id = ?`).run(new Date().toISOString(), id);
  }

  /**
   * Streaming deltas (and the thinking-token ticks) older than `before`: the full message follows
   * each, and a replay skips them (server.ts isLiveOnly), so past their turn they are only bulk.
   * They are most of the table. Sessions still running keep theirs.
   */
  pruneLiveOnly(before: Date): number {
    return Number(
      this.db
        .prepare(`DELETE FROM events WHERE ts < ? AND (type = 'stream_event' OR (type = 'system' AND subtype = 'thinking_tokens')) AND session_id NOT IN (SELECT id FROM sessions WHERE status IN ('starting', 'running', 'waiting'))`)
        .run(before.toISOString()).changes,
    );
  }

  /**
   * Image bytes out of tool results stored after `afterSeq` (lines are stored without them since
   * 2026-10-29; older ones carried a screenshot's base64 twice). How many changed, and the newest
   * seq looked at, to start from next time.
   */
  dropImageBytes(afterSeq: number): { rows: number; lastSeq: number } {
    const lastSeq = Number((this.db.prepare(`SELECT coalesce(max(seq), 0) AS n FROM events`).get() as { n: number }).n);
    if (lastSeq <= afterSeq) return { rows: 0, lastSeq };
    const found = this.db
      .prepare(`SELECT seq, json FROM events WHERE seq > ? AND seq <= ? AND type = 'user' AND (json LIKE '%"type":"image"%' OR json LIKE '%"base64"%')`)
      .all(afterSeq, lastSeq) as { seq: number; json: string }[];
    const update = this.db.prepare(`UPDATE events SET json = ? WHERE seq = ?`);
    let rows = 0;
    this.db.exec("BEGIN");
    try {
      for (const row of found) {
        const event = JSON.parse(row.json) as Record<string, unknown>;
        const slim = withoutImageBytes(event);
        if (slim === event) continue;
        update.run(JSON.stringify(slim), row.seq);
        rows++;
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { rows, lastSeq };
  }

  /**
   * The file rewritten without its free pages when they come to a quarter of it and at least
   * `minFree` bytes (after a prune, SQLite keeps the space for reuse). Only while no session is in a
   * turn: VACUUM holds the database for a few seconds. The bytes it gave back.
   */
  compact(minFree = 32 * 1024 * 1024): number {
    const pragma = (name: string) => Number(Object.values(this.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]);
    const pageSize = pragma("page_size");
    const pages = pragma("page_count");
    const free = pragma("freelist_count");
    if (free * pageSize < minFree || free < pages / 4) return 0;
    const live = (this.db.prepare(`SELECT count(*) AS n FROM sessions WHERE status IN ('starting', 'running', 'waiting')`).get() as { n: number }).n;
    if (live > 0) return 0;
    this.db.exec("VACUUM");
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return Math.max(0, (pages - pragma("page_count")) * pageSize);
  }

  /** Attachments sent before `before`: their rows, and the files they named (for the caller to delete). */
  pruneAttachments(before: Date): string[] {
    const rows = this.db.prepare(`SELECT path FROM attachments WHERE created_at < ?`).all(before.toISOString()) as { path: string }[];
    this.db.prepare(`DELETE FROM attachments WHERE created_at < ?`).run(before.toISOString());
    return rows.map((r) => r.path);
  }

  removeDevice(id: string): boolean {
    this.db.prepare(`DELETE FROM activity_tokens WHERE device_id = ?`).run(id);
    return this.db.prepare(`DELETE FROM devices WHERE id = ?`).run(id).changes > 0;
  }

  // Push

  setPushToken(id: string, token: string | null, environment: string | null): void {
    this.db.prepare(`UPDATE devices SET push_token = ?, push_environment = ?, push_error = NULL WHERE id = ?`).run(token, environment, id);
  }

  setPushError(id: string, error: string | null): void {
    this.db.prepare(`UPDATE devices SET push_error = ? WHERE id = ?`).run(error, id);
  }

  setPushKinds(id: string, kinds: string | null): void {
    this.db.prepare(`UPDATE devices SET push_kinds = ? WHERE id = ?`).run(kinds, id);
  }

  setActivityStartToken(id: string, token: string | null): void {
    this.db.prepare(`UPDATE devices SET activity_start_token = ? WHERE id = ?`).run(token, id);
  }

  /** Devices that can be pushed to. */
  pushDevices(): DeviceRow[] {
    return this.db.prepare(`SELECT * FROM devices WHERE push_token IS NOT NULL`).all() as unknown as DeviceRow[];
  }

  setActivityToken(deviceId: string, sessionId: string, token: string, environment: string): void {
    this.db
      .prepare(
        `INSERT INTO activity_tokens (device_id, session_id, token, environment, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(device_id, session_id) DO UPDATE SET token = excluded.token, environment = excluded.environment, updated_at = excluded.updated_at`,
      )
      .run(deviceId, sessionId, token, environment, new Date().toISOString());
  }

  activityTokens(sessionId: string): ActivityTokenRow[] {
    return this.db.prepare(`SELECT * FROM activity_tokens WHERE session_id = ?`).all(sessionId) as unknown as ActivityTokenRow[];
  }

  allActivityTokens(): ActivityTokenRow[] {
    return this.db.prepare(`SELECT * FROM activity_tokens`).all() as unknown as ActivityTokenRow[];
  }

  clearActivityToken(deviceId: string, sessionId: string): void {
    this.db.prepare(`DELETE FROM activity_tokens WHERE device_id = ? AND session_id = ?`).run(deviceId, sessionId);
  }

  /** One code is live at a time: a new one retires the last, so `vm pair` twice doesn't leave two doors open. */
  createPairingCode(code: string, expiresAt: Date): void {
    this.db.prepare(`DELETE FROM pairing_codes`).run();
    this.db.prepare(`INSERT OR REPLACE INTO pairing_codes (code, expires_at) VALUES (?, ?)`).run(code, expiresAt.toISOString());
  }

  /** Consumes the code if it is valid. */
  redeemPairingCode(code: string): boolean {
    const row = this.db.prepare(`SELECT expires_at FROM pairing_codes WHERE code = ?`).get(code) as { expires_at: string } | undefined;
    if (!row) return false;
    this.db.prepare(`DELETE FROM pairing_codes WHERE code = ?`).run(code);
    return new Date(row.expires_at).getTime() > Date.now();
  }

  close(): void {
    this.db.close();
  }
}

/** What a call to the model held of the context: what it sent (fresh, cached and read from the cache) and what came back. */
export function contextTokens(usage: Record<string, unknown>): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return n(usage.input_tokens) + n(usage.cache_creation_input_tokens) + n(usage.cache_read_input_tokens) + n(usage.output_tokens);
}

/** The context window a turn's result reports: the largest of its models', if it ran several. */
export function contextWindow(models: Record<string, unknown>): number | null {
  const windows = Object.values(models)
    .map((m) => (m && typeof m === "object" ? (m as { contextWindow?: unknown }).contextWindow : undefined))
    .filter((w): w is number => typeof w === "number" && w > 0);
  return windows.length > 0 ? Math.max(...windows) : null;
}
