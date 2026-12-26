import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, readFileSync, existsSync } from "node:fs";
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
