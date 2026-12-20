// Codex's side of the usage ledger (usage.ts): every API call Codex has made on this Mac, from any
// kind of session (the phone's, its terminal, its desktop app), read out of Codex's own session
// files under ~/.codex/sessions (CODEX_HOME). A file is one conversation, one JSON line at a time:
//
//   session_meta          the conversation's id, its folder, and who started it (`originator`)
//   turn_context          the model the turn runs on
//   token_usage_record    one API response: its id and its tokens
//   response_item         a `message` of the user's (a prompt), a tool call and its output
//   event_msg             task_complete (a turn's length), turn_aborted (an interrupt), and
//                         token_count, which also carries the plan's limits as Codex last heard them
//
// Unlike Claude Code's transcript, a line doesn't say which conversation or model it belongs to:
// that is in the lines before it. So what has been learned of a file is kept beside how far it has
// been read (`codex_files`), and a scan that picks up mid-file carries on from there.
//
// A conversation the daemon started is known by the daemon's own session id (its Codex thread id is
// `sessions.agent_thread`), so the phone's Stats name it as the session list does.
import type { DatabaseSync } from "node:sqlite";
import { costOf } from "./pricing.js";
import { localDay, projectRoot, stageOf, titleFrom, type Source } from "./usage.js";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** What is known of a Codex session file from the lines read so far. */
export interface CodexFile {
  /** Codex's own id for the conversation. */
  thread: string | null;
  /** The id its rows are kept under: the daemon's session, when it is one of the daemon's. */
  sessionId: string | null;
  cwd: string | null;
  source: Source;
  model: string | null;
  titled: boolean;
}

export const newCodexFile = (): CodexFile => ({ thread: null, sessionId: null, cwd: null, source: "other", model: null, titled: false });

/** The plan's limits as a Codex session file last said them: shares 0…1, resets in unix seconds. */
export interface CodexLimits {
  thread: string;
  at: string;
  fiveHour: { utilization: number; resetsAt: number | null } | null;
  sevenDay: { utilization: number; resetsAt: number | null } | null;
}

/** Who was driving, from the name the client gave Codex when it started the conversation. */
export function codexSource(originator: string | null): Source {
  const o = (originator ?? "").toLowerCase();
  if (o === "vibemachine") return "phone";
  if (/desktop|vscode|ide|app/.test(o)) return "desktop";
  if (/cli|tui|exec|terminal/.test(o)) return "terminal";
  return "other";
}

/** A `token_count` line's limits; null when it carries none. The windows are told apart by their length. */
export function codexLimits(payload: Json, thread: string, at: string): CodexLimits | null {
  const limits = obj(payload.rate_limits);
  const read = (w: unknown) => {
    const o = obj(w);
    return typeof o.used_percent === "number" ? { minutes: num(o.window_minutes), utilization: Math.min(Math.max(o.used_percent / 100, 0), 1), resetsAt: typeof o.resets_at === "number" ? o.resets_at : null } : null;
  };
  const windows = [read(limits.primary), read(limits.secondary)].filter((w) => w !== null);
  if (windows.length === 0) return null;
  const pick = (minutes: number) => {
    const w = windows.find((x) => x.minutes === minutes);
    return w ? { utilization: w.utilization, resetsAt: w.resetsAt } : null;
  };
  const fiveHour = pick(300), sevenDay = pick(7 * 24 * 60);
  return fiveHour || sevenDay ? { thread, at, fiveHour, sevenDay } : null;
}

/**
 * Antigravity's limits, from `agy usage --json` (its own command for them; nothing of the kind
 * comes over the protocol): each bucket's share left, by its window. Null when it says none.
 */
export function antigravityLimits(said: unknown, at: string): CodexLimits | null {
  const groups = obj(obj(obj(said).command).data).groups;
  const buckets = (Array.isArray(groups) ? groups.map(obj) : []).flatMap((g) => (Array.isArray(g.buckets) ? g.buckets.map(obj) : []));
  const read = (match: RegExp) => {
    // Several model groups each have their own: the one most used is the one that bites first.
    const found = buckets.filter((b) => match.test(`${str(b.window) ?? ""} ${str(b.id) ?? ""}`) && typeof b.remaining_fraction === "number");
    if (found.length === 0) return null;
    const least = found.reduce((a, b) => ((b.remaining_fraction as number) < (a.remaining_fraction as number) ? b : a));
    const reset = Date.parse(str(least.reset_time) ?? "");
    return { utilization: Math.min(Math.max(1 - (least.remaining_fraction as number), 0), 1), resetsAt: Number.isFinite(reset) && reset > 0 ? Math.round(reset / 1000) : null }; // a window not yet opened says 1970
  };
  const fiveHour = read(/five|5[-_ ]?h/i), sevenDay = read(/week/i);
  return fiveHour || sevenDay ? { thread: "", at, fiveHour, sevenDay } : null;
}

/** The limits as the line Claude Code writes for its own (`rate_limit_event`), marked as that agent's. */
export function limitsLine(l: CodexLimits, agent = "codex"): Json {
  const window = (w: CodexLimits["fiveHour"]) => (w ? { utilization: w.utilization, ...(w.resetsAt !== null ? { resetsAt: w.resetsAt } : {}), status: "allowed" } : undefined);
  const five = window(l.fiveHour), seven = window(l.sevenDay);
  const primary = five ?? seven;
  return {
    type: "rate_limit_event",
    agent,
    rate_limit_info: {
      status: "allowed",
      rateLimitType: five ? "five_hour" : "seven_day",
      ...(primary?.resetsAt != null ? { resetsAt: primary.resetsAt } : {}),
      unifiedWindows: { ...(five ? { five_hour: five } : {}), ...(seven ? { seven_day: seven } : {}) },
    },
  };
}

/** The words of a user's message, or null when it is one of Codex's own notes to itself (`<environment_context>`…). */
function promptText(payload: Json): string | null {
  const text = (Array.isArray(payload.content) ? payload.content.map(obj) : [])
    .filter((c) => c.type === "input_text" && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n")
    .trim();
  return text && !text.startsWith("<") ? text : null;
}

/**
 * One line of a Codex session file into the ledger. Returns how many rows it added; `f` is what the
 * file has said so far and is brought up to date. `limits` hears the plan's limits when a line has them.
 */
export function applyCodexLine(db: DatabaseSync, line: Json, f: CodexFile, limits?: (l: CodexLimits) => void): number {
  const type = line.type;
  const ts = str(line.timestamp);
  const payload = obj(line.payload);

  if (type === "session_meta") {
    f.thread = str(payload.id) ?? str(payload.session_id) ?? f.thread;
    f.sessionId = f.thread;
    f.cwd = str(payload.cwd) ? projectRoot(payload.cwd as string) : f.cwd;
    f.source = codexSource(str(payload.originator));
    return 0;
  }
  if (type === "turn_context") {
    f.model = str(payload.model) ?? f.model;
    if (str(payload.cwd)) f.cwd = projectRoot(payload.cwd as string);
    return 0;
  }
  if (!ts || !f.sessionId || !f.cwd) return 0;
  const { sessionId, cwd, source } = f;
  const day = localDay(ts);
  const ordinal = typeof line.ordinal === "number" ? line.ordinal : ts;
  const touch = (title: string | null) =>
    db.prepare(
      `INSERT INTO transcripts (session_id, cwd, source, title, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         cwd = excluded.cwd, source = excluded.source,
         title = coalesce(transcripts.title, excluded.title),
         first_ts = min(transcripts.first_ts, excluded.first_ts),
         last_ts = max(transcripts.last_ts, excluded.last_ts)`,
    ).run(sessionId, cwd, source, title, ts, ts);
  const activity = (id: string, kind: string, extra: { tool?: string; stage?: string | null; value?: number } = {}) =>
    Number(
      db
        .prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind, tool, stage, value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, sessionId, cwd, source, ts, day, kind, extra.tool ?? null, extra.stage ?? null, extra.value ?? null).changes,
    );

  if (type === "token_usage_record") {
    const usage = obj(payload.usage);
    const model = f.model ?? "codex";
    // OpenAI counts what was read from (and written to) its cache inside the input; the ledger keeps them apart.
    const cached = num(usage.cached_input_tokens), written = num(usage.cache_write_input_tokens);
    const tokens = { input: Math.max(0, num(usage.input_tokens) - cached - written), output: num(usage.output_tokens), cacheRead: cached, cacheWrite5m: written, cacheWrite1h: 0 };
    if (tokens.input + tokens.output + cached + written === 0) return 0;
    const id = str(payload.response_id) ?? `${f.thread}-${ordinal}`;
    const r = db
      .prepare(
        `INSERT OR IGNORE INTO usage (id, session_id, cwd, source, model, ts, day, input, output, cache_read, cache_write_5m, cache_write_1h, thinking, cost_usd, sidechain, agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'codex')`,
      )
      .run(id, sessionId, cwd, source, model, ts, day, tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite5m, tokens.cacheWrite1h, num(usage.reasoning_output_tokens), costOf(model, tokens));
    touch(null);
    return Number(r.changes);
  }

  if (type === "response_item") {
    if (payload.type === "message" && payload.role === "user") {
      const text = promptText(payload);
      if (text === null) return 0;
      touch(f.titled ? null : titleFrom(text));
      f.titled = true;
      return activity(str(payload.id) ?? `${f.thread}-${ordinal}`, "prompt");
    }
    // Codex's tools are scripts it writes (`exec`); what one was for is read from its text.
    if (typeof payload.type === "string" && payload.type.endsWith("_call") && str(payload.call_id)) {
      const said = typeof payload.input === "string" ? payload.input : typeof payload.arguments === "string" ? payload.arguments : "";
      return activity(payload.call_id as string, "tool", { tool: str(payload.name) ?? "tool", stage: stageOf(said) });
    }
    if (typeof payload.type === "string" && payload.type.endsWith("_call_output") && str(payload.call_id)) {
      // When it finished. Whether it went well isn't said in a form to trust, so `ok` stays unknown.
      db.prepare(`UPDATE activity SET done_ts = ? WHERE id = ? AND kind = 'tool'`).run(ts, payload.call_id as string);
    }
    return 0;
  }

  if (type === "event_msg") {
    if (payload.type === "task_complete" && typeof payload.duration_ms === "number") {
      return activity(`${str(payload.turn_id) ?? `${f.thread}-${ordinal}`}-turn`, "turn", { value: Math.round(payload.duration_ms) });
    }
    if (payload.type === "turn_aborted") {
      touch(null);
      return activity(`${str(payload.turn_id) ?? `${f.thread}-${ordinal}`}-interrupt`, "interrupt");
    }
    if (payload.type === "token_count" && limits && f.thread) {
      const l = codexLimits(payload, f.thread, ts);
      if (l) limits(l);
    }
  }
  return 0;
}

/**
 * The ledger for an agent whose own files aren't read (`AcpAgent.ledger` "turns": Antigravity): one
 * line of a session the daemon runs, as the session manager stores it, into the same tables. The
 * prompt, each tool call and how it went, and at the turn's end its tokens and length. Only the
 * daemon's sessions are counted this way; the agent's sessions from a terminal are not.
 */
export function applyTurnLine(db: DatabaseSync, session: { id: string; cwd: string; agent?: string }, line: Json, now = new Date()): number {
  const ts = now.toISOString(), day = localDay(now);
  const cwd = projectRoot(session.cwd), source: Source = "phone";
  const id = str(line.uuid) ?? `${session.id}-${ts}`;
  const touch = (title: string | null) =>
    db.prepare(
      `INSERT INTO transcripts (session_id, cwd, source, title, first_ts, last_ts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET title = coalesce(transcripts.title, excluded.title), last_ts = max(transcripts.last_ts, excluded.last_ts)`,
    ).run(session.id, cwd, source, title, ts, ts);
  const content = obj(line.message).content;
  const blocks = Array.isArray(content) ? content.map(obj) : [];
  if (line.type === "user" && line.isReplay === true) {
    const text = typeof content === "string" ? content : blocks.filter((b) => b.type === "text").map((b) => str(b.text) ?? "").join("\n");
    touch(text.trim() ? titleFrom(text.trim()) : null);
    return Number(db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind) VALUES (?, ?, ?, ?, ?, ?, 'prompt')`).run(id, session.id, cwd, source, ts, day).changes);
  }
  if (line.type === "user") {
    let added = 0;
    for (const b of blocks) {
      if (b.type === "tool_result" && str(b.tool_use_id)) db.prepare(`UPDATE activity SET ok = ?, done_ts = ? WHERE id = ? AND kind = 'tool'`).run(b.is_error === true ? 0 : 1, ts, b.tool_use_id as string);
      if (b.type === "text" && (str(b.text) ?? "").includes("[Request interrupted by user")) {
        added += Number(db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind) VALUES (?, ?, ?, ?, ?, ?, 'interrupt')`).run(id, session.id, cwd, source, ts, day).changes);
      }
    }
    return added;
  }
  if (line.type === "assistant") {
    let added = 0;
    for (const b of blocks) {
      if (b.type !== "tool_use" || !str(b.id) || b.name === "TodoWrite") continue;
      const command = str(obj(b.input).command);
      added += Number(
        db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind, tool, stage) VALUES (?, ?, ?, ?, ?, ?, 'tool', ?, ?)`)
          .run(b.id as string, session.id, cwd, source, ts, day, str(b.name) ?? "tool", b.name === "Bash" && command ? stageOf(command) : null).changes,
      );
    }
    return added;
  }
  if (line.type === "result") {
    const usage = obj(line.usage);
    const model = Object.keys(obj(line.modelUsage))[0] ?? "unknown";
    const tokens = { input: num(usage.input_tokens), output: num(usage.output_tokens), cacheRead: num(usage.cache_read_input_tokens), cacheWrite5m: num(usage.cache_creation_input_tokens), cacheWrite1h: 0 };
    let added = 0;
    if (tokens.input + tokens.output + tokens.cacheRead > 0) {
      added += Number(
        db.prepare(
          `INSERT OR IGNORE INTO usage (id, session_id, cwd, source, model, ts, day, input, output, cache_read, cache_write_5m, cache_write_1h, thinking, cost_usd, sidechain, agent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        ).run(id, session.id, cwd, source, model, ts, day, tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite5m, 0, num(usage.thinking_tokens), typeof line.total_cost_usd === "number" ? line.total_cost_usd : costOf(model, tokens), session.agent ?? "antigravity").changes,
      );
      touch(null);
    }
    if (typeof line.duration_ms === "number" && line.duration_ms > 0) {
      added += Number(db.prepare(`INSERT OR IGNORE INTO activity (id, session_id, cwd, source, ts, day, kind, value) VALUES (?, ?, ?, ?, ?, ?, 'turn', ?)`).run(`${id}-turn`, session.id, cwd, source, ts, day, Math.round(line.duration_ms)).changes);
    }
    return added;
  }
  return 0;
}
