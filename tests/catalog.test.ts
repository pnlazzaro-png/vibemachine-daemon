import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCatalog } from "../src/catalog.js";

const handshake = {
  models: [
    { value: "default", resolvedModel: "claude-opus-5-5[1m]", displayName: "Default (recommended)", description: "Opus 5.5 with 1M context · Best for everyday, complex tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"], supportsFastMode: true },
    { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "Most efficient for simpler tasks", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
    { value: "claude-opus-4-6", resolvedModel: "claude-opus-4-6", displayName: "Opus 4.6", description: "Best for everyday, complex tasks", supportedEffortLevels: ["low", "medium", "high", "max"] },
    { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5 · Fastest for quick answers", supportedEffortLevels: null },
    { value: "sonnet", displayName: "Sonnet again" },
    { displayName: "no value" },
    "not a model",
  ],
  commands: [
    { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>", builtin: true },
    { name: "ship-it", description: "x".repeat(400), argumentHint: "" },
    { name: "__remote-workflow", description: "plumbing", builtin: true },
    { name: "heapdump", description: "plumbing", builtin: true },
    { name: "compact", description: "twice" },
    { description: "no name" },
  ],
};

test("catalog: the handshake's models, each with its own effort levels, in the CLI's order", () => {
  const c = parseCatalog(handshake, "2026-12-05T00:00:00.000Z");
  assert.deepEqual(c.models.map((m) => m.value), ["default", "sonnet", "claude-opus-4-6", "haiku"]);
  assert.deepEqual(c.models[0], { value: "default", resolved: "claude-opus-5-5[1m]", name: "Opus 5.5 with 1M context", note: "Best for everyday, complex tasks", latest: true, efforts: ["low", "medium", "high", "xhigh", "max"], fast: true });
  assert.deepEqual([c.models[1]!.name, c.models[1]!.note, c.models[1]!.latest], ["Sonnet 5.5", "Most efficient for simpler tasks", true], "the name in displayName, as the CLI words it now");
  assert.deepEqual([c.models[2]!.name, c.models[2]!.latest, c.models[2]!.efforts], ["Opus 4.6", false, ["low", "medium", "high", "max"]], "a pinned version, with the levels it takes");
  assert.deepEqual(c.models[3]!.efforts, [], "a model that takes no effort level offers none");
  assert.equal(c.at, "2026-12-05T00:00:00.000Z");
});

test("catalog: the commands a phone can send, plumbing left out, long descriptions cut", () => {
  const c = parseCatalog(handshake, "now");
  assert.deepEqual(c.commands.map((x) => x.name), ["compact", "ship-it"]);
  assert.deepEqual(c.commands[0], { name: "compact", description: "Clear conversation history but keep a summary in context", hint: "<optional custom summarization instructions>", builtin: true });
  assert.equal(c.commands[1]!.description.length, 160);
  assert.equal(c.commands[1]!.hint, null);
  assert.equal(c.commands[1]!.builtin, false, "a project's or the user's own");
});

test("catalog: an answer that isn't one gives empty lists, not a throw", () => {
  for (const bad of [null, undefined, "x", 3, {}, { models: "x", commands: 4 }]) assert.deepEqual(parseCatalog(bad, "t"), { models: [], commands: [], at: "t" });
});
