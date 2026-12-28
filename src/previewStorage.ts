// Manual cleanup is separate from Archive and the regular seven-day sweep.
// Only the daemon's own preview copies are eligible. No client-supplied paths.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldToTurns } from "node:timers/promises";
import type { Store } from "./db.js";
import { CAPTURE_KEEP_MS, clipPath, originalPath, previewComparisons, retainedCaptures, servedPath } from "./preview.js";

export const KEEP_RECENT = 20;
export const ARCHIVE_DAYS = 30;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

type Target = { id: string; session_id: string; path: string; created_at: string; baseline: number };
type Picture = Target & { bytes: number; files: string[]; stamp: string };
interface Group {
  id: string;
  title: string;
  cwd: string;
  archived_at: string | null;
  updated_at: string;
  last_seq: number;
  busy: boolean;
  pictures: Picture[];
}
export type Cleanup = { mode: "trim" | "clear" | "archived"; session_id?: string; token: string };
type Plan = { count: number; bytes: number; sessions: number; token: string };
export class ReviewChanged extends Error {
  constructor() { super("The previews or session changed. Review the current sizes and try again."); }
}

function regularDirectory(dir: string) {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

function managed(root: string, row: Target) {
  if (!uuid.test(row.id) || !uuid.test(row.session_id)) return false;
  const dir = path.join(root, row.session_id);
  return row.path === path.join(dir, row.id + ".png") && regularDirectory(root) && regularDirectory(dir);
}

function inspect(root: string, row: Target): Picture | undefined {
  if (!managed(root, row)) return;
  const files = [];
  let bytes = 0;
  const stamps = [];
  for (const file of [servedPath(row.path), originalPath(row.path), clipPath(row.path), row.path]) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) return; // No links, special files or directories.
    bytes += stat.size;
    files.push(file);
    stamps.push([path.basename(file), stat.ino, stat.mtimeMs, stat.size]);
  }
  if (!files.length) return;
  return { ...row, files, bytes, stamp: JSON.stringify(stamps) };
}

function size(pictures: Picture[]) {
  return { count: pictures.length, bytes: pictures.reduce((sum, p) => sum + p.bytes, 0) };
}

// Manual trimming doesn't reset the seven-day clock. A newer pictured turn
// changes the estimate, so calculate it with the same snapshot as the sizes.
function expiry(pictures: Picture[], retained: Set<string>) {
  let count = 0, first = Infinity, last = -Infinity;
  for (const picture of pictures) {
    if (retained.has(picture.id)) continue;
    const expires = Date.parse(picture.created_at) + CAPTURE_KEEP_MS;
    if (!Number.isFinite(expires)) continue;
    count++;
    first = Math.min(first, expires);
    last = Math.max(last, expires);
  }
  return { count, first: count ? new Date(first).toISOString() : null, last: count ? new Date(last).toISOString() : null };
}

function plan(mode: Cleanup["mode"], pictures: Picture[], groups: Map<string, Group>): Plan {
  const hash = createHash("sha256").update(mode);
  const sessions = new Set<string>();
  for (const picture of pictures) {
    const { id, last_seq, archived_at, updated_at } = groups.get(picture.session_id)!;
    if (!sessions.has(id)) hash.update(JSON.stringify([id, last_seq, archived_at, updated_at]));
    sessions.add(id);
    hash.update(picture.stamp);
  }
  return { ...size(pictures), sessions: sessions.size, token: hash.digest("hex") };
}

/** A snapshot for one request only. A confirmation always rescans and compares
 * the exact candidate set, so a second device or a new turn can only invalidate it. */
export class PreviewStorage {
  private cleaning = false;

  constructor(private store: Store, private root: string, private busy: (id: string) => boolean) {}

  // A comparison in another session can refer to a file reviewed here. Its
  // owner's last_seq won't change. Check the small preview index after a yield.
  private lastComparison() {
    return this.store.db.prepare("SELECT max(seq) AS seq FROM events WHERE type = 'preview'").get()?.seq;
  }

  private async snapshot(now: number, includeExpiry = false) {
    const comparison = this.lastComparison();
    const rows = this.store.db.prepare(`
      SELECT c.session_id, c.id, c.path, c.created_at, CASE WHEN c.kind = 'look' THEN 0 ELSE
        row_number() OVER (PARTITION BY s.cwd, c.screen, (c.kind = 'look') ORDER BY c.created_at DESC, c.rowid DESC) = 1 END AS baseline
      FROM captures c JOIN sessions s ON s.id = c.session_id
      ORDER BY c.session_id, c.created_at DESC, c.rowid DESC`).all() as unknown as Target[];
    // A 'before' can belong to a different session. Never break a comparison
    // elsewhere. For a trim, keep the matching before of every retained after too.
    const pairs = previewComparisons(this.store);
    const retained = includeExpiry ? retainedCaptures(this.store, pairs) : undefined;
    const owners = new Map(rows.map(row => [row.id, row.session_id]));
    const shared = new Set<string>();
    const matching = new Map<string, string>();
    for (const { session_id, older, newer } of pairs) {
      for (const id of [older, newer]) if (id && owners.get(id) !== session_id) shared.add(id);
      if (older && newer) matching.set(newer, older);
    }
    const groups = new Map<string, Group>();
    // The scan can cover tens of thousands of files. Yield between small groups
    // so the one server still forwards prompts, pings and live output.
    for (const [index, row] of rows.entries()) {
      if (index && index % 32 === 0) await yieldToTurns();
      const picture = inspect(this.root, row);
      if (!picture) continue;
      let group = groups.get(row.session_id);
      if (!group) {
        const session = this.store.getSession(row.session_id);
        if (!session) continue;
        const { id, title, cwd, archived_at, updated_at, last_seq } = session;
        group = { id, title, cwd, archived_at, updated_at, last_seq, busy: this.busy(id), pictures: [] };
        groups.set(id, group);
      }
      group.pictures.push(picture);
    }
    const choices = new Map<string, Picture[]>();
    const archived: Picture[] = [];
    const cutoff = now - ARCHIVE_DAYS * 86_400_000;
    const sessions = Array.from(groups.values(), group => {
      const { id, title, updated_at, archived_at, busy, pictures } = group;
      const protectedIDs = new Set(pictures.filter(p => p.baseline || shared.has(p.id)).map(p => p.id));
      const clear = busy ? [] : pictures.filter(p => !protectedIDs.has(p.id));
      const keep = new Set(pictures.slice(0, KEEP_RECENT).map(p => p.id));
      for (const key of [...keep, ...protectedIDs]) {
        const before = matching.get(key);
        if (before) keep.add(before);
      }
      const trim = clear.filter(p => !keep.has(p.id));
      if (archived_at && Date.parse(archived_at) <= cutoff) archived.push(...clear);
      choices.set("trim:" + id, trim);
      choices.set("clear:" + id, clear);
      return {
        id, title, updated_at, archived_at, busy, ...size(pictures), protected: protectedIDs.size,
        expiry: retained && expiry(pictures, retained),
        trim: plan("trim", trim, groups), clear: plan("clear", clear, groups),
      };
    }).sort((a, b) => b.bytes - a.bytes || a.id.localeCompare(b.id));
    choices.set("archived", archived);
    const report = {
      sessions, archived: plan("archived", archived, groups), keep_recent: KEEP_RECENT, archive_days: ARCHIVE_DAYS,
      bytes: sessions.reduce((sum, s) => sum + s.bytes, 0),
      count: sessions.reduce((sum, s) => sum + s.count, 0),
    };
    return { report, choices, groups, comparison };
  }

  async report(now = Date.now()) {
    return (await this.snapshot(now, true)).report;
  }

  async clean(request: Cleanup, now = Date.now()) {
    if (this.cleaning) throw new ReviewChanged();
    this.cleaning = true;
    try {
      const { groups, choices, comparison } = await this.snapshot(now);
      const { mode, session_id, token } = request;
      const pictures = choices.get(mode === "archived" ? mode : mode + ":" + session_id);
      if (!pictures?.length || plan(mode, pictures, groups).token !== token) throw new ReviewChanged();
      if (comparison !== this.lastComparison()) throw new ReviewChanged();
      const current = (id: string) => {
        const expected = groups.get(id)!;
        const row = this.store.getSession(id);
        return row && !this.busy(id) && row.last_seq === expected.last_seq && row.updated_at === expected.updated_at
          && row.archived_at === expected.archived_at;
      };
      for (const id of new Set(pictures.map(p => p.session_id))) if (!current(id)) throw new ReviewChanged();
      const affected = new Set<string>();
      let bytes = 0, count = 0;
      const remove = this.store.db.prepare("DELETE FROM captures WHERE id = ? AND session_id = ? AND path = ?");
      for (const [index, picture] of pictures.entries()) {
        if (index && index % 16 === 0) {
          await yieldToTurns();
          if (comparison !== this.lastComparison()) break;
        }
        const { id, session_id: owner } = picture;
        const row = this.store.getCapture(id);
        if (!current(owner) || row?.path !== picture.path || row.session_id !== owner) continue;
        // An in-flight comparison can discard its own identical shot while the
        // scan yields, making this row the baseline again.
        if (row.kind !== "look" && this.store.latestCapture(groups.get(owner)!.cwd, row.screen)?.id === id) continue;
        try {
          // Recheck after yielding. A removed directory, replacement file or failed
          // unlink must not result in a second target or a false success receipt.
          if (inspect(this.root, picture)?.stamp !== picture.stamp) continue;
          for (const file of picture.files) fs.unlinkSync(file);
          remove.run(id, owner, picture.path);
          affected.add(owner);
          count++;
          bytes += picture.bytes;
        } catch {
          // Keep the row on a file error. The next review shows what remains.
        }
      }
      return { count, bytes, skipped: pictures.length - count, sessions: [...affected] };
    } finally {
      this.cleaning = false;
    }
  }
}
