// The phone's signed routes, real Git, SQLite, session manager and JSON-RPC framing. Only the
// provider executables are stand-ins. Nothing in this test can contact a provider.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-board-api-")));
const repo = path.join(root, "dev", "app");
const fake = path.join(root, "agent.cjs");
const records = path.join(root, "received.jsonl");
fs.mkdirSync(repo, { recursive: true });
fs.writeFileSync(path.join(root, "auth.json"), "{}");
Object.assign(process.env, { PROJECTS_DIR: path.dirname(repo), DATA_DIR: path.join(root, "data"),
  PORT: "0", HOST: "127.0.0.1", LAN: "0", APNS_KEY_ID: "", APNS_KEY_PATH: "", APNS_TEAM_ID: "", PUSH_RELAY: "",
  CLAUDE_BIN: fake, CODEX_HOME: root, CODEX_ACP_BIN: fake, AGY_BIN: fake, VM_RECEIPTS: records });

const astra = "gpt-6.3-astra", sol = "gpt-6.2-sol";
const options = (model: string, effort = "medium") => [
  { id: "model", currentValue: model, options: [{ value: astra }, { value: sol }] },
  { id: "reasoning_effort", currentValue: effort, options: (model === astra ? ["medium", "persistent"] : ["medium"]).map((value) => ({ value })) },
];

fs.copyFileSync(new URL("./fixtures/board-agent.cjs", import.meta.url), fake);
fs.chmodSync(fake, 0o755);

const { Store } = await import("../src/db.js");
const { noteOffer } = await import("../src/codex.js");
const { KeepAwake } = await import("../src/keepawake.js");
const { SessionManager } = await import("../src/sessions.js");
const { startServer } = await import("../src/server.js");
const { sha256Hex, signingString } = await import("../src/auth.js");
const { config } = await import("../src/config.js");
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const device = randomUUID();

test("a signed team run reaches both CLIs, including model-specific effort, and returns bounded session replies", async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  git("config", "user.email", "tests@example.com");
  git("config", "user.name", "Test");
  git("commit", "--allow-empty", "-qm", "base");
  // The Mac command enrolls its own key in the same isolated store as the test phone.
  const store = new Store();
  store.insertDevice({ id: device, name: "test phone", public_key: publicKey.export({ type: "spki", format: "der" }).subarray(-65).toString("base64") });
  const manager = new SessionManager(store, new KeepAwake(null));
  Object.assign(config, { port: 0, lan: false, host: "127.0.0.1" });
  noteOffer({ configOptions: options(astra) });
  noteOffer({ configOptions: options(sol) });
  const server = startServer(store, manager);
  try {
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const send = async (url: string, expected: number, input?: unknown): Promise<any> => {
      const method = input ? "POST" : "GET";
      const body = input ? JSON.stringify(input) : "";
      const time = String(Date.now() / 1000);
      const payload = signingString(method, url, time, sha256Hex(body));
      const signature = sign("sha256", Buffer.from(payload), { key: privateKey, dsaEncoding: "ieee-p1363" });
      const response = await fetch(base + url, { method, headers: { "Content-Type": "application/json",
        "X-VM-Device": device, "X-VM-Timestamp": time, "X-VM-Signature": signature.toString("base64") },
        ...(input ? { body } : {}) });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    const waitFor = async (test: () => boolean) => {
      const deadline = Date.now() + 8000;
      while (!test() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      assert.ok(test(), "timed out waiting for the agents to finish");
    };
    const request = { id: randomUUID(), mode: "compare", cwd: repo, lead: "codex", partner: "claude",
      model: astra, effort: "persistent", prompt: "Test the board", permission: "ask" };
    assert.ok((await send("/health", 200)).api >= 12);
    assert.equal((await fetch(base + "/storage/previews")).status, 401);
    assert.equal((await fetch(base + "/storage/previews/clean", { method: "POST", body: "{}" })).status, 401);
    await send("/storage/previews/clean", 400, { mode: "clear", session_id: "invalid" });
    await send("/storage/previews/clean", 400, { mode: "archived", session_id: "invalid", token: "1".repeat(64) });
    assert.equal((await fetch(base + "/projects/locations")).status, 401);
    assert.equal((await fetch(base + "/projects/save", { method: "POST", body: "{}" })).status, 401);
    const locations = (await send("/projects/locations", 200)).locations;
    assert.equal(locations[0].cwd, path.dirname(repo));
    await send("/projects/location", 400, { cwd: root, enabled: true });
    await send("/projects/browse", 400, { cwd: root });
    await send("/projects/save", 400, { cwd: repo, create: "../unapproved" });
    const created = await send("/projects/save", 200, { cwd: path.dirname(repo), create: "New project", name: "Notes" });
    const nested = path.join(path.dirname(repo), "New project");
    assert.equal(created.selected, nested);
    assert.equal(created.projects.find((item: any) => item.cwd === nested)?.name, "Notes");
    assert.deepEqual((await send("/projects/browse", 200, { cwd: nested })).folders, []);
    await send("/projects/forget", 200, { cwd: nested });
    assert.equal(fs.existsSync(nested), true);
    assert.equal(store.listSessions().length, 0);
    assert.equal((await fetch(base + "/tasks/team", { method: "POST", body: JSON.stringify(request) })).status, 401);
    await send("/tasks/team", 400, { ...request, model: sol });
    await send("/tasks/team", 400, { ...request, model: sol, effort: "ultra" });
    await send("/tasks/team", 400, { ...request, model: undefined });
    await send("/tasks/team", 400, { ...request, lead: "claude", partner: "codex" });
    assert.equal(manager.list().length, 0);
    const { tasks } = await send("/tasks/team", 200, request);
    assert.equal(tasks.length, 2);
    await waitFor(() => store.teamTasks(request.id).every((task) => task.status === "review"));
    // A lost response can outlive the advertised model. A repeat of a known
    // run must be readable, while a new run must use the current choices.
    noteOffer({ configOptions: options(sol).map(o => o.id === "model" ? { ...o, options: [{ value: sol }] } : o) });
    await send("/tasks/team", 400, { ...request, id: randomUUID() });
    const again = await send("/tasks/team", 200, request);
    noteOffer({ configOptions: options(astra) });
    assert.equal(again.tasks[0].session_id, tasks[0].session_id);
    assert.equal((await send("/tasks", 200)).tasks.length, 2);
    const logs = fs.readFileSync(records, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logs.length, 2);
    const lead = logs.find(({ agent }) => agent === "codex");
    assert.equal(lead.model, astra);
    assert.equal(lead.effort, "persistent");
    assert.equal(lead.mode, "read-only");
    assert.equal(git("status", "--porcelain"), "");
    const session = tasks[0].session_id;
    const brief = `/sessions/${session}/brief`;
    assert.equal((await fetch(base + brief)).status, 401);
    assert.equal((await send(brief, 200)).reply, "Codex finished");
    assert.equal((await send(brief, 200)).prompt, request.prompt);
    assert.equal((await fetch(base + "/sessions/search", { method: "POST", body: "{}" })).status, 401);
    await send("/sessions/search", 400, { query: " ", scope: "all" });
    await send("/sessions/search", 400, { query: "a".repeat(513) });
    await send("/sessions/search", 400, { query: "test", scope: "tool" });
    const prompts = await send("/sessions/search", 200, { query: "board test", scope: "prompts" });
    assert.equal(prompts.indexing, false);
    assert.equal(prompts.matches[0].session_id, session);
    assert.equal(prompts.matches[0].snippet, request.prompt);
    assert.deepEqual(prompts.matches[0].sequences, [prompts.matches[0].seq]);
    const replies = await send("/sessions/search", 200, { query: '"Codex finished"', scope: "responses" });
    assert.equal(replies.matches[0].session_id, session);
    assert.equal(replies.matches[0].role, "assistant");
    assert.deepEqual((await send("/sessions/search", 200, { query: "worktree" })).matches, []);
    const changed = await send(`/sessions/${session}/settings`, 200, { model: sol });
    assert.equal(changed.session.effort, null);
    await send(`/sessions/${session}/settings`, 400, { effort: "persistent" });
    await send("/projects/save", 200, { cwd: repo, name: "Mobile app" });
    // The stand-in acknowledges the RPC but reports a different model. No prompt may go.
    const rejected = await send("/sessions", 201, { cwd: repo, agent: "codex", prompt: "must not run", model: "rejected-model" });
    assert.equal(rejected.session.project_name, "Mobile app");
    assert.equal(rejected.session.project_repo, true);
    await waitFor(() => store.getSession(rejected.session.id)?.status === "failed");
    assert.equal(fs.readFileSync(records, "utf8").trim().split("\n").length, 2);
    for (const task of tasks) await send(`/tasks/${task.id}/discard`, 200, {});
    assert.equal((await send(`/sessions/${session}`, 200)).session.checkout_closed, true);
    await assert.rejects(manager.prompt(session, "must not run"), /closed/);
    assert.throws(() => manager.scheduleContinue({ [session]: 1 }, Date.now() + 60_000), /changed/);

    // Deliberately leave the lead's ACP call pending, then send two more prompts. A reviewer
    // must not start at the first result, and every assignment gets just one reply.
    const receipts = () => fs.readFileSync(records, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(2);
    const build = { ...request, mode: "review", id: randomUUID(), prompt: "hold-review" };
    const { tasks: [job] } = await send("/tasks/team", 200, build);
    const url = `/sessions/${job.session_id}`;
    await waitFor(() => receipts().length === 1);
    await send(`${url}/prompt`, 202, { prompt: "second" });
    await send(`${url}/prompt`, 202, { prompt: "third", attachments: [{ name: "notes.txt", media_type: "text/plain", data: "aGk=" }] });
    assert.equal((await send(url, 200)).session.queued_prompts, 2);
    assert.equal(receipts().length, 1);
    assert.equal(store.teamTasks(build.id)[0]?.status, "running");
    fs.writeFileSync(records + ".review", "go");
    await waitFor(() => store.teamTasks(build.id)[0]?.status === "review");
    assert.deepEqual(receipts().map((line) => line.agent), ["codex", "codex", "codex", "claude"]);
    assert.deepEqual(receipts().slice(1, 3).map((line) => line.prompt), ["second", "third"]);
    assert.equal(store.getSession(job.session_id)?.turns, 3);
    assert.equal((await send(url, 200)).session.queued_prompts, undefined);
    assert.equal((await send(`${url}/brief`, 200)).prompt, "third");
    await send(`/tasks/${job.id}/discard`, 200, {});

    // Stop applies to the work the user is seeing, including anything behind it.
    const cancel = { ...build, id: randomUUID(), prompt: "hold-stop" };
    const { tasks: [paused] } = await send("/tasks/team", 200, cancel);
    const stopped = `/sessions/${paused.session_id}`;
    await waitFor(() => receipts().length === 5);
    await send(`${stopped}/prompt`, 202, { prompt: "must stay unsent" });
    await send(`${stopped}/interrupt`, 200, {});
    await waitFor(() => store.teamTasks(cancel.id)[0]?.status === "failed");
    assert.equal(receipts().length, 5);
    assert.equal(store.teamTasks(cancel.id)[0]?.review_session_id, null);
    assert.equal((await send(stopped, 200)).session.queued_prompts, undefined);
    assert.ok(store.eventsSince(paused.session_id, 0).some((event) => JSON.parse(event.json).subtype === "queue_cleared"));
    await send(`/tasks/${paused.id}/discard`, 200, {});

    // Stop can also arrive before the adapter's first handshake. A late ready event
    // must never send the cancelled turn. An explicit retry can open the same session.
    const gate = records + ".start";
    fs.writeFileSync(gate, "");
    const early = { ...build, id: randomUUID(), prompt: "never send during handshake" };
    const { tasks: [booting] } = await send("/tasks/team", 200, early);
    const boot = `/sessions/${booting.session_id}`;
    await send(`${boot}/interrupt`, 200, {});
    await waitFor(() => store.teamTasks(early.id)[0]?.status === "failed");
    fs.rmSync(gate);
    await send(`${boot}/prompt`, 202, { prompt: "explicit retry" });
    await waitFor(() => store.teamTasks(early.id)[0]?.status === "review");
    assert.equal(receipts().length, 6, "no late transmission or automatic handoff after Stop");
    assert.equal(store.teamTasks(early.id)[0]?.review_session_id, null);
    assert.equal(receipts().filter(({ prompt }) => prompt === "explicit retry").length, 1);
    assert.equal((await send(`${boot}/brief`, 200)).prompt, "explicit retry");
    await send(`/tasks/${booting.id}/discard`, 200, {});
    const cli = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      env: { ...process.env, PORT: new URL(base).port }, timeout: 15_000,
    });
    assert.match((await cli("models", "codex")).stdout, /gpt-6\.3-astra\s+medium persistent/);
    await assert.rejects(cli("team", "compare", "gemini", "antigravity", repo, "no"), /two different/);
    await assert.rejects(cli("team", "review", "codex", "claude", "--may", "anything", repo, "no"), /ask, safe or free/);
    const key = randomUUID();
    const args = ["team", "compare", "codex", "claude", "--id", key, "--model", astra, "--effort", "persistent", repo, "audit --may safe"];
    const run = await cli(...args);
    assert.match(run.stderr, new RegExp(key));
    await waitFor(() => store.teamTasks(key).every((t) => t.status === "review"));
    assert.equal(run.stdout.trim().split("\n").length, 2);
    await cli(...args);
    assert.equal(receipts().length, 8, "a CLI retry reuses its original team");
    for (const task of store.teamTasks(key)) {
      assert.equal(task.permission, "ask");
      assert.equal(task.prompt, "audit --may safe");
      assert.ok(run.stdout.includes(task.session_id!));
      await send(`/tasks/${task.id}/discard`, 200, {});
    }
    const solo = await cli("new", "--agent", "codex", "--model", astra, "--effort", "persistent", repo, "solo via CLI");
    await waitFor(() => store.getSession(solo.stdout.trim())?.status === "idle");
    assert.equal(receipts().at(-1).effort, "persistent");
    assert.equal(receipts().at(-1).prompt, "solo via CLI");
    const beforeGemini = receipts().length;
    const gemini = { operation_id: randomUUID(), cwd: repo, agent: "antigravity", model: "neon", effort: "xhigh", prompt: "Gemini via ACP" };
    const fresh = await send("/sessions", 201, gemini);
    const googleId = fresh.session.id;
    await waitFor(() => store.getSession(googleId)?.status === "idle");
    assert.equal(receipts().at(-1).agent, "antigravity");
    assert.equal(receipts().at(-1).effort, "xhigh");
    assert.equal((await send(`/sessions/${googleId}/brief`, 200)).reply, "Gemini finished");
    // Lose the first response, then sign again after the provider has finished.
    assert.equal((await send("/sessions", 201, gemini)).session.id, googleId);
    await send("/sessions", 409, { ...gemini, prompt: "different" });
    assert.equal(receipts().length, beforeGemini + 1);
    const carbon = await send(`/sessions/${googleId}/settings`, 200, { model: "carbon" });
    assert.equal(carbon.session.effort, null);
    await send("/sessions", 400, { ...gemini, model: "carbon" });
    const orchestrator = await send(`/sessions/${googleId}/settings`, 200, { model: "orchestrator" });
    assert.equal(orchestrator.session.effort, null);
    const follow = { operation_id: randomUUID(), prompt: "Continue on orchestrator" };
    await send(`/sessions/${googleId}/prompt`, 202, follow);
    await waitFor(() => store.getSession(googleId)?.status === "idle");
    await send(`/sessions/${googleId}/prompt`, 202, follow);
    assert.equal(store.getSession(googleId)?.status, "idle");
    assert.equal(receipts().length, beforeGemini + 2);
    assert.equal(receipts().at(-1).model, "orchestrator");
    assert.equal(receipts().at(-1).effort, null);
    await send(`/sessions/${googleId}/settings`, 400, { effort: "medium" });
    const denied = await send("/sessions", 201, { ...gemini, operation_id: randomUUID(), effort: "high", prompt: "Do not send this at medium" });
    await waitFor(() => store.getSession(denied.session.id)?.status === "failed");
    assert.equal(receipts().length, beforeGemini + 2);
    assert.equal((await fetch(base + "/sessions/history")).status, 401);
    await send("/sessions/history?before=-1", 400);
    await send("/sessions/history?before=99999999999999999", 400);
    const history = await send("/sessions/history", 200);
    assert.equal(history.next, null);
    assert.equal(history.sessions.find((row: any) => row.id === session).checkout_closed, true);
    assert.ok(history.sessions.every((row: any) => !("trail" in row) && !("thumb" in row)));
    assert.equal((await send("/sessions/history?before=1", 200)).sessions.length, 0);
    const mediaSession = randomUUID();
    store.insertSession({ id: mediaSession, title: "Storage check", cwd: repo, model: null, permission_mode: "default",
      status: "idle", created_at: new Date().toISOString() });
    const folder = path.join(config.dataDir, "captures", mediaSession);
    fs.mkdirSync(folder, { recursive: true });
    const pic = randomUUID();
    const file = path.join(folder, pic + ".png");
    fs.writeFileSync(file, "picture");
    store.insertCapture({ id: pic, session_id: mediaSession, turn: 1, kind: "look", screen: "image", width: 7, height: 7, path: file });
    const prompt = store.appendEvent(mediaSession, { type: "user", message: { content: "Keep this" } });
    const look = store.appendEvent(mediaSession, { type: "look", id: "look-" + pic, capture: { id: pic, width: 7, height: 7 } });
    const endpoint = `/sessions/${mediaSession}/history`;
    const page = endpoint + "?before=" + (look.seq + 1);
    assert.equal((await fetch(base + page)).status, 401);
    await send(endpoint + "?before=0", 400);
    await send(endpoint + "?before=hi", 400);
    assert.deepEqual((await send(page + "&pictures=1", 200)).events.map((e: any) => e.seq), [look.seq]);
    const review = await send("/storage/previews", 200);
    assert.equal(review.count, 1);
    assert.ok(!JSON.stringify(review).includes(folder));
    const clean = { mode: "clear", session_id: mediaSession, token: review.sessions[0].clear.token };
    await send("/storage/previews/clean", 409, { ...clean, token: "0".repeat(64) });
    assert.ok(fs.existsSync(file));
    assert.deepEqual(await send("/storage/previews/clean", 200, clean), { count: 1, bytes: 7, sessions: [mediaSession], skipped: 0 });
    await send("/storage/previews/clean", 409, clean);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual((await send(page, 200)).events.map((e: any) => e.seq), [prompt.seq]);
    assert.equal(store.getSession(mediaSession)?.last_seq, look.seq);
    fs.rmSync(path.join(repo, "answer.txt"));
    assert.equal(git("status", "--porcelain"), "");
    const task = { cwd: repo, prompt: "Queue once", operation_id: randomUUID() };
    const [a, b] = await Promise.all([send("/tasks", 200, task), send("/tasks", 200, task)]);
    assert.equal(a.task.id, b.task.id);
    assert.notEqual((await send("/tasks", 200, { ...task, operation_id: randomUUID() })).task.id, a.task.id);
    await send("/tasks", 409, { ...task, prompt: "different" });
    await send("/tasks", 400, { ...task, operation_id: "bad" });
    // Simulate a restart after dispatch but before a receipt was finalized.
    const uncertain = { ...task, operation_id: randomUUID() };
    const second = new Store();
    try {
      second.db.prepare("INSERT INTO send_receipts(device, operation, fingerprint) VALUES (?, ?, ?)")
        .run(device, uncertain.operation_id, sha256Hex("/tasks\n" + JSON.stringify(uncertain)));
    } finally {
      second.close();
    }
    await send("/tasks", 409, uncertain);
    const queued = (await send("/tasks", 200)).tasks.filter((t: any) => t.prompt === task.prompt);
    assert.equal(queued.length, 2, "only the original and deliberate second task were accepted");
  } finally {
    const closed = once(server, "close");
    server.close();
    await Promise.all([manager.shutdown(), closed]);
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
