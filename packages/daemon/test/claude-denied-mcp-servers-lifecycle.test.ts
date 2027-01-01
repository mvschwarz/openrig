import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { RigExpansionService } from "../src/domain/rig-expansion-service.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { LegacyRigSpecCodec, RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { seatRoutes } from "../src/routes/seat.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const names = ["claude.ai Gmail", "github"];
const opened: Database.Database[] = [];
const roots: string[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const db = cloneAllMigrationsTestDb(); opened.push(db);
  const rigRepo = new RigRepository(db), rig = rigRepo.createRig("deny-test");
  const claude = rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code", cwd: "/project" });
  const codex = rigRepo.addNode(rig.id, "dev.codex", { runtime: "codex", cwd: "/project" });
  const sessions = new SessionRegistry(db), session = sessions.registerSession(claude.id, "dev-claude@deny-test");
  sessions.updateStatus(session.id, "running");
  const eventBus = new EventBus(db);
  const tmux = new Proxy({}, { get: () => () => { throw new Error("A saved choice must not touch the process"); } }) as TmuxAdapter;
  const service = new SeatLifecycleService({ db, rigRepo, sessionRegistry: sessions, eventBus, tmuxAdapter: tmux });
  const update = (deniedMcpServers: unknown, seatRef = "dev-claude@deny-test") =>
    service.setPermissions({ seatRef, deniedMcpServers, actor: "operator@deny-test", reason: "test" } as never);
  const events = () => (db.prepare("SELECT payload FROM events WHERE type='node.claude_denied_mcp_servers_changed' ORDER BY seq").all() as { payload: string }[])
    .map(row => JSON.parse(row.payload));
  return { db, rigRepo, claude, codex, sessions, eventBus, service, update, events };
}

describe("saved denied MCP server names", () => {
  it("T7 replaces once, leaves the process and permission mode alone, then clears with an audit", async () => {
    const f = fixture();
    const before = f.db.prepare("SELECT * FROM sessions WHERE node_id = ?").all(f.claude.id);
    expect(await f.update(names)).toMatchObject({ ok: true, changed: true, from: null, to: names });
    expect(f.db.prepare("SELECT claude_denied_mcp_servers_json FROM nodes WHERE id = ?").get(f.claude.id))
      .toEqual({ claude_denied_mcp_servers_json: JSON.stringify(names) });
    expect(f.db.prepare("SELECT * FROM sessions WHERE node_id = ?").all(f.claude.id)).toEqual(before);
    expect(new NativePermissionStore(f.db).launchOverride(f.claude.id, "claude-code").claudeDeniedMcpServers).toEqual(names);
    expect(f.events()).toEqual([expect.objectContaining({ from: null, to: names, effect: "future_launches_only" })]);
    expect(await f.update(names)).toMatchObject({ ok: true, changed: false });
    expect(f.events()).toHaveLength(1);
    expect(await f.update(null)).toMatchObject({ ok: true, changed: true, from: names, to: null });
    expect(f.events().at(-1)).toMatchObject({ to: null });
    expect((await f.update(names, "dev-codex@deny-test"))).toMatchObject({ ok: false, code: "permission_selection_refused" });
    expect((await f.service.setPermissions({ seatRef: "dev-claude@deny-test", deniedMcpServers: names, mode: "auto",
      actor: "operator@deny-test", reason: "both" } as never))).toMatchObject({ ok: false, code: "permission_selection_refused" });
  });

  it("T7 route accepts a list or null and refuses two choices", async () => {
    const f = fixture(), app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: f.rigRepo, eventBus: f.eventBus, sessionRegistry: f.sessions, tmuxAdapter: {} })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    const post = (body: unknown) => app.request("/api/seat/set-permissions/dev-claude%40deny-test", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "operator@deny-test" }, body: JSON.stringify(body) });
    expect((await post({ deniedMcpServers: names, reason: "set" })).status).toBe(200);
    expect((await post({ deniedMcpServers: null, reason: "clear" })).status).toBe(200);
    const both = await post({ deniedMcpServers: names, mode: "auto", reason: "both" });
    expect(both.status).toBe(400);
    expect(JSON.stringify(await both.json())).toContain("Choose exactly one of mode, rules, autoMode, denyInsteadOfPrompting, deniedMcpServers, codexPermissions or codexProfile");
  });

  it("T8 carries names through export and import", async () => {
    const f = fixture();
    const setup = createTestApp(f.db, { podInstantiatorFsOps: {
      readFile: () => 'name: reader\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []', exists: () => true,
    } });
    const raw = { version: "0.2", name: "authored", pods: [{ id: "dev", label: "Dev", members: [
      { id: "reader", agent_ref: "local:reader.agent.yaml", profile: "default", runtime: "claude-code", cwd: "/project", claude_denied_mcp_servers: names },
    ], edges: [] }] };
    const materialized = await setup.podInstantiator.materializeStructured(raw, "/project");
    expect(materialized.ok).toBe(true);
    if (!materialized.ok) return;
    const node = setup.rigRepo.getRig(materialized.result.rigId)!.nodes[0]!;
    expect((f.db.prepare("PRAGMA table_info(nodes)").all() as { name: string }[]).map(column => column.name))
      .toContain("claude_denied_mcp_servers_json");
    expect(f.db.prepare("SELECT claude_denied_mcp_servers_json FROM nodes WHERE id = ?").get(node.id))
      .toEqual({ claude_denied_mcp_servers_json: JSON.stringify(names) });
    const exported = new RigSpecExporter({ rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, podRepo: new PodRepository(f.db) }).exportRig(materialized.result.rigId);
    const parsed = RigSpecCodec.parse(RigSpecCodec.serialize(exported as import("../src/domain/types.js").RigSpec));
    expect(RigSpecSchema.normalize(parsed).pods[0]!.members[0]!.claudeDeniedMcpServers).toEqual(names);
  });

  it("T8 leaves an unreadable saved list out of launches and exports, says so, and lets a new list repair it", async () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(f.claude.id);
    const override = new NativePermissionStore(f.db).launchOverride(f.claude.id, "claude-code");
    expect(override.claudeDeniedMcpServers).toEqual({ unreadable: expect.stringContaining("dev.claude") });
    const status = new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as { ok: true; status: { permissions: Record<string, unknown> } };
    expect(status.status.permissions.claudeDeniedMcpServers).toMatchObject({
      saved: { state: "unavailable", error: expect.stringContaining("--clear-denied-mcp-servers") }, matchesLastLaunch: null });
    const exporter = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.sessions, podRepo: new PodRepository(f.db) });
    expect(JSON.stringify(exporter.exportRig(f.claude.rigId))).not.toContain("claudeDeniedMcpServers");
    expect(exporter.claudeDeniedMcpServersNotCarried(f.claude.rigId)).toEqual(["dev.claude"]);
    expect(await f.update(names)).toMatchObject({ ok: true, changed: true, from: { state: "invalid", stored: "broken" }, to: names });
    expect(exporter.claudeDeniedMcpServersNotCarried(f.claude.rigId)).toEqual([]);
  });

  it("status offers the command that sets the list, and the one that clears it once a list is saved", async () => {
    const f = fixture();
    const controls = () => (new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as unknown as
      { status: { permissions: { account: { controls: string[] } } } }).status.permissions.account.controls.filter(line => line.includes("denied-mcp-servers"));
    const set = expect.stringContaining("rig seat set-permissions dev-claude@deny-test --denied-mcp-servers <names...>");
    expect(controls()).toEqual([set]);
    expect(controls()[0]).toContain("OpenRig passes these names to Claude Code as deniedMcpServers");
    expect(controls()[0]).not.toContain("doesn't load");
    await f.update(names);
    expect(controls()).toEqual([set, expect.stringContaining("rig seat set-permissions dev-claude@deny-test --clear-denied-mcp-servers")]);
  });

  it("T10 shows saved and sent names, drift, and an opaque settings file", async () => {
    const f = fixture(), generation = f.sessions.currentOccupantTenure(f.claude.id)!.generationUuid;
    const status = () => (new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as { ok: true; status: { permissions: Record<string, unknown> } }).status.permissions.claudeDeniedMcpServers;
    await f.update(names);
    expect(status()).toMatchObject({ saved: { state: "recorded", names }, lastLaunch: { state: "unknown" }, matchesLastLaunch: null });
    const launches = new AppliedLaunchObservationStore(f.db);
    launches.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: names } as never);
    expect(status()).toMatchObject({ lastLaunch: { state: "sent", names }, matchesLastLaunch: true });
    await f.update(["other"]);
    expect(status()).toMatchObject({ saved: { state: "recorded", names: ["other"] }, matchesLastLaunch: false });
    launches.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: { unknown: "settings_file" } } as never);
    expect(status()).toMatchObject({ lastLaunch: { state: "unknown", reason: "settings_file" }, matchesLastLaunch: null });
  });

  it("T11 creates both database columns", () => {
    const f = fixture();
    for (const table of ["nodes", "applied_launch_observations"]) {
      const columns = (f.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name);
      expect(columns).toContain("claude_denied_mcp_servers_json");
    }
  });

  it("says why a change is refused, records who made it, and tells subscribers after it is saved", async () => {
    const f = fixture(), seen: unknown[] = [];
    f.eventBus.subscribe(event => { if (event.type === "node.claude_denied_mcp_servers_changed") seen.push([event, f.db.inTransaction]); });
    expect(await f.update(names, "dev-codex@deny-test")).toMatchObject({ message: "claude_denied_mcp_servers is only supported for claude-code seats." });
    expect(await f.service.setPermissions({ seatRef: "dev-claude@deny-test", actor: "operator@deny-test", reason: "none" } as never))
      .toMatchObject({ message: "Choose exactly one of mode, rules, auto mode, denyInsteadOfPrompting, denied MCP servers, codex permissions or codex profile." });
    expect(await f.update([" github"])).toMatchObject({ ok: false, code: "permission_selection_refused", message: expect.stringContaining("whitespace") });
    expect(seen).toEqual([]);
    const saved = await f.service.setPermissions({ seatRef: "dev-claude@deny-test", deniedMcpServers: names, actor: " operator@deny-test ", reason: " quieter " } as never);
    expect(saved).toMatchObject({ ok: true, advisories: [], effect: "The saved list applies at the next managed launch or resume. The current process and permission mode are unchanged." });
    expect(seen).toEqual([[expect.objectContaining({ actor: "operator@deny-test", reason: "quieter", to: names }), false]]);
    await f.update(names);
    expect(seen).toHaveLength(1);
    await f.update(null);
    expect(f.db.prepare("SELECT claude_denied_mcp_servers_json AS saved FROM nodes WHERE id=?").get(f.claude.id)).toEqual({ saved: null });
  });

  it("A16.5 status says the saved list wasn't applied until another list is saved or a launch applies one", async () => {
    const f = fixture();
    await f.update(names);
    const generation = (f.db.prepare("SELECT generation_uuid AS id FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1")
      .get(f.claude.id) as { id: string }).id;
    const launches = new AppliedLaunchObservationStore(f.db);
    const status = () => new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as
      { status: { permissions: { claudeDeniedMcpServers: { lastLaunch: unknown; notes: string[] } } } };
    const denied = () => status().status.permissions.claudeDeniedMcpServers;
    const notApplied = { bytes: 2_097_200, digest: createHash("sha256").update(JSON.stringify(names)).digest("hex") };
    launches.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: ["earlier"],
      claudeDeniedMcpNotApplied: notApplied });
    expect(denied().lastLaunch).toEqual({ state: "sent", names: ["earlier"] });
    expect(denied().notes).toEqual([expect.stringMatching(/wasn't applied.*2097200 bytes.*2 MiB/)]);
    await f.update(["shorter"]);
    expect(denied().notes).toEqual(["The saved list differs from the last launch's; it applies at the next managed launch or resume."]);
    launches.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: ["shorter"] });
    expect(denied().notes).toEqual([]);
  });

  it.each([
    ["text that isn't JSON", "broken"], ["JSON null", "null"], ["a size that isn't a number", JSON.stringify({ bytes: "1", digest: "DIGEST" })],
    ["a missing size", JSON.stringify({ digest: "DIGEST" })], ["a missing digest", JSON.stringify({ bytes: 1 })],
  ])("reads a stored left-out record as none when it holds %s", async (_case, stored) => {
    const f = fixture();
    await f.update(names);
    const generation = (f.db.prepare("SELECT generation_uuid AS id FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1")
      .get(f.claude.id) as { id: string }).id;
    const launches = new AppliedLaunchObservationStore(f.db);
    launches.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: null });
    f.db.prepare("UPDATE applied_launch_observations SET claude_denied_mcp_not_applied_json=?")
      .run(stored.replace("DIGEST", createHash("sha256").update(JSON.stringify(names)).digest("hex")));
    expect(launches.readCurrent(f.claude.id)).not.toBeNull();
    expect(launches.readCurrent(f.claude.id)).not.toHaveProperty("claudeDeniedMcpNotApplied");
  });

  it("A16.1 saves a list over 1 MiB exactly", async () => {
    const f = fixture();
    expect(await f.update(names)).toMatchObject({ ok: true });
    const longer = ["a".repeat(1_048_576)];
    expect(await f.update(longer)).toMatchObject({ ok: true });
    expect(f.db.prepare("SELECT claude_denied_mcp_servers_json AS saved FROM nodes WHERE id=?").get(f.claude.id))
      .toEqual({ saved: JSON.stringify(longer) });
    expect(f.events()).toHaveLength(2);
  });

  it("refuses the change when the seat's runtime changes under it, and rolls back when the audit can't be written", async () => {
    const f = fixture();
    const persist = vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementationOnce(() => { throw new Error("audit failed"); });
    expect(await f.update(names)).toMatchObject({ ok: false, message: "audit failed" });
    expect(new NativePermissionStore(f.db).launchOverride(f.claude.id, "claude-code").claudeDeniedMcpServers).toBeUndefined();
    persist.mockRestore();
    const transaction = f.db.transaction.bind(f.db);
    vi.spyOn(f.db, "transaction").mockImplementationOnce(((work: () => unknown) => {
      f.db.prepare("UPDATE nodes SET runtime='codex' WHERE id=?").run(f.claude.id);
      return transaction(work);
    }) as never);
    expect(await f.update(names)).toMatchObject({ ok: false, message: "Seat runtime changed; denied MCP servers were not changed." });
    expect(f.events()).toEqual([]);
  });

  it("status compares every saved and sent pair", async () => {
    const f = fixture();
    const store = new AppliedLaunchObservationStore(f.db), generation = f.sessions.currentOccupantTenure(f.claude.id)!.generationUuid;
    const status = (applied: unknown) => {
      store.recordGeneration(generation, { ...observeClaudePermission("--permission-mode auto"), ...(applied === undefined ? {} : { claudeDeniedMcpServers: applied }) } as never);
      return (new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as unknown as
        { status: { permissions: { claudeDeniedMcpServers?: unknown } } }).status.permissions.claudeDeniedMcpServers;
    };
    const drift = "The saved list differs from the last launch's; it applies at the next managed launch or resume.";
    expect(status(undefined)).toBeUndefined();
    expect(status(null)).toBeUndefined();
    expect(status({ unknown: "settings_file" })).toEqual({ saved: { state: "none" }, lastLaunch: { state: "unknown", reason: "settings_file" }, matchesLastLaunch: null, notes: [] });
    expect(status(names)).toEqual({ saved: { state: "none" }, lastLaunch: { state: "sent", names }, matchesLastLaunch: false, notes: [drift] });
    await f.update(names);
    expect(status(undefined)).toEqual({ saved: { state: "recorded", names }, lastLaunch: { state: "unknown" }, matchesLastLaunch: null, notes: [] });
    expect(status(null)).toEqual({ saved: { state: "recorded", names }, lastLaunch: { state: "none" }, matchesLastLaunch: false, notes: [drift] });
    expect(status(names)).toEqual({ saved: { state: "recorded", names }, lastLaunch: { state: "sent", names }, matchesLastLaunch: true, notes: [] });
    f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(f.claude.id);
    expect(status(names)).toMatchObject({ saved: { state: "unavailable" }, matchesLastLaunch: null, notes: [] });
  });

  const keptNote = "The last launch kept a deniedMcpServers that OpenRig didn't send. A saved list replaces it at the next managed launch or resume.";
  it.each([
    ["with nothing saved", undefined, ["hand"], false],
    ["with a different list saved", names, ["hand"], false],
    ["with the same list saved", names, names, true],
    ["with a saved list that can't be read", "unreadable", ["hand"], null],
    ["without names", names, null, false],
    ["without names and nothing saved", undefined, null, false],
  ] as const)("status shows a kept hand-written list %s", async (_case, saved, kept, matches) => {
    const f = fixture(), generation = f.sessions.currentOccupantTenure(f.claude.id)!.generationUuid;
    if (Array.isArray(saved)) await f.update(saved);
    if (saved === "unreadable") f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(f.claude.id);
    new AppliedLaunchObservationStore(f.db).recordGeneration(generation,
      { ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: { handwritten: kept } } as never);
    const shown = (new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as unknown as
      { status: { permissions: { claudeDeniedMcpServers?: unknown } } }).status.permissions.claudeDeniedMcpServers;
    expect(shown).toMatchObject({ lastLaunch: kept ? { state: "handwritten", names: kept } : { state: "handwritten" },
      matchesLastLaunch: matches, notes: matches === true ? [] : [keptNote] });
    if (!kept) expect((shown as { lastLaunch: object }).lastLaunch).not.toHaveProperty("names");
  });

  it.each([
    ["a list set on a seat with claude_mcp none", "none", names, ["claude_mcp: none starts no MCP servers, so there is nothing to deny"]],
    ["a list cleared on a seat with claude_mcp none", "none", null, []],
    ["a list set on a seat without claude_mcp", undefined, names, []],
  ] as const)("advises on %s", async (_case, claudeMcp, list, advisories) => {
    const f = fixture();
    const node = f.rigRepo.addNode(f.claude.rigId, "dev.quiet", { runtime: "claude-code", cwd: "/project", ...(claudeMcp ? { claudeMcp } : {}) });
    f.sessions.updateStatus(f.sessions.registerSession(node.id, "dev-quiet@deny-test").id, "running");
    if (list === null) await f.update(names, "dev-quiet@deny-test");
    expect(await f.update(list, "dev-quiet@deny-test")).toMatchObject({ ok: true, changed: true, advisories });
  });

  it("status shows no list for a seat on another runtime", async () => {
    const f = fixture();
    await f.update(names);
    const shown = () => (new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-claude@deny-test") as unknown as
      { status: { permissions: Record<string, unknown> } }).status.permissions;
    expect(shown()).toHaveProperty("claudeDeniedMcpServers");
    f.db.prepare("UPDATE nodes SET runtime='codex' WHERE id=?").run(f.claude.id);
    expect(shown()).not.toHaveProperty("claudeDeniedMcpServers");
  });

  it("a launch record keeps the list and the auto mode block apart, and a new record without them forgets both", () => {
    const f = fixture(), generation = f.sessions.currentOccupantTenure(f.claude.id)!.generationUuid;
    const store = new AppliedLaunchObservationStore(f.db), seen = observeClaudePermission("--permission-mode auto"), block = { classifyAllShell: true };
    const record = (extra: object) => { expect(store.recordGeneration(generation, { ...seen, ...extra } as never)).toBe(true); return store.readCurrent(f.claude.id)!; };
    expect(record({ claudeDeniedMcpServers: names, claudeAutoMode: block })).toMatchObject({ claudeDeniedMcpServers: names, claudeAutoMode: block });
    expect(store.recordGeneration("no-such-generation", { ...seen, claudeDeniedMcpServers: ["other"] } as never)).toBe(false);
    const listOnly = record({ claudeDeniedMcpServers: null });
    expect(listOnly.claudeDeniedMcpServers).toBeNull();
    expect(listOnly).not.toHaveProperty("claudeAutoMode");
    const blockOnly = record({ claudeAutoMode: block });
    expect(blockOnly).toMatchObject({ claudeAutoMode: block });
    expect(blockOnly).not.toHaveProperty("claudeDeniedMcpServers");
    record({ claudeDeniedMcpServers: names, claudeAutoMode: block });
    const neither = record({});
    expect(neither).not.toHaveProperty("claudeDeniedMcpServers");
    expect(neither).not.toHaveProperty("claudeAutoMode");
    record({ claudeDeniedMcpServers: names });
    f.db.prepare("UPDATE applied_launch_observations SET claude_denied_mcp_servers_json='broken'").run();
    expect(store.readCurrent(f.claude.id)?.claudeDeniedMcpServers).toBeUndefined();
    expect(store.invalidateGeneration(generation)).toBe(true);
    expect(store.recordGeneration(generation, { ...seen, claudeDeniedMcpServers: names } as never)).toBe(false);
    expect(store.readCurrent(f.claude.id)).toBeNull();
  });

  it("a failed write of the list leaves both settings unknown and keeps the permission", () => {
    const f = fixture(), generation = f.sessions.currentOccupantTenure(f.claude.id)!.generationUuid;
    const store = new AppliedLaunchObservationStore(f.db), seen = observeClaudePermission("--permission-mode auto");
    store.recordGeneration(generation, { ...seen, claudeDeniedMcpServers: ["old"], claudeAutoMode: { classifyAllShell: true } } as never);
    const prepare = f.db.prepare.bind(f.db);
    const spy = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      if (sql.startsWith("UPDATE applied_launch_observations SET claude_denied_mcp_servers_json")) throw new Error("disk full");
      return prepare(sql);
    }) as never);
    expect(store.recordGeneration(generation, { ...seen, claudeDeniedMcpServers: names, claudeAutoMode: { classifyAllShell: false } } as never)).toBe(true);
    spy.mockRestore();
    const current = store.readCurrent(f.claude.id)!;
    expect(current).toMatchObject(seen);
    expect(current).not.toHaveProperty("claudeDeniedMcpServers");
    expect(current).not.toHaveProperty("claudeAutoMode");
  });

  it.each([["239_claude_denied_mcp_servers.sql", "claudeAutoMode", "claudeDeniedMcpServers"], ["171_claude_auto_mode.sql", "claudeDeniedMcpServers", "claudeAutoMode"]])(
    "a database without %s still records the launch and %s", (missing, kept, dropped) => {
      const db = new Database(":memory:"); opened.push(db);
      migrate(db, ALL_MIGRATIONS.filter(migration => migration.name !== missing));
      const rigRepo = new RigRepository(db), rig = rigRepo.createRig("older"), node = rigRepo.addNode(rig.id, "dev.claude", { runtime: "claude-code" });
      const sessions = new SessionRegistry(db); sessions.updateStatus(sessions.registerSession(node.id, "dev-claude@older").id, "running");
      const store = new AppliedLaunchObservationStore(db), values = { claudeAutoMode: { classifyAllShell: true }, claudeDeniedMcpServers: names };
      expect(store.recordGeneration(sessions.currentOccupantTenure(node.id)!.generationUuid, { ...observeClaudePermission("--permission-mode auto"), ...values } as never)).toBe(true);
      const current = store.readCurrent(node.id)!;
      expect(current).toMatchObject({ [kept]: values[kept as keyof typeof values] });
      expect(current).not.toHaveProperty(dropped);
    });

  it("a refused list creates no seat", () => {
    const f = fixture(), rigId = f.claude.rigId, count = () => f.rigRepo.getRig(rigId)!.nodes.length, before = count();
    expect(() => f.rigRepo.addNode(rigId, "dev.other", { runtime: "codex", claudeDeniedMcpServers: names } as never)).toThrow("claude_denied_mcp_servers requires a claude-code seat");
    expect(() => f.rigRepo.addNode(rigId, "dev.other", { runtime: "claude-code", claudeDeniedMcpServers: [" github"] } as never)).toThrow("claude_denied_mcp_servers[0]: leading or trailing whitespace is not allowed");
    expect(count()).toBe(before);
    const added = f.rigRepo.addNode(rigId, "dev.other", { runtime: "claude-code", claudeDeniedMcpServers: names } as never);
    expect(new NativePermissionStore(f.db).launchOverride(added.id, "claude-code").claudeDeniedMcpServers).toEqual(names);
  });

  it("carries the list through a rig spec of nodes, and leaves it out while the seat runs elsewhere", async () => {
    const f = fixture(), exporter = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.sessions });
    await f.update(names);
    const carried = () => {
      const spec = LegacyRigSpecSchema.normalize(LegacyRigSpecCodec.parse(LegacyRigSpecCodec.serialize(exporter.exportRig(f.claude.rigId) as import("../src/domain/types.js").LegacyRigSpec)));
      return spec.nodes.find(node => node.id === "dev.claude")!.claudeDeniedMcpServers;
    };
    expect(carried()).toEqual(names);
    f.db.prepare("UPDATE nodes SET runtime='codex' WHERE id=?").run(f.claude.id);
    expect(carried()).toBeUndefined();
    f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id=?").run(f.claude.id);
    expect(carried()).toEqual(names);
  });

  it("names the Claude seats whose list an export leaves out, in order", () => {
    const f = fixture(), exporter = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.sessions });
    const first = f.rigRepo.addNode(f.claude.rigId, "dev.a", { runtime: "claude-code" });
    for (const id of [f.claude.id, f.codex.id, first.id]) f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(id);
    expect(exporter.claudeDeniedMcpServersNotCarried(f.claude.rigId)).toEqual(["dev.a", "dev.claude"]);
    expect(exporter.claudeDeniedMcpServersNotCarried("no-such-rig")).toEqual([]);
  });

  it("adding a pod reads the list under its API name", async () => {
    const f = fixture(), setup = createTestApp(f.db);
    const service = new RigExpansionService({ db: f.db, rigRepo: setup.rigRepo, eventBus: setup.eventBus, nodeLauncher: setup.nodeLauncher,
      podInstantiator: setup.podInstantiator, sessionRegistry: setup.sessionRegistry });
    const result = await service.expand({ rigId: f.claude.rigId, pod: { id: "infra", label: "Infra", edges: [], members: [
      { id: "server", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp", claudeDeniedMcpServers: names }] } } as never);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toMatch(/claude_denied_mcp_servers: only valid when runtime is/);
  });

  it("a pod export leaves the list out while the seat runs on another runtime", async () => {
    const f = fixture(), pods = new PodRepository(f.db), pod = pods.createPod(f.claude.rigId, "dev", "Dev");
    f.db.prepare("UPDATE nodes SET pod_id=? WHERE rig_id=?").run(pod.id, f.claude.rigId);
    const exporter = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.sessions, podRepo: pods });
    const exported = () => JSON.stringify(exporter.exportRig(f.claude.rigId));
    await f.update(names);
    expect(exported()).toContain("claude.ai Gmail");
    f.db.prepare("UPDATE nodes SET runtime='codex' WHERE id=?").run(f.claude.id);
    expect(exported()).not.toContain("claude.ai Gmail");
  });

  it.each([
    ["101 names", Array.from({ length: 101 }, (_, index) => `server-${index}`)],
    ["a 201-character name", ["y".repeat(201)]],
    ["a repeated name", ["github", "github"]],
  ])("saves and exports %s exactly as given", async (_name, list) => {
    const f = fixture(), pods = new PodRepository(f.db), pod = pods.createPod(f.claude.rigId, "dev", "Dev");
    f.db.prepare("UPDATE nodes SET pod_id=? WHERE rig_id=?").run(pod.id, f.claude.rigId);
    expect(await f.update(list)).toMatchObject({ ok: true, to: list });
    expect(new NativePermissionStore(f.db).launchOverride(f.claude.id, "claude-code").claudeDeniedMcpServers).toEqual(list);
    const exporter = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.sessions, podRepo: pods });
    expect(exporter.exportRig(f.claude.rigId).pods.flatMap(p => p.members).map(m => m.claudeDeniedMcpServers).filter(Boolean)).toEqual([list]);
  });

  it("a first start that failed before launch can be retried with the list, and launches with it", async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "retry-denied-"));
    try {
      vi.stubEnv("OPENRIG_HOME", nodePath.join(root, "home"));
      const write = (file: string, text: string) => { const path = nodePath.join(root, file); fs.mkdirSync(nodePath.dirname(path), { recursive: true }); fs.writeFileSync(path, text); };
      write("agent/agent.yaml", `name: implementer\nversion: "1.0.0"\nresources:\n  skills:\n    - id: review\n      path: skills/review\nprofiles:\n  default:\n    uses:\n      skills: [review]\n`);
      write("agent/skills/review/SKILL.md", "# review");
      const db = createFullTestDb(); opened.push(db);
      let blocked = true;
      const launchHarness = vi.fn(async (_binding: unknown) => ({ ok: true as const }));
      const adapter = { runtime: "claude-code", listInstalled: async () => [], deliverStartup: async () => ({ delivered: 0, failed: [] }), checkReady: async () => ({ ready: true }), launchHarness,
        project: async () => ({ projected: [], skipped: [], failed: blocked ? [{ effectiveId: "review", error: "EACCES: projection ancestor" }] : [] }) } as unknown as RuntimeAdapter;
      const tmux = mockTmuxAdapter();
      const setup = createTestApp(db, { tmux, adapters: { "claude-code": adapter }, podInstantiatorFsOps: { exists: fs.existsSync, readFile: (path: string) => fs.readFileSync(path, "utf8") } });
      const rig = setup.rigRepo.createRig("retry-denied");
      await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", edges: [], members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }] } });
      const member = { id: "impl", agent_ref: "local:agent", profile: "default", runtime: "claude-code", cwd: root, claude_denied_mcp_servers: names };
      expect(await setup.podInstantiator.addMemberToPod(rig.id, "dev", member, root)).toMatchObject({ ok: true, result: { node: { status: "failed" } } });
      tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
      expect(await new SeatLifecycleService({ ...setup, db, tmuxAdapter: tmux }).cleanSeat({ seatRef: "dev-impl@retry-denied", reason: "Projection failed" })).toMatchObject({ ok: true });
      blocked = false;
      const response = await setup.app.request(`/api/rigs/${rig.id}/nodes/dev.impl/launch`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retryStartupFrom: { member, rigRoot: root } }) });
      expect(response.status, await response.clone().text()).toBe(201);
      expect(launchHarness.mock.calls[0]![0]).toMatchObject({ claudeDeniedMcpServers: names });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  async function failedFirstStart(saved: string[] | undefined) {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "retry-denied-"));
    roots.push(root);
    vi.stubEnv("OPENRIG_HOME", nodePath.join(root, "home"));
    const write = (file: string, text: string) => { const path = nodePath.join(root, file); fs.mkdirSync(nodePath.dirname(path), { recursive: true }); fs.writeFileSync(path, text); };
    write("agent/agent.yaml", `name: implementer\nversion: "1.0.0"\nresources:\n  skills:\n    - id: review\n      path: skills/review\nprofiles:\n  default:\n    uses:\n      skills: [review]\n`);
    write("agent/skills/review/SKILL.md", "# review");
    const db = createFullTestDb(); opened.push(db);
    let blocked = true;
    const launchHarness = vi.fn(async (_binding: unknown) => ({ ok: true as const }));
    const adapter = { runtime: "claude-code", listInstalled: async () => [], deliverStartup: async () => ({ delivered: 0, failed: [] }), checkReady: async () => ({ ready: true }), launchHarness,
      project: async () => ({ projected: [], skipped: [], failed: blocked ? [{ effectiveId: "review", error: "EACCES: projection ancestor" }] : [] }) } as unknown as RuntimeAdapter;
    const tmux = mockTmuxAdapter();
    const setup = createTestApp(db, { tmux, adapters: { "claude-code": adapter }, podInstantiatorFsOps: { exists: fs.existsSync, readFile: (path: string) => fs.readFileSync(path, "utf8") } });
    const rig = setup.rigRepo.createRig("retry-denied");
    await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", edges: [], members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }] } });
    const member = (list: string[] | undefined) => ({ id: "impl", agent_ref: "local:agent", profile: "default", runtime: "claude-code", cwd: root,
      ...(list ? { claude_denied_mcp_servers: list } : {}) });
    expect(await setup.podInstantiator.addMemberToPod(rig.id, "dev", member(saved), root)).toMatchObject({ ok: true, result: { node: { status: "failed" } } });
    tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    expect(await new SeatLifecycleService({ ...setup, db, tmuxAdapter: tmux }).cleanSeat({ seatRef: "dev-impl@retry-denied", reason: "Projection failed" })).toMatchObject({ ok: true });
    blocked = false;
    const retry = (list: string[] | undefined, changed: Record<string, unknown> = {}) => setup.app.request(`/api/rigs/${rig.id}/nodes/dev.impl/launch`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ retryStartupFrom: { member: { ...member(list), ...changed }, rigRoot: root } }) });
    const stored = () => (db.prepare("SELECT claude_denied_mcp_servers_json AS json FROM nodes WHERE rig_id = ? AND logical_id = 'dev.impl'").get(rig.id) as { json: string | null }).json;
    const save = (list: string[] | null) => db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json=? WHERE rig_id = ? AND logical_id = 'dev.impl'")
      .run(list ? JSON.stringify(list) : null, rig.id);
    return { db, retry, stored, save, launchHarness, adapter, tmux };
  }

  const retryAdvice = "`rig seat set-permissions dev-impl@retry-denied --denied-mcp-servers <names...> --reason \"<why>\"`";
  const keptSaved = `The retry kept this seat's saved claude_denied_mcp_servers, which differs from the member's. To change it on purpose, run ${retryAdvice} or \`rig seat set-permissions dev-impl@retry-denied --clear-denied-mcp-servers --reason "<why>"\`.`;
  const noneSaved = `This seat has no saved claude_denied_mcp_servers, so the retry launched without the member's list and did not save it. To set it on purpose, run ${retryAdvice}.`;
  const retryWarnings = (body: { warnings?: string[] }) => (body.warnings ?? [])
    .filter(warning => warning.includes("saved claude_denied_mcp_servers"));
  const given = (f: { launchHarness: ReturnType<typeof vi.fn> }) => (f.launchHarness.mock.calls[0]![0] as { claudeDeniedMcpServers?: unknown }).claudeDeniedMcpServers;

  it.each([
    ["a different list", names, ["slack"], [keptSaved]],
    ["no list while one is saved", names, undefined, [keptSaved]],
    ["a list while none is saved", undefined, names, [noneSaved]],
    ["the same names in another order", names, [...names].reverse(), [keptSaved]],
    ["the same list", names, names, []],
    ["no list while none is saved", undefined, undefined, []],
  ])("retries a first start given %s with the saved list, and says when they differ", async (_case, saved, member, warnings) => {
    try {
      const f = await failedFirstStart(saved);
      const before = f.stored();
      const response = await f.retry(member);
      expect(response.status, await response.clone().text()).toBe(201);
      expect(given(f)).toEqual(saved);
      expect(f.stored()).toBe(before);
      expect(retryWarnings(await response.json() as never)).toEqual(warnings);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["a different list", ["slack"], (launch: string[]) => [...launch, keptSaved]],
    ["the same list", names, (launch: string[]) => launch],
  ])("keeps the launch's own warnings on a retry given %s", async (_case, member, expected) => {
    try {
      const f = await failedFirstStart(names);
      f.launchHarness.mockImplementationOnce(async () => ({ ok: true as const, warnings: ["a launch warning"] }));
      const response = await f.retry(member);
      expect(response.status, await response.clone().text()).toBe(201);
      // The fixture's own advisories are dropped, and the event id the daemon puts before a launch's warning.
      const own = (await response.json() as { warnings?: string[] }).warnings!
        .filter(warning => !/team_skills_need_claude|Startup submission unverified/.test(warning))
        .map(warning => warning.replace(/^[0-9A-Z]{26}: /, ""));
      expect(own).toEqual(expected(["a launch warning"]));
    } finally { vi.unstubAllEnvs(); }
  });

  it("answers a retry whose launch fails with the launch's status as its code", async () => {
    try {
      const f = await failedFirstStart(names);
      f.launchHarness.mockImplementationOnce(async () => ({ ok: false as const, error: "no Claude here" }) as never);
      const response = await f.retry(names);
      expect(await response.json()).toMatchObject({ ok: false, code: "failed" });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["to the member's list while the session is checked", names, ["slack"], "probe", ["slack"], ["slack"], []],
    ["away from the member's list while the session is checked", names, names, "probe", ["slack"], ["slack"], [keptSaved]],
    ["to the member's list during the launch", names, ["slack"], "launch", ["slack"], names, [keptSaved]],
    ["away from the member's list during the launch", names, names, "launch", ["slack"], names, []],
  ] as const)("compares the list the retry launched with when it is changed %s", async (_case, saved, member, when, changed, launched, warnings) => {
    try {
      const f = await failedFirstStart([...saved]);
      const change = () => { f.save([...changed]); };
      if (when === "probe") f.tmux.probeSession = vi.fn(async () => { change(); return { state: "absent" as const }; });
      else f.launchHarness.mockImplementationOnce(async () => { change(); return { ok: true as const }; });
      const response = await f.retry([...member]);
      expect(response.status, await response.clone().text()).toBe(201);
      expect(given(f)).toEqual(launched);
      expect(f.stored()).toBe(JSON.stringify(changed));
      expect(retryWarnings(await response.json() as never)).toEqual(warnings);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(["attention", "failed readiness"])("a retry that ends in %s still says the saved list can't be read", async failure => {
    try {
      const f = await failedFirstStart(names);
      f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE logical_id = 'dev.impl'").run();
      // As the real adapter does: an unreadable saved list is one of the launch's own warnings.
      f.launchHarness.mockImplementationOnce(async binding => {
        const warnings = [(binding as { claudeDeniedMcpServers: { unreadable: string } }).claudeDeniedMcpServers.unreadable];
        if (failure === "attention") return { ok: false, recovery: "attention_required", error: "harness needs a person", warnings } as never;
        if (failure === "failed launch") return { ok: false, error: "no binary", warnings } as never;
        return { ok: true as const, warnings };
      });
      if (failure === "failed readiness") f.adapter.checkReady = async () => { throw new Error("pane gone"); };
      const body = await (await f.retry(names)).json() as { ok: boolean; message?: string };
      expect(body.ok).toBe(false);
      expect(body.message).toContain({ attention: "harness needs a person", "failed readiness": "Readiness check error: pane gone" }[failure]);
      expect(body.message).toContain("the saved claude_denied_mcp_servers can't be read");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([true, false])("A16.6 a retry that leaves the list out says so and nothing that contradicts it (ready: %s)", async ready => {
    try {
      const f = await failedFirstStart(names);
      const warning = "The saved denied MCP server list was not applied: too large.";
      f.launchHarness.mockImplementationOnce(async () => ({ ok: true as const, warnings: [warning], appliedLaunch: {
        ...observeClaudePermission("--permission-mode auto"), claudeDeniedMcpServers: null,
        claudeDeniedMcpNotApplied: { bytes: 2_097_200, digest: "d" },
      } }));
      if (!ready) f.adapter.checkReady = async () => { throw new Error("pane gone"); };
      const body = await (await f.retry(["slack"])).json() as { ok: boolean; message?: string; warnings?: string[] };
      expect(body.ok).toBe(ready);
      if (ready) {
        expect(retryWarnings(body)).toEqual([]);
        expect(body.warnings!.join(" ")).toContain(warning);
      } else {
        expect(body.message).toContain("Readiness check error: pane gone");
        expect(body.message).toMatch(/not applied.*2097200 UTF-8 bytes/);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("says nothing about the saved list when the launch itself fails", async () => {
    try {
      const f = await failedFirstStart(names);
      f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE logical_id = 'dev.impl'").run();
      f.launchHarness.mockResolvedValueOnce({ ok: false, error: "no binary" } as never);
      const body = await (await f.retry(names)).json() as { message?: string };
      expect(body.message).toBe("Harness launch failed: no binary");
    } finally { vi.unstubAllEnvs(); }
  });

  type Failure = "attention" | "failed launch" | "failed readiness" | "failed record";
  it.each([
    ["attention", ["slack"], 409, "harness needs a person", true],
    ["attention", names, 409, "harness needs a person", false],
    ["failed launch", ["slack"], null, "Harness launch failed: no binary", false],
    ["failed readiness", ["slack"], null, "Readiness check error: pane gone", true],
    ["failed record", ["slack"], null, "record failed", true],
  ] as [Failure, string[], number | null, string, boolean][])("a retry that ends in %s with member list %j says what it launched with", async (failure, member, status, error, warned) => {
    const record = failure === "failed record"
      ? vi.spyOn(StartupOrchestrator.prototype as never, "recordClaudeLaunch" as never).mockImplementation((async () => { throw new Error("record failed"); }) as never)
      : undefined;
    try {
      const f = await failedFirstStart(names);
      if (failure === "attention") f.launchHarness.mockResolvedValueOnce({ ok: false, recovery: "attention_required", error: "harness needs a person" } as never);
      if (failure === "failed launch") f.launchHarness.mockResolvedValueOnce({ ok: false, error: "no binary" } as never);
      if (failure === "failed readiness") f.adapter.checkReady = async () => { throw new Error("pane gone"); };
      const response = await f.retry(member);
      const body = await response.json() as { code?: string; message?: string };
      expect(response.status).not.toBe(201);
      if (status) expect(response.status).toBe(status);
      expect(body.message).toContain(error);
      if (warned) expect(body.message).toContain(keptSaved);
      else expect(body.message).not.toContain("claude_denied_mcp_servers");
    } finally { record?.mockRestore(); vi.unstubAllEnvs(); }
  });

  it("still refuses a first-start retry whose process limit differs, though the list matches", async () => {
    try {
      const f = await failedFirstStart(names);
      const response = await f.retry(names, { process_limits: { tasks_max: 8 } });
      expect(await response.json()).toMatchObject({ code: "first_start_retry_refused",
        message: "Member source disagrees with the retained seat identity or policy." });
      expect(f.launchHarness).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("retries a seat whose saved list can't be read, without comparing or replacing it", async () => {
    try {
      const f = await failedFirstStart(names);
      // The adapter repeats the unreadable message it is given, as the real one does.
      f.launchHarness.mockImplementationOnce((async (binding: { claudeDeniedMcpServers?: { unreadable?: string } }) =>
        ({ ok: true as const, warnings: [binding.claudeDeniedMcpServers!.unreadable!] })) as never);
      f.db.pragma("ignore_check_constraints = ON");
      f.db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE logical_id='dev.impl'").run();
      const response = await f.retry(["slack"]);
      expect(response.status, await response.clone().text()).toBe(201);
      expect(f.launchHarness.mock.calls[0]![0]).toMatchObject({ claudeDeniedMcpServers: { unreadable: expect.stringContaining("claude_denied_mcp_servers can't be read") } });
      expect(f.stored()).toBe("broken");
      const { warnings } = await response.json() as { warnings: string[] };
      expect(warnings.join(" ")).toContain("claude_denied_mcp_servers can't be read");
      expect(warnings).not.toContain(keptSaved);
      expect(warnings).not.toContain(noneSaved);
    } finally { vi.unstubAllEnvs(); }
  });
});
