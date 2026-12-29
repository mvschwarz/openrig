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
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill-catalog.js";
import { recordSeatSkillWrite, seatSkillLocation, seatSkillPaths, writeSeatSkillCatalog, writeSeatSkillRouter } from "../src/domain/seat-skill-storage.js";
import { applySeatSkills, inspectSeatSkills, type SeatRef, type SeatSkillSender } from "../src/domain/seat-skill-apply.js";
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

  it("loaded is never read from a file: unknown while the seat runs, and no while it doesn't", () => {
    const f = seatFixture();
    const running = inspectSeatSkills(f.seat, "gen-1", f.db, null, f.today).comparison;
    expect(new Set(running?.skills.map((row) => row.loaded))).toEqual(new Set(["unknown"]));
    expect(running?.loadedNote).toContain("OpenRig sees only the transport's delivery, not what the agent read");
    const stopped = inspectSeatSkills(f.seat, null, f.db, null, f.today).comparison;
    expect(new Set(stopped?.skills.map((row) => row.loaded))).toEqual(new Set(["not_running"]));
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

describe("discussion #5420: the seat routes and the audit carry the comparison", () => {
  function seatWithoutRecipe(name: string) {
    const db = createFullTestDb();
    dbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig(name);
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" }); // no launch recipe
    new SessionRegistry(db).registerSession(node.id, `dev-impl@${name}`);
    const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "codex" });
    roots.push(paths.root);
    put(join(paths.skillsRoot, "mine", "SKILL.md"), skill("mine", "Someone's own skill."));
    writeSeatSkillCatalog(paths);
    return { db, rig, node, paths, createTestApp, session: `dev-impl@${name}` };
  }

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
    const home = scratch("seat-states-audit-home-");
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("skillLibraryDiscoveryService" as never, {} as never);
      c.set("homedir" as never, home as never);
      c.set("cwd" as never, home as never);
      c.set("pluginsDir" as never, join(home, "plugins") as never);
      c.set("mirrorRepoRoot" as never, join(home, "no-checkout") as never);
      c.set("db" as never, s.db as never);
      c.set("podInstantiator" as never, { seatSkillSelection: async () => ({ ok: false, reason: "dev.impl has no launch recipe" }) } as never);
      await next();
    });
    app.route("/api/skills", skillsRoutes());
    const res = await app.request("/api/skills/audit");
    expect(res.status).toBe(200);
    const body = await res.json() as { totalFindings: number; seats?: Array<{ session: string; runtime: string; comparison: { spec: unknown; skills: Row[] } }> };
    expect(body.seats?.map((seat) => [seat.session, seat.runtime])).toEqual([[s.session, "codex"]]);
    expect(body.seats?.[0]?.comparison.spec).toEqual({ read: false, reason: "dev.impl has no launch recipe" });
    expect(rowOf(body.seats?.[0]?.comparison.skills, "mine")).toMatchObject({ declared: "unknown", projected: "not_openrigs", loaded: "not_running" });
    expect(typeof body.totalFindings).toBe("number");
  });
});
