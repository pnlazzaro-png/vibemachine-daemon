// A phone opening a session needs the end of its stream first. An older page has
// exactly the same shape as the first, with a strictly decreasing exclusive cursor.
import type { EventRow, Store } from "./db.js";
import { trimForRelay } from "./trim.js";

export const PAGE_EVENTS = 400;
const PAGE_PICTURES = 600;
export const PAGE_BYTES = 1024 * 1024;

export function publicEvent(row: EventRow) {
  return { type: "event", session_id: row.session_id, seq: row.seq, ts: row.ts, event: trimForRelay(JSON.parse(row.json)) };
}

/** Never ask the phone to fetch a picture that aged out on the Mac. A build's
 * textual preview line and the tool which read an image stay in the transcript. */
export function forReplay(store: Store, row: EventRow) {
  const message = publicEvent(row);
  if (row.type !== "preview" && row.type !== "look") return message;
  const event = message.event as Record<string, unknown>;
  const gone = (part: unknown) => {
    const id = (part as { id?: string } | null)?.id;
    return typeof id === "string" && !store.getCapture(id);
  };
  if (row.type === "look" && gone(event.capture)) return null;
  if (gone(event.before)) delete event.before;
  if (gone(event.after)) {
    delete event.after;
    delete event.clip;
    delete event.changes;
    if (!event.before) event.note = "Preview removed from the Mac.";
  }
  return message;
}

// A whole turn can contain hundreds of pictures interleaved with megabytes of
// tool output. Page the gallery separately, without sending that output or any
// image bytes. Ignore removed pictures even if they fill an entire page.
const availableLook = "EXISTS (SELECT 1 FROM captures WHERE id = json_extract(events.json,'$.capture.id'))";
const pictures = `type IN ('preview','look') AND (
  (type = 'look' AND ${availableLook}) OR
  (type = 'preview' AND EXISTS (SELECT 1 FROM captures WHERE id IN (
    json_extract(events.json,'$.after.id'), json_extract(events.json,'$.before.id')))))`;
const transcript = `type != 'stream_event' AND NOT (type = 'system' AND subtype IS 'thinking_tokens')
  AND (type != 'look' OR ${availableLook})`;

export function historyPage(store: Store, session: string, before = Number.MAX_SAFE_INTEGER, picturesOnly = false) {
  // Match the partial index. A read of the tail must not walk tens of thousands
  // of streaming fragments. Iterate so a batch of long tool results stays small.
  const limit = picturesOnly ? PAGE_PICTURES : PAGE_EVENTS;
  const rows = store.db.prepare(`SELECT * FROM events
    WHERE session_id = ? AND seq < ? AND ${picturesOnly ? pictures : transcript}
    ORDER BY seq DESC LIMIT ?`).iterate(session, before, limit + 1);
  const events = [];
  let cursor = before;
  let bytes = 0;
  let count = 0;
  let earlier: number | null = null;
  for (const raw of rows) {
    const row = raw as unknown as EventRow;
    const size = Buffer.byteLength(row.json);
    // Always admit a first row, even if that single tool result exceeds our target.
    if (cursor !== before && (bytes + size > PAGE_BYTES || count === limit)) {
      earlier = cursor;
      break;
    }
    const event = forReplay(store, row);
    if (event) events.push(event);
    count++;
    cursor = row.seq;
    bytes += size;
  }
  // A cut in the middle of a turn must not renumber later prompts or charge a
  // whole session's cumulative cost to the first result the phone sees.
  const prior = earlier === null || picturesOnly ? undefined : store.db.prepare(`SELECT count(*) AS turns
    FROM events WHERE session_id = ? AND seq < ?
      AND (type = 'result' OR (type = 'host' AND subtype = 'turn_ended'))`).get(session, earlier);
  const previous = earlier === null || !prior?.turns ? undefined : store.db.prepare(`SELECT json_extract(json, '$.total_cost_usd') AS cost
    FROM events WHERE session_id = ? AND seq < ? AND type = 'result'
      AND json_type(json, '$.total_cost_usd') IN ('real','integer') ORDER BY seq DESC LIMIT 1`).get(session, earlier);
  const earlierPictures = earlier !== null && (picturesOnly || !!store.db.prepare(
    `SELECT 1 FROM events WHERE session_id = ? AND seq < ? AND ${pictures} ORDER BY seq DESC LIMIT 1`
  ).get(session, earlier));
  return {
    events: events.reverse(), earlier, earlier_pictures: earlierPictures, turn_offset: Number(prior?.turns ?? 0),
    previous_cost: previous && typeof previous.cost === "number" ? previous.cost : null,
  };
}
