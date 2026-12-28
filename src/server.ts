// HTTP + WebSocket on 127.0.0.1:3005. Tailscale Serve fronts it with TLS.
//
//   GET  /health                           (no auth) liveness
//   POST /pair                             (no auth) {code, device_id, name, public_key}
//   GET  /sessions
//   GET  /sessions/history?before=         compact history, newest insertions first
//   POST /sessions/search                  {query, scope: "all"|"prompts"|"responses"} → {matches, indexing}
//   GET  /sessions/:id                     session + pending permission prompts
//   GET  /sessions/:id/brief               {prompt, reply, tool}: bounded text for the selected session
//   GET  /sessions/:id/events?since=&limit=
//   GET  /sessions/:id/history?before=&pictures=1   older messages or just picture references
//   POST /sessions                         {cwd?, prompt, title?, model?, effort?, permission_mode?, attachments?}
//   POST /sessions/:id/prompt              {prompt, attachments?: [{name, media_type, data (base64)}]}
//   GET  /catalog?session_id=|cwd=|agent=  {models, commands, at}: what Claude Code offers there (catalog.ts), or Codex
//   GET  /agents                           {agents: [{id, name, ready, note}]}: who can run a session on this Mac
//   POST /sessions                         … `agent`: "claude" (default), "codex" or "antigravity"
//   POST /sessions/:id/settings            {model?, effort?, permission_mode?} (null resets model/effort) → {session}
//   POST /sessions/:id/permission          {request_id, behavior, message?, updated_permissions?, updated_input?}
//   POST /sessions/:id/interrupt
//   POST /sessions/:id/stop
//   POST /sessions/:id/archive             {archived?: boolean (default true)} out of the list, or back → {session}
//   POST /sessions/:id/pipeline            {stage, status, title, detail?, log?}
//   POST /sessions/:id/preview             screenshot the project's app now
//   GET  /storage/previews                 review session sizes and eligible preview copies
//   POST /storage/previews/clean           confirm the exact reviewed set
//   GET  /captures/:id                     a screenshot (image/png)
//   GET  /captures/:id/clip                the screen from launch to that shot (video/mp4), when it changed
//   GET  /attachments/:id                  a file the phone sent with a prompt
//   GET  /attachments/:id/poster           a video's first frame (image/jpeg), made when first asked for
//   GET  /projects                         projects a session can start in
//   GET  /projects/locations               included and suggested project locations
//   POST /projects/{browse,save,forget}     browse folders, save or create a project, remove a saved name
//   POST /projects/{location,choose}        include a suggestion, remove a location or choose on the Mac
//   GET  /stats?since=&until=&bucket=day|month&project=   the usage ledger for a span (stats.ts)
//   GET  /tasks                            {tasks, autopilot, projects, report}: every project's queue, what autopilot is
//                                          doing, each project's rules by its folder ({auto, agent, reviewer}), and what
//                                          came up since the user last looked ({since, review, failed, nothing, tasks}) (queue.ts)
//   POST /tasks                            {cwd, prompt, agent?, permission?: ask|safe|free, reviewer?: an agent | "none"} → {task}
//   POST /tasks/team                       {id, cwd, prompt, mode: review|compare, lead, partner, permission: ask|safe|free, model?, effort?} → {tasks}
//   POST /tasks/rules                      {cwd, auto?, agent?, reviewer?} a project's rules; only what is named changes → {rule}
//   POST /tasks/report/seen                the report has been read: it starts again from now → {report}
//   POST /tasks/:id/start|accept|discard   run it now (a worktree, a branch, a session); keep its branch; throw it away → {task}
//   POST /tasks/:id/cancel                 a queued task out of the queue
//   GET  /autopilot                        {settings: {enabled, reserve, max_at_once, no_ask, week_reserve, hours: {from, to} | null, daily_max}, state, reason}
//   POST /autopilot                        any of those settings → the same
//   POST /diagnostics                      a MetricKit payload from the phone (crashes, hangs), kept under DATA_DIR/diagnostics
//   POST /devices/me/push                 {token, environment} APNs device token (or token: null)
//   GET  /devices/me/notifications        which pushes this phone gets: {kinds: {permission, turn_done, stopped, shipped, build_failed}}
//   POST /devices/me/notifications        {kinds: {…}} any of them, true or false; answers with them all
//   POST /devices/me/activity              {kind: "start"|"update", token, environment, session_id?} ActivityKit tokens
//   GET  /install/:token/...               (no auth) an ad hoc build for the phone: ios/scripts/adhoc.sh
//   GET  /ws                               WebSocket, same signed headers
//   (any other route)                      404 {error, unknown_route: true, version, api, min_app_api}: this daemon doesn't have it
//
// WebSocket, client → server: {"type":"subscribe","session_id","since","recent"?} | {"type":"unsubscribe","session_id"}
//   With since=0, send a unique string in recent for a bounded snapshot instead of full replay.
//   {"type":"live_start","session_id"}  the session's simulator, live: {"type":"live","state":"on","simulator"} then
//                                         each picture as a binary message (a JPEG, upright), until
//                                         {"type":"live","state":"off","reason"} or {"type":"live_stop"}
//   {"type":"live_touch","phase":"down"|"move"|"up","x","y"}  a finger on that picture, in shares of its width and
//                                         height; refused with {"type":"live","state":"held","reason"}
//   {"type":"live_key","key":"home"|"return"|"delete"|…} or {"type":"live_key","text"}  a named key, or text typed
//   {"type":"live_move","move":"fold"|"unfold"|"left"|"right"}  the simulator's hinge a step, or a quarter turn;
//                                         {"type":"live","state":"stands","angle","orientation"} says how it stands
//                                         (at the start and after a move; angle null: no hinge)
// server → client: {"type":"hello","version","api","min_app_api","sessions"} | {"type":"session","session"} | {"type":"event","session_id","seq","ts","event"}
//   | {"type":"recent","session_id","request_id","seq","pending","page"} | {"type":"previews_changed","changes"}
//   | {"type":"meter","utilization","resets_at","agent","weekly"} (the newest usage reading of a plan, from any session:
//     Claude's, or the ChatGPT plan Codex runs under when `agent` is "codex"; a session's gauge takes its own agent's)
//                  | {"type":"backlog_done","session_id","seq"} | {"type":"stats_changed"} | {"type":"error","message"}
//                  | {"type":"tasks_changed"} (the queue or autopilot moved: fetch /tasks again)
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { WebSocketServer, WebSocket } from "ws";
import path from "node:path";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_VIDEO_BYTES, parseAttachments } from "./attachments.js";
import { isVideo, poster } from "./video.js";
import { authenticate, preauthenticate, sha256Hex } from "./auth.js";
import { EFFORT_LEVELS, RefusedError, UnavailableError } from "./claude.js";
import { config, packageVersion, toolPath } from "./config.js";
import type { EventRow, Store } from "./db.js";
import { saveDiagnostic } from "./diagnostics.js";
import { Notifier, PUSH_KINDS, pushKinds } from "./notifier.js";
import { QueueManager } from "./queue.js";
import { STAGES, STAGE_STATUSES, type PipelineLine, type Stage, type StageStatus } from "./pipeline.js";
import { capturesDir, clipPath, servedCopy } from "./preview.js";
import { PreviewStorage, ReviewChanged } from "./previewStorage.js";
import { listProjects, macFolder } from "./projects.js";
import { browse, changeLocation, chooseLocation, FolderError, forgetProject, locations, saveProject, sessionFolderAllowed } from "./projectfolders.js";
import { projectPath } from "./projectpath.js";
import { Live, VIEWER_BEHIND_BYTES, type Viewer } from "./live.js";
import { detectedPreview, projectConfig } from "./project.js";
import { findDevice } from "./simulator.js";
import { ensureTls, lanAddress, PairingGuard } from "./lan.js";
import { apnsConfigured, environmentFrom, validToken } from "./push.js";
import { AGENTS, PERMISSION_MODES, type SessionManager, BadRequestError } from "./sessions.js";
import { statsReport } from "./stats.js";
import { planUsage } from "./planusage.js";
import { catalogFor } from "./catalog.js";
import { execFile } from "node:child_process";
import { sessionBrief } from "./brief.js";
import { ConversationSearch } from "./search.js";
import { ACP_AGENTS, acpAgent, acpCatalog, refreshOffer } from "./codex.js";
import { forReplay, historyPage, publicEvent } from "./history.js";
import type { UsageLedger } from "./usage.js";

const VERSION = packageVersion;
/** The protocol the app and the daemon speak. Bump it when a change would break the other side;
 *  MIN_APP_API is the oldest app this daemon still serves (the app checks both, Core/Compatibility.swift). */
/** 2 (2026-11-13): a permission's allow may carry `updated_input` (an `AskUserQuestion`'s answers). */
/** 3 (2026-12-04): the simulator live on the socket (`live_start`, `live_touch`; live.ts). */
/** 4 (2026-12-10): the queue and autopilot (`/tasks`, `/autopilot`, `tasks_changed`; a session's `origin`).
 *  5 (2026-12-11): a project's rules, a task's permission and reviewer (status `reviewing`, `verdict`), the report.
 *  6: one-shot continue timers (POST /sessions/continue, sessions.continue_at).
 *  7: paged history, session briefs, model-specific efforts, team runs and queued follow-ups.
 *  8 (2026-12-19): a team run may be `free` (no ask), as a task may.
 *  9: keyword and phrase search over prompts and replies.
 *  10: project locations, folder browsing and creation, saved projects and recency.
 *  11: opt-in recent transcript on subscribe, earlier pages and preview storage.
 *  12: signed operation_id for session, prompt and task retries. */
export const API = 12;
export const MIN_APP_API = 1;
/** The `/sessions/:id/<action>` routes; any other action is a route this daemon doesn't know. */
const SESSION_ACTIONS = new Set(["brief", "events", "history", "prompt", "settings", "permission", "interrupt", "stop", "preview", "pipeline", "archive"]);

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
  }
}

/** What this daemon says about itself: /health, the WebSocket hello, an unknown route. */
const versionFields = () => ({ version: VERSION, api: API, min_app_api: MIN_APP_API });

/**
 * A route this daemon doesn't have (audit 4.5). Not the same as a 404 for a missing thing (a
 * session, a capture): `unknown_route` and `api` let an app newer than the daemon say "update the
 * daemon" instead of "not found".
 */
function unknownRoute(method: string, pathname: string): HttpError {
  return new HttpError(404, `this daemon (api ${API}, version ${VERSION}) has no ${method} ${pathname}; it may be older than the app`, {
    unknown_route: true,
    ...versionFields(),
  });
}

type Json = Record<string, unknown>;

/**
 * Whether Claude Code is installed and signed in here, as `claude auth status --json` says. No agent
 * is taken for granted: a Mac may have Codex or Antigravity alone. Asked when the daemon starts and
 * again (in the background) as the New session sheet opens, once the last answer is a minute old;
 * until the first answer it is taken to be ready if the program is there.
 */
const claudeReady = { ready: path.isAbsolute(config.claudeBin) && fs.existsSync(config.claudeBin), at: 0, asking: false };
function askClaude(): void {
  if (process.env.NODE_TEST_CONTEXT !== undefined || claudeReady.asking || Date.now() - claudeReady.at < 60_000) return;
  claudeReady.asking = true;
  execFile(config.claudeBin, ["auth", "status", "--json"], { timeout: 15_000, env: { ...process.env, PATH: toolPath } }, (err, stdout) => {
    claudeReady.asking = false;
    claudeReady.at = Date.now();
    try {
      claudeReady.ready = (JSON.parse(String(stdout).slice(String(stdout).indexOf("{"))) as { loggedIn?: boolean }).loggedIn === true;
    } catch {
      // No answer to read: there if it ran at all (an older Claude Code has no such command), not if it couldn't be started.
      claudeReady.ready = !err || (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });
}

/** The account reading as the phone's gauge takes it: utilization 0…1, the reset in unix seconds. */
function meterMessage(meter: { utilization: number; resetsAt?: number; agent?: string; weekly?: boolean }): string {
  return JSON.stringify({ type: "meter", utilization: meter.utilization, resets_at: meter.resetsAt ?? null, agent: meter.agent ?? "claude", ...(meter.weekly ? { weekly: true } : {}) });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) });
  res.end(data);
}

/** A prompt may carry attachments, base64: room for a video and a couple of others, or four others, with the JSON around them. */
const MAX_BODY_BYTES = Math.max(
  Math.ceil((MAX_VIDEO_BYTES * 4) / 3) + Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) * 2,
  Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) * Math.min(MAX_ATTACHMENTS, 4),
);

/** All an unauthenticated request may say: a pairing code, a device id and a public key. */
const MAX_PAIR_BODY_BYTES = 4096;

function readBody(req: http.IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) reject(new HttpError(413, "body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseJson(body: Buffer): Json {
  if (body.length === 0) return {};
  try {
    const v: unknown = JSON.parse(body.toString("utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Json;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "body must be a JSON object");
}

function requireString(body: Json, key: string): string {
  const v = body[key];
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${key} is required`);
  return v;
}
function optionalString(body: Json, key: string): string | undefined {
  const v = body[key];
  return typeof v === "string" && v.trim() ? v : undefined;
}
/** A setting the phone may change: a string sets it, null resets it, absent leaves it. */
/**
 * A file down the response. A read that fails part-way ends the response rather than the process,
 * and a phone that goes away mid-download closes the file (it was left open, one descriptor a time).
 */
export function sendFile(file: string, res: http.ServerResponse): void {
  const stream = fs.createReadStream(file);
  stream.on("error", (err) => {
    console.error(`sending ${path.basename(file)} failed:`, err.message);
    res.destroy();
  });
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

/** A model's name or alias as the CLI takes it on its argv: nothing that reads as a flag. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]*$/;

/**
 * `Content-Disposition` for a file's own name. A header carries Latin-1 only, and a name outside it
 * (Japanese, the narrow space in a Mac screenshot's name) threw from `writeHead`: the plain name
 * with those characters replaced, and the real one beside it in RFC 5987's form.
 */
export function inlineDisposition(name: string): string {
  const plain = name.replace(/["\\\r\n]/g, "_").replace(/[^\x20-\x7e]/g, "_");
  return `inline; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function settable(body: Json, key: string): string | null | undefined {
  if (!(key in body)) return undefined;
  const v = body[key];
  if (v === null || v === "") return null;
  if (typeof v !== "string") throw new HttpError(400, `${key} must be a string or null`);
  return v.trim();
}
/** Reject a known mismatch before creating a session, worktree or trial receipt. An
 * uncatalogued model still needs an exact acknowledgement from the live adapter. */
function effortOrThrow(value: string | null | undefined, agent?: string | null, model?: string | null): string | null | undefined {
  const adapter = acpAgent(agent);
  const levels: readonly string[] = adapter?.efforts ?? EFFORT_LEVELS;
  if (value && !levels.includes(value)) throw new HttpError(400, `effort must be one of ${levels.join(", ")}`);
  if (value && adapter) {
    const catalog = acpCatalog(adapter.id);
    const selected = catalog.models.find((m) => m.value === (model ?? catalog.defaultModelValue));
    const explicit = value === "persistent" || value === "ultra";
    if ((explicit && (!model || !selected)) || (selected && !selected.efforts.includes(value))) {
      const name = value === "xhigh" ? "Extra high" : value[0]!.toUpperCase() + value.slice(1);
      throw new HttpError(400, `Choose a ${adapter.name} model that offers ${name} on this Mac or reset the effort to Default.`);
    }
  }
  return value;
}
function attachmentsOrThrow(body: Json) {
  try {
    return parseAttachments(body.attachments);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : "bad attachments");
  }
}

/** Lines that only mean something while they stream; a replay skips them. */
function isLiveOnly(row: EventRow): boolean {
  return row.type === "stream_event" || (row.type === "system" && row.subtype === "thinking_tokens");
}

/** Requests that came in on the Wi-Fi listener rather than loopback (and so Tailscale Serve). */
const viaLan = new WeakSet<http.IncomingMessage>();

export function startServer(store: Store, sessions: SessionManager, ledger?: UsageLedger): http.Server {
  // Who is watching what, so a phone with the session on screen isn't also pushed. An open socket
  // isn't proof: a phone that left the Wi-Fi, or whose app was suspended, stays OPEN here until TCP
  // or the tailnet's proxy gives up, minutes later, and every push in between was skipped. So a
  // phone counts as watching only if it has answered a ping lately, and when that was more than a
  // few seconds ago it is asked again, there and then, before a push is held back for it.
  const storage = new PreviewStorage(store, capturesDir, id => sessions.busy(id));
  const subscriptions = new Map<WebSocket, { deviceId: string; sessions: Set<string>; lastPong: number }>();
  const FRESH_MS = 5_000;
  const PROBE_MS = 2_000;
  const SILENT_MS = 70_000;
  const answers = (ws: WebSocket): Promise<boolean> =>
    new Promise((resolve) => {
      const onPong = (): void => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        ws.off("pong", onPong);
        resolve(false);
      }, PROBE_MS);
      ws.once("pong", onPong);
      try {
        ws.ping();
      } catch {
        clearTimeout(timer);
        ws.off("pong", onPong);
        resolve(false);
      }
    });
  const watching = async (deviceId: string, sessionId: string): Promise<boolean> => {
    for (const [ws, sub] of subscriptions) {
      if (sub.deviceId !== deviceId || !sub.sessions.has(sessionId) || ws.readyState !== WebSocket.OPEN) continue;
      if (Date.now() - sub.lastPong < FRESH_MS || (await answers(ws))) return true;
    }
    return false;
  };
  const notifier = new Notifier(store, watching);
  // Who can take a task nobody was named for: the agents ready on this Mac, Claude Code first when it is one.
  const queue = new QueueManager(store, sessions, () => [
    ...(claudeReady.ready ? (["claude"] as const) : []),
    ...Object.values(ACP_AGENTS).filter((a) => a.signedIn()).map((a) => a.id),
  ]);
  const pairing = new PairingGuard();
  const search = new ConversationSearch(store);

  // Reserve before any asynchronous work. If the process dies between dispatch
  // and recording success, fail closed rather than launching another paid turn.
  // Store only a digest and a resource ID, never a second copy of the prompt.
  async function sendOnce<T extends { id: string }>(
    device: string, path: string, json: Json, run: () => T | Promise<T>, lookup: (id: string) => T | undefined | null,
  ): Promise<T> {
    if (json.operation_id === undefined) return run(); // older phones and CLI
    const operation = requireString(json, "operation_id").toLowerCase();
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operation)) throw new HttpError(400, "operation_id must be a UUID");
    const fingerprint = sha256Hex(path + "\n" + JSON.stringify(json));
    const claim = store.db.prepare("INSERT OR IGNORE INTO send_receipts(device, operation, fingerprint) VALUES (?, ?, ?)")
      .run(device, operation, fingerprint);
    if (!claim.changes) {
      const receipt = store.db.prepare("SELECT fingerprint, result FROM send_receipts WHERE device=? AND operation=?")
        .get(device, operation);
      if (receipt?.fingerprint !== fingerprint) throw new HttpError(409, "This send ID belongs to a different request.");
      if (!receipt.result) throw new HttpError(409, "This send may already be running. Check the session or queue before trying again.");
      const prior = lookup(String(receipt.result));
      if (!prior) throw new HttpError(410, "Already accepted. The original item is no longer available.");
      return prior;
    }
    let result: T;
    try {
      result = await run();
    } catch (error) {
      // Explicit pre-dispatch refusals are safe to correct and retry.
      if (error instanceof BadRequestError || error instanceof RefusedError || error instanceof UnavailableError || error instanceof HttpError) {
        store.db.prepare("DELETE FROM send_receipts WHERE device=? AND operation=?").run(device, operation);
      }
      throw error;
    }
    store.db.prepare("UPDATE send_receipts SET result=? WHERE device=? AND operation=?").run(result.id, device, operation);
    return result;
  }

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) sendJson(res, err.status, { error: err.message, ...err.extra });
      else if (err instanceof RefusedError) sendJson(res, 409, { error: err.message });
      else if (err instanceof BadRequestError || err instanceof FolderError) sendJson(res, 400, { error: err.message });
      else if (err instanceof UnavailableError) sendJson(res, 503, { error: err.message });
      else {
        // The detail stays in the log; a client (on the Wi-Fi, anyone) gets no file paths or stack from it.
        console.error("request failed:", err);
        sendJson(res, 500, { error: "internal error" });
      }
    });
  });

  search.schedule();
  server.once("close", () => search.stop());

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";

    if (method === "GET" && url.pathname === "/health") return sendJson(res, 200, { ok: true, name: "Vibe Machine", ...versionFields() });

    // An ad hoc build the phone installs from Safari (itms-services). Unsigned, since Safari and
    // the installer can't sign; the token in the path is the secret, and the tailnet the fence.
    const install = /^\/install\/([A-Za-z0-9_-]{16,})\/?([A-Za-z0-9._-]*)$/.exec(url.pathname);
    // Unsigned by design (Safari can't sign), so it is served only where the tailnet is the fence: never on the Wi-Fi.
    if (install && method === "GET" && viaLan.has(req)) throw new HttpError(404, "not found");
    if (install && method === "GET") {
      const dir = path.join(config.dataDir, "install", install[1]!);
      const name = install[2] || "index.html";
      const file = path.join(dir, name);
      if (!file.startsWith(dir) || !fs.existsSync(file)) throw new HttpError(404, "no such build");
      const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".plist": "application/xml", ".ipa": "application/octet-stream", ".png": "image/png" };
      res.writeHead(200, { "content-type": types[path.extname(name)] ?? "application/octet-stream", "content-length": fs.statSync(file).size });
      sendFile(file, res);
      return;
    }

    if (method === "POST" && url.pathname === "/pair") {
      // JSON only: a web page can't send that cross-origin without a preflight, which nothing here answers.
      if (!(req.headers["content-type"] ?? "").includes("application/json")) throw new HttpError(415, "send JSON");
      const client = req.socket.remoteAddress ?? "*";
      if (pairing.blocked(client)) throw new HttpError(429, "too many wrong codes; wait ten minutes and run `vibemachine pair` again");
      const json = parseJson(await readBody(req, MAX_PAIR_BODY_BYTES));
      const code = requireString(json, "code");
      if (!store.redeemPairingCode(code)) {
        pairing.failed(client);
        throw new HttpError(403, "pairing code is wrong or expired");
      }
      const device = store.insertDevice({ id: requireString(json, "device_id"), name: requireString(json, "name"), public_key: requireString(json, "public_key") });
      console.log(`paired device ${device.name} (${device.id})`);
      return sendJson(res, 200, { ok: true, device_id: device.id });
    }

    // Everything else is signed. The headers name the device: check them before holding a body
    // for it, so an unknown caller can't make the daemon buffer a prompt's worth of attachments.
    const pre = preauthenticate(store, req);
    if (!pre.ok) throw new HttpError(401, pre.reason ?? "unauthorized");
    const body = await readBody(req, (url.pathname.startsWith("/projects/") || url.pathname.startsWith("/storage/")) ? 8192 : url.pathname === "/sessions/search" ? 4096 : MAX_BODY_BYTES);
    const auth = authenticate(store, req, body);
    if (!auth.ok) throw new HttpError(401, auth.reason ?? "unauthorized");

    if (url.pathname === "/storage/previews" && method === "GET") {
      res.setHeader("cache-control", "no-store");
      return sendJson(res, 200, await storage.report());
    }
    if (url.pathname === "/storage/previews/clean" && method === "POST") {
      const { mode, token, session_id } = parseJson(body);
      if ((mode !== "trim" && mode !== "clear" && mode !== "archived")
        || (mode === "archived" ? session_id !== undefined : typeof session_id !== "string")
        || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) {
        throw new HttpError(400, "Review previews before choosing what to remove.");
      }
      try {
        const result = await storage.clean({ mode, token, ...(typeof session_id === "string" ? { session_id } : {}) });
        if (result.sessions.length) {
          const changes = result.sessions.map(id => ({ id, thumb: store.sessionThumb(id) }));
          const change = JSON.stringify({ type: "previews_changed", changes });
          for (const ws of subscriptions.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(change);
        }
        return sendJson(res, 200, result);
      } catch (error) {
        if (error instanceof ReviewChanged) throw new HttpError(409, error.message);
        throw error;
      }
    }
    if (url.pathname === "/sessions/continue" && method === "POST") {
      const { turns, at } = parseJson(body);
      if (!turns || typeof turns !== "object" || Array.isArray(turns) || (at !== null && typeof at !== "number"))
        throw new BadRequestError("Expected session turn counts and a timestamp in milliseconds or null.");
      return sendJson(res, 200, { sessions: sessions.scheduleContinue(turns as Json, at) });
    }
    if (url.pathname === "/sessions" && method === "GET") return sendJson(res, 200, { sessions: sessions.list() });
    if (url.pathname === "/sessions/search" && method === "POST") {
      const json = parseJson(body);
      const query = requireString(json, "query");
      if (query.length > 512) throw new HttpError(400, "Search is limited to 512 characters.");
      const { scope = "all" } = json;
      if (scope !== "all" && scope !== "prompts" && scope !== "responses") throw new HttpError(400, "Invalid search scope.");
      const result = await search.find(query, scope, () => res.destroyed);
      if (!res.destroyed) sendJson(res, 200, result);
      return;
    }
    if (url.pathname === "/sessions/history" && method === "GET") {
      const value = url.searchParams.get("before");
      if (value !== null && (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))))
        throw new BadRequestError("Invalid session history cursor.");
      return sendJson(res, 200, sessions.history(value === null ? undefined : Number(value)));
    }
    // Signed bodies keep local folder paths out of URLs. Never cache a user's project list.
    if (url.pathname === "/projects" || url.pathname.startsWith("/projects/")) {
      res.setHeader("cache-control", "no-store");
      if (url.pathname === "/projects" && method === "GET") return sendJson(res, 200, { projects: await listProjects(store) });
      if (url.pathname === "/projects/locations" && method === "GET") return sendJson(res, 200, { locations: locations(store) });
      if (method !== "POST") throw unknownRoute(method, url.pathname);
      const json = parseJson(body);
      switch (url.pathname) {
        case "/projects/location": {
          if (typeof json.enabled !== "boolean") throw new HttpError(400, "Choose whether to include this location");
          changeLocation(store, requireString(json, "cwd"), json.enabled);
          return sendJson(res, 200, { locations: locations(store) });
        }
        case "/projects/choose": {
          const controller = new AbortController();
          res.once("close", () => controller.abort());
          const chosen = await chooseLocation(store, controller.signal);
          return sendJson(res, 200, { locations: locations(store), chosen });
        }
        case "/projects/browse": {
          const offset = json.offset ?? 0;
          if (typeof offset !== "number") throw new HttpError(400, "Invalid folder page");
          return sendJson(res, 200, await browse(store, requireString(json, "cwd"), offset));
        }
        case "/projects/save": {
          const alias = json.name === undefined ? undefined : requireString(json, "name");
          const create = json.create === undefined ? undefined : requireString(json, "create");
          const selected = projectPath(saveProject(store, requireString(json, "cwd"), alias, create));
          return sendJson(res, 200, { projects: await listProjects(store), selected });
        }
        case "/projects/forget": {
          forgetProject(store, requireString(json, "cwd"));
          return sendJson(res, 200, { projects: await listProjects(store) });
        }
        default: throw unknownRoute(method, url.pathname);
      }
    }
    if (url.pathname === "/agents" && method === "GET") {
      // Who can run a session here: each of the three once it is installed and signed in on this
      // Mac, and none of them required. Antigravity's sign-in can't be seen from outside:
      // while it isn't known to be signed in it is asked again (in the background) as the sheet opens.
      void refreshOffer(false, "antigravity");
      askClaude();
      return sendJson(res, 200, { agents: [
        { id: "claude", name: "Claude Code", ready: claudeReady.ready, note: claudeReady.ready ? null : "On the Mac, install Claude Code and run claude in a terminal to sign in with your own account." },
        ...Object.values(ACP_AGENTS).map((a) => ({ id: a.id, name: a.name, ready: a.signedIn(), note: a.signedIn() ? null : a.signInHint })),
      ] });
    }
    const asked = url.pathname === "/catalog" && method === "GET" ? acpAgent(url.searchParams.get("agent")) ?? acpAgent(sessions.get(url.searchParams.get("session_id") ?? "")?.agent) : null;
    if (asked) {
      // Normally served from disk. On a fresh install an immediate empty answer used to
      // leave the model menu blank for the entire session, even if the probe finished
      // a moment later. Give that first probe a bounded head start. Each provider has
      // its own request, so this never holds up the others or a normal Send.
      const pending = refreshOffer(false, asked.id);
      const cached = acpCatalog(asked.id);
      if (!cached.models.length || !cached.probedAt) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([pending, new Promise<void>((done) => { timer = setTimeout(done, 4_000); })]);
        } finally { clearTimeout(timer); }
      }
      return sendJson(res, 200, acpCatalog(asked.id));
    }
    if (url.pathname === "/catalog" && method === "GET") {
      // A session's folder, a repo's (the new-session sheet), or the folder the repos are in.
      const session = url.searchParams.get("session_id");
      const asked = session ? sessions.get(session)?.cwd : url.searchParams.get("cwd");
      let cwd = config.projectsDir;
      // As for a session's cwd: only an included folder is entered.
      if (asked && fs.existsSync(asked) && fs.statSync(asked).isDirectory() && sessionFolderAllowed(asked, store)) cwd = fs.realpathSync(asked);
      const catalog = await catalogFor(cwd);
      return sendJson(res, 200, catalog ?? { models: [], commands: [], at: null });
    }
    if (url.pathname === "/tasks" && method === "GET") return sendJson(res, 200, { tasks: queue.list(), autopilot: queue.autopilot(), projects: queue.rules(), report: queue.report() });
    if (url.pathname === "/tasks/rules" && method === "POST") {
      const json = parseJson(body);
      return sendJson(res, 200, { rule: queue.setRule(requireString(json, "cwd"), json) });
    }
    if (url.pathname === "/tasks/report/seen" && method === "POST") return sendJson(res, 200, { report: queue.seen() });
    if (url.pathname === "/tasks/team" && method === "POST") {
      const json = parseJson(body);
      const id = requireString(json, "id");
      const lead = requireString(json, "lead");
      const model = optionalString(json, "model");
      if (model && !MODEL_NAME.test(model)) throw new HttpError(400, "model must be a model name or alias");
      // A retry after a lost response still returns the original assignments if
      // the model has since been retired. queue.team compares all request fields.
      const requested = optionalString(json, "effort");
      const effort = store.teamTasks(id.toLowerCase()).length ? requested : effortOrThrow(requested, lead, model);
      const tasks = await queue.team({ id, cwd: requireString(json, "cwd"),
        prompt: requireString(json, "prompt"), mode: requireString(json, "mode"), lead,
        partner: requireString(json, "partner"), permission: requireString(json, "permission"),
        ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      return sendJson(res, 200, { tasks });
    }
    if (url.pathname === "/tasks" && method === "POST") {
      const json = parseJson(body);
      const agent = typeof json.agent === "string" && json.agent ? json.agent : null;
      if (agent && !(AGENTS as readonly string[]).includes(agent)) throw new HttpError(400, `agent must be one of ${AGENTS.join(", ")}`);
      const permission = typeof json.permission === "string" && json.permission ? json.permission : null;
      const reviewer = typeof json.reviewer === "string" && json.reviewer ? json.reviewer : null;
      if (reviewer && reviewer !== "none" && !(AGENTS as readonly string[]).includes(reviewer)) throw new HttpError(400, `reviewer must be one of ${AGENTS.join(", ")}, or none`);
      const task = await sendOnce(auth.deviceId!, url.pathname, json,
        () => queue.add({ cwd: requireString(json, "cwd"), prompt: requireString(json, "prompt"), agent, permission, reviewer }),
        id => store.getTask(id));
      return sendJson(res, 200, { task });
    }
    const taskRoute = /^\/tasks\/([0-9a-fA-F-]{36})\/(start|accept|discard|cancel)$/.exec(url.pathname);
    if (taskRoute && method === "POST") {
      const [, taskId, action] = taskRoute;
      if (action === "cancel") {
        queue.cancel(taskId!);
        return sendJson(res, 200, { ok: true });
      }
      const task = action === "start" ? await queue.start(taskId!) : action === "accept" ? await queue.accept(taskId!) : await queue.discard(taskId!);
      return sendJson(res, 200, { task });
    }
    if (url.pathname === "/autopilot" && method === "GET") return sendJson(res, 200, queue.autopilot());
    if (url.pathname === "/autopilot" && method === "POST") return sendJson(res, 200, queue.setAutopilot(parseJson(body)));
    if (url.pathname === "/stats" && method === "GET") {
      const instant = (key: string): string | null => {
        const v = url.searchParams.get(key);
        if (!v) return null;
        if (Number.isNaN(Date.parse(v))) throw new HttpError(400, `${key} must be an ISO-8601 instant`);
        return new Date(v).toISOString();
      };
      return sendJson(res, 200, statsReport(store, {
        since: instant("since"),
        until: instant("until"),
        bucket: url.searchParams.get("bucket") === "month" ? "month" : "day",
        cwd: url.searchParams.get("project") || null,
      }, Date.now(), await planUsage()));
    }

    if (url.pathname === "/diagnostics" && method === "POST") {
      const saved = saveDiagnostic(parseJson(body), auth.deviceId!);
      if (saved) console.log(`diagnostic from ${auth.deviceId}: ${saved.summary} (${saved.file})`);
      return sendJson(res, 200, { ok: true, new: saved !== null });
    }
    // The phone forgets this Mac: its key is revoked here too, so a lost or reset phone can't come back.
    if (url.pathname === "/devices/me" && method === "DELETE") {
      store.removeDevice(auth.deviceId!);
      console.log(`device ${auth.deviceId} unpaired itself`);
      return sendJson(res, 200, { ok: true });
    }
    if (url.pathname === "/devices/me/push" && method === "POST") {
      const json = parseJson(body);
      if (json.token === null) {
        store.setPushToken(auth.deviceId!, null, null);
        return sendJson(res, 200, { ok: true });
      }
      if (!validToken(json.token)) throw new HttpError(400, "token must be hex");
      store.setPushToken(auth.deviceId!, json.token.toLowerCase(), environmentFrom(json.environment));
      return sendJson(res, 200, { ok: true, push: notifier.enabled });
    }
    if (url.pathname === "/devices/me/notifications" && method === "GET") {
      return sendJson(res, 200, { kinds: pushKinds(store.getDevice(auth.deviceId!)?.push_kinds) });
    }
    if (url.pathname === "/devices/me/notifications" && method === "POST") {
      const asked = parseJson(body).kinds;
      if (!asked || typeof asked !== "object" || Array.isArray(asked)) throw new HttpError(400, "kinds must be an object");
      const kinds = pushKinds(store.getDevice(auth.deviceId!)?.push_kinds);
      for (const kind of PUSH_KINDS) {
        const v = (asked as Record<string, unknown>)[kind];
        if (v === undefined) continue;
        if (typeof v !== "boolean") throw new HttpError(400, `${kind} must be true or false`);
        kinds[kind] = v;
      }
      store.setPushKinds(auth.deviceId!, JSON.stringify(kinds));
      return sendJson(res, 200, { kinds });
    }
    if (url.pathname === "/devices/me/activity" && method === "POST") {
      const json = parseJson(body);
      if (!validToken(json.token)) throw new HttpError(400, "token must be hex");
      if (json.kind === "start") store.setActivityStartToken(auth.deviceId!, json.token.toLowerCase());
      else {
        const sessionId = requireString(json, "session_id");
        if (!sessions.get(sessionId)) {
          // A card for a session that isn't this daemon's: end it on the phone, then say so (a
          // newer app puts the card away itself on hearing this).
          const ended = await notifier.endStray(auth.deviceId!, json.token.toLowerCase(), environmentFrom(json.environment)).catch(() => false);
          console.log(`[${sessionId.slice(0, 8)}] Live Activity token for a session this daemon doesn't have, from ${store.getDevice(auth.deviceId!)?.name ?? auth.deviceId}: ${ended ? "its card ended" : "its card could not be ended"}`);
          throw new HttpError(404, "no such session");
        }
        store.setActivityToken(auth.deviceId!, sessionId, json.token.toLowerCase(), environmentFrom(json.environment));
        console.log(`[${sessionId.slice(0, 8)}] Live Activity token from ${store.getDevice(auth.deviceId!)?.name ?? auth.deviceId}`);
        sessions.activityTokenArrived(sessionId);
      }
      return sendJson(res, 200, { ok: true });
    }

    const clip = /^\/captures\/([0-9a-fA-F-]{36})\/clip$/.exec(url.pathname);
    if (clip && method === "GET") {
      const row = store.getCapture(clip[1]!);
      const file = row ? clipPath(row.path) : "";
      if (!row || !fs.existsSync(file)) throw new HttpError(404, "no clip for that capture");
      res.writeHead(200, { "content-type": "video/mp4", "content-length": fs.statSync(file).size, "cache-control": "private, max-age=31536000, immutable" });
      sendFile(file, res);
      return;
    }

    const capture = /^\/captures\/([0-9a-fA-F-]{36})(?:\.png)?$/.exec(url.pathname);
    if (capture && method === "GET") {
      const row = store.getCapture(capture[1]!);
      if (!row || !fs.existsSync(row.path)) throw new HttpError(404, "no such capture");
      // The phone's small JPEG (made on the first ask for a capture shot before it existed); the PNG if that fails.
      let file = row.path;
      let type = "image/png";
      try {
        file = await servedCopy(row.path);
        type = "image/jpeg";
      } catch (err) {
        console.error(`captures: no JPEG for ${capture[1]}:`, err);
      }
      const stat = fs.statSync(file);
      res.writeHead(200, { "content-type": type, "content-length": stat.size, "cache-control": "private, max-age=31536000, immutable" });
      sendFile(file, res);
      return;
    }

    const attachmentFile = /^\/attachments\/([0-9a-fA-F-]{36})$/.exec(url.pathname);
    if (attachmentFile && method === "GET") {
      const row = store.getAttachment(attachmentFile[1]!);
      if (!row || !fs.existsSync(row.path)) throw new HttpError(404, "no such attachment");
      res.writeHead(200, {
        "content-type": row.media_type,
        "content-length": fs.statSync(row.path).size,
        "content-disposition": inlineDisposition(row.name),
        "cache-control": "private, max-age=31536000, immutable",
      });
      sendFile(row.path, res);
      return;
    }

    const attachmentPoster = /^\/attachments\/([0-9a-fA-F-]{36})\/poster$/.exec(url.pathname);
    if (attachmentPoster && method === "GET") {
      const row = store.getAttachment(attachmentPoster[1]!);
      if (!row || !isVideo(row.media_type) || !fs.existsSync(row.path)) throw new HttpError(404, "no such video");
      const file = await poster(row.path);
      if (!file) throw new HttpError(404, "no poster for this video");
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": fs.statSync(file).size, "cache-control": "private, max-age=31536000, immutable" });
      sendFile(file, res);
      return;
    }

    if (url.pathname === "/sessions" && method === "POST") {
      const json = parseJson(body);
      // The mode and the model go to the CLI's argv: only known modes, and nothing that reads as a flag.
      const mode = optionalString(json, "permission_mode");
      if (mode && !(PERMISSION_MODES as readonly string[]).includes(mode)) throw new HttpError(400, `permission_mode must be one of ${PERMISSION_MODES.join(", ")}`);
      const model = optionalString(json, "model");
      if (model && !MODEL_NAME.test(model)) throw new HttpError(400, "model must be a model name or alias");
      const attachments = attachmentsOrThrow(json);
      const prompt = attachments.length > 0 ? (optionalString(json, "prompt") ?? "") : requireString(json, "prompt");
      const agent = optionalString(json, "agent");
      if (agent && !(AGENTS as readonly string[]).includes(agent)) throw new HttpError(400, `agent must be one of ${AGENTS.join(", ")}`);
      const effort = effortOrThrow(optionalString(json, "effort"), agent, model);
      const row = await sendOnce(auth.deviceId!, url.pathname, json, () => sessions.create({
        ...(acpAgent(agent) ? { agent: acpAgent(agent)!.id } : {}),
        // No repo named: the Mac's own folder (a chat, or a task about the Mac itself).
        cwd: optionalString(json, "cwd") ?? macFolder(),
        prompt,
        ...(optionalString(json, "title") ? { title: optionalString(json, "title")! } : {}),
        ...(optionalString(json, "model") ? { model: optionalString(json, "model")! } : {}),
        ...(effort ? { effort } : {}),
        ...(optionalString(json, "permission_mode") ? { permissionMode: optionalString(json, "permission_mode")! } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }), id => sessions.get(id));
      return sendJson(res, 201, { session: row });
    }

    const m = /^\/sessions\/([0-9a-fA-F-]{36})(?:\/([a-z_]+))?$/.exec(url.pathname);
    if (m) {
      const id = m[1]!;
      const action = m[2];
      if (action && !SESSION_ACTIONS.has(action)) throw unknownRoute(method, url.pathname);
      if (action === "history" && method === "GET") {
        const before = Number(url.searchParams.get("before"));
        if (!Number.isSafeInteger(before) || before < 1) throw new HttpError(400, "invalid history cursor");
        if (!store.getSession(id)) throw new HttpError(404, "no such session");
        res.setHeader("cache-control", "no-store");
        return sendJson(res, 200, historyPage(store, id, before, url.searchParams.get("pictures") === "1"));
      }
      const row = sessions.get(id);
      if (!row) throw new HttpError(404, "no such session");

      if (!action && method === "GET") return sendJson(res, 200, { session: row, pending: sessions.pendingPermissions(id) });

      if (action === "brief" && method === "GET") return sendJson(res, 200, sessionBrief(store, id));

      if (action === "events" && method === "GET") {
        const since = Number(url.searchParams.get("since") ?? 0) || 0;
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 2000) || 2000, 5000);
        return sendJson(res, 200, { events: sessions.events(id, since, limit).map(publicEvent) });
      }

      if (method !== "POST") throw new HttpError(405, "method not allowed");
      const json = parseJson(body);

      if (action === "prompt") {
        const attachments = attachmentsOrThrow(json);
        const prompt = attachments.length > 0 ? (optionalString(json, "prompt") ?? "") : requireString(json, "prompt");
        await sendOnce(auth.deviceId!, url.pathname, json, async () => {
          await sessions.prompt(id, prompt, attachments);
          return { id };
        }, prior => ({ id: prior }));
        return sendJson(res, 202, { ok: true });
      }
      if (action === "settings") {
        const model = settable(json, "model");
        // To the CLI's argv when the child is next started, as on `POST /sessions`.
        if (model && !MODEL_NAME.test(model)) throw new HttpError(400, "model must be a model name or alias");
        const requested = settable(json, "effort");
        let effort = effortOrThrow(requested, row.agent, model === undefined ? row.model : model);
        const adapter = acpAgent(row.agent);
        if (adapter && model !== undefined && model !== row.model && requested === undefined && row.effort) {
          const target = acpCatalog(adapter.id).models.find((m) => m.value === model);
          if (!target?.efforts.includes(row.effort) || row.effort === "persistent" || row.effort === "ultra") effort = null;
        }
        const permissionMode = optionalString(json, "permission_mode");
        if (permissionMode && !(PERMISSION_MODES as readonly string[]).includes(permissionMode)) throw new HttpError(400, `permission_mode must be one of ${PERMISSION_MODES.join(", ")}`);
        if (model === undefined && effort === undefined && !permissionMode) throw new HttpError(400, "nothing to change: give model, effort or permission_mode");
        return sendJson(res, 200, {
          session: await sessions.setOptions(id, {
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(permissionMode ? { permissionMode } : {}),
          }),
        });
      }
      if (action === "permission") {
        const requestId = requireString(json, "request_id");
        const behavior = requireString(json, "behavior");
        let ok: boolean;
        if (behavior === "allow") {
          const updated = Array.isArray(json.updated_permissions) ? json.updated_permissions : undefined;
          // A changed input to run with: an `AskUserQuestion`'s questions with the user's answers (api 2).
          const input = json.updated_input;
          const updatedInput = input && typeof input === "object" && !Array.isArray(input) ? input : undefined;
          ok = sessions.answer(id, requestId, { behavior: "allow", ...(updated ? { updatedPermissions: updated } : {}), ...(updatedInput ? { updatedInput } : {}) });
        } else if (behavior === "deny") {
          ok = sessions.answer(id, requestId, { behavior: "deny", message: optionalString(json, "message") ?? "Declined on the phone." });
        } else throw new HttpError(400, "behavior must be allow or deny");
        if (!ok) throw new HttpError(409, "no such pending permission request");
        return sendJson(res, 200, { ok: true });
      }
      if (action === "interrupt") {
        if (!(await sessions.interrupt(id))) throw new HttpError(409, "session is not running");
        return sendJson(res, 200, { ok: true });
      }
      if (action === "archive") {
        if ("archived" in json && typeof json.archived !== "boolean") throw new HttpError(400, "archived must be true or false");
        return sendJson(res, 200, { session: sessions.archive(id, json.archived !== false) });
      }
      if (action === "stop") {
        return sendJson(res, 200, { ok: sessions.stop(id) });
      }
      if (action === "preview") {
        sessions.capturePreview(id).catch((err: unknown) => console.error(`[${id.slice(0, 8)}] preview failed:`, err));
        return sendJson(res, 202, { ok: true });
      }
      if (action === "pipeline") {
        const stage = requireString(json, "stage") as Stage;
        const status = requireString(json, "status") as StageStatus;
        if (!STAGES.includes(stage)) throw new HttpError(400, `stage must be one of ${STAGES.join(", ")}`);
        if (!STAGE_STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STAGE_STATUSES.join(", ")}`);
        const line: PipelineLine = {
          type: "pipeline",
          stage,
          status,
          title: requireString(json, "title"),
          ...(optionalString(json, "detail") ? { detail: optionalString(json, "detail")! } : {}),
          ...(optionalString(json, "log") ? { log: optionalString(json, "log")! } : {}),
          ...(optionalString(json, "ref") ? { ref: optionalString(json, "ref")! } : {}),
          ts: new Date().toISOString(),
        };
        return sendJson(res, 201, publicEvent(sessions.addPipeline(id, line)));
      }
    }
    throw unknownRoute(method, url.pathname);
  }

  // WebSocket feed
  // Client-to-server socket frames are small JSON control commands (subscribe, live_*); cap payload size.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    const auth = authenticate(store, req, Buffer.alloc(0));
    if (!auth.ok) {
      socket.write(`HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, auth.deviceId));
  });

  const live = new Live();
  let lan: https.Server | null = null;
  let closing = false;
  const closeServer = server.close.bind(server);
  // Stop live simulator helpers, WebSockets and the Wi-Fi listener right away: an open socket
  // would otherwise keep http.Server from emitting `close` before shutdown exits, stranding
  // vm-live / vm-touch and the simulator lease.
  server.close = ((cb?: (err?: Error) => void) => {
    if (!closing) {
      closing = true;
      clearInterval(heartbeat);
      queue.stop();
      live.stopAll();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      if (lan) {
        lan.close();
        lan.closeAllConnections?.();
      }
      server.closeAllConnections?.();
    }
    return closeServer(cb);
  }) as typeof server.close;

  wss.on("connection", (ws: WebSocket, deviceId: string) => {
    const sub = { deviceId, sessions: new Set<string>(), lastPong: Date.now() };
    subscriptions.set(ws, sub);
    // The simulator this phone is watching live, if any: one at a time.
    let watching: { udid: string; viewer: Viewer } | null = null;
    let watchGen = 0;
    const say = (o: Json) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
    const stopWatching = () => {
      watchGen++;
      if (!watching) return;
      live.of(watching.udid).leave(watching.viewer);
      watching = null;
    };
    const startWatching = async (cwd: string) => {
      stopWatching();
      const gen = watchGen;
      const name = projectConfig(cwd).preview?.simulator ?? detectedPreview(cwd)?.simulator ?? "iPhone Duo";
      const device = await findDevice(name).catch(() => null);
      if (ws.readyState !== WebSocket.OPEN || watching || watchGen !== gen) return;
      if (!device || device.state !== "Booted") return say({ type: "live", state: "off", reason: `The ${name} simulator isn't running on the Mac.` });
      const viewer: Viewer = {
        // A phone that is behind misses pictures rather than seeing old ones late.
        frame: (f) => { if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < VIEWER_BEHIND_BYTES) ws.send(f.jpeg, { binary: true }); },
        ended: (reason) => { if (watching?.viewer === viewer) watching = null; say({ type: "live", state: "off", reason }); },
        stands: (stance) => say({ type: "live", state: "stands", angle: stance.angle, orientation: stance.orientation }),
      };
      watching = { udid: device.udid, viewer };
      say({ type: "live", state: "on", simulator: device.name });
      await live.of(device.udid).watch(viewer);
    };
    ws.on("pong", () => { sub.lastPong = Date.now(); });
    ws.send(JSON.stringify({ type: "hello", ...versionFields(), sessions: sessions.list() }));
    ws.on("message", (data) => {
      let msg: Json;
      try {
        msg = JSON.parse(data.toString()) as Json;
      } catch {
        ws.send(JSON.stringify({ type: "error", message: "messages must be JSON" }));
        return;
      }
      const sessionId = typeof msg.session_id === "string" ? msg.session_id : null;
      if (msg.type === "subscribe" && sessionId) {
        const session = store.getSession(sessionId);
        if (!session) {
          ws.send(JSON.stringify({ type: "error", message: "no such session" }));
          return;
        }
        subscriptions.get(ws)?.sessions.add(sessionId);
        const since = Number(msg.since ?? 0) || 0;
        const pending = sessions.pendingPermissions(sessionId);
        const seq = session.last_seq;
        if (since === 0 && typeof msg.recent === "string" && msg.recent.length > 0 && msg.recent.length <= 64) {
          // One ordered snapshot on the same socket as the following live events.
          // The request ID distinguishes A → B → A before the first reply arrives.
          say({ type: "recent", session_id: sessionId, request_id: msg.recent, seq, pending, page: sessions.recentEvents(sessionId) });
        } else {
          // Older apps and incremental reconnects need every intervening event.
          let last = since;
          for (;;) {
            const page = sessions.events(sessionId, last, 1000);
            for (const row of page) {
              if (isLiveOnly(row)) continue;
              const event = forReplay(store, row);
              if (event) say(event);
            }
            if (page.length < 1000) break;
            last = page[page.length - 1]!.seq;
          }
          say({ type: "backlog_done", session_id: sessionId, seq, pending });
        }
        // The gauge's reading for the account, after the backlog: the session's own history may only
        // hold a reading from a window that has since reset, which would put the needle at zero.
        const meter = sessions.latestMeter(session.agent);
        if (meter) ws.send(meterMessage(meter));
      } else if (msg.type === "unsubscribe" && sessionId) {
        subscriptions.get(ws)?.sessions.delete(sessionId);
      } else if (msg.type === "live_start" && sessionId) {
        const row = sessions.get(sessionId);
        if (!row) return say({ type: "error", message: "no such session" });
        void startWatching(row.cwd);
      } else if (msg.type === "live_stop") {
        stopWatching();
      } else if (msg.type === "live_key") {
        if (!watching) return;
        void live.of(watching.udid).key(msg.key, msg.text).then((r) => {
          if (!r.ok && r.reason !== "not a key") say({ type: "live", state: "held", reason: r.reason });
        });
      } else if (msg.type === "live_move") {
        if (!watching) return;
        void live.of(watching.udid).move(msg.move).then((r) => {
          if (!r.ok && r.reason !== "not a move") say({ type: "live", state: "held", reason: r.reason });
        });
      } else if (msg.type === "live_touch") {
        if (!watching) return;
        const first = msg.phase === "down";
        void live.of(watching.udid).touch(msg.phase, msg.x, msg.y).then((r) => {
          // Said at the finger's landing only: a drag refused would say it sixty times a second.
          if (!r.ok && first) say({ type: "live", state: "held", reason: r.reason });
        });
      } else if (msg.type === "ping") {
        // The app's own ping is as good as a pong: it is there.
        sub.lastPong = Date.now();
        ws.send(JSON.stringify({ type: "pong" }));
      }
    });
    ws.on("close", () => { stopWatching(); subscriptions.delete(ws); });
  });

  sessions.on("event", (row) => {
    if (row.type === "user" || row.type === "assistant") search.schedule();
    const payload = JSON.stringify(publicEvent(row));
    for (const [ws, sub] of subscriptions) if (sub.sessions.has(row.session_id) && ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
  sessions.on("meter", (meter) => {
    const payload = meterMessage(meter);
    for (const ws of subscriptions.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
  sessions.on("session", (row) => {
    const payload = JSON.stringify({ type: "session", session: row });
    for (const ws of subscriptions.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
  // The ledger read new lines: a phone with the stats page open fetches it again. While any session
  // streams the ledger changes every second or two, so the phone hears at most once per interval.
  const STATS_NOTICE_MS = 10_000;
  let lastNotice = 0;
  let noticeTimer: NodeJS.Timeout | null = null;
  const noticeStats = () => {
    noticeTimer = null;
    lastNotice = Date.now();
    const payload = JSON.stringify({ type: "stats_changed" });
    for (const ws of subscriptions.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  };
  queue.on("changed", () => {
    const payload = JSON.stringify({ type: "tasks_changed" });
    for (const ws of subscriptions.keys()) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
  ledger?.on("changed", () => {
    if (noticeTimer) return;
    const wait = Math.max(lastNotice + STATS_NOTICE_MS - Date.now(), 0);
    noticeTimer = setTimeout(noticeStats, wait);
    noticeTimer.unref();
  });
  sessions.on("notify", (n) => void notifier.notify(n).catch((err: unknown) => console.error("push failed:", err)));
  sessions.on("activity", (a) => void notifier.activity(a).catch((err: unknown) => console.error("live activity push failed:", err)));
  // Activities a stopped daemon left on a Lock Screen: their turns are over.
  void notifier.endOrphans().catch((err: unknown) => console.error("ending stale live activities failed:", err));
  if (apnsConfigured()) console.log("push: APNs configured");
  else if (config.pushRelay) console.log(`push: through the relay at ${config.pushRelay}`);
  else console.log("push: off (set APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_PATH)");

  // Keep idle sockets alive through Tailscale Serve, and drop the ones that stopped answering.
  const heartbeat = setInterval(() => {
    for (const [ws, sub] of subscriptions) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (Date.now() - sub.lastPong > SILENT_MS) ws.terminate();
      else ws.ping();
    }
  }, 25_000);
  heartbeat.unref();

  // A port already taken (another daemon, a dev server) is said once and retried, instead of
  // an uncaught error that launchd would restart every ten seconds.
  const RETRY_LISTEN_MS = 15_000;
  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") console.error(`port ${config.port} is in use (another daemon, or something else on it): set PORT in .env, or stop it; trying again in ${RETRY_LISTEN_MS / 1000} s`);
    else console.error("listen failed:", err.message);
    setTimeout(() => server.listen(config.port, config.host), RETRY_LISTEN_MS);
  });
  server.listen(config.port, config.host, () => {
    console.log(`Vibe Machine daemon ${VERSION} on http://${config.host}:${config.port} (data: ${config.dataDir})`);
    // Each other agent's models for the New session sheet, before any session of its has run here.
    void refreshOffer(false, "codex");
    void refreshOffer(false, "antigravity");
    askClaude();
  });
  // The same routes on the Wi-Fi, over HTTPS with the pinned certificate.
  if (config.lan) {
    try {
      const tls = ensureTls();
      lan = https.createServer({ key: tls.key, cert: tls.cert });
      lan.on("request", (req, res) => {
        viaLan.add(req);
        server.emit("request", req, res);
      });
      lan.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
      lan.on("error", (err: NodeJS.ErrnoException) => {
        console.error(`lan: port ${config.lanPort} ${err.code === "EADDRINUSE" ? "is in use (set LAN_PORT in .env)" : `failed: ${err.message}`}; trying again in ${RETRY_LISTEN_MS / 1000} s`);
        setTimeout(() => lan?.listen(config.lanPort, "::"), RETRY_LISTEN_MS);
      });
      lan.listen(config.lanPort, "::", () => console.log(`on the Wi-Fi at ${lanAddress()} (certificate ${tls.fingerprint.slice(0, 16)}…)`));
    } catch (err) {
      console.error("lan: couldn't start the Wi-Fi listener:", err);
    }
  }
  return server;
}
