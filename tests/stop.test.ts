// Stop, against a stand-in for Codex's adapter: one that never answers, and a Stop that comes late.
// And a projects folder that is a symlink. No provider, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-stop-")));
const real = path.join(root, "Projects"), link = path.join(root, "dev");
const fake = path.join(root, "agent.cjs");
fs.mkdirSync(path.join(real, "app"), { recursive: true });
fs.symlinkSync(real, link);
fs.writeFileSync(path.join(root, "auth.json"), "{}");
fs.copyFileSync(new URL("./fixtures/board-agent.cjs", import.meta.url), fake);
fs.chmodSync(fake, 0o755);
Object.assign(process.env, { PROJECTS_DIR: link, DATA_DIR: path.join(root, "data"), APNS_KEY_ID: "", APNS_KEY_PATH: "", APNS_TEAM_ID: "",
  PUSH_RELAY: "off", CLAUDE_BIN: fake, CODEX_HOME: root, CODEX_ACP_BIN: fake, AGY_BIN: fake, VM_RECEIPTS: path.join(root, "received.jsonl") });

const { Store } = await import("../src/db.js");
const { KeepAwake } = await import("../src/keepawake.js");
const { SessionManager } = await import("../src/sessions.js");
const { QueueManager } = await import("../src/queue.js");
const { projectRoot } = await import("../src/usage.js");

const app = path.join(link, "app");
execFileSync("git", ["-C", app, "init", "-qb", "main"]);
execFileSync("git", ["-C", app, "-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "base"]);
const GRACE = 300;
(SessionManager as unknown as { INTERRUPT_RESULT_GRACE_MS: number }).INTERRUPT_RESULT_GRACE_MS = GRACE;
const store = new Store(":memory:");
const manager = new SessionManager(store, new KeepAwake(null));
after(async () => {
  await manager.shutdown();
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (id: string, status: string) => {
  const deadline = Date.now() + 8000;
  while (store.getSession(id)!.status !== status && Date.now() < deadline) await pause(20);
  assert.equal(store.getSession(id)!.status, status);
};

test("stop: a Codex turn whose cancel is never answered ends, and the next prompt runs", async () => {
  const { id } = await manager.create({ cwd: app, agent: "codex", prompt: "hold-deaf" });
  await until(id, "running");
  await manager.interrupt(id);
  await until(id, "idle");
  await manager.prompt(id, "Carry on");
  await until(id, "idle");
  assert.equal(store.getSession(id)!.turns, 2);
  assert.match(fs.readFileSync(process.env.VM_RECEIPTS!, "utf8"), /Carry on/);
});

test("stop: one tapped as a turn ended doesn't end the next turn", async () => {
  const { id } = await manager.create({ cwd: app, agent: "codex", prompt: "Quick" });
  await until(id, "idle");
  await manager.interrupt(id);
  await manager.prompt(id, "hold-stop");
  await pause(GRACE * 2);
  assert.equal(store.getSession(id)!.status, "running");
  fs.writeFileSync(process.env.VM_RECEIPTS + ".stop", "");
  await until(id, "idle");
});

test("projects: through a symlink or at its folder, one project", async () => {
  const there = path.join(real, "app");
  const queue = new QueueManager(store, manager, () => ["claude", "codex"], 0);
  queue.setRule(app, { reviewer: "codex" });
  const task = queue.add({ cwd: there, prompt: "Named by its real folder" });
  assert.deepEqual([task.cwd, task.reviewer], [app, "codex"]);
  assert.equal(projectRoot(there), app);
  assert.equal(projectRoot(app), app);
  queue.stop();
});
