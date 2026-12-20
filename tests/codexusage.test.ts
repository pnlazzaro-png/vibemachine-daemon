import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { codexLimits, codexSource, limitsLine, type CodexLimits } from "../src/codexusage.js";
import { Store } from "../src/db.js";
import { sessionMeter, TurnTracker, weekMeter } from "../src/turnactivity.js";
import { reprice, UsageLedger } from "../src/usage.js";

// A Codex session file as Codex 0.172 writes one (the shapes read on 2026-12-04), cut to what the ledger reads.
const THREAD = "01a24427-90af-7521-9c01-8c8213cbc91c";
const at = (s: number) => new Date(Date.UTC(2026, 11, 5, 3, 2, s)).toISOString();
const usage = (input: number, cached: number, output: number, reasoning = 0) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output });
const HEAD = [
  { timestamp: at(0), ordinal: 0, type: "session_meta", payload: { id: THREAD, session_id: THREAD, cwd: "/tmp/vm-codex-usage/app", originator: "vibemachine", cli_version: "0.172.0" } },
  { timestamp: at(1), ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
  { timestamp: at(1), ordinal: 2, type: "response_item", payload: { type: "message", id: "msg-env", role: "user", content: [{ type: "input_text", text: "<environment_context>\n  <cwd>/tmp</cwd>" }] } },
  { timestamp: at(1), ordinal: 3, type: "response_item", payload: { type: "message", id: "msg-1", role: "user", content: [{ type: "input_text", text: "Make the tests pass\nand commit" }] } },
  { timestamp: at(2), ordinal: 4, type: "turn_context", payload: { turn_id: "turn-1", cwd: "/tmp/vm-codex-usage/app", model: "gpt-6-luna" } },
  { timestamp: at(3), ordinal: 5, type: "response_item", payload: { type: "custom_tool_call", call_id: "call-1", name: "exec", input: "await tools.shell({ command: 'git commit -m fix' })" } },
  { timestamp: at(3), ordinal: 6, type: "token_usage_record", payload: { thread_id: THREAD, response_id: "resp-1", usage: usage(17585, 8064, 5) } },
];
const TAIL = [
  { timestamp: at(4), ordinal: 7, type: "response_item", payload: { type: "custom_tool_call_output", call_id: "call-1", output: [{ type: "input_text", text: "done" }] } },
  { timestamp: at(5), ordinal: 8, type: "token_usage_record", payload: { thread_id: THREAD, response_id: "resp-2", usage: usage(1_000_000, 0, 1_000_000, 400) } },
  { timestamp: at(5), ordinal: 9, type: "event_msg", payload: { type: "token_count", info: {}, rate_limits: { primary: { used_percent: 4, window_minutes: 300, resets_at: 1796447966 }, secondary: { used_percent: 1, window_minutes: 10080, resets_at: 1797012641 } } } },
  { timestamp: at(6), ordinal: 10, type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1", duration_ms: 2893 } },
  { timestamp: at(7), ordinal: 11, type: "event_msg", payload: { type: "turn_aborted", turn_id: "turn-2", reason: "interrupted" } },
];
const text = (lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

function rig() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-codex-usage-"));
  const claude = path.join(dir, "claude"), codex = path.join(dir, "codex");
  fs.mkdirSync(path.join(codex, "2026", "12", "04"), { recursive: true });
  fs.mkdirSync(claude, { recursive: true });
  const store = new Store(path.join(dir, "test.sqlite"));
  const file = path.join(codex, "2026", "12", "04", `rollout-2026-12-04T22-02-53-${THREAD}.jsonl`);
  return { store, file, ledger: new UsageLedger(store, claude, codex), dir };
}

test("codex usage: a session file read in two goes is one ledger: calls priced, the prompt, the tool, the turn", async () => {
  const { store, file, ledger } = rig();
  const heard: CodexLimits[] = [];
  ledger.on("codexLimits", (l) => heard.push(l));
  fs.writeFileSync(file, text(HEAD));
  assert.equal(await ledger.scan(), 3, "a prompt, a tool call, a call");
  // The rest arrives later: the conversation and its model are remembered from the first go.
  fs.appendFileSync(file, text(TAIL));
  assert.equal(await ledger.scan(), 3, "a call, the turn, an interrupt");
  assert.equal(await ledger.scan(), 0, "nothing twice");

  const calls = store.db.prepare(`SELECT id, session_id, cwd, source, model, input, output, cache_read, thinking, cost_usd FROM usage ORDER BY ts`).all() as Record<string, unknown>[];
  // Input is kept without what the cache gave: 17,585 of input held 8,064 read from it.
  assert.deepEqual({ ...calls[0] }, { id: "resp-1", session_id: THREAD, cwd: "/tmp/vm-codex-usage/app", source: "phone", model: "gpt-6-luna", input: 9521, output: 5, cache_read: 8064, thinking: 0, cost_usd: (9521 * 0.1 + 8064 * 0.01 + 5 * 0.5) / 1e6 });
  assert.deepEqual([calls[1]!.input, calls[1]!.thinking, calls[1]!.cost_usd], [1_000_000, 400, 0.6]);
  const acts = store.db.prepare(`SELECT kind, tool, stage, value, done_ts FROM activity ORDER BY ts, kind`).all().map((r) => ({ ...(r as object) })) as Record<string, unknown>[];
  assert.deepEqual(acts.map((a) => a.kind), ["prompt", "tool", "turn", "interrupt"]);
  assert.deepEqual([acts[1]!.tool, acts[1]!.stage, acts[1]!.done_ts], ["exec", "commit", at(4)]);
  assert.equal(acts[2]!.value, 2893);
  const t = store.db.prepare(`SELECT title, source FROM transcripts WHERE session_id = ?`).get(THREAD) as { title: string; source: string };
  assert.deepEqual([t.title, t.source], ["Make the tests pass", "phone"], "Codex's note to itself is no prompt and no title");
  // The limits in that file are from 2026: history, not news for the gauge.
  assert.deepEqual(heard, []);
  store.close();
});

test("codex usage: a conversation the daemon started is kept under the daemon's session id, when it comes to be known", async () => {
  const { store, file, ledger } = rig();
  fs.writeFileSync(file, text(HEAD));
  await ledger.scan();
  const own = store.insertSession({ id: "daemon-session", cwd: "/tmp/vm-codex-usage/app", title: "t", model: null, permission_mode: "default", status: "idle", created_at: at(0), agent: "codex" });
  store.updateSession(own.id, { agent_thread: THREAD });
  fs.appendFileSync(file, text(TAIL));
  await ledger.scan();
  const ids = (t: string) => (store.db.prepare(`SELECT DISTINCT session_id FROM ${t}`).all() as { session_id: string }[]).map((r) => r.session_id);
  assert.deepEqual([ids("usage"), ids("activity"), ids("transcripts")], [["daemon-session"], ["daemon-session"], ["daemon-session"]]);
  store.close();
});

test("codex usage: limits newly written are news, and read as the gauge reads Claude's", async () => {
  const { store, file, ledger } = rig();
  const heard: CodexLimits[] = [];
  ledger.on("codexLimits", (l) => heard.push(l));
  const now = new Date().toISOString();
  fs.writeFileSync(file, text([HEAD[0]!, { timestamp: now, ordinal: 1, type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: 40, window_minutes: 300, resets_at: 1796447966 }, secondary: { used_percent: 12.5, window_minutes: 10080, resets_at: 1797012641 } } } }]));
  await ledger.scan();
  assert.deepEqual(heard, [{ thread: THREAD, at: now, fiveHour: { utilization: 0.4, resetsAt: 1796447966 }, sevenDay: { utilization: 0.125, resetsAt: 1797012641 } }]);
  const line = limitsLine(heard[0]!);
  assert.deepEqual(sessionMeter(line), { utilization: 0.4, resetsAt: 1796447966, agent: "codex" });
  assert.equal(codexLimits({ rate_limits: null }, THREAD, now), null);
  // Claude's own line says nothing of an agent, and its reading stays Claude's.
  assert.equal(sessionMeter({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.82 } } } })?.agent, undefined);
  store.close();
});

test("Codex weekly-only plans drive the session gauge and Live Activity with the weekly reset", () => {
  const resetsAt = 1797732825;
  const limits = codexLimits({ rate_limits: { primary: { used_percent: 7, window_minutes: 10080, resets_at: resetsAt }, secondary: null } }, THREAD, at(0))!;
  const line = limitsLine(limits);
  const meter = sessionMeter(line);
  assert.deepEqual(meter, { utilization: 0.07, resetsAt, agent: "codex", weekly: true });
  assert.deepEqual(weekMeter(line), { utilization: 0.07, resetsAt });
  assert.equal(sessionMeter({ ...line, agent: "claude" }), null);
  const tracker = new TurnTracker(resetsAt - 60, meter, () => (resetsAt - 1) * 1000);
  const state = tracker.state;
  assert.equal(state.session, 0.07);
  assert.equal(state.sessionWeekly, true);
  assert.equal(state.sessionResetsAt, resetsAt);
});

test("codex usage: who was driving, from the client's name", () => {
  assert.deepEqual(["vibemachine", "codex_work_desktop", "codex_cli_rs", "vm-acp-spike", null].map(codexSource), ["phone", "desktop", "terminal", "other", "other"]);
});

test("Plan usage follows a real early reset on desktop, ignores late files and survives restart without a fake session", async (t) => {
  const { SessionManager } = await import("../src/sessions.js");
  const { statsReport } = await import("../src/stats.js");
  const { store, dir } = rig();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = new SessionManager(store);
  const now = Date.now();
  const later = Math.floor(now / 1000) + 7 * 86400;
  const read = (ago: number, utilization: number, resetsAt = later): CodexLimits => ({
    thread: THREAD, at: new Date(now - ago).toISOString(), fiveHour: null, sevenDay: { utilization, resetsAt },
  });
  const spoken: number[] = [];
  manager.on("meter", m => spoken.push(m.utilization));
  manager.codexLimits(read(9000, 0.73, later - 5 * 86400));
  manager.codexLimits(read(6000, 0));
  manager.codexLimits(read(8000, 0.74, later - 5 * 86400));
  manager.codexLimits(read(5000, 0)); // same reading, newer time
  manager.codexLimits(read(5500, 0.99));
  manager.codexLimits({ ...read(100, 0.99), sevenDay: null });
  manager.codexLimits({ ...read(100, 0.99), at: "not-a-time" });
  manager.codexLimits(read(-3600000, 1));
  assert.deepEqual(spoken, [0.73, 0]);
  assert.equal(store.listSessions(1).length, 0);
  assert.equal(store.lastEventOfTypeAnywhere("rate_limit_event"), undefined);
  assert.ok(!store.getSetting("plan.codex")?.includes(THREAD));
  assert.equal(manager.latestMeter("claude"), null);
  assert.equal(manager.latestWeek("antigravity"), null);
  assert.deepEqual(manager.latestWeek("codex"), { utilization: 0, resetsAt: later });
  store.close();

  const reopened = new Store(path.join(dir, "test.sqlite"));
  const after = new SessionManager(reopened);
  after.codexLimits(read(7000, 0.75));
  assert.deepEqual(after.latestMeter("codex"), { utilization: 0, resetsAt: later, agent: "codex", weekly: true });
  const stats = statsReport(reopened, { since: at(0), until: new Date(now).toISOString(), bucket: "day" });
  assert.equal(stats.agents.length, 1);
  assert.equal(stats.agents[0]?.at, read(5000, 0).at);
  assert.equal(stats.agents[0]?.five_hour, null);
  assert.equal(stats.agents[0]?.seven_day?.resets_at, new Date(later * 1000).toISOString());
  assert.equal(stats.agents[0]?.seven_day?.utilization, 0);
  reopened.close();
});

test("phone limits still reach their session, and a later CLI reading replaces them only in account views", async () => {
  const { SessionManager } = await import("../src/sessions.js");
  const store = new Store(":memory:");
  const s = store.insertSession({ id: "a", cwd: "/tmp/app", title: "test", model: null, permission_mode: "default", status: "idle", created_at: at(0) });
  store.db.prepare("UPDATE sessions SET agent='codex', agent_thread=? WHERE id=?").run(THREAD, s.id);
  const manager = new SessionManager(store);
  const phone = { thread: THREAD, at: at(1), fiveHour: { utilization: 0.1, resetsAt: null }, sevenDay: { utilization: 0.2, resetsAt: null } };
  manager.codexLimits(phone);
  assert.equal(store.eventsSince(s.id, 0).length, 1);
  manager.codexLimits({ ...phone, at: at(2), thread: "cli", fiveHour: { utilization: 0.25, resetsAt: null }, sevenDay: null });
  assert.equal(store.eventsSince(s.id, 0).length, 1);
  assert.equal(manager.latestMeter("codex")?.utilization, 0.25);
  assert.equal(manager.latestWeek("codex"), null);
  assert.equal(new SessionManager(store).latestMeter("codex")?.utilization, 0.25);
  store.setSetting("plan.codex", "broken");
  assert.equal(new SessionManager(store).latestMeter("codex")?.utilization, 0.1, "older event-only database fallback");
  assert.equal(codexLimits({ rate_limits: { primary: { used_percent: 4, window_minutes: 1 } } }, THREAD, at(0)), null);
  store.close();
});

test("stats: each agent's share of the span and its own plan's windows, side by side", async () => {
  const { statsReport } = await import("../src/stats.js");
  const { store, file, ledger } = rig();
  fs.writeFileSync(file, text([...HEAD, ...TAIL]));
  await ledger.scan();
  assert.deepEqual((store.db.prepare(`SELECT DISTINCT agent FROM usage`).all() as { agent: string }[]).map((r) => r.agent), ["codex"]);
  // A call of Claude Code's (no agent on its row), and a reading of each plan in the stream.
  store.db.prepare(`INSERT INTO usage (id, session_id, cwd, source, model, ts, day, input, output, cache_read, cache_write_5m, cache_write_1h, thinking, cost_usd, sidechain) VALUES ('c1', 's-claude', '/tmp/vm-codex-usage/app', 'phone', 'claude-opus-5-5', ?, '2026-12-05', 1000, 100, 0, 0, 0, 0, 0.5, 0)`).run(at(8));
  const s = store.insertSession({ id: "s-claude", cwd: "/tmp/vm-codex-usage/app", title: "t", model: null, permission_mode: "default", status: "idle", created_at: at(0) });
  const soon = Math.round(Date.now() / 1000) + 3600;
  store.appendEvent(s.id, { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.82, resetsAt: soon } } } });
  store.appendEvent(s.id, limitsLine({ thread: THREAD, at: at(9), fiveHour: { utilization: 0.4, resetsAt: soon }, sevenDay: { utilization: 0.125, resetsAt: soon } }));
  const report = statsReport(store, { since: at(0), until: new Date(Date.UTC(2026, 11, 6)).toISOString(), bucket: "day" });
  const by = Object.fromEntries(report.agents.map((a) => [a.id, a]));
  assert.deepEqual(Object.keys(by), ["claude", "codex"], "Antigravity, unused and unread, is left out");
  assert.deepEqual([by.claude!.cost_usd, by.claude!.sessions, by.claude!.five_hour?.utilization], [0.5, 1, 0.82]);
  assert.deepEqual([by.codex!.requests, by.codex!.sessions, by.codex!.five_hour?.utilization, by.codex!.seven_day?.utilization], [2, 1, 0.4, 0.125]);
  assert.equal(report.windows.five_hour?.utilization, 0.82, "Claude's own windows are still Claude's alone");
  store.close();
});

test("codex usage: what was kept before its model had a price is priced once it has one", () => {
  const { store } = rig();
  const call = store.db.prepare(
    `INSERT INTO usage (id, session_id, cwd, source, model, ts, day, input, output, cache_read, cache_write_5m, cache_write_1h, thinking, cost_usd, sidechain, agent) VALUES (?, 's', '/tmp', 'phone', ?, ?, '2026-12-12', 2442, 617, 344960, 0, 0, 19, ?, 0, 'codex')`,
  );
  call.run("unpriced", "gpt-6.3-astra", at(1), null);
  call.run("mystery", "gpt-oss", at(2), null);
  call.run("priced", "gpt-6.3-astra", at(3), 1.5);
  const want = (2442 * 8 + 344960 * 0.4 + 617 * 40) / 1e6;
  const result = (extra: object) => ({ type: "result", subtype: "success", usage: { input_tokens: 2442, output_tokens: 617, cache_read_input_tokens: 344960, cache_creation_input_tokens: 0 }, modelUsage: { "gpt-6.3-astra": {} }, ...extra });
  const session = (id: string, agent: string | null) => store.insertSession({ id, title: id, cwd: "/tmp", model: "gpt-6.3-astra", permission_mode: "default", status: "idle", created_at: at(0), agent });
  session("codex-1", "codex");
  session("claude-1", null);
  const bare = store.appendEvent("codex-1", result({})).seq;
  const said = store.appendEvent("codex-1", result({ total_cost_usd: 0.25 })).seq;
  const failed = store.appendEvent("codex-1", { type: "result", subtype: "error_during_execution", usage: {} }).seq;
  const claude = store.appendEvent("claude-1", result({})).seq;

  assert.deepEqual(reprice(store.db), { calls: 1, turns: 1 });
  const cost = (id: string) => (store.db.prepare(`SELECT cost_usd FROM usage WHERE id = ?`).get(id) as { cost_usd: number | null }).cost_usd;
  assert.ok(Math.abs(cost("unpriced")! - want) < 1e-12);
  assert.equal(cost("mystery"), null, "still no price for it");
  assert.equal(cost("priced"), 1.5, "a price already there is left");
  const line = (seq: number) => JSON.parse((store.db.prepare(`SELECT json FROM events WHERE seq = ?`).get(seq) as { json: string }).json) as { total_cost_usd?: number };
  assert.ok(Math.abs(line(bare).total_cost_usd! - want) < 1e-12);
  assert.equal(line(said).total_cost_usd, 0.25);
  assert.equal(line(failed).total_cost_usd, undefined, "a turn with no tokens has no cost");
  assert.equal(line(claude).total_cost_usd, undefined, "Claude Code says its own");
  assert.deepEqual(reprice(store.db), { calls: 0, turns: 0 }, "nothing twice");
});
