// A session run by another agent than Claude Code: Codex, or Google's Antigravity CLI (Gemini).
// Both are reached the same way, so one driver serves both; what is one agent's alone is in its
// profile (`ACP_AGENTS`) or marked where it is read. The file keeps Codex's name, who came first.
//
// A Codex session, driven the way a Claude Code session is (claude.ts) and saying what it does in
// the same lines, so the session manager, the database and the phone need not know which agent is
// behind a session. Codex runs under the user's own ChatGPT sign-in on this Mac (`codex login`);
// nothing of it is handled here.
//
// Codex is reached through the Agent Client Protocol (JSON-RPC over stdio, one message a line),
// spoken by the `codex-acp` adapter, itself a thin layer over Codex's own app server. The protocol
// is the same for other agents; what is Codex's alone (its terminal output and thread status, in
// the adapter's `_meta`) is read in one place each and marked. The spike's findings and two recorded
// sessions are in docs/spike/acp; the tests replay them through `CodexLines`.
//
// What a Codex session doesn't have, and the phone goes without: a reason sent with a deny (the
// protocol's answer to a permission request is one of the options offered, with no words). A
// ChatGPT sign-in reports tokens, not dollars: a turn's cost is worked out here from OpenAI's list
// prices (pricing.ts), as usage measured in money. The plan's limits aren't said on this wire
// either; they are read from Codex's own session file as the ledger follows it (codexusage.ts)
// and put in the stream by the session manager. Codex's plan is said as Claude Code's todo list.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, daemonRoot, toolPath } from "./config.js";
import type { ContentBlock } from "./attachments.js";
import { costOf } from "./pricing.js";
import { RefusedError, UnavailableError, type ClaudeSessionEvents, type Line, type PermissionDecision, type PermissionRequest } from "./claude.js";

/** The supported adapter release; its private extensions move between releases. */
export const CODEX_ACP = "@agentclientprotocol/codex-acp@2.16.1";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** A tool's output kept for its result line; a build's log can be long, and the phone opens the end of it. */
const OUTPUT_MAX = 200_000;

/** Claude Code's permission modes as Codex's own (`session/set_mode`); a Codex id passes as it is. */
export function codexMode(mode: string | undefined): string {
  switch (mode) {
    case "plan":
    case "default":
      return "read-only";
    case "acceptEdits":
      return "workspace-write";
    case "auto":
    case "dontAsk":
      return "agent";
    case "bypassPermissions":
      return "agent-full-access";
    default:
      return mode && ["read-only", "workspace-write", "agent", "agent-full-access"].includes(mode) ? mode : "workspace-write";
  }
}

/** The same, as Antigravity's: it has a plan mode of its own, and nothing past `auto`. */
export function antigravityMode(mode: string | undefined): string {
  switch (mode) {
    case "plan":
      return "plan";
    case "acceptEdits":
    case "accept-edits":
      return "accept-edits";
    case "auto":
    case "dontAsk":
    case "bypassPermissions":
      return "auto";
    default:
      return "default";
  }
}

/** An agent reached through the Agent Client Protocol, and what is its own. */
export interface AcpAgent {
  id: "codex" | "antigravity";
  name: string;
  /** How its ACP server is started. */
  command(): { command: string; args: string[] };
  /** A permission mode of Claude Code's, as this agent's own. */
  mode(permissionMode: string | undefined): string;
  /** The config option that is its effort level, and the levels the phone may ask for. */
  effortOption: string;
  efforts: readonly string[];
  /** Whether it looks installed and signed in on this Mac. */
  signedIn(): boolean;
  /** Said in the stream when a turn can't run for want of a sign-in. */
  notSignedIn: string;
  /** Said beside its name on the New session sheet when it isn't ready. */
  signInHint: string;
  /**
   * Where its usage is read from for the ledger: its own session files, followed as they are
   * written (codexusage.ts), or the daemon's own record of each turn it ran (an agent whose files
   * aren't documented; its sessions from a terminal then go uncounted).
   */
  ledger: "files" | "turns";
}

/** Wire values supported by the phone. Each model advertises its own subset over ACP. */
export const CODEX_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;

/** Whether Codex looks signed in here: its own sign-in file is there (CODEX_HOME, else ~/.codex). Never read. */
export function codexSignedIn(home = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex")): boolean {
  return fs.existsSync(path.join(home, "auth.json"));
}

/** Antigravity's own binary: AGY_BIN, else `agy` where its installer puts it or on the PATH; null when it isn't installed. */
export function antigravityBin(): string | null {
  const own = process.env.AGY_BIN?.trim();
  if (own) return own;
  for (const dir of [path.join(os.homedir(), ".local", "bin"), ...toolPath.split(":")]) {
    const bin = path.join(dir, "agy");
    if (dir && fs.existsSync(bin)) return bin;
  }
  return null;
}

/**
 * Antigravity keeps its sign-in in the Keychain, so there is no file to look for: it is signed in
 * when it last opened a conversation for the daemon (`refreshOffer`, a session), and taken to be
 * when it has before (its offer is kept) until it says otherwise.
 */
const seenSignedIn = new Map<string, boolean>();

export const ACP_AGENTS: Record<AcpAgent["id"], AcpAgent> = {
  codex: {
    id: "codex",
    name: "Codex",
    command: adapterCommand,
    mode: codexMode,
    effortOption: "reasoning_effort",
    efforts: CODEX_EFFORTS,
    signedIn: () => codexSignedIn(),
    notSignedIn: "Codex isn't signed in on this Mac. On the Mac, run codex login in a terminal (your own ChatGPT account), then send the prompt again.",
    signInHint: "On the Mac, run codex login with your own ChatGPT account.",
    ledger: "files",
  },
  antigravity: {
    id: "antigravity",
    name: "Gemini",
    command: () => ({ command: antigravityBin() ?? "agy", args: ["acp"] }),
    mode: antigravityMode,
    effortOption: "thought_level",
    efforts: ["low", "medium", "high", "xhigh"],
    signedIn: () => antigravityBin() !== null && (seenSignedIn.get("antigravity") ?? acpCatalog("antigravity").models.length > 0),
    notSignedIn: "Gemini isn't signed in on this Mac. On the Mac, run agy acp --login in a terminal (your own Google account), then send the prompt again.",
    signInHint: "Gemini runs through Google's Antigravity CLI. On the Mac, install it and run agy acp --login with your own Google account.",
    ledger: "turns",
  },
};

/** The agent of that name, or null for Claude Code (which is not driven from here) and for any other word. */
export function acpAgent(id: string | null | undefined): AcpAgent | null {
  return id && Object.hasOwn(ACP_AGENTS, id) ? ACP_AGENTS[id as AcpAgent["id"]] : null;
}

/** A tool call as the phone names tools: what kind of work it is decides the name it is drawn under. */
function toolUse(call: Json): { name: string; input: Json } {
  const title = str(call.title) ?? "";
  const raw = obj(call.rawInput);
  const first = Array.isArray(call.locations) ? str(obj(call.locations[0]).path) : null;
  switch (call.kind) {
    case "execute": {
      const command = str(raw.command) ?? str(raw.CommandLine) /* Antigravity's */ ?? title;
      return { name: "Bash", input: { command, ...(title && title !== command ? { description: title } : {}) } };
    }
    case "edit": {
      const diff = (Array.isArray(call.content) ? call.content : []).map(obj).find((c) => c.type === "diff");
      const file = str(diff?.path) ?? first ?? title;
      if (diff && typeof diff.newText === "string") {
        return typeof diff.oldText === "string"
          ? { name: "Edit", input: { file_path: file, old_string: diff.oldText, new_string: diff.newText } }
          : { name: "Write", input: { file_path: file, content: diff.newText } };
      }
      // Antigravity says what it will change in its own words before the diff comes.
      if (typeof raw.Target === "string" && typeof raw.Replacement === "string") return { name: "Edit", input: { file_path: file, old_string: raw.Target, new_string: raw.Replacement } };
      return { name: "Edit", input: { file_path: file } };
    }
    case "read":
      return { name: "Read", input: { file_path: first ?? title } };
    case "search":
      return { name: "Grep", input: { pattern: title } };
    case "fetch":
      return { name: "WebFetch", input: { url: title } };
    default:
      return { name: str(call.name) ?? "Tool", input: Object.keys(raw).length ? raw : { title } };
  }
}

interface OpenMessage {
  id: string;
  kind: "text" | "thinking";
  text: string;
}

interface Tool {
  /** As it was first drawn: a later question about it is about that, whatever the question repeats. */
  use: { name: string; input: Json };
  output: string;
  done: boolean;
}

/** An option Codex offered with a permission request. */
interface Option {
  optionId: string;
  kind: string;
  name: string;
}

/**
 * Turns what Codex says (ACP `session/update`s, a permission request, a prompt's result) into the
 * lines a Claude Code child would have written (docs/events.md). No I/O: the tests feed it a
 * recorded session.
 */
export class CodexLines {
  model: string;
  private open: OpenMessage | null = null;
  private readonly tools = new Map<string, Tool>();
  private used = 0;
  private window = 0;
  private finalText = "";
  private turnStart = 0;
  private plans = 0;

  constructor(private readonly sessionId: string, private readonly cwd: string, model: string | null, private permissionMode: string, private readonly version: string | null, private readonly agent: AcpAgent["id"] = "codex") {
    this.model = model ?? agent;
  }

  setMode(mode: string): void {
    this.permissionMode = mode;
  }

  private line(type: string, rest: Json): Line {
    return { type, ...rest, session_id: this.sessionId, uuid: randomUUID(), parent_tool_use_id: null };
  }

  private event(event: Json): Line {
    return this.line("stream_event", { event });
  }

  /** What the context holds now, as an assistant message's usage: the phone's context meter reads it there. */
  private get usage(): Json {
    return { input_tokens: this.used, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  }

  /** A prompt is going in: the turn's first lines, as the CLI writes them. */
  turn(content: string | ContentBlock[], now = Date.now()): Line[] {
    this.turnStart = now;
    this.finalText = "";
    return [
      this.line("system", { subtype: "init", cwd: this.cwd, model: this.model, permissionMode: this.permissionMode, tools: [], agent: this.agent, ...(this.version ? { agent_version: this.version } : {}) }),
      this.line("user", { message: { role: "user", content }, isReplay: true }),
    ];
  }

  /** The message being streamed is whole: its `assistant` line, then the stream's own closing events. */
  private close(stop: "end_turn" | "tool_use" = "end_turn"): Line[] {
    const m = this.open;
    if (!m) return [];
    this.open = null;
    // Codex sends a thought's blank lines before any words; a thought of nothing is not one.
    if (!m.text.trim()) return [this.event({ type: "content_block_stop", index: 0 }), this.event({ type: "message_stop" })];
    if (m.kind === "text") this.finalText = m.text;
    const block = m.kind === "text" ? { type: "text", text: m.text } : { type: "thinking", thinking: m.text, signature: "" };
    return [
      this.line("assistant", { message: { id: m.id, type: "message", role: "assistant", model: this.model, content: [block], stop_reason: null, usage: this.usage } }),
      this.event({ type: "content_block_stop", index: 0 }),
      this.event({ type: "message_delta", delta: { stop_reason: stop }, usage: this.usage }),
      this.event({ type: "message_stop" }),
    ];
  }

  private chunk(kind: "text" | "thinking", u: Json): Line[] {
    const text = str(obj(u.content).text);
    if (text === null) return [];
    const id = str(u.messageId) ?? `codex-${kind}`;
    const lines: Line[] = [];
    if (!this.open || this.open.id !== id || this.open.kind !== kind) {
      lines.push(...this.close());
      this.open = { id, kind, text: "" };
      lines.push(
        this.event({ type: "message_start", message: { id, type: "message", role: "assistant", model: this.model, content: [], usage: this.usage } }),
        this.event({ type: "content_block_start", index: 0, content_block: kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" } }),
      );
    }
    this.open.text += text;
    lines.push(this.event({ type: "content_block_delta", index: 0, delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text } }));
    return lines;
  }

  /** A tool call seen for the first time: its `tool_use`, after whatever was being said before it. */
  private begin(call: Json): Line[] {
    const id = str(call.toolCallId);
    if (!id || this.tools.has(id)) return [];
    const use = toolUse(call);
    this.tools.set(id, { use, output: "", done: false });
    return [
      ...this.close("tool_use"),
      this.line("assistant", { message: { id: `tool-${id}`, type: "message", role: "assistant", model: this.model, content: [{ type: "tool_use", id, name: use.name, input: use.input }], stop_reason: "tool_use", usage: this.usage } }),
    ];
  }

  /** More about a tool call: its output as it comes, and its `tool_result` once it has finished. */
  private progress(u: Json): Line[] {
    const id = str(u.toolCallId);
    const tool = id ? this.tools.get(id) : undefined;
    if (!id || !tool || tool.done) return [];
    const meta = obj(u._meta);
    // Codex's own (the adapter's `_meta`): a command's output and exit, which ACP's standard
    // `content` doesn't carry for a terminal the client didn't create.
    const delta = str(obj(meta.terminal_output_delta).data);
    if (delta) tool.output = (tool.output + delta).slice(-OUTPUT_MAX);
    for (const c of Array.isArray(u.content) ? u.content.map(obj) : []) {
      const text = c.type === "content" ? str(obj(c.content).text) : null;
      if (text) tool.output = (tool.output + text).slice(-OUTPUT_MAX);
    }
    if (u.status !== "completed" && u.status !== "failed") return [];
    tool.done = true;
    const exit = obj(meta.terminal_exit).exit_code ?? obj(u.rawOutput).exit_code /* Antigravity's */;
    const failed = u.status === "failed" || (typeof exit === "number" && exit !== 0);
    const content = tool.output.trimEnd() || (failed ? "It didn't finish." : "");
    return [this.line("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: failed }] } })];
  }

  /**
   * Codex's plan, whole each time it changes, as the todo list Claude Code keeps: a `TodoWrite` and
   * its result, which the phone draws as the list above the stream. An emptied plan clears it.
   */
  private plan(u: Json): Line[] {
    const todos = (Array.isArray(u.entries) ? u.entries.map(obj) : []).flatMap((e) => {
      const content = str(e.content);
      const status = e.status === "completed" || e.status === "in_progress" ? e.status : "pending";
      return content ? [{ content, status, activeForm: content }] : [];
    });
    const id = `plan-${this.sessionId}-${this.turnStart}-${++this.plans}`;
    return [
      ...this.close("tool_use"),
      this.line("assistant", { message: { id: `tool-${id}`, type: "message", role: "assistant", model: this.model, content: [{ type: "tool_use", id, name: "TodoWrite", input: { todos } }], stop_reason: "tool_use", usage: this.usage } }),
      this.line("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "Todos have been modified successfully.", is_error: false }] } }),
    ];
  }

  /** One `session/update`. */
  update(update: unknown): Line[] {
    const u = obj(update);
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        return this.chunk("text", u);
      case "agent_thought_chunk":
        return this.chunk("thinking", u);
      case "tool_call": {
        const begun = this.begin(u);
        // One that was already known (asked about first), or that arrives finished: the rest is an update.
        return [...begun, ...this.progress(u)];
      }
      case "tool_call_update":
        return this.progress(u);
      case "plan":
        return this.plan(u);
      case "usage_update":
        this.used = num(u.used) || this.used;
        this.window = num(u.size) || this.window;
        return [];
      case "config_option_update": {
        const model = (Array.isArray(u.configOptions) ? u.configOptions.map(obj) : []).find((o) => o.id === "model");
        this.model = str(model?.currentValue) ?? this.model;
        return [];
      }
      default:
        return [];
    }
  }

  /**
   * Codex asks before a tool: the `can_use_tool` request the phone answers, after the tool's own
   * line if this is the first that is heard of it. `always` is offered when Codex offers one.
   */
  permission(requestId: string, params: unknown): { lines: Line[]; request: PermissionRequest; options: Option[] } {
    const call = obj(obj(params).toolCall);
    const options = (Array.isArray(obj(params).options) ? (obj(params).options as unknown[]).map(obj) : [])
      .map((o) => ({ optionId: str(o.optionId) ?? "", kind: str(o.kind) ?? "", name: str(o.name) ?? "" }))
      .filter((o) => o.optionId);
    const begun = this.begin(call);
    // Codex asks with less than it said when the call began (an edit's question has no diff).
    const use = this.tools.get(str(call.toolCallId) ?? "")?.use ?? toolUse(call);
    const always = options.find((o) => o.kind === "allow_always");
    const request: PermissionRequest = {
      request_id: requestId,
      tool_name: use.name,
      input: use.input,
      ...(str(call.title) ? { description: str(call.title)! } : {}),
      ...(str(call.toolCallId) ? { tool_use_id: str(call.toolCallId)! } : {}),
      // What "Always" would mean, in Codex's words; sent back with the allow, it picks that option.
      permission_suggestions: always ? [{ type: "agentOption", optionId: always.optionId, label: always.name }] : [],
    };
    const { request_id: _id, ...rest } = request;
    return { lines: [...begun, { type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", ...rest } }], request, options };
  }

  /** The prompt's answer: the turn's last lines. */
  result(result: unknown, now = Date.now()): Line[] {
    const r = obj(result);
    const usage = obj(r.usage);
    const cancelled = r.stopReason === "cancelled";
    const lines = this.close();
    // A tool still open when the turn ends (cancelled mid-command) gets no result from Codex.
    for (const [id, tool] of this.tools) {
      if (tool.done) continue;
      tool.done = true;
      lines.push(this.line("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: tool.output.trimEnd() || "It didn't finish.", is_error: true }] } }));
    }
    this.tools.clear();
    const cost = turnCost(r, this.model);
    const thought = num(usage.thoughtTokens) || num(obj(obj(obj(r._meta).quota).token_count).reasoningOutputTokens) /* Codex's */;
    if (cancelled) lines.push(this.line("user", { message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }));
    lines.push(this.line("result", {
      subtype: cancelled ? "error_during_execution" : "success",
      is_error: cancelled,
      terminal_reason: cancelled ? "aborted_streaming" : "completed",
      stop_reason: str(r.stopReason) ?? "end_turn",
      duration_ms: this.turnStart ? Math.max(0, now - this.turnStart) : 0,
      num_turns: 1,
      result: this.finalText,
      ...(cost !== null ? { total_cost_usd: cost } : {}),
      usage: {
        input_tokens: num(usage.inputTokens),
        output_tokens: num(usage.outputTokens),
        cache_read_input_tokens: num(usage.cachedReadTokens),
        cache_creation_input_tokens: num(usage.cachedWriteTokens),
        // Thinking, where the agent counts it: as the ledger reads it, and as Claude Code's own line says it (the receipt's).
        ...(thought ? { thinking_tokens: thought, output_tokens_details: { thinking_tokens: thought } } : {}),
      },
      modelUsage: { [this.model]: this.window ? { contextWindow: this.window } : {} },
    }));
    return lines;
  }

  /** The turn could not run at all: said as the assistant would, and ended as a failed turn. */
  failure(text: string, now = Date.now()): Line[] {
    this.open = null;
    this.tools.clear();
    return [
      this.line("assistant", { message: { id: `codex-${randomUUID()}`, type: "message", role: "assistant", model: this.model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: this.usage } }),
      this.line("result", { subtype: "error_during_execution", is_error: true, terminal_reason: "error", duration_ms: this.turnStart ? Math.max(0, now - this.turnStart) : 0, num_turns: 1, result: text, errors: [text], usage: {} }),
    ];
  }
}

/**
 * What a turn would have cost at the API's list prices: each model's tokens where Codex says which
 * model took what (the adapter's `_meta.quota.model_usage`), else the turn's totals at the session's
 * model. Input is counted without what was read from the cache. Null when a model has no price here:
 * no figure is better than a low one.
 */
export function turnCost(result: unknown, model: string): number | null {
  const r = obj(result);
  const counted = (t: Json) => ({ input: num(t.inputTokens), output: num(t.outputTokens), cacheRead: num(t.cachedInputTokens) || num(t.cachedReadTokens), cacheWrite5m: num(t.cacheWriteInputTokens) || num(t.cachedWriteTokens), cacheWrite1h: 0 });
  const perModel = obj(obj(r._meta).quota).model_usage; // Codex's alone
  const parts: [string, Json][] = Array.isArray(perModel) && perModel.length
    ? perModel.map(obj).map((m) => [str(m.model) ?? model, obj(m.token_count)])
    : [[model, obj(r.usage)]];
  let total = 0;
  for (const [name, tokens] of parts) {
    const cost = costOf(name, counted(tokens));
    if (cost === null) return null;
    total += cost;
  }
  return total;
}

// ---------------------------------------------------------------- what an agent offers

interface Offer {
  /** Only a new, empty probe can name the CLI default. A resumed session has its own settings. */
  defaultModelValue?: string;
  probedAt?: string;
  models: { value: string; resolved: string | null; name: string; note: string | null; latest: boolean; efforts: string[]; fast: boolean }[];
  commands: { name: string; description: string; hint: string | null; builtin: boolean }[];
  at: string | null;
}

const offerFile = (agent: AcpAgent["id"]) => path.join(config.dataDir, `${agent}-offer.json`);
const offers = new Map<string, Offer>();

/** The phone's menus for an agent, in the catalog's shape (catalog.ts): empty until it has been asked, or a session of its has run here. */
export function acpCatalog(agent: AcpAgent["id"]): Offer {
  let offer = offers.get(agent);
  if (!offer) {
    try {
      offer = JSON.parse(fs.readFileSync(offerFile(agent), "utf8")) as Offer;
      // Older versions copied a single list of levels to every model. Keep the
      // names while the first per-model probe replaces those guesses.
      if (!offer.probedAt) offer.models = offer.models.map((m) => ({ ...m, efforts: [] }));
    } catch {
      offer = { models: [], commands: [], at: null };
    }
    offers.set(agent, offer);
  }
  return offer;
}

/** Codex's, as it was asked for before there was a second agent. */
export const codexCatalog = (): Offer => acpCatalog("codex");

/** The offer as read from a new session's answer or one of its updates; null when it says nothing of it. */
export function readOffer(said: unknown, have: Offer, at: string, agent: AcpAgent = ACP_AGENTS.codex): Offer | null {
  const s = obj(said);
  const next: Offer = { ...have, at };
  let found = false;
  const options = Array.isArray(s.configOptions) ? s.configOptions.map(obj) : [];
  const model = options.find((o) => o.id === "model");
  if (model && Array.isArray(model.options)) {
    const active = str(model.currentValue);
    const choices = options.find((o) => o.id === agent.effortOption)?.options;
    const efforts = Array.isArray(choices) ? choices.map((o) => str(obj(o).value) ?? "").filter((e) => agent.efforts.includes(e)) : [];
    // Both adapters report the selected model's choices. Some Gemini models
    // omit thought_level entirely. That clears an earlier list for this model.
    const previous = new Map(have.models.map((m) => [m.value, m.efforts]));
    next.models = model.options.map(obj).flatMap((o) => {
      const value = str(o.value);
      if (!value) return [];
      const levels = value === active ? efforts : previous.get(value) ?? [];
      return [{ value, resolved: value, name: str(o.name) ?? value, note: str(o.description), latest: true, efforts: levels, fast: false }];
    });
    found = true;
  }
  if (Array.isArray(s.availableCommands)) {
    next.commands = s.availableCommands.map(obj).flatMap((c) => {
      const name = str(c.name);
      return name && !/\s/.test(name) ? [{ name, description: (str(c.description) ?? "").slice(0, 160), hint: str(obj(c.input).hint), builtin: true }] : [];
    });
    found = true;
  }
  return found ? next : null;
}

/** A session heard what its agent offers: kept for the menus, and across restarts. */
export function noteOffer(said: unknown, agent: AcpAgent["id"] = "codex"): void {
  const have = acpCatalog(agent);
  const next = readOffer(said, have, new Date().toISOString(), ACP_AGENTS[agent]);
  if (!next) return;
  const changed = JSON.stringify([next.models, next.commands]) !== JSON.stringify([have.models, have.commands]);
  if (changed) saveOffer(agent, next);
  else offers.set(agent, next);
}

function saveOffer(agent: AcpAgent["id"], next: Offer): void {
  offers.set(agent, next);
  try {
    fs.writeFileSync(offerFile(agent), JSON.stringify(next), { mode: 0o600 });
  } catch {
    // Kept in memory; asked again by the next session.
  }
}

/** How old the kept offer may be before the agent is asked again: a new model shows within a day. */
const OFFER_FRESH_MS = 24 * 60 * 60 * 1000;
/** An agent found not signed in is asked again no sooner than this: the sheet asks each time it opens. */
const SIGN_IN_ASK_AGAIN_MS = 60 * 1000;
const asking = new Map<string, Promise<void>>();
const askedAt = new Map<string, number>();

/**
 * Ask an agent what it offers without a session of the user's: its server is started, opens a
 * conversation nothing is said in, and is ended. So the New session sheet has its models before its
 * first session on this Mac, and a model it gains shows without one being run. For an agent whose
 * sign-in can't be seen from outside (Antigravity), this is also how the daemon learns of it. Does
 * nothing when the agent isn't installed, is known not to be signed in and was just asked, or the
 * kept offer is fresh; `force` asks anyway.
 */
export function refreshOffer(force = false, id: AcpAgent["id"] = "codex"): Promise<void> {
  // Never from a test: it would start the real agent under whoever is signed in on this Mac.
  if (process.env.NODE_TEST_CONTEXT !== undefined) return Promise.resolve();
  const agent = ACP_AGENTS[id];
  const have = acpCatalog(id);
  const checked = have.probedAt;
  const fresh = have.models.length > 0 && checked && Date.now() - Date.parse(checked) < OFFER_FRESH_MS;
  if (id === "antigravity") {
    if (antigravityBin() === null) return Promise.resolve();
    const known = seenSignedIn.get(id);
    const justAsked = Date.now() - (askedAt.get(id) ?? 0) < SIGN_IN_ASK_AGAIN_MS;
    if (!force && ((known === true && fresh) || (known === false && justAsked))) return Promise.resolve();
  } else if (!agent.signedIn() || (fresh && !force)) return Promise.resolve();
  let job = asking.get(id);
  if (job) return job;
  askedAt.set(id, Date.now());
  job = (async () => {
    const cwd = path.join(config.dataDir, `${id}-offer`);
    const probe = new CodexSession({ id: `${id}-offer`, cwd, agent, onOffer: (said) => noteOffer(said, id) });
    try {
      fs.mkdirSync(cwd, { recursive: true });
      probe.start();
      await probe.started();
      const initial = probe.model;
      // Check each model on this empty session. A list from one model cannot
      // tell us if another supports Persistent, Extra high or any effort at all.
      for (const model of acpCatalog(id).models) {
        if (model.value === initial) continue;
        try {
          await probe.setModel(model.value);
        } catch {
          const current = acpCatalog(id);
          saveOffer(id, { ...current, models: current.models.map((m) => m.value === model.value ? { ...m, efforts: [] } : m) });
        }
      }
      const current = acpCatalog(id);
      saveOffer(id, { ...current, defaultModelValue: initial, probedAt: new Date().toISOString() });
      seenSignedIn.set(id, true);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (/auth|sign|log ?in|credential/i.test(why)) seenSignedIn.set(id, false);
      else console.error(`${id}: couldn't ask what it offers:`, why);
    } finally {
      probe.end();
      asking.delete(id);
    }
  })();
  asking.set(id, job);
  return job;
}

// ---------------------------------------------------------------- the child

/** Resolve the dependency itself. npm can hoist the pinned CLI above the daemon package,
 * so a hard-coded node_modules/.bin path breaks inside a freshly installed tarball. */
export function codexRuntime(): string {
  return fileURLToPath(import.meta.resolve("@openai/codex/bin/codex.js"));
}

/** How the adapter is run: CODEX_ACP_BIN, one installed beside the daemon, else npx with the pinned release. */
export function adapterCommand(): { command: string; args: string[] } {
  const own = process.env.CODEX_ACP_BIN?.trim();
  if (own) return { command: own, args: [] };
  const local = path.join(daemonRoot, "node_modules", ".bin", "codex-acp");
  if (fs.existsSync(local)) return { command: local, args: [] };
  return { command: "npx", args: ["-y", CODEX_ACP] };
}

export interface CodexSessionOptions {
  id: string;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  /** Codex's own id for the conversation, from an earlier child: it is loaded, not started. */
  thread?: string;
  /** Codex named the conversation (a new one): kept, so the next child can load it. */
  onThread?: (thread: string) => void;
  /** Who runs it: Codex unless it says. */
  agent?: AcpAgent;
  /** What Codex offers (its models, effort levels, modes, commands), whenever it says. */
  onOffer?: (offer: Json) => void;
}

const START_TIMEOUT_MS = 90_000;

export class CodexSession extends EventEmitter<ClaudeSessionEvents> {
  readonly id: string;
  readonly cwd: string;
  readonly pending = new Map<string, PermissionRequest>();
  exited = false;
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  /** A permission request by the id the phone answers: Codex's own request id, and what it offered. */
  private readonly asked = new Map<string, { rpcId: unknown; options: Option[] }>();
  private lines: CodexLines;
  private thread: string | null;
  private ready: Promise<void> = Promise.resolve();
  /** `session/load` replays the conversation as updates; the stream already has it. */
  private loading = false;
  private inTurn = false;
  /** A tap on Stop during session/new must also cancel the first, still unsent prompt. */
  private starting: { content: string | ContentBlock[] } | null = null;
  private startError: string | null = null;

  private readonly agent: AcpAgent;
  /**
   * The session is on "No ask" (Claude Code's bypassPermissions). Neither agent has a mode that
   * never asks (Antigravity's furthest, auto, still asks before much; it asked before `git log`), so
   * here the daemon answers for the user: every request is allowed as it arrives, and the phone is
   * shown the tool running, not a question.
   */
  private noAsk: boolean;

  /** Who this session is run by. */
  get agentId(): AcpAgent["id"] {
    return this.agent.id;
  }

  constructor(private readonly opts: CodexSessionOptions) {
    super();
    this.agent = opts.agent ?? ACP_AGENTS.codex;
    this.noAsk = opts.permissionMode === "bypassPermissions";
    this.id = opts.id;
    this.cwd = opts.cwd;
    this.thread = opts.thread ?? null;
    this.lines = new CodexLines(opts.id, opts.cwd, opts.model ?? null, this.agent.mode(opts.permissionMode), null, this.agent.id);
  }

  get model(): string { return this.lines.model; }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    if (this.child) throw new Error("already started");
    const { command, args } = this.agent.command();
    // The adapter bundles an older Codex. Use our pinned runtime so newly released models
    // reach the phone, while preserving an explicit CODEX_PATH override.
    const codexPath = process.env.CODEX_PATH?.trim() || (this.agent.id === "codex" ? codexRuntime() : undefined);
    const child = spawn(command, args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], env: {
      ...process.env, PATH: toolPath,
      ...(this.agent.id === "codex" ? { CODEX_PATH: codexPath } : {}),
    } });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => this.emit("stderr", chunk));
    child.on("exit", (code, signal) => this.finish(code, signal));
    child.on("error", (err) => {
      this.startError = this.agent.id === "codex"
        ? `couldn't run Codex's adapter (${command}): ${err.message}. It needs Node and npm on the Mac's PATH; vibemachine doctor checks.`
        : `couldn't run ${this.agent.name} (${command}): ${err.message}. ${this.agent.signInHint}`;
      this.emit("stderr", this.startError);
      this.finish(null, null);
    });
    child.stdin.on("error", (err) => this.emit("stderr", `stdin: ${err.message}`));
    this.ready = this.handshake();
    // A failure here is told when a prompt is sent, which waits on it.
    this.ready.catch(() => undefined);
  }

  /** Resolves once Codex has opened the conversation; rejects with why it couldn't. */
  started(): Promise<void> {
    return this.ready;
  }

  private async handshake(): Promise<void> {
    const hello = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "vibemachine", title: "Vibe Machine", version: "1" },
    }, START_TIMEOUT_MS);
    const version = str(obj(hello.agentInfo).version);
    let session: Json;
    if (this.thread) {
      this.loading = true;
      try {
        session = await this.request("session/load", { sessionId: this.thread, cwd: this.cwd, mcpServers: [] }, START_TIMEOUT_MS);
      } finally {
        this.loading = false;
      }
    } else {
      session = await this.request("session/new", { cwd: this.cwd, mcpServers: [] }, START_TIMEOUT_MS);
      this.thread = str(session.sessionId);
      if (this.thread) this.opts.onThread?.(this.thread);
    }
    this.opts.onOffer?.(session);
    seenSignedIn.set(this.agent.id, true);
    const options = Array.isArray(session.configOptions) ? session.configOptions.map(obj) : [];
    const mode = this.agent.mode(this.opts.permissionMode);
    this.lines = new CodexLines(this.id, this.cwd, str(options.find((o) => o.id === "model")?.currentValue), mode, version, this.agent.id);
    // Never send a prompt under a silently substituted permission mode, model or effort.
    if (str(obj(session.modes).currentModeId) !== mode) {
      await this.request("session/set_mode", { sessionId: this.thread, modeId: mode });
    }
    if (this.opts.model) await this.configure("model", this.opts.model);
    if (this.opts.effort) await this.configure(this.agent.effortOption, this.opts.effort);
  }

  private async configure(configId: string, value: string): Promise<void> {
    const r = await this.request("session/set_config_option", { sessionId: this.thread, configId, value }).catch((error: Error) => {
      throw new RefusedError(`${this.agent.name} refused ${configId} “${value}” (${error.message}). Choose another setting.`);
    });
    const options = Array.isArray(r.configOptions) ? r.configOptions.map(obj) : [];
    const option = options.find((o) => o.id === configId);
    if (option?.currentValue !== value) {
      throw new RefusedError(`${this.agent.name} did not confirm ${configId} “${value}”. Choose another setting.`);
    }
    this.opts.onOffer?.(r);
    this.lines.update({ sessionUpdate: "config_option_update", configOptions: r.configOptions });
  }

  /** Send a user turn. Its echo, and everything Codex does, come back as lines. */
  prompt(content: string | ContentBlock[]): void {
    if (this.startError) throw new UnavailableError(this.startError);
    if (!this.child || this.exited) throw new Error("session process is not running");
    if (this.starting || this.inTurn) throw new RefusedError("A prompt is already in progress.");
    void this.run(content);
  }

  private async run(content: string | ContentBlock[]): Promise<void> {
    const say = (lines: Line[]) => { for (const line of lines) this.emit("line", line); };
    const turn = this.starting = { content };
    try {
      await this.ready;
    } catch (err) {
      if (this.starting !== turn || this.exited) return;
      this.starting = null;
      const why = err instanceof Error ? err.message : String(err);
      say(this.lines.turn(content));
      if (/auth|sign|log ?in|credential/i.test(why)) seenSignedIn.set(this.agent.id, false);
      say(this.lines.failure(/auth|sign|log ?in|credential/i.test(why) ? this.agent.notSignedIn : `${this.agent.name} couldn't start: ${why}`));
      // A rejected handshake is permanent for this process. Let the next prompt retry
      // with a fresh adapter after the user has changed the settings or signed in.
      this.end();
      return;
    }
    if (this.starting !== turn || this.exited) return;
    this.starting = null;
    this.inTurn = true;
    say(this.lines.turn(content));
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content.map((b) =>
      b.type === "image" ? { type: "image", mimeType: b.source.media_type, data: b.source.data } : { type: "text", text: b.text });
    try {
      // No timeout: a turn is as long as its work.
      const result = await this.request("session/prompt", { sessionId: this.thread, prompt: blocks }, 0);
      say(this.lines.result(result));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      if (!this.exited) say(this.lines.failure(/auth|sign|log ?in|credential/i.test(why) ? this.agent.notSignedIn : `${this.agent.name} stopped: ${why}`));
    } finally {
      this.inTurn = false;
    }
  }

  answer(requestId: string, decision: PermissionDecision): boolean {
    const req = this.pending.get(requestId);
    const asked = this.asked.get(requestId);
    if (!req || !asked) return false;
    this.pending.delete(requestId);
    this.asked.delete(requestId);
    const pick = (kind: string) => asked.options.find((o) => o.kind === kind);
    // "Always" comes back as the suggestion that was offered; anything else of the phone's is not obeyed.
    const always = decision.behavior === "allow" && (decision.updatedPermissions?.length ?? 0) > 0 ? pick("allow_always") : undefined;
    const option = decision.behavior === "allow" ? always ?? pick("allow_once") ?? pick("allow_always") : pick("reject_once") ?? pick("reject_always");
    this.respond(asked.rpcId, option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
    return true;
  }

  async interrupt(): Promise<unknown> {
    if (this.starting) {
      const { content } = this.starting;
      this.starting = null;
      for (const line of [...this.lines.turn(content), ...this.lines.result({ stopReason: "cancelled" })]) this.emit("line", line);
      return {};
    }
    if (!this.thread || !this.inTurn) return {};
    // What was being asked is no longer a question.
    for (const [requestId, asked] of this.asked) {
      this.respond(asked.rpcId, { outcome: { outcome: "cancelled" } });
      this.pending.delete(requestId);
    }
    this.asked.clear();
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.thread } });
    return {};
  }

  async setPermissionMode(mode: string): Promise<void> {
    await this.ready;
    const modeId = this.agent.mode(mode);
    try {
      await this.request("session/set_mode", { sessionId: this.thread, modeId });
    } catch (err) {
      throw new RefusedError(err instanceof Error ? err.message : `${this.agent.name} refused ${mode}`);
    }
    this.lines.setMode(modeId);
    // What was already asked before the switch is answered by the session manager, which keeps the record.
    this.noAsk = mode === "bypassPermissions";
  }

  async setModel(model: string): Promise<void> {
    await this.ready;
    try {
      await this.configure("model", model);
    } catch (err) {
      throw new RefusedError(err instanceof Error ? err.message : `${this.agent.name} refused the model`);
    }
  }

  /** Close stdin; the adapter ends with it. */
  end(): void {
    this.starting = null;
    this.child?.stdin.end();
    setTimeout(() => { if (!this.exited) this.kill(); }, 5_000).unref();
  }

  kill(): void {
    if (!this.child || this.exited) return;
    this.child.kill("SIGTERM");
    setTimeout(() => { if (!this.exited) this.child?.kill("SIGKILL"); }, 3_000).unref();
  }

  // ---- the wire

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const w of this.waiting.values()) w.reject(new Error("Codex exited"));
    this.waiting.clear();
    this.emit("exit", { code, signal });
  }

  private write(message: Json): void {
    if (this.startError) throw new UnavailableError(this.startError);
    if (!this.child || this.exited || !this.child.stdin.writable) throw new Error("session process is not running");
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private respond(id: unknown, result: Json): void {
    try {
      this.write({ jsonrpc: "2.0", id, result });
    } catch {
      // The child has gone; so has the question.
    }
  }

  private request(method: string, params: Json, timeoutMs = 30_000): Promise<Json> {
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs) : null;
      this.waiting.set(id, {
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v); },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e); },
      });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.waiting.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const raw = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!raw) continue;
      let message: Json;
      try {
        message = obj(JSON.parse(raw));
      } catch {
        this.emit("stderr", `unparsable line from Codex: ${raw.slice(0, 200)}\n`);
        continue;
      }
      try {
        this.route(message);
      } catch (err) {
        this.emit("stderr", `a line from Codex failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  private route(m: Json): void {
    const method = str(m.method);
    if (!method) {
      // A reply to one of ours.
      const w = typeof m.id === "number" ? this.waiting.get(m.id) : undefined;
      if (!w) return;
      this.waiting.delete(m.id as number);
      if (m.error) w.reject(new Error(str(obj(m.error).message) ?? "Codex refused"));
      else w.resolve(obj(m.result));
      return;
    }
    if (method === "session/update") {
      if (this.loading) return;
      const update = obj(obj(m.params).update);
      if (update.sessionUpdate === "available_commands_update" || update.sessionUpdate === "config_option_update") this.opts.onOffer?.(update);
      for (const line of this.lines.update(update)) this.emit("line", line);
      return;
    }
    if (method === "session/request_permission" && m.id !== undefined) {
      const requestId = `codex-${randomUUID()}`;
      const { lines, request, options } = this.lines.permission(requestId, m.params);
      if (this.noAsk) {
        // The tool's own line still goes to the stream; the question doesn't.
        for (const line of lines) if (line.type !== "control_request") this.emit("line", line);
        const allow = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always");
        this.respond(m.id, allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } });
        return;
      }
      this.asked.set(requestId, { rpcId: m.id, options });
      this.pending.set(requestId, request);
      for (const line of lines) this.emit("line", line);
      this.emit("permission", request);
      return;
    }
    // Anything else it asks of a client (files, terminals) this client said it doesn't offer.
    if (m.id !== undefined) {
      try {
        this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `not offered: ${method}` } });
      } catch {
        // gone
      }
    }
  }
}
