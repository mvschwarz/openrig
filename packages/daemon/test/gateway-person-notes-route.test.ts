import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { gatewayRoutes } from "../src/routes/gateway.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { NOTES_MAX_BYTES } from "../src/domain/gateway/person-notes.js";

// A person's Needs you notes over HTTP: Studio's "What I bring you" reads and edits them, the Operator's distill writes them, and any
// change can be undone. A change by anyone but the person tells the person once, as an update in Needs you.
describe("/api/gateway/human/:id/notes", () => {
  let home: string;
  let created: Array<Record<string, unknown>>;
  let app: Hono;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "person-notes-route-"));
    for (const id of ["maya", "rosa"]) {
      expect(addHumanFragment({ entityId: id, class: "human", displayName: id === "maya" ? "Maya" : "Rosa", address: `${id}@external`,
        connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
    }
    created = [];
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, { create: async (input: Record<string, unknown>) => { created.push(input); return { qitemId: `qitem-${created.length}`, ...input }; } } as never);
      await next();
    });
    app.route("/", gatewayRoutes({ home }));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const as = (session: string, body: unknown, method = "PUT", path = "/human/maya/notes") =>
    app.request(path, { method, headers: { "content-type": "application/json", "x-openrig-session": session }, body: JSON.stringify(body) });

  it("reads empty notes for a registered person, and 404 for anyone else", async () => {
    const r = await app.request("/human/maya/notes");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, personId: "maya", text: "", revision: "", history: [] });
    const nobody = await app.request("/human/nobody/notes");
    expect(nobody.status).toBe(404);
    // Said in words the CLI prints as they are (it prints a route's message), never a bare code.
    expect((await nobody.json()).message).toBe(`"nobody" isn't a person here. See who is with: rig gateway human list`);
  });

  // Delivered and reported: the change stands, and the one making it hears the person wasn't told, never a plain success.
  it("a change whose update can't be filed stands, and says the person wasn't told (told: false)", async () => {
    const broken = new Hono();
    broken.use("*", async (c, next) => { c.set("queueRepo" as never, { create: async () => { throw new Error("queue closed"); } } as never); await next(); });
    broken.route("/", gatewayRoutes({ home }));
    const put = (session: string, body: unknown, path = "/human/maya/notes", method = "PUT") =>
      broken.request(path, { method, headers: { "content-type": "application/json", "x-openrig-session": session }, body: JSON.stringify(body) });
    const r = await put("operator-agent@kernel", { text: "- x\n", kind: "distill", expect: "" });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, changed: true, told: false });
    expect((await (await broken.request("/human/maya/notes")).json()).text).toBe("- x\n");
    const undo = await put("operator-agent@kernel", { of: body.revision }, "/human/maya/notes/undo", "POST");
    expect(await undo.json()).toMatchObject({ ok: true, changed: true, told: false });
    // The person's own edit needs no update: nobody to tell, so null, not false.
    expect(await (await put("maya@external", { text: "- mine\n" })).json()).toMatchObject({ ok: true, told: null });
  });

  // An Undo from an older update after the person's own edit was undone in Settings: refused, never bringing her edit back.
  it("an older update's Undo, after the person undid their own later edit, is refused and changes nothing", async () => {
    const u1 = await (await as("operator-agent@kernel", { text: "- B\n", kind: "distill", expect: "" })).json();
    const mine = await (await as("maya@external", { text: "- C\n", expect: u1.revision })).json();
    expect((await as("maya@external", { of: mine.revision }, "POST", "/human/maya/notes/undo")).status).toBe(200);
    const again = await as("maya@external", { of: u1.revision }, "POST", "/human/maya/notes/undo");
    expect(again.status).toBe(409);
    expect((await (await app.request("/human/maya/notes")).json()).text).toBe("- B\n");
  });

  // The update names who changed them, once: a title in the person's terms, and a body that doesn't repeat it.
  it("a teammate's change with no reason tells the person who made it, and an undo's reason is in words", async () => {
    const r = await (await as("rosa@external", { text: "- Refunds go to Rosa.\n", expect: "" })).json();
    expect(created[0]).toMatchObject({ summary: "Rosa changed what I bring you." });
    expect(String(created[0]!.body)).toBe("Changed by Rosa. Undo it here, or change it yourself in What I bring you.");
    expect((await as("maya@external", { of: r.revision }, "POST", "/human/maya/notes/undo")).status).toBe(200);
    expect((await (await app.request("/human/maya/notes")).json()).last.reason).toBe("Undid Rosa's edit.");
    const mine = await (await as("maya@external", { text: "- Mine.\n" })).json();
    await as("maya@external", { of: mine.revision }, "POST", "/human/maya/notes/undo");
    expect((await (await app.request("/human/maya/notes")).json()).last.reason).toBe("Undid Maya's own edit.");
    // Undoing that undo says so, never "Undid: Undid …".
    const undone = await (await app.request("/human/maya/notes")).json();
    await as("maya@external", { of: undone.revision }, "POST", "/human/maya/notes/undo");
    expect((await (await app.request("/human/maya/notes")).json()).last.reason).toBe("Undid an undo.");
  });

  it("a distill writes the notes and tells the person once, as an update in Needs you that names the change", async () => {
    const r = await as("operator-agent@kernel", { text: "- Group routine build updates into one.\n", kind: "distill", reason: "I'll group routine build updates: you acknowledged 5 of 5 without replying." });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, changed: true, kind: "distill", told: "qitem-1" });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ sourceSession: "operator-agent@kernel", destinationSession: "maya@external", humanIntent: "update",
      summary: "I'll group routine build updates: you acknowledged 5 of 5 without replying.",
      tags: ["person-notes", `person-notes-revision:${body.revision}`] });
    expect(String(created[0]!.body)).toContain("What I bring you");
    const read = await (await app.request("/human/maya/notes")).json();
    expect(read).toMatchObject({ text: "- Group routine build updates into one.\n", last: { kind: "distill", by: "operator-agent@kernel" } });
  });

  it("the person's own edit is theirs (by who's acting, never by a field the caller sends), and tells nobody", async () => {
    const r = await as("maya@external", { text: "- Bring me every refund over $500.\n", reason: "My own edit", kind: "distill" });
    expect(await r.json()).toMatchObject({ ok: true, kind: "person" });
    expect(created).toEqual([]);
    // Someone else claiming kind: person is still a distill, so it tells the person and keeps the budget.
    const other = await as("rosa@external", { text: "x".repeat(NOTES_MAX_BYTES + 1), reason: "r", kind: "person" });
    expect(other.status).toBe(413);
  });

  it("refuses a write against notes that moved since they were read (409), and changes nothing", async () => {
    const a = await (await as("maya@external", { text: "one\n" })).json();
    await as("maya@external", { text: "two\n", expect: a.revision });
    const stale = await as("operator-agent@kernel", { text: "three\n", reason: "r", expect: a.revision });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ ok: false, error: "stale" });
    expect((await (await app.request("/human/maya/notes")).json()).text).toBe("two\n");
  });

  it("undo puts back the notes before a change, only while that change is current; it's the person's act and tells nobody", async () => {
    await as("maya@external", { text: "before\n" });
    const d = await (await as("operator-agent@kernel", { text: "after\n", reason: "I'll stop bringing you PR edits." })).json();
    const u = await as("maya@external", { of: d.revision }, "POST", "/human/maya/notes/undo");
    expect(u.status).toBe(200);
    expect(await u.json()).toMatchObject({ ok: true, changed: true });
    expect((await (await app.request("/human/maya/notes")).json())).toMatchObject({ text: "before\n", last: { kind: "undo" } });
    expect(created).toHaveLength(1);
    const again = await as("maya@external", { of: d.revision }, "POST", "/human/maya/notes/undo");
    expect(again.status).toBe(409);
  });

  it("asks for who's acting when no seat or actor is given", async () => {
    const r = await app.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x" }) });
    expect(r.status).toBe(400);
  });

  it("signals: what the person did since the notes last changed (else 30 days), from the daemon's database; 404 for anyone else", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const db = cloneAllMigrationsTestDb();
    try {
      const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
        VALUES (?, ?, ?, 'dev-build@lab', 'maya@external', 'pending', 'routine', 'BODY', ?, 'update')`);
      const old = new Date(Date.now() - 40 * 86_400_000).toISOString(), recent = new Date(Date.now() - 86_400_000).toISOString();
      insert.run("q-old", old, old, "Old card");
      insert.run("q-new", recent, recent, "New card");
      const withDb = new Hono();
      withDb.use("*", async (c, next) => { c.set("db" as never, db as never); await next(); });
      withDb.route("/", gatewayRoutes({ home }));
      const all = await (await withDb.request("/human/maya/signals")).json();
      expect(all.cards.map((c: { title: string }) => c.title)).toEqual(["New card"]);
      expect(JSON.stringify(all)).not.toContain("BODY");
      // After a distill, only what's newer than it.
      await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "maya@external" }, body: JSON.stringify({ text: "- x\n" }) });
      expect((await (await withDb.request("/human/maya/signals")).json()).cards).toEqual([]);
      expect((await (await withDb.request(`/human/maya/signals?since=${encodeURIComponent(old)}`)).json()).cards).toHaveLength(2);
      // A distill that keeps the notes as they are has still looked: the next signals start after that look.
      const later = new Date(Date.now() + 1000).toISOString();
      insert.run("q-later", later, later, "Later card");
      expect((await (await withDb.request("/human/maya/signals")).json()).cards.map((c: { title: string }) => c.title)).toEqual(["Later card"]);
      await new Promise((r) => setTimeout(r, 1100));
      await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "operator-agent@kernel" }, body: JSON.stringify({ text: "- x\n", kind: "distill", reason: "nothing new" }) });
      expect((await (await withDb.request("/human/maya/signals")).json()).cards).toEqual([]);
      expect((await withDb.request("/human/maya/signals?since=yesterday")).status).toBe(400);
      const none = await withDb.request("/human/nobody/signals");
      expect(none.status).toBe(404); expect((await none.json()).message).toMatch(/^"nobody" isn't a person here/);
    } finally { db.close(); }
  });
  // Whose words are protected as the person's own (and whose change tells nobody) is decided by the transport, not by a claim.
  it("the person's own edit needs the person named by the transport; claimed in the body, or from an unknown origin, it's an edit in their name, and they're told", async () => {
    const claimed = await app.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "- claimed\n", actor: "maya@external" }) });
    expect(await claimed.json()).toMatchObject({ ok: true, changed: true, kind: "edit", told: "qitem-1" });
    expect(created[0]).toMatchObject({ destinationSession: "maya@external", humanIntent: "update" });
    expect(String(created[0]!.body)).toMatch(/couldn't confirm came from you/);
    let n = await (await app.request("/human/maya/notes")).json();
    expect(n.last).toMatchObject({ kind: "edit", by: "maya@external" }); expect(n.own).toBeNull();
    const unknown = await app.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "maya@external", "x-openrig-origin-unknown": "true" }, body: JSON.stringify({ text: "- unknown origin\n" }) });
    expect(await unknown.json()).toMatchObject({ ok: true, kind: "edit", told: "qitem-2" });
    const own = await as("maya@external", { text: "- mine\n" });
    expect(await own.json()).toMatchObject({ ok: true, kind: "person", told: null });
    n = await (await app.request("/human/maya/notes")).json();
    expect(n.own).toMatchObject({ text: "- mine\n" }); expect(created).toHaveLength(2);
  });

  it("a write without the notes' text is refused, never taken as empty notes; an explicit empty text clears them", async () => {
    await as("maya@external", { text: "- keep me\n" });
    for (const body of [{}, { text: null }, { text: 3 }]) {
      const r = await as("maya@external", body);
      expect(r.status).toBe(400); expect((await r.json()).error).toBe("bad_request");
    }
    const junk = await app.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "maya@external" }, body: "{not json" });
    expect(junk.status).toBe(400);
    expect((await (await app.request("/human/maya/notes")).json()).text).toBe("- keep me\n");
    expect(await (await as("maya@external", { text: "" })).json()).toMatchObject({ ok: true, changed: true });
    expect((await (await app.request("/human/maya/notes")).json()).text).toBe("");
  });

  it("the next signals read starts where the distill's review ended (its observed), not when it was saved: a card answered meanwhile is read", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const db = cloneAllMigrationsTestDb();
    try {
      const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
        VALUES (?, ?, ?, 'dev-build@lab', 'maya@external', 'pending', 'routine', 'BODY', ?, 'update')`);
      const t0 = new Date(Date.now() - 3600_000).toISOString();
      insert.run("q-first", t0, t0, "Read before the save");
      const withDb = new Hono();
      withDb.use("*", async (c, next) => { c.set("db" as never, db as never); await next(); });
      withDb.route("/", gatewayRoutes({ home }));
      const read = await (await withDb.request("/human/maya/signals")).json();
      expect(read.through).toBe(read.readAt);
      // A card comes in after the read, before the save.
      await new Promise((r) => setTimeout(r, 20));
      const between = new Date().toISOString();
      insert.run("q-between", between, between, "Came in while the distill was written");
      await new Promise((r) => setTimeout(r, 20));
      const saved = await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "operator-agent@kernel" },
        body: JSON.stringify({ text: "- x\n", kind: "distill", reason: "r", expect: "", observed: read.through }) });
      expect((await saved.json()).ok).toBe(true);
      expect((await (await withDb.request("/human/maya/notes")).json()).observedThrough).toBe(read.through);
      expect((await (await withDb.request("/human/maya/signals")).json()).cards.map((c: { title: string }) => c.title)).toEqual(["Came in while the distill was written"]);
    } finally { db.close(); }
  });

  // More than a read's limit arriving at one moment (CodeRabbit on #5602): the distill saves the read's end with its last card, and each
  // next default read goes on from there, so every card is reached and none is read twice; asking with since and after does the same.
  it("a read cut inside one moment: the distill saves its last card too, and the next default read goes on from it", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const db = cloneAllMigrationsTestDb();
    try {
      const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, summary, human_intent)
        VALUES (?, ?, ?, 'dev-build@lab', 'maya@external', 'done', 'routine', 'BODY', ?, 'update')`);
      const t0 = new Date(Date.now() - 3600_000).toISOString();
      for (let n = 0; n < 700; n++) insert.run(`q-tie-${String(n).padStart(4, "0")}`, t0, t0, `Tie ${n}`);
      const withDb = new Hono();
      withDb.use("*", async (c, next) => { c.set("db" as never, db as never); await next(); });
      withDb.route("/", gatewayRoutes({ home }));
      const seen: string[] = [];
      let read = await (await withDb.request("/human/maya/signals")).json();
      seen.push(...read.cards.map((c: { title: string }) => c.title));
      expect(read.truncated).toBe(true);
      expect(read.through).toBe(t0);
      expect(read.throughAfter).toBe("q-tie-0499");
      // Asked by hand with since and after: the rest.
      const asked = await (await withDb.request(`/human/maya/signals?since=${encodeURIComponent(read.through)}&after=${read.throughAfter}`)).json();
      expect(asked.cards).toHaveLength(200);
      const saved = await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "operator-agent@kernel" },
        body: JSON.stringify({ text: "- x\n", kind: "distill", reason: "r", expect: "", observed: read.through, observedAfter: read.throughAfter }) });
      expect((await saved.json()).ok).toBe(true);
      expect(await (await withDb.request("/human/maya/notes")).json()).toMatchObject({ observedThrough: t0, observedAfter: "q-tie-0499" });
      read = await (await withDb.request("/human/maya/signals")).json();
      seen.push(...read.cards.map((c: { title: string }) => c.title));
      expect(read.truncated).toBe(false);
      expect(seen).toHaveLength(700);
      expect(new Set(seen).size).toBe(700);
      // A hand edit keeps the saved end and its card; the next distill without a card clears it.
      await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "operator-agent@kernel" },
        body: JSON.stringify({ text: "- y\n", reason: "r" }) });
      expect((await (await withDb.request("/human/maya/notes")).json()).observedAfter).toBe("q-tie-0499");
      await withDb.request("/human/maya/notes", { method: "PUT", headers: { "content-type": "application/json", "x-openrig-session": "operator-agent@kernel" },
        body: JSON.stringify({ text: "- z\n", kind: "distill", reason: "r", observed: read.through }) });
      expect((await (await withDb.request("/human/maya/notes")).json()).observedAfter).toBe(null);
    } finally { db.close(); }
  });

  // A person registry that's there but can't be read (its fragments' folder can't be listed) throws from the read; these routes say
  // it can't be read, with the path and the fix, like the gateway's other routes, never an unhandled error. Skipped for uid 0.
  it.skipIf(process.getuid?.() === 0)("notes and signals answer 503 with the fix when the person registry can't be read", async () => {
    const withDb = new Hono();
    withDb.use("*", async (c, next) => { c.set("db" as never, {} as never); await next(); });
    withDb.route("/", gatewayRoutes({ home }));
    const folder = join(home, "gateway", "humans");
    chmodSync(folder, 0o300);
    const [notes, signals] = await (async () => {
      try { return [await app.request("/human/maya/notes"), await withDb.request("/human/maya/signals")]; } finally { chmodSync(folder, 0o755); }
    })();
    for (const [what, r] of [["notes", notes], ["signals", signals]] as const) {
      expect(r.status, what).toBe(503);
      const body = await r.json() as { error: string; message: string };
      expect(body.error, what).toBe("human_registry_unavailable");
      expect(body.message, what).toContain(`can't read the person registry at ${folder} (EACCES)`);
    }
  });
});
