import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync, mkdirSync, chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readPersonNotes, writePersonNotes, undoPersonNotes, personNotesPaths, NOTES_MAX_BYTES,
} from "../src/domain/gateway/person-notes.js";

// A person's Needs you notes: what OpenRig learned to bring them, one file per person beside the participants file, with an
// append-only archive and a short version history so any change can be undone.
describe("person notes", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "notes-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("reads as empty before anything is written", () => {
    const n = readPersonNotes("maya", home);
    expect(n).toMatchObject({ ok: true, exists: false, text: "", revision: "", history: [] });
  });

  it("writes the notes, keeps the previous version, and appends to the archive; files are the person's own (0600)", () => {
    const a = writePersonNotes("maya", { text: "- Bring decisions only Maya can make.\n", by: "operator-agent@kernel", kind: "distill", reason: "First notes from defaults" }, home);
    expect(a).toMatchObject({ ok: true, changed: true, previous: "" });
    if (!a.ok) return;
    const b = writePersonNotes("maya", { text: "- Bring decisions only Maya can make.\n- Group routine updates.\n", by: "operator-agent@kernel", kind: "distill",
      reason: "Routine updates: 5 of 5 acknowledged without a reply", archive: "12-26: five routine build updates acknowledged unread; folded into one principle." }, home);
    expect(b).toMatchObject({ ok: true, changed: true, previous: a.revision });
    const n = readPersonNotes("maya", home);
    if (!n.ok || !b.ok) throw new Error("read failed");
    expect(n.text).toContain("Group routine updates.");
    expect(n.revision).toBe(b.revision);
    expect(n.history.map((h) => h.revision)).toEqual([a.revision]);
    expect(n.last).toMatchObject({ by: "operator-agent@kernel", kind: "distill", reason: "Routine updates: 5 of 5 acknowledged without a reply" });
    const paths = personNotesPaths("maya", home);
    const archive = readFileSync(paths.archive, "utf8");
    expect(archive).toContain("five routine build updates acknowledged unread");
    expect(archive).toContain("Routine updates: 5 of 5 acknowledged without a reply");
    for (const p of [paths.notes, paths.archive, paths.history]) expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  it("refuses a write against a revision that isn't current, and changes nothing", () => {
    const a = writePersonNotes("maya", { text: "one\n", by: "maya@external", kind: "person", reason: "" }, home);
    if (!a.ok) throw new Error("write failed");
    writePersonNotes("maya", { text: "two\n", by: "maya@external", kind: "person", reason: "" }, home);
    const stale = writePersonNotes("maya", { text: "three\n", by: "operator-agent@kernel", kind: "distill", reason: "x", expect: a.revision }, home);
    expect(stale).toMatchObject({ ok: false, code: "stale" });
    expect(readPersonNotes("maya", home)).toMatchObject({ text: "two\n" });
  });

  it("the same text again is no change: no new version, no archive line", () => {
    writePersonNotes("maya", { text: "same\n", by: "maya@external", kind: "person", reason: "" }, home);
    const again = writePersonNotes("maya", { text: "same\n", by: "maya@external", kind: "person", reason: "" }, home);
    expect(again).toMatchObject({ ok: true, changed: false });
    const n = readPersonNotes("maya", home);
    expect(n.ok && n.history).toEqual([]);
  });

  it("the same text with observations keeps them in the archive, and still makes no new version", () => {
    writePersonNotes("maya", { text: "same\n", by: "operator-agent@kernel", kind: "distill", reason: "first" }, home);
    const paths = personNotesPaths("maya", home);
    const before = readFileSync(paths.archive, "utf8");
    const again = writePersonNotes("maya", { text: "same\n", by: "operator-agent@kernel", kind: "distill", reason: "nothing worth a line",
      archive: "- 12-27: two nightly build updates left unread; watch." }, home);
    expect(again).toMatchObject({ ok: true, changed: false });
    const after = readFileSync(paths.archive, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toMatch(/observed by operator-agent@kernel .*\(notes unchanged\)[\s\S]*two nightly build updates left unread/);
    const n = readPersonNotes("maya", home);
    expect(n.ok && n.history.length).toBe(0);
    expect(n.ok && n.last?.reason).toBe("first");
  });

  it("undo of a change puts back the version before it, as a new version; only the current change can be undone", () => {
    const a = writePersonNotes("maya", { text: "before\n", by: "maya@external", kind: "person", reason: "" }, home);
    const b = writePersonNotes("maya", { text: "after\n", by: "operator-agent@kernel", kind: "distill", reason: "stop bringing PR edits" }, home);
    if (!a.ok || !b.ok) throw new Error("write failed");
    expect(undoPersonNotes("maya", { of: a.revision, by: "maya@external" }, home)).toMatchObject({ ok: false, code: "stale" });
    const u = undoPersonNotes("maya", { of: b.revision, by: "maya@external" }, home);
    expect(u).toMatchObject({ ok: true, changed: true });
    const n = readPersonNotes("maya", home);
    if (!n.ok) throw new Error("read failed");
    expect(n.text).toBe("before\n");
    expect(n.last).toMatchObject({ kind: "undo", by: "maya@external" });
    expect(n.history.map((h) => h.revision)).toContain(b.revision);
    expect(readFileSync(personNotesPaths("maya", home).archive, "utf8")).toMatch(/Undone by maya@external/);
  });

  it("undo with nothing before the change clears the notes", () => {
    const a = writePersonNotes("maya", { text: "first\n", by: "operator-agent@kernel", kind: "distill", reason: "defaults" }, home);
    if (!a.ok) throw new Error("write failed");
    expect(undoPersonNotes("maya", { of: a.revision, by: "maya@external" }, home)).toMatchObject({ ok: true });
    expect(readPersonNotes("maya", home)).toMatchObject({ text: "" });
  });

  it("over the budget, a distill is refused; the person's own edit never is", () => {
    const long = "x".repeat(NOTES_MAX_BYTES + 1);
    expect(writePersonNotes("maya", { text: long, by: "operator-agent@kernel", kind: "distill", reason: "r" }, home)).toMatchObject({ ok: false, code: "too_long" });
    expect(existsSync(personNotesPaths("maya", home).notes)).toBe(false);
    expect(writePersonNotes("maya", { text: long, by: "maya@external", kind: "person", reason: "" }, home)).toMatchObject({ ok: true });
  });

  it("keeps at most ten earlier versions", () => {
    for (let i = 0; i < 14; i++) writePersonNotes("maya", { text: `v${i}\n`, by: "maya@external", kind: "person", reason: "" }, home);
    const n = readPersonNotes("maya", home);
    expect(n.ok && n.history.length).toBe(10);
    expect(n.ok && n.history.at(-1)?.text).toBe("v12\n");
  });

  it("refuses an id that isn't a person id, so a path can't escape the notes folder", () => {
    for (const id of ["../x", "Maya", "a/b", ""]) {
      expect(readPersonNotes(id, home)).toMatchObject({ ok: false, code: "bad_id" });
      expect(writePersonNotes(id, { text: "t", by: "maya@external", kind: "person", reason: "" }, home)).toMatchObject({ ok: false, code: "bad_id" });
    }
  });
  // One change is one commit: its revision and its text are written together (the history), so a failed notes.md write can't leave a new
  // revision on the old text, and Undo then really goes back.
  it("a change whose notes.md write fails is still the change: its revision with its text, and Undo goes back", () => {
    const a = writePersonNotes("maya", { text: "A\n", by: "maya@external", kind: "person", reason: "" }, home);
    if (!a.ok) throw new Error("write failed");
    const paths = personNotesPaths("maya", home);
    // The notes file's temporary path is taken by a folder: its write fails after the history is written.
    mkdirSync(`${paths.notes}.tmp-${process.pid}`);
    const b = writePersonNotes("maya", { text: "B\n", by: "operator-agent@kernel", kind: "distill", reason: "r", expect: a.revision }, home);
    expect(b).toMatchObject({ ok: true, changed: true });
    const n = readPersonNotes("maya", home);
    if (!n.ok || !b.ok) throw new Error("read failed");
    expect(n).toMatchObject({ text: "B\n", revision: b.revision });
    rmSync(`${paths.notes}.tmp-${process.pid}`, { recursive: true });
    expect(undoPersonNotes("maya", { of: b.revision, by: "maya@external" }, home)).toMatchObject({ ok: true, changed: true });
    expect(readPersonNotes("maya", home)).toMatchObject({ text: "A\n" });
    expect(readFileSync(paths.notes, "utf8")).toBe("A\n");
  });

  // The archive is kept before the change is committed: when it can't be, nothing changes, and the same change can be made again.
  it("a change whose archive can't be written changes nothing, and can be made again once it can", () => {
    const a = writePersonNotes("maya", { text: "A\n", by: "maya@external", kind: "person", reason: "" }, home);
    if (!a.ok) throw new Error("write failed");
    const paths = personNotesPaths("maya", home);
    chmodSync(paths.archive, 0o400);
    try {
      const b = writePersonNotes("maya", { text: "B\n", by: "operator-agent@kernel", kind: "distill", reason: "r", expect: a.revision, archive: "seen" }, home);
      expect(b).toMatchObject({ ok: false, code: "write_failed" });
      expect(readPersonNotes("maya", home)).toMatchObject({ text: "A\n", revision: a.revision, observedAt: null });
      // An unchanged distill whose observations can't be kept doesn't record its look either.
      expect(writePersonNotes("maya", { text: "A\n", by: "operator-agent@kernel", kind: "distill", reason: "r", archive: "seen" }, home)).toMatchObject({ ok: false, code: "write_failed" });
      expect(readPersonNotes("maya", home)).toMatchObject({ observedAt: null });
    } finally { chmodSync(paths.archive, 0o600); }
    expect(writePersonNotes("maya", { text: "B\n", by: "operator-agent@kernel", kind: "distill", reason: "r", expect: a.revision, archive: "seen" }, home)).toMatchObject({ ok: true, changed: true });
  });

  it("the person's own notes past the budget still take a distill that keeps them as they are: its observations, and its look", () => {
    const long = "- " + "é".repeat(3072) + "\n";   // 3,075 characters, 6,147 bytes
    expect(writePersonNotes("maya", { text: long, by: "maya@external", kind: "person", reason: "" }, home)).toMatchObject({ ok: true });
    const kept = writePersonNotes("maya", { text: long, by: "operator-agent@kernel", kind: "distill", reason: "r", archive: "- 12-27: noted", observed: "2026-12-27T10:00:00.000Z" }, home);
    expect(kept).toMatchObject({ ok: true, changed: false });
    expect(readPersonNotes("maya", home)).toMatchObject({ text: long, observedThrough: "2026-12-27T10:00:00.000Z" });
    // A time after the save (a hand-run save with a wrong --observed) stops at the save: the next reads skip nothing.
    writePersonNotes("maya", { text: long, by: "operator-agent@kernel", kind: "distill", reason: "r", observed: "2099-01-01T00:00:00.000Z" }, home);
    const n = readPersonNotes("maya", home);
    expect(n.ok && n.observedThrough).toBe(n.ok && n.observedAt);
    // A five-digit year is a later time too, though its text ("+020000-…") sorts before "2026-…": compared as times, it stops at the save.
    writePersonNotes("maya", { text: long, by: "operator-agent@kernel", kind: "distill", reason: "r", observed: "+020000-01-01T00:00:00.000Z", observedAfter: "q-1" }, home);
    const far = readPersonNotes("maya", home);
    expect(far.ok && far.observedThrough).toBe(far.ok && far.observedAt);
    expect(far.ok && far.observedAfter).toBeFalsy();
    expect(readFileSync(personNotesPaths("maya", home).archive, "utf8")).toContain("12-27: noted");
    expect(writePersonNotes("maya", { text: long + "- more\n", by: "operator-agent@kernel", kind: "distill", reason: "r" }, home)).toMatchObject({ ok: false, code: "too_long" });
  });

  // Undo puts back the version before, and the person's own-edit record as it stood then, even once their earlier own edit has left the
  // versions kept.
  it("undo puts back the person's own-edit record with the text, past the versions kept, and undo of the undo too", () => {
    const first = writePersonNotes("maya", { text: "- my rule\n", by: "maya@external", kind: "person", reason: "" }, home);
    if (!first.ok) throw new Error("write failed");
    for (let i = 0; i < 11; i++) writePersonNotes("maya", { text: `- my rule\n- learned ${i}\n`, by: "operator-agent@kernel", kind: "distill", reason: "r" }, home);
    const second = writePersonNotes("maya", { text: "- my new rule\n", by: "maya@external", kind: "person", reason: "" }, home);
    if (!second.ok) throw new Error("write failed");
    const undone = undoPersonNotes("maya", { of: second.revision, by: "maya@external" }, home);
    if (!undone.ok) throw new Error("undo failed");
    let n = readPersonNotes("maya", home);
    expect(n.ok && n.own).toMatchObject({ revision: first.revision, text: "- my rule\n" });
    expect(undoPersonNotes("maya", { of: undone.revision, by: "maya@external" }, home)).toMatchObject({ ok: true });
    n = readPersonNotes("maya", home);
    expect(n.ok && n.own).toMatchObject({ revision: second.revision, text: "- my new rule\n" });
  });

  it("notes from before the history kept their text read from notes.md, and the next change keeps working", () => {
    const paths = personNotesPaths("maya", home);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.notes, "- old\n");
    writeFileSync(paths.history, JSON.stringify({ version: 1, current: { revision: "aaaaaaaaaaaaaaaa", at: "2026-12-20T00:00:00.000Z", by: "maya@external", kind: "person", reason: "" }, earlier: [] }));
    expect(readPersonNotes("maya", home)).toMatchObject({ ok: true, text: "- old\n", revision: "aaaaaaaaaaaaaaaa" });
    const b = writePersonNotes("maya", { text: "- new\n", by: "operator-agent@kernel", kind: "distill", reason: "r", expect: "aaaaaaaaaaaaaaaa" }, home);
    if (!b.ok) throw new Error("write failed");
    expect(undoPersonNotes("maya", { of: b.revision, by: "maya@external" }, home)).toMatchObject({ ok: true });
    expect(readPersonNotes("maya", home)).toMatchObject({ text: "- old\n" });
  });
});

describe("undo with nothing to undo", () => {
  it("says there's nothing to undo, not that the change isn't the current one", () => {
    const home = mkdtempSync(join(tmpdir(), "notes-undo-empty-"));
    try {
      const r = undoPersonNotes("maya", { of: "abc123", by: "maya@external" }, home);
      expect(r).toMatchObject({ ok: false, code: "nothing_to_undo" });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

describe("a cut read saved at the moment it ends", () => {
  it("keeps its card cursor when `observed` equals the save time, so the next read goes on from that card", () => {
    const home = mkdtempSync(join(tmpdir(), "notes-cursor-equal-"));
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-26T12:00:00.000Z"));
    try {
      expect(writePersonNotes("maya", { text: "- x\n", by: "operator-agent@kernel", kind: "distill", reason: "r", observed: "2026-12-26T12:00:00.000Z", observedAfter: "q-0499" }, home)).toMatchObject({ ok: true });
      expect(readPersonNotes("maya", home)).toMatchObject({ observedThrough: "2026-12-26T12:00:00.000Z", observedAfter: "q-0499" });
      // A later end than the save is clamped to the save, and its cursor goes with it (it named cards past what was read).
      vi.setSystemTime(new Date("2026-12-26T12:05:00.000Z"));
      const r = readPersonNotes("maya", home); if (!r.ok) throw new Error("unreadable");
      writePersonNotes("maya", { text: "- y\n", by: "operator-agent@kernel", kind: "distill", reason: "r", expect: r.revision, observed: "2026-12-26T13:00:00.000Z", observedAfter: "q-0600" }, home);
      expect(readPersonNotes("maya", home)).toMatchObject({ observedThrough: "2026-12-26T12:05:00.000Z", observedAfter: null });
    } finally { vi.useRealTimers(); rmSync(home, { recursive: true, force: true }); }
  });
});
