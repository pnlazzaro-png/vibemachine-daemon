// What Claude Code on this Mac offers, for the phone's menus: its models (each with the effort
// levels it takes) and its slash commands, a project's own included. Nothing here is a list kept in
// the app or the daemon: it is the CLI's answer to the SDK handshake (`initialize`), asked of one
// short child in the project's folder that is sent no prompt, so it costs no tokens. A new model or
// a new command reaches the phone when Claude Code is updated, with no release of ours.
import { spawn } from "node:child_process";
import { config, toolPath } from "./config.js";

export interface CatalogModel {
  /** What `--model` and `set_model` take: an alias (`sonnet`, `opus[1m]`) or an id. */
  value: string;
  /** The id the alias stands for now, when the CLI says. */
  resolved: string | null;
  /** "Opus 5.5", "Sonnet 5.5": the model's name as the CLI gives it. */
  name: string;
  /** What it is good for, in the CLI's words. */
  note: string | null;
  /** An alias that follows its family's newest model (`sonnet`), as against one pinned version. */
  latest: boolean;
  /** The `--effort` levels this model takes; empty when it takes none. */
  efforts: string[];
  fast: boolean;
}

export interface CatalogCommand {
  name: string;
  description: string;
  /** What follows the name, as the CLI words it: "[on|off]", "<instruction>". */
  hint: string | null;
  /** The CLI's own, as against a project's or the user's skill. */
  builtin: boolean;
}

export interface Catalog {
  models: CatalogModel[];
  commands: CatalogCommand[];
  at: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const DESCRIPTION_MAX = 160;

/** The CLI's plumbing, and commands that open something on the Mac's own screen. */
const HIDDEN = /^(__|workflow-launch-exec$|heapdump$|design-consent$|design-revoke$)/;

/** The handshake's answer, cut to what the menus show. Anything it doesn't recognise is left out. */
export function parseCatalog(response: unknown, at: string): Catalog {
  const r = (response && typeof response === "object" ? response : {}) as { models?: unknown; commands?: unknown };
  const models: CatalogModel[] = [];
  for (const m of Array.isArray(r.models) ? r.models : []) {
    const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    const value = str(o.value);
    if (!value || models.some((x) => x.value === value)) continue;
    // The CLI has worded these two ways: the name in `displayName` and its use in `description`
    // ("Sonnet 5.5", "Most efficient for simpler tasks"), or both in the description ("Opus 5.5
    // with 1M context · Best for everyday, complex tasks") under a display name like "Default".
    const description = str(o.description) ?? "";
    const cut = description.indexOf(" · ");
    models.push({
      value,
      resolved: str(o.resolvedModel),
      name: (cut > 0 ? str(description.slice(0, cut)) : str(o.displayName)) ?? value,
      note: cut > 0 ? str(description.slice(cut + 3)) : str(description),
      latest: !value.startsWith("claude-"),
      efforts: Array.isArray(o.supportedEffortLevels) ? o.supportedEffortLevels.filter((e): e is string => typeof e === "string") : [],
      fast: o.supportsFastMode === true,
    });
  }
  const commands: CatalogCommand[] = [];
  for (const c of Array.isArray(r.commands) ? r.commands : []) {
    const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    const name = str(o.name);
    if (!name || HIDDEN.test(name) || /\s/.test(name) || commands.some((x) => x.name === name)) continue;
    const description = str(o.description) ?? "";
    commands.push({
      name,
      description: description.length > DESCRIPTION_MAX ? `${description.slice(0, DESCRIPTION_MAX - 1).trimEnd()}…` : description,
      hint: str(o.argumentHint),
      builtin: o.builtin === true,
    });
  }
  return { models, commands, at };
}

const TIMEOUT_MS = 20_000;
const FRESH_MS = 10 * 60_000;

/** One short child in `cwd`: the handshake, and nothing else. */
function ask(cwd: string): Promise<Catalog> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudeBin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...process.env, PATH: toolPath, CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined },
    });
    let buffer = "";
    let done = false;
    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      fn();
    };
    const timer = setTimeout(() => settle(() => reject(new Error("the handshake timed out"))), TIMEOUT_MS);
    child.on("error", (err) => settle(() => reject(err)));
    child.on("exit", () => settle(() => reject(new Error("claude exited before the handshake"))));
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const raw = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let line: { type?: string; response?: { subtype?: string; request_id?: string; error?: string; response?: unknown } };
        try {
          line = JSON.parse(raw);
        } catch {
          continue;
        }
        if (line.type !== "control_response" || line.response?.request_id !== "catalog") continue;
        const r = line.response;
        settle(() => (r.subtype === "success" ? resolve(parseCatalog(r.response, new Date().toISOString())) : reject(new Error(r.error ?? "the handshake was refused"))));
      }
    });
    child.stdin.write(JSON.stringify({ type: "control_request", request_id: "catalog", request: { subtype: "initialize" } }) + "\n");
  });
}

const kept = new Map<string, { catalog: Catalog; fetchedAt: number }>();
const asking = new Map<string, Promise<Catalog | null>>();

function refresh(cwd: string): Promise<Catalog | null> {
  let job = asking.get(cwd);
  if (!job) {
    job = ask(cwd)
      .then((catalog) => {
        kept.set(cwd, { catalog, fetchedAt: Date.now() });
        return catalog;
      })
      .catch((err: Error) => {
        console.error(`catalog: ${err.message}`);
        // Not asked again on every request while it's failing.
        const old = kept.get(cwd);
        if (old) old.fetchedAt = Date.now();
        return old?.catalog ?? null;
      })
      .finally(() => asking.delete(cwd));
    asking.set(cwd, job);
  }
  return job;
}

/** A folder's catalog: the kept one at once (asked again behind it when it is over ten minutes old), or the first answer. */
export async function catalogFor(cwd: string): Promise<Catalog | null> {
  const have = kept.get(cwd);
  if (have && Date.now() - have.fetchedAt < FRESH_MS) return have.catalog;
  const next = refresh(cwd);
  return have?.catalog ?? next;
}

/** Drop every kept catalog, so the next ask hears the CLI as it is now (after Claude Code updates). */
export function forgetCatalogs(): void {
  kept.clear();
}
