// Daemon configuration: `.env` beside package.json, then the environment.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const daemonRoot = path.resolve(here, "..");

/** The command people type: `vibemachine setup`, `vibemachine pair`. A clone also has `bin/vm`. */
export const cliName = "vibemachine";
/** This package's version, from package.json: what /health reports and `vibemachine update` compares. */
export const packageVersion: string = (() => {
  try {
    return (JSON.parse(fs.readFileSync(path.join(daemonRoot, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** Where the daemon keeps its state unless DATA_DIR says otherwise. */
export const defaultDataDir = path.join(os.homedir(), "Library", "Application Support", "VibeMachine");
/** `.env`: in the data folder (survives an update of an installed package), else beside package.json (a clone). */
export const envFile = [path.join(defaultDataDir, ".env"), path.join(daemonRoot, ".env")].find((f) => fs.existsSync(f)) ?? path.join(defaultDataDir, ".env");
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

function str(name: string, fallback: string): string {
  const v = process.env[name]?.trim();
  return v ? v : fallback;
}
/** The Vibe Machine push relay (fly.toml) holds the app's APNs key and signs each push. */
export const PUBLIC_PUSH_RELAY = "https://vibemachine-relay.fly.dev";
/**
 * PUSH_RELAY as set: unset or empty is the public relay, "off" (or "none", "0", "false") is no
 * relay, anything else is another relay's address. Under `node --test` unset is no relay, so a
 * test never sends a made-up token to the real one.
 */
export function pushRelayFrom(value: string | undefined, testing = process.env.NODE_TEST_CONTEXT !== undefined): string {
  const v = value?.trim() ?? "";
  if (["off", "none", "0", "false", "no"].includes(v.toLowerCase())) return "";
  return v || (testing ? "" : PUBLIC_PUSH_RELAY);
}
function num(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== undefined ? v : fallback;
}
export function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** Where the tools we run (claude, tailscale, git) tend to live, ahead of whatever PATH the daemon got (launchd's is short). */
export const toolDirs = [
  path.join(os.homedir(), ".local", "bin"), // Claude Code's native installer
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/Applications/Tailscale.app/Contents/MacOS",
];
export const toolPath = [...toolDirs, ...(process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(":")].filter((d, i, all) => d && all.indexOf(d) === i).join(":");

/** The `claude` binary: CLAUDE_BIN, else the native install, Homebrew, a version manager's newest Node, else PATH. */
function findClaude(): string {
  const configured = process.env.CLAUDE_BIN?.trim();
  if (configured) return expandHome(configured);
  const home = os.homedir();
  const candidates = [path.join(home, ".local", "bin", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude", path.join(home, ".volta", "bin", "claude")];
  // `npm install -g` under nvm or fnm lands in that Node's bin; take the newest version that has it.
  for (const versions of [path.join(home, ".nvm", "versions", "node"), path.join(home, ".fnm", "node-versions"), path.join(home, "Library", "Application Support", "fnm", "node-versions")]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(versions);
    } catch {
      continue;
    }
    names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of names) candidates.push(path.join(versions, v, "bin", "claude"), path.join(versions, v, "installation", "bin", "claude"));
  }
  for (const p of candidates) if (fs.existsSync(p)) return p;
  for (const dir of toolPath.split(":")) if (dir && fs.existsSync(path.join(dir, "claude"))) return path.join(dir, "claude");
  return "claude";
}

export const config = {
  /** Loopback only; Tailscale Serve puts it on the tailnet with TLS. */
  host: str("HOST", "127.0.0.1"),
  port: num("PORT", 3005),
  dataDir: expandHome(str("DATA_DIR", "~/Library/Application Support/VibeMachine")),
  claudeBin: findClaude(),
  /** Empty means Claude Code's own default. */
  defaultModel: str("DEFAULT_MODEL", ""),
  /** Permission mode handed to the child; the host still answers prompts. */
  defaultPermissionMode: str("PERMISSION_MODE", "default"),
  /** Stop an idle child after this long; the next prompt resumes it. 0 keeps it forever. */
  idleMinutes: num("IDLE_MINUTES", 30),
  /** How far a signed request's timestamp may be from now. */
  authSkewSeconds: num("AUTH_SKEW_SECONDS", 300),
  /** Pairing codes expire after this long. */
  pairingMinutes: num("PAIRING_MINUTES", 10),
  /** Exact named session folders, plus a primary location for discovery and Git worktrees. */
  extraProjects: str("EXTRA_PROJECTS", "{}"),
  projectsDir: path.resolve(expandHome(str("PROJECTS_DIR", "~/dev"))),
  /** Where a session with no repo runs (a chat, a task about the Mac itself). Empty: "Mac" in DATA_DIR. */
  macDir: expandHome(str("MAC_DIR", "")),
  /** Also serve the routes over HTTPS on the Wi-Fi (lan.ts), for a phone without Tailscale. */
  lan: ["1", "true", "yes"].includes((process.env.LAN ?? "").trim().toLowerCase()),
  lanPort: num("LAN_PORT", 3006),
  /** Where pushes go without an APNs key of our own: a push relay (pushrelay.ts) that has one. "off": none. */
  pushRelay: pushRelayFrom(process.env.PUSH_RELAY),
  /** APNs, token-based. Empty: pushes go through PUSH_RELAY. */
  apns: {
    keyId: str("APNS_KEY_ID", ""),
    teamId: str("APNS_TEAM_ID", ""),
    keyPath: expandHome(str("APNS_KEY_PATH", "")),
    topic: str("APNS_TOPIC", "com.pnlazzaro.vibemachine"),
  },
};

fs.mkdirSync(config.dataDir, { recursive: true });
// The folder's name is what the phone calls it (a session's project is its folder's name).
if (!config.macDir) config.macDir = path.join(config.dataDir, "Mac");
export const dbPath = path.join(config.dataDir, "vibemachine.sqlite");
