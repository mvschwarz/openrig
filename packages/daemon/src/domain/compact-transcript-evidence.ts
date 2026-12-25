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
 * The file is read from its end, at most `maxBytes`, so a long conversation costs one bounded read. Evidence counts only
 * when this conversation's readable entries reach back to `sinceMs`: a partial tail, a file that was replaced or cut,
 * or a path that holds another conversation is `unknown`, never an answer.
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

export const COMPACT_EVIDENCE_MAX_BYTES_DEFAULT = 8 * 1024 * 1024;
const COMMAND_TAG = "<command-name>/compact</command-name>";

export function compactEvidenceSince(
  transcriptPath: string | null | undefined,
  sinceMs: number,
  opts: { sessionId?: string | null; maxBytes?: number } = {},
): CompactTranscriptEvidence {
  if (!transcriptPath) return { state: "unknown", detail: "no transcript" };
  const sessionId = opts.sessionId;
  if (!sessionId) return { state: "unknown", detail: "no conversation id for this attempt" };
  const maxBytes = opts.maxBytes ?? COMPACT_EVIDENCE_MAX_BYTES_DEFAULT;
  let text: string;
  let fromStart: boolean;
  let fd: number | undefined;
  try {
    fd = fs.openSync(transcriptPath, "r");
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const start = size - length;
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buffer, read, length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    text = buffer.subarray(0, read).toString("utf8");
    fromStart = start === 0;
  } catch (error) {
    return { state: "unknown", detail: `transcript unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
  }

  const lines = text.split("\n");
  // A read that began mid-file starts mid-line: that first piece is not an entry.
  if (!fromStart) lines.shift();
  let earliest: number | undefined;
  const boundaries: number[] = [];
  const commands: number[] = [];
  for (const line of lines) {
    if (!line) continue;
    let entry: { type?: unknown; subtype?: unknown; timestamp?: unknown; sessionId?: unknown;
      compactMetadata?: { trigger?: unknown }; message?: { content?: unknown } };
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.sessionId !== sessionId) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(at)) continue;
    if (earliest === undefined || at < earliest) earliest = at;
    if (at < sinceMs) continue;
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      if (entry.compactMetadata?.trigger === "manual") boundaries.push(at);
    } else if (entry.type === "user" && typeof entry.message?.content === "string" && entry.message.content.trimStart().startsWith(COMMAND_TAG)) {
      commands.push(at);
    }
  }
  if (earliest === undefined || earliest > sinceMs) {
    return { state: "unknown", detail: "this conversation's readable transcript doesn't reach back to the /compact write" };
  }
  boundaries.sort((a, b) => a - b);
  commands.sort((a, b) => a - b);
  const paired = boundaries.find((b) => commands.some((c) => c <= b));
  if (paired !== undefined) return { state: "compacted", observedAt: paired };
  const newestCommand = commands[commands.length - 1];
  if (newestCommand !== undefined) return { state: "ran_without_boundary", observedAt: newestCommand };
  return { state: "not_run" };
}
