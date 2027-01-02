import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { addHumanFragment, removeHumanFragment } from "../src/domain/gateway/human-registry.js";
import { readPersonNotes, writePersonNotes, undoPersonNotes, personNotesPaths } from "../src/domain/gateway/person-notes.js";

// Each change to a person's notes is its own change, with its own id: the update telling the person about it carries that id, and
// "Undo it" undoes that change or nothing. Text that returns to an earlier version, or empty notes, never stands in for a change.
describe("each notes change has its own id", () => {
  let home: string;
  let created: Array<Record<string, unknown>>;
  let app: Hono;
  const add = (id: string, name = id) =>
    expect(addHumanFragment({ entityId: id, class: "human", displayName: name, address: `${id}@external`, connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "notes-changes-"));
    for (const id of ["maya", "rosa"]) add(id);
    created = [];
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, { create: async (input: Record<string, unknown>) => { created.push(input); return { qitemId: `q-${created.length}`, ...input }; } } as never);
      await next();
    });
    app.route("/", gatewayRoutes({ home }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  const as = (session: string, body: unknown, method = "PUT", path = "/human/maya/notes") =>
    app.request(path, { method, headers: { "content-type": "application/json", "x-openrig-session": session }, body: JSON.stringify(body) });
  const tagOf = (row: Record<string, unknown>) => String((row.tags as string[]).find((t) => t.startsWith("person-notes-revision:"))).split(":")[1];
  const text = () => (readPersonNotes("maya", home) as { text: string }).text;

  it("Undo on an older update, after the newer one was undone, is refused and changes nothing", async () => {
    await as("maya@external", { text: "A\n" });
    await as("operator-agent@kernel", { text: "B\n", reason: "change 1", kind: "distill" });
    await as("operator-agent@kernel", { text: "C\n", reason: "change 2", kind: "distill" });
    const [u1, u2] = [tagOf(created[0]!), tagOf(created[1]!)];
    expect(u1).not.toBe(u2);
    expect((await as("maya@external", { of: u2 }, "POST", "/human/maya/notes/undo")).status).toBe(200);
    expect(text()).toBe("B\n");
    // The notes read B again, but that's her undo, not change 1: change 1's Undo is no longer the current change.
    const r = await as("maya@external", { of: u1 }, "POST", "/human/maya/notes/undo");
    expect(r.status).toBe(409);
    expect(text()).toBe("B\n");
  });

  it("a change that empties the notes has an id, its update offers Undo, and Undo puts the words back", async () => {
    await as("maya@external", { text: "my own words\n" });
    const d = await (await as("operator-agent@kernel", { text: "", reason: "cleared", kind: "distill" })).json();
    expect(d.revision).toMatch(/^[0-9a-f]{16}$/);
    expect(tagOf(created[0]!)).toBe(d.revision);
    expect((await as("maya@external", { of: d.revision }, "POST", "/human/maya/notes/undo")).status).toBe(200);
    expect(text()).toBe("my own words\n");
    // The person clearing their own notes can undo that too.
    const c = await (await as("maya@external", { text: "" })).json();
    expect(undoPersonNotes("maya", { of: c.revision, by: "maya@external" }, home)).toMatchObject({ ok: true, changed: true });
    expect(text()).toBe("my own words\n");
  });

  it("the same text again is still no change, and needs no new id", async () => {
    const a = await (await as("maya@external", { text: "A\n" })).json();
    const again = await (await as("maya@external", { text: "A\n", expect: a.revision })).json();
    expect(again).toMatchObject({ changed: false, revision: a.revision });
  });

  // A distill that keeps the notes as they are has still looked: what it saw is behind it, so the person isn't due again tomorrow for
  // the same cards, and the next signals start from that look.
  it("a distill that leaves the notes as they are moves the look forward, not the change", async () => {
    const first = writePersonNotes("maya", { text: "N\n", by: "operator-agent@kernel", kind: "distill", reason: "first" }, home) as { revision: string };
    const before = readPersonNotes("maya", home) as { last: { at: string }; observedAt: string | null };
    await new Promise((r) => setTimeout(r, 15));
    const same = writePersonNotes("maya", { text: "N\n", by: "operator-agent@kernel", kind: "distill", reason: "nothing new", archive: "observed: nothing worth a line", expect: first.revision }, home);
    expect(same).toMatchObject({ ok: true, changed: false });
    const after = readPersonNotes("maya", home) as { last: { at: string }; observedAt: string | null };
    expect(after.last.at).toBe(before.last.at);
    expect(Date.parse(after.observedAt!)).toBeGreaterThan(Date.parse(before.last.at));
  });

  it("an id can't name another person's file: each person's notes are a folder of their own", () => {
    add("maya.archive");
    writePersonNotes("maya", { text: "maya notes\n", by: "operator-agent@kernel", kind: "distill", reason: "r", archive: "maya's observation, never deleted" }, home);
    expect(readPersonNotes("maya.archive", home)).toMatchObject({ ok: true, text: "" });
    writePersonNotes("maya.archive", { text: "overwritten\n", by: "maya.archive@external", kind: "person", reason: "" }, home);
    expect(readFileSync(personNotesPaths("maya", home).archive, "utf8")).toContain("maya's observation, never deleted");
    expect(personNotesPaths("maya", home).dir).toBe(join(home, "gateway", "notes", "maya"));
  });

  // The notes go with the person on a best-effort basis: a notes folder that can't move never turns a done removal into "failed".
  it("removing a person whose notes folder can't be moved still removes them, and says so truly", () => {
    writePersonNotes("rosa", { text: "- Bring Rosa refunds.\n", by: "operator-agent@kernel", kind: "distill", reason: "r" }, home);
    const dir = personNotesPaths("rosa", home).dir;
    chmodSync(dir, 0o500);   // a folder without write permission can't be moved to another folder
    try {
      const r = removeHumanFragment("rosa", { inflight: [] }, home);
      expect(r).toMatchObject({ ok: true, notesLeft: { path: dir } });
      expect(r.ok && r.notesLeft?.error).toMatch(/move .* aside before anyone else gets the id "rosa"/);
      expect(readdirSync(join(home, "gateway", "humans", ".archive")).some((f) => f.startsWith("rosa.") && f.endsWith(".yaml"))).toBe(true);
      // Someone new under the id first moves the old notes to the archive. The move fails here too, so the
      // add stops, with the folder to move, and nothing of the new person is written.
      const again = addHumanFragment({ entityId: "rosa", class: "human", displayName: "Rosa Two", address: "rosa@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home);
      expect(again).toMatchObject({ ok: false });
      expect(!again.ok && again.error).toMatch(/their Needs you notes are still at .*couldn't be moved to the archive.*Move that folder aside/);
      expect(existsSync(join(home, "gateway", "humans", "rosa.yaml"))).toBe(false);
    } finally { chmodSync(dir, 0o700); }
    // Once it can move: the add moves the old notes to the archive, where they stay, and the new person starts with none.
    expect(addHumanFragment({ entityId: "rosa", class: "human", displayName: "Rosa Two", address: "rosa@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
    expect(existsSync(dir)).toBe(false);
    const kept = readdirSync(join(home, "gateway", "humans", ".archive")).filter((f) => f.startsWith("rosa.") && f.endsWith(".notes"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(home, "gateway", "humans", ".archive", kept[0]!, "notes.md"), "utf8")).toContain("Bring Rosa refunds");
    expect(readPersonNotes("rosa", home)).toMatchObject({ ok: true, text: "" });
  });

  it("removing a person archives their notes; someone re-added under the id starts with none", async () => {
    writePersonNotes("rosa", { text: "- Bring Rosa refunds.\n", by: "operator-agent@kernel", kind: "distill", reason: "r" }, home);
    expect(removeHumanFragment("rosa", { inflight: [] }, home).ok).toBe(true);
    expect(existsSync(personNotesPaths("rosa", home).notes)).toBe(false);
    const kept = readdirSync(join(home, "gateway", "humans", ".archive")).filter((f) => f.startsWith("rosa.") && f.endsWith(".notes"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(home, "gateway", "humans", ".archive", kept[0]!, "notes.md"), "utf8")).toContain("Bring Rosa refunds");
    add("rosa", "Rosa Two");
    const r = await (await app.request("/human/rosa/notes")).json();
    expect(r).toMatchObject({ text: "", last: null, history: [] });
  });

  // What kind of change it was: the person's own, a distill (the Operator says so), or a hand edit by someone else, recorded as theirs.
  it("a teammate's or an agent's hand edit is an edit by them, not a distill; a distill says it is one", async () => {
    const r = await (await as("rosa@external", { text: "rosa wrote this for maya\n", reason: "Refunds go to me now" })).json();
    expect(r.kind).toBe("edit");
    expect(readPersonNotes("maya", home)).toMatchObject({ last: { kind: "edit", by: "rosa@external" } });
    expect(readFileSync(personNotesPaths("maya", home).archive, "utf8")).toContain("edited by rosa@external");
    expect(created).toHaveLength(1);
    const d = await (await as("operator-agent@kernel", { text: "distilled\n", reason: "r", kind: "distill" })).json();
    expect(d.kind).toBe("distill");
    // Only the person themselves makes a change theirs, whatever the body says.
    const claim = await (await as("rosa@external", { text: "mine?\n", kind: "person" })).json();
    expect(claim.kind).toBe("edit");
  });

  // Her own words win, past the ten versions kept for Undo: her last own edit is kept beside them, for the distill to keep.
  it("the person's last own edit is kept past the ten earlier versions", () => {
    writePersonNotes("maya", { text: "- Never bring me deploys.\n", by: "maya@external", kind: "person", reason: "" }, home);
    for (let i = 0; i < 12; i++) writePersonNotes("maya", { text: `- Never bring me deploys.\n- line ${i}\n`, by: "operator-agent@kernel", kind: "distill", reason: `d${i}` }, home);
    const r = readPersonNotes("maya", home) as { history: Array<{ kind: string }>; own: { text: string; at: string } | null };
    expect(r.history.some((h) => h.kind === "person")).toBe(false);
    expect(r.own?.text).toBe("- Never bring me deploys.\n");
  });
});
