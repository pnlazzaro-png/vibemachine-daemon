// The queue and autopilot (Pete, 2026-12-10: "a factory of agents"). A project has a backlog of
// tasks, written once on the phone. A task that is started gets a git worktree of its own, on a
// branch of its own cut from the project's HEAD, and a session to do it there: the project's own
// checkout is never touched, so two agents can't write over each other (they did share one, on
// 2026-12-08, and it held only by luck). When the session's turn ends the work is committed on the
// branch if the agent left any uncommitted, and the task waits for review with the change in a
// line. Nothing is merged or pushed here: the branch is the user's to take or throw away.
//
// Autopilot starts queued tasks by itself, oldest first, while the agent's plan has room: it holds
// back a reserve of the five-hour window and of the week so the user isn't locked out, runs a few
// at once at most, keeps to the hours of the day and the number of tasks a day it is given (any
// hour and no number, until it is given them), and is off until switched on. It starts nothing
// that isn't in the queue.
//
// Rules a project keeps (2026-12-11): whether autopilot may start its tasks at all (it may not,
// until the project is switched on), which agent takes a task nobody was named for, and which
// agent looks a task's work over before it comes to the user. A task says what its agent may do
// unasked: ask before every command, run "safe" commands (tests, builds and local git, one plain
// command at a time) unasked, or anything. A task with a reviewer is handed to it when its turn
// ends with changes: a second session, in the same worktree, that reads the diff, fixes what it
// must, and leaves a verdict; then the task waits for the user as before. And a report: what came
// up for review, failed or changed nothing since the user last looked.
//
// Worktrees stand under PROJECTS_DIR (a session's folder must), in a dot folder beside the repos:
// <PROJECTS_DIR>/.vibemachine-worktrees/<project>/<task>.
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { sessionFolderAllowed } from "./projectfolders.js";
import { projectPath } from "./projectpath.js";
import { config } from "./config.js";
import type { Store, TaskRow } from "./db.js";
import { AGENTS, BadRequestError, type Agent, type SessionInfo, type SessionManager } from "./sessions.js";
import { RefusedError, type PermissionRequest } from "./claude.js";
import { windowNow } from "./turnactivity.js";

const run = promisify(execFile);

export const WORKTREES = ".vibemachine-worktrees";

export interface AutopilotSettings {
  enabled: boolean;
  /** The share of the five-hour window it leaves alone, 0…0.9. */
  reserve: number;
  /** How many tasks it runs at once. */
  max_at_once: number;
  /**
   * A task's session never asks before a tool (the CLI's bypassPermissions, "No ask"). Off, a task
   * runs in the daemon's usual mode and waits on the phone when its agent wants to run a command,
   * as any session does: a queue left alone then stops at its first question (found on the first
   * real run, 2026-12-10). On, it is the user's word that tasks may run anything in their
   * worktree, and on the Mac, unasked. For every task, however it was started.
   */
  no_ask: boolean;
  /** The share of the plan's week it leaves alone, 0…0.9: a week used up overnight is a week without the agent. */
  week_reserve: number;
  /** The hours of the day (the Mac's own clock, 0…23) it may start tasks in: from `from` up to, not
   *  including, `to`, round midnight when `from` is the later. Null: any hour. */
  hours: { from: number; to: number } | null;
  /** How many tasks may be started in a day (midnight to midnight on the Mac), by it or by hand,
   *  before it starts no more. 0: no limit but the queue's own length. */
  daily_max: number;
  /** A task nobody was named for goes to another agent that is ready when the first is at its
   *  reserve, rather than waiting. A task with an agent named always waits for that one. */
  fallback: boolean;
}

export const AUTOPILOT_DEFAULTS: AutopilotSettings = { enabled: false, reserve: 0.3, max_at_once: 1, no_ask: false, week_reserve: 0.2, hours: null, daily_max: 0, fallback: true };

/** What a project keeps for its queue. */
export interface ProjectRule {
  /** Autopilot may start this project's tasks. Off until switched on, project by project. */
  auto: boolean;
  /** Who takes a task nobody was named for; null is the first agent ready. */
  agent: Agent | null;
  /** Who looks each task's work over before the user does; null is nobody. A task may name its own. */
  reviewer: Agent | null;
}

export const RULE_DEFAULTS: ProjectRule = { auto: false, agent: null, reviewer: null };

const agentOr = (v: unknown, was: Agent | null): Agent | null =>
  v === null || v === "" || v === "any" || v === "none" ? null : typeof v === "string" && (AGENTS as readonly string[]).includes(v) ? (v as Agent) : was;

export function cleanRule(raw: unknown, base: ProjectRule = RULE_DEFAULTS): ProjectRule {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { auto: typeof o.auto === "boolean" ? o.auto : base.auto, agent: "agent" in o ? agentOr(o.agent, base.agent) : base.agent, reviewer: "reviewer" in o ? agentOr(o.reviewer, base.reviewer) : base.reviewer };
}

/** What a task's agent may do unasked. */
export const PERMISSIONS = ["ask", "safe", "free"] as const;
export type TaskPermission = (typeof PERMISSIONS)[number];

/** What a "safe" task may run unasked: tests, builds, and git that stays in the worktree. Each is
 *  the start of a command, up to a word's end. */
const SAFE = [
  "git status", "git diff", "git log", "git show", "git add", "git commit", "git mv", "git rm", "git restore", "git stash", "git branch --show-current", "git rev-parse", "git ls-files", "git blame", "git grep",
  "npm test", "npm run test", "npm run build", "npm run lint", "npm run typecheck", "npm run check",
  "npx tsc", "npx eslint", "npx prettier", "npx vitest", "npx jest", "node --test", "node --import tsx --test",
  "pnpm test", "pnpm build", "pnpm lint", "yarn test", "yarn build", "yarn lint", "bun test",
  "swift build", "swift test", "xcodebuild", "xcodegen", "cargo build", "cargo test", "cargo check", "cargo clippy", "cargo fmt", "go build", "go test", "go vet",
  "pytest", "python -m pytest", "python3 -m pytest", "ruff", "make test", "make build", "make check", "make lint",
  "ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "pwd", "which", "diff", "sort", "uniq", "file", "stat", "tree", "echo",
];

/**
 * Whether a "safe" task's agent may run this command unasked. One plain command only: anything the
 * shell would chain, substitute, redirect or run in the background is asked about, as is a `find`
 * or `git` that runs or deletes (`-exec`, `-delete`, `-c`), since the list is of beginnings and a
 * beginning says nothing of what is strung after it. Tests run the project's own code, so "safe"
 * is no sandbox: it is the difference between being asked about `npm test` and not.
 */
export function safeCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const c = command.trim();
  if (!c) return false;
  // What is inside quotes is an argument, not the shell's to act on (a commit message with a
  // "<name@host>" in it): single quotes whole, double quotes unless they hold a `$` or a backtick,
  // which the shell would still run. A quote left open is not a plain command.
  // Read left to right as the shell would, so a quote of one kind inside the other is not mistaken
  // for an opening (`"a'" ; rm … ; "'b"` is three commands, not one argument).
  // `bare`: the command with each quoted stretch closed up to a Q, for what the shell acts on;
  // `flat`: with the quotes taken off and their words kept, for a flag hidden in quotes ("-delete").
  let bare = "";
  let flat = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i]!;
    if (quote === null) {
      if (ch === "'" || ch === '"') {
        quote = ch;
        bare += "Q";
      } else {
        bare += ch;
        flat += ch;
      }
    } else if (quote === "'") {
      if (ch === "'") quote = null;
      else flat += ch;
    } else if (ch === "\\") flat += c[++i] ?? "";
    else if (ch === '"') quote = null;
    else if (ch === "$" || ch === "`") return false;
    else flat += ch;
  }
  if (quote !== null) return false;
  if (/[;&|`<>\n\r\\]|\$\(|\$\{/.test(bare)) return false;
  if (/(^|\s)(-exec|-execdir|-delete|-ok|--output|--upload-pack|--receive-pack)(\s|=|$)/.test(flat)) return false;
  if (/^git\s+(-c|-C|--git-dir|--work-tree|--exec-path)\b/.test(flat)) return false;
  return SAFE.some((start) => c === start || c.startsWith(start + " "));
}

/** What a reviewing agent is told: the branch, what it was for, and where to leave its verdict. */
export const VERDICT_FILE = "VM-REVIEW.txt";
export function reviewPrompt(branch: string, base: string, prompt: string, safe = false): string {
  return [
    `You are reviewing another agent's work in a git worktree of this project, on its own branch \`${branch}\`. The work is every commit since \`${base.slice(0, 12)}\` (\`git diff ${base.slice(0, 12)}..HEAD\`). It was asked for with the task below.`,
    `Read the change and check it does what the task asked, correctly. Run the project's tests if it has them. Fix what is wrong yourself, in small well-messaged commits on this branch; leave alone what is merely not how you would have done it. Do not push, merge, rebase, switch branches, or touch any other worktree or branch.`,
    `When you are done, write your verdict to the file \`${VERDICT_FILE}\` at the top of this worktree, in one to three plain sentences: whether it is good to merge, what you fixed, and what the person should look at. Do not commit that file; it is read and removed for you.`,
    ...(safe ? [SAFE_NOTE] : []),
    `The task was: ${prompt}`,
  ].join("\n\n");
}

/** What happened in the queue since the user last looked. */
export interface QueueReport {
  /** When they last looked (ISO). */
  since: string;
  review: number;
  failed: number;
  /** Tasks that ran and changed nothing. */
  nothing: number;
  /** The tasks counted, newest first, a few. */
  tasks: { id: string; cwd: string; title: string; status: string; note: string | null; verdict: string | null }[];
}

/** What autopilot weighs besides the five hours: the week (0…1, null unread), the hour it is, and how many tasks today has seen started. */
export interface Governed {
  week?: number | null;
  hour?: number;
  today?: number;
}

const clock = (h: number) => `${String(h).padStart(2, "0")}:00`;

/** Whether `hour` is inside the hours autopilot keeps. The same hour twice is the whole day. */
export function inHours(hours: AutopilotSettings["hours"], hour: number): boolean {
  if (!hours || hours.from === hours.to) return true;
  return hours.from < hours.to ? hour >= hours.from && hour < hours.to : hour >= hours.from || hour < hours.to;
}

/** What autopilot is doing, for the phone: off, at work, waiting for work, or holding back and why. */
export interface AutopilotState {
  settings: AutopilotSettings;
  state: "off" | "running" | "idle" | "holding";
  reason: string;
}

export interface QueueEvents {
  /** The queue or autopilot changed: the phone fetches it again. */
  changed: [];
}

/** A branch-safe word from a task's title: lower case, dashes, at most 32 characters. */
export function slug(title: string): string {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "");
  return s || "task";
}

/** What a "safe" task's agent is told of what it may run unasked, so it doesn't stop on a script it could have split. */
export const SAFE_NOTE =
  "Nobody is watching this session. You may edit files with your editing tools, and run tests, builds, linters and local git (status, diff, log, add, commit) without being asked, but only as one plain command at a time: a command with a pipe, `&&`, `;`, a redirect, a heredoc or `$(…)` in it, and any other command, waits for the person, perhaps for hours. So change files with the editing tools rather than the shell, and run each command on its own.";

/** What a task's session is told before the task itself. `safe`: its commands are answered by the queue (`safeCommand`). */
export function taskPrompt(branch: string, prompt: string, safe = false): string {
  return [
    `You are working in a git worktree of this project, on its own branch \`${branch}\`, made for this one task. The project's main checkout is elsewhere and other agents may be working in it.`,
    `Do the task below here. You need not commit: whatever you leave in this worktree is committed on this branch for you when you finish (commit it yourself, in small well-messaged commits, if you can do so without being stopped to ask). Do not push, merge, rebase, switch branches, or touch any other worktree or branch: the person reviews this branch and decides what happens to it.`,
    ...(safe ? [SAFE_NOTE] : []),
    `Task: ${prompt}`,
  ].join("\n\n");
}

/** Whether autopilot may start a task now, and what it says when it may not. `used`: the plan's
 *  five-hour window, 0…1, or null when no reading of it has been seen yet. */
export function headroom(settings: AutopilotSettings, running: number, used: number | null, agent: string, also: Governed = {}): { go: boolean; reason: string } {
  if (running >= settings.max_at_once) return { go: false, reason: `${running} running, ${settings.max_at_once} at once at most` };
  if (settings.hours && also.hour !== undefined && !inHours(settings.hours, also.hour)) {
    return { go: false, reason: `outside its hours, ${clock(settings.hours.from)} to ${clock(settings.hours.to)}` };
  }
  if (settings.daily_max > 0 && (also.today ?? 0) >= settings.daily_max) {
    return { go: false, reason: `${also.today} task${also.today === 1 ? "" : "s"} started today, ${settings.daily_max} a day at most` };
  }
  if (used !== null && used >= 1 - settings.reserve) {
    return { go: false, reason: `${agent} is at ${Math.round(used * 100)}% of its five hours; holding the last ${Math.round(settings.reserve * 100)}% for you` };
  }
  if (also.week !== null && also.week !== undefined && also.week >= 1 - settings.week_reserve) {
    return { go: false, reason: `${agent} is at ${Math.round(also.week * 100)}% of its week; holding the last ${Math.round(settings.week_reserve * 100)}% for you` };
  }
  return { go: true, reason: "" };
}

export function cleanSettings(raw: unknown, base: AutopilotSettings = AUTOPILOT_DEFAULTS): AutopilotSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const reserve = typeof o.reserve === "number" && Number.isFinite(o.reserve) ? Math.min(Math.max(o.reserve, 0), 0.9) : base.reserve;
  const max = typeof o.max_at_once === "number" && Number.isFinite(o.max_at_once) ? Math.min(Math.max(Math.floor(o.max_at_once), 1), 4) : base.max_at_once;
  const share = (v: unknown, was: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, 0), 0.9) : was);
  const hour = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : null);
  // Hours: null (or false) clears them; a pair of whole hours sets them; anything else leaves them be.
  let hours = base.hours;
  if (o.hours === null || o.hours === false) hours = null;
  else if (o.hours && typeof o.hours === "object") {
    const from = hour((o.hours as Record<string, unknown>).from), to = hour((o.hours as Record<string, unknown>).to);
    if (from !== null && to !== null) hours = { from, to };
  }
  const daily = typeof o.daily_max === "number" && Number.isFinite(o.daily_max) ? Math.min(Math.max(Math.floor(o.daily_max), 0), 50) : base.daily_max;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : base.enabled,
    reserve,
    max_at_once: max,
    no_ask: typeof o.no_ask === "boolean" ? o.no_ask : base.no_ask,
    fallback: typeof o.fallback === "boolean" ? o.fallback : base.fallback,
    week_reserve: share(o.week_reserve, base.week_reserve),
    hours,
    daily_max: daily,
  };
}

const LIVE = new Set(["starting", "running", "waiting"]);
/** A task that holds one of autopilot's places: at work, or being looked over. */
const BUSY = new Set(["running", "reviewing"]);
const shown = (agent: string): string => (agent === "antigravity" ? "Gemini" : agent === "codex" ? "Codex" : "Claude");

export interface TeamRun {
  id: string;
  cwd: string;
  prompt: string;
  mode: string;
  lead: string;
  partner: string;
  permission: string;
  model?: string;
  effort?: string;
}

export class QueueManager extends EventEmitter<QueueEvents> {
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private holding = "";
  /** What is being settled, and what waits behind it. */
  private work: Promise<void> = Promise.resolve();
  /** Tasks being started right now (the worktree is being made): not to be started twice. */
  private readonly starting = new Set<string>();
  private readonly deciding = new Set<string>();
  private readonly settling = new Set<string>();
  private readonly teamStarts = new Map<string, Promise<unknown>>();
  private readonly worktreeWrites = new Map<string, Promise<void>>();

  constructor(
    private readonly store: Store,
    private readonly sessions: SessionManager,
    /** The agents installed and signed in on this Mac, the preferred first: none of them is a given. */
    private readonly ready: () => Agent[],
    private readonly tickMs = 60_000,
    private readonly now: () => Date = () => new Date(),
  ) {
    super();
    // One at a time, in the order they came: two turns ending together don't settle over each other.
    sessions.on("session", (s) => {
      this.work = this.work.then(() => this.sessionChanged(s)).catch((err: unknown) => console.error("queue: settling a task failed:", err));
    });
    // A task whose session was mid-turn when the last daemon stopped: that turn is over.
    for (const t of store.listTasks()) {
      // Team members are started immediately, never by Autopilot. A restart between the
      // transaction and the launch must not send an extra copy of the original prompt.
      if (t.team_id && t.status === "queued") {
        store.updateTask(t.id, { status: "failed", ended_at: this.now().toISOString(),
          note: "The Mac restarted during launch. Check Sessions before starting this task again." });
        continue;
      }
      if (!BUSY.has(t.status)) continue;
      const id = t.status === "reviewing" ? t.review_session_id : t.session_id;
      const session = id ? sessions.get(id) : undefined;
      if (session && LIVE.has(session.status)) continue;
      this.work = this.work.then(() => this.finish(t, !session || session.status === "failed"))
        .catch((err: unknown) => console.error("queue: settling a task failed:", err));
    }
    // A "safe" task's agent runs tests and git without anyone being called.
    sessions.autoAllow = (sessionId, req) => this.allows(sessionId, req);
    sessions.checkTaskPrompt = (sessionId) => {
      const task = this.store.taskForSession(sessionId);
      if (!task) return; // The first prompt, before the task knows its session.
      if (task.status === "done" || task.status === "discarded") throw new RefusedError("This checkout is closed. Start a new session in the project.");
      if (this.deciding.has(task.id) || this.settling.has(task.id)) throw new RefusedError("This branch is being saved. Try again in a moment.");
      const other = task.session_id === sessionId ? task.review_session_id : task.session_id;
      if ((other && this.sessions.busy(other)) || (task.status === "reviewing" && task.session_id === sessionId)) {
        throw new RefusedError("The other agent is working in this checkout. Wait for its turn to finish.");
      }
    };
    if (tickMs > 0) {
      this.timer = setInterval(() => void this.tick(), tickMs);
      this.timer.unref();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Everything a session's change set going has been done (for the tests, which don't sleep). */
  async drained(): Promise<void> {
    let seen;
    do {
      seen = this.work;
      await seen;
    } while (seen !== this.work);
  }

  list(): TaskRow[] {
    return this.store.listTasks();
  }

  get settings(): AutopilotSettings {
    const raw = this.store.getSetting("autopilot");
    try {
      return cleanSettings(raw ? JSON.parse(raw) : {});
    } catch {
      return AUTOPILOT_DEFAULTS;
    }
  }

  /** Each project's rules, by its folder; a project with none has the defaults. */
  rules(): Record<string, ProjectRule> {
    try {
      const raw = JSON.parse(this.store.getSetting("projects") ?? "{}") as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).map(([cwd, rule]) => [cwd, cleanRule(rule)]));
    } catch {
      return {};
    }
  }

  rule(cwd: string): ProjectRule {
    return this.rules()[cwd] ?? RULE_DEFAULTS;
  }

  /** Change a project's rules: only what is named changes. */
  setRule(named: string, raw: unknown): ProjectRule {
    const cwd = projectPath(named);
    this.project(cwd);
    const all = this.rules();
    const next = cleanRule(raw, all[cwd] ?? RULE_DEFAULTS);
    all[cwd] = next;
    this.store.setSetting("projects", JSON.stringify(all));
    this.holding = "";
    this.emit("changed");
    this.work = this.work.then(() => this.tick()).catch(() => {});
    return next;
  }

  /** What came up for review, failed or changed nothing since the user last looked. The first
   *  time it is asked, they have looked now. */
  report(): QueueReport {
    let since = this.store.getSetting("report_seen");
    if (!since) {
      since = this.now().toISOString();
      this.store.setSetting("report_seen", since);
    }
    const fresh = this.store.listTasks().filter((t) => t.ended_at !== null && t.ended_at > since! && (t.status === "review" || t.status === "failed" || (t.status === "done" && t.note === "no changes")));
    return {
      since,
      review: fresh.filter((t) => t.status === "review").length,
      failed: fresh.filter((t) => t.status === "failed").length,
      nothing: fresh.filter((t) => t.status === "done").length,
      tasks: fresh.sort((a, b) => (a.ended_at! < b.ended_at! ? 1 : -1)).slice(0, 8).map((t) => ({ id: t.id, cwd: t.cwd, title: t.title, status: t.status, note: t.note, verdict: t.verdict })),
    };
  }

  /** The user has read the report: it starts again from now. */
  seen(): QueueReport {
    this.store.setSetting("report_seen", this.now().toISOString());
    this.emit("changed");
    return this.report();
  }

  /** Whether a permission prompt of this session is answered here, unasked: its task is a "safe"
   *  one and the command is on the list. */
  allows(sessionId: string, req: PermissionRequest): boolean {
    const task = this.store.listTasks().find((t) => (t.status === "running" && t.session_id === sessionId) || (t.status === "reviewing" && t.review_session_id === sessionId));
    if (!task || task.permission !== "safe" || req.tool_name !== "Bash") return false;
    return safeCommand((req.input as { command?: unknown } | null | undefined)?.command);
  }

  autopilot(): AutopilotState {
    const settings = this.settings;
    if (!settings.enabled) return { settings, state: "off", reason: "" };
    const tasks = this.list();
    const running = tasks.filter((t) => BUSY.has(t.status)).length;
    if (this.holding && tasks.some((t) => t.status === "queued")) return { settings, state: "holding", reason: this.holding };
    if (running > 0) return { settings, state: "running", reason: `${running} running` };
    return { settings, state: "idle", reason: tasks.some((t) => t.status === "queued") ? "" : "nothing queued" };
  }

  setAutopilot(raw: unknown): AutopilotState {
    const next = cleanSettings(raw, this.settings);
    this.store.setSetting("autopilot", JSON.stringify(next));
    this.holding = "";
    this.emit("changed");
    this.work = this.work.then(() => this.tick()).catch(() => {});
    return this.autopilot();
  }

  /** Put a task in a project's queue. `cwd` is the project's own folder: a git repo under PROJECTS_DIR. */
  add(input: { cwd: string; prompt: string; agent?: string | null; permission?: string | null; reviewer?: string | null }): TaskRow {
    const prompt = input.prompt.trim();
    if (!prompt) throw new BadRequestError("a task needs a prompt");
    if (input.permission && !(PERMISSIONS as readonly string[]).includes(input.permission)) throw new BadRequestError(`permission must be one of ${PERMISSIONS.join(", ")}`);
    const cwd = projectPath(input.cwd);
    this.project(cwd);
    const title = prompt.split("\n")[0]!.slice(0, 80);
    // Its reviewer is the one named for it, else the project's; "none" says nobody, whatever the project keeps.
    const reviewer = input.reviewer === "none" ? null : agentOr(input.reviewer ?? undefined, this.rule(cwd).reviewer);
    const task = this.store.insertTask({ id: randomUUID(), cwd, prompt, title, agent: input.agent ?? null, created_at: new Date().toISOString(), permission: input.permission ?? null, reviewer });
    this.emit("changed");
    this.work = this.work.then(() => this.tick()).catch(() => {});
    return task;
  }

  /**
   * One deliberate launch, independent of Autopilot. A review uses the existing hand-off after
   * a successful change. A comparison starts two isolated branches from one captured commit.
   * Persist all assignments together, before starting either agent, including the retry key.
   */
  async team(input: TeamRun): Promise<TaskRow[]> {
    const { mode, lead, partner, permission } = input;
    const cwd = projectPath(input.cwd);
    const id = input.id.toLowerCase();
    const prompt = input.prompt.trim();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw new BadRequestError("team id must be a UUID");
    if (!prompt || prompt.length > 100_000) throw new BadRequestError("a team prompt needs 1 to 100,000 characters");
    if (mode !== "review" && mode !== "compare") throw new BadRequestError("choose review or compare");
    // "free" (no ask) since api 8: the phone's "Start on no ask" covers a team as it does a session.
    if (!(PERMISSIONS as readonly string[]).includes(permission)) throw new BadRequestError("choose ask, safe or free for the team");
    if (lead === partner || ![lead, partner].every((a) => (AGENTS as readonly string[]).includes(a))) {
      throw new BadRequestError("choose two different coding agents");
    }
    const prior = (): TaskRow[] | undefined => {
      const rows = this.store.teamTasks(id);
      const first = rows[0];
      if (!first) return undefined;
      if (first.cwd !== cwd || first.prompt !== prompt || first.team_mode !== mode || first.permission !== permission ||
          first.agent !== lead || (first.reviewer ?? rows[1]?.agent) !== partner ||
          first.model !== (input.model ?? null) || first.effort !== (input.effort ?? null)) {
        throw new RefusedError("this team id already belongs to a different run");
      }
      return rows;
    };
    if (prior()) {
      await this.teamStarts.get(id);
      return this.store.teamTasks(id);
    }
    this.project(cwd);
    const ready = this.ready();
    if (![lead, partner].every((a) => ready.some((r) => r === a))) throw new RefusedError("Both agents must be ready on the Mac.");
    const base = await run("git", ["-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"], { timeout: 15_000 })
      .then((r) => r.stdout.trim()).catch(() => { throw new BadRequestError("Make the project's first commit before starting a team."); });
    if (prior()) {
      await this.teamStarts.get(id);
      return this.store.teamTasks(id);
    }
    const workers = mode === "compare" ? [lead, partner] : [lead];
    const created_at = this.now().toISOString();
    const title = prompt.split("\n")[0]!.slice(0, 80);
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      for (const agent of workers) {
        const row = this.store.insertTask({ id: randomUUID(), cwd, prompt, title, agent, created_at, permission,
          reviewer: mode === "review" ? partner : null });
        this.store.updateTask(row.id, { team_id: id, team_mode: mode, base,
          model: agent === lead ? input.model ?? null : null, effort: agent === lead ? input.effort ?? null : null });
      }
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    const tasks = this.store.teamTasks(id);
    // start() reserves synchronously before yielding. A failed checkout remains visible for
    // review, never a queued job that Autopilot could unexpectedly retry.
    const starts = tasks.map((task) => this.start(task.id).catch((error: unknown) => {
      if (this.store.getTask(task.id)?.status === "queued") {
        this.store.updateTask(task.id, { status: "failed", ended_at: this.now().toISOString(),
          note: error instanceof Error ? error.message.split("\n")[0]!.slice(0, 200) : "could not start" });
        this.emit("changed");
      }
    }));
    const launched = Promise.all(starts);
    this.teamStarts.set(id, launched);
    this.emit("changed");
    try { await launched; } finally { this.teamStarts.delete(id); }
    return this.store.teamTasks(id);
  }

  /** A folder the queue can work in: a Git root in an included location, and not a task's own worktree. */
  private project(cwd: string): void {
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new BadRequestError(`cwd is not a directory: ${cwd}`);
    const real = fs.realpathSync(cwd);
    if (!sessionFolderAllowed(real, this.store)) throw new BadRequestError("Choose a repository in PROJECTS_DIR or another included project location");
    if (real.split(path.sep).includes(WORKTREES)) throw new BadRequestError("a task is queued in its project, not in another task's worktree");
    if (!fs.existsSync(path.join(cwd, ".git"))) throw new BadRequestError("the queue needs a git repository: each task runs on a branch of its own");
  }

  /** The mode a task's session starts in: never asking, edits unasked (a "safe" task: its commands
   *  are answered here), or the daemon's usual. A task that doesn't say follows "tasks run without asking". */
  private mode(task: TaskRow): { permissionMode?: string } {
    const may = task.permission ?? (this.settings.no_ask ? "free" : "ask");
    // Explicit Ask must override even a Mac configured to bypass approvals by default.
    if (task.permission === "ask") return { permissionMode: "default" };
    return may === "free" ? { permissionMode: "bypassPermissions" } : may === "safe" ? { permissionMode: "acceptEdits" } : {};
  }

  /** Who would take a task, the likeliest first: the one named for it and no other; else the
   *  project's own, then whoever is ready. */
  private takers(task: TaskRow): Agent[] {
    if (task.agent) return [task.agent as Agent];
    const ready = this.ready();
    const own = this.rule(task.cwd).agent;
    return own && ready.includes(own) ? [own, ...ready.filter((a) => a !== own)] : ready;
  }

  /** Concurrent `worktree add` can read a sibling's unfinished commondir file.
   * Serialize changes to that Git registry, including removals and linked project
   * folders. Agent turns, Git reads and work on other repositories stay parallel. */
  private async editWorktrees(cwd: string, edit: () => Promise<void>): Promise<void> {
    const { stdout } = await run("git", ["-C", cwd, "rev-parse", "--git-common-dir"], { timeout: 15_000 });
    const common = fs.realpathSync(path.resolve(cwd, stdout.trimEnd()));
    const previous = this.worktreeWrites.get(common) ?? Promise.resolve();
    const result = previous.then(edit);
    // Only this caller sees its failure. Later requests still get a turn.
    const done = result.catch(() => {});
    this.worktreeWrites.set(common, done);
    try { await result; }
    finally {
      if (this.worktreeWrites.get(common) === done) this.worktreeWrites.delete(common);
    }
  }

  /** Start a queued task now: its branch and worktree, then its session. */
  async start(id: string, by?: Agent): Promise<TaskRow> {
    const task = this.store.getTask(id);
    if (!task) throw new BadRequestError("no such task");
    if (task.status !== "queued") throw new RefusedError(`the task is ${task.status}, not queued`);
    if (this.starting.has(id)) throw new RefusedError("the task is already being started");
    this.starting.add(id);
    try {
      this.project(task.cwd);
      const agent = by ?? this.takers(task)[0];
      if (!agent) throw new RefusedError("no coding agent is installed and signed in on this Mac");
      const short = task.id.slice(0, 8);
      const branch = `vm/${slug(task.title)}-${short}`;
      const dir = path.join(config.projectsDir, WORKTREES, path.basename(task.cwd), short);
      const base = task.base ?? (await run("git", ["-C", task.cwd, "rev-parse", "HEAD"], { timeout: 15_000 })).stdout.trim();
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await this.editWorktrees(task.cwd, async () => {
        try {
          await run("git", ["-C", task.cwd, "worktree", "add", "-b", branch, dir, base], { timeout: 120_000 });
        } catch (error) {
          const detail = error instanceof Error ? error.message.match(/^(?:fatal|error): (.+)$/m)?.[1] : undefined;
          throw new RefusedError(`Git could not prepare ${branch}. ${detail ?? "Check the worktrees on your Mac."}`);
        }
      });
      this.store.updateTask(id, { branch, worktree: dir, base, agent });
      let session;
      try {
        session = await this.sessions.create({ cwd: dir, prompt: taskPrompt(branch, task.prompt, task.permission === "safe"), title: task.title, agent, origin: task.cwd, ...this.mode(task),
          ...(task.model ? { model: task.model } : {}), ...(task.effort ? { effort: task.effort } : {}) });
      } catch (err) {
        // Nothing ran: the worktree and branch go, and the task says why.
        const note = err instanceof Error ? err.message.slice(0, 300) : "the session could not start";
        try {
          await this.remove(task.cwd, dir, branch);
          this.store.updateTask(id, { status: "failed", branch: null, worktree: null, note, ended_at: this.now().toISOString() });
        } catch {
          this.store.updateTask(id, { status: "failed", note: note + " Check the worktree on your Mac.", ended_at: this.now().toISOString() });
        }
        this.emit("changed");
        throw err;
      }
      const started = this.store.updateTask(id, { status: "running", session_id: session.id, started_at: new Date().toISOString(), note: null })!;
      console.log(`[queue] ${path.basename(task.cwd)}: "${task.title}" started on ${branch} (${agent}, session ${session.id.slice(0, 8)})`);
      this.emit("changed");
      // A turn that was over before the task knew its session.
      const now = this.sessions.get(session.id);
      if (now && !LIVE.has(now.status)) await this.finish(started, now.status === "failed");
      return this.store.getTask(id)!;
    } finally {
      this.starting.delete(id);
    }
  }

  /** Take a queued task out of the queue. */
  cancel(id: string): void {
    const task = this.store.getTask(id);
    if (!task) throw new BadRequestError("no such task");
    if (task.status !== "queued") throw new RefusedError(`the task is ${task.status}; only a queued one can be taken out`);
    if (this.starting.has(id)) throw new RefusedError("the task is already being started");
    if (task.team_id) this.store.updateTask(id, { status: "discarded" });
    else this.store.deleteTask(id);
    this.emit("changed");
  }

  /** Keeping a branch only removes its clean worktree. Discarding also deletes the branch. */
  async accept(id: string): Promise<TaskRow> { return this.decide(id, true); }
  async discard(id: string): Promise<TaskRow> { return this.decide(id, false); }

  private async decide(id: string, keep: boolean): Promise<TaskRow> {
    const task = this.store.getTask(id);
    if (!task) throw new BadRequestError("no such task");
    if (task.status !== "review" && task.status !== "failed") throw new RefusedError(`the task is ${task.status}`);
    if (this.deciding.has(id) || this.settling.has(id)) throw new RefusedError("The branch is already being saved.");
    for (const sessionId of [task.session_id, task.review_session_id]) {
      if (sessionId && this.sessions.busy(sessionId)) throw new RefusedError("its session is in a turn; stop it first");
    }
    this.deciding.add(id);
    try {
      if (task.worktree && task.branch) {
        if (fs.existsSync(task.worktree)) await this.verifyCheckout(task);
        await this.remove(task.cwd, task.worktree, task.branch, keep);
      }
      const result = this.store.updateTask(id, { status: keep ? "done" : "discarded", worktree: null, ...(!keep ? { branch: null } : {}) })!;
      this.closed(result);
      this.emit("changed");
      return result;
    } finally {
      this.deciding.delete(id);
    }
  }

  /** The conversation stays readable, even when its task has left the queue. */
  private closed(task: TaskRow): void {
    for (const id of [task.session_id, task.review_session_id]) {
      if (!id) continue;
      const session = this.sessions.get(id);
      if (!session) continue;
      if (session.continue_at) this.store.setContinueAt([id], null);
      this.sessions.emit("session", { ...session, continue_at: null, checkout_closed: true });
    }
  }

  private async verifyCheckout(task: TaskRow): Promise<void> {
    const dir = task.worktree;
    if (!dir || !task.branch || !fs.existsSync(dir)) throw new RefusedError("The task checkout is missing. Check it on your Mac.");
    const head = await run("git", ["-C", dir, "symbolic-ref", "--quiet", "HEAD"], { timeout: 15_000 }).catch(() => null);
    if (head?.stdout.trim() !== `refs/heads/${task.branch}`) throw new RefusedError("The checkout changed branches. Restore the task branch on your Mac first.");
  }

  private async remove(cwd: string, dir: string, branch: string, keep = false): Promise<void> {
    // Never force away files added since review. Blindly swallowing a Git error here used to
    // mark a task done and hide it even when Git was unable to preserve or remove the work.
    await this.editWorktrees(cwd, async () => {
      if (fs.existsSync(dir)) {
        await run("git", ["-C", cwd, "worktree", "remove", dir], { timeout: 60_000 }).catch(() => {
          throw new RefusedError("Git could not remove this checkout. Save any uncommitted work on your Mac first.");
        });
      }
      if (keep) return;
      // A checkout removed by hand is still on Git's list, and holds its branch.
      await run("git", ["-C", cwd, "worktree", "prune"], { timeout: 15_000 }).catch(() => {});
      const there = await run("git", ["-C", cwd, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], { timeout: 15_000 });
      if (there.stdout.trim()) await run("git", ["-C", cwd, "branch", "-D", branch], { timeout: 15_000 }).catch(() => {
        throw new RefusedError("Git could not delete the task branch. Check it on your Mac.");
      });
    });
  }

  private async sessionChanged(s: SessionInfo): Promise<void> {
    const task = s.origin && this.store.taskForSession(s.id);
    if (LIVE.has(s.status)) {
      // A follow-up in a reviewed checkout is real work again. Withdraw the previous
      // verdict before a later change, and keep the branch out of the decision list.
      if (task && task.worktree && (task.status === "review" || task.status === "failed")) {
        this.store.updateTask(task.id, {
          status: s.id === task.review_session_id ? "reviewing" : "running",
          // Keep the previous completion time so only an original assignment can
          // start a paid handoff, even across a restart after a cancelled launch.
          verdict: null,
        });
        this.emit("changed");
      }
      return;
    }
    // Archiving and adjusting settings can also publish an idle session.
    if (task && BUSY.has(task.status)) {
      const active = task.status === "reviewing" ? task.review_session_id : task.session_id;
      // The news waited its turn behind other work: a follow-up sent meanwhile is using the checkout.
      if (this.sessions.busy(s.id)) return;
      if (active === s.id) await this.finish(task, s.status === "failed");
    }
    await this.tick();
  }

  private async finish(task: TaskRow, failed: boolean): Promise<void> {
    if (this.settling.has(task.id) || this.deciding.has(task.id)) return;
    this.settling.add(task.id);
    try {
      if (task.status === "reviewing") await this.settleReview(task, failed);
      else await this.settle(task, failed);
    } finally {
      this.settling.delete(task.id);
    }
  }

  /** Commit what a session left in a task's worktree, and say what the branch comes to since its base. */
  private async change(task: TaskRow, leftBy: string): Promise<{ stat: string; commits: string }> {
    await this.verifyCheckout(task);
    const dir = task.worktree!;
    const dirty = (await run("git", ["-C", dir, "status", "--porcelain"], { timeout: 30_000 })).stdout.trim();
    if (dirty) {
      await run("git", ["-C", dir, "add", "-A"], { timeout: 60_000 });
      await run("git", ["-C", dir, "commit", "-q", "-m", `${task.title}\n\nLeft uncommitted by ${leftBy}; committed by Vibe Machine's queue for review.`], { timeout: 60_000 });
    }
    const stat = (await run("git", ["-C", dir, "diff", "--shortstat", `${task.base}..HEAD`], { timeout: 30_000 })).stdout.trim();
    const commits = stat ? (await run("git", ["-C", dir, "rev-list", "--count", `${task.base}..HEAD`], { timeout: 15_000 })).stdout.trim() : "0";
    return { stat, commits };
  }

  /** Hand a task's finished work to its reviewer: a second session in the same worktree. False when there is nobody to hand it to. */
  private async handOff(task: TaskRow, note: string): Promise<boolean> {
    const reviewer = task.reviewer as Agent | null;
    if (this.stopped || !reviewer || task.review_session_id || !task.worktree || !task.branch || !task.base) return false;
    if (!this.ready().includes(reviewer)) {
      this.store.updateTask(task.id, { verdict: `Not reviewed: ${shown(reviewer)} isn't installed and signed in on this Mac.` });
      return false;
    }
    try {
      const session = await this.sessions.create({ cwd: task.worktree, prompt: reviewPrompt(task.branch, task.base, task.prompt, task.permission === "safe"), title: `Review: ${task.title}`.slice(0, 80), agent: reviewer, origin: task.cwd, ...this.mode(task) });
      this.store.updateTask(task.id, { status: "reviewing", note, review_session_id: session.id });
      console.log(`[queue] ${path.basename(task.cwd)}: "${task.title}" handed to ${reviewer} for review (session ${session.id.slice(0, 8)})`);
      this.emit("changed");
      const now = this.sessions.get(session.id);
      if (now && !LIVE.has(now.status)) await this.settleReview(this.store.getTask(task.id)!, now.status === "failed");
      return true;
    } catch (err) {
      this.store.updateTask(task.id, { verdict: `Not reviewed: ${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "the reviewer could not start"}` });
      return false;
    }
  }

  /** The reviewer's turn is over: read its verdict, commit what it fixed, and put the task up for the user. */
  private async settleReview(task: TaskRow, failed: boolean): Promise<void> {
    const dir = task.worktree;
    let note = task.note ?? "";
    let verdict = failed ? "The review's session failed." : "The reviewer left no verdict.";
    if (dir && fs.existsSync(dir) && task.base) {
      try {
        await this.verifyCheckout(task);
        const file = path.join(dir, VERDICT_FILE);
        if (fs.existsSync(file) && fs.lstatSync(file).isFile()) {
          const said = fs.readFileSync(file, "utf8").replace(/\s+/g, " ").trim().slice(0, 400);
          if (said) verdict = said;
          fs.rmSync(file);
        }
        const { stat, commits } = await this.change(task, "its reviewer");
        if (stat) note = `${stat}, in ${commits} commit${commits === "1" ? "" : "s"}`;
      } catch (err) {
        note = `couldn't read its changes: ${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "git failed"}`;
        failed = true;
      }
    } else {
      failed = true;
      note = "The review checkout is missing.";
    }
    this.store.updateTask(task.id, { status: failed ? "failed" : "review", note, verdict, ended_at: this.now().toISOString() });
    console.log(`[queue] ${path.basename(task.cwd)}: "${task.title}" was reviewed and is up for review: ${verdict}`);
    this.emit("changed");
  }

  /** A task's turn is over: commit what the agent left, say what changed, and put it up for review. */
  private async settle(task: TaskRow, failed: boolean): Promise<void> {
    const dir = task.worktree;
    let note = failed ? "its session failed" : "no changes";
    let changed = false;
    if (dir && fs.existsSync(dir) && task.base) {
      try {
        const { stat, commits } = await this.change(task, "the task's session");
        if (stat) {
          changed = true;
          note = `${stat}, in ${commits} commit${commits === "1" ? "" : "s"}${failed ? " (its session failed)" : ""}`;
        }
      } catch (err) {
        note = `couldn't read its changes: ${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "git failed"}`;
        failed = true;
      }
    } else {
      failed = true;
      note = "The task checkout is missing.";
    }
    if (!changed && !failed && dir && task.branch && task.team_mode !== "compare") {
      // A comparison can be two text answers. Keep both accessible until the user decides.
      try {
        await this.remove(task.cwd, dir, task.branch);
        this.closed(this.store.updateTask(task.id, { status: "done", note, worktree: null, branch: null, ended_at: this.now().toISOString() })!);
      } catch (err) {
        this.store.updateTask(task.id, { status: "failed", note: err instanceof Error ? err.message : "Git cleanup failed", ended_at: this.now().toISOString() });
      }
    } else {
      // Work that came out whole goes to its reviewer first, when it has one.
      if (changed && !failed && !task.ended_at && task.status === "running" && (await this.handOff(task, note))) return;
      this.store.updateTask(task.id, { status: failed ? "failed" : "review", note, ended_at: this.now().toISOString() });
    }
    console.log(`[queue] ${path.basename(task.cwd)}: "${task.title}" ${failed ? "failed" : "is up for review"}: ${note}`);
    this.emit("changed");
  }

  /** Autopilot: start the oldest queued task, of the projects switched on for it, there is room for. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const settings = this.settings;
    if (!settings.enabled) return;
    const tasks = this.store.listTasks();
    const queued = tasks.filter((t) => t.status === "queued" && !t.team_id && !this.starting.has(t.id));
    if (queued.length === 0) {
      if (this.holding) {
        this.holding = "";
        this.emit("changed");
      }
      return;
    }
    const rules = this.rules();
    const next = queued.find((t) => rules[t.cwd]?.auto);
    if (!next) return this.hold("no project with a task queued is switched on for autopilot");
    const takers = this.takers(next);
    if (takers.length === 0) return this.hold("no coding agent is installed and signed in on this Mac");
    const running = tasks.filter((t) => BUSY.has(t.status)).length + this.starting.size;
    const at = this.now();
    const midnight = new Date(at.getFullYear(), at.getMonth(), at.getDate());
    const today = settings.daily_max > 0 ? this.store.tasksStartedSince(midnight.toISOString()) : 0;
    // The first of them with room takes it; with no falling back, only the first is asked.
    let first = "";
    for (const agent of settings.fallback ? takers : takers.slice(0, 1)) {
      const meter = this.sessions.latestMeter(agent === "claude" ? null : agent);
      const week = this.sessions.latestWeek(agent === "claude" ? null : agent);
      const room = headroom(settings, running, meter && !meter.weekly ? windowNow(meter, at.getTime()).utilization : null, shown(agent), {
        week: week ? windowNow(week, at.getTime()).utilization : null,
        hour: at.getHours(),
        today,
      });
      if (!room.go) {
        first ||= room.reason;
        continue;
      }
      this.hold("");
      try {
        await this.start(next.id, agent);
      } catch (err) {
        console.error(`[queue] autopilot couldn't start "${next.title}":`, err instanceof Error ? err.message : err);
        // Left queued, it would be tried again every tick and hold up every task behind it.
        if (this.store.getTask(next.id)?.status === "queued") {
          this.store.updateTask(next.id, { status: "failed", ended_at: this.now().toISOString(),
            note: err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "could not start" });
          this.emit("changed");
        }
      }
      return;
    }
    this.hold(first);
  }

  private hold(reason: string): void {
    if (reason === this.holding) return;
    this.holding = reason;
    this.emit("changed");
  }
}
