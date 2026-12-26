// A person's Needs you notes: what OpenRig has learned to bring this person, how, and what not to, in plain words with the
// evidence behind each principle. One file per person beside the participants file (<home>/gateway/notes/<id>.md), with an
// append-only archive of dated observations and retired principles (<id>.archive.md) and a short version history
// (<id>.history.json) so any change can be undone.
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

export type NotesChangeKind = "person" | "distill" | "undo";
export interface NotesChange { revision: string; at: string; by: string; kind: NotesChangeKind; reason: string }
export interface NotesVersion extends NotesChange { text: string }

interface HistoryFile { version: 1; current: NotesChange | null; earlier: NotesVersion[] }

export type ReadPersonNotesResult =
  | { ok: true; personId: string; exists: boolean; text: string; revision: string; bytes: number; last: NotesChange | null; history: NotesVersion[]; path: string; archivePath: string }
  | { ok: false; code: "bad_id" | "unreadable"; error: string };

export type WritePersonNotesResult =
  | { ok: true; changed: boolean; revision: string; previous: string }
  | { ok: false; code: "bad_id" | "stale" | "too_long" | "nothing_to_undo" | "unreadable" | "write_failed"; error: string };

export const notesRevision = (text: string): string => (text ? createHash("sha256").update(text).digest("hex").slice(0, 16) : "");

export function personNotesPaths(personId: string, home: string = getOpenRigHome()) {
  const dir = join(home, "gateway", "notes");
  return { dir, notes: join(dir, `${personId}.md`), archive: join(dir, `${personId}.archive.md`), history: join(dir, `${personId}.history.json`) };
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
  return { ok: true, personId, exists, text, revision: notesRevision(text), bytes: Buffer.byteLength(text), last: history.current,
    history: history.earlier, path: paths.notes, archivePath: paths.archive };
}

function appendArchive(path: string, lines: string[]) {
  mkdirSync(dirname(path), { recursive: true });
  const fresh = !existsSync(path);
  appendFileSync(path, (fresh ? "# Needs you notes: archive\n\nDated observations and retired principles, newest last. Never deleted.\n" : "") + "\n" + lines.join("\n") + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
}

export interface WritePersonNotesInput {
  text: string;
  /** Who made the change: the person's address, or the seat that distilled. */
  by: string;
  kind: "person" | "distill";
  /** The change in plain words, shown to the person once ("I'll stop bringing you …"). */
  reason: string;
  /** The revision this change was made from; refused if the notes moved since. */
  expect?: string;
  /** Observations or retired principles to keep in the archive with this change. */
  archive?: string;
}

function commit(personId: string, home: string, text: string, change: Omit<NotesChange, "revision" | "at">, expect: string | undefined,
  archiveLines: (rev: string, at: string) => string[], unchangedLines?: (rev: string, at: string) => string[] | null): WritePersonNotesResult {
  const now = readPersonNotes(personId, home);
  if (!now.ok) return now;
  if (expect !== undefined && expect !== now.revision) return { ok: false, code: "stale", error: "the notes changed since they were read; read them again" };
  const revision = notesRevision(text);
  const paths = personNotesPaths(personId, home);
  if (revision === now.revision) {
    // The notes stay as they are; observations that came with them still go in the archive (the skill: nothing worth a line yet).
    const kept = unchangedLines?.(revision, new Date().toISOString());
    if (kept?.length) appendArchive(paths.archive, kept);
    return { ok: true, changed: false, revision, previous: now.revision };
  }
  const at = new Date().toISOString();
  const earlier = now.exists || now.last
    ? [...now.history, { ...(now.last ?? { revision: now.revision, at, by: "unknown", kind: "person" as const, reason: "" }), revision: now.revision, text: now.text }]
    : now.history;
  const history: HistoryFile = { version: 1, current: { revision, at, ...change }, earlier: earlier.slice(-NOTES_HISTORY_KEEP) };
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
    `## ${at} · ${input.kind === "person" ? "edited" : "distilled"} by ${oneLine(input.by) || "unknown"} · ${rev}`,
    ...(reason ? [reason] : []),
    ...(input.archive?.trim() ? ["", input.archive.trim()] : []),
  ], (rev, at) => input.archive?.trim() ? [`## ${at} · observed by ${oneLine(input.by) || "unknown"} · ${rev || "(no notes)"} (notes unchanged)`, "", input.archive.trim()] : null);
}

/** Undo one change: only the current one (`of` is its revision), back to the version before it, kept as a new version. */
export function undoPersonNotes(personId: string, input: { of: string; by: string }, home: string = getOpenRigHome()): WritePersonNotesResult {
  if (badId(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  const now = readPersonNotes(personId, home);
  if (!now.ok) return now;
  if (!now.last) return { ok: false, code: "nothing_to_undo", error: "these notes have no recorded change to undo" };
  if (!input.of || input.of !== now.revision) return { ok: false, code: "stale", error: "that change isn't the current one any more; read the notes again" };
  const before = now.history.at(-1);
  // The version before this change; with none (the first notes), undoing it clears them.
  const text = before ? before.text : "";
  const was = now.last;
  return commit(personId, home, text, { by: oneLine(input.by) || "unknown", kind: "undo", reason: `Undid: ${was.reason || `the ${was.kind} at ${was.at}`}` }, input.of, (rev, at) => [
    `## ${at} · Undone by ${oneLine(input.by) || "unknown"} · ${was.revision} → ${rev || "(empty)"}`,
    `Undid the ${was.kind} by ${was.by} at ${was.at}${was.reason ? `: ${was.reason}` : ""}`,
  ]);
}
