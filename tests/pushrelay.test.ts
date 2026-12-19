// The push relay: what it lets through, its limits, and a daemon without a
// key sending through it, end to end with Apple swapped out.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { config } from "../src/config.js";
import "./fixtures/push-key.js";
import { relaySend, type Transport } from "../src/push.js";
import { callerKey, createRelay, networkKey, parseRelayRequest, PAYLOAD_MAX, RateLimit, Remembered } from "../src/pushrelay.js";

const TOKEN = "ab".repeat(32);
const PAYLOAD = JSON.stringify({ aps: { alert: { title: "t", body: "b" } } });

test("parseRelayRequest: only this app's kinds of push, hex tokens, APNs JSON under 4 KB", () => {
  const ok = parseRelayRequest({ environment: "production", type: "alert", priority: 10, token: TOKEN.toUpperCase(), payload: PAYLOAD });
  assert.deepEqual(ok, { environment: "production", type: "alert", priority: "10", token: TOKEN, payload: PAYLOAD });
  assert.equal((parseRelayRequest({ type: "alert", token: TOKEN, payload: { aps: {} } }) as { environment: string }).environment, "sandbox");
  assert.match((parseRelayRequest({ type: "background", token: TOKEN, payload: PAYLOAD }) as { error: string }).error, /type/);
  assert.match((parseRelayRequest({ type: "alert", token: "not-hex", payload: PAYLOAD }) as { error: string }).error, /token/);
  assert.match((parseRelayRequest({ type: "alert", token: TOKEN, priority: 1, payload: PAYLOAD }) as { error: string }).error, /priority/);
  assert.match((parseRelayRequest({ type: "alert", token: TOKEN, payload: { nope: 1 } }) as { error: string }).error, /aps/);
  assert.match((parseRelayRequest({ type: "alert", token: TOKEN, payload: { aps: { x: "y".repeat(PAYLOAD_MAX) } } }) as { error: string }).error, /4096/);
});

test("RateLimit: so many a window, then room again", () => {
  const r = new RateLimit(2, 1000);
  assert.equal(r.allow("a", 0), true);
  assert.equal(r.allow("a", 10), true);
  assert.equal(r.allow("a", 20), false);
  assert.equal(r.allow("b", 20), true);
  assert.equal(r.allow("a", 1001), true);
});

test("relay end to end: it signs for this app's topic, passes Apple's answer back, and limits a token", async () => {
  const sent: Parameters<Transport>[0][] = [];
  const apple: Transport = async (req) => {
    sent.push(req);
    return req.token === TOKEN ? { status: 200 } : { status: 410, reason: "Unregistered" };
  };
  const server = createRelay({ transport: apple, perToken: 2 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/prefix`;
  try {
    const r1 = await relaySend(base, { environment: "production", type: "liveactivity", priority: "5", token: TOKEN, payload: PAYLOAD });
    assert.deepEqual(r1, { status: 200, reason: undefined });
    assert.equal(sent[0]!.host, "https://api.push.apple.com");
    assert.equal(sent[0]!.headers["apns-topic"], `${config.apns.topic}.push-type.liveactivity`);
    assert.equal(sent[0]!.headers["apns-push-type"], "liveactivity");
    assert.match(sent[0]!.headers.authorization!, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    const gone = await relaySend(base, { environment: "sandbox", type: "alert", priority: "10", token: "cd".repeat(32), payload: PAYLOAD });
    assert.deepEqual(gone, { status: 410, reason: "Unregistered" });
    await relaySend(base, { environment: "production", type: "alert", priority: "10", token: TOKEN, payload: PAYLOAD });
    const limited = await relaySend(base, { environment: "production", type: "alert", priority: "10", token: TOKEN, payload: PAYLOAD });
    assert.match(limited.reason ?? "", /relay 429/);
    const bad = await relaySend(base, { environment: "production", type: "alert", priority: "10", token: TOKEN, payload: "{}" });
    assert.match(bad.reason ?? "", /relay 400: payload must have an aps object/);
    const health = (await (await fetch(`${base}/health`)).json()) as { ok: boolean; apns: boolean };
    assert.deepEqual(health, { ok: true, apns: true });
  } finally {
    server.close();
  }
});

test("relaySend: a relay that isn't there is a failed push, not a throw", async () => {
  const r = await relaySend("http://127.0.0.1:9", { environment: "sandbox", type: "alert", priority: "10", token: TOKEN, payload: PAYLOAD });
  assert.equal(r.status, 0);
  assert.match(r.reason ?? "", /^relay/);
});

test("relay: the caller's address comes from the socket, or the proxy's own header, never X-Forwarded-For", async (t) => {
  const { createRelay } = await import("../src/pushrelay.js");
  const sent: string[] = [];
  const server = createRelay({ perCaller: 2, transport: async (r) => (sent.push(r.token), { status: 200 }) });
  const trusting = createRelay({ perCaller: 1, clientHeader: "fly-client-ip", transport: async () => ({ status: 200 }) });
  // Closed whatever happens: a server left listening after a failed assertion keeps the test process alive.
  t.after(() => { server.close(); trusting.close(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const body = JSON.stringify({ environment: "development", type: "alert", priority: "10", token: "ab".repeat(32), payload: JSON.stringify({ aps: { alert: "hi" } }) });
  const post = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/v1/push`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }).then((r) => r.status);
  // Spoofed forwarded addresses don't buy a fresh allowance: the third call from the one socket is refused.
  assert.equal(await post({ "x-forwarded-for": "1.1.1.1" }), 200);
  assert.equal(await post({ "x-forwarded-for": "2.2.2.2" }), 200);
  assert.equal(await post({ "x-forwarded-for": "3.3.3.3" }), 429);
  await new Promise<void>((r) => trusting.listen(0, "127.0.0.1", r));
  const p2 = (trusting.address() as { port: number }).port;
  const post2 = (ip: string) => fetch(`http://127.0.0.1:${p2}/v1/push`, { method: "POST", headers: { "content-type": "application/json", "fly-client-ip": ip }, body }).then((r) => r.status);
  assert.equal(await post2("5.5.5.5"), 200);
  assert.equal(await post2("5.5.5.5"), 429, "the same caller, by the proxy's header");
  assert.equal(await post2("6.6.6.6"), 200, "another caller, by the proxy's header");
});

test("RateLimit: quiet keys are swept once a window, and a flood of new keys can't grow the map", () => {
  const r = new RateLimit(2, 1000, 3);
  assert.equal(r.allow("a", 0), true);
  assert.equal(r.allow("b", 10), true);
  assert.equal(r.allow("c", 20), true);
  assert.equal(r.size, 3);
  // Full: a key not seen before is refused, the known ones carry on.
  assert.equal(r.allow("d", 30), false);
  assert.equal(r.allow("a", 40), true);
  assert.equal(r.size, 3);
  // A window later the quiet ones are gone, without waiting for ten thousand of them.
  assert.equal(r.allow("d", 1100), true);
  assert.equal(r.size, 1);
});

test("callerKey: an IPv6 caller is its /64, an IPv4 caller itself, mapped or not", () => {
  assert.equal(callerKey("203.0.113.7"), "203.0.113.7");
  assert.equal(callerKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(callerKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(callerKey("2001:db8:1:2::1"), callerKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff"));
  assert.notEqual(callerKey("2001:db8:1:2::1"), callerKey("2001:db8:1:3::1"));
  assert.equal(callerKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(callerKey("::1"), "0:0:0:0::/64");
  assert.equal(callerKey("fe80::1%en0"), "fe80:0:0:0::/64");
  assert.equal(callerKey(""), "?");
});

test("networkKey: an IPv6 caller's /48, an IPv4 caller itself", () => {
  assert.equal(networkKey("2001:db8:1:2::1"), "2001:db8:1::/48");
  assert.equal(networkKey("2001:db8:1:ffff::1"), networkKey("2001:db8:1:2::9"));
  assert.notEqual(networkKey("2001:db8:1::1"), networkKey("2001:db8:2::1"));
  assert.equal(networkKey("203.0.113.7"), "203.0.113.7");
});

test("relay caches use different, temporary keyed digests for tokens and network identifiers", () => {
  const limits = new RateLimit(1, 60_000);
  const second = new RateLimit(1, 60_000);
  const cache = new Remembered<true>(60_000);
  const identifiers = [TOKEN, "203.0.113.7", "2001:db8::/48", "production:" + TOKEN];
  for (const value of identifiers) {
    assert.equal(limits.allow(value, 1), true);
    assert.equal(limits.allow(value, 2), false);
    assert.equal(second.allow(value, 1), true);
    cache.set(value, true, 1);
    assert.equal(cache.get(value, 2), true);
  }
  // Check the actual keys retained after the request, including across restarts.
  const keys = [...limits["hits"].keys(), ...second["hits"].keys(), ...cache["items"].keys()];
  assert.equal(new Set(keys).size, identifiers.length * 3);
  for (const key of keys) {
    assert.match(key, /^[a-zA-Z0-9_-]{43}$/);
    for (const value of identifiers) assert.ok(!key.includes(value));
  }
});

test("relay drops expired keys without another request and retains recently refreshed ones", () => {
  const limits = new RateLimit(4, 1000);
  const cache = new Remembered<true>(1000);
  for (const [key, at] of [["idle", 20], ["current", 20], ["current", 500]] as const) {
    limits.allow(key, at);
    cache.set(key, true, at);
  }
  for (const store of [limits, cache]) {
    store.sweep(1020);
    assert.equal(store.size, 1);
    store.sweep(1500);
    assert.equal(store.size, 0);
  }
});

test("Remembered: kept for a while, the oldest dropped past its size", () => {
  const r = new Remembered<number>(1000, 2);
  r.set("a", 1, 0);
  r.set("b", 2, 10);
  r.set("c", 3, 20);
  assert.equal(r.get("a", 30), undefined, "the oldest went");
  assert.equal(r.get("b", 30), 2);
  assert.equal(r.get("c", 1020), undefined, "past its keep");
});

test("relay: made-up tokens can't use up a real phone's pushes, and a refused token isn't sent again", async () => {
  const sent: string[] = [];
  const apple: Transport = async (req) => (sent.push(req.token), req.token === TOKEN ? { status: 200 } : { status: 400, reason: "BadDeviceToken" });
  const server = createRelay({ transport: apple, overall: 2, perCaller: 100 });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const push = (token: string) => relaySend(base, { environment: "production", type: "alert", priority: "10", token, payload: PAYLOAD });
  try {
    assert.equal((await push(TOKEN)).status, 200, "the real phone's first push, while the relay is quiet");
    // A flood of made-up tokens: the first are tried once, then the shared budget is spent.
    const junk = ["a1", "b2", "c3"].map((x) => x.repeat(32));
    for (const t of junk) await push(t);
    assert.match((await push("d4".repeat(32))).reason ?? "", /relay 429/);
    // The phone Apple took before still gets through.
    assert.equal((await push(TOKEN)).status, 200);
    // A token Apple refused is answered from memory, not sent again.
    const before = sent.length;
    assert.deepEqual(await push(junk[0]!), { status: 400, reason: "BadDeviceToken" });
    assert.equal(sent.length, before);
  } finally {
    server.close();
  }
});

test("PUSH_RELAY: unset is the public relay, off is none, and a test never gets the real one", async () => {
  const { pushRelayFrom, PUBLIC_PUSH_RELAY, config } = await import("../src/config.js");
  assert.equal(pushRelayFrom(undefined, false), PUBLIC_PUSH_RELAY);
  assert.equal(pushRelayFrom("  ", false), PUBLIC_PUSH_RELAY);
  for (const off of ["off", "OFF", "none", "0", "false", "no"]) assert.equal(pushRelayFrom(off, false), "");
  assert.equal(pushRelayFrom(" https://relay.example ", false), "https://relay.example");
  assert.equal(pushRelayFrom(undefined, true), "");
  assert.equal(pushRelayFrom("https://relay.example", true), "https://relay.example");
  // This run is under `node --test`: whatever else is set, not the real relay.
  assert.notEqual(config.pushRelay, PUBLIC_PUSH_RELAY);
});
