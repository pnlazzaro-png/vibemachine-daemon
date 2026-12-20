// The simulator, live: its screen as a run of pictures for the phone's preview pane, and the phone's
// touches on that picture posted back to it.
//
// Two helpers, built from native/ on first use and kept per source and Xcode, as fold.ts keeps
// vm-hinge. vm-live runs on the Mac and reads the display's surface (no Screen Recording
// permission); vm-touch runs inside the simulator and posts the finger. Both stand on private
// interfaces, so neither is trusted: a helper that can't be built, exits, or sends no first frame
// means "no live picture", said once to the phone, and the preview keeps its stills.
//
// One picture per simulator however many phones watch; it starts with the first viewer and stops
// with the last. Touching takes the simulator's lease (scripts/sim) as the touch helper's own
// process, so a session or a preview round using the simulator holds the hands back, and the hands
// hold a round back until they have been still for a while.
//
// A phone with two screens (the iPhone Duo) shows one at a time, and both the picture and the finger
// are for that one: the daemon asks which is lit (fold.ts), has vm-live read it and vm-touch touch
// it, and asks again when the simulator says something about its screens changed. The hands can
// also move the phone itself: the hinge a step, a quarter turn (`move`).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { config, daemonRoot, toolPath } from "./config.js";
import * as fold from "./fold.js";
import * as lease from "./simlease.js";

const run = promisify(execFile);

/** A picture as vm-live sends it. `turn`: the quarter turns clockwise it was turned by to stand upright. */
export interface Frame {
  micros: number;
  turn: number;
  jpeg: Buffer;
}

const HEADER = 13;
/** Larger than any picture of a screen at this size: a length beyond it means the stream is out of step. */
const FRAME_MAX = 8 * 1024 * 1024;

/** Cuts vm-live's stdout into frames: 4 bytes length, 8 bytes microseconds, 1 byte turn, the JPEG. */
export class FrameParser {
  private pending: Buffer = Buffer.alloc(0);

  /** The frames completed by this chunk. Throws when the stream can't be a run of frames. */
  feed(chunk: Buffer): Frame[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const frames: Frame[] = [];
    while (this.pending.length >= HEADER) {
      const length = this.pending.readUInt32BE(0);
      if (length === 0 || length > FRAME_MAX) throw new Error(`a frame of ${length} bytes`);
      if (this.pending.length < HEADER + length) break;
      frames.push({
        micros: Number(this.pending.readBigUInt64BE(4)),
        turn: this.pending.readUInt8(12) % 4,
        jpeg: this.pending.subarray(HEADER, HEADER + length),
      });
      this.pending = this.pending.subarray(HEADER + length);
    }
    return frames;
  }
}

/**
 * A point on the upright picture (shares of its width and height) as a point on the display the
 * simulator has, which the picture was turned `turn` quarter turns clockwise from.
 */
export function toDisplay(turn: number, x: number, y: number): { x: number; y: number } {
  switch (((turn % 4) + 4) % 4) {
    case 1: return { x: y, y: 1 - x };
    case 2: return { x: 1 - x, y: 1 - y };
    case 3: return { x: 1 - y, y: x };
    default: return { x, y };
  }
}

export type TouchPhase = "down" | "move" | "up";

/** A touch from the phone, as the line vm-touch reads; null when it isn't one. */
export function touchLine(turn: number, phase: unknown, x: unknown, y: unknown): string | null {
  const letter = phase === "down" ? "d" : phase === "move" ? "m" : phase === "up" ? "u" : null;
  if (!letter || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const p = toDisplay(turn, Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y)));
  return `${letter} ${p.x.toFixed(5)} ${p.y.toFixed(5)}\n`;
}

// ---------------------------------------------------------------- keys

/** Keys with a name: the Home button, and the keyboard's that aren't a character. [HID page, usage] */
const NAMED: Record<string, [number, number]> = {
  home: [12, 64],
  lock: [12, 48],
  return: [7, 40],
  delete: [7, 42],
  escape: [7, 41],
  tab: [7, 43],
  left: [7, 80],
  right: [7, 79],
  up: [7, 82],
  down: [7, 81],
};

const SHIFT = 225;
/** A US keyboard's keys by what they type, plain and shifted, from usage 30 (the digit row) on. */
const PLAIN = "1234567890\n\u001b\b\t -=[]\\\u0000;'`,./";
const SHIFTED = "!@#$%^&*()\u0000\u0000\u0000\u0000\u0000_+{}|\u0000:\"~<>?";

/** The key that types a character on a US keyboard, and whether shift is held; null when none does. */
export function keyFor(ch: string): { usage: number; shift: boolean } | null {
  if (ch.length !== 1) return null;
  const lower = ch.toLowerCase();
  if (lower >= "a" && lower <= "z") return { usage: 4 + lower.charCodeAt(0) - 97, shift: ch !== lower };
  if (ch === "\u0000") return null;
  const plain = PLAIN.indexOf(ch);
  if (plain >= 0) return { usage: 30 + plain, shift: false };
  const shifted = SHIFTED.indexOf(ch);
  if (shifted >= 0) return { usage: 30 + shifted, shift: true };
  return null;
}

/** The most typed at once: a pasted page would hold the simulator's keys for minutes. */
export const TEXT_MAX = 500;

/**
 * Text from the phone's keyboard as the lines vm-touch reads: each character its key, down and up.
 * A character no US key types (an emoji, an accent) is left out; `skipped` counts them.
 */
export function textLines(text: unknown): { lines: string; skipped: number } | null {
  if (typeof text !== "string" || !text) return null;
  let lines = "";
  let skipped = 0;
  for (const ch of Array.from(text.replace(/\r\n?/g, "\n")).slice(0, TEXT_MAX)) {
    const key = keyFor(ch);
    if (!key) {
      skipped++;
      continue;
    }
    if (key.shift) lines += `k 7 ${SHIFT} 1\n`;
    lines += `k 7 ${key.usage} 1\nk 7 ${key.usage} 0\n`;
    if (key.shift) lines += `k 7 ${SHIFT} 0\n`;
  }
  return { lines, skipped };
}

/** A named key from the phone as the helper's lines; null when it isn't one. */
export function keyLines(name: unknown): string | null {
  const key = typeof name === "string" && Object.hasOwn(NAMED, name) ? NAMED[name]! : null;
  return key ? `k ${key[0]} ${key[1]} 1\nk ${key[0]} ${key[1]} 0\n` : null;
}

// ---------------------------------------------------------------- the helpers

async function developerDir(): Promise<string> {
  if (process.env.DEVELOPER_DIR?.trim()) return process.env.DEVELOPER_DIR.trim();
  try {
    return (await run("xcode-select", ["-p"], { env: { ...process.env, PATH: toolPath } })).stdout.trim();
  } catch {
    return "";
  }
}

const HELPERS = {
  "vm-live": { where: "mac", frameworks: ["Foundation", "IOSurface", "Accelerate", "ImageIO", "CoreGraphics", "UniformTypeIdentifiers"] },
  "vm-touch": { where: "simulator", frameworks: ["IOKit", "CoreFoundation", "Foundation"] },
} as const;
type Helper = keyof typeof HELPERS;

const built = new Map<Helper, Promise<string | null>>();

/** Compiler target for a helper that runs inside the simulator: host architecture, and a low min version so older Xcode SDKs build too. */
export function simulatorTarget(arch: string = process.arch): string[] {
  return ["-sdk", "iphonesimulator", "clang", "-arch", arch === "x64" ? "x86_64" : "arm64", "-mios-simulator-version-min=17.0"];
}

/** A helper, built from native/<name>.m and kept per source and Xcode; null if it can't be built. */
export function helper(name: Helper): Promise<string | null> {
  let job = built.get(name);
  if (job) return job;
  job = (async () => {
    try {
      const source = path.join(daemonRoot, "native", `${name}.m`);
      const xcode = await developerDir();
      const spec = HELPERS[name];
      const target = spec.where === "simulator" ? simulatorTarget() : ["clang"];
      const hash = createHash("sha256").update(fs.readFileSync(source)).update(xcode).update(target.join(" ")).digest("hex").slice(0, 12);
      const dir = path.join(config.dataDir, "bin");
      const bin = path.join(dir, `${name}-${hash}`);
      if (fs.existsSync(bin)) return bin;
      fs.mkdirSync(dir, { recursive: true });
      for (const old of fs.readdirSync(dir)) if (old.startsWith(`${name}-`)) fs.rmSync(path.join(dir, old), { force: true });
      const env = { ...process.env, PATH: toolPath, ...(xcode ? { DEVELOPER_DIR: xcode } : {}) };
      await run("xcrun", [...target, "-O2", "-fobjc-arc", "-o", `${bin}.tmp`, source, ...spec.frameworks.flatMap((f) => ["-framework", f])], { env, timeout: 120_000 });
      if (spec.where === "simulator") await run("codesign", ["-f", "-s", "-", `${bin}.tmp`], { env, timeout: 30_000 });
      fs.renameSync(`${bin}.tmp`, bin);
      return bin;
    } catch (err) {
      console.error(`live: couldn't build ${name}:`, err instanceof Error ? err.message : err);
      built.delete(name);
      return null;
    }
  })();
  built.set(name, job);
  return job;
}

// ---------------------------------------------------------------- one simulator, live

/** The first frame comes within a twentieth of a second when all is well. */
const FIRST_FRAME_MS = 4000;
/** The hands give the simulator back once they have been still this long. */
export const HANDS_IDLE_MS = 30_000;
/** How long a busy simulator is left alone before the hands ask for it again. */
export const HANDS_ASK_AGAIN_MS = 2000;
/** A viewer this far behind misses frames rather than queueing them. */
export const VIEWER_BEHIND_BYTES = 512 * 1024;

/** How the simulator stands, for the phone's keys: `angle` null when it has no hinge. */
export interface Stance {
  angle: number | null;
  orientation: fold.Orientation;
}

/** Which panel is awake and taking input after a fold, if it is the one we want. */
function awakePanel(all: fold.Display[], shut: boolean): string | null {
  if (all.length < 2) return null;
  const panels = [...all].sort((a, b) => a.area - b.area);
  const want = shut ? panels[0]! : panels.at(-1)!;
  return fold.showingOf(all)?.name === want.name && !fold.asleep(want) ? want.name : null;
}

/** A slow fold can finish while waking the display. Confirm both the pose and the live picture. */
export function settledFold(to: Stance, angle: number | null, orientation: fold.Orientation | null, all: fold.Display[], picture: string | undefined): boolean {
  return to.angle !== null && angle === to.angle && orientation === to.orientation &&
    !!picture && awakePanel(all, to.angle === 0) === picture;
}

/** After the simulator says its screens changed, this long for it to settle before asking which is lit. */
const SCREENS_SETTLE_MS = 700;
/** The side button, pressed to wake a screen that came up dimmed and deaf (the cover, after a fold). */
const SIDE_BUTTON = "k 12 48 1\nk 12 48 0\n";

export interface Viewer {
  /** A picture; a viewer that is behind may let it go by. */
  frame(frame: Frame): void;
  /** How the simulator stands now: at the start, and after a move. */
  stands?(stance: Stance): void;
  /** The picture has stopped and won't come back by itself; `reason` is for the phone to show. */
  ended(reason: string): void;
}

export type TouchResult = { ok: true } | { ok: false; reason: string };

/** One simulator's picture and the hands on it. */
export class LiveSimulator {
  private viewers = new Set<Viewer>();
  private picture: ChildProcess | null = null;
  private hands: ChildProcess | null = null;
  private handsHeld = false;
  private handsIdle: NodeJS.Timeout | null = null;
  private claiming: Promise<boolean> | null = null;
  private refusedUntil = 0;
  private turn = 0;
  private last: Frame | null = null;
  private starting = false;
  /** The display the picture is of and the finger is on; null until asked, or when it can't be told. */
  private screen: fold.Display | null = null;
  private stance: Stance | null = null;
  private moving = false;
  private looking: Promise<void> | null = null;
  private lookAgain: NodeJS.Timeout | null = null;

  constructor(readonly udid: string, private readonly whenEmpty: () => void) {}

  get watching(): number {
    return this.viewers.size;
  }

  async watch(viewer: Viewer): Promise<void> {
    this.viewers.add(viewer);
    // Someone who joins a still screen would otherwise wait for it to move.
    if (this.last) viewer.frame(this.last);
    if (this.stance) viewer.stands?.(this.stance);
    if (this.picture || this.starting) return;
    this.starting = true;
    try {
      const [bin, screen] = await Promise.all([helper("vm-live"), fold.showing(this.udid)]);
      if (!this.viewers.size || this.picture) return;
      if (!bin) return this.end("This Mac couldn't build the live picture (Xcode's command line tools are needed).");
      this.screen = screen;
      this.show(bin);
    } finally {
      this.starting = false;
    }
    void this.tellStance();
  }

  /** Start the picture of `screen` (the largest lit one when it isn't known), in place of any running. */
  private show(bin: string): void {
    const before = this.picture;
    const args = ["stream", this.udid, "--stdout", "--fps", "15", "--long", "1200", "--quality", "0.7"];
    if (this.screen) args.push("--display", this.screen.name);
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.picture = child;
    before?.kill();
    const parser = new FrameParser();
    let said = "";
    let seen = false;
    const late = setTimeout(() => { if (!seen && this.picture === child) child.kill(); }, FIRST_FRAME_MS);
    child.stderr!.on("data", (d: Buffer) => {
      said = (said + d.toString()).slice(-400);
      // Its screens changed (a fold, a turn, one going dark): the lit one may be the other now.
      if (this.picture === child && /changed/.test(d.toString())) this.lookSoon();
    });
    child.stdout!.on("data", (chunk: Buffer) => {
      if (this.picture !== child) return;
      try {
        for (const frame of parser.feed(chunk)) {
          seen = true;
          this.turn = frame.turn;
          this.last = frame;
          for (const v of this.viewers) v.frame(frame);
        }
      } catch {
        child.kill();
      }
    });
    const over = (why: string) => {
      clearTimeout(late);
      if (this.picture !== child) return;
      this.picture = null;
      if (this.viewers.size) this.end(why);
    };
    child.on("error", () => over("The live picture couldn't start on this Mac."));
    child.on("exit", (code) => {
      if (said.trim() && this.picture === child) console.error(`live: vm-live ended (${code ?? "killed"}): ${said.trim().split("\n").pop()}`);
      over(code === 4 ? "The simulator isn't running." : "The simulator's live picture isn't available with this Xcode; the preview keeps its stills.");
    });
  }

  private lookSoon(): void {
    if (this.lookAgain) clearTimeout(this.lookAgain);
    this.lookAgain = setTimeout(() => { this.lookAgain = null; void this.look(); }, SCREENS_SETTLE_MS);
  }

  /** Ask which screen is lit; if it is another, the picture and the finger go to it. */
  private look(): Promise<void> {
    this.looking ??= (async () => {
      try {
        const screen = await fold.showing(this.udid);
        if (!screen || !this.picture || screen.name === this.screen?.name) return;
        this.screen = screen;
        this.aim();
        const bin = await helper("vm-live");
        if (bin && this.picture) this.show(bin);
      } finally {
        this.looking = null;
      }
    })();
    return this.looking;
  }

  /** Tell the hands which screen to touch. */
  private aim(): void {
    if (this.screen?.id && this.hands?.stdin?.writable) this.hands.stdin.write(`s ${this.screen.id}\n`);
  }

  private async tellStance(): Promise<void> {
    const [angle, orientation] = await Promise.all([fold.hingeAngle(this.udid), fold.orientation(this.udid)]);
    if (!this.picture) return;
    this.stance = { angle, orientation: orientation ?? "portrait" };
    for (const v of this.viewers) v.stands?.(this.stance);
  }

  leave(viewer: Viewer): void {
    if (!this.viewers.delete(viewer) || this.viewers.size) return;
    this.stop();
  }

  /** A touch on the upright picture. The first one takes the simulator; a busy simulator refuses it. */
  async touch(phase: unknown, x: unknown, y: unknown): Promise<TouchResult> {
    const line = touchLine(this.turn, phase, x, y);
    if (!line) return { ok: false, reason: "not a touch" };
    return this.send(line);
  }

  /** A named key (Home, return, delete), or text typed on the phone's keyboard. */
  async key(name: unknown, text: unknown): Promise<TouchResult> {
    const lines = keyLines(name) ?? textLines(text)?.lines;
    if (!lines) return { ok: false, reason: "not a key" };
    return this.send(lines);
  }

  /**
   * Move the phone itself: the hinge a step shut or open, or a quarter turn. Takes the simulator as a
   * touch does. A screen that comes up asleep (the cover, when the Duo is shut) is woken with the side
   * button, as a hand would; then the picture and the finger follow whichever screen is lit.
   */
  async move(move: unknown): Promise<TouchResult> {
    if (!fold.isMove(move)) return { ok: false, reason: "not a move" };
    if (!this.picture) return { ok: false, reason: "The live picture isn't running." };
    if (this.moving) return { ok: true };
    this.moving = true;
    try {
      if (!(await this.takeHands())) return { ok: false, reason: "The simulator is busy with a session or a preview round; try again when it's done." };
      const [angle, orientation] = await Promise.all([fold.hingeAngle(this.udid), fold.orientation(this.udid)]);
      const from: Stance = { angle, orientation: orientation ?? "portrait" };
      const to = fold.moved(from, move);
      if (!to) return angle === null ? { ok: false, reason: "This simulator has no hinge to fold." } : { ok: true };
      this.stillHere();
      let done = to.angle === null ? await fold.setOrientation(this.udid, to.orientation, false) : await fold.setPose(this.udid, { angle: to.angle, orientation: to.orientation });
      this.stillHere();
      // A turn changes no screen for another (and vm-live says so if it does); the hinge may.
      if (move === "fold" || move === "unfold") {
        if (to.angle !== null) await this.wake(to.angle === 0);
        await this.look();
        if (!done && this.picture) {
          const [actual, turned, all] = await Promise.all([
            fold.hingeAngle(this.udid), fold.orientation(this.udid), fold.displays(this.udid).catch(() => []),
          ]);
          done = settledFold(to, actual, turned, all, this.screen?.name);
        }
      }
      if (done && this.picture) {
        this.stance = to;
        for (const v of this.viewers) v.stands?.(to);
      } else await this.tellStance();
      if (!done) return { ok: false, reason: move === "left" || move === "right" ? "The simulator didn't turn." : "The simulator's screen didn't follow the hinge. Try the key again, or move the hinge the other way and back." };
      return { ok: true };
    } finally {
      this.moving = false;
    }
  }

  /** After the hinge moved: press the side button while the screen that should show is dark or asleep. */
  private async wake(shut: boolean): Promise<void> {
    for (let press = 0; press < 2; press++) {
      const all = await fold.displays(this.udid).catch(() => []);
      if (all.length < 2 || awakePanel(all, shut)) return;
      if (!this.hands?.stdin?.writable) return;
      this.hands.stdin.write(SIDE_BUTTON);
      await new Promise((r) => setTimeout(r, 1200));
    }
  }

  /** The hands are in use: they keep the simulator a while longer. */
  private stillHere(): void {
    if (this.handsIdle) clearTimeout(this.handsIdle);
    this.handsIdle = setTimeout(() => void this.dropHands(false), HANDS_IDLE_MS);
  }

  /** Lines for the helper. The first take the simulator; a busy simulator refuses them. */
  private async send(line: string): Promise<TouchResult> {
    if (!this.picture) return { ok: false, reason: "The live picture isn't running." };
    if (!(await this.takeHands())) return { ok: false, reason: "The simulator is busy with a session or a preview round; try again when it's done." };
    if (!this.hands?.stdin?.writable) return { ok: false, reason: "Touches aren't available with this Xcode." };
    this.hands.stdin.write(line);
    this.stillHere();
    return { ok: true };
  }

  private takeHands(): Promise<boolean> {
    if (this.handsHeld && this.hands) return Promise.resolve(true);
    // Asking costs a few tenths of a second; a simulator just found busy isn't asked about again at once.
    if (Date.now() < this.refusedUntil) return Promise.resolve(false);
    this.claiming ??= (async () => {
      try {
        if (!this.hands) {
          const bin = await helper("vm-touch");
          if (!bin) return true; // nothing to hold; touch() says why it can't
          const child = spawn("xcrun", ["simctl", "spawn", this.udid, bin, "serve"], { stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, PATH: toolPath } });
          this.hands = child;
          child.stdin!.on("error", () => undefined);
          const gone = () => { if (this.hands === child) { this.hands = null; this.handsHeld = false; } };
          child.on("error", gone);
          child.on("exit", gone);
          this.aim();
          // The picture stopped while the helper was starting: no one is left to stop this one later.
          if (!this.picture) {
            void this.dropHands(true);
            return false;
          }
        }
        const pid = this.hands.pid;
        if (!pid) return true;
        this.handsHeld = await lease.claim("your hands on the live preview", 0, pid);
        if (!this.handsHeld) this.refusedUntil = Date.now() + HANDS_ASK_AGAIN_MS;
        return this.handsHeld;
      } finally {
        this.claiming = null;
      }
    })();
    return this.claiming;
  }

  /** Give the simulator back; `end` also stops the helper (its exit lifts a finger left down). */
  private async dropHands(end: boolean): Promise<void> {
    if (this.handsIdle) clearTimeout(this.handsIdle);
    this.handsIdle = null;
    const child = this.hands;
    if (!child) return;
    if (this.handsHeld && child.pid) await lease.release(child.pid);
    this.handsHeld = false;
    if (end) {
      this.hands = null;
      child.stdin?.end();
      setTimeout(() => child.kill(), 1000).unref();
    }
  }

  /** Stop for everyone, saying why. */
  end(reason: string): void {
    const viewers = [...this.viewers];
    this.viewers.clear();
    for (const v of viewers) v.ended(reason);
    this.stop();
  }

  private stop(): void {
    const child = this.picture;
    this.picture = null;
    this.last = null;
    this.screen = null;
    this.stance = null;
    if (this.lookAgain) clearTimeout(this.lookAgain);
    this.lookAgain = null;
    child?.kill();
    void this.dropHands(true);
    this.whenEmpty();
  }
}

/** Every simulator being watched. */
export class Live {
  private sims = new Map<string, LiveSimulator>();

  of(udid: string): LiveSimulator {
    let s = this.sims.get(udid);
    if (!s) {
      s = new LiveSimulator(udid, () => { if (this.sims.get(udid) === s) this.sims.delete(udid); });
      this.sims.set(udid, s);
    }
    return s;
  }

  /** The daemon is stopping: no helper outlives it. */
  stopAll(): void {
    for (const s of [...this.sims.values()]) s.end("The Mac's Vibe Machine is restarting.");
  }
}
