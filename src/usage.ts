// The usage ledger: every API call Claude Code has made on this Mac, from
// every kind of session (the daemon's, the terminal's, the desktop app's,
// Remote Control's), read out of Claude Code's own transcripts under
// ~/.claude/projects. Each transcript line for an API response repeats the
// response's `message.id` and `usage` once per content block, so the ledger
// keeps one row per message id; summed that way it matches the CLI's own
// counters exactly. Around the calls it keeps the prompts, the tool calls
// (with the commands that commit, build, test and ship, and how they went),
// interrupts and turn times. Files are read from where the last scan left
// off, so after the first pass only appended lines cost anything.
//
// Codex's calls are in the same ledger, read from Codex's own session files (codexusage.ts).
import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Store } from "./db.js";
import { projectPath } from "./projectpath.js";
import { applyCodexLine, newCodexFile, type CodexFile, type CodexLimits } from "./codexusage.js";
import { costOf, priceFor } from "./pricing.js";

/** How long the scan reads before letting the event loop run. */
const SCAN_SLICE_MS = 20;

/** Who was driving: the phone (a daemon session), the terminal, the desktop app, or Remote Control from claude.ai. */
export type Source = "phone" | "terminal" | "desktop" | "remote" | "other";

/** What a Bash command was for, when it was one of the pipeline's. */
export type Stage = "commit" | "build" | "test" | "archive" | "testflight" | "deploy" | "push";

export interface LedgerEvents {
  /** New lines were read; the phone's stats are stale. */
  changed: [];
  /** A Codex session file said where the plan's limits stand (newly written lines only, not old history). */
  codexLimits: [CodexLimits];
}

interface SessionSeen {
  cwd: string;
  source: Source;
  /** The source came from a line that said who was driving (or the daemon's list), not a guess. */
  sourceKnown: boolean;
  titled: boolean;
}

type Json = Record<string, unknown>;

export function stageOf(command: string): Stage | null {
  if (/\bgit\s+commit\b/.test(command)) return "commit";
  if (/\bgit\s+push\b/.test(command)) return "push";
  if (/testflight\.sh|\baltool\b.*--upload|notarytool\s+submit/.test(command)) return "testflight";
  if (/\bxcodebuild\b/.test(command)) {
    const words = command.split(/\s+/);
    if (words.includes("test")) return "test";
    if (words.includes("archive")) return "archive";
    return "build";
  }
  if (/\bnpm\s+(run\s+)?test\b|\bpytest\b|\bvitest\b|\bjest\b|\bswift\s+test\b|\bnode\s+--test\b|\bgo\s+test\b|\bcargo\s+test\b/.test(command)) return "test";
  if (/\bnpm\s+run\s+build\b|\bswift\s+build\b|\bcargo\s+build\b|\bgo\s+build\b|\btsc\b|\bxcodegen\b/.test(command)) return "build";
  if (/\bdeploy\b|\bwrangler\b|\bvercel\b|\bfly\s+deploy\b|\blaunchctl\s+(load|bootstrap|kickstart)\b/.test(command)) return "deploy";
  return null;
}

/** The local calendar day of an instant, as the phone groups them. */
export function localDay(ts: string | Date): string {
  const d = typeof ts === "string" ? new Date(ts) : ts;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function sourceOf(line: Json, daemonIds: Set<string>, sessionId: string): Source {
  if (daemonIds.has(sessionId)) return "phone";
  switch (line.entrypoint) {
    case "cli":
      return "terminal";
    case "claude-desktop":
      return "desktop";
    case "sdk-cli":
      // The SDK entry point that isn't the daemon: Remote Control (`claude --sdk-url`).
      return "remote";
    default:
      // Lines synced in from claude.ai carry no version or entry point at all.
      return typeof line.version === "string" ? "other" : "remote";
  }
}

const roots = new Map<string, string>();

/** The repo a directory is in (the nearest parent with a .git), so a session's `cd`s don't split a project. */
export function projectRoot(cwd: string): string {
  const cached = roots.get(cwd);
  if (cached) return cached;
  let dir = cwd;
  let root = cwd;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      root = dir;
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  root = projectPath(root);
  roots.set(cwd, root);
  return root;
}

export function titleFrom(text: string): string | null {
  const first = text.trim().split("\n").find((l) => l.trim()) ?? "";
  if (!first) return null;
  return first.length > 72 ? first.slice(0, 71).trimEnd() + "…" : first;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

const CLAUDE_ROOT = path.join(os.homedir(), ".claude", "projects");
/** Limits older than this when read are history (a first scan, a file caught up on), not news for the gauge. */
const LIMITS_NEWS_MS = 10 * 60 * 1000;

/**
 * Puts a price on what was kept before its model had one here: a model an agent starts running
 * ahead of its row in pricing.ts leaves its calls in the ledger, and its turns in a session's
 * stream, with tokens and no dollars. Once the row is in, the next start fills them in: the
 * ledger's calls, and the turn-end lines of the agents whose dollars are worked out here (Claude
 * Code says its own). A turn kept that way is priced whole at its one model.
 */
export function reprice(db: DatabaseSync): { calls: number; turns: number } {
  let calls = 0;
  for (const { model } of db.prepare(`SELECT DISTINCT model FROM usage WHERE cost_usd IS NULL`).all() as { model: string }[]) {
    const p = priceFor(model);
    if (!p) continue;
    calls += Number(
      db.prepare(`UPDATE usage SET cost_usd = (input * ? + output * ? + cache_read * ? + cache_write_5m * ? + cache_write_1h * ?) / 1000000.0 WHERE model = ? AND cost_usd IS NULL`)
        .run(p.input, p.output, p.cacheRead, p.cacheWrite5m, p.cacheWrite1h, model).changes,
    );
  }
  let turns = 0;
  const unpriced = db
    .prepare(
      `SELECT e.seq, e.json FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE s.agent IS NOT NULL AND s.agent != 'claude' AND e.type = 'result' AND json_extract(e.json, '$.total_cost_usd') IS NULL`,
    )
    .all() as { seq: number; json: string }[];
  for (const row of unpriced) {
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(row.json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const usage = (line.usage ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const tokens = { input: n(usage.input_tokens), output: n(usage.output_tokens), cacheRead: n(usage.cache_read_input_tokens), cacheWrite5m: n(usage.cache_creation_input_tokens), cacheWrite1h: 0 };
    const model = Object.keys((line.modelUsage ?? {}) as object)[0];
    const cost = model && tokens.input + tokens.output + tokens.cacheRead > 0 ? costOf(model, tokens) : null;
    if (cost === null) continue;
    turns += Number(db.prepare(`UPDATE events SET json = json_set(json, '$.total_cost_usd', ?) WHERE seq = ?`).run(cost, row.seq).changes);
  }
  return { calls, turns };
}

export class UsageLedger extends EventEmitter<LedgerEvents> {
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pending: NodeJS.Timeout | null = null;
  private scanning: Promise<number> | null = null;
  private codexWatcher: fs.FSWatcher | null = null;
  /** Codex's session files, or null to leave them out. */
  readonly codexRoot: string | null;

  /** `codexRoot`: Codex's sessions folder. Left out, it is Codex's own beside Claude Code's own, and none beside a `root` given (a test's). */
  constructor(
    private readonly store: Store,
    readonly root = CLAUDE_ROOT,
    codexRoot?: string | null,
  ) {
    super();
    this.codexRoot = codexRoot !== undefined ? codexRoot : root === CLAUDE_ROOT ? path.join(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "sessions") : null;
  }

  /** The first scan, then the folder watched and a slow sweep in case the watch misses one. */
  start(): void {
    try {
      const { calls, turns } = reprice(this.store.db);
      if (calls + turns > 0) console.log(`usage: priced ${calls} calls and ${turns} turns kept before their model had a price`);
    } catch (err) {
      console.error("usage: couldn't price what was kept without one:", err);
    }
    void this.scan().then((rows) => console.log(`usage: ledger up to date (${rows} new rows from ${this.root})`));
    try {
      this.watcher = fs.watch(this.root, { recursive: true }, () => this.schedule());
      this.watcher.on("error", (err) => console.error("usage: watch failed:", err));
    } catch (err) {
      console.error("usage: can't watch the transcripts:", err);
    }
    try {
      if (this.codexRoot && fs.existsSync(this.codexRoot)) {
        this.codexWatcher = fs.watch(this.codexRoot, { recursive: true }, () => this.schedule());
        this.codexWatcher.on("error", (err) => console.error("usage: watch failed:", err));
      }
    } catch (err) {
      console.error("usage: can't watch Codex's sessions:", err);
    }
    this.timer = setInterval(() => this.schedule(), 60_000);
    this.timer.unref();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    this.codexWatcher?.close();
    this.codexWatcher = null;
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
  }

  /**
   * A scan soon after a change, and no later for more changes coming: while one session writes
   * without pause (a long turn), another's lines (a Codex turn's limits, for its gauge) are still
   * read within a second and a half. It used to wait for a pause in every session at once.
   */
  private schedule(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      void this.scan();
    }, 1500);
    this.pending.unref();
  }

  /** Read whatever is new in every transcript. Resolves to the number of rows added. */
  scan(): Promise<number> {
    if (this.scanning) return this.scanning;
    // The reading itself is synchronous, so the guard is cleared once the promise settles, not
    // inside the body (which would run before the promise is even assigned).
    const run = (async () => {
      let added = 0;
      try {
        const daemonIds = new Set((this.store.db.prepare(`SELECT id FROM sessions`).all() as { id: string }[]).map((r) => r.id));
        // Each file is read in one go, but between files the event loop gets a turn every so often, so
        // a first scan of a big ~/.claude doesn't hold up the phone's requests and stream.
        let since = Date.now();
        for (const file of [...this.transcripts(), ...this.codexFiles()]) {
          added += this.scanFile(file, daemonIds);
          if (Date.now() - since > SCAN_SLICE_MS) {
            await new Promise((resolve) => setImmediate(resolve));
            since = Date.now();
          }
        }
      } catch (err) {
        console.error("usage: scan failed:", err);
      }
      if (added > 0) this.emit("changed");
      return added;
    })();
    this.scanning = run.finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  /** Every transcript: `<project>/<session>.jsonl` and the subagents' under `<project>/<session>/subagents/`. */
  private transcripts(): string[] {
    const out: string[] = [];
    if (!fs.existsSync(this.root)) return out;
    const walk = (dir: string, depth: number) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
        else if (e.isDirectory() && depth < 3 && e.name !== "memory" && e.name !== "tool-results") walk(p, depth + 1);
      }
    };
    walk(this.root, 0);
    return out;
  }

  /** Codex's session files: `<year>/<month>/<day>/rollout-….jsonl`. */
  private codexFiles(): string[] {
    const out: string[] = [];
    if (!this.codexRoot || !fs.existsSync(this.codexRoot)) return out;
    const walk = (dir: string, depth: number) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
        else if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      }
    };
    walk(this.codexRoot, 0);
    return out;
  }

  /** What a Codex file has said so far (codexusage.ts), kept beside how far it has been read. */
  private codexState(file: string, fresh: boolean): CodexFile {
    const row = fresh ? undefined : (this.store.db.prepare(`SELECT thread, session_id, cwd, source, model, titled FROM codex_files WHERE path = ?`).get(file) as { thread: string | null; session_id: string | null; cwd: string | null; source: Source; model: string | null; titled: number } | undefined);
    return row ? { thread: row.thread, sessionId: row.session_id, cwd: row.cwd, source: row.source, model: row.model, titled: row.titled === 1 } : newCodexFile();
  }

  /** A conversation the daemon started goes by the daemon's session id; rows kept under Codex's own id before that was known follow. */
  private codexOwn(f: CodexFile): void {
    if (!f.thread) return;
    const db = this.store.db;
    const own = (db.prepare(`SELECT id FROM sessions WHERE agent_thread = ?`).get(f.thread) as { id: string } | undefined)?.id ?? f.thread;
    if (own === f.sessionId) return;
    if (f.sessionId) {
      for (const table of ["usage", "activity"]) db.prepare(`UPDATE ${table} SET session_id = ? WHERE session_id = ?`).run(own, f.sessionId);
      db.prepare(`UPDATE OR REPLACE transcripts SET session_id = ? WHERE session_id = ?`).run(own, f.sessionId);
    }
    f.sessionId = own;
  }

  private scanFile(file: string, daemonIds: Set<string>): number {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return 0;
    }
    const db = this.store.db;
    const known = db.prepare(`SELECT offset, size, mtime FROM usage_files WHERE path = ?`).get(file) as { offset: number; size: number; mtime: number } | undefined;
    if (known && known.size === stat.size && known.mtime === stat.mtimeMs) return 0;
    let offset = known && known.offset <= stat.size ? known.offset : 0;
    const codex = this.codexRoot !== null && file.startsWith(this.codexRoot + path.sep) ? this.codexState(file, offset === 0) : null;
    const limits: CodexLimits[] = [];
    if (stat.size === offset) {
      db.prepare(`INSERT OR REPLACE INTO usage_files (path, offset, size, mtime) VALUES (?, ?, ?, ?)`).run(file, offset, stat.size, stat.mtimeMs);
      return 0;
    }
    const fd = fs.openSync(file, "r");
    let buffer: Buffer;
    try {
      buffer = Buffer.alloc(stat.size - offset);
      fs.readSync(fd, buffer, 0, buffer.length, offset);
    } finally {
      fs.closeSync(fd);
    }
    // Only whole lines: the last one may still be being written.
    const end = buffer.lastIndexOf(0x0a);
    let added = 0;
    if (end >= 0) {
      const text = buffer.toString("utf8", 0, end + 1);
      const seen = new Map<string, SessionSeen>();
      db.exec("BEGIN");
      try {
        for (const raw of text.split("\n")) {
          if (!raw) continue;
          let line: Json;
          try {
            line = JSON.parse(raw) as Json;
          } catch {
            continue;
          }
          if (codex) {
            added += applyCodexLine(db, line, codex, (l) => limits.push(l));
            // Its first line names the conversation: from there its rows go under the daemon's id for it.
            if (line.type === "session_meta") this.codexOwn(codex);
          } else added += this.apply(line, file, daemonIds, seen);
        }
        if (codex) {
          this.codexOwn(codex);
          db.prepare(`INSERT OR REPLACE INTO codex_files (path, thread, session_id, cwd, source, model, titled) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(file, codex.thread, codex.sessionId, codex.cwd, codex.source, codex.model, codex.titled ? 1 : 0);
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      offset += end + 1;
    }
    const news = limits.at(-1);
    if (news && Date.now() - Date.parse(news.at) < LIMITS_NEWS_MS) this.emit("codexLimits", news);
    db.prepare(`INSERT OR REPLACE INTO usage_files (path, offset, size, mtime) VALUES (?, ?, ?, ?)`).run(file, offset, stat.size, stat.mtimeMs);
    return added;
  }

  /** One transcript line into the ledger. Returns how many rows it added. */
  private apply(line: Json, file: string, daemonIds: Set<string>, seen: Map<string, SessionSeen>): number {
    const type = line.type;
    const sessionId = typeof line.sessionId === "string" ? line.sessionId : path.basename(file, ".jsonl");
    const ts = typeof line.timestamp === "string" ? line.timestamp : null;
    const db = this.store.db;

    // Titles the CLI or the user gave the session, whenever they appear.
    if (type === "ai-title" || type === "custom-title") {
      const title = [line.title, line.customTitle, line.aiTitle].find((t): t is string => typeof t === "string" && t.trim().length > 0);
      if (title) db.prepare(`UPDATE transcripts SET title = ? WHERE session_id = ?`).run(title.trim(), sessionId);
      return 0;
    }
    if (!ts) return 0;

    // A subagent's lines count as usage, but its prompts are Claude's, not the user's.
    const sidechain = line.isSidechain === true;
    let s = seen.get(sessionId);
    if (!s || (typeof line.cwd === "string" && !sidechain)) {
      s = {
        cwd: typeof line.cwd === "string" ? projectRoot(line.cwd) : (s?.cwd ?? path.basename(path.dirname(file))),
        source: s?.source ?? sourceOf(line, daemonIds, sessionId),
        sourceKnown: s?.sourceKnown ?? (daemonIds.has(sessionId) || typeof line.entrypoint === "string"),
        titled: s?.titled ?? false,
      };
      seen.set(sessionId, s);
    }
    if (!s.sourceKnown && (daemonIds.has(sessionId) || typeof line.entrypoint === "string")) {
      // The first lines said nothing about who was driving; this one does. Rows already kept follow.
      s.source = sourceOf(line, daemonIds, sessionId);
      s.sourceKnown = true;
      for (const table of ["usage", "activity", "transcripts"]) db.prepare(`UPDATE ${table} SET source = ? WHERE session_id = ?`).run(s.source, sessionId);
    }
    const day = localDay(ts);
    const touch = (title: string | null) => {
      if (sidechain) return;
      db.prepare(
        `INSERT INTO transcripts (session_id, cwd, source, title, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           cwd = excluded.cwd, source = excluded.source,
           title = coalesce(transcripts.title, excluded.title),
           first_ts = min(transcripts.first_ts, excluded.first_ts),
           last_ts = max(transcripts.last_ts, excluded.last_ts)`,
      ).run(sessionId, s!.cwd, s!.source, title, ts, ts);
    };

    if (type === "assistant") {
      const message = line.message as Json | undefined;
      const usage = message?.usage as Json | undefined;
      const id = message?.id;
      const model = message?.model;
      if (!usage || typeof id !== "string" || typeof model !== "string" || model === "<synthetic>") return 0;
      let added = 0;
      const creation = usage.cache_creation as Json | undefined;
      const tokens = {
        input: num(usage.input_tokens),
        output: num(usage.output_tokens),
        cacheRead: num(usage.cache_read_input_tokens),
        cacheWrite5m: num(creation?.ephemeral_5m_input_tokens),
        cacheWrite1h: num(creation?.ephemeral_1h_input_tokens),
      };
      // Older lines say only how much was written, not for how long: the CLI uses the hour.
      if (tokens.cacheWrite5m + tokens.cacheWrite1h === 0) tokens.cacheWrite1h = num(usage.cache_creation_input_tokens);
      const thinking = num((usage.output_tokens_details as Json | undefined)?.thinking_tokens);
      const r = db
        .prepare(
          `INSERT OR IGNORE INTO usage (id, session_id, cwd, source, model, ts, day, input, output, cache_read, cache_write_5m, cache_write_1h, thinking, cost_usd, sidechain)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, sessionId, s.cwd, s.source, model, ts, day, tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite5m, tokens.cacheWrite1h, thinking, costOf(model, tokens), sidechain ? 1 : 0);
      added += Number(r.changes);
      touch(null);
      const content = message?.content;
      if (Array.isArray(content)) {
        for (const block of content as Json[]) {
          if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
          const tool = typeof block.name === "string" ? block.name : "tool";
          const command = (block.input as Json | undefined)?.command;
          const stage = tool === "Bash" && typeof command === "string" ? stageOf(command) : null;
          const t = db
            .prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind, tool, stage) VALUES (?, ?, ?, ?, ?, ?, 'tool', ?, ?)`)
            .run(block.id, sessionId, s.cwd, s.source, ts, day, tool, stage);
          added += Number(t.changes);
        }
      }
      return added;
    }

    if (type === "user") {
      if (line.isMeta === true || sidechain) return 0;
      const message = line.message as Json | undefined;
      const content = message?.content;
      let text: string | null = null;
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        const blocks = content as Json[];
        const results = blocks.filter((b) => b?.type === "tool_result");
        if (results.length > 0) {
          for (const b of results) {
            if (typeof b.tool_use_id !== "string") continue;
            db.prepare(`UPDATE activity SET ok = ?, done_ts = ? WHERE id = ? AND kind = 'tool'`).run(b.is_error === true ? 0 : 1, ts, b.tool_use_id);
          }
          return 0;
        }
        text = blocks
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text as string)
          .join("\n");
      }
      if (text === null) return 0;
      const trimmed = text.trim();
      const uuid = typeof line.uuid === "string" ? line.uuid : `${sessionId}-${ts}`;
      if (trimmed.includes("[Request interrupted by user")) {
        touch(null);
        return Number(db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind) VALUES (?, ?, ?, ?, ?, ?, 'interrupt')`).run(uuid, sessionId, s.cwd, s.source, ts, day).changes);
      }
      // The CLI's own notes (<local-command-stdout>, <command-name>, <system-reminder>) aren't prompts.
      if (!trimmed || trimmed.startsWith("<")) return 0;
      touch(s.titled ? null : titleFrom(trimmed));
      s.titled = true;
      return Number(db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind) VALUES (?, ?, ?, ?, ?, ?, 'prompt')`).run(uuid, sessionId, s.cwd, s.source, ts, day).changes);
    }

    if (type === "system" && line.subtype === "turn_duration" && typeof line.durationMs === "number") {
      const uuid = typeof line.uuid === "string" ? line.uuid : `${sessionId}-turn-${ts}`;
      return Number(
        db
          .prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind, value) VALUES (?, ?, ?, ?, ?, ?, 'turn', ?)`)
          .run(uuid, sessionId, s.cwd, s.source, ts, day, Math.round(line.durationMs)).changes,
      );
    }
    return 0;
  }
}
