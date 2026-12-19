import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/db.js";
import { KeepAwake } from "../src/keepawake.js";
import { SessionManager } from "../src/sessions.js";

test("continue timers survive manager restart and claim only eligible sessions once", async () => {
  const store = new Store(":memory:");
  const manager = () => new SessionManager(store, new KeepAwake(null));
  for (const id of ["one", "two", "cancel", "archive", "busy"]) {
    store.insertSession({ id, cwd: process.cwd(), title: id, status: "failed", permission_mode: "default", model: null, created_at: new Date().toISOString() });
  }
  const sessions = manager();
  const at = Date.now() + 60000;
  assert.throws(() => sessions.scheduleContinue({ one: 0 }, 0), /future/);
  assert.throws(() => sessions.scheduleContinue({ one: 0, two: 1 }, at), /changed/);
  assert.equal(sessions.get("one")?.continue_at, null);
  sessions.scheduleContinue({ one: 0, two: 0, cancel: 0, archive: 0, busy: 0 }, at);
  sessions.scheduleContinue({ cancel: 0 }, null);
  sessions.archive("archive", true);
  sessions.archive("archive", false);
  const resumed = manager();
  store.updateSession("busy", { status: "waiting" });
  assert.throws(() => resumed.scheduleContinue({ busy: 0 }, at), /changed/);
  const sent: string[] = [];
  resumed.prompt = async (id, text) => { sent.push(id + " " + text); };
  await resumed.runContinuations(new Date(at - 1));
  assert.deepEqual(sent, []);
  await Promise.all([resumed.runContinuations(new Date(at)), resumed.runContinuations(new Date(at + 1))]);
  assert.deepEqual(sent.sort(), ["one continue", "two continue"]);
  assert.equal(store.dueContinuations(new Date(at).toISOString()).length, 0);
  store.close();
});
