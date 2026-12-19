import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/db.js";
import { sessionBrief } from "../src/brief.js";

test("the board reads the latest exchange only, without relaying private blocks or tool arguments", () => {
  const store = new Store(":memory:");
  try {
    for (const id of ["one", "two"]) {
      store.insertSession({ id, cwd: "/tmp", title: id, model: null, permission_mode: "default", status: "idle", created_at: new Date().toISOString() });
    }
    const say = (type: string, content: unknown) => store.appendEvent("one", { type, message: { content } });
    say("assistant", "old");
    say("user", [{ type: "text", text: "Run tests" }, { type: "image", data: "private" }]);
    say("assistant", [{ type: "thinking", thinking: "private" }, { type: "text", text: "Working. API_KEY=fakevalue" }]);
    say("assistant", [{ type: "tool_use", name: "Bash", input: { command: "private" } }]);
    say("user", [{ type: "tool_result", content: "private" }]);
    store.appendEvent("one", { type: "assistant", parent_tool_use_id: "child", message: { content: "private" } });
    store.appendEvent("two", { type: "user", message: { content: "unrelated" } });
    assert.deepEqual(sessionBrief(store, "one"), { prompt: "Run tests", reply: "Working. API_KEY=•••", tool: "Bash" });
    say("user", "Next");
    assert.deepEqual(sessionBrief(store, "one"), { prompt: "Next", reply: null, tool: null });
    say("assistant", "word ".repeat(500));
    assert.ok(sessionBrief(store, "one").reply!.length <= 1201);
    say("user", "a".repeat(599) + "🎛️");
    say("assistant", "b".repeat(1199) + "🚀");
    assert.equal(sessionBrief(store, "one").prompt, "a".repeat(599) + "…");
    assert.equal(sessionBrief(store, "one").reply, "b".repeat(1199) + "…");
    say("user", [{ type: "image", data: "a".repeat(200000) }]);
    assert.deepEqual(sessionBrief(store, "one"), { prompt: null, reply: null, tool: null });
    say("assistant", "New response");
    assert.deepEqual(sessionBrief(store, "one"), { prompt: null, reply: "New response", tool: null });
    say("user", [{ type: "image", data: "private" }]);
    assert.deepEqual(sessionBrief(store, "one"), { prompt: null, reply: null, tool: null });
  } finally { store.close(); }
});
