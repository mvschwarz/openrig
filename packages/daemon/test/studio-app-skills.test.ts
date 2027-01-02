// App skills (the app skills contract): an app ships an agent skill; the agent a person picks for the app gets it, through the seat's managed
// loadout with the app as one more owner (app:<id>); the old agent loses it on a switch or a clear; an update refreshes it; a removed app's
// skill goes; the seat's own skills are never touched. Hermetic: a real filesystem, SQLite and reconciler; no runtime is launched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { seatSkillLocation, seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill-catalog.js";
import { applySeatSkills, reconcileAppOwnersAtLaunch, resolveSeat } from "../src/domain/seat-skill-apply.js";
import { planRuntimeSwitchMaterials } from "../src/domain/runtime-switch-materials.js";
import { appFolder, appSkillsOf, AppAgentStore } from "../src/domain/studio-app-skills.js";
import * as appAgent from "../src/domain/studio-app-agent.js";
import { appAgentDepsOf, refreshAppAgents, setAppAgent, type AppAgentDeps } from "../src/domain/studio-app-agent.js";

const roots: string[] = [];
const scratch = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
let savedHome: string | undefined;
beforeEach(() => { savedHome = process.env["OPENRIG_HOME"]; process.env["OPENRIG_HOME"] = scratch("app-skills-home-"); });
afterEach(() => {
  if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const put = (root: string, files: Record<string, string>) => {
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
};
/** A Studio workspace with Sketch added (extensions/apps/sketch) shipping one skill with a script. */
function workspaceWithSketch(skillText = "---\nname: drawing-in-sketch\ndescription: Use when drawing in Sketch.\n---\n\nbody\n") {
  const ws = scratch("app-skills-ws-");
  put(join(ws, "extensions", "apps", "sketch"), {
    "app.json": JSON.stringify({ id: "sketch", name: "Sketch", version: "1.0.0", skills: ["skills/drawing-in-sketch"] }),
    "skills/drawing-in-sketch/SKILL.md": skillText,
    "skills/drawing-in-sketch/scripts/sketch_kit.py": "print('sketch')\n",
  });
  return ws;
}
/** A catalog with one system skill every seat keeps (so an app's reconcile is seen to leave it alone), and one a System World may pick. */
function catalogWithSystem() {
  const root = scratch("app-skills-cat-"), catalog = join(root, "skills");
  put(catalog, { "queue-handoff/SKILL.md": "---\nname: queue-handoff\ndescription: Use when handing work on.\n---\n\nbody\n",
    "world-skill/SKILL.md": "---\nname: world-skill\ndescription: Use when the world says so.\n---\n\nbody\n",
    "catalog.yaml": "schema: openrig.skill-catalog/v1\nsystem: [queue-handoff]\n" });
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "t@openrig.invalid"); git("config", "user.name", "T"); git("add", "."); git("commit", "-qm", "c");
  return catalog;
}
function world() {
  const db = createFullTestDb();
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(db), reg = new SessionRegistry(db);
  const rig = rigRepo.createRig("studio");
  const claude = rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: "/project" });
  const codex = rigRepo.addNode(rig.id, "dev.codex", { runtime: "codex", cwd: "/project" });
  reg.registerSession(claude.id, "dev-claude@studio");
  reg.registerSession(codex.id, "dev-codex@studio");
  const ws = workspaceWithSketch(), catalogRoot = catalogWithSystem();
  const deps: AppAgentDeps = { db, catalogRoot, appSkills: (id) => appSkillsOf(ws, id), occupantOf: () => null };
  const claudeSkill = join(seatSkillPaths({ rigId: rig.id, logicalId: "dev.claude", runtime: "claude-code" }).skillsRoot, "drawing-in-sketch");
  const codexSkill = join(seatSkillPaths({ rigId: rig.id, logicalId: "dev.codex", runtime: "codex" }).skillsRoot, "drawing-in-sketch");
  const manifest = (logical: string, runtime: "claude-code" | "codex") =>
    JSON.parse(readFileSync(seatSkillPaths({ rigId: rig.id, logicalId: logical, runtime }).manifestPath, "utf8"));
  return { db, ws, deps, rig, claudeSkill, codexSkill, manifest, rigRepo, reg, claude, codex };
}

describe("an app's declared skills (app.json skills, provisional)", () => {
  it("reads each skill folder inside the app's folder, and refuses one outside it, a link, one with no SKILL.md, or a repeat", () => {
    const ws = workspaceWithSketch();
    const app = join(ws, "extensions", "apps", "sketch");
    put(app, { "elsewhere/notes.md": "x" });
    const outside = scratch("app-skills-outside-");
    put(outside, { "evil/SKILL.md": "x" });
    symlinkSync(join(outside, "evil"), join(app, "skills", "linked"));
    writeFileSync(join(app, "app.json"), JSON.stringify({ id: "sketch", version: "2", skills: [
      "skills/drawing-in-sketch", "../../../etc", "skills/linked", "elsewhere", ".", "/abs", "skills/drawing-in-sketch"] }));
    const s = appSkillsOf(ws, "sketch")!;
    expect(s.entries.map((e) => [e.id, e.revision, e.sourceRoot])).toEqual([["drawing-in-sketch", "app:sketch@2", app]]);
    expect(s.entries[0]!.files).toHaveProperty("scripts/sketch_kit.py");
    expect(s.refused.map((r) => r.path)).toEqual(["../../../etc", "skills/linked", "elsewhere", ".", "/abs", "skills/drawing-in-sketch"]);
  });
  it("every skill an app declares is read: no count refuses one (18 declared, 18 given)", () => {
    const ws = scratch("app-skills-ws-");
    const many = Array.from({ length: 18 }, (_, i) => `skills/s${i}`);
    put(join(ws, "extensions", "apps", "big"), { "app.json": JSON.stringify({ id: "big", skills: many }),
      ...Object.fromEntries(many.map((p) => [`${p}/SKILL.md`, "x"])) });
    const s = appSkillsOf(ws, "big")!;
    expect(s.entries).toHaveLength(18);
    expect(s.refused).toEqual([]);
  });
  it("finds an app the release ships by its app.json id, and none for an app that isn't here", () => {
    const ws = scratch("app-skills-ws-");
    put(join(ws, ".studio-release", "current", "studioApps", "apps", "sketch-folder"), { "app.json": JSON.stringify({ id: "sketch" }) });
    expect(appFolder(ws, "sketch")).toBe(join(ws, ".studio-release", "current", "studioApps", "apps", "sketch-folder"));
    expect(appSkillsOf(ws, "sketch")).toMatchObject({ entries: [], refused: [] });
    expect(appSkillsOf(ws, "nope")).toBeNull();
    expect(appFolder(ws, "../x")).toBeNull();
  });
});

describe("picking an app's agent moves its skill, and nothing else of the seat's", () => {
  it("Claude gets it as the app's own owner; switching to Codex moves it; clearing takes it away; the seat's system skill stays", async () => {
    const w = world();
    try {
      const picked = await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      expect(picked).toMatchObject({ ok: true, skills: ["drawing-in-sketch"], removedFrom: null, givenTo: { seat: "dev-claude@studio" } });
      expect(existsSync(join(w.claudeSkill, "SKILL.md"))).toBe(true);
      expect(existsSync(join(w.claudeSkill, "scripts", "sketch_kit.py"))).toBe(true);
      const m = w.manifest("dev.claude", "claude-code");
      expect(m.topologySelections["app:sketch"]).toEqual(["drawing-in-sketch"]);
      expect(m.skills.map((s: { id: string }) => s.id).sort()).toEqual(["drawing-in-sketch", "queue-handoff"]);
      expect(new AppAgentStore(w.db).get("sketch")).toMatchObject({ logicalId: "dev.claude", setBy: "Rosa" });

      const switched = await setAppAgent(w.deps, "sketch", "dev-codex@studio", "Noa");
      expect(switched).toMatchObject({ ok: true, removedFrom: { seat: "dev-claude@studio" }, givenTo: { seat: "dev-codex@studio" } });
      expect(existsSync(w.claudeSkill)).toBe(false);
      expect(existsSync(join(w.codexSkill, "SKILL.md"))).toBe(true);
      expect(w.manifest("dev.claude", "claude-code").topologySelections["app:sketch"]).toBeUndefined();
      expect(w.manifest("dev.claude", "claude-code").skills.map((s: { id: string }) => s.id)).toEqual(["queue-handoff"]);

      const cleared = await setAppAgent(w.deps, "sketch", null, "Noa");
      expect(cleared).toMatchObject({ ok: true, agent: null, removedFrom: { seat: "dev-codex@studio" }, givenTo: null });
      expect(existsSync(w.codexSkill)).toBe(false);
      expect(new AppAgentStore(w.db).get("sketch")).toBeNull();
    } finally { w.db.close(); }
  });

  it("an update refreshes the agent's copy; an app no longer installed loses its skill; the seat's own skill stays", async () => {
    const w = world();
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      writeFileSync(join(w.ws, "extensions", "apps", "sketch", "skills", "drawing-in-sketch", "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: v2\n---\n\nv2\n");
      await refreshAppAgents(w.deps);
      expect(readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8")).toContain("v2");
      rmSync(join(w.ws, "extensions", "apps", "sketch"), { recursive: true, force: true });
      await refreshAppAgents(w.deps);
      expect(existsSync(w.claudeSkill)).toBe(false);
      expect(w.manifest("dev.claude", "claude-code").skills.map((s: { id: string }) => s.id)).toEqual(["queue-handoff"]);
    } finally { w.db.close(); }
  });

  it("a running Claude seat is told to reload its plugins, once per move, and reads as live; with no session running it gets it at its next start", async () => {
    const w = world();
    try {
      const reloads: string[] = [];
      const running = { ...w.deps, occupantOf: () => "gen-1", reloadClaudePlugins: async (s: string) => { reloads.push(s); return true; } };
      const picked = await setAppAgent(running, "sketch", "dev-claude@studio", "Rosa");
      expect(picked).toMatchObject({ ok: true, givenTo: { seat: "dev-claude@studio", live: true } });
      expect(reloads).toEqual(["dev-claude@studio"]);
      const cleared = await setAppAgent(running, "sketch", null, "Rosa");
      expect(cleared).toMatchObject({ ok: true, removedFrom: { seat: "dev-claude@studio", live: true } });
      expect(reloads).toEqual(["dev-claude@studio", "dev-claude@studio"]);
      const stopped = await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      expect(stopped).toMatchObject({ ok: true, givenTo: { live: false } });
    } finally { w.db.close(); }
  });

  it("the reload is typed only into an empty input box: held for a person's draft (or a box it can't read), it reads as next start", async () => {
    const w = world();
    try {
      const calls: Array<{ text: string; opts: Record<string, unknown> }> = [];
      let answer: Record<string, unknown> = { ok: true, sent: true };
      const deps = appAgentDepsOf({ db: w.db, appSkills: () => null, sessionRegistry: { currentOccupantTenure: () => null },
        sessionTransport: { send: async (_s, text, opts) => { calls.push({ text, opts }); return answer; } } });
      expect(await deps.reloadClaudePlugins!("dev-claude@studio")).toBe(true);
      expect(calls[0]).toMatchObject({ text: "/reload-plugins", opts: { deliverNowOrNotAtAll: true, preserveInput: true } });
      answer = { ok: false, outcome: "failed", reason: "draft_input_busy" };
      expect(await deps.reloadClaudePlugins!("dev-claude@studio")).toBe(false);
      answer = { ok: true, outcome: "rendered-unconfirmed" };
      expect(await deps.reloadClaudePlugins!("dev-claude@studio")).toBe(true);
      answer = { ok: true, outcome: "retained", sent: false };
      expect(await deps.reloadClaudePlugins!("dev-claude@studio")).toBe(false);
      answer = { ok: true, sent: false };
      expect(await deps.reloadClaudePlugins!("dev-claude@studio")).toBe(false);
    } finally { w.db.close(); }
  });

  it("a Codex seat whose list went in with its echo unconfirmed has it now; one held for a draft gets it later", async () => {
    const w = world();
    try {
      let outcome: "rendered-unconfirmed" | "retained" = "rendered-unconfirmed";
      const sender = { send: async () => ({ ok: outcome !== "retained", outcome }) };
      const running = { ...w.deps, occupantOf: () => "gen-1", sender };
      expect(await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa")).toMatchObject({ givenTo: { live: true } });
      outcome = "retained";
      expect(await setAppAgent(running, "sketch", null, "Rosa")).toMatchObject({ removedFrom: { live: false } });
    } finally { w.db.close(); }
  });

  it("a list sent in place of an earlier one says first what changed; the first list and the seat's catalog file don't", async () => {
    const w = world();
    try {
      const sent: string[] = [];
      const sender = { send: async (_s: string, text: string) => { sent.push(text); return { ok: true, outcome: "delivered" as const }; } };
      const running = { ...w.deps, occupantOf: () => "gen-1", sender };
      await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa");
      await setAppAgent(running, "sketch", null, "Rosa");
      await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa");
      expect(sent[0]).not.toContain("Changed since the last list");
      expect(sent[1]!.split("\n")[1]).toBe("Changed since the last list: removed drawing-in-sketch.");
      expect(sent[2]!.split("\n")[1]).toBe("Changed since the last list: added drawing-in-sketch.");
      const catalog = readFileSync(seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.codex", runtime: "codex" }).catalogPath, "utf8");
      expect(catalog).not.toContain("Changed since the last list");
    } finally { w.db.close(); }
  });

  it("a Codex seat is sent its list again when it goes back to one it had before (with, without, with the app's skill)", async () => {
    const w = world();
    try {
      const sent: string[] = [];
      const sender = { send: async (_s: string, text: string) => { sent.push(text); return { ok: true, outcome: "delivered" as const }; } };
      const running = { ...w.deps, occupantOf: () => "gen-1", sender };
      expect(await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa")).toMatchObject({ givenTo: { live: true } });
      expect(await setAppAgent(running, "sketch", null, "Rosa")).toMatchObject({ removedFrom: { live: true } });
      expect(await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa")).toMatchObject({ givenTo: { live: true } });
      expect(sent.map((t) => t.includes("- **drawing-in-sketch**:"))).toEqual([true, false, true]);
    } finally { w.db.close(); }
  });

  it("a skill named like one the agent already has is skipped and said; the agent's own stays as it was, and the app's others still go", async () => {
    const w = world();
    try {
      // The app ships a skill named like OpenRig's own queue-handoff (a system skill every seat has), and its own drawing skill.
      const app = join(w.ws, "extensions", "apps", "sketch");
      put(app, { "skills/queue-handoff/SKILL.md": "---\nname: queue-handoff\ndescription: the app's\n---\n\nthe app's\n" });
      writeFileSync(join(app, "app.json"), JSON.stringify({ id: "sketch", version: "1", skills: ["skills/drawing-in-sketch", "skills/queue-handoff"] }));
      await setAppAgent(w.deps, "sketch", "dev-codex@studio", "Rosa");   // the seat gets its system skill first (it had none yet)
      await setAppAgent(w.deps, "sketch", null, "Rosa");
      const own = join(seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.codex", runtime: "codex" }).skillsRoot, "queue-handoff", "SKILL.md");
      const before = readFileSync(own, "utf8");
      const r = await setAppAgent(w.deps, "sketch", "dev-codex@studio", "Rosa");
      expect(r).toMatchObject({ ok: true, skills: ["drawing-in-sketch"], refused: [{ path: "queue-handoff", why: "a skill with this name is already this agent's" }] });
      expect(readFileSync(own, "utf8")).toBe(before);
      expect(readFileSync(own, "utf8")).not.toContain("the app's");
      expect(existsSync(join(w.codexSkill, "SKILL.md"))).toBe(true);
      expect(w.manifest("dev.codex", "codex").topologySelections["app:sketch"]).toEqual(["drawing-in-sketch"]);
    } finally { w.db.close(); }
  });

  it("two apps that ship one skill name to the same agent: the first keeps it, the second's is skipped and said", async () => {
    const w = world();
    try {
      put(join(w.ws, "extensions", "apps", "doodle"), {
        "app.json": JSON.stringify({ id: "doodle", version: "1", skills: ["skills/drawing-in-sketch"] }),
        "skills/drawing-in-sketch/SKILL.md": "---\nname: drawing-in-sketch\ndescription: doodle's\n---\n\ndoodle's\n" });
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      const r = await setAppAgent(w.deps, "doodle", "dev-claude@studio", "Rosa");
      expect(r).toMatchObject({ ok: true, skills: [], refused: [{ path: "drawing-in-sketch", why: "a skill with this name is already this agent's" }] });
      expect(readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8")).not.toContain("doodle's");
      await refreshAppAgents(w.deps);   // a refresh keeps it so
      expect(readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8")).not.toContain("doodle's");
      expect(w.manifest("dev.claude", "claude-code").topologySelections["app:sketch"]).toEqual(["drawing-in-sketch"]);
    } finally { w.db.close(); }
  });

  it("refuses an app that isn't installed or a seat that isn't one, and changes nothing", async () => {
    const w = world();
    try {
      expect(await setAppAgent(w.deps, "nope", "dev-claude@studio", "Rosa")).toMatchObject({ ok: false, status: 404, error: "app_not_installed" });
      expect(await setAppAgent(w.deps, "sketch", "nobody@nowhere", "Rosa")).toMatchObject({ ok: false, status: 404, error: "seat_not_found" });
      expect(new AppAgentStore(w.db).list()).toEqual([]);
      expect(existsSync(w.claudeSkill)).toBe(false);
    } finally { w.db.close(); }
  });
});

describe("the routes", () => {
  it("POST /api/studio/app-agents/:app takes { seat } or { seat: null }, and refuses anything else", async () => {
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const { app } = createTestApp(db);
      const req = (body: unknown, id = "sketch") => app.request(`/api/studio/app-agents/${id}`, {
        method: "POST", headers: { Host: "127.0.0.1:7433", "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await req({})).status).toBe(400);
      expect((await req({ seat: 5 })).status).toBe(400);
      expect((await req({ seat: "x" }, "../bad")).status).toBe(404);
      const list = await app.request("/api/studio/app-agents", { headers: { Host: "127.0.0.1:7433" } });
      expect([200, 503]).toContain(list.status);
    } finally { db.close(); }
  });
});

describe("a launch and a runtime switch carry an app's skills from the app as it is now", () => {
  it("an app updated or removed while nothing refreshed it: the launch gives the seat the app's skill as it is now, or none", async () => {
    const w = world();
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      const paths = seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" });
      const base = resolveSkillLoadout({ catalogRoot: w.deps.catalogRoot, topologySkills: [], projectSkills: [] });
      if (!base.ok) throw new Error("catalog");
      const launch = () => reconcileSkillLoadout({ loadout: base.loadout, runtime: "claude-code", cwd: "/project", apply: true,
        topologyOwner: "dev-claude@studio", location: seatSkillLocation(paths, "claude-code") });
      // The update moves Sketch's skill folder; the seat's record still names the old one.
      const app = join(w.ws, "extensions", "apps", "sketch");
      renameSync(join(app, "skills"), join(app, "skills-2"));
      writeFileSync(join(app, "app.json"), JSON.stringify({ id: "sketch", version: "1.1.0", skills: ["skills-2/drawing-in-sketch"] }));
      writeFileSync(join(app, "skills-2", "drawing-in-sketch", "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: v1.1\n---\n\nv1.1\n");
      // The seat's own reconcile alone keeps the copy it has: it starts, with the old skill.
      expect(launch().ok).toBe(true);
      expect(readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8")).not.toContain("v1.1");
      const resolver = (id: string) => w.deps.appSkills(id)?.entries ?? null;
      expect(reconcileAppOwnersAtLaunch(base.loadout, paths.manifestPath, "claude-code", "/project", seatSkillLocation(paths, "claude-code"), resolver)).toEqual([]);
      const m = w.manifest("dev.claude", "claude-code");
      expect(m.skills.find((s: { id: string }) => s.id === "drawing-in-sketch").sourceDir).toBe(join(app, "skills-2", "drawing-in-sketch"));
      expect(launch().ok).toBe(true);
      expect(readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8")).toContain("v1.1");
      // Sketch removed: its skill goes at the next launch, and the launch still succeeds.
      rmSync(app, { recursive: true, force: true });
      expect(reconcileAppOwnersAtLaunch(base.loadout, paths.manifestPath, "claude-code", "/project", seatSkillLocation(paths, "claude-code"), resolver)).toEqual([]);
      expect(launch().ok).toBe(true);
      expect(existsSync(w.claudeSkill)).toBe(false);
    } finally { w.db.close(); }
  });
});

const skillOf = (w: ReturnType<typeof world>, logical: string, runtime: "claude-code" | "codex") =>
  join(seatSkillPaths({ rigId: w.rig.id, logicalId: logical, runtime }).skillsRoot, "drawing-in-sketch");
describe("a pick's moves hold under failure, overlap and a switch", () => {
  // Prepares a runtime switch's target materials up to the adapter's projection, which stops it: what's on disk then is the switch's.
  const switchTo = async (w: ReturnType<typeof world>, node: unknown, runtime: "claude-code" | "codex") => {
    const m = planRuntimeSwitchMaterials({ db: w.db, node: node as never, rigName: "studio", canonicalSession: "dev-claude@studio", claudeSideload: true, runtime, explicit: {}, saved: null,
      openrigHome: process.env["OPENRIG_HOME"], resolution: { skillsRoot: w.deps.catalogRoot } });
    await expect(m.prepare({} as never, { project: async () => { throw new Error("stop here"); } } as never)).rejects.toThrow("stop here");
  };

  it("a switch gives an app's skill to a seat with no agent spec, and takes one the record no longer names", async () => {
    const w = world(), studioDir = process.env["OPENRIG_STUDIO_DIR"];
    process.env["OPENRIG_STUDIO_DIR"] = w.ws;
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      await switchTo(w, w.claude, "codex");
      expect(existsSync(join(skillOf(w, "dev.claude", "codex"), "SKILL.md"))).toBe(true);
      // Cleared while the seat ran on Codex: the Claude storage still holds its copy from before, and switching back takes it.
      new AppAgentStore(w.db).set("sketch", null, "Rosa");
      expect(existsSync(skillOf(w, "dev.claude", "claude-code"))).toBe(true);
      await switchTo(w, w.claude, "claude-code");
      expect(existsSync(skillOf(w, "dev.claude", "claude-code"))).toBe(false);
    } finally { if (studioDir === undefined) delete process.env["OPENRIG_STUDIO_DIR"]; else process.env["OPENRIG_STUDIO_DIR"] = studioDir; w.db.close(); }
  });

  it("a switch whose app record can't be read keeps the seat's app skills as they were; once it reads, a copy it no longer names goes", async () => {
    const w = world(), studioDir = process.env["OPENRIG_STUDIO_DIR"];
    process.env["OPENRIG_STUDIO_DIR"] = w.ws;
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      new AppAgentStore(w.db).set("sketch", null, "Rosa");
      const table = (w.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'studio_app_agents'").get() as { sql: string }).sql;
      w.db.exec("DROP TABLE studio_app_agents");
      await switchTo(w, w.claude, "claude-code");
      expect(existsSync(join(w.claudeSkill, "SKILL.md"))).toBe(true);
      expect(w.manifest("dev.claude", "claude-code").topologySelections["app:sketch"]).toEqual(["drawing-in-sketch"]);
      w.db.exec(table);
      await switchTo(w, w.claude, "claude-code");
      expect(existsSync(w.claudeSkill)).toBe(false);
    } finally { if (studioDir === undefined) delete process.env["OPENRIG_STUDIO_DIR"]; else process.env["OPENRIG_STUDIO_DIR"] = studioDir; w.db.close(); }
  });

  it("a launch keeps an app's skill only on the seat its record names", async () => {
    const w = world();
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      new AppAgentStore(w.db).set("sketch", null, "Rosa");
      const paths = seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" });
      const base = resolveSkillLoadout({ catalogRoot: w.deps.catalogRoot, topologySkills: [], projectSkills: [] });
      if (!base.ok) throw new Error("catalog");
      const assigned = (id: string) => new AppAgentStore(w.db).get(id)?.logicalId === "dev.claude";
      reconcileAppOwnersAtLaunch(base.loadout, paths.manifestPath, "claude-code", "/project", seatSkillLocation(paths, "claude-code"),
        (id) => w.deps.appSkills(id)?.entries ?? null, assigned);
      expect(w.manifest("dev.claude", "claude-code").topologySelections["app:sketch"]).toBeUndefined();
      expect(existsSync(w.claudeSkill)).toBe(false);
    } finally { w.db.close(); }
  });

  it("an explicit resend of a list whose send failed is sent again, even when that list was delivered before another one", async () => {
    const w = world();
    try {
      let calls = 0;
      const sender = { send: async () => { calls += 1; return calls === 3 ? { ok: false, outcome: "failed" as const } : { ok: true, outcome: "delivered" as const }; } };
      const running = { ...w.deps, occupantOf: () => "gen-1", sender };
      await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa");
      await setAppAgent(running, "sketch", null, "Rosa");
      await setAppAgent(running, "sketch", "dev-codex@studio", "Rosa");
      expect(calls).toBe(3);
      const r = resolveSeat(w.db, "dev-codex@studio");
      if (!r.ok) throw new Error("seat");
      const again = await applySeatSkills({ db: w.db, seat: r.seat, occupant: "gen-1", catalogRoot: w.deps.catalogRoot, sender, resend: true });
      expect(again.delivery.state).toBe("sent");
      expect(calls).toBe(4);
    } finally { w.db.close(); }
  });

  it("an app's move keeps the system skills the seat launched with, not the catalog's default", async () => {
    const w = world();
    try {
      const paths = seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" });
      const launched = resolveSkillLoadout({ catalogRoot: w.deps.catalogRoot, systemSkills: ["world-skill"], topologySkills: [], projectSkills: [] });
      if (!launched.ok) throw new Error("catalog");
      expect(reconcileSkillLoadout({ loadout: launched.loadout, runtime: "claude-code", cwd: "/project", apply: true, topologyOwner: "dev-claude@studio",
        location: seatSkillLocation(paths, "claude-code") }).ok).toBe(true);
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      const ids = () => w.manifest("dev.claude", "claude-code").skills.map((s: { id: string }) => s.id).sort();
      expect(ids()).toEqual(["drawing-in-sketch", "world-skill"]);
      await setAppAgent(w.deps, "sketch", null, "Rosa");
      expect(ids()).toEqual(["world-skill"]);
    } finally { w.db.close(); }
  });

  it("a copy the old seat couldn't lose (a file changed there) keeps the record on it, and trying again once it's put back moves it", async () => {
    const w = world();
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      const file = join(w.claudeSkill, "SKILL.md"), original = readFileSync(file, "utf8");
      writeFileSync(file, original + "\nedited by hand\n");
      const refused = await setAppAgent(w.deps, "sketch", "dev-codex@studio", "Noa");
      expect(refused).toMatchObject({ ok: false, status: 409, error: "old_seat_not_cleared" });
      expect(new AppAgentStore(w.db).get("sketch")).toMatchObject({ logicalId: "dev.claude" });
      expect(readFileSync(file, "utf8")).toContain("edited by hand");
      expect(existsSync(w.codexSkill)).toBe(false);
      writeFileSync(file, original);
      expect(await setAppAgent(w.deps, "sketch", "dev-codex@studio", "Noa")).toMatchObject({ ok: true, removedFrom: { seat: "dev-claude@studio" } });
      expect(existsSync(w.claudeSkill)).toBe(false);
      expect(existsSync(join(w.codexSkill, "SKILL.md"))).toBe(true);
    } finally { w.db.close(); }
  });

  it("overlapping picks for one app end with its skills only on the seat the record names", async () => {
    const w = world();
    try {
      const other = w.rigRepo.addNode(w.rig.id, "dev.other", { runtime: "claude-code", cwd: "/project" });
      w.reg.registerSession(other.id, "dev-other@studio");
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let first = true;
      const slow = { ...w.deps, occupantOf: () => "gen-1",
        reloadClaudePlugins: async () => { if (first) { first = false; await gate; } return true; } };
      const x = setAppAgent(slow, "sketch", "dev-codex@studio", "Rosa");
      await new Promise((r) => setTimeout(r, 20));
      const y = setAppAgent(slow, "sketch", "dev-other@studio", "Noa");
      await new Promise((r) => setTimeout(r, 20));
      release();
      await Promise.all([x, y]);
      expect(new AppAgentStore(w.db).get("sketch")).toMatchObject({ logicalId: "dev.other" });
      expect(existsSync(w.codexSkill)).toBe(false);
      expect(existsSync(w.claudeSkill)).toBe(false);
      expect(existsSync(join(skillOf(w, "dev.other", "claude-code"), "SKILL.md"))).toBe(true);
    } finally { w.db.close(); }
  });

  it("a malformed skills entry in app.json is refused, and the app's other skills are still read", () => {
    const ws = workspaceWithSketch();
    writeFileSync(join(ws, "extensions", "apps", "sketch", "app.json"),
      JSON.stringify({ id: "sketch", version: "1", skills: [{ toString: null }, 7, "skills/drawing-in-sketch"] }));
    const s = appSkillsOf(ws, "sketch")!;
    expect(s.entries.map((e) => e.id)).toEqual(["drawing-in-sketch"]);
    expect(s.refused.map((r) => r.path)).toEqual(['{"toString":null}', "7"]);
  });

  it("POST /api/studio/app-agents/:app refuses a body that isn't an object with 400, not 500", async () => {
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const { app } = createTestApp(db);
      for (const body of [true, 1, "seat", [], null]) {
        const r = await app.request("/api/studio/app-agents/sketch", { method: "POST", headers: { Host: "127.0.0.1:7433", "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(r.status, JSON.stringify(body)).toBe(400);
      }
    } finally { db.close(); }
  });
});

describe("an app's agent is the seat its record names", () => {
  it("a seat whose session name another rig took since is still the recorded rig's seat", () => {
    const w = world();
    try {
      const other = w.rigRepo.createRig("replacement"), there = w.rigRepo.addNode(other.id, "dev.claude", { runtime: "claude-code", cwd: "/elsewhere" });
      // The same session name, now the replacement rig's newer session (as once the first rig was archived and the name taken again).
      w.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run("zz-replacement-session", there.id, "dev-claude@studio");
      const seat = appAgent.seatOf(w.db, w.rig.id, "dev.claude");
      expect(seat?.rigId).toBe(w.rig.id);
      expect(seat?.nodeId).toBe(w.claude.id);
      expect(seat?.cwd).toBe("/project");
      expect(appAgent.seatOf(w.db, other.id, "dev.claude")?.nodeId).toBe(there.id);
      expect(appAgent.seatOf(w.db, w.rig.id, "dev.nobody")).toBeNull();
    } finally { w.db.close(); }
  });
});

describe("the daemon's own app skills refresh", () => {
  it("a refresh whose deps can't be built (a settings file that can't be read) is reported, never an unhandled rejection", async () => {
    const quietly = (appAgent as Record<string, unknown>)["refreshAppAgentsQuietly"] as
      ((build: () => AppAgentDeps, warn: (m: string) => void) => Promise<void>) | undefined;
    expect(typeof quietly).toBe("function");
    const warned: string[] = [];
    await expect(quietly!(() => { throw new Error("config.json: Unexpected token"); }, (m) => warned.push(m))).resolves.toBeUndefined();
    expect(warned).toEqual(["app skills not refreshed: config.json: Unexpected token"]);
  });

  it("a refresh that resolves with a seat whose copy couldn't be written (an operator's edit) reports that seat too", async () => {
    const w = world();
    try {
      new AppAgentStore(w.db).set("sketch", { rigId: w.rig.id, logicalId: "dev.claude" }, "Rosa");
      const warned: string[] = [];
      await appAgent.refreshAppAgentsQuietly(() => w.deps, (m) => warned.push(m));
      expect(warned).toEqual([]);
      expect(existsSync(join(w.claudeSkill, "SKILL.md"))).toBe(true);
      // An edit by hand in the agent's copy: the next refresh refuses to write over it, and says so.
      writeFileSync(join(w.claudeSkill, "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: Edited by hand.\n---\n");
      writeFileSync(join(w.ws, "extensions", "apps", "sketch", "skills", "drawing-in-sketch", "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: A new release.\n---\n\nnew\n");
      await appAgent.refreshAppAgentsQuietly(() => w.deps, (m) => warned.push(m));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatch(/^app skills not refreshed on dev-claude@studio: /);
    } finally { w.db.close(); }
  });

  it("runs again once a Studio start is ready, so a new release's shipped skill reaches its agent then, not at its next launch", () => {
    const src = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8");
    const ready = src.slice(src.indexOf("}).then(runtime => {"), src.indexOf("}).catch(error => {", src.indexOf("}).then(runtime => {")));
    expect(ready).toContain("refreshAppSkillsAfterStart();");
    expect(src).toMatch(/refreshAppSkillsAfterStart = \(\) => \{ void refreshAppSkills\(\); \};/);
    expect(src).toMatch(/refreshAppAgentsQuietly\(\(\) => appAgentDepsOf\(/);
  });
});

describe("an app's skills across stale owners, an edited copy and a target that moved", () => {
  /** A second app, Doodle, in the same workspace, shipping one skill under the given folder name. */
  const addDoodle = (ws: string, skill: string) => put(join(ws, "extensions", "apps", "doodle"), {
    "app.json": JSON.stringify({ id: "doodle", name: "Doodle", version: "1", skills: [`skills/${skill}`] }),
    [`skills/${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: Use when doodling.\n---\n\ndoodle\n` });
  const claudeOwners = (w: ReturnType<typeof world>) => w.manifest("dev.claude", "claude-code").topologySelections;
  const doodleText = (w: ReturnType<typeof world>) => readFileSync(join(w.claudeSkill, "SKILL.md"), "utf8");
  const switchTo = async (w: ReturnType<typeof world>, runtime: "claude-code" | "codex") => {
    const m = planRuntimeSwitchMaterials({ db: w.db, node: w.claude as never, rigName: "studio", canonicalSession: "dev-claude@studio", claudeSideload: true, runtime, explicit: {}, saved: null,
      openrigHome: process.env["OPENRIG_HOME"], resolution: { skillsRoot: w.deps.catalogRoot } });
    await expect(m.prepare({} as never, { project: async () => { throw new Error("stop here"); } } as never)).rejects.toThrow("stop here");
  };

  it("a launch clears an app the seat no longer has before refreshing one it does, so a name the old one held doesn't block the new one", async () => {
    const w = world();
    try {
      addDoodle(w.ws, "doodling");
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      await setAppAgent(w.deps, "doodle", "dev-claude@studio", "Rosa");
      // Doodle's update ships a skill named like Sketch's, and Sketch is no longer this seat's (its clear didn't reach this storage).
      rmSync(join(w.ws, "extensions", "apps", "doodle"), { recursive: true, force: true });
      addDoodle(w.ws, "drawing-in-sketch");
      new AppAgentStore(w.db).set("sketch", null, "Rosa");
      const paths = seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" });
      const base = resolveSkillLoadout({ catalogRoot: w.deps.catalogRoot, topologySkills: [], projectSkills: [] });
      if (!base.ok) throw new Error("catalog");
      const assigned = (id: string) => new AppAgentStore(w.db).get(id)?.logicalId === "dev.claude";
      expect(reconcileAppOwnersAtLaunch(base.loadout, paths.manifestPath, "claude-code", "/project", seatSkillLocation(paths, "claude-code"),
        (id) => w.deps.appSkills(id)?.entries ?? null, assigned)).toEqual([]);
      expect(claudeOwners(w)["app:sketch"]).toBeUndefined();
      expect(claudeOwners(w)["app:doodle"]).toEqual(["drawing-in-sketch"]);
      expect(doodleText(w)).toContain("doodle");
    } finally { w.db.close(); }
  });

  it("a switch does the same: the app it no longer has goes first, and the one it has takes that name", async () => {
    const w = world(), studioDir = process.env["OPENRIG_STUDIO_DIR"];
    process.env["OPENRIG_STUDIO_DIR"] = w.ws;
    try {
      addDoodle(w.ws, "doodling");
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      await setAppAgent(w.deps, "doodle", "dev-claude@studio", "Rosa");
      rmSync(join(w.ws, "extensions", "apps", "doodle"), { recursive: true, force: true });
      addDoodle(w.ws, "drawing-in-sketch");
      new AppAgentStore(w.db).set("sketch", null, "Rosa");
      await switchTo(w, "claude-code");
      expect(claudeOwners(w)["app:sketch"]).toBeUndefined();
      expect(claudeOwners(w)["app:doodle"]).toEqual(["drawing-in-sketch"]);
      expect(doodleText(w)).toContain("doodle");
    } finally { if (studioDir === undefined) delete process.env["OPENRIG_STUDIO_DIR"]; else process.env["OPENRIG_STUDIO_DIR"] = studioDir; w.db.close(); }
  });

  it("an app's copy changed by hand stays as it is, and the seat's own reconcile at launch still succeeds; a changed system copy still fails it", async () => {
    const w = world();
    try {
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      const file = join(w.claudeSkill, "SKILL.md");
      writeFileSync(file, readFileSync(file, "utf8") + "\nedited by hand\n");
      writeFileSync(join(w.ws, "extensions", "apps", "sketch", "skills", "drawing-in-sketch", "SKILL.md"), "---\nname: drawing-in-sketch\ndescription: v2\n---\n\nv2\n");
      const paths = seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" });
      const base = resolveSkillLoadout({ catalogRoot: w.deps.catalogRoot, topologySkills: [], projectSkills: [] });
      if (!base.ok) throw new Error("catalog");
      const warnings = reconcileAppOwnersAtLaunch(base.loadout, paths.manifestPath, "claude-code", "/project", seatSkillLocation(paths, "claude-code"),
        (id) => w.deps.appSkills(id)?.entries ?? null, () => true);
      expect(warnings.join(" ")).toContain("app_skills_not_refreshed: sketch");
      const launch = () => reconcileSkillLoadout({ loadout: base.loadout, runtime: "claude-code", cwd: "/project", apply: true,
        topologyOwner: "dev-claude@studio", location: seatSkillLocation(paths, "claude-code") });
      expect(launch().ok).toBe(true);
      expect(readFileSync(file, "utf8")).toContain("edited by hand");
      expect(claudeOwners(w)["app:sketch"]).toEqual(["drawing-in-sketch"]);
      // The seat's own skill changed by hand is still the seat's to sort out: that reconcile fails as before.
      const own = join(seatSkillPaths({ rigId: w.rig.id, logicalId: "dev.claude", runtime: "claude-code" }).skillsRoot, "queue-handoff", "SKILL.md");
      writeFileSync(own, readFileSync(own, "utf8") + "\nedited\n");
      expect(launch().ok).toBe(false);
    } finally { w.db.close(); }
  });

  it("a pick gives the skills to the agent's storage as it is after the old seat's wait, not as it was when the pick came in", async () => {
    const w = world();
    try {
      const other = w.rigRepo.addNode(w.rig.id, "dev.other", { runtime: "claude-code", cwd: "/project" });
      w.reg.registerSession(other.id, "dev-other@studio");
      await setAppAgent(w.deps, "sketch", "dev-claude@studio", "Rosa");
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const slow = { ...w.deps, occupantOf: () => "gen-1", reloadClaudePlugins: async (s: string) => { if (s === "dev-claude@studio") await gate; return true; } };
      const picking = setAppAgent(slow, "sketch", "dev-other@studio", "Rosa");
      await new Promise((r) => setTimeout(r, 20));
      // The agent switches to Codex while the old seat's reload waits.
      w.db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(other.id);
      release();
      const r = await picking;
      expect(r).toMatchObject({ ok: true, givenTo: { seat: "dev-other@studio", runtime: "codex" } });
      expect(existsSync(join(skillOf(w, "dev.other", "codex"), "SKILL.md"))).toBe(true);
      expect(existsSync(skillOf(w, "dev.other", "claude-code"))).toBe(false);
    } finally { w.db.close(); }
  });
});
