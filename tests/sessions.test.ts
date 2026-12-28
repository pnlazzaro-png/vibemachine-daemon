// The session manager against a stand-in for Claude Code: a child that answers the handshake, starts
// a turn and dies. The settings have to be in the environment before the daemon's modules load, so
// they are set here and the modules imported afterwards.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "vm-sessions-"));
const projects = path.join(root, "dev");
const repo = path.join(projects, "thing");
fs.mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repo });
const fake = path.join(root, "claude");
fs.writeFileSync(fake, `#!/usr/bin/env node
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type === "control_request") { console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } })); return; }
  if (m.type === "user") {
    require("node:fs").writeFileSync("last-prompt", JSON.stringify(m.message.content));
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s", model: "fake" }));
    if (m.message.content === "simulate provider error") {
      console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "Refused model" }));
      setTimeout(() => process.exit(0), 25);
      return;
    }
    process.stderr.write("warming up\\nerror: the model nope does not exist\\n");
    setTimeout(() => process.exit(1), 50);
  }
});
`, { mode: 0o755 });
Object.assign(process.env, { CLAUDE_BIN: fake, DATA_DIR: path.join(root, "data"), PROJECTS_DIR: projects, EXTRA_PROJECTS: "{}", PORT: "3999", LAN: "0", APNS_KEY_ID: "", APNS_KEY_PATH: "", APNS_TEAM_ID: "", PUSH_RELAY: "" });

const { Store } = await import("../src/db.js");
const { KeepAwake } = await import("../src/keepawake.js");
const { SessionManager } = await import("../src/sessions.js");

async function waitForExit(store: InstanceType<typeof Store>, id: string) {
  const deadline = Date.now() + 8000;
  while (store.getSession(id)?.status !== "failed" && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(store.getSession(id)?.status, "failed");
}

test("named session folders outside the projects directory allow only the selected paths", async () => {
  const { config } = await import("../src/config.js");
  const { listProjects } = await import("../src/projects.js");
  const { browse, saveProject, forgetProject, FolderError } = await import("../src/projectfolders.js");
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  const external = path.join(fs.realpathSync(root), "external");
  const nested = path.join(external, "nested");
  const sibling = path.join(external, "other");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(sibling);
  execFileSync("git", ["init", "-q"], { cwd: external });
  const previous = config.extraProjects;
  try {
    config.extraProjects = JSON.stringify({ External: external, Nested: nested });
    const listed = await listProjects(store);
    for (const [name, cwd] of Object.entries({ External: external, Nested: nested })) {
      assert.equal(listed.find(p => p.name === name)?.cwd, cwd);
      const row = await sessions.create({ cwd, prompt: "test" });
      assert.equal(row.cwd, cwd);
      assert.equal(row.project_name, name);
      assert.equal(row.project_repo, cwd === external);
      assert.equal(sessions.get(row.id)?.project_name, name);
      await waitForExit(store, row.id);
    }
    await assert.rejects(browse(store, external, 0), FolderError);
    assert.throws(() => saveProject(store, external, undefined, "New folder"), FolderError);
    assert.throws(() => saveProject(store, sibling, "Other"), FolderError);
    saveProject(store, nested, "Spring Glass");
    assert.equal(sessions.list().find(s => s.cwd === nested)?.project_name, "Spring Glass");
    assert.equal((await listProjects(store)).find(p => p.cwd === nested)?.name, "Spring Glass");
    forgetProject(store, nested);
    assert.equal(sessions.list().find(s => s.cwd === nested)?.project_name, "Nested");
    await assert.rejects(sessions.create({ cwd: sibling, prompt: "test" }), /PROJECTS_DIR/);
  } finally {
    config.extraProjects = previous;
    sessions.shutdown();
    store.close();
  }
});

test("a session may start in the Mac's own folder, listed first with no repo, and nowhere else outside PROJECTS_DIR", async () => {
  const { listProjects, macFolder } = await import("../src/projects.js");
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  try {
    const listed = await listProjects(store);
    assert.deepEqual(listed.map((p) => [p.name, p.repo]), [["Mac", false], ["thing", true]]);
    assert.equal(listed[0]!.cwd, path.join(root, "data", "Mac"));
    assert.ok(fs.statSync(macFolder()).isDirectory());
    const row = await sessions.create({ cwd: macFolder(), prompt: "What's using the disk?" });
    assert.equal(row.cwd, macFolder());
    await waitForExit(store, row.id);
    await assert.rejects(sessions.create({ cwd: os.tmpdir(), prompt: "x" }), /PROJECTS_DIR/);
    // The daemon's data beside the Mac's folder is not somewhere to start.
    await assert.rejects(sessions.create({ cwd: path.join(root, "data"), prompt: "x" }), /PROJECTS_DIR/);
  } finally {
    sessions.shutdown();
    store.close();
  }
});

test("removing a location blocks the next prompt and keeps its session history", async () => {
  const { addLocation, changeLocation, saveProject } = await import("../src/projectfolders.js");
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  const location = path.join(fs.realpathSync(root), "More projects");
  const cwd = path.join(location, "Nested");
  try {
    fs.mkdirSync(cwd, { recursive: true });
    addLocation(store, location);
    saveProject(store, cwd, "My project");
    const row = await sessions.create({ cwd, prompt: "First prompt" });
    await waitForExit(store, row.id);
    assert.equal(row.project_name, "My project");
    assert.equal(row.project_repo, false);
    changeLocation(store, location, false);
    await assert.rejects(sessions.prompt(row.id, "Must not run"), /Include this project location again/);
    assert.equal(sessions.list()[0]?.project_name, "My project");
    assert.equal(sessions.get(row.id)?.cwd, cwd);
    assert.ok(fs.existsSync(cwd));
  } finally {
    sessions.shutdown();
    store.close();
  }
});

test("a timer resumes a stopped child with continue, and a manual prompt cancels the next timer", async () => {
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  const id = "timer";
  store.insertSession({ id, cwd: repo, title: id, status: "failed", permission_mode: "default", model: null, created_at: new Date().toISOString() });
  async function lastPrompt() {
    await waitForExit(store, id);
    return JSON.parse(fs.readFileSync(path.join(repo, "last-prompt"), "utf8"));
  }
  try {
    const at = Date.now() + 60000;
    sessions.scheduleContinue({ [id]: 0 }, at);
    await sessions.runContinuations(new Date(at));
    assert.equal(await lastPrompt(), "continue");
    sessions.scheduleContinue({ [id]: sessions.get(id)!.turns }, at);
    await sessions.prompt(id, "manual");
    assert.equal(await lastPrompt(), "manual");
    assert.equal(sessions.get(id)?.continue_at, null);
  } finally {
    sessions.shutdown();
    store.close();
  }
});

test("provider failures stay failed through a clean process exit, never idle for review", async () => {
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  const statuses: string[] = [];
  sessions.on("session", ({ status }) => statuses.push(status));
  try {
    const row = await sessions.create({ cwd: repo, prompt: "simulate provider error", origin: projects });
    await waitForExit(store, row.id);
    const deadline = Date.now() + 5_000;
    while (!sessions.events(row.id, 0).some((e) => e.type === "host" && e.subtype === "exit") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(sessions.events(row.id, 0).some((e) => e.type === "host" && e.subtype === "exit"));
    assert.equal(sessions.get(row.id)?.status, "failed");
    assert.equal(statuses.includes("idle"), false);
  } finally {
    sessions.shutdown();
    store.close();
  }
});

test("a child that dies mid-turn ends the turn's Live Activity, says why, and leaves the others alone", async () => {
  const store = new Store(":memory:");
  const sessions = new SessionManager(store, new KeepAwake(null));
  const activity: string[] = [];
  const notes: { title: string; body: string }[] = [];
  sessions.on("activity", (a) => activity.push(a.event));
  sessions.on("notify", (n) => notes.push({ title: n.title, body: n.body }));
  const row = await sessions.create({ cwd: repo, prompt: "Do the thing" });
  try {
    await waitForExit(store, row.id);
    // The activity started with the turn and was ended with it, not left "working" on the Lock Screen.
    assert.deepEqual([activity[0], activity.at(-1)], ["start", "end"]);
    // The child's last words reach the stream and a push; the generic line is only a fallback.
    const exit = sessions.events(row.id, 0).map((e) => JSON.parse(e.json) as Record<string, unknown>).find((e) => e.type === "host" && e.subtype === "exit");
    assert.equal(exit?.code, 1);
    assert.match(String(exit?.stderr), /the model nope does not exist/);
    const stopped = notes.find((n) => n.title.endsWith("Claude Code stopped"));
    assert.equal(stopped?.body, "error: the model nope does not exist");
    // And the turn was closed on the stream for any phone replaying it.
    assert.ok(sessions.events(row.id, 0).some((e) => e.type === "host" && e.subtype === "turn_ended"));
  } finally {
    sessions.shutdown();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
