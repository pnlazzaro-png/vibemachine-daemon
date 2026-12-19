// The board reads one selected session at a time. Return only visible conversation text,
// never tool inputs, tool results, thinking, images or nested agent instructions.
import type { Store } from "./db.js";
import { redactSecrets } from "./turnactivity.js";

interface SessionBrief {
  prompt: string | null;
  reply: string | null;
  tool: string | null;
}

function excerpt(text: string, limit: number): string {
  const clean = redactSecrets(text.trim());
  // A split emoji would put an unpaired surrogate on the wire. JSONDecoder rejects
  // the whole brief in that case, including the other party's answer.
  return clean.length > limit ? clean.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + "…" : clean;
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
    const event = JSON.parse(row.json as string);
    if (event.parent_tool_use_id || event.isMeta || event.isSidechain) continue;
    const content: unknown = event.message?.content;
    const blocks: Array<{ type?: string; name?: string; text?: string }> = Array.isArray(content) ? content.filter((b) => b && typeof b === "object") : [];
    if (blocks.some((b) => b.type === "tool_result")) continue;
    const text = (typeof content === "string" ? content : blocks
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text).join("\n")).trim();
    if (event.type === "user") {
      if (/^<(?:system-reminder|local-command|command-|task-notification)|^\[Request interrupted/.test(text)) continue;
      // Keep the user's words in place of the queue's worktree and review instructions.
      // A follow-up in the same session should still show its own text.
      if (text) {
        const assignment = /^You are (?:working in a git worktree|reviewing another agent's work in a git worktree)/.test(text)
          ? store.taskForSession(id)?.prompt : undefined;
        brief.prompt = excerpt(assignment && text.endsWith(assignment) ? assignment : text, 600);
      }
      if (text || blocks.some((b) => b.type === "image" || b.type === "attachment")) break;
    } else {
      if (!brief.reply && text) brief.reply = excerpt(text, 1200);
      const tool = blocks.findLast((b) => b.type === "tool_use" && typeof b.name === "string");
      if (!brief.tool && tool?.name) brief.tool = excerpt(tool.name, 80);
    }
  }
  return brief;
}
