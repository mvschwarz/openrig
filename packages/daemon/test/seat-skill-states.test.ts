// Discussion #5420: `rig skill loadout --seat` and `rig skill audit` compare a seat's skills with what its spec declares
// today, in four states kept apart: declared, resolved, projected (by OpenRig's record of writing the copy) and loaded,
// which no file can show, so it is never read from one. An explicit apply removes OpenRig's own unchanged copy of a skill
// the spec no longer declares, keeps an edited one and leaves a copy OpenRig never wrote alone, naming each.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { inspectSkillDirectory, reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill-catalog.js";
import { ensureSeatSkillPlugin, recordSeatSkillWrite, seatSkillLocation, seatSkillPaths, writeSeatSkillCatalog, writeSeatSkillRouter } from "../src/domain/seat-skill-storage.js";
import { applySeatSkills, inspectSeatSkills, reconcileAppSkills, type SeatRef, type SeatSkillSender } from "../src/domain/seat-skill-apply.js";
import { skillsRoutes } from "../src/routes/skills.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
// Imported with the file, not inside a test: loading the whole app the first time takes longer than a test's own timeout
// on a loaded machine, and that time isn't the test's.
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
const dbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const skill = (id: string, trigger: string) => `---\nname: ${id}\ndescription: ${trigger}\n---\n\n# ${id}\n`;
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

/** A Codex seat whose storage holds a managed-loadout skill, agent-spec skills OpenRig copied (one edited since), a startup
 *  file installed as a skill, two copies of skills its spec no longer declares (one edited since), a folder someone put
 *  there, and the router. */
function seatFixture() {
  const home = scratch("seat-states-");
  const catalog = join(home, "catalog");
  put(join(catalog, "queue-handoff", "SKILL.md"), skill("queue-handoff", "Use when handing work to another seat."));
  writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", catalog, ...args], { encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "t@openrig.invalid"); git("config", "user.name", "T"); git("add", "."); git("commit", "-qm", "c");
  const seat: SeatRef = { nodeId: "node-1", rigId: `rig-${Math.random().toString(36).slice(2)}`, logicalId: "dev.impl", runtime: "codex", sessionName: "dev-impl@team", cwd: join(home, "project") };
  mkdirSync(seat.cwd, { recursive: true });
  const paths = seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime: "codex" });
  roots.push(paths.root);
  const resolved = resolveSkillLoadout({ catalogRoot: catalog, topologySkills: ["queue-handoff"] });
  if (!resolved.ok) throw new Error(JSON.stringify(resolved.errors));
  expect(reconcileSkillLoadout({ loadout: resolved.loadout, runtime: "codex", cwd: seat.cwd, apply: true, topologyOwner: seat.sessionName, location: seatSkillLocation(paths, "codex") }).ok).toBe(true);
  const src = join(home, "agent");
  const copy = (id: string, file = join(src, id, "SKILL.md")) => {
    const text = readFileSync(file, "utf8");
    const dest = join(paths.skillsRoot, id, "SKILL.md");
    put(dest, text);
    recordSeatSkillWrite(paths.skillsRoot, dest, file, text);
  };
  for (const id of ["tdd", "notes", "old", "retired", "aws"]) put(join(src, id, "SKILL.md"), skill(id, `Use when ${id}.`));
  put(join(src, "start", "onboard", "SKILL.md"), skill("onboard", "Use when starting."));
  copy("tdd"); copy("notes"); copy("old"); copy("retired");
  copy("onboard", join(src, "start", "onboard", "SKILL.md"));
  put(join(paths.skillsRoot, "notes", "SKILL.md"), "the seat's own notes");
  put(join(paths.skillsRoot, "retired", "SKILL.md"), "the seat's own edit of a skill no longer declared");
  put(join(paths.skillsRoot, "mine", "SKILL.md"), skill("mine", "Someone's own skill."));
  writeSeatSkillCatalog(paths);
  writeSeatSkillRouter(paths);
  const today = {
    selected: new Set(["queue-handoff", "tdd", "notes", "aws", "ghost"]), following: [], loadout: resolved.loadout,
    declared: ["tdd", "notes", "aws", "ghost"].map((id) => ({ id, source: join(src, id) })),
    startupSkills: [{ id: "onboard", source: join(src, "start", "onboard", "SKILL.md") }],
  };
  const sent: string[] = [];
  const sender: SeatSkillSender = { send: async (_s, text) => { sent.push(text); return { ok: true, outcome: "delivered" }; } };
  const db = createAllMigrationsTestDb();
  dbs.push(db);
  return { seat, paths, src, today, sender, sent, db, catalog };
}

type Row = { id: string; declared: string; declaredBy?: string; resolved: string; projected: string; loaded: string; notes: string[] };
const rowOf = (rows: Row[] | undefined, id: string) => rows?.find((row) => row.id === id);

describe("discussion #5420: a seat's skills in four separate states", () => {
  it("declared, resolved and projected come from today's spec and OpenRig's record of writing each copy, apart", () => {
    const f = seatFixture();
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    expect(states?.spec).toEqual({ read: true });
    const rows = states?.skills as Row[] | undefined;
    expect(rowOf(rows, "tdd")).toMatchObject({ declared: "declared", declaredBy: "agent_spec", resolved: "resolved", projected: "current" });
    expect(rowOf(rows, "queue-handoff")).toMatchObject({ declared: "declared", declaredBy: "loadout", resolved: "resolved", projected: "current" });
    expect(rowOf(rows, "onboard")).toMatchObject({ declared: "declared", declaredBy: "startup_file", resolved: "resolved", projected: "current" });
    expect(rowOf(rows, "notes")).toMatchObject({ declared: "declared", resolved: "resolved", projected: "edited" });
    expect(rowOf(rows, "notes")?.notes.join(" ")).toContain("was edited");
    expect(rowOf(rows, "aws")).toMatchObject({ declared: "declared", resolved: "resolved", projected: "absent" });
    expect(rowOf(rows, "ghost")).toMatchObject({ declared: "declared", resolved: "unresolved", projected: "absent" });
    expect(rowOf(rows, "ghost")?.notes.join(" ")).toContain("can't be read");
    expect(rowOf(rows, "old")).toMatchObject({ declared: "not_declared", resolved: "not_declared", projected: "current" });
    expect(rowOf(rows, "mine")).toMatchObject({ declared: "not_declared", projected: "not_openrigs" });
    // The router OpenRig generates there isn't one of the seat's skills.
    expect(rowOf(rows, "openrig-seat-router")).toBeUndefined();
    expect(states?.declaredNotProjected).toEqual(["aws", "ghost"]);
    expect(rowOf(rows, "retired")).toMatchObject({ declared: "not_declared", projected: "edited" });
    expect(states?.noLongerDeclared.openrigs).toEqual(["old"]);
    expect(states?.noLongerDeclared.kept).toEqual([
      { id: "mine", why: expect.stringContaining("is not a file OpenRig wrote") },
      { id: "retired", why: expect.stringContaining("was edited") },
    ]);
  });

  it("OpenRig's copy of a source that changed since reads as behind its source, not current", () => {
    const f = seatFixture();
    put(join(f.src, "tdd", "SKILL.md"), skill("tdd", "Use when tdd, v2."));
    const rows = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison?.skills as Row[] | undefined;
    expect(rowOf(rows, "tdd")).toMatchObject({ declared: "declared", resolved: "resolved", projected: "behind_source" });
  });

  it("loaded is never read from a file: unknown while the seat runs or when that can't be told, and no only once its session ended", () => {
    const f = seatFixture();
    const loaded = (occupant: string | null, running?: "running" | "stopped" | "unknown") =>
      new Set(inspectSeatSkills(f.seat, occupant, f.db, null, f.today, running).comparison?.skills.map((row) => row.loaded));
    const running = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today, "running").comparison;
    expect(new Set(running?.skills.map((row) => row.loaded))).toEqual(new Set(["unknown"]));
    expect(running?.loadedNote).toContain("OpenRig sees only the transport's delivery, not what the agent read");
    // An occupant's generation outlives its session: a session recorded as ended reads not running, generation or not.
    const stopped = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today, "stopped").comparison;
    expect(new Set(stopped?.skills.map((row) => row.loaded))).toEqual(new Set(["not_running"]));
    expect(stopped?.loadedNote).toBe("the seat has no running agent, so nothing is loaded");
    expect(loaded(null, "stopped")).toEqual(new Set(["not_running"]));
    // No generation that can be named doesn't make a running seat stopped, and a state nobody read is unknown.
    expect(loaded(null, "running")).toEqual(new Set(["unknown"]));
    expect(loaded(null)).toEqual(new Set(["unknown"]));
    expect(loaded("gen-1", "unknown")).toEqual(new Set(["unknown"]));
  });

  it("a Codex skill added to the storage after its list was delivered doesn't read as in that list; once the new list is delivered, it does", async () => {
    const f = seatFixture();
    const delivered = "in the skill list confirmed delivered to this agent at";
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(f.sent).toHaveLength(1);
    // A skill lands in the storage; the catalog isn't written again, so the agent wasn't sent it.
    put(join(f.paths.skillsRoot, "late", "SKILL.md"), skill("late", "Use when late."));
    const rows = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today, "running").comparison?.skills as Row[] | undefined;
    expect(rowOf(rows, "tdd")?.notes.join(" ")).toContain(delivered);
    expect(rowOf(rows, "late")).toMatchObject({ declared: "not_declared", loaded: "unknown" });
    expect(rowOf(rows, "late")?.notes.join(" ")).not.toContain(delivered);
    // The next apply writes the list with it and delivers it: now both are in the list delivered.
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]).toContain(join(f.paths.skillsRoot, "late", "SKILL.md"));
    const after = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today, "running").comparison?.skills as Row[] | undefined;
    expect(rowOf(after, "late")?.notes.join(" ")).toContain(delivered);
    expect(rowOf(after, "tdd")?.notes.join(" ")).toContain(delivered);
    expect(new Set(after?.map((row) => row.loaded))).toEqual(new Set(["unknown"]));
  });

  it("a startup file that couldn't be read keeps its skill declared: by its name as unresolved, by its content as declared unknown; an apply keeps both copies", async () => {
    const f = seatFixture();
    // onboard's source is gone (its name, SKILL.md, makes it a skill). kit/howto.md could be one only by its content, which
    // couldn't be read either; elsewhere/notes.md the same, with no copy in the storage.
    rmSync(join(f.src, "start"), { recursive: true, force: true });
    const howto = join(f.src, "kit", "howto.md");
    const copy = join(f.paths.skillsRoot, "kit", "howto.md");
    put(copy, "# SKILL howto\n");
    recordSeatSkillWrite(f.paths.skillsRoot, copy, howto, "# SKILL howto\n");
    const today = { ...f.today, startupSkills: [
      { id: "onboard", source: join(f.src, "start", "onboard", "SKILL.md"), unread: "skill" as const },
      { id: "kit", source: howto, unread: "maybe" as const },
      { id: "elsewhere", source: join(f.src, "elsewhere", "notes.md"), unread: "maybe" as const },
    ] };
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, today).comparison;
    const rows = states?.skills as Row[] | undefined;
    expect(rowOf(rows, "onboard")).toMatchObject({ declared: "declared", declaredBy: "startup_file", resolved: "unresolved" });
    expect(rowOf(rows, "onboard")?.notes.join(" ")).toContain("can't be read");
    expect(rowOf(rows, "kit")).toMatchObject({ declared: "unknown", resolved: "unknown", projected: "behind_source" });
    expect(rowOf(rows, "kit")?.notes.join(" ")).toContain(`its startup file ${howto} can't be read, so OpenRig can't tell whether it installs this skill`);
    expect(rowOf(rows, "elsewhere")).toBeUndefined();
    expect(states?.declaredNotProjected).toEqual(["aws", "ghost"]);
    expect(states?.noLongerDeclared.openrigs).toEqual(["old"]);
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today });
    expect(out.disk.declared?.noLongerDeclared.removed).toEqual(["old"]);
    expect(readFileSync(copy, "utf8")).toBe("# SKILL howto\n");
    expect(readFileSync(join(f.paths.skillsRoot, "onboard", "SKILL.md"), "utf8")).toBe(skill("onboard", "Use when starting."));
    expect(readFileSync(f.paths.projectionsPath, "utf8")).toContain(JSON.stringify(copy));
  });

  it("a nested file in a skill folder copied whole compares with its source by the same name: current, behind once the source gains a file, current after an apply", async () => {
    const f = seatFixture();
    const kit = join(f.src, "kit");
    put(join(kit, "SKILL.md"), skill("kit", "Use when checking."));
    put(join(kit, "scripts", "check.sh"), "#!/bin/sh\necho ok\n");
    const today = { ...f.today, selected: new Set([...f.today.selected, "kit"]), declared: [...f.today.declared, { id: "kit", source: kit }] };
    const projected = () => rowOf(inspectSeatSkills(f.seat, "gen-1", f.db, null, today).comparison?.skills as Row[] | undefined, "kit")?.projected;
    expect((await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today })).disk.declared?.added).toContain("kit");
    expect(readFileSync(join(f.paths.skillsRoot, "kit", "scripts", "check.sh"), "utf8")).toBe("#!/bin/sh\necho ok\n");
    expect(projected()).toBe("current");
    put(join(kit, "scripts", "lint.sh"), "#!/bin/sh\n");
    expect(projected()).toBe("behind_source");
    expect((await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today })).disk.declared?.refreshed).toContain("kit");
    expect(projected()).toBe("current");
  });

  it("a Codex skill in the list confirmed delivered to this agent says so, and still reads loaded unknown", async () => {
    const f = seatFixture();
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(f.sent).toHaveLength(1);
    const rows = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison?.skills as Row[] | undefined;
    expect(rowOf(rows, "tdd")).toMatchObject({ loaded: "unknown" });
    expect(rowOf(rows, "tdd")?.notes.join(" ")).toContain("in the skill list confirmed delivered to this agent at");
  });

  it("when today's spec can't be read, what the storage holds is listed with declared and resolved unknown, and nothing is named no longer declared", () => {
    const f = seatFixture();
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, { unavailable: "dev.impl has no launch recipe" }).comparison;
    expect(states?.spec).toEqual({ read: false, reason: "dev.impl has no launch recipe" });
    expect(rowOf(states?.skills as Row[] | undefined, "tdd")).toMatchObject({ declared: "unknown", resolved: "unknown", projected: "current" });
    expect(states?.declaredNotProjected).toEqual([]);
    expect(states?.noLongerDeclared).toEqual({ openrigs: [], kept: [] });
  });

  it("an explicit apply removes OpenRig's unchanged copy of a skill no longer declared, as it removes a deselected one, and its record", async () => {
    const f = seatFixture();
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(out.disk.ok).toBe(true);
    expect(out.disk.removed).toContain("old");
    expect(out.disk.declared?.noLongerDeclared.removed).toEqual(["old"]);
    expect(existsSync(join(f.paths.skillsRoot, "old"))).toBe(false);
    expect(readFileSync(f.paths.projectionsPath, "utf8")).not.toContain(join(f.paths.skillsRoot, "old", "SKILL.md"));
    // The apply copied in the declared skill that was missing; the comparison after it reads it projected, and "old" is gone.
    expect(rowOf(out.inspection.comparison?.skills as Row[] | undefined, "aws")).toMatchObject({ declared: "declared", projected: "current" });
    expect(rowOf(out.inspection.comparison?.skills as Row[] | undefined, "old")).toBeUndefined();
  });

  it("an explicit apply keeps an edited copy of a skill no longer declared and names it", async () => {
    const f = seatFixture();
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(out.disk.removed).not.toContain("retired");
    expect(out.disk.declared?.noLongerDeclared.kept).toContainEqual({ id: "retired", why: expect.stringContaining("was edited") });
    expect(readFileSync(join(f.paths.skillsRoot, "retired", "SKILL.md"), "utf8")).toBe("the seat's own edit of a skill no longer declared");
  });

  it("an explicit apply leaves a copy OpenRig never wrote untouched, and names it", async () => {
    const f = seatFixture();
    const before = readFileSync(join(f.paths.skillsRoot, "mine", "SKILL.md"), "utf8");
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(out.disk.removed).not.toContain("mine");
    expect(out.disk.declared?.noLongerDeclared.kept).toContainEqual({ id: "mine", why: expect.stringContaining("is not a file OpenRig wrote") });
    expect(readFileSync(join(f.paths.skillsRoot, "mine", "SKILL.md"), "utf8")).toBe(before);
  });
});

type Stored = { state: string; selected?: string[]; notDeclared?: string[]; reason?: string };

describe("discussion #5420: what the comparison can't establish reads unknown, and the stored selection is compared too", () => {
  it.each(["missing", "unreadable"] as const)("a %s projection record: a copy only it could vouch for reads projected unknown, the loadout's own record still counts, and the comparison says why", async (damage) => {
    const f = seatFixture();
    if (damage === "missing") rmSync(f.paths.projectionsPath);
    else writeFileSync(f.paths.projectionsPath, "{ not a record");
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    const rows = states?.skills as Row[] | undefined;
    // The agent spec's copies, the startup file's and those no longer declared: only that record could say they're OpenRig's.
    for (const id of ["tdd", "notes", "onboard", "old", "retired", "mine"]) {
      expect(rowOf(rows, id), id).toMatchObject({ projected: "unknown" });
      expect(rowOf(rows, id)?.notes.join(" "), id).toContain("can't be told");
    }
    expect(states?.projections).toEqual({ read: false, reason: expect.stringContaining(f.paths.projectionsPath) });
    expect(rowOf(rows, "tdd")).toMatchObject({ declared: "declared", declaredBy: "agent_spec", resolved: "resolved" });
    // The managed loadout's copy keeps what its own record (skill-loadout.json) shows, and says the other record can't be used.
    expect(rowOf(rows, "queue-handoff")).toMatchObject({ declared: "declared", declaredBy: "loadout", projected: "current" });
    expect(rowOf(rows, "queue-handoff")?.notes.join(" ")).toContain("the projection record can't be used");
    // A declared skill with nothing on disk is still not projected: that's read from the storage, not from the record.
    expect(states?.declaredNotProjected).toEqual(["aws", "ghost"]);
    // Nothing reads as OpenRig's unchanged copy to remove: each copy it can't vouch for is kept, with why.
    expect(states?.noLongerDeclared.openrigs).toEqual([]);
    expect(states?.noLongerDeclared.kept).toEqual(expect.arrayContaining([
      { id: "old", why: expect.stringContaining("can't be told") }, { id: "mine", why: expect.stringContaining("can't be told") }]));
    // An apply then removes none of them.
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(out.disk.declared?.noLongerDeclared.removed).toEqual([]);
    expect(existsSync(join(f.paths.skillsRoot, "old", "SKILL.md"))).toBe(true);
  });

  it("a skill the seat's stored selection still selects that today's spec doesn't declare is named, also once its folder is gone", () => {
    const f = seatFixture();
    // The seat launched with a second catalog skill, which its spec has since dropped (f.today declares queue-handoff alone).
    put(join(f.catalog, "retro", "SKILL.md"), skill("retro", "Use when looking back."));
    for (const args of [["add", "."], ["commit", "-qm", "retro"]]) execFileSync("git", ["-C", f.catalog, ...args]);
    const launched = resolveSkillLoadout({ catalogRoot: f.catalog, topologySkills: ["queue-handoff", "retro"] });
    if (!launched.ok) throw new Error(JSON.stringify(launched.errors));
    expect(reconcileSkillLoadout({ loadout: launched.loadout, runtime: "codex", cwd: f.seat.cwd, apply: true, topologyOwner: f.seat.sessionName,
      location: seatSkillLocation(f.paths, "codex") }).ok).toBe(true);
    const read = () => inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    const stored = "the seat's stored selection (skill-loadout.json) still selects it; today's spec doesn't declare it";
    let states = read();
    expect(states?.storedSelection).toEqual({ state: "read", selected: ["queue-handoff", "retro"], notDeclared: ["retro"] });
    expect(rowOf(states?.skills as Row[] | undefined, "retro")).toMatchObject({ declared: "not_declared", projected: "current" });
    expect(rowOf(states?.skills as Row[] | undefined, "retro")?.notes).toContain(stored);
    // Its folder goes (removed by hand): nothing is on disk, and it still shows.
    rmSync(join(f.paths.skillsRoot, "retro"), { recursive: true, force: true });
    states = read();
    expect(states?.storedSelection).toEqual({ state: "read", selected: ["queue-handoff", "retro"], notDeclared: ["retro"] });
    expect(rowOf(states?.skills as Row[] | undefined, "retro")).toMatchObject({ declared: "not_declared", resolved: "not_declared", projected: "absent", notes: [stored] });
    // It isn't a declared skill gone missing, nor a copy to remove.
    expect(states?.declaredNotProjected).toEqual(["aws", "ghost"]);
    expect(states?.noLongerDeclared.openrigs).toEqual(["old"]);
  });

  it.each(["missing", "unreadable"] as const)("a %s stored selection has its own status, never an empty selection, and the rest of the comparison still reads", (damage) => {
    const f = seatFixture();
    expect(inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison?.storedSelection).toEqual({ state: "read", selected: ["queue-handoff"], notDeclared: [] });
    if (damage === "missing") rmSync(f.paths.manifestPath);
    else writeFileSync(f.paths.manifestPath, "{ not a selection");
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    expect(states?.storedSelection).toEqual({ state: damage === "missing" ? "none" : "unreadable", reason: expect.stringContaining(f.paths.manifestPath) });
    expect(states?.spec).toEqual({ read: true });
    expect(states?.projections).toEqual({ read: true });
    expect(rowOf(states?.skills as Row[] | undefined, "tdd")).toMatchObject({ declared: "declared", projected: "current" });
    expect(states?.declaredNotProjected).toEqual(["aws", "ghost"]);
    // A loadout record that's there but can't be read can't vouch for its copy: unknown, never "not OpenRig's".
    if (damage === "unreadable") expect(rowOf(states?.skills as Row[] | undefined, "queue-handoff")).toMatchObject({ projected: "unknown" });
  });

  /** The fixture's seat given one app's skill (the app's own owner in its loadout record, which sorts before the seat's own). */
  function withAppSkill(f: ReturnType<typeof seatFixture>) {
    const app = scratch("seat-states-app-");
    const dir = join(app, "skills", "drawing");
    put(join(dir, "SKILL.md"), skill("drawing", "Use when drawing."));
    const entry = { id: "drawing", sourceDir: dir, sourceRoot: app, revision: "app:sketch@1.0.0", ...inspectSkillDirectory(dir), selectedBy: ["topology" as const] };
    expect(reconcileAppSkills(f.seat, "sketch", [entry], f.catalog).ok).toBe(true);
    const selections = () => JSON.parse(readFileSync(f.paths.manifestPath, "utf8")).topologySelections as Record<string, string[]>;
    expect(Object.keys(selections())).toEqual(["app:sketch", f.seat.sessionName]);
    return selections;
  }

  it("an apply with today's spec reconciles the seat's own selection, never an app's that sorts first: the app's skill stays selected and on disk", async () => {
    const f = seatFixture();
    const selections = withAppSkill(f);
    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.catalog, sender: f.sender, today: f.today });
    expect(out.disk.ok).toBe(true);
    expect(selections()).toEqual({ "app:sketch": ["drawing"], [f.seat.sessionName]: ["queue-handoff"] });
    expect(out.disk.removed).not.toContain("drawing");
    expect(existsSync(join(f.paths.skillsRoot, "drawing", "SKILL.md"))).toBe(true);
  });

  it("an app's copy reads as the app's, which an apply keeps, never as one the seat's own selection dropped", () => {
    const f = seatFixture();
    withAppSkill(f);
    const states = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    const notes = rowOf(states?.skills as Row[] | undefined, "drawing")?.notes ?? [];
    expect(notes).toContain("an app's skill (app:sketch in the seat's stored selection); an apply keeps it");
    expect(notes.join(" ")).not.toContain("removes it");
    expect(states?.storedSelection).toEqual({ state: "read", selected: ["queue-handoff"], notDeclared: [] });
    expect(states?.noLongerDeclared.openrigs).not.toContain("drawing");
  });
});

describe("discussion #5420: the seat routes and the audit carry the comparison", () => {
  function seatWithoutRecipe(name: string) {
    const db = createFullTestDb();
    dbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig(name);
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" }); // no launch recipe
    const registered = new SessionRegistry(db).registerSession(node.id, `dev-impl@${name}`);
    const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "codex" });
    roots.push(paths.root);
    put(join(paths.skillsRoot, "mine", "SKILL.md"), skill("mine", "Someone's own skill."));
    writeSeatSkillCatalog(paths);
    return { db, rig, node, paths, createTestApp, session: `dev-impl@${name}`, sessionId: registered.id };
  }

  /** The audit route over the seat's database, with a seat resolution that can't read its spec, or the one given. */
  function auditApp(s: { db: ReturnType<typeof createFullTestDb> },
    pod: unknown = { seatSkillSelection: async () => ({ ok: false, reason: "dev.impl has no launch recipe" }) }) {
    const home = scratch("seat-states-audit-home-");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("skillLibraryDiscoveryService" as never, {} as never);
      c.set("homedir" as never, home as never);
      c.set("cwd" as never, home as never);
      c.set("pluginsDir" as never, join(home, "plugins") as never);
      c.set("mirrorRepoRoot" as never, join(home, "no-checkout") as never);
      c.set("db" as never, s.db as never);
      c.set("podInstantiator" as never, pod as never);
      await next();
    });
    app.route("/api/skills", skillsRoutes());
    return app;
  }

  it("GET /seat reads loaded from the session's own status, and keeps the occupant generation its deliveries are recorded against", async () => {
    const s = seatWithoutRecipe("seat-states-live");
    const registry = new SessionRegistry(s.db);
    const { app } = s.createTestApp(s.db);
    const read = async () => await (await app.request(`/api/skills/seat?session=${encodeURIComponent(s.session)}`, { headers: { Host: "127.0.0.1:7433" } }))
      .json() as { occupant: string | null; comparison?: { skills: Row[]; loadedNote: string } };
    const generation = registry.currentOccupantTenure(s.node.id)?.generationUuid;
    expect(generation).toBeTruthy();
    registry.updateStatus(s.sessionId, "running");
    const live = await read();
    expect(live.occupant).toBe(generation);
    expect(rowOf(live.comparison?.skills, "mine")).toMatchObject({ loaded: "unknown" });
    // The seat exits. Its generation stays recorded, for the deliveries made to it, but nothing runs.
    registry.updateStatus(s.sessionId, "exited");
    const ended = await read();
    expect(ended.occupant).toBe(generation);
    expect(rowOf(ended.comparison?.skills, "mine")).toMatchObject({ loaded: "not_running" });
    expect(ended.comparison?.loadedNote).toBe("the seat has no running agent, so nothing is loaded");
    // A running session whose occupant generation can't be named isn't read as stopped.
    registry.updateStatus(s.sessionId, "running");
    s.db.prepare("UPDATE sessions SET occupant_tenure_unknown = 1 WHERE id = ?").run(s.sessionId);
    const unnamed = await read();
    expect(unnamed.occupant).toBeNull();
    expect(rowOf(unnamed.comparison?.skills, "mine")).toMatchObject({ loaded: "unknown" });
  });

  it("GET /audit names a seat's newest session by registration order, also when the clock stepped back between two registrations", async () => {
    const s = seatWithoutRecipe("seat-states-order");
    const later = "dev-impl-next@seat-states-order";
    const second = new SessionRegistry(s.db).registerSession(s.node.id, later);
    // The clock stepped back: the newer registration carries the earlier time.
    s.db.prepare("UPDATE sessions SET created_at = '2000-01-01 00:00:00' WHERE id = ?").run(second.id);
    const res = await auditApp(s).request("/api/skills/audit");
    expect(res.status).toBe(200);
    const body = await res.json() as { seats?: Array<{ session: string; runtime: string }> };
    expect(body.seats?.map((seat) => [seat.session, seat.runtime])).toEqual([[later, "codex"]]);
  });

  it("GET /seat and POST /seat/apply compare with today's spec, and say why when it can't be read", async () => {
    const s = seatWithoutRecipe("seat-states-routes");
    const { app } = s.createTestApp(s.db);
    const read = await app.request(`/api/skills/seat?session=${encodeURIComponent(s.session)}`, { headers: { Host: "127.0.0.1:7433" } });
    expect(read.status).toBe(200);
    const body = await read.json() as { comparison?: { spec: unknown; skills: Row[] } };
    expect(body.comparison?.spec).toEqual({ read: false, reason: "dev.impl has no launch recipe" });
    expect(rowOf(body.comparison?.skills, "mine")).toMatchObject({ declared: "unknown", projected: "not_openrigs" });
    const applied = await app.request("/api/skills/seat/apply", { method: "POST", headers: { Host: "127.0.0.1:7433", "Content-Type": "application/json" },
      body: JSON.stringify({ session: s.session }) });
    const after = await applied.json() as { inspection: { comparison?: { spec: unknown } }; todayUnavailable?: string };
    expect(after.todayUnavailable).toBe("dev.impl has no launch recipe");
    expect(after.inspection.comparison?.spec).toEqual({ read: false, reason: "dev.impl has no launch recipe" });
  });

  it("GET /audit lists each seat that keeps its own skills with the same comparison, outside its findings", async () => {
    const s = seatWithoutRecipe("seat-states-audit");
    // Its session ended, so loaded reads no.
    new SessionRegistry(s.db).updateStatus(s.sessionId, "exited");
    const res = await auditApp(s).request("/api/skills/audit");
    expect(res.status).toBe(200);
    const body = await res.json() as { totalFindings: number; seats?: Array<{ session: string; runtime: string; comparison: { spec: unknown; skills: Row[] } }> };
    expect(body.seats?.map((seat) => [seat.session, seat.runtime])).toEqual([[s.session, "codex"]]);
    expect(body.seats?.[0]?.comparison.spec).toEqual({ read: false, reason: "dev.impl has no launch recipe" });
    expect(rowOf(body.seats?.[0]?.comparison.skills, "mine")).toMatchObject({ declared: "unknown", projected: "not_openrigs", loaded: "not_running" });
    expect(typeof body.totalFindings).toBe("number");
  });

  /** A Claude seat whose agent spec selects a plugin (uses.plugins) that delivers one skill, with its launch recipe, and its storage
   *  holding today's selection as a launch projects it (the managed loadout's reconcile into the seat's own plugin). */
  async function pluginSeat() {
    const db = createFullTestDb();
    dbs.push(db);
    // The seat read reads the occupant's deliveries (outbox_entries), which the shared core fixture leaves out.
    migrate(db, ALL_MIGRATIONS);
    const home = scratch("seat-states-plugin-");
    const rigRoot = join(home, "rig"), plugin = join(home, "plugins", "review-kit");
    put(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "review-kit", version: "1.0.0" }));
    put(join(plugin, "skills", "code-review", "SKILL.md"), skill("code-review", "Use when reviewing code."));
    put(join(rigRoot, "agents", "impl", "agent.yaml"), `name: impl\nversion: "1.0"\nresources:\n  plugins:\n    - id: review-kit\n      source: { kind: local, path: ${plugin} }\nprofiles:\n  default:\n    uses:\n      plugins: [review-kit]\n`);
    const setup = createTestApp(db, { podInstantiatorFsOps: { exists: (p: string) => existsSync(p), readFile: (p: string) => readFileSync(p, "utf8") } });
    const rig = setup.rigRepo.createRig("plugin-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-plugin", rig.id, "dev", "Development");
    const node = setup.rigRepo.addNode(rig.id, "dev.impl", { runtime: "claude-code", podId: "pod-plugin", cwd: rigRoot,
      launchRecipe: { version: 1 as const, rigRoot, rigSpec: { version: "0.2", name: "plugin-rig",
        pods: [{ id: "dev", label: "Development", members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }],
        edges: [] } } });
    const session = "dev-impl@plugin-rig";
    new SessionRegistry(db).registerSession(node.id, session);
    const today = await setup.podInstantiator.seatSkillSelection(rig.id, node.id);
    if (!today.ok) throw new Error(today.reason);
    expect(today.selection.loadout?.entries.find((entry) => entry.id === "code-review")?.pluginId).toBe("review-kit");
    const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" });
    roots.push(paths.root);
    ensureSeatSkillPlugin(paths);
    const reconciled = reconcileSkillLoadout({ loadout: today.selection.loadout!, runtime: "claude-code", cwd: rigRoot, apply: true, topologyOwner: session,
      location: seatSkillLocation(paths, "claude-code") });
    if (!reconciled.ok) throw new Error(JSON.stringify(reconciled.errors));
    writeSeatSkillRouter(paths);
    type Comparison = { skills: Row[]; declaredNotProjected: string[]; noLongerDeclared: { openrigs: string[]; kept: Array<{ id: string }> }; storedSelection?: Stored };
    const seatRead = await (await setup.app.request(`/api/skills/seat?session=${encodeURIComponent(session)}`, { headers: { Host: "127.0.0.1:7433" } }))
      .json() as { comparison?: Comparison };
    const audit = await (await auditApp({ db }, setup.podInstantiator).request("/api/skills/audit")).json() as { seats?: Array<{ session: string; comparison: Comparison }> };
    return { surfaces: [["seat", seatRead.comparison], ["audit", audit.seats?.find((seat) => seat.session === session)?.comparison]] as const };
  }

  it("a skill a selected plugin delivers (uses.plugins) reads declared and current on the seat read and the audit, never missing or no longer declared", async () => {
    const { surfaces } = await pluginSeat();
    for (const [surface, comparison] of surfaces) {
      expect(rowOf(comparison?.skills, "code-review"), surface).toMatchObject({ declared: "declared", declaredBy: "loadout", resolved: "resolved", projected: "current" });
      expect(comparison?.declaredNotProjected, surface).not.toContain("code-review");
      expect(comparison?.noLongerDeclared.openrigs, surface).not.toContain("code-review");
      expect(comparison?.noLongerDeclared.kept.map((kept) => kept.id), surface).not.toContain("code-review");
    }
  });

  it("the stored selection holds a plugin-delivered skill and never names it as no longer declared, on the seat read and the audit", async () => {
    const { surfaces } = await pluginSeat();
    for (const [surface, comparison] of surfaces) {
      expect(comparison?.storedSelection, surface).toEqual({ state: "read", selected: expect.arrayContaining(["code-review"]), notDeclared: [] });
    }
  });
});
