// Which native conversation a record (a Claude transcript, a Codex rollout or a pi transcript) belongs to, read from the record itself: the one rule
// for every reader that must not credit or serve another conversation's record (the raw native-record routes and the overhead read).
//   Codex: the record's first line is its session_meta, and its payload.id is the conversation's id; any other first line identifies nothing.
//   Pi: the record's first line is its session header, and its id is the conversation's id; any other first line identifies nothing.
//   Claude: the first line that carries a sessionId names the conversation.
// Records are append-only, so the identity is read once, from the start of the file.

/** The native id one line gives, in file order: a string (possibly "", which matches no id) once the record is identified,
 *  undefined while it isn't yet (a Claude line without a sessionId). For Codex and pi the first line always decides. */
export function nativeIdFromLine(line: string, runtime: string): string | undefined {
  let row: { type?: unknown; payload?: { id?: unknown }; sessionId?: unknown; id?: unknown } | undefined;
  try { row = JSON.parse(line); } catch { /* an unreadable line: Codex's or pi's first line then identifies nothing */ }
  if (runtime === "codex") return row?.type === "session_meta" && typeof row.payload?.id === "string" ? row.payload.id : "";
  if (runtime === "pi") return row?.type === "session" && typeof row.id === "string" ? row.id : "";
  return typeof row?.sessionId === "string" ? row.sessionId : undefined;
}
