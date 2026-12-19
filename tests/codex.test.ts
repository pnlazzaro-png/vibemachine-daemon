import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ACP_AGENTS, acpAgent, antigravityMode, CodexLines, codexMode, turnCost, readOffer } from "../src/codex.js";
import { antigravityLimits, applyTurnLine, limitsLine } from "../src/codexusage.js";
import { Store } from "../src/db.js";
import { sessionMeter } from "../src/turnactivity.js";
import os from "node:os";
import { costOf, priceFor } from "../src/pricing.js";
import type { Line } from "../src/claude.js";

const spike = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "spike", "acp");
const hasSpike = (file: string) => fs.existsSync(path.join(spike, file));
const skipMissingSpike = (file: string) => (!hasSpike(file) ? "spike recording not in standalone daemon repo" : false);
type Json = Record<string, any>;

/** A recorded session (docs/spike/acp) played through the translator: its prompts, updates, permission requests and results. */
function replay(file: string, codex = new CodexLines("session-1", "/repo", "gpt-6-astra", "read-only", "2.13.0")): { lines: Line[]; turns: Line[][] } {
  const lines: Line[] = [];
  const turns: Line[][] = [];
  const prompts = new Set<number>();
  let asked = 0;
  for (const raw of fs.readFileSync(path.join(spike, file), "utf8").split("\n")) {
    if (!raw.trim()) continue;
    const { dir, msg } = JSON.parse(raw) as { dir: string; msg: Json };
    // From here the recording starts a new child and loads the conversation, which replays it: a
    // session lets that replay go by (the stream already has it).
    if (dir === "note" && msg === "step: load") break;
    if (typeof msg !== "object") continue;
    let out: Line[] = [];
    if (dir === "send" && msg.method === "session/prompt") {
      prompts.add(msg.id);
      out = codex.turn(msg.params.prompt[0].text, 1000);
      turns.push([]);
    } else if (dir === "recv" && msg.method === "session/update") out = codex.update(msg.params.update);
    else if (dir === "recv" && msg.method === "session/request_permission") out = codex.permission(`ask-${++asked}`, msg.params).lines;
    else if (dir === "recv" && prompts.has(msg.id) && msg.result) out = codex.result(msg.result, 5000);
    lines.push(...out);
    turns.at(-1)?.push(...out);
  }
  return { lines, turns };
}

const blocks = (l: Line): Json[] => {
  const content = (l.message as Json | undefined)?.content;
  return Array.isArray(content) ? content : [];
};
const uses = (ls: Line[]) => ls.filter((l) => l.type === "assistant").flatMap(blocks).filter((b) => b.type === "tool_use");
const results = (ls: Line[]) => ls.filter((l) => l.type === "user").flatMap(blocks).filter((b) => b.type === "tool_result");

test("codex: a recorded turn reads as a Claude Code turn would: init, the prompt, the tool and its output, the words, the result", { skip: skipMissingSpike("codex-acp-2.13.0-turns.jsonl") }, () => {
  const { turns } = replay("codex-acp-2.13.0-turns.jsonl");
  const turn = turns[0]!;
  assert.deepEqual([turn[0]!.type, turn[0]!.subtype, turn[0]!.agent, turn[0]!.model], ["system", "init", "codex", "gpt-6-astra"]);
  assert.equal(turn[1]!.type, "user");
  assert.equal(turn[1]!.isReplay, true);
  assert.match((turn[1]!.message as Json).content, /git status/);

  const status = uses(turn).find((u) => u.input.command === "git status");
  assert.ok(status, "the shell command is a Bash tool call");
  assert.equal(status.name, "Bash");
  const out = results(turn).find((r) => r.tool_use_id === status.id);
  assert.ok(out, "and it has a result");
  assert.match(out.content, /On branch main/);
  assert.equal(out.is_error, false);
  assert.equal(uses(turn).length, results(turn).length, "every tool call is answered once");

  const said = turn.filter((l) => l.type === "assistant").flatMap(blocks).filter((b) => b.type === "text");
  assert.ok(said.length > 0 && said.every((b) => b.text.trim().length > 0), "whole messages, none empty");
  const deltas = turn.filter((l) => l.type === "stream_event" && (l.event as Json).type === "content_block_delta").map((l) => (l.event as Json).delta.text).join("");
  assert.equal(deltas, said.map((b) => b.text).join(""), "what streamed is what the whole messages say");

  const result = turn.at(-1)!;
  assert.deepEqual([result.type, result.subtype, result.is_error, result.terminal_reason, result.duration_ms], ["result", "success", false, "completed", 4000]);
  assert.equal(result.result, said.at(-1)!.text, "the turn's last words");
  assert.deepEqual(result.usage, { input_tokens: 5336, output_tokens: 296, cache_read_input_tokens: 44544, cache_creation_input_tokens: 0 });
  // The recorded turn ran on 6 Astra: its tokens at that model's list prices.
  assert.ok(Math.abs((result.total_cost_usd as number) - (5336 * 10 + 44544 * 1 + 296 * 50) / 1e6) < 1e-12, "the turn's cost at list prices");
  assert.deepEqual(Object.values(result.modelUsage as Json), [{ contextWindow: 258400 }]);
  assert.equal(turn.filter((l) => l.type === "result").length, 1);
});

test("codex: a cancelled turn ends as an interrupted one, its open command closed", { skip: skipMissingSpike("codex-acp-2.13.0-turns.jsonl") }, () => {
  const { turns } = replay("codex-acp-2.13.0-turns.jsonl");
  const cancelled = turns.find((t) => t.at(-1)!.subtype === "error_during_execution");
  assert.ok(cancelled, "the recording's second turn was cancelled mid-command");
  assert.equal(cancelled.at(-1)!.terminal_reason, "aborted_streaming");
  assert.ok(cancelled.some((l) => l.type === "user" && blocks(l).some((b) => b.type === "text" && b.text.includes("[Request interrupted by user"))));
  const sleep = uses(cancelled).find((u) => /sleep 60/.test(u.input.command));
  assert.ok(sleep);
  assert.equal(results(cancelled).find((r) => r.tool_use_id === sleep.id)?.is_error, true);
});

test("codex: what it asks before a tool is a can_use_tool the phone can answer, with Always where Codex offers it", { skip: skipMissingSpike("codex-acp-2.13.0-permissions.jsonl") }, () => {
  const { turns } = replay("codex-acp-2.13.0-permissions.jsonl");
  const turn = turns[0]!;
  const asks = turn.filter((l) => l.type === "control_request").map((l) => l.request as Json);
  assert.equal(asks.length, 3);
  assert.ok(asks.every((a) => a.subtype === "can_use_tool"));
  const edit = asks[0]!;
  assert.deepEqual([edit.tool_name, edit.input.file_path, edit.input.content], ["Write", "/tmp/vm-acp-spike/repo-codex/plan.txt", "ok\n"], "a new file is a Write, with what it will hold");
  assert.equal(edit.permission_suggestions[0].optionId, "allow_for_session");
  const touch = asks[1]!;
  assert.deepEqual([touch.tool_name, touch.input.command], ["Bash", "touch touched-1.txt"]);
  assert.match(touch.permission_suggestions[0].label, /don't ask again for commands that start with/);
  // Each question follows its tool's own line, and no tool is drawn twice.
  for (const ask of asks) {
    const at = turn.findIndex((l) => l.type === "control_request" && (l.request as Json).tool_use_id === ask.tool_use_id);
    const use = turn.findIndex((l) => l.type === "assistant" && blocks(l).some((b) => b.type === "tool_use" && b.id === ask.tool_use_id));
    assert.ok(use >= 0 && use < at, `${ask.tool_use_id} is on the stream before it is asked about`);
  }
  const ids = uses(turn).map((u) => u.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(turn.filter((l) => l.type === "assistant").flatMap(blocks).some((b) => b.type === "thinking" && b.thinking.trim()), "its thoughts, where it had words for them");
  assert.ok(!turn.filter((l) => l.type === "assistant").flatMap(blocks).some((b) => (b.type === "thinking" && !b.thinking.trim()) || (b.type === "text" && !b.text.trim())), "and no empty ones");
});

test("codex: Claude Code's permission modes as Codex's own", () => {
  assert.equal(codexMode("default"), "read-only");
  assert.equal(codexMode("plan"), "read-only");
  assert.equal(codexMode("acceptEdits"), "workspace-write");
  assert.equal(codexMode("auto"), "agent");
  assert.equal(codexMode("bypassPermissions"), "agent-full-access");
  assert.equal(codexMode("agent"), "agent", "its own ids pass");
  assert.equal(codexMode("anything else"), "workspace-write");
  assert.equal(codexMode(undefined), "workspace-write");
});

test("codex: a turn that can't run says why and ends as failed", () => {
  const codex = new CodexLines("s", "/repo", null, "agent", null);
  codex.turn("hello", 1000);
  const [said, result] = codex.failure("Codex isn't signed in on this Mac.", 1010);
  assert.equal((said!.message as Json).content[0].text, "Codex isn't signed in on this Mac.");
  assert.deepEqual([result!.type, result!.is_error, result!.duration_ms], ["result", true, 10]);
});

test("codex: a turn's cost is its tokens at OpenAI's list prices, model by model", () => {
  // The spike's recorded turn: 5,336 of input, 44,544 read from the cache, 296 of output, on 6 Astra
  // ($10, $1 and $50 a million).
  const tokens = { totalTokens: 50176, inputTokens: 5336, cachedInputTokens: 44544, cacheWriteInputTokens: 0, outputTokens: 296, reasoningOutputTokens: 0 };
  const said = { stopReason: "end_turn", usage: { inputTokens: 5336, cachedReadTokens: 44544, cachedWriteTokens: 0, outputTokens: 296 }, _meta: { quota: { token_count: tokens, model_usage: [{ model: "gpt-6-astra", token_count: tokens }] } } };
  const want = (5336 * 10 + 44544 * 1 + 296 * 50) / 1e6;
  assert.ok(Math.abs(turnCost(said, "gpt-6.2-sol")! - want) < 1e-12, "the model Codex names, not the session's");
  // Without the adapter's own breakdown: the turn's totals at the session's model.
  assert.ok(Math.abs(turnCost({ usage: said.usage }, "gpt-6-astra")! - want) < 1e-12);
  // Two models in one turn are each priced as themselves.
  const two = { _meta: { quota: { model_usage: [{ model: "gpt-6.2-sol", token_count: { inputTokens: 1_000_000 } }, { model: "gpt-6-luna", token_count: { outputTokens: 1_000_000 } }] } } };
  assert.ok(Math.abs(turnCost(two, "x")! - 2.5) < 1e-12);
  // A model with no price here gives no figure, not a low one.
  assert.equal(turnCost({ usage: said.usage }, "gpt-9-nova"), null);
  assert.equal(turnCost({ _meta: { quota: { model_usage: [{ model: "gpt-6.2-sol", token_count: tokens }, { model: "gpt-9-nova", token_count: tokens }] } } }, "x"), null);
});

test("codex: the turn-end line carries the cost", () => {
  const codex = new CodexLines("s", "/tmp", "gpt-6.2-sol", "workspace-write", null);
  codex.turn("hi", 0);
  const end = codex.result({ stopReason: "end_turn", usage: { inputTokens: 1_000_000, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 100_000 } }, 10).at(-1)!;
  assert.equal(end.type, "result");
  assert.ok(Math.abs((end.total_cost_usd as number) - 3) < 1e-12);
  const unknown = new CodexLines("s", "/tmp", null, "workspace-write", null);
  unknown.turn("hi", 0);
  assert.equal("total_cost_usd" in unknown.result({ stopReason: "end_turn", usage: { inputTokens: 5 } }, 10).at(-1)!, false);
});

test("pricing: OpenAI's models by their own names, the longest name winning", () => {
  assert.deepEqual(priceFor("gpt-6.2-sol"), { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2, cacheWrite1h: 2 });
  assert.equal(priceFor("gpt-6-sol")?.cacheRead, 0.2);
  assert.equal(priceFor("gpt-5.4-mini")?.input, 0.75);
  assert.equal(priceFor("gpt-5.4")?.input, 2.5);
  assert.equal(priceFor("gpt-5.5-pro")?.output, 180);
  assert.equal(priceFor("gpt-5")?.output, 10);
  // A later model not listed has no price, where a bare gpt-5 prefix would have lent it one.
  assert.equal(priceFor("gpt-5.9-sol"), null);
  assert.equal(priceFor("gpt-7-sol"), null);
  assert.equal(costOf("gpt-6-luna", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite5m: 0, cacheWrite1h: 0 }), 0.61);
});

test("codex: its sixth effort level reaches the menu", () => {
  const said = { configOptions: [
    { id: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol", name: "6.2 Sol" }] },
    { id: "reasoning_effort", options: ["low", "medium", "high", "xhigh", "max", "ultra", "someday"].map((value) => ({ value })) },
  ] };
  assert.deepEqual(readOffer(said, { models: [], commands: [], at: null }, "now")?.models[0]?.efforts, ["low", "medium", "high", "xhigh", "max", "ultra"]);
});

test("codex: its plan is said as the todo list, whole each time", () => {
  const codex = new CodexLines("s", "/tmp", "gpt-6.2-sol", "workspace-write", null);
  codex.turn("hi", 0);
  const lines = codex.update({ sessionUpdate: "plan", entries: [
    { content: "Read the code", priority: "high", status: "completed" },
    { content: "Write the fix", priority: "medium", status: "in_progress" },
    { content: "Run the tests", priority: "low", status: "something new" },
    { priority: "low", status: "pending" },
  ] });
  const use = uses(lines)[0]!;
  assert.equal(use.name, "TodoWrite");
  assert.deepEqual((use.input as Json).todos, [
    { content: "Read the code", status: "completed", activeForm: "Read the code" },
    { content: "Write the fix", status: "in_progress", activeForm: "Write the fix" },
    { content: "Run the tests", status: "pending", activeForm: "Run the tests" },
  ]);
  assert.equal(results(lines)[0]!.tool_use_id, use.id);
  // A second plan is its own call; an emptied one clears the list.
  const again = uses(codex.update({ sessionUpdate: "plan", entries: [] }))[0]!;
  assert.notEqual(again.id, use.id);
  assert.deepEqual((again.input as Json).todos, []);
});

// ---------------------------------------------------------------- Gemini, the same driver

test("antigravity: a recorded session reads as a Claude Code turn would, under its own name", { skip: skipMissingSpike("antigravity-1.5.25-turns.jsonl") }, () => {
  const { turns } = replay("antigravity-1.5.25-turns.jsonl", new CodexLines("session-1", "/repo", "gemini-4-hydrogen", "default", "1.5.25", "antigravity"));
  const turn = turns[0]!;
  const init = turn[0]!;
  assert.deepEqual([init.type, init.subtype, init.agent, init.model, init.permissionMode], ["system", "init", "antigravity", "gemini-4-hydrogen", "default"]);
  // Its commands say what they run in `CommandLine`, and each is asked about before it runs.
  const first = uses(turn)[0]!;
  assert.deepEqual([first.name, (first.input as Json).command], ["Bash", "git status"]);
  const asks = turn.filter((l) => l.type === "control_request");
  assert.ok(asks.length >= 1 && (asks[0]!.request as Json).tool_name === "Bash");
  assert.match(String(results(turn)[0]!.content), /nothing to commit/);
  const result = turn.at(-1)!;
  assert.deepEqual([result.type, result.subtype], ["result", "success"]);
  // 17,138 of input, 24,426 read from the cache, 1,627 of output, at Gemini 4 Hydrogen's $1.50, $0.075 and $7.50.
  assert.ok(Math.abs((result.total_cost_usd as number) - (17138 * 1.5 + 24426 * 0.075 + 1627 * 7.5) / 1e6) < 1e-12);
  assert.equal((result.usage as Json).thinking_tokens, 1348);
  // The cancelled turn ends as an interrupt does.
  assert.equal(turns[1]!.at(-1)!.terminal_reason, "aborted_streaming");
});

test("antigravity: an edit shows what it changes before the diff arrives; a failed command is an error", () => {
  const lines = new CodexLines("s", "/repo", "gemini-4-hydrogen", "default", null, "antigravity");
  lines.turn("hi", 0);
  const use = uses(lines.update({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "edit", status: "in_progress", title: "File notes.txt", locations: [{ path: "/repo/notes.txt" }], rawInput: { Path: "/repo/notes.txt", Target: "two", Replacement: "hello" } }))[0]!;
  assert.deepEqual([use.name, use.input], ["Edit", { file_path: "/repo/notes.txt", old_string: "two", new_string: "hello" }]);
  uses(lines.update({ sessionUpdate: "tool_call", toolCallId: "c2", kind: "execute", status: "in_progress", title: "false", rawInput: { CommandLine: "false" } }));
  const done = results(lines.update({ sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: { output: "", exit_code: 1 }, content: [{ type: "content", content: { type: "text", text: "Command exited with code 1." } }] }))[0]!;
  assert.equal(done.is_error, true);
});

test("antigravity: its modes, its effort option, its name", () => {
  assert.deepEqual(["default", "plan", "acceptEdits", "auto", "bypassPermissions", "dontAsk", undefined].map(antigravityMode), ["default", "plan", "accept-edits", "auto", "auto", "auto", "default"]);
  assert.equal(acpAgent("antigravity")?.name, "Gemini");
  assert.equal(acpAgent("claude"), null);
  assert.equal(acpAgent(null), null);
  const said = { configOptions: [
    { id: "model", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
    { id: "thought_level", options: ["low", "medium", "high", "xhigh"].map((value) => ({ value })) },
    { id: "reasoning_effort", options: [{ value: "ultra" }] },
  ] };
  const offer = readOffer(said, { models: [], commands: [], at: null }, "now", ACP_AGENTS.antigravity)!;
  assert.deepEqual(offer.models.map((m) => [m.value, m.name, m.efforts]), [["gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"]]]);
  assert.deepEqual(priceFor("gemini-4-hydrogen"), { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite5m: 1.5, cacheWrite1h: 1.5 });
  assert.equal(priceFor("gemini-4-carbon")?.output, 20);
  assert.equal(priceFor("gemini-5-xenon"), null);
});

test("antigravity: its limits, from its own usage command, are its own plan's and no one else's", () => {
  // As `agy usage --json` printed it on a free tier (2026-12-07): a weekly limit only.
  const free = { command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-14T22:53:35Z" }] }] } } };
  const l = antigravityLimits(free, "now")!;
  assert.deepEqual([l.fiveHour, l.sevenDay], [null, { utilization: 0.25, resetsAt: Date.parse("2026-12-14T22:53:35Z") / 1000 }]);
  assert.equal(sessionMeter(limitsLine(l, "antigravity")), null, "no five-hour window, no gauge reading");
  // A paid tier's two windows, and two model groups: the fuller one of each window is the reading.
  const paid = { command: { data: { groups: [
    { buckets: [{ id: "a-5h", window: "five_hour", remaining_fraction: 0.9, reset_time: "2026-12-07T20:00:00Z" }, { id: "a-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-14T00:00:00Z" }] },
    { buckets: [{ id: "b-5h", window: "five_hour", remaining_fraction: 0.4, reset_time: "2026-12-07T21:00:00Z" }] },
  ] } } };
  const meter = sessionMeter(limitsLine(antigravityLimits(paid, "now")!, "antigravity"))!;
  assert.deepEqual([meter.agent, Math.round(meter.utilization * 100), meter.resetsAt], ["antigravity", 60, Date.parse("2026-12-07T21:00:00Z") / 1000]);
  assert.equal(antigravityLimits({ command: { data: { groups: [] } } }, "now"), null);
  assert.equal(antigravityLimits("nonsense", "now"), null);
});

test("antigravity: the ledger counts the turns the daemon runs: the prompt, the tools, the tokens", () => {
  const store = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vm-turns-")), "t.sqlite"));
  const lines = new CodexLines("sess", "/tmp/vm-turns/app", "gemini-4-hydrogen", "default", null, "antigravity");
  const session = { id: "sess", cwd: "/tmp/vm-turns/app" };
  let added = 0;
  const take = (ls: Line[]) => { for (const l of ls) added += applyTurnLine(store.db, session, l as Json); };
  take(lines.turn("Commit the fix\nplease", 1000));
  take(lines.update({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute", status: "in_progress", title: "git commit", rawInput: { CommandLine: "git commit -m fix" } }));
  take(lines.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: { exit_code: 0 }, content: [{ type: "content", content: { type: "text", text: "ok" } }] }));
  take(lines.result({ stopReason: "end_turn", usage: { inputTokens: 1_000_000, outputTokens: 100_000, cachedReadTokens: 2_000_000, thoughtTokens: 50 } }, 5000));
  assert.equal(added, 4, "a prompt, a tool call, a call's tokens, a turn");
  const u = { ...(store.db.prepare(`SELECT session_id, source, model, input, output, cache_read, thinking, cost_usd FROM usage`).get() as object) };
  assert.deepEqual(u, { session_id: "sess", source: "phone", model: "gemini-4-hydrogen", input: 1_000_000, output: 100_000, cache_read: 2_000_000, thinking: 50, cost_usd: 1.5 + 0.15 + 0.75 });
  const acts = store.db.prepare(`SELECT kind, tool, stage, ok, value FROM activity ORDER BY kind`).all().map((r) => ({ ...(r as object) })) as Json[];
  assert.deepEqual(acts.map((a) => a.kind), ["prompt", "tool", "turn"]);
  assert.deepEqual([acts[1]!.tool, acts[1]!.stage, acts[1]!.ok, acts[2]!.value], ["Bash", "commit", 1, 4000]);
  assert.equal((store.db.prepare(`SELECT title FROM transcripts WHERE session_id = 'sess'`).get() as { title: string }).title, "Commit the fix");
  store.close();
});

test("codex: Persistent and Ultra belong only to the models that offered them", () => {
  const offer = (currentValue: string, levels: string[]) => ({ configOptions: [
    { id: "model", currentValue, options: ["astra", "sol", "luna"].map((value) => ({ value })) },
    { id: "reasoning_effort", options: levels.map((value) => ({ value })) },
  ] });
  const initial = readOffer(offer("astra", ["low", "ultra", "persistent"]), { models: [], commands: [], at: null }, "1")!;
  assert.deepEqual(initial.models.map((m) => m.efforts), [["low", "ultra", "persistent"], [], []]);
  const sol = readOffer(offer("sol", ["low", "ultra"]), initial, "2")!;
  const lunar = readOffer(offer("luna", ["low", "unknown"]), sol, "3")!;
  assert.deepEqual(lunar.models.map((m) => m.efforts), [["low", "ultra", "persistent"], ["low", "ultra"], ["low"]]);
  const lost = readOffer(offer("astra", ["max"]), lunar, "4")!;
  assert.deepEqual(lost.models[0]?.efforts, ["max"]);
});

test("gemini: each model has its own levels and an orchestrator may have no effort control", () => {
  const response = (currentValue: string, levels?: string[]) => ({ configOptions: [
    { id: "model", currentValue, options: ["neon", "carbon", "orchestrator"].map((value) => ({ value })) },
    ...(levels ? [{ id: "thought_level", options: levels.map((value) => ({ value })) }] : []),
  ] });
  const gemini = ACP_AGENTS.antigravity;
  const first = readOffer(response("neon", ["high", "xhigh"]), { models: [], commands: [], at: null }, "1", gemini)!;
  assert.deepEqual(first.models.map(m => m.efforts), [["high", "xhigh"], [], []]);
  const second = readOffer(response("carbon", ["high"]), first, "2", gemini)!;
  const third = readOffer(response("orchestrator"), second, "3", gemini)!;
  assert.deepEqual(third.models.map(m => m.efforts), [["high", "xhigh"], ["high"], []]);
  const changed = readOffer(response("neon"), third, "4", gemini)!;
  assert.deepEqual(changed.models.map(m => m.efforts), [[], ["high"], []]);
});
