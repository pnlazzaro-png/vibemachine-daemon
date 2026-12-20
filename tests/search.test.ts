import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Store } from "../src/db.js";
import { ConversationSearch } from "../src/search.js";
import { reviewPrompt, taskPrompt } from "../src/queue.js";

function fixture(t: TestContext, file = ":memory:") {
  const store = new Store(file);
  const index = new ConversationSearch(store);
  const close = () => { index.stop(); if (store.db.isOpen) store.close(); };
  t.after(close);
  for (const id of ["one", "two", "three"]) {
    if (!store.getSession(id)) store.insertSession({ id, title: id, cwd: "/work", model: null, permission_mode: "default",
      status: "idle", created_at: new Date().toISOString() });
  }
  const say = (id: string, type: string, content: unknown, extra = {}) =>
    store.appendEvent(id, { type, message: { content }, ...extra }).seq;
  async function find(query: string, scope: "all" | "prompts" | "responses" = "all") {
    for (let i = 0; i < 100; i++) {
      const result = await index.find(query, scope);
      if (!result.indexing) return result.matches;
      await tick();
    }
    assert.fail("Index didn't catch up");
  }
  return { store, index, say, find, close };
}

test("a search matches all keywords in one message and puts prompts above newer replies", async (t) => {
  const { store, say, find } = fixture(t);
  const first = say("one", "user", "Retry uploading a résumé");
  const latest = say("one", "user", [{ type: "text", text: "Retry button after a failed upload" }]);
  const reply = say("one", "assistant", [{ type: "text", text: "Fixed the retry button for uploads" }]);
  say("one", "user", "Next task");
  store.setArchived("one", true);
  const other = say("two", "assistant", "Retry upload");
  say("three", "user", "Retry");
  say("three", "user", "Upload");
  assert.deepEqual(await find("UPLO ret"), [
    { session_id: "one", seq: latest, role: "user", snippet: "Retry button after a failed upload", sequences: [latest, first, reply] },
    { session_id: "two", seq: other, role: "assistant", snippet: "Retry upload", sequences: [other] },
  ]);
  assert.deepEqual((await find("retry upload", "responses")).map((m) => m.seq), [other, reply]);
  assert.deepEqual((await find("“retry button” upl", "prompts")).map((m) => m.seq), [latest]);
  assert.deepEqual((await find('"retry upload"')).map((m) => m.seq), [other]);
  assert.deepEqual((await find('"retry button', "prompts")).map((m) => m.seq), [latest]);
  assert.deepEqual((await find("resume")).map((m) => m.seq), [first]);
  assert.deepEqual(await find("user"), [], "roles and ids are not searchable text");
  assert.deepEqual(await find('"" * () - :'), []);
  assert.deepEqual(await find("retry OR nonexistent"), [], "operator words are ordinary text");
  assert.deepEqual(await find('") OR role:user *'), []);
});

test("the index contains only visible and redacted conversation text", async (t) => {
  const { store, say, find } = fixture(t);
  say("one", "user", "API_KEY=invisible");
  say("one", "user", [{ type: "tool_result", content: "invisible" }]);
  say("one", "host", "invisible", { subtype: "queued" });
  say("one", "assistant", [
    { type: "thinking", thinking: "invisible" }, { type: "tool_use", name: "invisible", input: { path: "invisible" } },
    { type: "text", text: "Success. API_KEY=invisible" },
  ]);
  for (const extra of [{ isSynthetic: true }, { isMeta: true }, { isSidechain: true }, { isCompactSummary: true }, { parent_tool_use_id: "subagent" }]) {
    say("one", "user", "invisible", extra);
  }
  for (const prefix of ["<system-reminder>", "<task-notification>", "[Image:", "[Request interrupted", "<command-name>", "<local-command-stdout>"]) {
    say("one", "user", prefix + " invisible");
  }
  say("two", "user", [{ type: "image", data: "invisible" }, { type: "text", text: "A real photo question" },
    { type: "text", text: "<system-reminder> invisible" }]);
  assert.deepEqual(await find("invisible"), []);
  assert.equal((await find("success"))[0]?.snippet, "Success. API_KEY=•••");
  assert.equal((await find("photo"))[0]?.snippet, "A real photo question");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM conversation_search WHERE body LIKE '%invisible%'").get()?.n, 0);
});

test("task wrappers stay out of search, including an echo before the queue links the session", async (t) => {
  const { store, say, find } = fixture(t);
  const prompt = "Improve the history page";
  say("one", "user", taskPrompt("branch", prompt, true));
  say("two", "user", reviewPrompt("branch", "base", prompt));
  store.insertTask({ id: "assignment", cwd: "/work", prompt, title: "queued", agent: "codex", created_at: new Date().toISOString() });
  store.updateTask("assignment", { session_id: "one" });
  say("one", "user", "Follow up on history");
  assert.deepEqual((await find("improve")).map((m) => m.snippet), [prompt, prompt]);
  assert.deepEqual(await find("worktree"), []);
  assert.equal((await find("history"))[0]?.snippet, "Follow up on history");
});

test("backfill resumes after restart without duplicate hits or a recent-history limit", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-search-"));
  const file = path.join(dir, "history.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = fixture(t, file);
  const oldest = before.say("one", "user", "needle from long ago");
  before.store.db.exec(`WITH RECURSIVE counter(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM counter WHERE i<2400)
    INSERT INTO events(session_id,ts,type,json) SELECT 'one','2026-10-01','stream_event','{}' FROM counter`);
  const last = before.say("one", "assistant", "new needle");
  const initial = await before.index.find("needle", "all");
  assert.equal(initial.indexing, true);
  assert.deepEqual(initial.matches[0]?.sequences, [oldest]);
  before.close();
  const after = fixture(t, file);
  assert.deepEqual((await after.find("needle"))[0]?.sequences, [oldest, last]);
  after.store.pruneLiveOnly(new Date("2027-01-01"));
  const next = after.say("one", "user", "third needle");
  after.index.schedule();
  await tick();
  assert.deepEqual((await after.find("needle"))[0]?.sequences, [next, oldest, last]);
});

test("large pastes keep the matched passage in a short Unicode-safe excerpt", async (t) => {
  const { say, find } = fixture(t);
  say("one", "user", "x".repeat(150_000) + " 🚀 ".repeat(100) + "needle 🥾".repeat(60));
  const snippet = (await find("needle"))[0]!.snippet;
  assert.ok(snippet.includes("needle"));
  assert.ok(snippet.length <= 222);
  assert.ok(snippet.isWellFormed());
});

test("every message is a jump target, and a cancelled search releases its reader", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-search-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { index, say, find } = fixture(t, path.join(dir, "history.sqlite"));
  const targets = Array.from({ length: 130 }, () => say("one", "user", "Repeated keyword"));
  say("two", "assistant", "A distinct keyword for this session");
  await find("nonexistent");
  let scanned = 0;
  assert.deepEqual((await index.find("keyword", "prompts", () => ++scanned > 10)).matches, []);
  assert.equal(scanned, 11);
  const result = await find("keyword");
  assert.deepEqual(result[0]?.sequences, targets.reverse());
  assert.equal(result[1]?.snippet, "A distinct keyword for this session");
});
