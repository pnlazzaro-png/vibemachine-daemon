// The board reads one selected session at a time. Return only visible conversation text,
// never tool inputs, tool results, thinking, images or nested agent instructions.
import type { Store } from "./db.js";
import { redactSecrets } from "./turnactivity.js";

interface SessionBrief {
  prompt: string | null;
  reply: string | null;
  tool: string | null;
}

function excerpt(clean: string, limit: number): string {
  // A split emoji would put an unpaired surrogate on the wire. JSONDecoder rejects
  // the whole brief in that case, including the other party's answer.
  return clean.length > limit ? clean.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…" : clean;
}

/** Only the main conversation. A "user" event can also be an internal instruction,
 * a tool result, or a picture. Apply the same rules to the preview and search,
 * including redaction before either takes a snippet out of context. */
export function conversationMessage(store: Store, id: string, json: string) {
  const event = JSON.parse(json);
  if (event?.type !== "user" && event?.type !== "assistant") return;
  if (event.parent_tool_use_id || event.isMeta || event.isSynthetic || event.isSidechain || event.isCompactSummary) return;
  const role: "user" | "assistant" = event.type;
  const content: unknown = event.message?.content;
  const blocks: Array<{ type?: string; name?: string; text?: string }> = Array.isArray(content) ? content.filter((b) => b && typeof b === "object") : [];
  if (blocks.some((b) => b.type === "tool_result")) return;
  const parts = typeof content === "string" ? [content] : blocks.flatMap((b) =>
    b.type === "text" && typeof b.text === "string" ? [b.text] : []);
  const internal = /^<(?:system-reminder|local-command|command-|task-notification)|^\[(?:Request interrupted|Image:)/;
  let text = parts.filter((part) => role !== "user" || !internal.test(part.trimStart())).join("\n").trim();
  if (role === "user" && /^You are (?:working|reviewing another agent's work) in a git worktree/.test(text)) {
    // A provider can echo the assignment before the queue has linked its session.
    const prompt = store.taskForSession(id)?.prompt.trim();
    if (prompt && text.endsWith(prompt)) text = prompt;
    else text = /\n\n(?:Task|The task was): ([\s\S]*)/.exec(text)?.[1]?.trim() ?? text;
  }
  text = redactSecrets(text);
  const tool = blocks.findLast((b) => b.type === "tool_use" && typeof b.name === "string");
  const attachment = blocks.some((b) => b.type === "image" || b.type === "attachment");
  return { role, text, tool: tool?.name, attachment };
}

export function sessionBrief(store: Store, id: string): SessionBrief {
  const brief: SessionBrief = { prompt: null, reply: null, tool: null };
  // Limit the *search* too. A session can have hundreds of thousands of token deltas.
  // Keep the session index usable and bound the bytes copied out of SQLite.
  const rows = store.db.prepare(`
    SELECT type, CASE WHEN length(CAST(json AS BLOB)) <= 131072 THEN json END AS json FROM (
      SELECT seq, type, json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 2000
    ) WHERE type IN ('user', 'assistant')
    ORDER BY seq DESC LIMIT 48
  `).iterate(id);
  for (const row of rows) {
    // A large attachment may be the start of the current turn. Never pair the
    // response after it with an earlier prompt or return that earlier reply.
    if (row.json == null) {
      if (row.type === "user") break;
      continue;
    }
    const message = conversationMessage(store, id, row.json as string);
    if (!message) continue;
    const { role, text, tool, attachment } = message;
    if (role === "user") {
      if (text) brief.prompt = excerpt(text, 600);
      if (text || attachment) break;
    } else {
      if (!brief.reply && text) brief.reply = excerpt(text, 1200);
      if (!brief.tool && tool) brief.tool = excerpt(redactSecrets(tool.trim()), 80);
    }
  }
  return brief;
}
