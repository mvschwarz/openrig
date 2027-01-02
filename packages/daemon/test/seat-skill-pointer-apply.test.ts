// OPR.0.7.0.13 (Codex C2, Root's A and B). A: one constant pointer in the project's managed guidance, the same for every
// pod-mate, naming no seat, path or skill, and telling a non-OpenRig agent it doesn't apply. B: the seat mode of
// `rig skill loadout`, which reconciles a seat's stored selection and tells its running occupant once, reporting only
// the transport's own evidence, bound to the occupant that received it, and never resending an uncertain attempt.
// Hermetic: real catalog, reconciler and adapter writes; the transport is a scripted sender. Native Codex behaviour
// (compaction, resume, fork, handover discovery) is NOT RUN here.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill-catalog.js";
import { recordSeatSkillWrite, seatSkillLocation, seatSkillPaths, writeSeatSkillCatalog } from "../src/domain/seat-skill-storage.js";
import { applySeatSkills, inspectSeatSkills, type SeatRef, type SeatSkillSender } from "../src/domain/seat-skill-apply.js";
import { reanchorBuiltinStartupFile } from "../src/domain/builtin-startup-files.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const POINTER = resolve(fileURLToPath(new URL(".", import.meta.url)), "../assets/guidance/openrig-seat-skills.md");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const scratch = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); roots.push(dir); return dir; };
// The daemon's own schema, with the outbox each `--apply` attempt is reserved in.
const dbs: Array<{ close(): void }> = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
const daemonDb = () => { const db = createAllMigrationsTestDb(); dbs.push(db); return db; };

describe("A: the constant seat-skills pointer in the project's guidance", () => {
  const text = readFileSync(POINTER, "utf8");

  it("is the one constant line: it names no seat, path or skill, sends a managed seat to its own list and router, and tells anyone else it doesn't apply", () => {
    expect(text).toBe("OpenRig seat skills: if `OPENRIG_SESSION_NAME` is set, run `rig skill loadout --seat self` and use the router skill it names; if it isn't set, this line doesn't apply to you.\n");
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text).not.toMatch(/@|\/state\/seats|SKILL\.md|openrig:/);
  });

  it("is one identical managed block in a shared AGENTS.md, however many pod-mates merge it", async () => {
    const project = scratch("seat-pointer-");
    const fsOps = {
      readFile: (p: string) => readFileSync(p, "utf8"), writeFile: (p: string, c: string) => writeFileSync(p, c),
      exists: (p: string) => existsSync(p), mkdirp: (p: string) => { mkdirSync(p, { recursive: true }); }, copyFile: () => {},
    };
    const adapter = new CodexRuntimeAdapter({
      fsOps, tmux: new Proxy({}, { get() { throw new Error("No tmux calls allowed"); } }) as never,
      listProcesses: () => { throw new Error("No process survey allowed"); },
    });
    const file = { path: "openrig-seat-skills.md", absolutePath: POINTER, ownerRoot: resolve(POINTER, "../.."), deliveryHint: "guidance_merge" as const, required: false, appliesOn: ["fresh_start", "restore"] as ("fresh_start" | "restore")[] };
    for (const seat of ["dev-impl@team", "dev-qa@team"]) {
      await adapter.deliverStartup([file], { id: seat, nodeId: seat, tmuxSession: null, tmuxWindow: null, tmuxPane: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: project });
    }
    const agents = readFileSync(join(project, "AGENTS.md"), "utf8");
    expect(agents.split("BEGIN OpenRig MANAGED BLOCK: openrig-seat-skills.md").length - 1).toBe(1);
    expect(agents).toContain(text.trim());
    expect(agents).not.toMatch(/dev-impl|dev-qa/);
  });

  it("is a built-in, so a restore after an upgrade follows the running install's copy", () => {
    const moved = reanchorBuiltinStartupFile({ path: "openrig-seat-skills.md", absolutePath: "/old/install/packages/daemon/assets/guidance/openrig-seat-skills.md",
      ownerRoot: "/old/install/packages/daemon/assets", deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] }, undefined, undefined, (p) => p === POINTER);
    expect(moved.absolutePath).toBe(POINTER);
  });
});

function catalogWith(ids: Record<string, string>): { root: string; catalog: string; commit: () => void } {
  const root = scratch("seat-apply-");
  const catalog = join(root, "skills");
  mkdirSync(catalog, { recursive: true });
  const write = () => {
    for (const [id, trigger] of Object.entries(ids)) {
      mkdirSync(join(catalog, id), { recursive: true });
      writeFileSync(join(catalog, id, "SKILL.md"), `---\nname: ${id}\ndescription: ${trigger}\n---\n\n# ${id}\n`);
    }
  };
  write();
  writeFileSync(join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q"); git("config", "user.email", "t@openrig.invalid"); git("config", "user.name", "T");
  const commit = () => { write(); git("add", "."); git("commit", "-qm", "c", "--allow-empty"); };
  commit();
  return { root, catalog, commit };
}

describe("B: `rig skill loadout --seat` reconciles a seat's own selection and tells its occupant once, by the transport's evidence", () => {
  function seatFixture(runtime: SeatRef["runtime"] = "codex") {
    const ids: Record<string, string> = { "queue-handoff": "Use when handing work to another seat." };
    const cat = catalogWith(ids);
    const home = scratch("seat-apply-home-");
    const seat: SeatRef = { nodeId: "node-1", rigId: `rig-${Math.random().toString(36).slice(2)}`, logicalId: "dev.impl", runtime, sessionName: "dev-impl@team", cwd: join(home, "project") };
    mkdirSync(seat.cwd, { recursive: true });
    const paths = seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime });
    // The seat's launch: its selection recorded in its own storage.
    const resolved = resolveSkillLoadout({ catalogRoot: cat.catalog, topologySkills: ["queue-handoff"] });
    if (!resolved.ok) throw new Error(JSON.stringify(resolved.errors));
    expect(reconcileSkillLoadout({ loadout: resolved.loadout, runtime, cwd: seat.cwd, apply: true, topologyOwner: seat.sessionName, location: seatSkillLocation(paths, runtime) }).ok).toBe(true);
    const sent: Array<{ text: string; deliveryId: string }> = [];
    const sender = (outcome: string, extra: Partial<{ ok: boolean; error: string }> = {}): SeatSkillSender => ({
      send: async (_s, text, opts) => { sent.push({ text, deliveryId: opts.deliveryId }); return { ok: outcome !== "failed", outcome: outcome as never, ...extra }; },
    });
    return { ids, cat, seat, paths, sent, sender, db: daemonDb() };
  }

  it("sends the seat's list once to its occupant, and not again while the list is unchanged", async () => {
    const f = seatFixture();
    const first = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    expect(first.disk.ok).toBe(true);
    expect(first.delivery).toMatchObject({ state: "sent", record: { occupant: "gen-1", outcome: "delivered" } });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]!.text).toContain("- **queue-handoff**: Use when handing work to another seat.");
    const again = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    expect(again.delivery).toMatchObject({ state: "already-delivered" });
    expect(f.sent).toHaveLength(1);
  });

  it("never treats an unconfirmed, retained, failed or thrown attempt as delivered, and doesn't resend it blindly", async () => {
    for (const outcome of ["rendered-unconfirmed", "retained", "failed", "throws"] as const) {
      const f = seatFixture();
      const sender: SeatSkillSender = outcome === "throws"
        ? { send: async () => { f.sent.push({ text: "", deliveryId: "" }); throw new Error("daemon timed out"); } }
        : f.sender(outcome);
      const first = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender });
      // What the transport said is reported as it said it; the attempt's record is the outbox's state.
      expect(first.delivery, outcome).toMatchObject({ state: "sent", transportOutcome: outcome === "throws" ? "unknown" : outcome,
        record: { outcome: outcome === "retained" ? "retained" : outcome === "failed" ? "failed" : "unconfirmed" } });
      const again = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
      expect(again.delivery, outcome).toMatchObject({ state: "earlier-attempt-unconfirmed", record: { deliveryId: first.delivery.state === "sent" ? first.delivery.record.deliveryId : "" } });
      expect(f.sent, outcome).toHaveLength(1);
      // Disk success is reported either way.
      expect(again.disk.ok, outcome).toBe(true);
    }
  });

  it("doesn't count a predecessor's delivery for a fresh successor in the same seat", async () => {
    const f = seatFixture();
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    const successor = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-2", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    expect(successor.delivery).toMatchObject({ state: "sent", record: { occupant: "gen-2" } });
    expect(f.sent).toHaveLength(2);
    expect(f.sent[1]!.deliveryId).not.toBe(f.sent[0]!.deliveryId);
  });

  it("reads an occupant's attempts through the outbox key's index, and only that occupant's", async () => {
    const f = seatFixture();
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    // Neighbours of the prefix: another occupant, another seat, another kind of outbox row.
    const insert = f.db.prepare(`INSERT INTO outbox_entries (outbox_id, sender_session, destination_session, body, ts_dispatched, delivery_state)
      VALUES (?, 'openrig@kernel', 'dev-impl@team', 'body', '2026-01-01T00:00:00Z', 'delivered')`);
    for (const id of ["seat-skill-list:node-1:gen-10:x:1", "seat-skill-list:node-1:gen-1;x", "seat-skill-list:node-10:gen-1:x:1", "wake-intent-q1"]) insert.run(id);
    for (let i = 0; i < 50; i++) insert.run(`outbox-${i}`);

    const real = f.db.prepare.bind(f.db);
    const seen: Array<{ sql: string; args: unknown[] }> = [];
    vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      const statement = real(sql);
      if (sql.includes("SELECT outbox_id FROM outbox_entries WHERE")) {
        const all = statement.all.bind(statement);
        statement.all = ((...args: unknown[]) => { seen.push({ sql, args }); return all(...args); }) as typeof statement.all;
      }
      return statement;
    }) as typeof f.db.prepare);
    const again = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    vi.restoreAllMocks();
    expect(again.delivery).toMatchObject({ state: "already-delivered", record: { deliveryId: f.sent[0]!.deliveryId } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.flatMap(({ sql, args }) => (real(sql).all(...args) as Array<{ outbox_id: string }>).map((r) => r.outbox_id)))
      .toEqual(seen.map(() => f.sent[0]!.deliveryId));
    for (const { sql, args } of seen) {
      const plan = (real(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
      expect(plan).toMatch(/SEARCH outbox_entries USING INDEX sqlite_autoindex_outbox_entries_1 \(outbox_id>\? AND outbox_id<\?\)/);
      expect(plan).not.toMatch(/SCAN outbox_entries/);
    }
  });

  it("reconciles a changed catalog into the seat's storage, and sends the changed list as a replacement", async () => {
    const f = seatFixture();
    await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    f.ids["queue-handoff"] = "Use when handing work to another seat, with its row.";
    f.cat.commit();
    const changed = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
    expect(changed.disk.ok).toBe(true);
    expect(readFileSync(join(f.paths.skillsRoot, "queue-handoff", "SKILL.md"), "utf8")).toContain("with its row.");
    expect(changed.delivery).toMatchObject({ state: "sent" });
    expect(f.sent[1]!.text).toContain("This list replaces any earlier OpenRig skill list in this conversation.");
    expect(f.sent[1]!.text).toContain("with its row.");
  });

  it("#5420: with the seat's selection as its spec declares it today, reconciles that loadout and brings its agent-spec skills up to their sources; an edit is kept and named", async () => {
    const f = seatFixture();
    f.ids["review-pr"] = "Use when reviewing a pull request.";
    f.cat.commit();
    const resolved = resolveSkillLoadout({ catalogRoot: f.cat.catalog, topologySkills: ["queue-handoff", "review-pr"] });
    if (!resolved.ok) throw new Error(JSON.stringify(resolved.errors));
    const src = scratch("seat-apply-src-");
    const skill = (id: string, trigger: string) => `---\nname: ${id}\ndescription: ${trigger}\n---\n\n# ${id}\n`;
    const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
    // Two agent-spec skills an earlier launch copied in and recorded. tdd's source changed since; notes was edited in the seat.
    for (const id of ["tdd", "notes"]) {
      const text = skill(id, `Use when ${id} v1.`);
      put(join(src, id, "SKILL.md"), text);
      put(join(f.paths.skillsRoot, id, "SKILL.md"), text);
      recordSeatSkillWrite(f.paths.skillsRoot, join(f.paths.skillsRoot, id, "SKILL.md"), join(src, id, "SKILL.md"), text);
    }
    put(join(src, "tdd", "SKILL.md"), skill("tdd", "Use when tdd v2."));
    put(join(src, "notes", "SKILL.md"), skill("notes", "Use when notes v2."));
    put(join(f.paths.skillsRoot, "notes", "SKILL.md"), "the seat's own notes");
    put(join(src, "aws", "SKILL.md"), skill("aws", "Use when deploying to AWS."));
    const today = { selected: new Set(["tdd", "notes", "aws"]), following: [], loadout: resolved.loadout,
      declared: ["tdd", "notes", "aws"].map((id) => ({ id, source: join(src, id) })) };

    const out = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered"), today });

    expect(out.disk).toMatchObject({ ok: true, selection: "reconciled", errors: [], declared: { added: ["aws"], refreshed: ["tdd"],
      kept: [`Apply: kept ${join(f.paths.skillsRoot, "notes")}: ${join(f.paths.skillsRoot, "notes", "SKILL.md")} was edited; it is declared today, but an edit is never overwritten`] } });
    expect(readFileSync(join(f.paths.skillsRoot, "review-pr", "SKILL.md"), "utf8")).toContain("reviewing a pull request");
    expect(readFileSync(join(f.paths.skillsRoot, "tdd", "SKILL.md"), "utf8")).toContain("tdd v2");
    expect(readFileSync(join(f.paths.skillsRoot, "aws", "SKILL.md"), "utf8")).toContain("deploying to AWS");
    expect(readFileSync(join(f.paths.skillsRoot, "notes", "SKILL.md"), "utf8")).toBe("the seat's own notes");
    // The occupant is sent the list as the seat's storage now has it.
    expect(f.sent).toHaveLength(1);
    for (const text of ["reviewing a pull request", "deploying to AWS", "tdd v2."]) expect(f.sent[0]!.text).toContain(text);
  });

  it("reads without changing anything, and says why it sends nothing to a seat it can't tell", async () => {
    const f = seatFixture();
    writeSeatSkillCatalog(f.paths);
    const before = readFileSync(f.paths.catalogPath, "utf8");
    const seen = inspectSeatSkills(f.seat, "gen-1", f.db);
    expect(seen.skills).toEqual([{ id: "queue-handoff", trigger: "Use when handing work to another seat.", path: join(f.paths.skillsRoot, "queue-handoff", "SKILL.md") }]);
    expect(seen.delivery).toBeNull();
    expect(readFileSync(f.paths.catalogPath, "utf8")).toBe(before);
    expect((await applySeatSkills({ db: f.db, seat: f.seat, occupant: null, catalogRoot: f.cat.catalog, sender: f.sender("delivered") })).delivery)
      .toEqual({ state: "not-sent", reason: "the seat has no running occupant to send to" });
    const claude = { ...f.seat, runtime: "claude-code" as const, rigId: `${f.seat.rigId}-c` };
    expect((await applySeatSkills({ db: f.db, seat: claude, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") })).delivery.state).toBe("not-sent");
    expect(f.sent).toHaveLength(0);
  });

  it("#3245: sends a Claude seat its list as files to read with launch.claude_sideload off, once, and nothing with it on", async () => {
    const f = seatFixture("claude-code");
    const saved = process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"];
    try {
      delete process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"];
      expect((await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") })).delivery)
        .toEqual({ state: "not-sent", reason: "a Claude seat reads its skills from its own plugin; nothing is sent to the running session" });
      process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = "false";
      const first = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
      expect(first.delivery).toMatchObject({ state: "sent", record: { occupant: "gen-1", outcome: "delivered" } });
      expect(f.sent).toHaveLength(1);
      expect(f.sent[0]!.text).toContain("- **queue-handoff**: Use when handing work to another seat.");
      expect(f.sent[0]!.text).toContain("These are files to read, not Claude Code skills");
      const again = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
      expect(again.delivery).toMatchObject({ state: "already-delivered" });
      expect(f.sent).toHaveLength(1);
      // The seat stops keeping its skills: the occupant is sent the empty list in place of the one it has, once.
      const none = resolveSkillLoadout({ catalogRoot: f.cat.catalog, topologySkills: [] });
      expect(reconcileSkillLoadout({ loadout: none.loadout, runtime: "claude-code", cwd: f.seat.cwd, apply: true, topologyOwner: f.seat.sessionName,
        location: seatSkillLocation(f.paths, "claude-code") }).ok).toBe(true);
      const emptied = await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") });
      expect(emptied.delivery).toMatchObject({ state: "sent", record: { occupant: "gen-1", outcome: "delivered" } });
      expect(f.sent).toHaveLength(2);
      expect(f.sent[1]!.text).toContain("This list replaces any earlier OpenRig skill list in this conversation.");
      expect(f.sent[1]!.text).toContain("No OpenRig skills are kept for this seat.");
      expect(existsSync(f.paths.catalogPath)).toBe(false);
      expect((await applySeatSkills({ db: f.db, seat: f.seat, occupant: "gen-1", catalogRoot: f.cat.catalog, sender: f.sender("delivered") })).delivery)
        .toMatchObject({ state: "already-delivered" });
      expect(f.sent).toHaveLength(2);
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"]; else process.env["OPENRIG_LAUNCH_CLAUDE_SIDELOAD"] = saved;
    }
  });
});

describe("B: the seat routes", () => {
  it.each(["codex", "omp-tui"])("inspect a %s seat by its session, and reject unknown or missing seats", async runtime => {
    const { createFullTestDb, createTestApp } = await import("./helpers/test-app.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { SessionRegistry } = await import("../src/domain/session-registry.js");
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("seat-routes");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime, cwd: "/project" });
      new SessionRegistry(db).registerSession(node.id, "dev-impl@seat-routes");
      const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime });
      mkdirSync(join(paths.skillsRoot, "queue-handoff"), { recursive: true });
      writeFileSync(join(paths.skillsRoot, "queue-handoff", "SKILL.md"), "---\nname: queue-handoff\ndescription: Use when handing work on.\n---\n\nbody\n");
      const { app } = createTestApp(db);
      const get = (q: string) => app.request(`/api/skills/seat${q}`, { headers: { Host: "127.0.0.1:7433" } });
      const seen = await get("?session=dev-impl%40seat-routes");
      expect(seen.status).toBe(200);
      expect(await seen.json()).toMatchObject({ seat: { logicalId: "dev.impl", runtime }, storage: paths.root,
        skills: [{ id: "queue-handoff", trigger: "Use when handing work on." }] });
      expect((await get("?session=nobody%40nowhere")).status).toBe(404);
      expect((await get("")).status).toBe(400);
      rmSync(paths.root, { recursive: true, force: true });
    } finally {
      db.close();
    }
  });

  it("#5420: when the seat's spec can't be read today, apply takes the stored selection and says why", async () => {
    const { createFullTestDb, createTestApp } = await import("./helpers/test-app.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { SessionRegistry } = await import("../src/domain/session-registry.js");
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("seat-routes-today");
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/project" }); // no launch recipe
    new SessionRegistry(db).registerSession(node.id, "dev-impl@seat-routes-today");
    const paths = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "codex" });
    try {
      const { app } = createTestApp(db);
      const applied = await app.request("/api/skills/seat/apply", { method: "POST", headers: { Host: "127.0.0.1:7433", "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@seat-routes-today" }) });
      expect(applied.status).toBe(200);
      const body = await applied.json() as { disk: { ok: boolean; selection: string; declared?: unknown }; todayUnavailable?: string };
      expect(body.disk).toMatchObject({ ok: true, selection: "none" });
      expect(body.disk.declared).toBeUndefined();
      expect(body.todayUnavailable).toBe("dev.impl has no launch recipe");
    } finally {
      rmSync(paths.root, { recursive: true, force: true });
      db.close();
    }
  });

  it("#2895 (b): a known seat on a runtime without seat skills reads as a success with the note; apply is still refused", async () => {
    const { createFullTestDb, createTestApp } = await import("./helpers/test-app.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { SessionRegistry } = await import("../src/domain/session-registry.js");
    const db = createFullTestDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("seat-routes-pi");
      const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "pi-tui", cwd: "/project" });
      new SessionRegistry(db).registerSession(node.id, "dev-impl@seat-routes-pi");
      const { app } = createTestApp(db);
      const seen = await app.request("/api/skills/seat?session=dev-impl%40seat-routes-pi", { headers: { Host: "127.0.0.1:7433" } });
      expect(seen.status).toBe(200);
      expect(await seen.json()).toEqual({
        seat: { sessionName: "dev-impl@seat-routes-pi", runtime: "pi-tui" }, unsupported: true,
        note: "dev-impl@seat-routes-pi is a pi-tui seat; seat skills are kept for Claude Code, Codex and OMP seats",
        storage: null, skills: [], catalogDigest: null, occupant: null, delivery: null,
      });
      const applied = await app.request("/api/skills/seat/apply", { method: "POST", headers: { Host: "127.0.0.1:7433", "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@seat-routes-pi" }) });
      expect(applied.status).toBe(404);
      expect(await applied.json()).toEqual({ error: "dev-impl@seat-routes-pi is a pi-tui seat; seat skills are kept for Claude Code, Codex and OMP seats" });
    } finally {
      db.close();
    }
  });
});
