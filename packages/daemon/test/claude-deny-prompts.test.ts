import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { AppliedLaunchObservationStore } from "../src/domain/applied-launch-observation-store.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { readClaudePermissionRules, readClaudeDenyInsteadOfPrompting, readClaudeDenyInsteadOfPromptingForLaunch } from "../src/domain/claude-permission-rules.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { LegacyRigSpecCodec, RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { LegacyRigSpecSchema, RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import { seatRoutes } from "../src/routes/seat.js";
import { createTestApp } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });


function fixture(migrations = ALL_MIGRATIONS) {
  const db = migrations === ALL_MIGRATIONS ? cloneAllMigrationsTestDb() : new Database(":memory:"); opened.push(db);
  if (migrations !== ALL_MIGRATIONS) migrate(db, migrations);
  const rigRepo = new RigRepository(db), rig = rigRepo.createRig("team");
  const a = rigRepo.addNode(rig.id, "dev.a", { runtime: "claude-code", cwd: "/same/project" });
  const b = rigRepo.addNode(rig.id, "dev.b", { runtime: "claude-code", cwd: "/same/project" });
  const codex = rigRepo.addNode(rig.id, "dev.c", { runtime: "codex", cwd: "/same/project" });
  const registry = new SessionRegistry(db), session = registry.registerSession(a.id, "dev-a@team");
  registry.updateStatus(session.id, "running");
  const eventBus = new EventBus(db);
  const tmux = new Proxy({}, { get: (_, key) => key === "deliveryGuard" ? undefined : () => { throw new Error("No native or lifecycle effect allowed"); } }) as TmuxAdapter;
  const service = new SeatLifecycleService({ db, rigRepo, sessionRegistry: registry, eventBus, tmuxAdapter: tmux });
  return { db, rigRepo, registry, a, b, codex, service, eventBus };
}
const update = { seatRef: "dev-a@team", actor: "operator@team", reason: "Unattended seat" };
const status = (f: ReturnType<typeof fixture>) => {
  const result = new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-a@team");
  if (!result.ok) throw new Error("missing fixture seat");
  if (!result.status.permissions) throw new Error("missing permission status");
  return result.status.permissions;
};

describe("a seat's denyInsteadOfPrompting choice", () => {
  it("saves true/false/inherit without changing rules, mode, history or siblings", async () => {
    const f = fixture();
    await f.service.setPermissions({ ...update, rules: { allow: ["Read"], ask: ["Bash(example)"], deny: ["Write"] } });
    const before = ["sessions", "bindings", "occupant_tenures", "node_permission_selections"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all());
    for (const value of [true, false, null]) {
      expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: value })).toMatchObject({ ok: true, changed: true });
      expect(readClaudePermissionRules(f.db, f.a.id)).toEqual({ allow: ["Read"], ask: ["Bash(example)"], deny: ["Write"] });
      expect(readClaudeDenyInsteadOfPrompting(f.db, f.a.id)).toBe(value === null ? undefined : value);
      const warnings: string[] = [];
      expect(readClaudeDenyInsteadOfPromptingForLaunch(f.db, f.a.id, warnings)).toBe(value === null ? undefined : value);
      expect(warnings).toEqual([]);
      expect(readClaudeDenyInsteadOfPrompting(f.db, f.b.id)).toBeUndefined();
      expect(readClaudePermissionRules(f.db, f.b.id)).toBeUndefined();
    }
    expect(["sessions", "bindings", "occupant_tenures", "node_permission_selections"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all())).toEqual(before);
    const events = f.db.prepare("SELECT payload FROM events WHERE type='node.claude_prompt_handling_changed' ORDER BY seq").all() as {payload:string}[];
    expect(events).toHaveLength(3);
    expect(JSON.parse(events.at(-1)!.payload)).toMatchObject({ actor: update.actor, reason: update.reason, effect: "future_launches_only" });
    expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: null })).toMatchObject({ ok: true, changed: false });
  });

  it("keeps the choice when replacing rule lists, and carries it through spec export/import", async () => {
    const f = fixture();
    expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: false })).toMatchObject({ ok: true });
    await f.service.setPermissions({ ...update, rules: { allow: ["Read"] } });
    expect(readClaudePermissionRules(f.db, f.a.id)).toEqual({ allow: ["Read"], deny: [] });
    expect(readClaudeDenyInsteadOfPrompting(f.db, f.a.id)).toBe(false);
    const spec = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: f.registry }).exportRig(f.a.rigId);
    expect(JSON.stringify(spec)).toContain('"claudeDenyInsteadOfPrompting":false');
    const normalized = LegacyRigSpecSchema.normalize(LegacyRigSpecCodec.parse(LegacyRigSpecCodec.serialize(spec as import("../src/domain/types.js").LegacyRigSpec)));
    expect(normalized.nodes.find(n => n.id === "dev.a")!.claudeDenyInsteadOfPrompting).toBe(false);
  });


  it("does not create a replacement tool policy when only prompt handling changes", async () => {
    const f = fixture(), store = new NativePermissionStore(f.db);
    const before = store.launchOverride(f.a.id, "claude-code");
    const args = operationalLaunchArgs("claude-code", before);
    for (const value of [true, false, null]) {
      expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: value })).toMatchObject({ ok: true });
      const after = store.launchOverride(f.a.id, "claude-code");
      expect(after).toEqual(before);
      expect(after.claudePermissions).toBeUndefined();
      expect(operationalLaunchArgs("claude-code", after)).toEqual(args);
    }
  });

  it.each([true, false])("materializes and round-trips an authored pod choice %s without creating a rule policy", async value => {
    const f = fixture();
    const setup = createTestApp(f.db, { podInstantiatorFsOps: {
      readFile: () => 'name: reader\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []', exists: () => true,
    } });
    const raw = { version: "0.2", name: "authored", pods: [{ id: "dev", label: "Dev", members: [
      { id: "reader", agent_ref: "local:reader.agent.yaml", profile: "default", runtime: "claude-code", cwd: "/same/project", claude_deny_instead_of_prompting: value },
    ], edges: [] }], edges: [] };
    expect(RigSpecSchema.validate(raw).valid).toBe(true);
    const result = await setup.podInstantiator.materializeStructured(raw, "/project");
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const node = setup.rigRepo.getRig(result.result.rigId)!.nodes[0]!;
    expect(readClaudeDenyInsteadOfPrompting(f.db, node.id)).toBe(value);
    expect(readClaudePermissionRules(f.db, node.id)).toBeUndefined();
    const exported = new RigSpecExporter({ rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, podRepo: new PodRepository(f.db) }).exportRig(result.result.rigId);
    const parsed = RigSpecCodec.parse(RigSpecCodec.serialize(exported as import("../src/domain/types.js").RigSpec));
    expect(RigSpecSchema.normalize(parsed).pods[0]!.members[0]!.claudeDenyInsteadOfPrompting).toBe(value);
    for (const invalid of ["true", null, 0]) {
      const broken = structuredClone(raw) as any;
      broken.pods[0].members[0].claude_deny_instead_of_prompting = invalid;
      expect(RigSpecSchema.validate(broken).errors.join(" ")).toMatch(/claude_deny_instead_of_prompting: expected a Boolean/);
    }
    const wrongRuntime = structuredClone(raw); wrongRuntime.pods[0]!.members[0]!.runtime = "codex";
    expect(RigSpecSchema.validate(wrongRuntime).errors.join(" ")).toContain('claude_deny_instead_of_prompting: only valid when runtime is "claude-code"');
  });

  it("rolls the saved choice back when its audit cannot be persisted", async () => {
    const f = fixture();
    vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw new Error("audit unavailable"); });
    expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: true })).toMatchObject({ ok: false, message: "audit unavailable" });
    expect(readClaudeDenyInsteadOfPrompting(f.db, f.a.id)).toBeUndefined();
  });

  it("refuses non-Claude, invalid and combined choices", async () => {
    const f = fixture();
    for (const input of [{ denyInsteadOfPrompting: "true" }, { denyInsteadOfPrompting: 0 }, { denyInsteadOfPrompting: true, mode: "inherit" }, { seatRef: "dev-c@team", denyInsteadOfPrompting: true }]) {
      expect(await f.service.setPermissions({ ...update, ...input })).toMatchObject({ ok: false, code: "permission_selection_refused" });
    }
  });

  it("shows saved versus actual last-launch choice and clears stale observations", async () => {
    const f = fixture();
    const generation = f.db.prepare("SELECT generation_uuid FROM occupant_tenures WHERE node_id=? ORDER BY generation_ordinal DESC LIMIT 1").get(f.a.id) as {generation_uuid:string};
    expect(await f.service.setPermissions({ ...update, denyInsteadOfPrompting: true })).toMatchObject({ ok: true });
    const launches = new AppliedLaunchObservationStore(f.db);
    expect(launches.recordGeneration(generation.generation_uuid, { ...observeClaudePermission("--permission-mode default"), claudeDenyInsteadOfPrompting: false })).toBe(true);
    expect(status(f).claudeDenyInsteadOfPrompting).toMatchObject({ saved: { state: "recorded", value: true }, lastLaunch: { state: "sent", value: false }, matchesLastLaunch: false });
    launches.recordGeneration(generation.generation_uuid, { ...observeClaudePermission("--permission-mode default"), claudeDenyInsteadOfPrompting: null });
    expect(status(f).claudeDenyInsteadOfPrompting?.lastLaunch).toEqual({ state: "none" });
    launches.recordGeneration(generation.generation_uuid, observeClaudePermission("--permission-mode default"));
    expect(status(f).claudeDenyInsteadOfPrompting?.lastLaunch).toEqual({ state: "unknown" });
  });

  it.each([2, -1, "hand-edited"])("keeps an unreadable saved choice %s visible while launches inherit with a warning", value => {
    const f = fixture();
    f.db.pragma("ignore_check_constraints=ON");
    f.db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting=? WHERE id=?").run(value, f.a.id);
    expect(() => readClaudeDenyInsteadOfPrompting(f.db, f.a.id)).toThrow(/denyInsteadOfPrompting/);
    const warnings: string[] = [];
    expect(readClaudeDenyInsteadOfPromptingForLaunch(f.db, f.a.id, warnings)).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/denyInsteadOfPrompting.*inherit.*rig seat set-permissions/)]);
    expect(status(f).claudeDenyInsteadOfPrompting).toMatchObject({ saved: { state: "unavailable" }, matchesLastLaunch: null });
    expect((f.db.prepare("SELECT claude_deny_instead_of_prompting v FROM nodes WHERE id=?").get(f.a.id) as { v: unknown }).v).toBe(value);
  });

  it("reports opaque settings as unknown and never resurrects an invalidated launch observation", async () => {
    const f = fixture(), launches = new AppliedLaunchObservationStore(f.db), generation = f.registry.currentOccupantTenure(f.a.id)!.generationUuid;
    expect(launches.recordGeneration(generation, { ...observeClaudePermission(""), claudeDenyInsteadOfPrompting: { unknown: "settings_file" } })).toBe(true);
    expect(status(f).claudeDenyInsteadOfPrompting).toMatchObject({ saved: { state: "none" }, lastLaunch: { state: "unknown", reason: "settings_file" } });
    launches.invalidateGeneration(generation);
    expect(launches.recordGeneration(generation, { ...observeClaudePermission(""), claudeDenyInsteadOfPrompting: true })).toBe(false);
    expect(launches.readCurrent(f.a.id)).toBeNull();
  });

  it("takes a native Boolean/null over HTTP, audits the real sender, and rejects other values", async () => {
    const f = fixture(), app = new Hono();
    app.use("*", async (c, next) => { for (const [key, value] of Object.entries({ rigRepo:f.rigRepo, eventBus:f.eventBus, sessionRegistry:f.registry, tmuxAdapter:{} })) c.set(key as never,value as never); await next(); });
    app.route("/api/seat", seatRoutes);
    const post=(body:unknown)=>app.request("/api/seat/set-permissions/dev-a%40team",{method:"POST",headers:{"content-type":"application/json","x-openrig-session":"actual@team"},body:JSON.stringify(body)});
    expect((await post({ denyInsteadOfPrompting:true,reason:"set" })).status).toBe(200);
    expect((await post({ denyInsteadOfPrompting:null,reason:"clear" })).status).toBe(200);
    expect((await post({ denyInsteadOfPrompting:"false",reason:"bad" })).status).toBe(400);
    expect((await post({ denyInsteadOfPrompting:true,rules:{},reason:"both" })).status).toBe(400);
    const event=f.db.prepare("SELECT payload FROM events WHERE type='node.claude_prompt_handling_changed' ORDER BY seq DESC LIMIT 1").get() as {payload:string};
    expect(JSON.parse(event.payload).actor).toBe("actual@team");
  });
});
