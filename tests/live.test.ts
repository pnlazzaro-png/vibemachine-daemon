import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameParser, keyFor, keyLines, settledFold, simulatorTarget, textLines, toDisplay, touchLine } from "../src/live.js";

function frame(jpeg: Buffer, micros: bigint, turn: number): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(jpeg.length, 0);
  head.writeBigUInt64BE(micros, 4);
  head.writeUInt8(turn, 12);
  return Buffer.concat([head, jpeg]);
}

test("live: vm-live's stream is cut into frames however its chunks fall", () => {
  const a = Buffer.from("first picture"), b = Buffer.from("second");
  const stream = Buffer.concat([frame(a, 1_700_000_000_000_000n, 1), frame(b, 1_700_000_000_066_000n, 0)]);
  for (const cut of [1, 5, 13, 14, 20, stream.length]) {
    const parser = new FrameParser();
    const frames = [];
    for (let i = 0; i < stream.length; i += cut) frames.push(...parser.feed(stream.subarray(i, i + cut)).map((f) => ({ ...f, jpeg: Buffer.from(f.jpeg) })));
    assert.equal(frames.length, 2, `chunks of ${cut}`);
    assert.deepEqual([frames[0]!.jpeg.toString(), frames[0]!.turn, frames[0]!.micros], ["first picture", 1, 1_700_000_000_000_000]);
    assert.deepEqual([frames[1]!.jpeg.toString(), frames[1]!.turn], ["second", 0]);
  }
});

test("live: a stream that isn't frames is refused, not waited on for ever", () => {
  assert.throws(() => new FrameParser().feed(Buffer.from("vm-live: something printed to the wrong pipe")));
  assert.throws(() => new FrameParser().feed(Buffer.alloc(13)), "a frame of no bytes");
});

test("live: a touch on the upright picture is turned back to the display the simulator has", () => {
  // As measured on the Duo's inner screen, shown turned a quarter clockwise: the row at (0.12, 0.405)
  // of the picture answered a touch at (0.405, 0.88) of the display, and (0.65, 0.5) one at (0.5, 0.35).
  const near = (got: { x: number; y: number }, x: number, y: number) => assert.ok(Math.abs(got.x - x) < 1e-9 && Math.abs(got.y - y) < 1e-9, JSON.stringify(got));
  near(toDisplay(1, 0.12, 0.405), 0.405, 0.88);
  near(toDisplay(1, 0.65, 0.5), 0.5, 0.35);
  near(toDisplay(0, 0.2, 0.7), 0.2, 0.7);
  near(toDisplay(2, 0.2, 0.7), 0.8, 0.3);
  near(toDisplay(3, 0.2, 0.7), 0.3, 0.2);
  // Four quarter turns are no turn.
  let p = { x: 0.3, y: 0.9 };
  for (let i = 0; i < 4; i++) p = toDisplay(1, p.x, p.y);
  near(p, 0.3, 0.9);
});

test("live: only a touch becomes a line for the helper, and it stays on the screen", () => {
  assert.equal(touchLine(0, "down", 0.25, 0.5), "d 0.25000 0.50000\n");
  assert.equal(touchLine(1, "move", 0.12, 0.405), "m 0.40500 0.88000\n");
  assert.equal(touchLine(0, "up", 1.4, -3), "u 1.00000 0.00000\n");
  assert.equal(touchLine(0, "press", 0.5, 0.5), null);
  assert.equal(touchLine(0, "down", "0.5", 0.5), null);
  assert.equal(touchLine(0, "down", Number.NaN, 0.5), null);
  assert.equal(touchLine(0, "down\nd 0 0", 0.5, 0.5), null, "nothing from the phone reaches the helper's pipe as text");
});

test("live: typed text becomes a US keyboard's keys, shift held for capitals and symbols", () => {
  assert.deepEqual(keyFor("a"), { usage: 4, shift: false });
  assert.deepEqual(keyFor("Z"), { usage: 29, shift: true });
  assert.deepEqual(keyFor("1"), { usage: 30, shift: false });
  assert.deepEqual(keyFor("0"), { usage: 39, shift: false });
  assert.deepEqual(keyFor("!"), { usage: 30, shift: true });
  assert.deepEqual(keyFor(" "), { usage: 44, shift: false });
  assert.deepEqual(keyFor("\n"), { usage: 40, shift: false });
  assert.deepEqual(keyFor("@"), { usage: 31, shift: true });
  assert.deepEqual(keyFor("/"), { usage: 56, shift: false });
  assert.deepEqual(keyFor("?"), { usage: 56, shift: true });
  assert.deepEqual(keyFor("_"), { usage: 45, shift: true });
  assert.deepEqual(keyFor("."), { usage: 55, shift: false });
  assert.equal(keyFor("é"), null);
  assert.equal(keyFor("\u0000"), null);
  assert.equal(textLines("Hi")!.lines, "k 7 225 1\nk 7 11 1\nk 7 11 0\nk 7 225 0\nk 7 12 1\nk 7 12 0\n");
  assert.deepEqual(textLines("a🙂b"), { lines: "k 7 4 1\nk 7 4 0\nk 7 5 1\nk 7 5 0\n", skipped: 1 }, "what no key types is left out and counted");
  assert.equal(textLines("x".repeat(2000))!.lines.split("\n").length - 1, 1000, "no more than 500 characters at once");
  assert.equal(textLines(""), null);
  assert.equal(textLines(7), null);
});

test("live: only the named keys are keys", () => {
  assert.equal(keyLines("home"), "k 12 64 1\nk 12 64 0\n");
  assert.equal(keyLines("delete"), "k 7 42 1\nk 7 42 0\n");
  assert.equal(keyLines("return"), "k 7 40 1\nk 7 40 0\n");
  assert.equal(keyLines("toString"), null);
  assert.equal(keyLines("k 7 4 1"), null);
  assert.equal(keyLines(undefined), null);
});

test("live: a late fold counts only when the right display is awake and streaming", () => {
  const closed = { angle: 0, orientation: "portrait" } as const;
  const cover = { name: "LCD", id: "a", active: true, backlight: "activeOn", area: 1 };
  const inner = { name: "LCD-1", id: "b", active: false, backlight: "off", area: 2 };
  const awake = [inner, cover];
  assert.ok(settledFold(closed, 0, "portrait", awake, cover.name));
  assert.ok(!settledFold(closed, 0, "portrait", awake, inner.name), "stale picture");
  assert.ok(!settledFold(closed, 0, "portrait", awake, undefined));
  assert.ok(!settledFold(closed, 0, "portrait", [inner, { ...cover, backlight: "inactiveOn" }], cover.name));
  assert.ok(!settledFold(closed, 0, "portrait", [inner, { ...cover, active: false }], cover.name));
  assert.ok(!settledFold(closed, 0, "portrait", [cover], cover.name), "missing inner display");
  assert.ok(!settledFold(closed, 0, "portrait", [], cover.name));
});

test("live: a lit inner screen alone cannot confirm the hinge angle or rotation", () => {
  const book = { angle: 90, orientation: "portrait" } as const;
  const panels = [
    { name: "LCD", id: "a", active: false, backlight: "off", area: 1 },
    { name: "LCD-1", id: "b", active: true, backlight: "activeOn", area: 2 },
  ];
  assert.ok(settledFold(book, 90, "portrait", panels, "LCD-1"));
  assert.ok(!settledFold(book, 180, "portrait", panels, "LCD-1"));
  assert.ok(!settledFold(book, 90, "landscape-left", panels, "LCD-1"));
  assert.ok(!settledFold(book, null, "portrait", panels, "LCD-1"));
  assert.ok(!settledFold(book, 90, null, panels, "LCD-1"));
  assert.ok(!settledFold({ ...book, angle: null }, null, "portrait", panels, "LCD-1"));
});

test("live: vm-touch targets the host architecture with a portable simulator minimum version", () => {
  assert.deepEqual(simulatorTarget("arm64"), ["-sdk", "iphonesimulator", "clang", "-arch", "arm64", "-mios-simulator-version-min=17.0"]);
  assert.deepEqual(simulatorTarget("x64"), ["-sdk", "iphonesimulator", "clang", "-arch", "x86_64", "-mios-simulator-version-min=17.0"]);
});
