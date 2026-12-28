import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/config.js";
import { Store } from "../src/db.js";
import { AUTOPILOT_DEFAULTS, cleanRule, cleanSettings, headroom, inHours, QueueManager, reviewPrompt, RULE_DEFAULTS, safeCommand, slug, taskPrompt, VERDICT_FILE, WORKTREES } from "../src/queue.js";
import { weekMeter } from "../src/turnactivity.js";
import type { SessionManager } from "../src/sessions.js";

test("queue: a task's branch name, and what its session is told", () => {
  assert.equal(slug("Fix the failing test!"), "fix-the-failing-test");
  assert.equal(slug("   "), "task");
  assert.ok(slug("a".repeat(80)).length <= 32);
  const told = taskPrompt("vm/fix-1234abcd", "Fix it.");
  assert.match(told, /vm\/fix-1234abcd/);
  assert.match(told, /Do not push, merge/);
  assert.match(told, /You need not commit/);
  assert.ok(told.endsWith("Task: Fix it."));
  assert.doesNotMatch(told, /one plain command at a time/);
  assert.match(taskPrompt("vm/fix-1234abcd", "Fix it.", true), /one plain command at a time/, "a safe task is told what runs unasked");
});

test("autopilot: it holds back the reserve, runs a few at once at most, and trusts a plan it can't read", () => {
  const s = { ...AUTOPILOT_DEFAULTS, enabled: true };
  assert.equal(headroom(s, 0, 0.5, "Claude").go, true);
  assert.equal(headroom(s, 0, null, "Claude").go, true, "no reading yet: nothing says it is full");
  const full = headroom(s, 0, 0.7, "Claude");
  assert.equal(full.go, false);
  assert.match(full.reason, /Claude is at 70% of its five hours; holding the last 30%/);
  assert.equal(headroom(s, 1, 0.1, "Claude").go, false, "one at once");
  assert.equal(headroom({ ...s, max_at_once: 2 }, 1, 0.1, "Claude").go, true);
  assert.deepEqual(cleanSettings({ enabled: true, reserve: 5, max_at_once: 99 }), { ...AUTOPILOT_DEFAULTS, enabled: true, reserve: 0.9, max_at_once: 4 });
  assert.equal(AUTOPILOT_DEFAULTS.no_ask, false, "tasks ask, until the user says they needn't");
  assert.deepEqual(cleanSettings({ reserve: "x" }), AUTOPILOT_DEFAULTS);
  assert.equal(AUTOPILOT_DEFAULTS.enabled, false, "off until switched on");
});

test("autopilot: the week's reserve, the hours it keeps, and the number it starts a day", () => {
  const s = { ...AUTOPILOT_DEFAULTS, enabled: true };
  assert.equal(s.week_reserve, 0.2);
  assert.equal(s.hours, null, "any hour, until it is given some");
  assert.equal(s.daily_max, 0, "no number a day, until it is given one");

  // The week: held back like the five hours, and a week it can't read stops nothing.
  assert.equal(headroom(s, 0, 0.1, "Claude", { week: 0.5 }).go, true);
  assert.equal(headroom(s, 0, 0.1, "Claude", { week: null }).go, true);
  const week = headroom(s, 0, 0.1, "Claude", { week: 0.85 });
  assert.equal(week.go, false);
  assert.match(week.reason, /Claude is at 85% of its week; holding the last 20%/);
  assert.equal(headroom({ ...s, week_reserve: 0 }, 0, 0.1, "Claude", { week: 0.99 }).go, true);
  assert.equal(headroom({ ...s, week_reserve: 0 }, 0, 0.1, "Claude", { week: 1 }).go, false, "a week used up is used up");

  // Hours: a span inside a day, one round midnight, and the same hour twice for the whole day.
  assert.equal(inHours(null, 3), true);
  assert.equal(inHours({ from: 9, to: 17 }, 9), true);
  assert.equal(inHours({ from: 9, to: 17 }, 17), false);
  assert.equal(inHours({ from: 22, to: 7 }, 23), true);
  assert.equal(inHours({ from: 22, to: 7 }, 6), true);
  assert.equal(inHours({ from: 22, to: 7 }, 7), false);
  assert.equal(inHours({ from: 22, to: 7 }, 12), false);
  assert.equal(inHours({ from: 8, to: 8 }, 3), true);
  const night = { ...s, hours: { from: 22, to: 7 } };
  const noon = headroom(night, 0, 0.1, "Claude", { hour: 12 });
  assert.equal(noon.go, false);
  assert.equal(noon.reason, "outside its hours, 22:00 to 07:00");
  assert.equal(headroom(night, 0, 0.1, "Claude", { hour: 2 }).go, true);

  // A day's number.
  const five = { ...s, daily_max: 5 };
  assert.equal(headroom(five, 0, 0.1, "Claude", { today: 4 }).go, true);
  const spent = headroom(five, 0, 0.1, "Claude", { today: 5 });
  assert.equal(spent.go, false);
  assert.equal(spent.reason, "5 tasks started today, 5 a day at most");
  assert.equal(headroom(s, 0, 0.1, "Claude", { today: 500 }).go, true, "no number given");

  // Settings as they come off the wire: clamped, cleared, or left as they were.
  const set = cleanSettings({ week_reserve: 2, hours: { from: 22, to: 7 }, daily_max: 999 });
  assert.equal(set.week_reserve, 0.9);
  assert.deepEqual(set.hours, { from: 22, to: 7 });
  assert.equal(set.daily_max, 50);
  assert.deepEqual(cleanSettings({ enabled: true }, set).hours, { from: 22, to: 7 }, "not named: left alone");
  assert.equal(cleanSettings({ hours: null }, set).hours, null, "null lifts them");
  assert.deepEqual(cleanSettings({ hours: { from: 25, to: "x" } }, set).hours, { from: 22, to: 7 }, "nonsense: left alone");
  assert.deepEqual(cleanSettings({ hours: { from: 9.5, to: 17 } }, set).hours, { from: 22, to: 7 });
  // Settings saved before these were known read with the defaults.
  assert.deepEqual(cleanSettings({ enabled: true, reserve: 0.3, max_at_once: 1, no_ask: false }), { ...AUTOPILOT_DEFAULTS, enabled: true });

  // The weekly window off a real rate-limit event.
  const line = { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.66, resetsAt: 1 }, seven_day: { utilization: 0.32, resetsAt: 1797037200 } } } };
  assert.deepEqual(weekMeter(line), { utilization: 0.32, resetsAt: 1797037200 });
  assert.equal(weekMeter({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.1 } } } }), null);
  assert.equal(weekMeter({ type: "assistant" }), null);
});

/** A session manager that starts nothing: it hands back a row, and the test says when its turn ends. */
class FakeSessions extends EventEmitter {
  rows = new Map<string, any>();
  made: any[] = [];
  used: number | null = null;
  week: number | null = null;
  /** An agent's own five hours, where the test gives it one apart from `used`. */
  usedBy: Record<string, number> = {};
  autoAllow: any = null;
  checkTaskPrompt: ((id: string) => void) | null = null;
  failFor?: string;
  async create(input: any): Promise<any> {
    if (this.failFor && this.failFor === input.agent) throw new Error("simulated launch failure");
    const row = { id: `0000000${this.made.length}-0000-4000-8000-000000000000`, status: "running", ...input };
    this.made.push(input);
    this.rows.set(row.id, row);
    return row;
  }
  busy(id: string): boolean {
    return ["starting", "running", "waiting"].includes(this.rows.get(id)?.status);
  }
  get(id: string): any {
    return this.rows.get(id);
  }
  latestMeter(agent?: string | null): any {
    const own = this.usedBy[agent ?? "claude"];
    if (own !== undefined) return { utilization: own };
    return this.used === null ? null : { utilization: this.used };
  }
  latestWeek(): any {
    return this.week === null ? null : { utilization: this.week };
  }
  end(id: string, status = "idle"): void {
    const row = { ...this.rows.get(id), status };
    this.rows.set(id, row);
    this.emit("session", row);
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

test("queue: a task runs in a worktree on its own branch, ends up for review, and is kept or thrown away", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-queue-")));
  const repo = path.join(root, "bloom");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  const was = config.projectsDir;
  (config as { projectsDir: string }).projectsDir = root;
  const store = new Store(":memory:");
  const sessions = new FakeSessions();
  let clock = new Date(2026, 11, 10, 12, 0, 0);
  const queue = new QueueManager(store, sessions as unknown as SessionManager, () => ["codex"], 0, () => clock);
  let changes = 0;
  queue.on("changed", () => changes++);
  try {
    assert.throws(() => queue.add({ cwd: root, prompt: "x" }), /git repository/);
    assert.throws(() => queue.add({ cwd: "/tmp", prompt: "x" }), /PROJECTS_DIR/);
    assert.throws(() => queue.add({ cwd: repo, prompt: "  " }), /needs a prompt/);

    // Started by hand: a branch and a worktree of its own, a session in it, told which project it is of.
    const task = queue.add({ cwd: repo, prompt: "Add a second file\nwith a line in it" });
    assert.equal(task.status, "queued");
    assert.equal(task.title, "Add a second file");
    const running = await queue.start(task.id);
    assert.equal(running.status, "running");
    assert.match(running.branch!, /^vm\/add-a-second-file-[0-9a-f]{8}$/);
    assert.ok(running.worktree!.startsWith(path.join(root, WORKTREES, "bloom")));
    assert.ok(fs.existsSync(path.join(running.worktree!, "a.txt")));
    assert.equal(sessions.made[0].cwd, running.worktree);
    assert.equal(sessions.made[0].origin, repo);
    assert.equal(sessions.made[0].agent, "codex", "nobody was named: the first agent that is ready");
    assert.equal(sessions.made[0].permissionMode, undefined, "the daemon's usual mode: it asks");
    assert.match(sessions.made[0].prompt, /Task: Add a second file/);
    await assert.rejects(queue.start(task.id), /not queued/);
    await assert.rejects(queue.discard(task.id), /running/);

    // The agent leaves work uncommitted; the turn ends: it is committed on the branch and put up for review.
    fs.writeFileSync(path.join(running.worktree!, "b.txt"), "two\n");
    sessions.end(running.session_id!);
    await queue.drained();
    const review = store.getTask(task.id)!;
    assert.equal(review.status, "review");
    assert.match(review.note!, /1 file changed, 1 insertion.*in 1 commit/);
    assert.equal(git(repo, "status", "--porcelain"), "", "the project's own checkout is untouched");
    assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(repo, "show", `${review.branch}:b.txt`), "two");

    // Kept: the worktree goes, the branch stays.
    const kept = await queue.accept(task.id);
    assert.equal(kept.status, "done");
    assert.ok(!fs.existsSync(running.worktree!));
    assert.equal(git(repo, "rev-parse", "--verify", "--quiet", review.branch!).length, 40);

    // A turn that changed nothing leaves no branch behind.
    const idle = queue.add({ cwd: repo, prompt: "Look around" });
    const looked = await queue.start(idle.id);
    sessions.end(looked.session_id!);
    await queue.drained();
    const nothing = store.getTask(idle.id)!;
    assert.equal(nothing.status, "done");
    assert.equal(nothing.note, "no changes");
    assert.equal(nothing.branch, null);
    assert.ok(!fs.existsSync(looked.worktree!));

    // Thrown away: the worktree and the branch both go. A queued one is simply taken out.
    const bad = queue.add({ cwd: repo, prompt: "Break things" });
    const broke = await queue.start(bad.id);
    fs.writeFileSync(path.join(broke.worktree!, "c.txt"), "three\n");
    sessions.end(broke.session_id!);
    await queue.drained();
    const gone = await queue.discard(bad.id);
    assert.equal(gone.status, "discarded");
    assert.ok(!fs.existsSync(broke.worktree!));
    assert.throws(() => git(repo, "rev-parse", "--verify", "--quiet", broke.branch!));
    assert.ok(!queue.list().some((t) => t.id === bad.id), "a discarded task is off the list");
    const waiting = queue.add({ cwd: repo, prompt: "Later" });
    queue.cancel(waiting.id);
    assert.equal(store.getTask(waiting.id), undefined);
    assert.ok(changes > 6);

    // Autopilot: off, it starts nothing; on, the oldest queued task while the plan has room.
    const first = queue.add({ cwd: repo, prompt: "First" });
    const second = queue.add({ cwd: repo, prompt: "Second" });
    await queue.tick();
    assert.equal(store.getTask(first.id)!.status, "queued");
    assert.equal(queue.autopilot().state, "off");
    sessions.used = 0.8;
    queue.setAutopilot({ enabled: true });
    await queue.drained();
    assert.equal(store.getTask(first.id)!.status, "queued", "its project isn't switched on for autopilot");
    assert.equal(queue.autopilot().reason, "no project with a task queued is switched on for autopilot");
    assert.deepEqual(queue.setRule(repo, { auto: true }), { auto: true, agent: null, reviewer: null });
    await queue.drained();
    assert.equal(store.getTask(first.id)!.status, "queued", "the plan is past the reserve");
    assert.equal(queue.autopilot().state, "holding");
    assert.match(queue.autopilot().reason, /Codex is at 80%/);
    sessions.used = 0.2;
    await queue.tick();
    assert.equal(store.getTask(first.id)!.status, "running");
    assert.equal(store.getTask(second.id)!.status, "queued", "one at once");
    assert.equal(queue.autopilot().state, "running");
    // The first one's turn ends: the next starts by itself.
    sessions.end(store.getTask(first.id)!.session_id!);
    await queue.drained();
    assert.equal(store.getTask(second.id)!.status, "running");
    queue.setAutopilot({ enabled: false });
    assert.equal(queue.autopilot().state, "off");
    // No ask: a task's session is started in the mode that never asks.
    queue.setAutopilot({ no_ask: true });
    const free = queue.add({ cwd: repo, prompt: "Unasked" });
    await queue.start(free.id);
    assert.equal(sessions.made.at(-1).permissionMode, "bypassPermissions");

    // The governor: everything that ran is over, and one task waits.
    for (const t of queue.list()) if (t.status === "running") sessions.end(t.session_id!);
    await queue.drained();
    const held = queue.add({ cwd: repo, prompt: "Held" });
    const status = () => store.getTask(held.id)!.status;
    // The week is past its reserve.
    sessions.week = 0.9;
    queue.setAutopilot({ enabled: true });
    await queue.drained();
    assert.equal(status(), "queued");
    assert.match(queue.autopilot().reason, /Codex is at 90% of its week/);
    sessions.week = 0.1;
    // Its hours are the night, and it is noon.
    queue.setAutopilot({ hours: { from: 22, to: 7 } });
    await queue.drained();
    assert.equal(status(), "queued");
    assert.equal(queue.autopilot().state, "holding");
    assert.equal(queue.autopilot().reason, "outside its hours, 22:00 to 07:00");
    // Today has had its number: every task above was started today by this clock... which the
    // rows don't follow (they are stamped with the real time), so the clock is put where they are.
    clock = new Date();
    queue.setAutopilot({ hours: null, daily_max: 2 });
    await queue.drained();
    assert.equal(status(), "queued");
    assert.match(queue.autopilot().reason, /tasks started today, 2 a day at most/);
    // Tomorrow, the count starts again.
    clock = new Date(Date.now() + 24 * 3600 * 1000);
    await queue.tick();
    assert.equal(status(), "running");
  } finally {
    queue.stop();
    (config as { projectsDir: string }).projectsDir = was;
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queue: what a safe task may run unasked", () => {
  for (const ok of ["npm test", "npm test -- --watch=false", "git status", "git diff HEAD~1", "git commit -m 'Fix the thing'", "swift test", "ls -la src", "npx tsc --noEmit", "node --import tsx --test tests/a.test.ts",
    // Seen on the first real run: a commit message with an address in it is an argument, not a redirect.
    'git commit -m "Add double(n) to math.js with a test" -m "Co-Authored-By: Claude <noreply@anthropic.com>"', "git commit -m 'one; two && three | four > five'", 'git commit -m "first line\n\nsecond; line"', "grep -rn 'a|b' src", `git commit -m "it's done; isn't it"`, 'git commit -m "say \\"hi\\"; ok"']) {
    assert.equal(safeCommand(ok), true, ok);
  }
  for (const no of [
    "rm -rf build", "git push", "git push origin main", "git reset --hard", "git checkout main", "git merge main", "curl https://example.com", "npm install left-pad", "npm testx",
    "npm test; rm -rf ~", "npm test && git push", "git status | sh", "echo hi > ~/.zshrc", "echo $(cat ~/.ssh/id_rsa)", "echo `whoami`", "ls\nrm -rf .", "npm test &", "echo ${HOME}",
    'git commit -m "$(rm -rf ~)"', 'git commit -m "`whoami`"', 'git commit -m "$HOME"', 'echo "a" > f', "echo 'a' | sh", 'git commit -m "left open', "git commit -m 'left open", "echo 'a'; rm -rf .", 'find . "-delete"', "find . '-exec' rm {} +", 'git "-c" core.pager=sh log', `echo "a'" ; rm -rf ~ ; echo "'b"`, `echo 'a"' ; rm -rf ~ ; echo '"b'`, 'echo "a\\" ; rm -rf ~ ; echo "b"',
    "find . -delete", "find . -exec rm {} +", "git -c core.pager=sh log", "git -C /tmp status", "git diff --output=/tmp/x", "", "   ", 42, null, undefined,
  ]) {
    assert.equal(safeCommand(no), false, String(no));
  }
});

test("queue: a project's rules as they come off the wire", () => {
  assert.deepEqual(RULE_DEFAULTS, { auto: false, agent: null, reviewer: null }, "autopilot starts nothing in a project until it is switched on");
  const set = cleanRule({ auto: true, agent: "codex", reviewer: "claude" });
  assert.deepEqual(set, { auto: true, agent: "codex", reviewer: "claude" });
  assert.deepEqual(cleanRule({ auto: false }, set), { auto: false, agent: "codex", reviewer: "claude" }, "not named: left alone");
  assert.deepEqual(cleanRule({ agent: "any", reviewer: "none" }, set), { auto: true, agent: null, reviewer: null });
  assert.deepEqual(cleanRule({ agent: "hal", reviewer: 7 }, set), set, "nonsense: left alone");
  const told = reviewPrompt("vm/fix-1234abcd", "0123456789abcdef0123", "Fix it.");
  assert.match(told, /git diff 0123456789ab\.\.HEAD/);
  assert.match(told, /VM-REVIEW\.txt/);
  assert.match(told, /Do not push, merge/);
  assert.ok(told.endsWith("The task was: Fix it."));
});

test("queue: rules, permissions, falling back, a hand-off and the report", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-queue-")));
  const repo = path.join(root, "bloom"), other = path.join(root, "moon");
  for (const dir of [repo, other]) {
    fs.mkdirSync(dir);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "first");
  }
  const was = config.projectsDir;
  (config as { projectsDir: string }).projectsDir = root;
  const store = new Store(":memory:");
  const sessions = new FakeSessions();
  let clock = new Date(2026, 11, 11, 9, 0, 0);
  const queue = new QueueManager(store, sessions as unknown as SessionManager, () => ["claude", "codex"], 0, () => clock);
  const status = (id: string) => store.getTask(id)!.status;
  try {
    assert.equal(typeof sessions.autoAllow, "function", "the queue answers a safe task's prompts");
    assert.throws(() => queue.setRule("/tmp", { auto: true }), /PROJECTS_DIR/);
    assert.throws(() => queue.add({ cwd: repo, prompt: "x", permission: "everything" }), /permission must be/);

    // The report starts from the first time it is asked for: nothing yet.
    assert.deepEqual({ ...queue.report(), since: "" }, { since: "", review: 0, failed: 0, nothing: 0, tasks: [] });
    clock = new Date(2026, 11, 11, 10, 0, 0);

    // Autopilot only starts tasks of a project switched on for it, the oldest of those first.
    queue.setAutopilot({ enabled: true });
    const moon = queue.add({ cwd: other, prompt: "In the project left manual" });
    const safe = queue.add({ cwd: repo, prompt: "A safe one", permission: "safe" });
    await queue.drained();
    assert.equal(status(moon.id), "queued");
    assert.equal(status(safe.id), "queued");
    queue.setRule(repo, { auto: true });
    await queue.drained();
    assert.equal(status(moon.id), "queued", "older, but its project is manual");
    assert.equal(status(safe.id), "running");
    assert.equal(sessions.made.at(-1).agent, "claude");
    assert.equal(sessions.made.at(-1).permissionMode, "acceptEdits", "a safe task's edits go unasked; its commands are answered by the queue");

    // A safe task's prompts: tests and git are answered here, anything else goes to the phone.
    const sid = store.getTask(safe.id)!.session_id!;
    const ask = (command: string, tool = "Bash") => queue.allows(sid, { request_id: "r", tool_name: tool, input: { command } });
    assert.equal(ask("npm test"), true);
    assert.equal(ask("git push"), false);
    assert.equal(ask("npm test", "WebFetch"), false);
    assert.equal(queue.allows("some-other-session", { request_id: "r", tool_name: "Bash", input: { command: "npm test" } }), false);

    // It ends with nothing changed: the report says so.
    sessions.end(sid);
    await queue.drained();
    assert.equal(status(safe.id), "done");
    assert.equal(queue.report().nothing, 1);
    assert.equal(queue.allows(sid, { request_id: "r", tool_name: "Bash", input: { command: "npm test" } }), false, "over: nothing is answered for it now");

    // Who takes a task: the project's own agent; a task that asks overrides any default,
    // one that is free never asks.
    queue.setAutopilot({ enabled: false });
    queue.setRule(repo, { agent: "codex" });
    const asks = queue.add({ cwd: repo, prompt: "Asks", permission: "ask" });
    await queue.start(asks.id);
    assert.equal(sessions.made.at(-1).agent, "codex", "the project's own agent");
    assert.equal(sessions.made.at(-1).permissionMode, "default");
    assert.equal(queue.allows(store.getTask(asks.id)!.session_id!, { request_id: "r", tool_name: "Bash", input: { command: "npm test" } }), false, "a task that asks, asks");
    const free = queue.add({ cwd: repo, prompt: "Free", permission: "free", agent: "claude" });
    await queue.start(free.id);
    assert.equal(sessions.made.at(-1).agent, "claude", "the one named for it, whatever the project keeps");
    assert.equal(sessions.made.at(-1).permissionMode, "bypassPermissions");
    sessions.end(store.getTask(asks.id)!.session_id!, "failed");
    sessions.end(store.getTask(free.id)!.session_id!);
    await queue.drained();
    assert.equal(status(asks.id), "failed");
    assert.equal(queue.report().failed, 1);

    // Falling back: the project's agent is at its reserve, so a task nobody was named for goes to
    // the next one ready; one named for the full agent waits.
    sessions.usedBy = { codex: 0.9, claude: 0.1 };
    const named = queue.add({ cwd: repo, prompt: "For Codex only", agent: "codex" });
    queue.setAutopilot({ enabled: true });
    await queue.drained();
    assert.equal(status(named.id), "queued");
    assert.match(queue.autopilot().reason, /Codex is at 90% of its five hours/);
    queue.cancel(named.id);
    const anyone = queue.add({ cwd: repo, prompt: "For anyone" });
    await queue.drained();
    assert.equal(status(anyone.id), "running");
    assert.equal(sessions.made.at(-1).agent, "claude", "Codex is full: Claude takes it");
    sessions.end(store.getTask(anyone.id)!.session_id!);
    await queue.drained();
    // With falling back off, it waits for the project's agent.
    queue.setAutopilot({ fallback: false });
    const waits = queue.add({ cwd: repo, prompt: "Waits for Codex" });
    await queue.drained();
    assert.equal(status(waits.id), "queued");
    assert.match(queue.autopilot().reason, /Codex is at 90%/);
    queue.cancel(waits.id);
    queue.setAutopilot({ enabled: false, fallback: true });
    sessions.usedBy = {};

    // A hand-off: the project's tasks are looked over by Claude. The work ends with a change, a
    // second session reads it in the same worktree and leaves a verdict and a fix.
    queue.setRule(repo, { reviewer: "claude" });
    const work = queue.add({ cwd: repo, prompt: "Add b" });
    assert.equal(work.reviewer, "claude", "the project's reviewer");
    assert.equal(queue.add({ cwd: repo, prompt: "Nobody reads this one", reviewer: "none" }).reviewer, null);
    assert.equal(queue.add({ cwd: other, prompt: "Its own reviewer", reviewer: "codex" }).reviewer, "codex");
    const started = await queue.start(work.id);
    fs.writeFileSync(path.join(started.worktree!, "b.txt"), "two\n");
    sessions.end(started.session_id!);
    await queue.drained();
    const handed = store.getTask(work.id)!;
    assert.equal(handed.status, "reviewing");
    assert.ok(handed.review_session_id && handed.review_session_id !== handed.session_id);
    const review = sessions.made.at(-1);
    assert.equal(review.agent, "claude");
    assert.equal(review.cwd, started.worktree, "in the same worktree");
    assert.equal(review.origin, repo);
    assert.match(review.prompt, /reviewing another agent's work/);
    assert.match(review.title, /^Review: Add b/);
    assert.equal(queue.autopilot().state, "off");
    await assert.rejects(queue.accept(work.id), /reviewing/);
    // The reviewer fixes a line, writes its verdict, and its turn ends.
    fs.writeFileSync(path.join(started.worktree!, "b.txt"), "two, fixed\n");
    fs.writeFileSync(path.join(started.worktree!, VERDICT_FILE), "Good to merge.\nI fixed the wording in b.txt.\n");
    sessions.end(handed.review_session_id!);
    await queue.drained();
    const done = store.getTask(work.id)!;
    assert.equal(done.status, "review");
    assert.equal(done.verdict, "Good to merge. I fixed the wording in b.txt.");
    assert.match(done.note!, /1 file changed.*in 2 commits/);
    assert.equal(git(repo, "show", `${done.branch}:b.txt`), "two, fixed");
    assert.throws(() => git(repo, "show", `${done.branch}:${VERDICT_FILE}`), "the verdict's file is not on the branch");
    assert.equal(git(repo, "status", "--porcelain"), "", "the project's own checkout is untouched");

    // The report: what is up for review and what failed since it was last read, newest first; read, it is empty.
    const report = queue.report();
    assert.equal(report.review, 1);
    assert.equal(report.nothing, 3, "the safe one, the free one and the one Claude took changed nothing");
    assert.equal(report.failed, 1);
    assert.equal(report.tasks[0]!.id, work.id);
    assert.equal(report.tasks[0]!.verdict, "Good to merge. I fixed the wording in b.txt.");
    clock = new Date(2026, 11, 11, 11, 0, 0);
    const read = queue.seen();
    assert.deepEqual([read.review, read.failed, read.nothing, read.tasks.length], [0, 0, 0, 0]);

    // A reviewer that isn't ready on this Mac: the task goes straight to the user, and says why.
    const lone = queue.add({ cwd: repo, prompt: "Add c", reviewer: "antigravity" });
    const ran = await queue.start(lone.id);
    fs.writeFileSync(path.join(ran.worktree!, "c.txt"), "three\n");
    sessions.end(ran.session_id!);
    await queue.drained();
    assert.equal(status(lone.id), "review");
    assert.match(store.getTask(lone.id)!.verdict!, /Not reviewed: Gemini isn't installed/);
  } finally {
    queue.stop();
    (config as { projectsDir: string }).projectsDir = was;
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("teams: linked checkouts share one Git writer while four agent turns run together", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-linked-")));
  const repo = path.join(root, "project");
  const linked = path.join(root, "second checkout");
  const was = config.projectsDir;
  (config as { projectsDir: string }).projectsDir = root;
  const store = new Store(":memory:");
  const sessions = new FakeSessions();
  const queue = new QueueManager(store, sessions as unknown as SessionManager, () => ["codex", "claude"], 0);
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git(repo, "config", "user.email", "tests@example.com");
    git(repo, "config", "user.name", "Tests");
    git(repo, "commit", "--allow-empty", "-qm", "base");
    git(repo, "worktree", "add", "-q", "-b", "linked", linked);
    // Hold each add briefly inside Git itself and detect overlapping writes
    // without depending on Git's intermittent missing-commondir diagnostic.
    const hooks = path.join(repo, ".git", "hooks");
    fs.mkdirSync(hooks, { recursive: true });
    git(repo, "config", "core.hooksPath", hooks);
    fs.writeFileSync(path.join(hooks, "post-checkout"), `#!/bin/sh
set -eu
common="$(git rev-parse --git-common-dir)"
mkdir "$common/in-progress" || exit 1
echo checkout >> "$common/entered"
sleep 0.08
rmdir "$common/in-progress"
`, { mode: 0o755 });
    const both = await Promise.all([repo, linked].map(cwd => queue.team({
      id: randomUUID(), cwd, mode: "compare", prompt: "Check the branch",
      lead: "codex", partner: "claude", permission: "ask",
    })));
    const tasks = both.flat();
    assert.equal(tasks.length, 4);
    assert.ok(tasks.every(t => t.status === "running" && t.session_id), JSON.stringify(tasks.map(t => t.note)));
    assert.equal(fs.readFileSync(path.join(repo, ".git", "entered"), "utf8"), "checkout\n".repeat(4));
    for (const task of tasks) sessions.end(task.session_id!);
    await queue.drained();
    await Promise.all(tasks.map(task => queue.discard(task.id)));
    assert.equal(git(repo, "worktree", "list").split("\n").length, 2);
    assert.equal(git(repo, "branch", "--list", "vm/*"), "");
  } finally {
    queue.stop();
    store.close();
    (config as { projectsDir: string }).projectsDir = was;
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("teams: replay-safe parallel work, pinned lead settings, explicit hand-off, no silent fallback", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-team-")));
  const repo = path.join(root, "notes");
  fs.mkdirSync(repo);
  const was = config.projectsDir;
  (config as { projectsDir: string }).projectsDir = root;
  const store = new Store(":memory:");
  const sessions = new FakeSessions();
  let ready = true;
  const queue = new QueueManager(store, sessions as unknown as SessionManager, () => ready ? ["codex", "claude", "antigravity"] : ["codex"], 0);
  const request = { id: "3105c290-0862-48be-bb5c-4a37ed4a71b1", cwd: repo, prompt: "Improve the empty state", mode: "compare",
    lead: "codex", partner: "claude", permission: "ask", model: "gpt-6.3-astra", effort: "persistent" };
  try {
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "T");
    await assert.rejects(queue.team(request), /first commit/);
    git(repo, "commit", "--allow-empty", "-qm", "start");
    await assert.rejects(queue.team({ ...request, id: "bad" }), /UUID/);
    await assert.rejects(queue.team({ ...request, mode: "other" }), /review or compare/);
    await assert.rejects(queue.team({ ...request, partner: "codex" }), /different coding agents/);
    await assert.rejects(queue.team({ ...request, prompt: " " }), /characters/);
    await assert.rejects(queue.team({ ...request, permission: "anything" }), /ask, safe or free/);
    ready = false;
    await assert.rejects(queue.team(request), /Both agents/);
    assert.deepEqual(queue.list(), []);
    ready = true;
    const [first, second] = await Promise.all([queue.team(request), queue.team(request)]);
    assert.deepEqual(first, second, "a racing retry gets the same complete receipt");
    assert.ok(first.every((t) => t.status === "running" && t.session_id));
    assert.equal(sessions.made.length, 2);
    const [a, b] = store.teamTasks(request.id);
    assert.ok(a && b);
    assert.equal(a.base, b.base);
    assert.equal(a.base, git(repo, "rev-parse", "HEAD"));
    assert.notEqual(a.worktree, b.worktree);
    assert.notEqual(a.branch, b.branch);
    assert.equal(a.reviewer, null);
    assert.equal(a.agent, "codex");
    assert.equal(b.agent, "claude");
    const lead = sessions.made.find((s) => s.agent === "codex");
    assert.equal(lead.effort, "persistent");
    assert.equal(lead.model, request.model);
    assert.equal(lead.permissionMode, "default");
    assert.equal(sessions.made.find((s) => s.agent === "claude").model, undefined);
    for (const t of [a, b]) {
      assert.equal(t.status, "running");
      fs.writeFileSync(path.join(t.worktree!, "file.txt"), t.agent!);
      sessions.end(t.session_id!);
    }
    await queue.drained();
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.equal(store.getTask(a.id)?.status, "review");
    assert.equal(store.getTask(b.id)?.status, "review");
    const later = path.join(a.worktree!, "after-review");
    fs.writeFileSync(later, "do not erase this");
    await assert.rejects(queue.accept(a.id), /uncommitted/);
    await assert.rejects(queue.discard(a.id), /uncommitted/);
    assert.equal(fs.readFileSync(later, "utf8"), "do not erase this");
    assert.equal(store.getTask(a.id)?.status, "review");
    fs.unlinkSync(later);
    const accepting = queue.accept(a.id);
    await assert.rejects(queue.discard(a.id), /already being saved/);
    assert.throws(() => sessions.checkTaskPrompt!(a.session_id!), /being saved/);
    await accepting;
    assert.throws(() => sessions.checkTaskPrompt!(a.session_id!), /closed/);
    await assert.rejects(queue.discard(a.id), /done/);
    await queue.discard(b.id);
    await queue.team(request);
    assert.equal(sessions.made.length, 2, "even discarded work cannot be relaunched by retry");
    await assert.rejects(queue.team({ ...request, prompt: "another prompt" }), /already belongs/);
    const [review] = await queue.team({ ...request, id: "0a2f4646-28ca-4ed0-a9a8-80b3a9cb5492", mode: "review", partner: "antigravity", permission: "free" });
    assert.ok(review?.worktree);
    assert.equal(sessions.made.length, 3);
    assert.equal(sessions.made.at(-1).permissionMode, "bypassPermissions", "a no-ask team's builder never asks");
    fs.writeFileSync(path.join(review.worktree, "example"), "a");
    sessions.end(review.session_id!);
    await queue.drained();
    const reviewing = store.getTask(review.id)!;
    assert.equal(reviewing.status, "reviewing");
    assert.throws(() => sessions.checkTaskPrompt!(review.session_id!), /other agent/);
    assert.doesNotThrow(() => sessions.checkTaskPrompt!(reviewing.review_session_id!));
    assert.equal(sessions.made.at(-1).agent, "antigravity");
    assert.equal(sessions.made.at(-1).permissionMode, "bypassPermissions", "nor does its reviewer");
    assert.equal(sessions.made.at(-1).cwd, review.worktree);
    assert.equal(sessions.made.at(-1).effort, undefined);
    fs.writeFileSync(path.join(review.worktree, VERDICT_FILE), "Looks good");
    sessions.end(reviewing.review_session_id!);
    await queue.drained();
    assert.equal(store.getTask(review.id)?.status, "review");
    assert.equal(store.getTask(review.id)?.verdict, "Looks good");
    const count = sessions.made.length;
    sessions.end(review.session_id!, "running");
    await queue.drained();
    assert.equal(store.getTask(review.id)?.status, "running");
    assert.equal(store.getTask(review.id)?.verdict, null);
    fs.writeFileSync(path.join(review.worktree, "example"), "b");
    sessions.end(review.session_id!);
    await queue.drained();
    assert.equal(sessions.made.length, count, "a follow-up never spawns an extra reviewer");
    assert.equal(store.getTask(review.id)?.status, "review");
    assert.equal(git(review.worktree, "show", "HEAD:example"), "b");
    sessions.end(reviewing.review_session_id!, "running");
    await queue.drained();
    assert.equal(store.getTask(review.id)?.status, "reviewing");
    fs.writeFileSync(path.join(review.worktree, VERDICT_FILE), "Checked the follow-up");
    sessions.end(reviewing.review_session_id!);
    await queue.drained();
    assert.equal(store.getTask(review.id)?.verdict, "Checked the follow-up");
    assert.equal(store.getTask(review.id)?.status, "review");
    await queue.discard(review.id);

    const [mistake] = await queue.team({ ...request, mode: "review", id: "daa0c99b-b422-49fe-9cc6-c1c1b9e7a724" });
    const dir = mistake!.worktree!;
    git(dir, "switch", "-qc", "not-the-task");
    fs.writeFileSync(path.join(dir, "unsaved"), "uncommitted");
    const before = sessions.made.length;
    sessions.end(mistake!.session_id!);
    await queue.drained();
    assert.equal(store.getTask(mistake!.id)?.status, "failed");
    assert.equal(sessions.made.length, before, "a Git failure must not trigger a reviewer");
    await assert.rejects(queue.accept(mistake!.id), /changed branches/);
    assert.equal(git(dir, "status", "--porcelain"), "?? unsaved");
    git(dir, "switch", "-q", mistake!.branch!);
    fs.unlinkSync(path.join(dir, "unsaved"));
    await queue.discard(mistake!.id);

    const failedInput = { ...request, id: "06b9ce59-2577-4a4b-85ae-d2d10c64ea2a" };
    sessions.failFor = "claude";
    const partial = await queue.team(failedInput);
    assert.deepEqual(partial.map((t) => t.status), ["running", "failed"]);
    assert.equal(partial[1]?.note, "simulated launch failure");
    assert.equal(partial[1]?.branch, null);
    sessions.end(partial[0]!.session_id!);
    await queue.drained();
    assert.equal(store.getTask(partial[0]!.id)?.status, "review", "a text comparison stays readable");
    assert.equal(store.getTask(partial[0]!.id)?.note, "no changes");
    const last = sessions.made.length;
    await queue.team(failedInput);
    assert.equal(sessions.made.length, last, "retries leave successful work alone");
    for (const t of partial) await queue.discard(t.id);
    const pending = store.insertTask({ id: "abc", cwd: repo, title: "pending", prompt: "pending", agent: "claude", created_at: new Date().toISOString() });
    store.updateTask(pending.id, { team_id: "team", team_mode: "compare" });
    const recovered = new QueueManager(store, new FakeSessions() as unknown as SessionManager, () => ["codex"], 0);
    assert.equal(store.getTask(pending.id)?.status, "failed", "Autopilot must never start an interrupted team on restart");
    recovered.stop();
  } finally {
    queue.stop();
    store.close();
    (config as { projectsDir: string }).projectsDir = was;
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test("autopilot: a task Git can't start fails, and the one behind it runs", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-queue-")));
  const empty = path.join(root, "empty"), repo = path.join(root, "bloom");
  for (const dir of [empty, repo]) {
    fs.mkdirSync(dir);
    execFileSync("git", ["init", "-q", "-b", "main", dir]);
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "T");
  }
  git(repo, "commit", "-q", "--allow-empty", "-m", "first"); // `empty` has no commit to branch from.
  const was = config.projectsDir;
  (config as { projectsDir: string }).projectsDir = root;
  const store = new Store(":memory:");
  const queue = new QueueManager(store, new FakeSessions() as unknown as SessionManager, () => ["claude"], 0);
  try {
    for (const dir of [empty, repo]) queue.setRule(dir, { auto: true });
    const bad = queue.add({ cwd: empty, prompt: "Nothing to branch from" });
    const good = queue.add({ cwd: repo, prompt: "Fine" });
    queue.setAutopilot({ enabled: true });
    await queue.drained();
    await queue.tick();
    assert.equal(store.getTask(bad.id)!.status, "failed");
    assert.ok(store.getTask(bad.id)!.note);
    assert.equal(store.getTask(good.id)!.status, "running");
  } finally {
    queue.stop();
    (config as { projectsDir: string }).projectsDir = was;
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("queue: an additional checkout can supply worktrees, but a removed location or nested folder cannot", async () => {
  const { addLocation, changeLocation, sessionFolderAllowed } = await import("../src/projectfolders.js");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-extra-checkout-")));
  const was = config.projectsDir;
  config.projectsDir = path.join(root, "dev");
  const other = path.join(root, "Work");
  const repo = path.join(other, "App");
  const nested = path.join(repo, "Mobile");
  fs.mkdirSync(nested, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.email=t@example.com", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "initial");
  const store = new Store(":memory:");
  const sessions = new FakeSessions();
  const queue = new QueueManager(store, sessions as unknown as SessionManager, () => ["codex"], 0);
  try {
    addLocation(store, other);
    assert.throws(() => queue.add({ cwd: nested, prompt: "test" }), /git repository/);
    const task = queue.add({ cwd: repo, prompt: "test" });
    changeLocation(store, other, false);
    await assert.rejects(queue.start(task.id), /included project location/);
    assert.equal(sessions.made.length, 0);
    addLocation(store, other);
    const running = await queue.start(task.id);
    assert.equal(running.status, "running");
    assert.equal(sessions.made[0].origin, repo);
    assert.equal(sessionFolderAllowed(running.worktree!, store), true);
    sessions.end(running.session_id!);
    await queue.drained();
    assert.equal(git(repo, "worktree", "list").split("\n").length, 1);
  } finally {
    queue.stop();
    store.close();
    config.projectsDir = was;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
