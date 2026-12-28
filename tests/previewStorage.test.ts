import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Store } from "../src/db.js";
import { PreviewStorage, ReviewChanged, KEEP_RECENT } from "../src/previewStorage.js";
import { CAPTURE_KEEP_MS, clipPath, originalPath, pruneCaptures, servedPath } from "../src/preview.js";

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vm-trim-"));
  const root = path.join(home, "captures");
  const store = new Store(":memory:");
  t.after(() => { store.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const busy = new Set<string>();
  const service = new PreviewStorage(store, root, id => busy.has(id));
  function session(age = 0) {
    const id = randomUUID();
    fs.mkdirSync(path.join(root, id), { recursive: true });
    store.insertSession({ id, title: "A session", cwd: home, model: null, permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
    if (age) store.db.prepare("UPDATE sessions SET archived_at = ? WHERE id = ?").run(new Date(Date.now() - age * 86400000).toISOString(), id);
    return id;
  }
  function add(owner: string, kind: "look" | "before" | "after" = "look", screen = "home") {
    const id = randomUUID();
    const file = path.join(root, owner, id + ".png");
    fs.writeFileSync(file, "PNG");
    fs.writeFileSync(servedPath(file), "JPEG");
    return store.insertCapture({ id, session_id: owner, kind, turn: 1, screen, path: file, width: 10, height: 20 });
  }
  return { root, store, service, session, add, busy, home };
}

test("the expiry estimate matches automatic cleanup, including the last turn and its comparison", async t => {
  const { store, service, session, add } = fixture(t);
  const id = session();
  const first = add(id), last = add(id), before = add(id, "before"), after = add(id, "after");
  const day = 86_400_000;
  const start = Date.UTC(2026, 11, 22, 14);
  const due = start + CAPTURE_KEEP_MS;
  const iso = (ms: number) => new Date(ms).toISOString();
  const update = store.db.prepare("UPDATE captures SET created_at = ?, turn = ? WHERE id = ?");
  update.run(iso(start), 1, first.id);
  update.run(iso(start + day), 2, last.id);
  update.run(iso(start), 1, before.id);
  update.run(iso(start + day), 3, after.id);
  store.appendEvent(id, { type: "preview", turn: 3, before: { id: before.id }, after: { id: after.id } });
  const estimate = async () => (await service.report()).sessions[0]!.expiry;
  assert.deepEqual(await estimate(), { count: 2, first: iso(due), last: iso(due + day) });
  assert.equal(pruneCaptures(store, due - 1), 0);
  assert.equal(pruneCaptures(store, due + 1), 1);
  assert.equal(store.getCapture(first.id), undefined);
  assert.deepEqual(await estimate(), { count: 1, first: iso(due + day), last: iso(due + day) });
  assert.equal(pruneCaptures(store, due + day + 1), 1);
  assert.equal(store.getCapture(last.id), undefined);
  assert.deepEqual(await estimate(), { count: 0, first: null, last: null });
  assert.ok(fs.existsSync(before.path) && fs.existsSync(after.path));
});

test("trim keeps twenty newest even in one huge turn, removing only reviewed media and clips", async t => {
  const { store, service, session, add, home } = fixture(t);
  const id = session();
  const pictures = Array.from({ length: 541 }, () => add(id));
  const first = pictures[0]!;
  fs.writeFileSync(clipPath(first.path), "clip");
  fs.writeFileSync(originalPath(first.path), "original");
  const source = path.join(home, "source.png");
  const upload = path.join(home, "upload.png");
  fs.writeFileSync(source, "project");
  fs.writeFileSync(upload, "sent");
  store.insertAttachment({ id: randomUUID(), session_id: id, turn: 1, name: "upload.png", path: upload, size: 4, media_type: "image/png" });
  const event = store.appendEvent(id, { type: "user", message: { content: "original prompt" } });
  const row = store.getSession(id);
  const view = await service.report();
  assert.equal(view.count, 541);
  assert.deepEqual(view.sessions[0]!.expiry, { count: 0, first: null, last: null });
  assert.equal(view.bytes, 541 * 7 + 12);
  const { trim } = view.sessions[0]!;
  assert.ok(fs.existsSync(first.path));
  const request = { session_id: id, mode: "trim", token: trim.token } as const;
  const done = await service.clean(request);
  assert.deepEqual(done, { count: 541 - KEEP_RECENT, bytes: (541 - KEEP_RECENT) * 7 + 12, skipped: 0, sessions: [id] });
  for (const file of [first.path, clipPath(first.path), servedPath(first.path), originalPath(first.path)]) assert.equal(fs.existsSync(file), false);
  assert.equal((await service.report()).count, KEEP_RECENT);
  assert.ok(pictures.slice(-KEEP_RECENT).every(p => fs.existsSync(p.path)));
  assert.equal(store.sessionThumb(id)?.id, pictures.at(-1)?.id);
  assert.deepEqual(store.getSession(id), row);
  assert.deepEqual(store.eventsSince(id, 0).map(e => e.seq), [event.seq]);
  assert.equal(fs.readFileSync(source, "utf8"), "project");
  assert.equal(fs.readFileSync(upload, "utf8"), "sent");
  await assert.rejects(service.clean(request), ReviewChanged);
});

test("archive cleanup respects the age filter and leaves busy, current and shared captures alone", async t => {
  const { store, service, session, add, busy } = fixture(t);
  const old = session(40), current = session(), young = session(29), working = session(60);
  busy.add(working);
  const baseline = add(old, "after", "settings");
  const shared = add(old, "after", "home");
  const next = add(current, "after", "home");
  store.appendEvent(current, { type: "preview", before: { id: shared.id }, after: { id: next.id } });
  const gone = add(old), kept = [baseline, shared, next, add(current), add(young), add(working)];
  const report = await service.report();
  assert.equal(report.archived.count, 1);
  assert.equal(report.sessions.find(s => s.id === old)?.protected, 2);
  assert.equal(report.sessions.find(s => s.id === working)?.clear.count, 0);
  await service.clean({ mode: "archived", token: report.archived.token });
  assert.equal(store.getCapture(gone.id), undefined);
  assert.ok(kept.every(p => fs.existsSync(p.path)));
  assert.ok(store.getSession(old)?.archived_at);
});

test("confirmation refuses changed files, scopes and sessions that have started work", async t => {
  const { store, service, session, add, busy } = fixture(t);
  const a = session(45), b = session();
  const picture = add(a);
  add(b);
  const report = await service.report();
  const token = report.sessions.find(s => s.id === a)!.clear.token;
  const clear = { mode: "clear", session_id: a, token } as const;
  await assert.rejects(service.clean({ ...clear, session_id: b }), ReviewChanged);
  await assert.rejects(service.clean({ ...clear, mode: "trim" }), ReviewChanged);
  busy.add(a);
  await assert.rejects(service.clean(clear), ReviewChanged);
  busy.delete(a);
  fs.writeFileSync(servedPath(picture.path), "changed!");
  await assert.rejects(service.clean(clear), ReviewChanged);
  const fresh = await service.report();
  store.setArchived(a, false);
  await assert.rejects(service.clean({ mode: "archived", token: fresh.archived.token }), ReviewChanged);
  assert.ok(fs.existsSync(picture.path));
});

test("a link, a misplaced row or a directory outside the preview store can never be a cleanup target", async t => {
  const { root, store, service, session, add, home } = fixture(t);
  const owner = session(31);
  const picture = add(owner);
  const link = add(owner);
  const misplaced = add(owner);
  const other = path.join(home, "external.png");
  fs.writeFileSync(other, "private");
  store.db.prepare("UPDATE captures SET path = ? WHERE id = ?").run(other, misplaced.id);
  fs.unlinkSync(link.path);
  fs.symlinkSync(other, link.path);
  const view = await service.report();
  assert.equal(view.count, 1);
  const dir = path.join(root, owner);
  fs.renameSync(dir, dir + "-moved");
  fs.symlinkSync(dir + "-moved", dir, "dir");
  await assert.rejects(service.clean({ mode: "archived", token: view.archived.token }), ReviewChanged);
  assert.ok(fs.existsSync(picture.path));
  assert.equal(fs.readFileSync(other, "utf8"), "private");
});

test("a comparison starting in another session during review prevents deletion", async t => {
  const { store, service, session, add } = fixture(t);
  const owner = session(), peer = session();
  const before = add(owner, "after"), latest = add(peer, "after");
  for (let i = 0; i < 64; i++) add(owner);
  const view = (await service.report()).sessions.find(s => s.id === owner)!;
  const request = { mode: "clear", session_id: owner, token: view.clear.token } as const;
  const pending = service.clean(request);
  store.appendEvent(peer, { type: "preview", before: { id: before.id }, after: { id: latest.id } });
  await assert.rejects(pending, ReviewChanged);
  assert.ok(fs.existsSync(before.path));
  const updated = (await service.report()).sessions.find(s => s.id === owner)!;
  assert.equal(updated.protected, 1);
  assert.equal(updated.count, 65);
  await assert.rejects(service.clean(request), ReviewChanged);
});

test("trim preserves a comparison pair across the cutoff and a newly restored baseline", async t => {
  const { store, service, session, add } = fixture(t);
  const owner = session();
  const pinned = add(owner, "after", "other");
  const before = add(owner, "before");
  const after = add(owner, "after");
  store.appendEvent(owner, { type: "preview", before: { id: before.id }, after: { id: after.id } });
  for (let i = 0; i < 19; i++) add(owner);
  const view = (await service.report()).sessions[0]!;
  assert.equal(view.trim.count, 0);
  assert.equal(view.clear.count, 20);
  const other = session();
  const latest = add(other, "after", "other");
  for (let i = 0; i < 40; i++) add(owner);
  const plan = (await service.report()).sessions.find(r => r.id === owner)!.clear;
  const pending = service.clean({ mode: "clear", session_id: owner, token: plan.token });
  store.deleteCapture(latest.id);
  const receipt = await pending;
  assert.equal(receipt.skipped, 1);
  assert.ok(store.getCapture(pinned.id) && fs.existsSync(pinned.path));
});
