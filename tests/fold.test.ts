import assert from "node:assert/strict";
import { test } from "node:test";
import { asleep, groupByPose, isMove, moved, parseDisplays, poseOf, showingOf } from "../src/fold.js";
import { parseProjectConfig } from "../src/project.js";

test("fold: screens grouped by pose, unposed first, then the views' order; each view a hinge angle and a turn", () => {
  const screens = [
    { name: "Desk", view: "desk" as const },
    { name: "Unfolded", view: "unfolded" as const },
    { name: "Folded", view: "folded" as const },
    { name: "Any" },
    { name: "Light", view: "unfolded" as const },
    { name: "Book", view: "book" as const },
  ];
  const groups = groupByPose(screens);
  assert.deepEqual(groups.map((g) => g.screens.map((s) => s.name)), [["Any"], ["Unfolded", "Light"], ["Book"], ["Desk"], ["Folded"]]);
  assert.equal(groups[0]!.pose, null);
  assert.deepEqual(poseOf("unfolded"), { angle: 180, orientation: "portrait" }, "holding the Duo upright and opening it gives the wide inner screen");
  assert.deepEqual(poseOf("desk"), { angle: 90, orientation: "landscape-left" });
  assert.deepEqual(poseOf("folded landscape"), { angle: 0, orientation: "landscape-left" });
});

test("fold: devicectl's displays, integrated ones only, active from the flag or else the backlight", () => {
  const result = {
    displays: [
      { name: "LCD", uniqueId: "8DF8", type: { integrated: {} }, active: true, backlightState: "activeOn", nativeSize: [1398, 2034] },
      { name: "LCD-1", type: { integrated: {} }, active: false, backlightState: "off", nativeSize: [2007, 2853] },
      { name: "AirPlay", type: { external: {} }, active: false, nativeSize: [1920, 1080] },
      { name: "Old", type: { integrated: {} }, backlightState: "activeOn", nativeSize: [10, 10] },
    ],
  };
  assert.deepEqual(parseDisplays(result), [
    { name: "LCD", id: "8DF8", active: true, backlight: "activeOn", area: 1398 * 2034 },
    { name: "LCD-1", id: "", active: false, backlight: "off", area: 2007 * 2853 },
    { name: "Old", id: "", active: true, backlight: "activeOn", area: 100 },
  ]);
  assert.deepEqual(parseDisplays(undefined), []);
});

test("fold: the screen that is showing is the lit one, an awake one before a dimmed one", () => {
  const d = (name: string, active: boolean, backlight: string, area: number) => ({ name, id: name, active, backlight, area });
  // As the Duo's simulator reported them: open, shut and awake, shut and asleep, and mid-fold.
  assert.equal(showingOf([d("LCD", false, "off", 1), d("LCD-1", true, "activeOn", 2)])?.name, "LCD-1");
  assert.equal(showingOf([d("LCD", true, "activeOn", 1), d("LCD-1", false, "off", 2)])?.name, "LCD");
  assert.equal(showingOf([d("LCD", true, "inactiveOn", 1), d("LCD-1", false, "activeOn", 2)])?.name, "LCD");
  assert.equal(showingOf([d("LCD", true, "inactiveOn", 1), d("LCD-1", true, "activeOn", 2)])?.name, "LCD-1");
  assert.equal(showingOf([d("LCD", false, "off", 1), d("LCD-1", false, "off", 2)]), null);
  assert.equal(showingOf([]), null);
  assert.ok(asleep(d("LCD", true, "inactiveOn", 1)) && !asleep(d("LCD", true, "activeOn", 1)));
});

test("fold: a hand's moves: the hinge a stop at a time, a quarter turn either way", () => {
  const open = { angle: 180, orientation: "portrait" as const };
  assert.deepEqual(moved(open, "fold"), { angle: 90, orientation: "portrait" });
  assert.deepEqual(moved({ ...open, angle: 90 }, "fold"), { angle: 0, orientation: "portrait" });
  assert.equal(moved({ ...open, angle: 0 }, "fold"), null);
  assert.deepEqual(moved({ ...open, angle: 0 }, "unfold"), { angle: 90, orientation: "portrait" });
  assert.equal(moved(open, "unfold"), null);
  // A hinge left between stops goes on from the nearest.
  assert.deepEqual(moved({ ...open, angle: 100 }, "unfold"), { angle: 180, orientation: "portrait" });
  assert.deepEqual(moved(open, "left"), { angle: 180, orientation: "landscape-left" });
  assert.deepEqual(moved(open, "right"), { angle: 180, orientation: "landscape-right" });
  assert.deepEqual(moved({ angle: 0, orientation: "landscape-left" }, "left"), { angle: 0, orientation: "pud" });
  assert.deepEqual(moved({ angle: 0, orientation: "landscape-left" }, "right"), { angle: 0, orientation: "portrait" });
  // No hinge (a plain iPhone): it turns, and doesn't fold.
  assert.deepEqual(moved({ angle: null, orientation: "portrait" }, "right"), { angle: null, orientation: "landscape-right" });
  assert.equal(moved({ angle: null, orientation: "portrait" }, "fold"), null);
  assert.ok(isMove("unfold") && !isMove("spin") && !isMove(3));
});

test("project: a screen's view, and the display it implies", () => {
  const { preview } = parseProjectConfig({ preview: { bundle_id: "a.b", app: "x.app", screens: [
    { name: "Open", view: "unfolded" }, { name: "Shut", view: "folded landscape" }, { name: "Plain" },
  ] } }, "/tmp");
  assert.deepEqual(preview!.screens.map((s) => [s.name, s.view, s.display]), [["Open", "unfolded", "inner"], ["Shut", "folded landscape", "cover"], ["Plain", undefined, undefined]]);
  assert.throws(() => parseProjectConfig({ preview: { bundle_id: "a.b", app: "x.app", screens: [{ name: "Bad", view: "sideways" }] } }, "/tmp"), /view must be one of/);
});

test("stopping an upload when a prompt is queued is the project's choice, off unless asked for", () => {
  assert.equal(parseProjectConfig({}, "/tmp").stopUploadsOnPrompt, false);
  assert.equal(parseProjectConfig({ preview: { web: "http://localhost:5173" } }, "/tmp").stopUploadsOnPrompt, false);
  assert.equal(parseProjectConfig({ release: { stop_on_prompt: true } }, "/tmp").stopUploadsOnPrompt, true);
  assert.equal(parseProjectConfig({ release: { stop_on_prompt: true }, preview: { bundle_id: "a.b", app: "x.app" } }, "/tmp").stopUploadsOnPrompt, true);
  // Only the word itself turns it on.
  assert.equal(parseProjectConfig({ release: { stop_on_prompt: "yes" } }, "/tmp").stopUploadsOnPrompt, false);
});
