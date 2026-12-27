import fs from "node:fs";

/**
 * #5053: what a Claude Code seat's own transcript says became of the `/compact` an attempt wrote at `sinceMs`, in one
 * conversation (`sessionId`).
 *
 * An accepted `/compact` is not a compaction (#3389), and the seat's SessionStart(compact) report can be missing. The
 * transcript is Claude's own record. In the session's JSONL, a `/compact` that compacted leaves two entries of the same
 * `sessionId`:
 * - `{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"manual",...},"timestamp"}`;
 * - the command itself, a user entry whose string content begins `<command-name>/compact</command-name>`. Claude Code
 *   writes it after the boundary, with the time the command was submitted, so entries are compared by `timestamp`,
 *   never by their order in the file.
 *
 * Only that pair is this attempt's compaction: a manual boundary at or after `sinceMs` with this conversation's command
 * between `sinceMs` and the boundary. An automatic boundary (Claude Code's own compaction), a boundary older than the
 * write, an entry of another conversation, or a tool result that merely mentions "/compact" is not.
 *
 * The file is read back from its end in chunks, stopping once this conversation's entries reach back to `sinceMs`, and at
 * most `maxBytes` in all, so a multi-GB conversation costs a bounded read: a compaction followed by a long stretch of
 * output, or by one very long line (a large tool result), is still found. Evidence counts only when this conversation's
 * readable entries reach back to `sinceMs`: a read that stops at the cap first, a file that was replaced or cut, or a path
 * that holds another conversation is `unknown`, never an answer.
 *
 * The answers:
 * - `compacted`: the pair above (`observedAt` is the boundary's time).
 * - `ran_without_boundary`: this conversation's command at or after `sinceMs` with no manual boundary after it
 *   (`observedAt` is the newest such command's time). The caller decides how long to give it.
 * - `not_run`: neither, and the read reached back to `sinceMs`. The command may still be queued or running.
 * - `unknown`: no transcript or conversation id, a file that can't be read, or a read that doesn't reach back.
 */
export type CompactTranscriptEvidence =
  | { state: "compacted"; observedAt: number }
  | { state: "ran_without_boundary"; observedAt: number }
  | { state: "not_run" }
  | { state: "unknown"; detail: string };

/** The most a read goes back from the end of the file, in all. */
export const COMPACT_EVIDENCE_MAX_BYTES_DEFAULT = 64 * 1024 * 1024;
/** One backward read. A read stops at the first chunk that reaches back far enough, so a recent write costs one chunk. */
const CHUNK_BYTES = 4 * 1024 * 1024;
const COMMAND_TAG = "<command-name>/compact</command-name>";

interface TranscriptEntry { type?: unknown; subtype?: unknown; timestamp?: unknown; sessionId?: unknown;
  compactMetadata?: { trigger?: unknown }; message?: { content?: unknown } }
type BackRead = { entries: Array<{ at: number; entry: TranscriptEntry }>; reachedBack: boolean } | { unknown: string };

/** This conversation's entries at or after `sinceMs`, read back from the end of the file in chunks until one of its
 *  entries is older than `sinceMs` (`reachedBack`), the file's start, or `maxBytes`. A line split by a chunk is joined with
 *  the rest of it from the next chunk, so a line longer than a chunk is read whole; one cut by the cap or by the start of
 *  a partial file is not an entry. */
function readConversationBack(transcriptPath: string, sinceMs: number, sessionId: string, maxBytes: number): BackRead {
  let fd: number | undefined;
  try {
    fd = fs.openSync(transcriptPath, "r");
    let position = fs.fstatSync(fd).size;
    const floor = Math.max(0, position - maxBytes);
    const entries: Array<{ at: number; entry: TranscriptEntry }> = [];
    // Bytes of the line that runs past the start of the chunk read last (the start of the next line, in file order).
    let carry: Buffer = Buffer.alloc(0);
    let earliest: number | undefined;
    while (position > floor) {
      const length = Math.min(CHUNK_BYTES, position - floor);
      const start = position - length;
      const chunk = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const n = fs.readSync(fd, chunk, read, length - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      position = start;
      let text = Buffer.concat([chunk.subarray(0, read), carry]);
      // Everything before the chunk's first newline belongs to a line that starts further back: keep it for the next read.
      const firstBreak = position > 0 ? text.indexOf(0x0a) : -1;
      if (position > 0) {
        if (firstBreak < 0) { carry = text; continue; }
        carry = text.subarray(0, firstBreak);
        text = text.subarray(firstBreak + 1);
      }
      for (const line of text.toString("utf8").split("\n")) {
        if (!line) continue;
        let entry: TranscriptEntry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.sessionId !== sessionId) continue;
        const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
        if (!Number.isFinite(at)) continue;
        if (earliest === undefined || at < earliest) earliest = at;
        if (at >= sinceMs) entries.push({ at, entry });
      }
      // Strictly older: the /compact command can carry `sinceMs` itself, and its boundary, written before it in the file,
      // may be in the carry or the chunk before.
      if (earliest !== undefined && earliest < sinceMs) return { entries, reachedBack: true };
    }
    // Read to the file's start, an entry at the write's own time is as far back as there is. Stopped at a positive byte
    // floor, only a strictly older entry shows the read is complete: an equal-time command's boundary, written before it,
    // can lie past the floor.
    return { entries, reachedBack: earliest !== undefined && (earliest < sinceMs || (earliest === sinceMs && floor === 0)) };
  } catch (error) {
    return { unknown: `transcript unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

export function compactEvidenceSince(
  transcriptPath: string | null | undefined,
  sinceMs: number,
  opts: { sessionId?: string | null; maxBytes?: number } = {},
): CompactTranscriptEvidence {
  if (!transcriptPath) return { state: "unknown", detail: "no transcript" };
  const sessionId = opts.sessionId;
  if (!sessionId) return { state: "unknown", detail: "no conversation id for this attempt" };
  const read = readConversationBack(transcriptPath, sinceMs, sessionId, opts.maxBytes ?? COMPACT_EVIDENCE_MAX_BYTES_DEFAULT);
  if ("unknown" in read) return { state: "unknown", detail: read.unknown };
  if (!read.reachedBack) {
    return { state: "unknown", detail: "this conversation's readable transcript doesn't reach back to the /compact write" };
  }
  const boundaries: number[] = [];
  const commands: number[] = [];
  for (const { at, entry } of read.entries) {
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      if (entry.compactMetadata?.trigger === "manual") boundaries.push(at);
    } else if (entry.type === "user" && typeof entry.message?.content === "string" && entry.message.content.trimStart().startsWith(COMMAND_TAG)) {
      commands.push(at);
    }
  }
  boundaries.sort((a, b) => a - b);
  commands.sort((a, b) => a - b);
  const paired = boundaries.find((b) => commands.some((c) => c <= b));
  if (paired !== undefined) return { state: "compacted", observedAt: paired };
  const newestCommand = commands[commands.length - 1];
  if (newestCommand !== undefined) return { state: "ran_without_boundary", observedAt: newestCommand };
  return { state: "not_run" };
}

/** #5231: every compaction of this conversation at or after `sinceMs`, manual or Claude Code's own (`auto`), oldest
 *  first, read under the same bound and rule as compactEvidenceSince: a count only when the read reaches back to
 *  `sinceMs`, so a partial read is `unknown`, never a smaller count. */
export type CompactBoundaries =
  | { state: "read"; boundaries: Array<{ at: number; trigger: string }> }
  | { state: "unknown"; detail: string };

export function compactBoundariesSince(
  transcriptPath: string | null | undefined,
  sinceMs: number,
  opts: { sessionId?: string | null; maxBytes?: number } = {},
): CompactBoundaries {
  if (!transcriptPath) return { state: "unknown", detail: "no transcript" };
  if (!opts.sessionId) return { state: "unknown", detail: "no conversation id" };
  const read = readConversationBack(transcriptPath, sinceMs, opts.sessionId, opts.maxBytes ?? COMPACT_EVIDENCE_MAX_BYTES_DEFAULT);
  if ("unknown" in read) return { state: "unknown", detail: read.unknown };
  if (!read.reachedBack) return { state: "unknown", detail: "this conversation's readable transcript doesn't reach back that far" };
  const boundaries = read.entries
    .filter(({ entry }) => entry.type === "system" && entry.subtype === "compact_boundary")
    .map(({ at, entry }) => ({ at, trigger: typeof entry.compactMetadata?.trigger === "string" ? entry.compactMetadata.trigger : "unknown" }))
    .sort((a, b) => a.at - b.at);
  return { state: "read", boundaries };
}
