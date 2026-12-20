// `vm setup` and `vm doctor`: put the daemon on someone's Mac.
// Setup writes .env from the example, installs the LaunchAgent, waits for
// the daemon to answer, fronts it with Tailscale Serve when Tailscale is
// there, and prints a pairing code with the address to type on the phone.
// Doctor checks each thing the phone needs and says what to do about the
// ones that are missing. Both are run by hand; nothing here is automatic.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { newPairingCode } from "./auth.js";
import { ensureTls, lanAddress, localHostName, pairingLink, printQr } from "./lan.js";
import { ffmpegAvailable } from "./video.js";
import { ACP_AGENTS, adapterCommand, antigravityBin, CODEX_ACP, codexSignedIn, refreshOffer } from "./codex.js";
import { helper as liveHelper } from "./live.js";
import { createInterface } from "node:readline/promises";
import { cliName, config, daemonRoot, defaultDataDir, envFile as configEnvFile, expandHome, packageVersion, toolPath } from "./config.js";
import type { Store } from "./db.js";

/** The name on npm. The command it installs is `vibemachine`. */
export const PACKAGE = "vibemachine-daemon";

export interface Check {
  ok: boolean;
  /** What was checked, in a few words. */
  what: string;
  /** What was found. */
  found: string;
  /** What to do when it isn't ok. */
  fix?: string;
  /** A missing optional part: a warning, not a failure. */
  optional?: boolean;
}

/**
 * A LaunchAgent plist that runs the daemon from `dir`, logging under `logDir`. It starts the
 * package's own launcher (`bin/vibemachine daemon`), which finds a new enough Node at every start,
 * so no Node path is pinned here to vanish when a version manager upgrades Node.
 */
export function renderPlist(label: string, dir: string, logDir: string, home: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${esc(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${["/bin/sh", path.join(dir, "bin", "vibemachine"), "daemon"].map((a) => `\t\t<string>${esc(a)}</string>`).join("\n")}
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${esc(dir)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
\t\t<key>HOME</key>
\t\t<string>${esc(home)}</string>
\t\t<key>PATH</key>
\t\t<string>${esc(home)}/.local/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Applications/Tailscale.app/Contents/MacOS:/usr/bin:/bin:/usr/sbin:/sbin</string>
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ThrottleInterval</key>
\t<integer>10</integer>
\t<!-- Not Background: Claude, builds and tests run as this daemon's children and would be throttled with it. -->
\t<key>ProcessType</key>
\t<string>Standard</string>
\t<key>StandardOutPath</key>
\t<string>${esc(path.join(logDir, "daemon.out.log"))}</string>
\t<key>StandardErrorPath</key>
\t<string>${esc(path.join(logDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

/** Node 24 brought node:sqlite out from behind a flag; the daemon needs it. */
export function nodeCheck(version: string = process.version): Check {
  const major = Number(version.replace(/^v/, "").split(".")[0]);
  return { ok: major >= 24, what: "Node", found: version, fix: "install Node 24 or newer (brew install node)" };
}

function run(cmd: string, args: string[], timeoutMs = 15_000): { ok: boolean; out: string; stdout: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, env: { ...process.env, PATH: toolPath } });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(), stdout: (r.stdout ?? "").trim() };
}

function which(cmd: string): string | null {
  const r = run("/usr/bin/which", [cmd]);
  return r.ok && r.out ? r.out.split("\n")[0]! : null;
}

/** Whether Codex is signed in and its ACP adapter (CODEX_ACP_BIN, local codex-acp, or npx) is runnable on toolPath. */
export function codexCheck(signedIn = codexSignedIn(), adapter = adapterCommand(), hasCommand: (cmd: string) => boolean = (c) => (path.isAbsolute(c) ? fs.existsSync(c) : which(c) !== null)): Check {
  if (!signedIn) return { ok: true, what: "Codex", found: "not signed in (optional: install Codex and run codex login to offer it on the phone)" };
  if (!hasCommand(adapter.command)) {
    return {
      ok: false,
      optional: true,
      what: "Codex",
      found: `signed in, but its adapter runner (${adapter.command}) wasn't found on the daemon's PATH`,
      fix: `install npm/npx on the Mac's PATH (with Node 24+), or install ${CODEX_ACP} and set CODEX_ACP_BIN in .env`,
    };
  }
  const how = adapter.command === "npx" ? `via npx (${CODEX_ACP})` : adapter.command;
  return { ok: true, what: "Codex", found: `signed in (${how}): the phone can start Codex sessions` };
}

/** What `claude auth status --json` says, if the CLI is there and signed in. */
export function claudeCheck(): Check {
  const bin = config.claudeBin;
  const exists = path.isAbsolute(bin) ? fs.existsSync(bin) : which(bin) !== null;
  if (!exists) return { ok: false, what: "Claude Code", found: `not found (${bin})`, fix: "install Claude Code (https://code.claude.com), or set CLAUDE_BIN in .env" };
  const version = run(bin, ["--version"]);
  const status = run(bin, ["auth", "status", "--json"]);
  interface AuthStatus {
    loggedIn?: boolean;
    authMethod?: string;
    subscriptionType?: string;
  }
  let parsed: AuthStatus | null = null;
  try {
    parsed = JSON.parse(status.out.slice(status.out.indexOf("{"))) as AuthStatus;
  } catch {
    parsed = null;
  }
  const v = version.ok ? version.out.split("\n")[0] : "version unknown";
  if (!parsed) return { ok: false, what: "Claude Code", found: `${v}; sign-in status unknown`, fix: "run `claude` once in a terminal and sign in" };
  if (!parsed.loggedIn) return { ok: false, what: "Claude Code", found: `${v}; not signed in`, fix: "run `claude` once in a terminal and sign in with your own account" };
  const how = parsed.authMethod === "claude.ai" ? `claude.ai${parsed.subscriptionType ? ` (${parsed.subscriptionType})` : ""}` : (parsed.authMethod ?? "signed in");
  return { ok: true, what: "Claude Code", found: `${v}; signed in via ${how}` };
}

export interface TailscaleInfo {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  /** Serve already fronts the daemon's port with HTTPS. */
  serving: boolean;
  /** iPhones (and iPads) on the tailnet; absent when Tailscale didn't say. */
  iosPeers?: number;
}

export function tailscale(): TailscaleInfo {
  const bin = which("tailscale") ?? (fs.existsSync("/Applications/Tailscale.app/Contents/MacOS/Tailscale") ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : null);
  if (!bin) return { installed: false, running: false, dnsName: null, serving: false };
  const status = run(bin, ["status", "--json"]);
  let dnsName: string | null = null;
  let running = false;
  let iosPeers: number | undefined;
  try {
    const j = JSON.parse(status.out) as { BackendState?: string; Self?: { DNSName?: string }; Peer?: Record<string, { OS?: string }> | null };
    running = j.BackendState === "Running";
    dnsName = j.Self?.DNSName?.replace(/\.$/, "") ?? null;
    if (running) iosPeers = Object.values(j.Peer ?? {}).filter((peer) => peer.OS === "iOS").length;
  } catch {
    /* not running, or an old client */
  }
  const serve = run(bin, ["serve", "status"]);
  const serving = serve.ok && new RegExp(`:${config.port}\\b[\\s\\S]*?proxy http://${config.host}:${config.port}`).test(serve.out);
  return { installed: true, running, dnsName, serving, ...(iosPeers === undefined ? {} : { iosPeers }) };
}

/**
 * Whether the pairing code should carry the Wi-Fi address although Tailscale serves the daemon:
 * asked for (`--wifi`), or no iPhone is on the tailnet, so a tailnet address would be a code the
 * phone can't reach while every check here is green. Only when the Wi-Fi listener is on.
 */
export function prefersWifi(ts: TailscaleInfo, lan = config.lan, asked?: boolean): boolean {
  if (!lan) return false;
  return asked ?? (ts.running && ts.serving && ts.iosPeers === 0);
}

/** The address the phone uses: the tailnet HTTPS name when Serve fronts the port (it works at home
 *  and away), else the Wi-Fi listener when it's on, else loopback (this Mac only: the simulator). */
export function serverAddress(ts: TailscaleInfo, lan = config.lan, wifi = false): string {
  if (wifi && lan) return lanAddress();
  if (ts.running && ts.dnsName && ts.serving) return `https://${ts.dnsName}:${config.port}`;
  if (lan) return lanAddress();
  return `http://${config.host}:${config.port}`;
}

/** Where the phone should pair, and the certificate to pin when that's the Wi-Fi listener. */
export function pairingTarget(lan = config.lan, ts: TailscaleInfo = tailscale(), wifi?: boolean): { address: string; fingerprint?: string; note?: string } {
  const overWifi = prefersWifi(ts, lan, wifi);
  const address = serverAddress(ts, lan, overWifi);
  const tailnet = ts.running && ts.serving && !overWifi;
  const note = wifi && !lan
    ? `The Wi-Fi side is off: run \`${cliName} setup --wifi\` first. This code is for your tailnet.`
    : overWifi && ts.serving
      ? `This code works on your Wi-Fi${wifi ? "" : " (no iPhone is on your tailnet)"}. For one that also works away from home, put Tailscale on the iPhone and run \`${cliName} pair\`.`
      : tailnet
        ? `This code is for your tailnet: the iPhone needs Tailscale too. No Tailscale on the phone? Run \`${cliName} setup --wifi\`.`
        : undefined;
  return { address, ...(address.startsWith("https://") && address === lanAddress() ? { fingerprint: ensureTls().fingerprint } : {}), ...(note ? { note } : {}) };
}

/** A fresh pairing code, printed with the address and as a QR code the phone's Camera opens in the app. */
export async function printPairing(store: Store, target: { address: string; fingerprint?: string; note?: string }): Promise<void> {
  const code = newPairingCode();
  store.createPairingCode(code, new Date(Date.now() + config.pairingMinutes * 60_000));
  const link = pairingLink(target.address, code, target.fingerprint);
  console.log("");
  console.log("Scan this with the iPhone's Camera, or with Scan on Vibe Machine's pairing screen:");
  await printQr(link);
  if (target.fingerprint) {
    // On the Wi-Fi only the scan works: the phone takes this Mac's certificate from the QR code, and a
    // typed address and code have none, so they aren't offered (audit S12).
    console.log(`  Valid ${config.pairingMinutes} minutes; \`vibemachine pair\` prints another. On the Wi-Fi the code has to be scanned:`);
    console.log(`  it carries this Mac's certificate (${target.fingerprint.slice(0, 16)}…), which the phone pins.`);
  } else {
    console.log(`  Server:        ${target.address}`);
    console.log(`  Pairing code:  ${code}  (valid ${config.pairingMinutes} minutes; \`vibemachine pair\` prints another)`);
  }
  if (target.note) console.log(`  ${target.note}`);
  if (target.address.startsWith("http://127.")) console.log("  The phone can't reach 127.0.0.1: run `vibemachine setup --lan`, or install Tailscale on both and run `vibemachine setup` again.");
}

/** Sets KEY=value in an env file, replacing a line (commented or not) that sets it. */
export function setEnvLine(text: string, key: string, value: string): string {
  const line = `${key}=${value}`;
  const re = new RegExp(`^#?\\s*${key}=.*$`, "m");
  return re.test(text) ? text.replace(re, line) : `${text.replace(/\n*$/, "\n")}${line}\n`;
}

/** Does the Wi-Fi listener answer at `host`, and with which certificate (SHA-256, lowercase hex)? */
function lanProbe(host: string): Promise<{ answers: boolean; fingerprint?: string }> {
  return new Promise((resolve) => {
    const req = https.get({ host, port: config.lanPort, path: "/health", rejectUnauthorized: false, timeout: 3000 }, (res) => {
      const cert = (res.socket as import("node:tls").TLSSocket).getPeerCertificate?.();
      const fingerprint = cert?.fingerprint256?.replace(/:/g, "").toLowerCase();
      res.resume();
      resolve({ answers: res.statusCode === 200, ...(fingerprint ? { fingerprint } : {}) });
    });
    req.on("error", () => resolve({ answers: false }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ answers: false });
    });
  });
}

/** This Mac's own addresses on a local network (IPv4, on a real interface: not loopback, a tailnet or a tunnel). */
export function lanAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (!/^(en|bridge)\d/.test(name)) continue;
    for (const a of list ?? []) {
      const [first = 0, second = 0] = a.address.split(".").map(Number);
      const tailnet = first === 100 && second >= 64 && second <= 127;
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.") && !tailnet) out.push(a.address);
    }
  }
  return out;
}

/** macOS's firewall, as far as it concerns the program that listens: off, letting it in, or blocking it. */
function firewallFor(program: string): WifiProbe["firewall"] {
  const tool = "/usr/libexec/ApplicationFirewall/socketfilterfw";
  const state = run(tool, ["--getglobalstate"]);
  if (!state.ok) return "unknown";
  if (/disabled|State = 0/i.test(state.out)) return "off";
  const app = run(tool, ["--getappblocked", program]);
  if (!app.ok) return "unknown";
  return /blocked/i.test(app.out) ? "blocked" : /permitted/i.test(app.out) ? "allowed" : "unknown";
}

/** What was found about the Wi-Fi side, for `wifiCheck` to judge. */
export interface WifiProbe {
  /** The Bonjour name the pairing code carries, e.g. Sams-MacBook.local. */
  name: string;
  nameAnswers: boolean;
  /** Whether what answered showed this Mac's own certificate; null when nothing answered. */
  ownCertificate: boolean | null;
  /** This Mac's addresses on the local network, and whether the listener answers on each. */
  addresses: { address: string; answers: boolean }[];
  firewall: "off" | "allowed" | "blocked" | "unknown";
  /** The program the firewall would be asked about. */
  program: string;
}

/**
 * The Wi-Fi check, from what was probed: the address the phone will use (the Mac's Bonjour name and
 * its address on the network), not 127.0.0.1, which answered behind a blocking firewall and under a
 * name nothing resolves. A Mac reaching itself still can't prove a phone can, and the line says so.
 */
export function wifiCheck(p: WifiProbe, port = config.lanPort): Check {
  const what = "Wi-Fi";
  const restart = `restart the daemon (\`${cliName} restart\`), then \`${cliName} doctor\` again`;
  if (p.addresses.length === 0) return { ok: false, what, found: "this Mac has no address on a local network", fix: "join the Wi-Fi the phone is on (or plug in Ethernet on the same network)" };
  const reached = p.addresses.filter((a) => a.answers).map((a) => a.address);
  if (!p.nameAnswers && reached.length === 0) return { ok: false, what, found: `nothing answers on port ${port} at ${p.name} or ${p.addresses.map((a) => a.address).join(", ")}`, fix: restart };
  if (p.ownCertificate === false) return { ok: false, what, found: `something else answers on port ${port}: its certificate isn't this Mac's`, fix: `stop the other program on port ${port}, or set another LAN_PORT in .env, then ${restart}` };
  if (p.firewall === "blocked") return { ok: false, what, found: `the Mac's firewall blocks incoming connections to ${p.program}: the phone can't get in`, fix: "System Settings, Network, Firewall, Options: allow incoming connections for it" };
  if (!p.nameAnswers) return { ok: false, what, found: `${p.name} (the name the pairing code carries) doesn't lead to this Mac, though ${reached.join(", ")} answers`, fix: `check the Local hostname under System Settings, General, Sharing, then run \`${cliName} pair\` for a fresh code` };
  if (reached.length === 0) return { ok: false, what, found: `${p.name} answers, but not this Mac's address ${p.addresses.map((a) => a.address).join(", ")}`, fix: restart };
  const caveat = p.firewall === "unknown" ? "; macOS may ask to allow it the first time the phone connects" : "";
  return { ok: true, what, found: `answering at https://${p.name}:${port} (${reached.join(", ")})${caveat}. Checked from this Mac: a guest network that keeps devices apart can still shut the phone out` };
}

async function probeWifi(): Promise<WifiProbe> {
  const name = localHostName();
  const byName = await lanProbe(name);
  const addresses = await Promise.all(lanAddresses().map(async (address) => ({ address, answers: (await lanProbe(address)).answers })));
  let own: string | null = null;
  try {
    own = ensureTls().fingerprint;
  } catch {
    /* no certificate yet */
  }
  let program = process.execPath;
  try {
    program = fs.realpathSync(program);
  } catch {
    /* keep the path as given */
  }
  return { name, nameAnswers: byName.answers, ownCertificate: byName.fingerprint && own ? byName.fingerprint === own : null, addresses, firewall: firewallFor(program), program };
}

/** Does the push relay answer, with a key? */
async function relayHealth(relay: string): Promise<boolean> {
  if (!relay) return false;
  try {
    const res = await fetch(relay.replace(/\/+$/, "") + "/health", { signal: AbortSignal.timeout(5000) });
    const j = (await res.json()) as { ok?: boolean; apns?: boolean };
    return res.ok && j.ok === true && j.apns === true;
  } catch {
    return false;
  }
}

async function health(): Promise<{ ok: boolean; version?: string }> {
  try {
    const res = await fetch(`http://${config.host}:${config.port}/health`, { signal: AbortSignal.timeout(3000) });
    const j = (await res.json()) as { ok?: boolean; version?: string };
    return { ok: res.ok && j.ok === true, ...(j.version ? { version: j.version } : {}) };
  } catch {
    return { ok: false };
  }
}

/** The LaunchAgent label: whatever vibemachine agent is already installed (an older install may carry another prefix), else the plain one. */
export function launchdLabel(): string {
  if (process.env.LAUNCHD_LABEL?.trim()) return process.env.LAUNCHD_LABEL.trim();
  const dir = path.join(os.homedir(), "Library", "LaunchAgents");
  try {
    const found = fs.readdirSync(dir).find((f) => /vibemachine\.daemon\.plist$/.test(f));
    if (found) return found.replace(/\.plist$/, "");
  } catch {
    /* no LaunchAgents folder yet */
  }
  return "com.vibemachine.daemon";
}

function launchdState(label: string): string | null {
  const r = run("/bin/launchctl", ["print", `gui/${process.getuid?.() ?? 501}/${label}`]);
  if (!r.ok) return null;
  return r.out.match(/^\s*state = (\w+)/m)?.[1] ?? "loaded";
}

function gitRepos(dir: string): number {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, ".git"))).length;
  } catch {
    return -1;
  }
}

/** Every check the phone's first run depends on. */
export async function doctor(store: Store): Promise<Check[]> {
  // Any one agent is enough: Claude Code, Codex or Gemini. None of them is required of itself.
  const claude = claudeCheck();
  const codex = codexCheck();
  // Antigravity's sign-in is in the Keychain: asking it to open a conversation is how it is known.
  if (antigravityBin()) await refreshOffer(true, "antigravity");
  const ready = [claude.ok ? "Claude Code" : null, codexSignedIn() && codex.ok ? "Codex" : null, ACP_AGENTS.antigravity.signedIn() ? "Gemini" : null].filter((a): a is string => a !== null);
  const checks: Check[] = [
    nodeCheck(),
    {
      ok: ready.length > 0,
      what: "An agent",
      found: ready.length > 0 ? `${ready.join(", ")} ready` : "none is installed and signed in",
      fix: "the phone needs at least one coding agent on this Mac, signed in with your own account: Claude Code (run claude), Codex (codex login) or Gemini (Google's Antigravity CLI: agy acp --login)",
    },
    // With another agent ready, Claude Code's absence is no fault; installed but signed out is worth a word.
    claude.ok || ready.length === 0 ? { ...claude, optional: true } : /not found/.test(claude.found) ? { ok: true, what: "Claude Code", found: "not installed (optional: another agent is ready)" } : { ...claude, optional: true },
  ];
  checks.push({ ok: fs.existsSync(configEnvFile), what: ".env", found: fs.existsSync(configEnvFile) ? configEnvFile : "missing", fix: "run `vibemachine setup` (it copies .env.example)" });
  const h = await health();
  const label = launchdLabel();
  const state = launchdState(label);
  checks.push({
    ok: h.ok,
    what: "Daemon",
    found: h.ok ? `answering on ${config.host}:${config.port}${h.version ? ` (v${h.version})` : ""}` : `not answering on ${config.host}:${config.port}; LaunchAgent ${label} ${state ?? "not installed"}`,
    fix: state ? `see the logs under ${path.join(config.dataDir, "logs")}` : "run `vibemachine setup` to install the LaunchAgent",
  });
  const ts = tailscale();
  // Serving the tailnet with no iPhone on it and no Wi-Fi side: every other line is green and the phone can't get in.
  const noPhoneOnTailnet = ts.running && ts.serving && ts.iosPeers === 0;
  checks.push({
    ok: ts.installed && ts.running && ts.serving && !(noPhoneOnTailnet && !config.lan),
    optional: !(noPhoneOnTailnet && !config.lan),
    what: "Tailscale",
    found: !ts.installed ? "not installed" : !ts.running ? "installed, not connected" : ts.serving ? `serving ${serverAddress(ts)}${noPhoneOnTailnet ? ", but no iPhone is on your tailnet" : ""}` : `connected as ${ts.dnsName ?? "?"}, not serving the daemon`,
    fix: !ts.installed ? "install Tailscale on the Mac and the phone to reach the daemon away from home (https://tailscale.com)" : !ts.running ? "open Tailscale and sign in" : ts.serving ? `put Tailscale on the iPhone and sign in to the same account, or run \`${cliName} setup --wifi\` to pair over the Wi-Fi` : `run \`tailscale serve --bg --https=${config.port} http://${config.host}:${config.port}\` (or \`vibemachine setup\`)`,
  });
  if (config.lan) {
    checks.push(wifiCheck(await probeWifi()));
  } else if (!(ts.installed && ts.running && ts.serving)) {
    checks.push({ ok: false, what: "Wi-Fi", found: "off, and no Tailscale: the phone has no way in", fix: "run `vibemachine setup --lan` to serve the phone on this Wi-Fi" });
  }
  const repos = gitRepos(config.projectsDir);
  checks.push({ ok: repos > 0, what: "Projects", found: repos < 0 ? `${config.projectsDir} does not exist` : `${repos} git repos under ${config.projectsDir}`, fix: `run \`${cliName} setup --projects <folder>\` with the folder your repos sit directly inside` });
  const phones = store.listDevices().filter((d) => !d.id.startsWith("cli-"));
  checks.push({ ok: phones.length > 0, optional: true, what: "Paired phones", found: phones.length > 0 ? phones.map((d) => d.name).join(", ") : "none yet", fix: "run `vibemachine pair` and scan the code with the app" });
  const apns = !!(config.apns.keyId && config.apns.teamId && config.apns.keyPath);
  const relay = apns ? null : await relayHealth(config.pushRelay);
  checks.push({
    ok: apns || relay === true,
    optional: true,
    what: "Pushes",
    found: apns ? `APNs key ${config.apns.keyId}` : !config.pushRelay ? "off (no APNs key, and PUSH_RELAY is off)" : relay ? `through the relay at ${config.pushRelay}` : `the relay at ${config.pushRelay} isn't answering`,
    fix: config.pushRelay
      ? "permission prompts, turn ends and the Live Activity reach the phone only while the app is open, until the relay answers again"
      : "permission prompts, turn ends and the Live Activity reach the phone only while the app is open. Take PUSH_RELAY=off out of the .env to send them through the Vibe Machine push relay",
  });
  const simctl = run("/usr/bin/xcrun", ["simctl", "help"], 10_000).ok;
  checks.push({ ok: simctl, optional: true, what: "Xcode", found: simctl ? "simctl available" : "no simctl", fix: "previews of iOS apps need Xcode and a booted simulator; web previews work without it" });
  if (simctl) {
    // The preview's Live page: two small helpers compiled on this Mac at first use (live.ts). Built
    // here so a Mac that can't make them hears why from the doctor, not from a blank page on the phone.
    const [picture, hands] = await Promise.all([liveHelper("vm-live"), liveHelper("vm-touch")]);
    checks.push({
      ok: picture !== null && hands !== null,
      optional: true,
      what: "Live simulator",
      found: picture && hands ? "its picture and touch helpers build" : picture ? "the picture builds; the touch helper doesn't" : "its helpers don't build",
      fix: "the preview's Live page (the simulator's screen on the phone, taking touches) needs Xcode's command line tools and the iOS simulator SDK: xcode-select --install, or open Xcode once. The preview keeps its stills without it",
    });
  }
  // Another agent, if it is set up: nothing is wrong when it isn't.
  checks.push(codex);
  checks.push({ ok: true, what: "Gemini", found: ACP_AGENTS.antigravity.signedIn() ? "signed in: the phone can start Gemini sessions" : antigravityBin() ? "Antigravity installed, not signed in (optional: agy acp --login to offer Gemini on the phone)" : "not installed (optional: Google's Antigravity CLI, then agy acp --login, to offer Gemini on the phone)" });
  const ffmpeg = ffmpegAvailable();
  checks.push({ ok: ffmpeg, optional: true, what: "ffmpeg", found: ffmpeg ? "found" : "not found", fix: "videos sent from the phone reach Claude as sheets of their frames with ffmpeg (brew install ffmpeg); without it they go by their path only" });
  return checks;
}

export function printChecks(checks: Check[]): boolean {
  let failed = false;
  for (const c of checks) {
    const mark = c.ok ? "✓" : c.optional ? "–" : "✗";
    console.log(`${mark} ${c.what.padEnd(14)} ${c.found}`);
    if (!c.ok && c.fix) console.log(`  ${c.optional ? "note" : "fix"}: ${c.fix}`);
    if (!c.ok && !c.optional) failed = true;
  }
  return !failed;
}

export interface SetupOptions {
  /** Print what would happen; change nothing. */
  dryRun: boolean;
  /** Front the daemon with Tailscale Serve when Tailscale is connected. */
  tailscale: boolean;
  /** Serve on the Wi-Fi: true, false, or undefined to decide (on when Tailscale isn't serving). */
  lan?: boolean;
  /** `--wifi`: the phone has no Tailscale, so serve the Wi-Fi as well and put its address in the code. */
  wifi?: boolean;
  /** `--projects <folder>`: where the repos live, kept as PROJECTS_DIR. */
  projects?: string;
  /** `--replace`: take over a LaunchAgent that runs the daemon from another copy (a clone, another prefix). */
  replace?: boolean;
}

/** The folder an installed LaunchAgent runs the daemon from (its WorkingDirectory), or null. */
export function plistDaemonRoot(plist: string): string | null {
  const m = plist.match(/<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/);
  return m?.[1] !== undefined ? m[1].replace(/&lt;/g, "<").replace(/&amp;/g, "&") : null;
}

/**
 * Another copy of the daemon this Mac's LaunchAgent already runs, still on disk: `setup` from this
 * copy would stop it, point the agent here and lay a fresh .env over the one it reads (the author,
 * 2026-11-18: the npm package's setup took over the clone's install). Null when the agent is this
 * copy's, or there is none, or the copy it ran is gone.
 */
export function otherInstall(plist: string | null, root = daemonRoot): string | null {
  if (!plist) return null;
  const theirs = plistDaemonRoot(plist);
  if (!theirs || !fs.existsSync(theirs)) return null;
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(theirs) === real(root) ? null : theirs;
}

/** Whether launchd has the agent loaded at all. */
function agentLoaded(uid: number, label: string): boolean {
  return spawnSync("/bin/launchctl", ["print", `gui/${uid}/${label}`], { stdio: "ignore" }).status === 0;
}

/**
 * (Re)load the agent from its plist. `bootout` returns before launchd has let go of the old one, and a
 * `bootstrap` straight after fails with "5: Input/output error" (what left the author's daemon down,
 * 2026-11-18), so it waits for the old one to be gone, and tries the bootstrap a few times.
 */
export async function loadAgent(uid: number, label: string, plistPath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
  for (let i = 0; i < 40 && agentLoaded(uid, label); i++) await sleep(250);
  spawnSync("/bin/launchctl", ["enable", `gui/${uid}/${label}`], { stdio: "ignore" });
  let error = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(1000);
    const boot = spawnSync("/bin/launchctl", ["bootstrap", `gui/${uid}`, plistPath], { encoding: "utf8" });
    if (boot.status === 0) return { ok: true };
    error = (boot.stderr || boot.stdout).trim().split("\n")[0] ?? `exit ${boot.status}`;
  }
  return { ok: false, error };
}

/**
 * The folder the phone lists repos from. Given on the command line it is taken as said; otherwise,
 * when the one in use holds no git repo and someone is at the terminal, they are asked. Null leaves
 * things as they are. A new user whose repos weren't in ~/dev used to reach the phone, tap +, and
 * find nothing, with only "set PROJECTS_DIR in .env" to go on.
 */
export async function projectsFolder(opts: { projects?: string; dryRun?: boolean }, current: string, ask: ((question: string) => Promise<string>) | null): Promise<string | null> {
  let wanted = opts.projects?.trim() ?? "";
  if (!wanted && ask && !opts.dryRun && gitRepos(current) <= 0) {
    wanted = (await ask(`No git repos directly inside ${current}. Which folder holds your projects? (Return to leave it) `)).trim();
  }
  if (!wanted) return null;
  const folder = path.resolve(expandHome(wanted));
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error(`${folder} isn't a folder`);
  return folder === path.resolve(current) ? null : folder;
}

/** Install the daemon on this Mac and print how to pair the phone. */
export async function setup(store: Store, opts: SetupOptions): Promise<void> {
  const say = (s: string) => console.log(s);
  const label = launchdLabel();
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  const previousPlist = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, "utf8") : null;
  // Another copy already runs here: leave it be, before anything is copied or written, unless asked.
  const other = otherInstall(previousPlist);
  if (other && !opts.replace) {
    throw new Error(
      `Vibe Machine is already set up on this Mac, running from ${other}. Nothing was changed.\n` +
        `  For a pairing code: ${path.join(other, "bin", "vibemachine")} pair\n` +
        `  To run this copy (${daemonRoot}) instead: ${cliName} setup --replace`,
    );
  }
  // A clone keeps its .env beside package.json; an installed package keeps it in the data folder,
  // which `npm install -g` doesn't replace on an update.
  const envFile = configEnvFile;
  if (!fs.existsSync(envFile)) {
    say(`${opts.dryRun ? "would copy" : "copying"} .env.example → ${envFile}`);
    if (!opts.dryRun) {
      fs.mkdirSync(path.dirname(envFile), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(daemonRoot, ".env.example"), envFile);
      fs.chmodSync(envFile, 0o600);
    }
  }
  const nodeOk = nodeCheck();
  if (!nodeOk.ok) throw new Error(`${nodeOk.found}: ${nodeOk.fix}`);

  // Where the repos are, before the daemon is (re)started, so it starts knowing.
  const terminal = process.stdin.isTTY && process.stdout.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    const folder = await projectsFolder(opts, config.projectsDir, terminal ? (q) => terminal.question(q) : null);
    if (folder) {
      const found = gitRepos(folder);
      say(`${opts.dryRun ? "would set" : "setting"} PROJECTS_DIR=${folder} in .env (${found > 0 ? `${found} git repos there` : "no git repos directly inside it yet"})`);
      if (!opts.dryRun) {
        fs.writeFileSync(envFile, setEnvLine(fs.readFileSync(envFile, "utf8"), "PROJECTS_DIR", folder));
        // This run's own checks, further down, should look where the daemon will.
        config.projectsDir = folder;
      }
    }
  } finally {
    terminal?.close();
  }

  // Tailscale Serve first (it can front a port nothing listens on yet), so what follows knows
  // whether it took: a failed Serve used to leave a pairing code for 127.0.0.1.
  if (opts.wifi && opts.lan === false) throw new Error(`--wifi needs the Wi-Fi side: leave out --no-lan`);
  const before = tailscale();
  let serveFailed = false;
  if (opts.tailscale && before.installed && before.running && !before.serving) {
    say(`${opts.dryRun ? "would run" : "running"} tailscale serve --bg --https=${config.port} http://${config.host}:${config.port}`);
    if (!opts.dryRun) {
      const r = run("tailscale", ["serve", "--bg", `--https=${config.port}`, `http://${config.host}:${config.port}`], 30_000);
      if (!r.ok) {
        serveFailed = true;
        say(`  tailscale serve failed: ${r.out.split("\n")[0]}\n  (HTTPS certificates must be enabled for your tailnet: https://tailscale.com/kb/1153/enabling-https)\n  Carrying on with the Wi-Fi instead.`);
      }
    }
  }
  const served = opts.dryRun ? { ...before, serving: before.serving || (opts.tailscale && before.installed && before.running) } : serveFailed ? before : tailscale();
  // The Wi-Fi listener: asked for, or needed because Tailscale isn't there to carry the phone: not
  // serving, or serving a tailnet with no iPhone on it.
  const lan = opts.lan ?? (config.lan || opts.wifi === true || !served.serving || served.iosPeers === 0);
  if (lan !== config.lan) {
    // Turned on by itself, it says why and how to undo it: the listener answers on every network this
    // Mac joins, a café's too (signed requests only, but more to reach), audit 11.12.
    const why = opts.lan !== undefined || opts.wifi === true ? "" : !served.serving ? ", since Tailscale isn't serving" : served.iosPeers === 0 ? ", since no iPhone is on your tailnet yet" : "";
    say(`${opts.dryRun ? "would set" : "setting"} LAN=${lan ? 1 : 0} in .env (${lan ? `the phone reaches this Mac on the Wi-Fi${why}; it listens on any network this Mac joins. Once the phone is on Tailscale, ${cliName} setup --no-lan turns it off` : "Wi-Fi listener off"})`);
    if (!opts.dryRun) {
      fs.writeFileSync(envFile, setEnvLine(fs.readFileSync(envFile, "utf8"), "LAN", lan ? "1" : "0"));
      // This run's closing checks should test the Wi-Fi side the daemon is about to serve.
      config.lan = lan;
    }
  }
  if (lan && !opts.dryRun) ensureTls();

  const logDir = path.join(config.dataDir, "logs");
  const plist = renderPlist(label, daemonRoot, logDir, os.homedir());
  say(`${opts.dryRun ? "would write" : "writing"} ${plistPath} (label ${label}, through ${path.join(daemonRoot, "bin", "vibemachine")})`);
  if (opts.dryRun) say(plist);
  else {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(plistPath, plist, { mode: 0o644 });
    execFileSync("/usr/bin/plutil", ["-lint", plistPath], { stdio: "ignore" });
    const uid = process.getuid?.() ?? 501;
    const loaded = await loadAgent(uid, label, plistPath);
    if (!loaded.ok) {
      // Never leave the Mac with no daemon: the agent that was there goes back and starts again.
      if (previousPlist !== null) {
        fs.writeFileSync(plistPath, previousPlist, { mode: 0o644 });
        const back = await loadAgent(uid, label, plistPath);
        throw new Error(`launchctl couldn't start the new daemon (${loaded.error}). ${back.ok ? "The one that was running before is back." : `Putting the one before back failed too (${back.error}); run ${cliName} doctor.`}`);
      }
      fs.rmSync(plistPath, { force: true });
      throw new Error(`launchctl couldn't start the daemon (${loaded.error}). Nothing was installed; run ${cliName} setup again, or ${cliName} doctor.`);
    }
    let up = false;
    for (let i = 0; i < 20 && !up; i++) {
      await new Promise((r) => setTimeout(r, 500));
      up = (await health()).ok;
    }
    say(up ? `daemon answering on ${config.host}:${config.port}` : `daemon not answering yet; see ${path.join(logDir, "daemon.err.log")}`);
  }

  if (opts.dryRun) say(`\nwould print a pairing QR code for ${serverAddress(served, lan, prefersWifi(served, lan, opts.wifi))}`);
  else await printPairing(store, pairingTarget(lan, served, opts.wifi));
  say("");
  printChecks(await doctor(store));
}

/** How this copy was installed: a git clone (updated by pulling) or a package (updated by npm). */
export function installKind(root = daemonRoot): "clone" | "package" {
  // An installed package sits under node_modules whatever git work tree is around it (a home
  // folder kept in git): pulling there would pull someone's dotfiles.
  if (path.resolve(root).split(path.sep).includes("node_modules")) return "package";
  const r = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (r.status !== 0 || !r.stdout.trim()) return "package";
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  // The repo is this folder (the daemon's own repo) or the one just above it (the app's, with daemon/ inside).
  const top = real(r.stdout.trim());
  const here = real(root);
  return top === here || top === path.dirname(here) ? "clone" : "package";
}

/**
 * The npm prefix this copy was installed under (it sits at <prefix>/lib/node_modules/<package>),
 * or null when it sits anywhere else. `update` installs there: the first npm on the PATH can
 * belong to another Node (Homebrew's beside nvm's) and would put the new version where launchd
 * never looks.
 */
export function installPrefix(root = daemonRoot): string | null {
  let real = path.resolve(root);
  try {
    real = fs.realpathSync(real);
  } catch {
    /* keep the path as given */
  }
  const parts = real.split(path.sep);
  const n = parts.length;
  if (n < 4 || parts[n - 1] !== PACKAGE || parts[n - 2] !== "node_modules" || parts[n - 3] !== "lib") return null;
  return parts.slice(0, n - 3).join(path.sep) || path.sep;
}

/**
 * Waits until no session has been mid-turn for `quietMs` (each is a child of the daemon, and a
 * restart stops it), checking every `pollMs`; false if `maxMs` passes first.
 */
export async function waitForIdle(live: () => number, opts: { pollMs?: number; quietMs?: number; maxMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<boolean> {
  const pollMs = opts.pollMs ?? 5000;
  const quietMs = opts.quietMs ?? 30_000;
  const maxMs = opts.maxMs ?? 6 * 3600_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let quiet = 0;
  for (let waited = 0; waited <= maxMs; waited += pollMs) {
    quiet = live() > 0 ? 0 : quiet + pollMs;
    if (quiet >= quietMs) return true;
    await sleep(pollMs);
  }
  return false;
}

/** `vibemachine restart --when-idle`: restart once no turn is running; a daemon that isn't answering is restarted at once. */
export async function restartWhenIdle(live: () => number, say: (s: string) => void = (s) => console.log(s)): Promise<void> {
  if ((await health()).ok && !(await waitForIdle(live))) return say("still busy after six hours: not restarting");
  restartDaemon(say);
}

/** The LaunchAgent's plist, if `vibemachine setup` installed one. */
function installedPlist(): { label: string; plist: string } | null {
  const label = launchdLabel();
  const plist = path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
  return fs.existsSync(plist) ? { label, plist } : null;
}

/** Restart the installed daemon so it runs the code now on disk, with the settings now in .env. */
export function restartDaemon(say: (s: string) => void = (s) => console.log(s)): void {
  const agent = installedPlist();
  if (!agent) return say(`no LaunchAgent installed: run \`${cliName} setup\``);
  const uid = process.getuid?.() ?? 501;
  const r = spawnSync("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${agent.label}`], { encoding: "utf8" });
  say(r.status === 0 ? `restarted ${agent.label}` : `couldn't restart ${agent.label}: ${(r.stderr ?? "").trim()}`);
}

/** GitHub installers can reach users before the same stable release is on npm.
 * Never replace a working daemon with an older or unverified registry version. */
export function compareReleases(installed: string, registry: string): number {
  const stable = /^\d+\.\d+\.\d+$/;
  if (!stable.test(installed) || !stable.test(registry)) {
    throw new Error("Couldn't verify the stable npm release. Kept the installed daemon. Try again later.");
  }
  const current = installed.split(".").map(Number);
  const target = registry.split(".").map(Number);
  return target[0]! - current[0]! || target[1]! - current[1]! || target[2]! - current[2]!;
}

/**
 * `vibemachine update`: the newest release, then a restart. A package updates itself through npm
 * (its .env and data live in the data folder, so nothing is lost); a clone pulls, installs and
 * builds. Sessions running on the phone are stopped by the restart and resume on their next prompt.
 */
export async function update(opts: { dryRun?: boolean; now?: boolean; live?: () => number } = {}): Promise<void> {
  const say = (s: string) => console.log(s);
  const kind = installKind();
  const step = (cmd: string, args: string[], cwd = daemonRoot): void => {
    say(`${opts.dryRun ? "would run" : "running"} ${cmd} ${args.join(" ")}${cwd !== daemonRoot ? ` in ${cwd}` : ""}`);
    if (opts.dryRun) return;
    const r = spawnSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, PATH: toolPath } });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
  };
  if (kind === "package") {
    // The package is vibemachine-daemon; the command it installs is vibemachine. Asking npm about
    // the command's name got a 404, so every update reinstalled and restarted (audit D1).
    const latest = run("npm", ["view", `${PACKAGE}@latest`, "version"], 30_000);
    // npm writes upgrade notices and configuration warnings to stderr.
    // Only its complete stdout can identify the release being installed.
    const newest = latest.ok ? latest.stdout : "";
    const change = compareReleases(packageVersion, newest);
    if (change <= 0) {
      say(change === 0 ? `vibemachine ${packageVersion} is the newest`
        : `Keeping vibemachine ${packageVersion}. The latest npm release is still ${newest}.`);
      return;
    }
    say(`vibemachine ${packageVersion} → ${newest}`);
    // Into the prefix this copy runs from, with that prefix's own npm where it has one.
    const prefix = installPrefix();
    const npm = prefix && fs.existsSync(path.join(prefix, "bin", "npm")) ? path.join(prefix, "bin", "npm") : "npm";
    if (!prefix) say(`note: this copy isn't in an npm prefix (${daemonRoot}); installing with the first npm found`);
    step(npm, ["install", "-g", ...(prefix ? ["--prefix", prefix] : []), `${PACKAGE}@${newest}`, "--no-fund", "--no-audit"], os.homedir());
    if (!opts.dryRun) {
      let now: string | null = null;
      try {
        now = (JSON.parse(fs.readFileSync(path.join(daemonRoot, "package.json"), "utf8")) as { version?: string }).version ?? null;
      } catch {
        /* reported below */
      }
      if (now !== newest) throw new Error(`npm finished, but ${daemonRoot} is still ${now ?? "unreadable"}: the daemon would keep running the old version`);
    }
  } else {
    step("git", ["pull", "--ff-only"]);
    step("npm", ["install", "--no-fund", "--no-audit"]);
    step("npm", ["run", "build", "--silent"]);
  }
  if (opts.dryRun) return;
  // A restart stops every turn in flight (each is a child of the daemon): wait for a quiet moment
  // unless told otherwise. The waiting is done by a process of its own, so this one can return.
  const live = opts.now ? 0 : (opts.live?.() ?? 0);
  if (live === 0) return restartDaemon(say);
  say(`${live} ${live === 1 ? "session is" : "sessions are"} mid-turn: the new version starts by itself when ${live === 1 ? "it finishes" : "they finish"}.`);
  say(`  To switch now and stop ${live === 1 ? "it" : "them"}: ${cliName} restart`);
  spawn(path.join(daemonRoot, "bin", "vibemachine"), ["restart", "--when-idle"], { detached: true, stdio: "ignore", env: { ...process.env, PATH: toolPath } }).unref();
}

/**
 * `vibemachine uninstall`: stop the daemon and remove what setup put outside the data folder (the
 * LaunchAgent and its Tailscale Serve rule); with `--purge`, the data folder too. Says what is left.
 */
export function uninstall(opts: { purge?: boolean; dryRun?: boolean } = {}): void {
  const say = (s: string) => console.log(s);
  const act = (what: string, fn: () => void) => {
    say(`${opts.dryRun ? "would " : ""}${what}`);
    if (!opts.dryRun) fn();
  };
  const agent = installedPlist();
  if (agent) {
    const uid = process.getuid?.() ?? 501;
    act(`stop and remove the LaunchAgent ${agent.label}`, () => {
      spawnSync("/bin/launchctl", ["bootout", `gui/${uid}/${agent.label}`], { stdio: "ignore" });
      fs.rmSync(agent.plist, { force: true });
    });
  } else say("no LaunchAgent installed");
  const ts = tailscale();
  if (ts.installed && ts.serving) {
    act(`turn off tailscale serve on port ${config.port}`, () => {
      const r = run("tailscale", ["serve", `--https=${config.port}`, "off"], 30_000);
      if (!r.ok) say(`  tailscale serve off failed: ${r.out.split("\n")[0]}`);
    });
  }
  const dataDir = config.dataDir;
  if (opts.purge) {
    act(`delete ${dataDir} (sessions, captures, attachments, keys, logs)`, () => fs.rmSync(dataDir, { recursive: true, force: true }));
    if (configEnvFile !== path.join(defaultDataDir, ".env") && fs.existsSync(configEnvFile)) act(`delete ${configEnvFile}`, () => fs.rmSync(configEnvFile, { force: true }));
  } else if (fs.existsSync(dataDir)) {
    say(`\nkept ${dataDir}: the sessions and their streams, screenshots, attachments, this Mac's keys and the logs.`);
    say(`  \`${cliName} uninstall --purge\` deletes it too.`);
  }
  say(`\nThe phone's pairing ends with the daemon; in the app, Settings → Forget this Mac.`);
  if (installKind() === "package") say(`To remove the command itself: npm uninstall -g ${PACKAGE}`);
  say(`Your coding agents (Claude Code, Codex, Gemini) and their own sessions are untouched.`);
}
