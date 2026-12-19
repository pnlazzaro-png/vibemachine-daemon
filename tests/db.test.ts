import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SCHEMA_VERSION, Store } from "../src/db.js";

test("older sessions page without gaps across resumes and archives, with all live rows in the first paint", () => {
  const db = new Store(":memory:");
  try {
    for (let index = 0; index < 417; index++) {
      db.insertSession({ id: String(index), title: "history", cwd: "/app", model: null, permission_mode: "default",
        status: index === 0 ? "waiting" : index === 1 ? "running" : "idle", created_at: new Date(index * 1000).toISOString() });
      if (index > 10) db.setArchived(String(index), true);
    }
    db.setContinueAt(["2"], "2030-01-01T00:00:00.000Z");
    const initial = db.listSessions();
    assert.equal(initial.length, 105);
    assert.deepEqual(initial.filter(row => !row.archived_at).map(row => row.id), ["10", "9", "2", "1", "0"]);
    const first = db.sessionHistory();
    assert.equal(first.sessions.length, 200);
    assert.ok(first.next);
    db.updateSession("11", { status: "running" });
    db.setArchived("14", false);
    const second = db.sessionHistory(first.next);
    assert.equal(second.sessions.length, 200);
    assert.ok(second.next);
    const last = db.sessionHistory(second.next);
    assert.equal(last.next, null);
    assert.equal(last.sessions.length, 17);
    assert.equal(last.sessions.find(row => row.id === "11")?.status, "running");
    assert.equal(last.sessions.find(row => row.id === "14")?.archived_at, null);
    const all = [first, second, last].flatMap(page => page.sessions);
    assert.equal(new Set(all.map(row => row.id)).size, 417);
    assert.ok(all.every(row => !("cursor" in row)));
  } finally { db.close(); }
});

test("an API 6 queue upgrades without losing branches, review decisions or continue timers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-board-upgrade-"));
  const file = path.join(dir, "sessions.sqlite");
  const created_at = "2026-12-12T12:00:00.000Z";
  const deadline = "2026-12-14T12:00:00.000Z";
  let store = new Store(file);
  try {
    store.insertSession({ id: "a", title: "work", cwd: "/work", model: null, permission_mode: "default", status: "idle", created_at });
    store.setContinueAt(["a"], deadline);
    for (const id of ["queued", "reviewed"]) {
      store.insertTask({ id, title: id, cwd: "/work", agent: "codex", permission: "ask", prompt: "task", created_at });
    }
    store.updateTask("reviewed", { status: "review", branch: "vm/work", worktree: "/branch", session_id: "a",
      reviewer: "claude", review_session_id: "b", verdict: "Ready" });
    store.db.exec(`
      DROP INDEX tasks_team;
      DROP INDEX tasks_owner;
      DROP INDEX tasks_reviewer;
      ALTER TABLE tasks DROP COLUMN team_id;
      ALTER TABLE tasks DROP COLUMN team_mode;
      ALTER TABLE tasks DROP COLUMN model;
      ALTER TABLE tasks DROP COLUMN effort;
      PRAGMA user_version = 6;
    `);
    store.close();
    store = new Store(file);
    assert.ok(fs.existsSync(`${file}.before-v${SCHEMA_VERSION}`));
    assert.equal(store.getSession("a")?.continue_at, deadline);
    assert.equal(store.taskForSession("b")?.verdict, "Ready");
    assert.equal(store.taskForSession("a")?.branch, "vm/work");
    assert.equal(store.getTask("queued")?.status, "queued");
    assert.ok(store.listTasks().every((t) => t.team_id === null && t.team_mode === null && t.effort === null && t.model === null));
    store.updateTask("queued", { team_id: "pair", team_mode: "compare", model: "gpt-6.3-astra", effort: "persistent" });
    store.close();
    store = new Store(file);
    assert.equal(store.teamTasks("pair")[0]?.effort, "persistent");
    assert.equal(store.listTasks().length, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("db: the schema is versioned, a copy is kept before a migration, and the file is owner-only", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-db-"));
  const file = path.join(dir, "vibemachine.sqlite");
  const version = (s: Store) => (s.db.prepare(`PRAGMA user_version`).get() as { user_version: number }).user_version;

  // A database from before versioning: marked, not copied.
  let s = new Store(file);
  s.db.exec(`PRAGMA user_version = 0`);
  s.insertSession({ id: "a", title: "t", cwd: "/x", model: null, permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
  s.close();
  s = new Store(file);
  assert.equal(version(s), SCHEMA_VERSION);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".before-v")), []);
  s.close();

  // The next schema: a compact copy first, holding what was there.
  s = new Store(file, SCHEMA_VERSION + 1);
  assert.equal(version(s), SCHEMA_VERSION + 1);
  s.close();
  const copy = path.join(dir, `vibemachine.sqlite.before-v${SCHEMA_VERSION + 1}`);
  assert.ok(fs.existsSync(copy));
  const old = new Store(copy, SCHEMA_VERSION + 1);
  assert.equal(old.getSession("a")?.title, "t");
  old.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("db: a session archives and comes back without moving in the list", () => {
  const s = new Store(":memory:");
  s.insertSession({ id: "a", title: "older", cwd: "/x", model: null, permission_mode: "default", status: "idle", created_at: "2026-10-30T10:00:00.000Z" });
  s.insertSession({ id: "b", title: "newer", cwd: "/x", model: null, permission_mode: "default", status: "idle", created_at: "2026-10-31T10:00:00.000Z" });
  assert.equal(s.getSession("a")?.archived_at, null);
  const archived = s.setArchived("a", true)!;
  assert.ok(archived.archived_at && !Number.isNaN(Date.parse(archived.archived_at)));
  assert.equal(archived.updated_at, "2026-10-30T10:00:00.000Z");
  assert.deepEqual(s.listSessions().map((r) => r.id), ["b", "a"]);
  assert.equal(s.setArchived("a", false)?.archived_at, null);
  s.close();
});

test("db: if the upgrade copy fails the previous backup and the working database survive", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "vibemachine.sqlite");
  const original = new Store(file);
  original.insertSession({ id: "saved", title: "Saved before upgrade", cwd: dir, model: null,
    permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
  original.close();
  const old = file + ".before-v" + SCHEMA_VERSION;
  const manual = old + "-personal";
  const next = SCHEMA_VERSION + 1;
  fs.copyFileSync(file, old);
  fs.copyFileSync(file, manual);
  const saved = fs.readFileSync(old);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("injected save failure"); });
  assert.throws(() => new Store(file, next), /injected save failure/);
  rename.mock.restore();
  assert.deepEqual(fs.readFileSync(old), saved);
  assert.deepEqual(fs.readFileSync(manual), saved);
  assert.ok(!fs.existsSync(file + ".before-v" + next));
  assert.ok(!fs.readdirSync(dir).some(f => f.startsWith(".vm-backup-")));
  const db = new DatabaseSync(file, { readOnly: true });
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, SCHEMA_VERSION);
  db.close();
  const upgraded = new Store(file, next);
  assert.equal(upgraded.getSession("saved")?.title, "Saved before upgrade");
  upgraded.close();
  assert.ok(!fs.existsSync(old));
  assert.deepEqual(fs.readFileSync(manual), saved);
  const backup = new DatabaseSync(file + ".before-v" + next, { readOnly: true });
  assert.equal(backup.prepare("PRAGMA quick_check").get()!.quick_check, "ok");
  assert.equal(backup.prepare("PRAGMA user_version").get()!.user_version, SCHEMA_VERSION);
  backup.close();
});

test("db: a write waits for another connection instead of failing at once", () => {
  // The CLI opens the same file while the daemon is mid-turn; without this a clash was an instant
  // "database is locked", thrown inside a stream handler.
  const store = new Store(":memory:");
  assert.equal((store.db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout, 5000);
  store.close();
});

test("db: a session's thumb is its newest picture that isn't a before, and its trail its last turns in order", () => {
  const s = new Store(":memory:");
  s.insertSession({ id: "a", title: "t", cwd: "/x", model: null, permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
  assert.equal(s.sessionThumb("a"), null);
  assert.deepEqual(s.turnTrail("a"), []);

  s.insertCapture({ id: "c1", session_id: "a", turn: 1, screen: "Today", kind: "after", path: "/c1.png", width: 10, height: 20 });
  s.insertCapture({ id: "c2", session_id: "a", turn: 2, screen: "Today", kind: "before", path: "/c2.png", width: 10, height: 20 });
  assert.deepEqual(s.sessionThumb("a"), { id: "c1", width: 10, height: 20 });
  s.insertCapture({ id: "c3", session_id: "a", turn: 2, screen: "Today", kind: "look", path: "/c3.png", width: 30, height: 40 });
  assert.deepEqual(s.sessionThumb("a"), { id: "c3", width: 30, height: 40 });

  s.appendEvent("a", { type: "result", subtype: "success", duration_ms: 1200 });
  s.appendEvent("a", { type: "assistant" });
  s.appendEvent("a", { type: "result", subtype: "error_during_execution", duration_ms: 300.4 });
  s.appendEvent("a", { type: "result", subtype: "success" });
  assert.deepEqual(s.turnTrail("a"), [{ ms: 1200, ok: true }, { ms: 300, ok: false }, { ms: 0, ok: true }]);
  assert.deepEqual(s.turnTrail("a", 2), [{ ms: 300, ok: false }, { ms: 0, ok: true }]);
  s.close();
});

test("db: a session's context is its last own call to the model, against the window its last turn reported", () => {
  const s = new Store(":memory:");
  s.insertSession({ id: "a", title: "t", cwd: "/x", model: null, permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
  assert.equal(s.sessionContext("a"), null, "nothing before its first reply");
  const usage = (input: number, read: number, out: number) => ({ input_tokens: input, cache_creation_input_tokens: 100, cache_read_input_tokens: read, output_tokens: out });
  s.appendEvent("a", { type: "assistant", parent_tool_use_id: null, message: { id: "m1", usage: usage(10, 1000, 50) } });
  assert.deepEqual(s.sessionContext("a"), { tokens: 1160, window: null }, "before a turn has ended there is no window yet");
  s.appendEvent("a", { type: "assistant", parent_tool_use_id: null, message: { id: "m2", usage: usage(5, 40_000, 200) } });
  // A subagent's calls fill its own window, not the session's.
  s.appendEvent("a", { type: "assistant", parent_tool_use_id: "toolu_1", message: { id: "m3", usage: usage(5, 900_000, 9) } });
  s.appendEvent("a", { type: "result", subtype: "success", modelUsage: { "claude-haiku": { contextWindow: 200_000 }, "claude-opus": { contextWindow: 1_000_000 } } });
  assert.deepEqual(s.sessionContext("a"), { tokens: 40_305, window: 1_000_000 });
});
