// Search the same visible text as Board previews, across every retained turn.
import { setImmediate as yieldToServer } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { conversationMessage } from "./brief.js";
import type { Store } from "./db.js";

type Scope = "all" | "prompts" | "responses";
type Role = "user" | "assistant";
type Match = { session_id: string; seq: number; role: Role; snippet: string; sequences: number[] };
const CURSOR = "conversation_search_seq";

/** Never pass FTS operators through from the text field. Each unquoted
 * keyword is a prefix. Double quotes (including iPhone smart quotes)
 * request adjacent whole words. An unfinished quote reaches the end. */
function expression(query: string): string {
  const terms = new Set<string>();
  for (const part of query.replace(/[“”]/g, '"').replaceAll("\0", " ").matchAll(/"([^"]*)"?|([^\s"]+)/g)) {
    const value = (part[1] ?? part[2]!).trim();
    if (/[\p{L}\p{N}\p{Co}]/u.test(value)) terms.add(`"${value}"${part[1] === undefined ? "*" : ""}`);
  }
  return [...terms].join(" AND ");
}

/** FTS counts words. Bound characters too, keeping the first match in view
 * even when it follows a long identifier or a block of punctuation. */
function preview(raw: string): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  const start = Math.max(0, compact.indexOf("\x01") - 60);
  const text = compact.replaceAll("\x01", "");
  const slice = text.slice(start, start + 220).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return (start ? "…" : "") + slice + (start + 220 < text.length ? "…" : "");
}

export class ConversationSearch {
  private next: NodeJS.Immediate | undefined;
  private ready = false;

  constructor(private readonly store: Store) {}

  /** Runs at startup and on new messages. Don't hold up a live stream for
   * the initial history, or let a search index error interrupt a turn. */
  schedule(): void {
    this.next ??= setImmediate(() => {
      this.next = undefined;
      try {
        if (this.advance()) this.schedule();
      } catch (error) {
        console.error("session search indexing failed:", error);
      }
    });
  }

  stop(): void {
    clearImmediate(this.next);
    this.next = undefined;
  }

  /** The event log is append-only apart from expired streaming deltas. Commit
   * each page with its cursor so an interrupted build resumes where it stopped.
   * The index is additive and doesn't change the existing events schema. */
  private advance(): boolean {
    const { db } = this.store;
    if (!this.ready) {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS conversation_search USING fts5(
        session_id UNINDEXED, role, body, tokenize = 'unicode61 remove_diacritics 2', prefix = '1 2 3'
      )`);
      this.ready = true;
    }
    const latest = Number(db.prepare("SELECT max(seq) AS seq FROM events").get()!.seq);
    let cursor = Number(this.store.getSetting(CURSOR));
    if (cursor >= latest) return false;
    const rows = db.prepare(`
      SELECT seq, session_id, CASE WHEN type IN ('user','assistant') THEN json END AS message
      FROM events WHERE seq > ? ORDER BY seq LIMIT 512
    `);
    const add = db.prepare("INSERT INTO conversation_search(rowid, session_id, role, body) VALUES (?, ?, ?, ?)");
    const until = performance.now() + 6;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows.iterate(cursor)) {
        cursor = Number(row.seq);
        if (typeof row.message === "string") {
          const message = conversationMessage(this.store, row.session_id as string, row.message);
          if (message?.text) add.run(cursor, row.session_id!, message.role, message.text.replace(/[\0\x01]/g, " "));
        }
        if (performance.now() >= until) break;
      }
      this.store.setSetting(CURSOR, String(cursor));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return cursor < latest;
  }

  /** Prompt hits come first, then replies, newest first within each. Make
   * a preview only for the first hit. The rest are just jump destinations.
   * Include archived sessions so the Board can apply its own filters. */
  async find(query: string, scope: Scope, cancelled = () => false) {
    const terms = expression(query);
    if (!terms) return { matches: [], indexing: false };
    const indexing = this.advance();
    if (indexing) this.schedule();
    const last = Number(this.store.getSetting(CURSOR));
    const matches = new Map<string, Match>();
    const roles: Role[] = scope === "prompts" ? ["user"] : scope === "responses" ? ["assistant"] : ["user", "assistant"];
    // A common word may have thousands of hits. Yield periodically with
    // the read cursor on a separate connection so indexing can continue.
    const file = this.store.db.location();
    const db = file ? new DatabaseSync(file, { readOnly: true }) : this.store.db;
    try {
      // Let SQLite skip repeated snippets during the same scan. Re-running
      // a broad prefix query for each session is particularly expensive.
      // In-memory stores share their connection, so keep callbacks off it.
      if (file) db.function("needs_preview", { directOnly: true }, (id) => Number(!matches.has(id as string)));
      // node:sqlite binds JS numbers as REAL. FTS5 may ignore a rowid
      // constraint unless it sees an integer.
      const search = db.prepare(`
        SELECT rowid AS seq, session_id, CASE WHEN ${file ? "needs_preview(session_id)" : "1"}
          THEN snippet(conversation_search, 2, char(1), '', '…', 20) END AS preview
        FROM conversation_search
        WHERE conversation_search MATCH ? AND rowid <= CAST(? AS INTEGER) ORDER BY rowid DESC
      `);
      let until = performance.now() + 6;
      for (const role of roles) {
        for (const row of search.iterate(`role:${role} AND body:(${terms})`, last)) {
          if (performance.now() >= until) {
            await yieldToServer();
            until = performance.now() + 6;
          }
          if (cancelled()) return { matches: [], indexing };
          const id = row.session_id as string;
          const seq = Number(row.seq);
          const match = matches.get(id);
          if (match) match.sequences.push(seq);
          else matches.set(id, { session_id: id, role, seq, snippet: preview(row.preview as string), sequences: [seq] });
        }
      }
    } finally {
      if (file) db.close();
    }
    return { matches: [...matches.values()], indexing };
  }
}
