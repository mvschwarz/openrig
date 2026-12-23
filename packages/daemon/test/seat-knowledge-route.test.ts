import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("seat knowledge read independent of a context pack", () => {
  let tmp: string; let root: string; let legacy: string; let seat: string; let app: Hono;
  const saved = { topology: process.env.OPENRIG_TOPOLOGY_ROOT, shared: process.env.OPENRIG_SHARED_DOCS_ROOT };
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "seat-knowledge-")); root = join(tmp, "topology"); legacy = join(tmp, "shared");
    seat = join(root, "rigs", "team", "seats", "worker"); mkdirSync(seat, { recursive: true });
    process.env.OPENRIG_TOPOLOGY_ROOT = root; process.env.OPENRIG_SHARED_DOCS_ROOT = legacy;
    app = new Hono(); app.route("/api/context-packs", contextPacksRoutes());
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    for (const [key, value] of [["OPENRIG_TOPOLOGY_ROOT", saved.topology], ["OPENRIG_SHARED_DOCS_ROOT", saved.shared]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const url = "/api/context-packs/seat-knowledge?rig=team&seat=worker";
  it("reads whole seat knowledge without a library and distinguishes empty from absent", async () => {
    writeFileSync(join(seat, "LEARNED.md"), "");
    expect((await app.request("/api/context-packs/library")).status).toBe(503);
    const res = await app.request(url); expect(res.status).toBe(200);
    const body = await res.json(); expect(body.rig).toBe("team"); expect(body.seat).toBe("worker");
    expect(body.files).toEqual([
      { name: "LEARNED.md", altitude: "seat", path: join(seat, "LEARNED.md"), resolvedPath: join(seat, "LEARNED.md"), source: "topology.root", content: "", extent: "whole-file" },
      { name: "RECAP.md", altitude: "seat", path: join(seat, "RECAP.md"), resolvedPath: null, source: "absent", content: null, extent: "absent" },
    ]);
  });

  it("returns complete recorded text and does not read ancestor files or enumerate other notes", async () => {
    mkdirSync(join(root, "LEARNED.md")); // A chain trace would fail reading this directory; this read is seat-only.
    const content = "# Recorded\n\n## First\nkept verbatim\n\n## Last\nlast line\n";
    writeFileSync(join(seat, "LEARNED.md"), content); writeFileSync(join(seat, "RECAP.md"), "# Recap\nstate\n");
    writeFileSync(join(seat, "other.md"), "DO-NOT-RETURN");
    const res = await app.request(url + "&name=other.md"); expect(res.status).toBe(200);
    const body = await res.json(); expect(body.files[0].content).toBe(content); expect(body.files[1].content).toBe("# Recap\nstate\n");
    expect(body.files.map((f: { name: string }) => f.name)).toEqual(["LEARNED.md", "RECAP.md"]);
    expect(JSON.stringify(body)).not.toContain("DO-NOT-RETURN");
  });

  it("retains legacy provenance and prefers canonical files when both exist", async () => {
    const oldSeat = join(legacy, "rigs", "team", "seats", "worker"); mkdirSync(oldSeat, { recursive: true });
    writeFileSync(join(oldSeat, "LEARNED.md"), "legacy learned"); writeFileSync(join(oldSeat, "RECAP.md"), "stale recap");
    writeFileSync(join(seat, "RECAP.md"), "canonical recap");
    const body = await (await app.request(url)).json();
    expect(body.files[0]).toMatchObject({ source: "legacy", resolvedPath: join(oldSeat, "LEARNED.md"), content: "legacy learned", extent: "whole-file" });
    expect(body.files[0].advisory).toContain("legacy-topology-read"); expect(body.files[0].advisory).toContain(join(seat, "LEARNED.md"));
    expect(body.files[1]).toMatchObject({ source: "topology.root", content: "canonical recap" });
  });

  it.each(["..", "../other", "a/b", "a\\b", "\0", ""])("rejects an invalid seat path segment %j", async (value) => {
    const qs = new URLSearchParams({ rig: "team", seat: value });
    expect((await app.request("/api/context-packs/seat-knowledge?" + qs)).status).toBe(400);
  });

  it("a read error is unavailable rather than absent", async () => {
    mkdirSync(join(seat, "LEARNED.md"));
    const res = await app.request(url); expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "seat_knowledge_unavailable" });
  });

  it.each(["unreadable directory", "dangling link"])("does not serve legacy bytes after a canonical %s", async (failure) => {
    const oldSeat = join(legacy, "rigs", "team", "seats", "worker"); mkdirSync(oldSeat, { recursive: true });
    writeFileSync(join(oldSeat, "LEARNED.md"), "legacy bytes must not replace a failed canonical lookup");
    if (failure === "unreadable directory") chmodSync(seat, 0o000);
    else symlinkSync(join(tmp, "missing-target"), join(seat, "LEARNED.md"));
    try {
      const res = await app.request(url); expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "seat_knowledge_unavailable", message: "The requested seat files could not be read." });
    } finally { chmodSync(seat, 0o700); }
  });

  it("keeps ENOTDIR as absence with the existing legacy fallback", async () => {
    rmSync(seat, { recursive: true }); writeFileSync(seat, "not a directory");
    const oldSeat = join(legacy, "rigs", "team", "seats", "worker"); mkdirSync(oldSeat, { recursive: true });
    writeFileSync(join(oldSeat, "LEARNED.md"), "legacy learned");
    const res = await app.request(url); expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.files[0]).toMatchObject({ source: "legacy", content: "legacy learned", extent: "whole-file" });
    expect(body.files[1]).toMatchObject({ source: "absent", content: null, extent: "absent" });
  });
});

// OpenRig's folder for a seat is the part of its session name before @ (seats/advisor-lead for advisor-lead@team). A seat that
// wrote its notes under its logical id instead (seats/advisor.lead) has them read from there, only when OpenRig's folder has
// neither file and the rig's records name exactly that one other folder for this seat.
describe("seat knowledge under the seat's logical id, when OpenRig's folder has neither file", () => {
  let tmp: string; let root: string; let legacy: string; let app: Hono; let db: Database.Database; let repo: RigRepository; let rigId: string;
  const saved = { topology: process.env.OPENRIG_TOPOLOGY_ROOT, shared: process.env.OPENRIG_SHARED_DOCS_ROOT };
  let sessions = 0;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "seat-knowledge-logical-")); root = join(tmp, "topology"); legacy = join(tmp, "shared");
    process.env.OPENRIG_TOPOLOGY_ROOT = root; process.env.OPENRIG_SHARED_DOCS_ROOT = legacy;
    db = cloneAllMigrationsTestDb(); repo = new RigRepository(db); rigId = repo.createRig("team").id;
    app = new Hono();
    app.use("*", async (c, next) => { c.set("rigRepo" as never, repo as never); await next(); });
    app.route("/api/context-packs", contextPacksRoutes());
  });
  afterEach(() => {
    db.close(); rmSync(tmp, { recursive: true, force: true });
    for (const [key, value] of [["OPENRIG_TOPOLOGY_ROOT", saved.topology], ["OPENRIG_SHARED_DOCS_ROOT", saved.shared]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  /** A recorded seat of `rig` (team unless named): its logical id and its session's name, as the daemon records them. */
  const seatOf = (logicalId: string, sessionName: string, rig = rigId) => {
    const node = repo.addNode(rig, logicalId, { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run(`session-${String(++sessions).padStart(4, "0")}`, node.id, sessionName);
  };
  const folder = (name: string, under = root) => { const d = join(under, "rigs", "team", "seats", name); mkdirSync(d, { recursive: true }); return d; };
  const read = async (seat = "advisor-lead") => {
    const res = await app.request(`/api/context-packs/seat-knowledge?rig=team&seat=${seat}`);
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const own = () => join(root, "rigs", "team", "seats", "advisor-lead");
  const absent = (name: string) => ({ name, altitude: "seat", path: join(own(), name), resolvedPath: null, source: "absent", content: null, extent: "absent" });
  /** OpenRig's folder has a file and the logical-id folder has one too: that folder is named, never read into the answer. */
  const named = () => ({ logicalId: "advisor.lead", path: join(root, "rigs", "team", "seats", "advisor.lead"), used: false, hasFiles: true,
    note: "seats/advisor.lead/ (this seat's logical id) also has notes, which this answer doesn't include; OpenRig reads this seat's files from seats/advisor-lead/." });

  it("OpenRig's folder has neither file: both are read from the seat's logical-id folder, each saying where it was read and where it belongs", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    const logical = folder("advisor.lead");
    writeFileSync(join(logical, "LEARNED.md"), "learned under the logical id\n");
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body.files).toEqual([
      { name: "LEARNED.md", altitude: "seat", path: join(own(), "LEARNED.md"), resolvedPath: join(logical, "LEARNED.md"), source: "logical-id",
        content: "learned under the logical id\n", extent: "whole-file",
        advisory: "LEARNED.md was found in seats/advisor.lead/ (this seat's logical id); OpenRig reads this seat's files from seats/advisor-lead/." },
      absent("RECAP.md"),
    ]);
    expect(body.logicalIdFolder).toEqual({ logicalId: "advisor.lead", path: logical, used: true,
      note: "seats/advisor-lead/, the folder OpenRig reads this seat's files from, has neither LEARNED.md nor RECAP.md, so both were read from seats/advisor.lead/ (this seat's logical id). Nothing was moved or copied." });
    expect(body).toMatchObject({ rig: "team", seat: "advisor-lead", topologyRoot: root });
    // Read only: nothing was created in OpenRig's folder.
    expect(existsSync(own())).toBe(false);
    // Both files there: both come from there.
    writeFileSync(join(logical, "RECAP.md"), "recap under the logical id\n");
    expect((await read()).body.files.map((f: { source: string; content: string }) => [f.source, f.content]))
      .toEqual([["logical-id", "learned under the logical id\n"], ["logical-id", "recap under the logical id\n"]]);
  });

  it("OpenRig's folder wins whenever it has either file, and the two folders are never mixed: the other is only named", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    const logical = folder("advisor.lead");
    writeFileSync(join(logical, "LEARNED.md"), "logical learned"); writeFileSync(join(logical, "RECAP.md"), "logical recap");
    writeFileSync(join(folder("advisor-lead"), "RECAP.md"), "canonical recap");
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body.files).toEqual([absent("LEARNED.md"),
      { name: "RECAP.md", altitude: "seat", path: join(own(), "RECAP.md"), resolvedPath: join(own(), "RECAP.md"), source: "topology.root", content: "canonical recap", extent: "whole-file" }]);
    expect(body.logicalIdFolder).toEqual(named());
    expect(JSON.stringify(body)).not.toContain("logical learned");
    expect(JSON.stringify(body)).not.toContain("logical recap");
    // Both files in OpenRig's folder: the same.
    writeFileSync(join(own(), "LEARNED.md"), "canonical learned");
    const both = (await read()).body;
    expect(both.files.map((f: { source: string; content: string }) => [f.source, f.content])).toEqual([["topology.root", "canonical learned"], ["topology.root", "canonical recap"]]);
    expect(both.logicalIdFolder).toEqual(named());
  });

  it("an empty file in OpenRig's folder isn't absent: no other folder is read, only named", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "logical learned");
    writeFileSync(join(folder("advisor-lead"), "LEARNED.md"), "");
    const { body } = await read();
    expect(body.files[0]).toMatchObject({ source: "topology.root", content: "", extent: "whole-file" });
    expect(body.files[1]).toEqual(absent("RECAP.md"));
    expect(body.logicalIdFolder).toEqual(named());
    expect(JSON.stringify(body)).not.toContain("logical learned");
  });

  it("a file in OpenRig's folder that can't be read isn't absent: the read stays unavailable", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "logical learned");
    mkdirSync(join(folder("advisor-lead"), "LEARNED.md"));
    const res = await app.request("/api/context-packs/seat-knowledge?rig=team&seat=advisor-lead");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "seat_knowledge_unavailable", message: "The requested seat files could not be read." });
  });

  it("neither folder has either file: the answer is OpenRig's folder's, as before", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    folder("advisor.lead");
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body).toEqual({ rig: "team", seat: "advisor-lead", topologyRoot: root, files: [absent("LEARNED.md"), absent("RECAP.md")] });
  });

  it("another seat's logical-id folder is never read, nor a logical id that is another seat's own folder", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    seatOf("review.lead", "review-lead@team");
    writeFileSync(join(folder("review.lead"), "LEARNED.md"), "another seat's notes");
    expect((await read()).body).toEqual({ rig: "team", seat: "advisor-lead", topologyRoot: root, files: [absent("LEARNED.md"), absent("RECAP.md")] });
    // A seat whose own folder is named like this seat's logical id: that folder is the other seat's, so it isn't read.
    seatOf("scribe", "advisor.lead@team");
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "the scribe's own notes");
    const { body } = await read();
    expect(body.files).toEqual([absent("LEARNED.md"), absent("RECAP.md")]);
    expect(JSON.stringify(body)).not.toContain("scribe");
    // With a file in OpenRig's folder, the other seat's folder isn't named either.
    writeFileSync(join(folder("advisor-lead"), "LEARNED.md"), "mine");
    const withOwn = (await read()).body;
    expect(withOwn).not.toHaveProperty("logicalIdFolder");
    expect(JSON.stringify(withOwn)).not.toContain("scribe");
  });

  it("only a logical id that one recorded seat has: two seats with this folder, none, a folder that is its own logical id, or another rig's seat read nothing else", async () => {
    const quiet = async (seat = "advisor-lead") => expect((await read(seat)).body).not.toHaveProperty("logicalIdFolder");
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "logical learned");
    await quiet();                                                     // no seat recorded with this folder
    seatOf("advisor.lead", "advisor-lead@other-rig", repo.createRig("other-rig").id);
    await quiet();                                                     // another rig's seat
    seatOf("advisor.lead", "advisor-lead@team");
    seatOf("advisor.second", "advisor-lead@team");                     // a second seat recorded with the same folder
    await quiet();
    writeFileSync(join(folder("advisor-lead"), "RECAP.md"), "mine");
    await quiet();                                                     // nor named beside OpenRig's own file
    seatOf("solo", "solo@team");
    folder("solo");
    await quiet("solo");                                               // its folder is its logical id: nowhere else to look
  });

  it("only one live rig by that name: a second live rig with the same name, or an archived rig, reads nothing else", async () => {
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "logical learned");
    seatOf("advisor.lead", "advisor-lead@team");
    const second = repo.createRig("team").id;                          // a second live rig with the same name
    expect((await read()).body).not.toHaveProperty("logicalIdFolder");
    repo.archiveRig(second);                                           // one live rig again: its seat's logical-id folder is read
    expect((await read()).body.logicalIdFolder).toMatchObject({ logicalId: "advisor.lead", used: true });
    repo.archiveRig(rigId);                                            // the rig itself archived: nothing else is read
    expect((await read()).body).not.toHaveProperty("logicalIdFolder");
  });

  it("legacy reads are unchanged: OpenRig's folder in the legacy tree wins, and a logical-id folder is read under topology.root only", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    writeFileSync(join(folder("advisor.lead"), "LEARNED.md"), "logical learned");
    const oldOwn = folder("advisor-lead", legacy);
    writeFileSync(join(oldOwn, "RECAP.md"), "legacy recap");
    const first = (await read()).body;
    expect(first.files[1]).toMatchObject({ source: "legacy", resolvedPath: join(oldOwn, "RECAP.md"), content: "legacy recap" });
    expect(first.files[1].advisory).toContain("legacy-topology-read");
    expect(first.files[0]).toEqual(absent("LEARNED.md"));
    // OpenRig's folder has a file (in the legacy tree): the logical-id folder is only named.
    expect(first.logicalIdFolder).toEqual(named());
    expect(JSON.stringify(first)).not.toContain("logical learned");
    // Nothing in OpenRig's folder anywhere, and the logical-id folder only in the legacy tree: not read.
    rmSync(join(oldOwn, "RECAP.md")); rmSync(join(root, "rigs", "team", "seats", "advisor.lead"), { recursive: true });
    writeFileSync(join(folder("advisor.lead", legacy), "LEARNED.md"), "legacy logical learned");
    expect((await read()).body).toEqual({ rig: "team", seat: "advisor-lead", topologyRoot: root, files: [absent("LEARNED.md"), absent("RECAP.md")] });
  });

  it("beside OpenRig's own file, the logical-id folder is named only for a present file: an empty one counts; none, or an unreadable one, doesn't", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    writeFileSync(join(folder("advisor-lead"), "LEARNED.md"), "mine");
    const logical = folder("advisor.lead");
    expect((await read()).body).not.toHaveProperty("logicalIdFolder");       // the folder, with no file in it
    writeFileSync(join(logical, "RECAP.md"), "");
    expect((await read()).body.logicalIdFolder).toEqual(named());            // an empty file is present
    rmSync(join(logical, "RECAP.md")); mkdirSync(join(logical, "LEARNED.md"));
    const unreadable = await read();
    expect(unreadable.status).toBe(200);
    expect(unreadable.body).not.toHaveProperty("logicalIdFolder");          // a file there that can't be read: no hint
    expect(unreadable.body.files[0]).toMatchObject({ source: "topology.root", content: "mine" });
  });

  it("a logical-id folder with a file that can't be read: OpenRig's folder's answer, with a note that says so", async () => {
    seatOf("advisor.lead", "advisor-lead@team");
    const logical = folder("advisor.lead");
    mkdirSync(join(logical, "LEARNED.md"));
    const { status, body } = await read();
    expect(status).toBe(200);
    expect(body.files).toEqual([absent("LEARNED.md"), absent("RECAP.md")]);
    expect(body.logicalIdFolder).toEqual({ logicalId: "advisor.lead", path: logical, used: false,
      note: "seats/advisor.lead/ (this seat's logical id) has a file that couldn't be read, so this answer shows only seats/advisor-lead/, the folder OpenRig reads this seat's files from." });
  });
});
