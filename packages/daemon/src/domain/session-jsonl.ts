// Seat-handover boot recap — the shared provider-JSONL role/content reader. Reads a
// KNOWN provider session-transcript path (claude sidecar `transcript_path` / codex `rollout_path`)
// into the last-N {role, content} exchanges for the successor's boot recap. DEFENSIVE / honest-degraded
// by contract: metadata lines, thinking/tool_use-only messages, and unparseable lines carry no user
// text and are silently skipped; a missing/corrupt file yields [] and NEVER throws (a boot recap must
// never crash the successor). Ownership: dev-planner ruled this the shared parser (their rig-ask L2
// only greps raw lines); it may consume this later if L2 upgrades to structured excerpts.
//
// Grounded at source on the real claude-projects line shape:
//   {type:"user"|"assistant", message:{role, content}} where content is a STRING or an array of
//   {type:"text"|"thinking"|"tool_use", text?} blocks (only "text" carries user-visible content).
// Codex rollout lines use {payload:{type:"message", role, content}} — handled by the same reader.
import { openSync, fstatSync, readSync, closeSync } from "node:fs";

export interface JsonlExchange {
  role: string;
  content: string;
}

/** Extract the user-visible text from a message `content` field (string, or an array of blocks —
 *  join `text` blocks, plus Codex input_text/output_text when requested; skip thinking/tool_use). Returns "" when there is no text. */
function extractText(content: unknown, codex = false): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text: string } => {
        if (!block || typeof block !== "object") return false;
        const { type, text } = block as { type?: unknown; text?: unknown };
        const visible = type === "text" || (codex && (type === "input_text" || type === "output_text"));
        return visible && typeof text === "string";
      })
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

/** The context Codex adds to a user message itself (the AGENTS.md instructions and the environment), not something a person
 *  or agent typed. Codex adds it at the start and again after a compaction, just before the last real user message, so it
 *  would otherwise fill a recap. A rollout labels each content block's origin (`content_item_kinds`, one per block): only a
 *  block labelled as this context is left out. Text whose origin isn't shown that way is kept: a record without labels, with
 *  a different number of labels than blocks, or with a label that isn't one of these. The text alone can't show where it
 *  came from (a person can type or quote these tags), so an older record's recap may keep some of Codex's context, and
 *  never loses what a person wrote. */
const CODEX_CONTEXT_KINDS = new Set(["agents_md.instructions", "environments.environment_context"]);

/** A Codex user message's content without the blocks its labels show Codex added as context. */
function withoutCodexContext(content: unknown, metadata: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const kinds = (metadata as { content_item_kinds?: unknown } | null | undefined)?.content_item_kinds;
  if (!Array.isArray(kinds) || kinds.length !== content.length) return content;
  return content.filter((_, i) => !(typeof kinds[i] === "string" && CODEX_CONTEXT_KINDS.has(kinds[i] as string)));
}

/** Interpret ONE parsed JSONL object as an exchange, or null if it carries no user-visible message
 *  (metadata, thinking/tool_use-only, unrecognized shape), or is text the harness added rather than a turn. */
export function toExchange(obj: unknown): JsonlExchange | null {
  if (!obj || typeof obj !== "object") return null;
  const o = obj as Record<string, unknown>;
  // Claude Code records a request that arrives while it's busy (a peer's `rig send`, a person typing mid-turn) as a
  // queued_command attachment; its only other copy is in an api-request-blob line, left out below. A person's prompt
  // (origin "human") is their turn. Other queued commands, such as task notifications, are the harness's own.
  const attachment = o.attachment as { type?: unknown; commandMode?: unknown; origin?: { kind?: unknown } | null; prompt?: unknown } | undefined;
  if (o.type === "attachment" && attachment?.type === "queued_command") {
    if (attachment.commandMode !== "prompt" || attachment.origin?.kind !== "human") return null;
    const content = extractText(attachment.prompt);
    return content.length > 0 ? { role: "user", content } : null;
  }
  // claude-projects: {type:"user"|"assistant", message:{role, content}}
  const msg = o.message as { role?: unknown; content?: unknown } | undefined;
  if (msg && typeof msg.role === "string") {
    // Claude Code also copies each request it sends into the record ("api-request-blob" lines: system reminders,
    // CLAUDE.md, the environment), and marks the user lines it makes itself with isMeta. Neither is a turn.
    if ((typeof o.type === "string" && o.type !== "user" && o.type !== "assistant") || o.isMeta === true) return null;
    const content = extractText(msg.content);
    return content.length > 0 ? { role: msg.role, content } : null;
  }
  // codex rollout: {payload:{type:"message", role, content}}; developer and system messages are Codex's own instructions.
  const payload = o.payload as { type?: unknown; role?: unknown; content?: unknown; internal_chat_message_metadata_passthrough?: unknown } | undefined;
  if (payload && payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
    const content = extractText(payload.role === "user"
      ? withoutCodexContext(payload.content, payload.internal_chat_message_metadata_passthrough) : payload.content, true);
    return content.length > 0 ? { role: payload.role, content } : null;
  }
  return null;
}

/** Read complete lines newest-first; join bytes before UTF-8 decoding, including long records. */
function* readLinesBackwards(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    let position = fstatSync(fd).size;
    let fragments: Buffer[] = [];
    while (position > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, position));
      position -= chunk.length;
      let read = 0;
      while (read < chunk.length) {
        const count = readSync(fd, chunk, read, chunk.length - read, position + read);
        if (count === 0) throw new Error("transcript changed before the recap read completed");
        read += count;
      }
      let end = chunk.length;
      while (end > 0) {
        const newline = chunk.lastIndexOf(10, end - 1);
        if (newline === -1) break;
        const tail = chunk.subarray(newline + 1, end);
        yield (fragments.length ? Buffer.concat([tail, ...fragments.reverse()]) : tail).toString("utf8");
        fragments = [];
        end = newline;
      }
      if (end > 0) fragments.push(chunk.subarray(0, end));
    }
    if (fragments.length) yield Buffer.concat(fragments.reverse()).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse the LAST `n` visible exchanges without reading the whole provider session transcript.
 * Memory follows the selected exchanges and longest visited line, not the whole file.
 * Honest-degraded: any read/decoding failure returns []; never return a partial recap.
 * Unparseable/metadata/text-less lines are skipped, as before.
 */
export function parseJsonlExchanges(path: string, n: number): JsonlExchange[] {
  if (n <= 0) return [];
  const exchanges: JsonlExchange[] = [];
  try {
    for (const line of readLinesBackwards(path)) {
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue; // corrupt/blank line — skip, never throw
      }
      const ex = toExchange(obj);
      if (ex && exchanges.push(ex) >= n) break;
    }
  } catch {
    return [];
  }
  return exchanges.reverse();
}
