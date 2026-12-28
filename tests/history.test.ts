import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Store } from "../src/db.js";
import { forReplay, historyPage, PAGE_BYTES, PAGE_EVENTS } from "../src/history.js";

test("a long transcript opens at the tail, then pages to the start in order without replaying fragments", () => {
  const store = new Store(":memory:");
  try {
    const session = randomUUID();
    const other = randomUUID();
    const wanted: number[] = [];
    const resultSeqs: number[] = [];
    for (let i = 1; i <= 1740; i++) {
      if (i % 80 === 0) {
        const { seq } = store.appendEvent(session, { type: "result", total_cost_usd: resultSeqs.length + 1 });
        wanted.push(seq);
        resultSeqs.push(seq);
      }
      const id = randomUUID();
      store.insertCapture({ id, session_id: session, turn: 1, screen: "photo", kind: "look", path: "", width: 20, height: 10 });
      wanted.push(store.appendEvent(session, { type: "look", id: "look-" + id, capture: { id, width: 20, height: 10 } }).seq);
      store.appendEvent(session, { type: "stream_event" });
      store.appendEvent(other, { type: "user" });
      store.appendEvent(session, { type: "system", subtype: "thinking_tokens" });
    }
    let page = historyPage(store, session);
    assert.equal(page.events.length, PAGE_EVENTS);
    assert.equal(page.earlier_pictures, true);
    let pictures = historyPage(store, session, page.earlier!, true);
    const gallery = page.events.filter(e => (e.event as { type: string }).type === "look").map(e => e.seq);
    for (;;) {
      assert.ok(pictures.events.every(e => (e.event as { type: string }).type === "look"));
      gallery.unshift(...pictures.events.map(e => e.seq));
      if (!pictures.earlier_pictures) break;
      pictures = historyPage(store, session, pictures.earlier!, true);
    }
    assert.deepEqual(gallery, wanted.filter(seq => !resultSeqs.includes(seq)));
    assert.equal(page.earlier, wanted.at(-PAGE_EVENTS));
    assert.equal(page.turn_offset, resultSeqs.filter(s => s < page.earlier!).length);
    assert.equal(page.previous_cost, page.turn_offset);
    store.appendEvent(session, { type: "user", message: { content: "newer" } });
    const found = page.events.map(r => r.seq);
    while (page.earlier != null) {
      const before = page.earlier;
      page = historyPage(store, session, before);
      assert.ok(page.events.every(r => r.seq < before && r.session_id === session));
      assert.ok(page.earlier === null || page.earlier < before);
      found.unshift(...page.events.map(r => r.seq));
    }
    assert.equal(page.turn_offset, 0);
    assert.equal(page.previous_cost, null);
    assert.deepEqual(found, wanted);
  } finally { store.close(); }
});

test("a byte limit is independent of row count and even one oversized entry makes forward progress", () => {
  const store = new Store(":memory:");
  try {
    const s = "s";
    const text = "x".repeat(PAGE_BYTES + 100);
    store.appendEvent(s, { type: "user", message: { content: "oldest" } });
    const giant = store.appendEvent(s, { type: "assistant", message: { content: [{ type: "text", text }] } });
    store.appendEvent(s, { type: "user", message: { content: "newest" } });
    const page = historyPage(store, s);
    assert.equal(page.events.length, 1);
    const next = historyPage(store, s, page.earlier!);
    assert.deepEqual(next.events.map(e => e.seq), [giant.seq]);
    assert.ok(JSON.stringify(next.events).length < PAGE_BYTES);
    const first = historyPage(store, s, next.earlier!);
    assert.equal(first.events.length, 1);
    assert.equal(first.earlier, null);
  } finally { store.close(); }
});

test("expired pictures don't return broken links and cannot stop the cursor", () => {
  const store = new Store(":memory:");
  try {
    const s = "s";
    const keep = store.appendEvent(s, { type: "user", message: { content: "keep this message" } });
    for (let i = 0; i < PAGE_EVENTS; i++) store.appendEvent(s, { type: "look", capture: { id: randomUUID() } });
    const page = historyPage(store, s);
    assert.deepEqual(page.events.map(event => event.seq), [keep.seq]);
    assert.equal(page.earlier, null);
    assert.equal(page.earlier_pictures, false);
    const preview = store.appendEvent(s, { type: "preview", turn: 7, caption: "A change", after: { id: "missing" }, clip: true, changes: [{}] });
    assert.deepEqual(forReplay(store, preview)?.event, { type: "preview", turn: 7, caption: "A change", note: "Preview removed from the Mac." });
    assert.equal(store.eventsSince(s, preview.seq - 1)[0]?.json, preview.json);
  } finally { store.close(); }
});

test("interrupted turns and results without billing preserve turn and cost continuity", () => {
  const store = new Store(":memory:");
  try {
    store.appendEvent("s", { type: "result", total_cost_usd: 5 });
    store.appendEvent("s", { type: "host", subtype: "turn_ended" });
    store.appendEvent("s", { type: "result" });
    for (let i = 0; i < PAGE_EVENTS; i++) store.appendEvent("s", { type: "user" });
    const page = historyPage(store, "s");
    assert.equal(page.turn_offset, 3);
    assert.equal(page.previous_cost, 5);
    assert.equal(page.earlier_pictures, false);
  } finally { store.close(); }
});
