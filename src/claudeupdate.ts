// Keeps Claude Code on this Mac current, so a new model reaches the phone without anyone running
// npm. The menus are the CLI's own answer (catalog.ts) and an alias (`opus`) runs whatever the
// installed CLI says it is, so once the CLI is new the only thing left that knows model names is
// pricing.ts, which prices an unlisted point release as the one before it. Claude Code's own
// updater doesn't do this: it is off on Pete's Mac (`autoUpdates: false`), and `claude -p` children
// never update themselves anyway.
//
// `claude update` (which goes through npm for an npm install) runs at start and every six hours,
// only while no session is mid-turn: the install swaps the binary, and a child spawned in that
// moment would find none. Running children keep the version they started with; the next session
// gets the new one. `CLAUDE_AUTO_UPDATE=0` in the daemon's .env turns this off.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { forgetCatalogs } from "./catalog.js";
import { config, toolPath } from "./config.js";
import type { Store } from "./db.js";

const EVERY_MS = 6 * 60 * 60_000;
const FIRST_MS = 2 * 60_000;
const IDLE_POLL_MS = 60_000;
/** How long one round waits for the sessions to go quiet before trying again next round. */
const IDLE_WAIT_MS = 2 * 60 * 60_000;
const UPDATE_TIMEOUT_MS = 5 * 60_000;
const BUSY = new Set(["starting", "running", "waiting"]);

function run(args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(config.claudeBin, args, { timeout, env: { ...process.env, PATH: toolPath, CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined } }, (err, stdout, stderr) =>
      err ? reject(new Error(`${err.message.split("\n")[0]}${stderr ? `: ${stderr.trim().split("\n").pop()}` : ""}`)) : resolve(`${stdout}`.trim()));
  });
}

async function version(): Promise<string | null> {
  try {
    return /\d+\.\d+\.\d+/.exec(await run(["--version"], 30_000))?.[0] ?? null;
  } catch {
    return null;
  }
}

let updating = false;
/** The binary may be mid-swap: work the daemon starts by itself waits for the next tick. */
export const claudeUpdating = (): boolean => updating;

/** `sending`: a prompt is on its way to a session whose row doesn't say so yet. */
export function startClaudeUpdates(store: Store, sending: (id: string) => boolean = () => false): () => void {
  if (process.env.CLAUDE_AUTO_UPDATE?.trim() === "0") {
    console.log("claude update: off (CLAUDE_AUTO_UPDATE=0)");
    return () => {};
  }
  // No agent is a prerequisite: with no Claude Code on the Mac there is nothing to keep current.
  if (!config.claudeBin.includes("/") || !fs.existsSync(config.claudeBin)) return () => {};

  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const later = (ms: number, fn: () => void) => {
    if (stopped) return;
    timer = setTimeout(fn, ms);
    timer.unref();
  };
  const busy = () => store.listSessions().some((s) => BUSY.has(s.status) || sending(s.id));

  const round = async (): Promise<void> => {
    // Asked first: it can take a while, and nothing should come between the last look and the update.
    const before = await version();
    const waitedSince = Date.now();
    while (busy()) {
      if (stopped) return;
      if (Date.now() - waitedSince > IDLE_WAIT_MS) {
        console.log("claude update: sessions stayed busy; trying next round");
        return;
      }
      await new Promise((r) => setTimeout(r, IDLE_POLL_MS).unref());
    }
    updating = true;
    try {
      await run(["update"], UPDATE_TIMEOUT_MS);
    } catch (err) {
      console.error(`claude update: failed: ${(err as Error).message}`);
      return;
    } finally {
      updating = false;
    }
    const after = await version();
    if (after && after !== before) {
      console.log(`claude update: ${before ?? "?"} → ${after}; new sessions run it, and the menus ask it again`);
      forgetCatalogs();
    }
  };

  const loop = () => void round().catch((err) => console.error("claude update:", err)).finally(() => later(EVERY_MS, loop));
  later(FIRST_MS, loop);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
