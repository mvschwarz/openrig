// A person's Needs you notes: what OpenRig has learned to bring this person, how, and what not to, in plain words with the
// evidence behind each principle. One folder per person beside the participants file (<home>/gateway/notes/<id>/): the notes
// (notes.md), an append-only archive of dated observations and retired principles (archive.md), and a short version history
// (history.json) so any change can be undone. Each change has its own id (its revision): the update telling the person about it
// carries that id, and undoing it undoes that change or nothing, whatever text an earlier version had.
//
// The participants file keeps the person's own hand-written policy; these notes sit beside it, labelled as learned. Agents read
// both before raising a card (messaging-the-human). Nothing here enforces them: they're routing context, never a permission.
// Any teammate may read a person's notes.

import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getOpenRigHome } from "../../openrig-compat.js";
import { ENTITY_ID_PATTERN, atomicWrite } from "./human-registry.js";

/** What a distill aims at: about one screen (the LEARNED.md core). */
export const NOTES_TARGET_BYTES = 3072;
/** Past this a distill is refused; the person's own edit never is. */
export const NOTES_MAX_BYTES = 6144;
/** Earlier versions kept for Undo. */
export const NOTES_HISTORY_KEEP = 10;

/** The person's own edit, a hand edit by someone else (a teammate, an agent), the Operator's distill, or an undo. */
export type NotesChangeKind = "person" | "edit" | "distill" | "undo";
export interface NotesChange { revision: string; at: string; by: string; kind: NotesChangeKind; reason: string }
export interface NotesVersion extends NotesChange { text: string }

/** The person's last own edit, kept past the earlier versions: their words win over any distill. */
export interface OwnEdit { revision: string; at: string; text: string }
interface HistoryFile { version: 1; current: NotesChange | null; earlier: NotesVersion[]; observedAt?: string | null; own?: OwnEdit | null }

export type ReadPersonNotesResult =
  | { ok: true; personId: string; exists: boolean; text: string; revision: string; bytes: number; last: NotesChange | null; history: NotesVersion[];
      /** When a distill last looked, changed or not: the next signals start there. */ observedAt: string | null; own: OwnEdit | null; path: string; archivePath: string }
  | { ok: false; code: "bad_id" | "unreadable"; error: string };

export type WritePersonNotesResult =
  | { ok: true; changed: boolean; revision: string; previous: string }
  | { ok: false; code: "bad_id" | "stale" | "too_long" | "nothing_to_undo" | "unreadable" | "write_failed"; error: string };

/** Notes with no recorded change (written by hand into the file): their text's hash; none at all: "". */
export const notesRevision = (text: string): string => (text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : "");
/** A change's own id: never the same for two changes, even to the same text, and never "" (empty notes are a change too). */
const changeId = (text: string, at: string, by: string, previous: string): string =>
  createHash("sha256").update([text, at, by, previous, String(Math.random())].join("\0")).digest("hex").slice(0, 16);

export function personNotesPaths(personId: string, home: string = getOpenRigHome()) {
  const dir = join(home, "gateway", "notes", personId);
  return { dir, notes: join(dir, "notes.md"), archive: join(dir, "archive.md"), history: join(dir, "history.json") };
}

const badId = (personId: string) => typeof personId !== "string" || !ENTITY_ID_PATTERN.test(personId);
const oneLine = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

function readHistory(path: string): HistoryFile | string {
  if (!existsSync(path)) return { version: 1, current: null, earlier: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as HistoryFile;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.earlier)) return `the notes history at ${path} isn't a version 1 history`;
    return raw;
  } catch (err) {
    return `the notes history at ${path} doesn't parse: ${(err as Error).message}`;
  }
}

/** The person's notes now, their last change and the earlier versions (oldest first). Absent notes read as empty. */
export function readPersonNotes(personId: string, home: string = getOpenRigHome()): ReadPersonNotesResult {
  if (badId(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  const paths = personNotesPaths(personId, home);
  const history = readHistory(paths.history);
  if (typeof history === "string") return { ok: false, code: "unreadable", error: history };
  let text = "";
  const exists = existsSync(paths.notes);
  if (exists) {
    try { text = readFileSync(paths.notes, "utf8"); } catch (err) { return { ok: false, code: "unreadable", error: `can't read ${paths.notes}: ${(err as Error).message}` }; }
  }
  return { ok: true, personId, exists, text, revision: history.current?.revision ?? notesRevision(text), bytes: Buffer.byteLength(text), last: history.current,
    history: history.earlier, observedAt: history.observedAt ?? null, own: history.own ?? null, path: paths.notes, archivePath: paths.archive };
}

function appendArchive(path: string, lines: string[]) {
  mkdirSync(dirname(path), { recursive: true });
  const fresh = !existsSync(path);
  appendFileSync(path, (fresh ? "# Needs you notes: archive\n\nDated observations and retired principles, newest last. Never deleted.\n" : "") + "\n" + lines.join("\n") + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

export interface WritePersonNotesInput {
  text: string;
  /** Who made the change: the person's address, or whoever else edited or distilled. */
  by: string;
  kind: "person" | "edit" | "distill";
  /** The change in plain words, shown to the person once ("I'll stop bringing you …"). */
  reason: string;
  /** The revision this change was made from; refused if the notes moved since. */
  expect?: string;
  /** Observations or retired principles to keep in the archive with this change. */
  archive?: string;
}

function commit(personId: string, home: string, text: string, change: Omit<NotesChange, "revision" | "at">, expect: string | undefined,
  archiveLines: (rev: string, at: string) => string[], unchangedLines?: ((rev: string, at: string) => string[] | null) | null,
  ownAfter?: (now: Extract<ReadPersonNotesResult, { ok: true }>) => OwnEdit | null | undefined): WritePersonNotesResult {
  const now = readPersonNotes(personId, home);
  if (!now.ok) return now;
  if (expect !== undefined && expect !== now.revision) return { ok: false, code: "stale", error: "the notes changed since they were read; read them again" };
  const paths = personNotesPaths(personId, home);
  const at = new Date().toISOString();
  const kept: Pick<HistoryFile, "observedAt" | "own"> = { observedAt: now.observedAt, own: now.own };
  if (text === now.text) {
    // The notes stay as they are; observations that came with them still go in the archive (the skill: nothing worth a line yet). A
    // distill has still looked: the next signals start from this look, so the same cards don't make the person due again tomorrow.
    if (change.kind === "distill") {
      const wrote = atomicWrite(paths.history, JSON.stringify({ version: 1, current: now.last, earlier: now.history, ...kept, observedAt: at } satisfies HistoryFile, null, 2) + "\n");
      if (!wrote.ok) return { ok: false, code: "write_failed", error: wrote.error };
    }
    const lines = unchangedLines?.(now.revision, at);
    if (lines?.length) appendArchive(paths.archive, lines);
    return { ok: true, changed: false, revision: now.revision, previous: now.revision };
  }
  const revision = changeId(text, at, change.by, now.revision);
  const earlier = now.exists || now.last
    ? [...now.history, { ...(now.last ?? { revision: now.revision, at, by: "unknown", kind: "person" as const, reason: "" }), revision: now.revision, text: now.text }]
    : now.history;
  const after = ownAfter?.(now);
  const own = change.kind === "person" ? { revision, at, text } : after !== undefined ? after : now.own;
  const history: HistoryFile = { version: 1, current: { revision, at, ...change }, earlier: earlier.slice(-NOTES_HISTORY_KEEP),
    observedAt: change.kind === "distill" ? at : now.observedAt, own };
  const wroteHistory = atomicWrite(paths.history, JSON.stringify(history, null, 2) + "\n");
  if (!wroteHistory.ok) return { ok: false, code: "write_failed", error: wroteHistory.error };
  const wrote = atomicWrite(paths.notes, text);
  if (!wrote.ok) return { ok: false, code: "write_failed", error: wrote.error };
  appendArchive(paths.archive, archiveLines(revision, at));
  return { ok: true, changed: true, revision, previous: now.revision };
}

/** Write the notes: the person's own edit, or a distill. The version before is kept for Undo and the change goes in the archive. */
export function writePersonNotes(personId: string, input: WritePersonNotesInput, home: string = getOpenRigHome()): WritePersonNotesResult {
  if (badId(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  const text = String(input.text ?? "");
  if (input.kind !== "person" && Buffer.byteLength(text) > NOTES_MAX_BYTES) {
    return { ok: false, code: "too_long", error: `the notes are ${Buffer.byteLength(text)} bytes; a distill keeps them under ${NOTES_MAX_BYTES} (aim for ${NOTES_TARGET_BYTES})` };
  }
  const reason = oneLine(input.reason);
  return commit(personId, home, text, { by: oneLine(input.by) || "unknown", kind: input.kind, reason }, input.expect, (rev, at) => [
    `## ${at} · ${input.kind === "distill" ? "distilled" : "edited"} by ${oneLine(input.by) || "unknown"} · ${rev}`,
    ...(reason ? [reason] : []),
    ...(input.archive?.trim() ? ["", input.archive.trim()] : []),
  ], (rev, at) => input.archive?.trim() ? [`## ${at} · observed by ${oneLine(input.by) || "unknown"} · ${rev || "(no notes)"} (notes unchanged)`, "", input.archive.trim()] : null);
}

/** Undo one change: only the current one (`of` is its id), back to the version before it, kept as a new version. Undoing the person's
 *  own edit takes it back as their last own words too: the latest own edit still in the history, else none. */
export function undoPersonNotes(personId: string, input: { of: string; by: string; nameOf?: (session: string) => string }, home: string = getOpenRigHome()): WritePersonNotesResult {
  if (badId(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  const now = readPersonNotes(personId, home);
  if (!now.ok) return now;
  if (!now.last) return { ok: false, code: "nothing_to_undo", error: "these notes have no recorded change to undo" };
  if (!input.of || input.of !== now.revision) return { ok: false, code: "stale", error: "that change isn't the current one any more; read the notes again" };
  const before = now.history.at(-1);
  // The version before this change; with none (the first notes), undoing it clears them.
  const text = before ? before.text : "";
  const was = now.last;
  // In the person's terms (the page quotes it): whose change it was, by name, never an internal kind or a raw time.
  const name = (input.nameOf ?? ((s: string) => s.split("@")[0] || s))(was.by);
  const what = was.kind === "person" ? `${name}'s own edit` : was.kind === "edit" ? `${name}'s edit` : was.kind === "distill" ? "an update from what they did" : "an undo";
  return commit(personId, home, text, { by: oneLine(input.by) || "unknown", kind: "undo", reason: was.kind === "undo" ? "Undid an undo." : was.reason ? `Undid: ${was.reason}` : `Undid ${what}.` }, input.of, (rev, at) => [
    `## ${at} · Undone by ${oneLine(input.by) || "unknown"} · ${was.revision} → ${rev || "(empty)"}`,
    `Undid the ${was.kind} by ${was.by} at ${was.at}${was.reason ? `: ${was.reason}` : ""}`,
  ], null, (n) => {
    if (was.kind !== "person") return undefined;
    const last = [...n.history].reverse().find((h) => h.kind === "person");
    return last ? { revision: last.revision, at: last.at, text: last.text } : null;
  });
}
