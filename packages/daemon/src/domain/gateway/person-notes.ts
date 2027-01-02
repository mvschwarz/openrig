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
/** An earlier version: its text, and the person's own-edit record as it stood then, so Undo puts both back together. */
export interface NotesVersion extends NotesChange { text: string; own?: OwnEdit | null }

/** The person's last own edit, kept past the earlier versions: their words win over any distill. */
export interface OwnEdit { revision: string; at: string; text: string }
/** history.json is the one place a change is committed: the current change carries its text, so its revision and its text are written
 *  together, in one atomic write. notes.md is written from it after, for anyone reading the file; a read takes the text from here.
 *  (A history from before this carries no text: the file's text is the notes then.) */
interface HistoryFile { version: 1; current: (NotesChange & { text?: string }) | null; earlier: NotesVersion[]; observedAt?: string | null;
  /** The end of the signals the last distill reviewed (the signals read's `through`): the next default read starts there. */
  observedThrough?: string | null;
  /** With observedThrough, when that read was cut at its limit: the last card it held, so the next read goes on from it. */
  observedAfter?: string | null; own?: OwnEdit | null }

export type ReadPersonNotesResult =
  | { ok: true; personId: string; exists: boolean; text: string; revision: string; bytes: number; last: NotesChange | null; history: NotesVersion[];
      /** When a distill last looked, changed or not. */ observedAt: string | null;
      /** The end of the signals that distill reviewed, when it said: the next default signals read starts there. */ observedThrough: string | null;
      /** With observedThrough, the last card of a read cut at its limit: the next default read goes on from it. */ observedAfter: string | null;
      own: OwnEdit | null; path: string; archivePath: string }
  | { ok: false; code: "bad_id" | "unreadable"; error: string };

export type WritePersonNotesResult =
  | { ok: true; changed: boolean; revision: string; previous: string }
  | { ok: false; code: "bad_id" | "bad_request" | "stale" | "too_long" | "nothing_to_undo" | "unreadable" | "write_failed"; error: string };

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
  const committed = typeof history.current?.text === "string" ? history.current.text : null;
  let text = committed ?? "";
  const exists = committed !== null || existsSync(paths.notes);
  if (committed === null && existsSync(paths.notes)) {
    try { text = readFileSync(paths.notes, "utf8"); } catch (err) { return { ok: false, code: "unreadable", error: `can't read ${paths.notes}: ${(err as Error).message}` }; }
  }
  const last = history.current ? (({ text: _t, ...change }) => change)(history.current) : null;
  return { ok: true, personId, exists, text, revision: history.current?.revision ?? notesRevision(text), bytes: Buffer.byteLength(text), last,
    history: history.earlier, observedAt: history.observedAt ?? null, observedThrough: history.observedThrough ?? null,
    observedAfter: history.observedThrough ? history.observedAfter ?? null : null, own: history.own ?? null,
    path: paths.notes, archivePath: paths.archive };
}

/** Append to the archive, before the change it records is committed: a failed append leaves the notes as they were, so the same change
 *  can be made again. (A commit that then fails leaves its archive entry behind; the archive only ever grows.) */
function appendArchive(path: string, lines: string[]): { ok: true } | { ok: false; error: string } {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fresh = !existsSync(path);
    appendFileSync(path, (fresh ? "# Needs you notes: archive\n\nDated observations and retired principles, newest last. Never deleted.\n" : "") + "\n" + lines.join("\n") + "\n", { mode: 0o600 });
    chmodSync(path, 0o600);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `can't add to the notes archive at ${path}: ${(err as Error).message}; nothing was changed` };
  }
}

/** notes.md from the committed text. Best effort: a failed write here leaves the change committed (a read takes the text from the
 *  history), and the next change writes the file again. */
function project(path: string, text: string) {
  try { if (existsSync(path) && readFileSync(path, "utf8") === text) return; } catch { /* rewrite it */ }
  atomicWrite(path, text);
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
  /** A distill's end of the signals it reviewed (the signals read's `through`). */
  observed?: string;
  /** With `observed`, when that read was cut at its limit: its last card (the read's `throughAfter`). */
  observedAfter?: string;
}

function commit(personId: string, home: string, text: string, change: Omit<NotesChange, "revision" | "at">, expect: string | undefined,
  archiveLines: (rev: string, at: string) => string[], unchangedLines?: ((rev: string, at: string) => string[] | null) | null,
  ownAfter?: (now: Extract<ReadPersonNotesResult, { ok: true }>) => OwnEdit | null | undefined, observed?: string, observedAfter?: string): WritePersonNotesResult {
  const now = readPersonNotes(personId, home);
  if (!now.ok) return now;
  if (expect !== undefined && expect !== now.revision) return { ok: false, code: "stale", error: "the notes changed since they were read; read them again" };
  const paths = personNotesPaths(personId, home);
  const at = new Date().toISOString();
  // A distill's look: when it looked, and the end of the signals it reviewed (only that far: anything after its read is still new).
  // Where the reviewed read ended, never later than the save itself: a future time (a hand-run save) would make the next reads skip
  // everything before it. Compared as times, never as text: a five-digit year's "+020000-…" sorts before "2026-…".
  // A read cut inside one moment also names its last card, kept only with the end it belongs to.
  const looked: Pick<HistoryFile, "observedAt" | "observedThrough" | "observedAfter"> = change.kind === "distill"
    ? { observedAt: at, observedThrough: observed && Date.parse(observed) < Date.parse(at) ? observed : at,
      observedAfter: observed && Date.parse(observed) <= Date.parse(at) && observedAfter ? observedAfter : null }
    : { observedAt: now.observedAt, observedThrough: now.observedThrough, observedAfter: now.observedAfter };
  const current = now.last ? { ...now.last, ...(now.exists ? { text: now.text } : {}) } : null;
  if (text === now.text) {
    // The notes stay as they are; observations that came with them still go in the archive (the skill: nothing worth a line yet). A
    // distill has still looked: the next signals start from the end of what it reviewed, so the same cards don't make the person due
    // again tomorrow. The archive first: a failed append changes nothing, so the distill can be saved again.
    const lines = unchangedLines?.(now.revision, at);
    if (lines?.length) { const a = appendArchive(paths.archive, lines); if (!a.ok) return { ok: false, code: "write_failed", error: a.error }; }
    if (change.kind === "distill") {
      const wrote = atomicWrite(paths.history, JSON.stringify({ version: 1, current, earlier: now.history, own: now.own, ...looked } satisfies HistoryFile, null, 2) + "\n");
      if (!wrote.ok) return { ok: false, code: "write_failed", error: wrote.error };
    }
    if (now.last) project(paths.notes, now.text);
    return { ok: true, changed: false, revision: now.revision, previous: now.revision };
  }
  // A changed text keeps the budget unless it's the person's own words (an unchanged one never is refused: the person's own notes,
  // however long, can still take a distill's observations above).
  if (change.kind !== "person" && change.kind !== "undo" && Buffer.byteLength(text) > NOTES_MAX_BYTES) {
    return { ok: false, code: "too_long", error: `the notes are ${Buffer.byteLength(text)} bytes; a distill keeps them under ${NOTES_MAX_BYTES} (aim for ${NOTES_TARGET_BYTES})` };
  }
  const revision = changeId(text, at, change.by, now.revision);
  const earlier = now.exists || now.last
    ? [...now.history, { ...(now.last ?? { revision: now.revision, at, by: "unknown", kind: "person" as const, reason: "" }), revision: now.revision, text: now.text, own: now.own }]
    : now.history;
  const after = ownAfter?.(now);
  const own = change.kind === "person" ? { revision, at, text } : after !== undefined ? after : now.own;
  const history: HistoryFile = { version: 1, current: { revision, at, ...change, text }, earlier: earlier.slice(-NOTES_HISTORY_KEEP), ...looked, own };
  // The archive, then the commit (the history, with the text), then notes.md from it.
  const archived = appendArchive(paths.archive, archiveLines(revision, at));
  if (!archived.ok) return { ok: false, code: "write_failed", error: archived.error };
  const wroteHistory = atomicWrite(paths.history, JSON.stringify(history, null, 2) + "\n");
  if (!wroteHistory.ok) return { ok: false, code: "write_failed", error: wroteHistory.error };
  project(paths.notes, text);
  return { ok: true, changed: true, revision, previous: now.revision };
}

/** Write the notes: the person's own edit, or a distill. The version before is kept for Undo and the change goes in the archive. */
export function writePersonNotes(personId: string, input: WritePersonNotesInput, home: string = getOpenRigHome()): WritePersonNotesResult {
  if (badId(personId)) return { ok: false, code: "bad_id", error: `"${personId}" isn't a person id` };
  const text = String(input.text ?? "");
  const observed = typeof input.observed === "string" && Number.isFinite(Date.parse(input.observed)) ? new Date(input.observed).toISOString() : undefined;
  const observedAfter = observed && typeof input.observedAfter === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(input.observedAfter) ? input.observedAfter : undefined;
  const reason = oneLine(input.reason);
  return commit(personId, home, text, { by: oneLine(input.by) || "unknown", kind: input.kind, reason }, input.expect, (rev, at) => [
    `## ${at} · ${input.kind === "distill" ? "distilled" : "edited"} by ${oneLine(input.by) || "unknown"} · ${rev}`,
    ...(reason ? [reason] : []),
    ...(input.archive?.trim() ? ["", input.archive.trim()] : []),
  ], (rev, at) => input.archive?.trim() ? [`## ${at} · observed by ${oneLine(input.by) || "unknown"} · ${rev || "(no notes)"} (notes unchanged)`, "", input.archive.trim()] : null,
  undefined, observed, observedAfter);
}

/** Undo one change: only the current one (`of` is its id), back to the version before it, kept as a new version, with the person's
 *  own-edit record as it stood then. (A version from before versions kept that record: undoing the person's own edit takes their
 *  last own words back to the latest own edit still in the history, else none.) */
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
    if (before && "own" in before) return before.own ?? null;
    if (was.kind !== "person") return undefined;
    const last = [...n.history].reverse().find((h) => h.kind === "person");
    return last ? { revision: last.revision, at: last.at, text: last.text } : null;
  });
}
