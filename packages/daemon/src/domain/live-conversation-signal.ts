import type Database from "better-sqlite3";

/** #4839: how close an OpenRig delivery to a seat must be to a prompt the seat's prompt hook reported for the prompt to
 *  be that delivery rather than someone typing. A delivered message reaches the hook within about a second. */
export const TYPED_PROMPT_DELIVERY_WINDOW_MS = 10_000;

/** `events.created_at` is SQLite's `datetime('now')`: UTC to the second, without a zone. */
const sqliteTime = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().slice(0, 19).replace("T", " ");
const parseRecorded = (value: unknown): number => typeof value === "string" ? Date.parse(`${value.replace(" ", "T")}Z`) : Number.NaN;
const parseIso = (value: unknown): number => typeof value === "string" ? Date.parse(value) : Number.NaN;

/** #4839: when a person or the operator agent last reached a seat, at or after `sinceMs`. Two records count:
 *  - a delivered outbox row from a person or the operator agent: an attributed `rig send`, a queue row's wake (its sender
 *    is the row's source) and a gateway answer's wake;
 *  - a prompt the seat's own prompt hook reported (`transport.prompt_observation`) with no OpenRig delivery to that seat
 *    (a delivered outbox row or a written send's `transport.delivery_evidence`) within `TYPED_PROMPT_DELIVERY_WINDOW_MS`
 *    of it: someone typed it into the seat's terminal.
 *  A send with no derived sender and messages from other agents or from OpenRig itself don't count. */
export function createLastConversationMessageAt(
  db: Database.Database,
  opts: { isPerson: (address: string) => boolean; operatorSession: () => string | null },
): (sessionName: string, sinceMs: number) => number | null {
  const recent = db.prepare(`SELECT sender_session AS sender, MAX(delivered_at) AS at FROM outbox_entries
    WHERE destination_session = ? AND delivered_at IS NOT NULL AND delivered_at >= ? GROUP BY sender_session`);
  const delivered = db.prepare(`SELECT delivered_at AS at FROM outbox_entries
    WHERE destination_session = ? AND delivered_at IS NOT NULL AND delivered_at >= ?`);
  // Events after the last one recorded before a time, walked from the newest: only the window is read.
  const since = (type: string, field: string) => db.prepare(`SELECT json_extract(payload, '${field}') AS at, created_at AS recorded
    FROM events WHERE seq > COALESCE((SELECT seq FROM events WHERE created_at < ? ORDER BY seq DESC LIMIT 1), 0)
      AND type = '${type}' AND json_extract(payload, '$.sessionName') = ?`);
  const prompts = since("transport.prompt_observation", "$.observedAt");
  const written = since("transport.delivery_evidence", "$.writtenAt");
  return (sessionName, sinceMs) => {
    const operator = opts.operatorSession();
    let latest: number | null = null;
    const note = (at: number) => { if (Number.isFinite(at) && at >= sinceMs && (latest === null || at > latest)) latest = at; };
    for (const row of recent.all(sessionName, new Date(sinceMs).toISOString()) as Array<{ sender: string; at: string }>) {
      if (row.sender === operator || opts.isPerson(row.sender)) note(Date.parse(row.at));
    }
    // A minute of slack for a hook reported a little after it ran.
    const bound = sinceMs - 60_000;
    const typed = prompts.all(sqliteTime(bound), sessionName) as Array<{ at: unknown; recorded: unknown }>;
    if (typed.length > 0) {
      const from = bound - TYPED_PROMPT_DELIVERY_WINDOW_MS;
      const deliveries = [
        ...(delivered.all(sessionName, new Date(from).toISOString()) as Array<{ at: unknown }>).map((row) => parseIso(row.at)),
        ...(written.all(sqliteTime(from), sessionName) as Array<{ at: unknown }>).map((row) => parseIso(row.at)),
      ].filter(Number.isFinite);
      for (const row of typed) {
        const at = typeof row.at === "string" ? parseIso(row.at) : parseRecorded(row.recorded);
        if (!deliveries.some((d) => Math.abs(d - at) <= TYPED_PROMPT_DELIVERY_WINDOW_MS)) note(at);
      }
    }
    return latest;
  };
}
