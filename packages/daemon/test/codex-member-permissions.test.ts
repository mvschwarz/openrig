import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { RigSpecCodec, LegacyRigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema, LegacyRigSpecSchema } from "../src/domain/rigspec-schema.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { execFileSync } from "node:child_process";
import { codexEnvelopeArgs } from "../src/domain/codex-rebuild-permissions.js";
import { clearCodexMemberPermissions, codexFilesystemOverrides, codexMemberEnvelope, codexRigReach, codexRigReachWarning, readCodexMemberPermissions, readProfileFingerprint,
  validateCodexMemberPermissions, withSeatGitDirs, runningSeatPermissions, type CodexMemberPermissions, type CodexProfileObservation, type CodexRigReachGap } from "../src/domain/codex-member-permissions.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { seatRoutes } from "../src/routes/seat.js";
import { createTestApp } from "./helpers/test-app.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

// A Codex seat's own permission envelope and profile: one current record, the audited setter, and the live read every
// launch path uses. Offline: these show the record and the planned flags, not native enforcement.

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); vi.unstubAllEnvs(); });

const lease: CodexMemberPermissions = { sandbox: "workspace-write", approval: "never", network_access: false,
  writable_roots: ["/lease/a"], exclude_tmpdir_env_var: false, exclude_slash_tmp: false };
const reader: CodexMemberPermissions = { sandbox: "read-only", approval: "on-request" };

function fixture(observeProfile?: (profile: string, cwd: string, nodeId: string) => Promise<CodexProfileObservation>) {
  const db = cloneAllMigrationsTestDb(); opened.push(db);
  const rigRepo = new RigRepository(db), rig = rigRepo.createRig("codex-team");
  const a = rigRepo.addNode(rig.id, "dev.a", { runtime: "codex", cwd: "/same/project" });
  const b = rigRepo.addNode(rig.id, "dev.b", { runtime: "codex", cwd: "/same/project" });
  const registry = new SessionRegistry(db), session = registry.registerSession(a.id, "dev-a@codex-team");
  registry.updateStatus(session.id, "running");
  registry.registerSession(b.id, "dev-b@codex-team");
  const eventBus = new EventBus(db);
  const tmux = new Proxy({}, { get: (_, key) => key === "deliveryGuard" ? undefined : () => { throw new Error("No native or lifecycle effect allowed"); } }) as TmuxAdapter;
  const runtimeAdapters = observeProfile ? { codex: { runtime: "codex", observeProfile } as unknown as RuntimeAdapter } : undefined;
  const service = new SeatLifecycleService({ db, rigRepo, sessionRegistry: registry, eventBus, tmuxAdapter: tmux, ...(runtimeAdapters ? { runtimeAdapters } : {}) });
  return { db, rigRepo, rig, a, b, service, eventBus };
}
const set = (codexPermissions: unknown) => ({ seatRef: "dev-a@codex-team", codexPermissions, actor: "operator@codex-team", reason: "Narrow this lane" });
const events = (db: Database.Database, type: string) =>
  (db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq").all(type) as { payload: string }[]).map(row => JSON.parse(row.payload));
const observation = (over: Partial<CodexProfileObservation> = {}): CodexProfileObservation => ({ vantage: "configured_codex_home", home: "/codex-home",
  file: "present", sha256: "a".repeat(64), load: "ok", detail: "/codex-home/lease.config.toml loads.", observedAt: "2026-10-24T09:00:00.000Z", ...over });

describe("the typed Codex envelope", () => {
  it("normalizes workspace-write while preserving omitted vs explicit empty writable_roots", () => {
    expect(validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "untrusted" })).toEqual({ sandbox: "workspace-write",
      approval: "untrusted", network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    expect(validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "untrusted", writable_roots: [] })).toEqual({ sandbox: "workspace-write",
      approval: "untrusted", network_access: false, writable_roots: [], exclude_tmpdir_env_var: false, exclude_slash_tmp: false });
    const args = codexEnvelopeArgs(codexMemberEnvelope({ ...lease, network_access: true, exclude_slash_tmp: true }));
    expect(args).toContain(" -s workspace-write -a never");
    expect(args).toContain("sandbox_workspace_write.network_access=true");
    expect(args).toContain("sandbox_workspace_write.exclude_tmpdir_env_var=false");
    expect(args).toContain("sandbox_workspace_write.exclude_slash_tmp=true");
    expect(args).toContain('sandbox_workspace_write.writable_roots=["/lease/a"]');
    expect(codexEnvelopeArgs(codexMemberEnvelope(reader))).toBe(" -s read-only -a on-request");
  });

  it.each([
    [null, /mapping/], [{ approval: "never" }, /sandbox/], [{ sandbox: "danger-full-access", approval: "never" }, /full_bypass/],
    [{ sandbox: "workspace-write", approval: "always" }, /approval/], [{ sandbox: "read-only", approval: "never", network_access: false }, /workspace-write/],
    [{ sandbox: "workspace-write", approval: "never", writable_roots: ["relative/root"] }, /absolute/],
    [{ sandbox: "workspace-write", approval: "never", writable_roots: ["/a\nb"] }, /absolute/],
    [{ sandbox: "workspace-write", approval: "never", network_access: "yes" }, /true or false/],
    [{ sandbox: "workspace-write", approval: "never", profile: "x" }, /unsupported key/],
  ])("names invalid input: %j", (value, message) => {
    expect(() => validateCodexMemberPermissions(value)).toThrow(message);
  });
});

describe("a seat's explicit filesystem policy", () => {
  it("accepts the native project_roots alias without changing its authored spelling", () => {
    expect(validateCodexMemberPermissions({ approval: "never", filesystem: { ":project_roots": "write" } }))
      .toEqual({ approval: "never", filesystem: { ":project_roots": "write" }, network_access: false });
  });
  const policy = { approval: "never", filesystem: {
    ":minimal": "read", ":workspace_roots": "read", "/lease/a": "write", "/lease/a/private": "deny",
  }, network_access: false };

  it("accepts native read, write and deny entries without a legacy sandbox selection", () => {
    expect(validateCodexMemberPermissions(policy)).toEqual(policy);
    expect(validateCodexMemberPermissions({ approval: "on-request", filesystem: { ":minimal": "read" } }))
      .toEqual({ approval: "on-request", filesystem: { ":minimal": "read" }, network_access: false });
  });

  it("keeps two seats' filesystem choices separate and clears only the selected seat", async () => {
    const f = fixture();
    const other = { approval: "on-request", filesystem: { ":minimal": "read", "/lease/b": "write" }, network_access: false };
    expect(await f.service.setPermissions(set(policy))).toMatchObject({ ok: true, to: policy });
    expect(await f.service.setPermissions({ ...set(other), seatRef: "dev-b@codex-team" })).toMatchObject({ ok: true, to: other });
    const store = new NativePermissionStore(f.db);
    expect(store.launchOverride(f.a.id, "codex").codexPermissions).toEqual(policy);
    expect(store.launchOverride(f.b.id, "codex").codexPermissions).toEqual(other);
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", mode: "inherit", actor: "operator@codex-team", reason: "Clear only A" }))
      .toMatchObject({ ok: true });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toBeUndefined();
    expect(store.launchOverride(f.b.id, "codex").codexPermissions).toEqual(other);
  });

  it("allows named-profile combinations in either setter direction and keeps the authored policy", async () => {
    const f = fixture();
    await f.service.setPermissions(set(reader));
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "named", actor: "operator@codex-team", reason: "Select" }))
      .toMatchObject({ ok: true });
    expect(await f.service.setPermissions(set(policy))).toMatchObject({ ok: true });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(policy);
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "inherit", actor: "operator@codex-team", reason: "Clear" }))
      .toMatchObject({ ok: true });
    expect(await f.service.setPermissions(set(policy))).toMatchObject({ ok: true });
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "named", actor: "operator@codex-team", reason: "Conflict" }))
      .toMatchObject({ ok: true });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(policy);
  });

  it.each([
    { ...policy, approval: "untrusted" },
    { ...policy, sandbox: "workspace-write" },
    { ...policy, writable_roots: ["/another/root"] },
    { ...policy, exclude_slash_tmp: true },
    { ...policy, filesystem: {} },
    { ...policy, filesystem: { "relative/path": "deny" } },
    { ...policy, filesystem: { ":unknown": "write" } },
    { ...policy, filesystem: { "/a\nb": "deny" } },
    { ...policy, filesystem: { "/private": "none" } },
    { ...policy, filesystem: { "/private": true } },
    { ...policy, network_access: "yes" },
  ])("rejects incomplete or mixed policy without replacing a saved choice: %j", async (invalid) => {
    expect(() => validateCodexMemberPermissions(invalid)).toThrow();
    const f = fixture();
    expect(await f.service.setPermissions(set(reader))).toMatchObject({ ok: true });
    expect(await f.service.setPermissions(set(invalid))).toMatchObject({ ok: false });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(reader);
  });
});

describe("a Codex seat's current envelope (offline, no native enforcement claim)", () => {
  it("gives two seats in one folder their own envelopes, as the seat's explicit choice", async () => {
    const f = fixture();
    expect(new NativePermissionStore(f.db).launchOverride(f.a.id, "codex")).toMatchObject({ teamPermissionDefault: true });
    expect(await f.service.setPermissions(set(lease))).toMatchObject({ ok: true, changed: true, from: null, to: lease });
    expect(await f.service.setPermissions({ ...set(reader), seatRef: "dev-b@codex-team" })).toMatchObject({ ok: true, to: reader });
    const store = new NativePermissionStore(f.db);
    expect(store.launchOverride(f.a.id, "codex")).toEqual({ codexPermissions: lease, kernelAuthority: false, teamPermissionDefault: false });
    expect(store.launchOverride(f.b.id, "codex")).toEqual({ codexPermissions: reader, kernelAuthority: false, teamPermissionDefault: false });
    expect(events(f.db, "node.codex_permissions_changed")[0]).toMatchObject({ nodeId: f.a.id, from: null, to: lease,
      actor: "operator@codex-team", reason: "Narrow this lane", effect: "future_launches_only" });
    expect(await f.service.setPermissions(set(lease))).toMatchObject({ ok: true, changed: false });
  });

  it("replaces a recorded mode in one audited write, and a mode replaces the envelope the same way", async () => {
    const f = fixture();
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", mode: "full_bypass", actor: "operator@codex-team", reason: "Full access" })).toMatchObject({ ok: true });
    expect(await f.service.setPermissions(set(lease))).toMatchObject({ ok: true, changed: true, replaced: { mode: { mode: "full_bypass" } } });
    const store = new NativePermissionStore(f.db);
    expect(store.read(f.a.id)).toBeNull();
    expect(events(f.db, "node.codex_permissions_changed").at(-1)).toMatchObject({ replaced: { mode: { mode: "full_bypass" } }, to: lease });

    const back = await f.service.setPermissions({ seatRef: "dev-a@codex-team", mode: "floor", actor: "operator@codex-team", reason: "Back to the floor" });
    expect(back).toMatchObject({ ok: true, changed: true, replaced: { codexPermissions: lease } });
    expect(JSON.stringify(back)).toContain("replaces the seat's Codex permission envelope");
    expect(readCodexMemberPermissions(f.db, f.a.id)).toBeUndefined();
    expect(store.read(f.a.id)).toMatchObject({ mode: "floor" });
    expect(events(f.db, "node.permissions_changed").at(-1)).toMatchObject({ to: { mode: "floor" }, replaced: { codexPermissions: lease } });

    await f.service.setPermissions(set(lease));
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", mode: "inherit", actor: "operator@codex-team", reason: "Clear" }))
      .toMatchObject({ ok: true, replaced: { codexPermissions: lease } });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toBeUndefined();
    expect(store.read(f.a.id)).toBeNull();
  });

  it("keeps the previous record on invalid input, rolls back without its audit, and refuses non-Codex seats", async () => {
    const f = fixture();
    await f.service.setPermissions(set(lease));
    expect(await f.service.setPermissions(set({ sandbox: "danger-full-access", approval: "never" }))).toMatchObject({ ok: false, message: expect.stringMatching(/full_bypass/) });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(lease);
    vi.spyOn(f.eventBus, "persistWithinTransaction").mockImplementation(() => { throw Error("audit unavailable"); });
    expect(await f.service.setPermissions(set(reader))).toMatchObject({ ok: false });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(lease);
    f.db.prepare("UPDATE nodes SET runtime = 'claude-code' WHERE id = ?").run(f.a.id);
    expect(await fixtureLess(f).setPermissions(set(lease))).toMatchObject({ ok: false });
  });

  it("refuses a seat whose envelope can't be read, or that also records a mode, rather than launching broader", async () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET codex_permissions_json = 'broken' WHERE id = ?").run(f.a.id);
    expect(() => new NativePermissionStore(f.db).launchOverride(f.a.id, "codex")).toThrow(/cannot read codex_permissions.*Repair/);
    expect(await f.service.setPermissions(set(lease))).toMatchObject({ ok: true, from: { state: "invalid", stored: "broken" } });
    // Another writer (an older OpenRig) recorded a mode beside the envelope: neither is guessed.
    f.db.prepare("INSERT INTO node_permission_selections (node_id, runtime, mode, actor, reason, updated_at) VALUES (?, 'codex', 'full_bypass', 'old', 'old', datetime('now'))").run(f.a.id);
    expect(() => new NativePermissionStore(f.db).launchOverride(f.a.id, "codex")).toThrow(/both a Codex permission envelope and the full_bypass mode/);
  });

  it("stays with the seat across a runtime switch, as Claude rules do, until the switch's explicit mode replaces it", async () => {
    const f = fixture();
    await f.service.setPermissions(set(lease));
    const store = new NativePermissionStore(f.db);
    // Leaving Codex: the envelope isn't the target runtime's.
    expect(store.launchOverride(f.a.id, "claude-code", { selection: null, codexProfile: null })).not.toHaveProperty("codexPermissions");
    // Back to Codex, inheriting policy: the seat's envelope applies again.
    expect(store.launchOverride(f.a.id, "codex", { selection: null, codexProfile: null }))
      .toEqual({ codexPermissions: lease, kernelAuthority: false, teamPermissionDefault: false });
    // A switch that selects a mode replaces the envelope: that launch uses the mode (the switch's commit clears the envelope),
    // even when the stored envelope is unreadable.
    const replacing = { selection: { runtime: "codex", mode: "full_bypass" } as never, codexProfile: null };
    expect(store.launchOverride(f.a.id, "codex", replacing)).toEqual({ kernelAuthority: false, teamPermissionDefault: false, launchPosture: "full_bypass" });
    f.db.prepare("UPDATE nodes SET codex_permissions_json = 'broken' WHERE id = ?").run(f.a.id);
    expect(store.launchOverride(f.a.id, "codex", replacing)).toMatchObject({ launchPosture: "full_bypass" });
    expect(() => store.launchOverride(f.a.id, "codex", { selection: null, codexProfile: null })).toThrow(/cannot read codex_permissions/);
  });

  it("clears an envelope only after reading it: a schema without the column has none, and any other read error propagates", () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(reader), f.a.id);
    expect(clearCodexMemberPermissions(f.db, f.a.id)).toEqual(reader);
    expect(readCodexMemberPermissions(f.db, f.a.id)).toBeUndefined();
    // Malformed bytes are still replaced, and returned as such for the audit.
    f.db.prepare("UPDATE nodes SET codex_permissions_json = 'broken' WHERE id = ?").run(f.a.id);
    expect(clearCodexMemberPermissions(f.db, f.a.id)).toEqual({ state: "invalid", stored: "broken" });
    const bare = new Database(":memory:"); opened.push(bare);
    bare.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY)"); bare.prepare("INSERT INTO nodes (id) VALUES ('n')").run();
    expect(clearCodexMemberPermissions(bare, "n")).toBeUndefined();
    const failing = { prepare: () => { throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" }); } } as unknown as Database.Database;
    expect(() => clearCodexMemberPermissions(failing, "n")).toThrow("disk I/O error");
  });

  it("plans the envelope's flags in status, naming the posture it replaces and OpenRig's additions", async () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET permission_policy = 'builtin:yolo', policy_origin = 'builtin', policy_launch_posture = 'full_bypass' WHERE id = ?").run(f.a.id);
    vi.stubEnv("OPENRIG_YOLO", "1");
    await f.service.setPermissions(set(lease));
    const status = new SeatStatusService({ rigRepo: f.rigRepo }).getStatus("dev-a@codex-team") as { ok: true; status: { permissions: { account: Record<string, unknown> } } };
    const account = status.status.permissions.account as { summary: string; nativeArgument: string; openRigAdds: { notes: string[] }; controls: string[] };
    expect(account.nativeArgument).toContain("-s workspace-write -a never");
    expect(account.nativeArgument).not.toContain("danger-full-access");
    expect(account.summary).toContain("this seat's own permission envelope");
    expect(account.summary).toContain("the envelope replaces the policy's full_bypass posture and the ambient OPENRIG_YOLO setting");
    expect(account.openRigAdds.notes.join(" ")).toContain("Network access off, as the envelope states");
    expect(account.controls.join(" ")).toContain("--codex-permissions <file.json>");
  });

  it("accepts the envelope through the existing HTTP authority and refuses two choices at once", async () => {
    const f = fixture(), app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: f.rigRepo, eventBus: f.eventBus, sessionRegistry: new SessionRegistry(f.db), tmuxAdapter: {} })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    const post = (body: unknown) => app.request("/api/seat/set-permissions/dev-a%40codex-team", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "actual@codex-team" }, body: JSON.stringify(body) });
    expect((await post({ codexPermissions: lease, reason: "Narrow" })).status).toBe(200);
    expect(events(f.db, "node.codex_permissions_changed")[0].actor).toBe("actual@codex-team");
    expect((await post({ codexPermissions: lease, mode: "floor", reason: "both" })).status).toBe(400);
    expect((await post({ codexProfile: "lease", codexPermissions: lease, reason: "both" })).status).toBe(400);
  });
});

describe("whether a Codex seat's declared sandbox lets it run rig (a launch warning, never a refusal)", () => {
  // nvm-style: rig and node both under the home folder, which :minimal never covers.
  const paths = { openrigHome: "/home/u/.openrig", rigInstall: "/home/u/.nvm/versions/node/v22/lib/node_modules/@openrig/cli",
    node: "/home/u/.nvm/versions/node/v22/bin", home: "/home/u", cwd: "/work/app" };
  const HOME = { what: "the OpenRig home", path: "/home/u/.openrig" } as const;
  const INSTALL = { what: "the rig install", path: paths.rigInstall } as const;
  const NODE = { what: "node", path: paths.node } as const;
  const list = (filesystem: Record<string, string>, network_access = true) =>
    validateCodexMemberPermissions({ approval: "never", filesystem, network_access });

  it.each<[string, CodexMemberPermissions, Partial<typeof paths>, CodexRigReachGap | null]>([
    ["~/ and literal grants with network on", list({ "~/.openrig": "read", "/home/u/.nvm": "read", ":workspace_roots": "write" }), {}, null],
    ["the OpenRig home left out", list({ "/home/u/.nvm": "read", ":workspace_roots": "write" }), {}, { unreadable: [HOME], network: "on" }],
    ["the rig install and node left out", list({ "~/.openrig": "write", ":workspace_roots": "write" }), {}, { unreadable: [INSTALL], network: "on", unverified: [NODE] }],
    ["network off with every folder readable", list({ ":root": "read" }, false), {}, { unreadable: [], network: "off" }],
    [":root read", list({ ":root": "read" }), {}, null],
    [":root write", list({ ":root": "write" }), {}, null],
    ["a literal / grant", list({ "/": "read" }), {}, null],
    ["a deny under a granted ancestor", list({ ":root": "read", "~/.openrig": "deny" }), {}, { unreadable: [HOME], network: "on" }],
    ["a closer read under a denied ancestor stays unverified", list({ "/home/u": "deny", "/home/u/.openrig": "read", "~/.nvm": "read" }), {},
      { unreadable: [], network: "on", unverified: [HOME, INSTALL, NODE] }],
    [":root deny", list({ ":root": "deny", ":workspace_roots": "write" }), {}, { unreadable: [HOME, INSTALL], network: "on", unverified: [NODE] }],
    ["a sibling path that only shares a prefix", list({ "/home/u/.open": "read", "~/.nvm": "read" }), {}, { unreadable: [HOME], network: "on" }],
    [":workspace_roots with the folders inside the seat's cwd", list({ ":workspace_roots": "write" }), { cwd: "/home/u" }, null],
    [":project_roots, the same selector", list({ ":project_roots": "read" }), { cwd: "/home/u" }, null],
    [":workspace_roots with the folders outside the seat's cwd", list({ ":workspace_roots": "write" }), {}, { unreadable: [HOME, INSTALL], network: "on", unverified: [NODE] }],
    [":workspace_roots with no known cwd", list({ ":workspace_roots": "write" }), { cwd: undefined }, { unreadable: [], network: "on", unverified: [HOME, INSTALL, NODE] }],
    [":minimal, which doesn't cover /home", list({ ":minimal": "read", ":workspace_roots": "write" }), {}, { unreadable: [HOME, INSTALL], network: "on", unverified: [NODE] }],
    [":minimal with rig and node in system folders", list({ ":minimal": "read" }),
      { rigInstall: "/usr/lib/node_modules/@openrig/cli", node: "/usr/bin" }, { unreadable: [HOME], network: "on",
        unverified: [{ what: "the rig install", path: "/usr/lib/node_modules/@openrig/cli" }, { what: "node", path: "/usr/bin" }] }],
    [":minimal and a home outside /home", list({ ":minimal": "read" }),
      { openrigHome: "/root/.openrig", home: "/root", rigInstall: "/usr/lib/node_modules/@openrig/cli", node: "/usr/bin" },
      { unreadable: [{ what: "the OpenRig home", path: "/root/.openrig" }], network: "on",
        unverified: [{ what: "the rig install", path: "/usr/lib/node_modules/@openrig/cli" }, { what: "node", path: "/usr/bin" }] }],
    [":minimal and /Users", list({ ":minimal": "read" }, false),
      { openrigHome: "/Users/u/.openrig", home: "/Users/u", rigInstall: "/opt/homebrew/lib/node_modules/@openrig/cli", node: "/opt/homebrew/bin" },
      { unreadable: [{ what: "the OpenRig home", path: "/Users/u/.openrig" }], network: "off",
        unverified: [{ what: "the rig install", path: "/opt/homebrew/lib/node_modules/@openrig/cli" }, { what: "node", path: "/opt/homebrew/bin" }] }],
    [":minimal and an OpenRig home under /tmp", list({ ":minimal": "read", "~/.nvm": "read" }), { openrigHome: "/tmp/rig-home" },
      { unreadable: [{ what: "the OpenRig home", path: "/tmp/rig-home" }], network: "on" }],
    [":slash_tmp with the OpenRig home under /tmp", list({ ":slash_tmp": "read", "~/.nvm": "read" }), { openrigHome: "/tmp/rig-home" }, null],
    ["an unknown install folder", list({ "~/.openrig": "read" }), { rigInstall: undefined, node: undefined }, null],
    ["workspace-write with network on", validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never", network_access: true }), {}, null],
    ["workspace-write with network off", validateCodexMemberPermissions({ sandbox: "workspace-write", approval: "never" }), {}, { unreadable: [], network: "off" }],
    ["read-only, which never has network", reader, {}, { unreadable: [], network: "read-only" }],
  ])("%s", (_case, permissions, over, expected) => {
    expect(codexRigReach(permissions, { ...paths, ...over })).toEqual(expected);
  });

  it("names only what's missing, with the fix, and says the launch continues", () => {
    const breaks = "can't read or close its queued tasks, ask a question or send a message through rig; messages typed into its terminal still arrive.";
    expect(codexRigReachWarning("dev.impl", { unreadable: [HOME, INSTALL], network: "off" }, "linux")).toBe(
      "dev.impl: this seat's codex_permissions don't let it read the OpenRig home (/home/u/.openrig) or the rig install"
      + " (/home/u/.nvm/versions/node/v22/lib/node_modules/@openrig/cli), and network is off. Inside its sandbox the agent"
      + ` can't run rig or reach the OpenRig daemon, so it ${breaks} The launch continues`
      + " with the permissions as written. To fix it: add those paths with read access and turn network on"
      + " (network_access: true), then run rig whoami inside the seat.");
    expect(codexRigReachWarning("dev.impl", { unreadable: [HOME, INSTALL], network: "on", unverified: [NODE] }, "linux")).toBe(
      "dev.impl: this seat's codex_permissions don't let it read the OpenRig home (/home/u/.openrig) or the rig install"
      + " (/home/u/.nvm/versions/node/v22/lib/node_modules/@openrig/cli)."
      + ` Inside its sandbox the agent can't run rig, so it ${breaks} The launch`
      + " continues with the permissions as written. To fix it: add those paths with read access, then run rig whoami"
      + " inside the seat. The permissions don't show that the seat can read node (/home/u/.nvm/versions/node/v22/bin), the"
      + " one this daemon runs on. In the seat, rig runs on the first node on the seat's PATH, which may be another one; if"
      + " it's this one, the seat needs to read it too."
      + " Run rig whoami inside the seat to check; do not change a working policy just for this advisory.");
    expect(codexRigReachWarning("dev.review", { unreadable: [], network: "read-only" }, "linux")).toBe(
      "dev.review: this seat's codex_permissions use the read-only sandbox, where network is always off. The rig command"
      + ` talks to the OpenRig daemon over 127.0.0.1, which a Codex sandbox with network off can't reach, so the agent ${breaks}`
      + " The launch continues with the permissions as written. To fix it: use sandbox:"
      + " workspace-write with network_access: true, or keep it read-only with a filesystem list of \":root\": read and"
      + " network_access: true, then run rig whoami inside the seat.");
  });

  it("says may, not can't, for network off where it wasn't measured (macOS)", () => {
    const breaks = "can't read or close its queued tasks, ask a question or send a message through rig; messages typed into its terminal still arrive.";
    expect(codexRigReachWarning("dev.impl", { unreadable: [], network: "off" }, "darwin")).toBe(
      "dev.impl: network is off in this seat's codex_permissions. The rig command talks to the OpenRig daemon over 127.0.0.1, which a"
      + ` Codex sandbox with network off may not reach (seen on Linux). If it doesn't, the agent ${breaks}`
      + " The launch continues with the permissions as written. To fix it: turn network on (network_access: true),"
      + " then run rig whoami inside the seat.");
    expect(codexRigReachWarning("dev.impl", { unreadable: [HOME], network: "off" }, "darwin")).toContain(
      `Inside its sandbox the agent can't run rig, and with network off it may not reach the OpenRig daemon either, so it ${breaks}`);
  });

  it("tells the setter too, and records the permissions as given", async () => {
    const f = fixture();
    const narrowed = await f.service.setPermissions(set(lease));
    expect(narrowed).toMatchObject({ ok: true, to: lease, advisories: [expect.stringMatching(/^dev\.a: network is off in this seat's codex_permissions\. .* The launch continues with the permissions as written\./)] });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(lease);
    const reaching = await f.service.setPermissions(set({ ...lease, network_access: true }));
    expect(reaching).toMatchObject({ ok: true });
    expect(reaching).not.toHaveProperty("advisories");
  });

  it("keeps a saved selection successful if the advisory's environment metadata cannot be read", async () => {
    const f = fixture();
    vi.spyOn(f.rigRepo, "getEffectiveSeatEnv").mockImplementation(() => { throw new Error("metadata unavailable"); });
    const result = await f.service.setPermissions(set(lease));
    expect(result).toMatchObject({ ok: true, to: lease, advisories: [expect.stringContaining("could not be checked")] });
    expect(readCodexMemberPermissions(f.db, f.a.id)).toEqual(lease);
    expect(events(f.db, "node.codex_permissions_changed")).toHaveLength(1);
  });
});

describe("a Codex seat's current profile", () => {
  it("records a profile with what the setter saw in the seat's config home, and inherit clears it", async () => {
    const observe = vi.fn(async () => observation());
    const f = fixture(observe);
    const result = await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Use the lease profile" });
    expect(result).toMatchObject({ ok: true, changed: true, from: null, to: "lease", observation: { file: "present", load: "ok" } });
    expect(observe).toHaveBeenCalledWith("lease", "/same/project", f.a.id);
    expect(f.rigRepo.getRig(f.rig.id)!.nodes.find(n => n.id === f.a.id)!.codexConfigProfile).toBe("lease");
    expect(events(f.db, "node.codex_profile_changed")[0]).toMatchObject({ from: null, to: "lease", observation: { sha256: "a".repeat(64) } });
    // Profile and approval are separate: the profile doesn't touch the envelope or mode.
    expect(new NativePermissionStore(f.db).read(f.a.id)).toBeNull();
    expect(readCodexMemberPermissions(f.db, f.a.id)).toBeUndefined();
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "inherit", actor: "operator@codex-team", reason: "Clear" }))
      .toMatchObject({ ok: true, changed: true, from: "lease", to: null });
    expect(f.db.prepare("SELECT codex_config_profile p FROM nodes WHERE id = ?").get(f.a.id)).toEqual({ p: null });
  });

  it("reports an absent or changed file without refusing, and an unestablished home as unverified", async () => {
    const observe = vi.fn(async () => observation({ file: "absent", sha256: undefined, detail: "absent; base config applies" }));
    const f = fixture(observe);
    const reset = { seatRef: "dev-a@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Check again" };
    expect(await f.service.setPermissions(reset)).toMatchObject({ ok: true, observation: { file: "absent" } });
    observe.mockResolvedValueOnce(observation());
    expect(await f.service.setPermissions(reset)).toMatchObject({ ok: true, changed: false, observation: { file: "present", changedSinceRecorded: true } });
    observe.mockResolvedValueOnce(observation());
    expect(await f.service.setPermissions(reset)).toMatchObject({ ok: true, observation: { file: "present" } });
    expect(JSON.stringify(events(f.db, "node.codex_profile_changed").at(-1))).not.toContain("changedSinceRecorded");
    observe.mockResolvedValueOnce(observation({ vantage: "unestablished", home: null, file: "unverified", sha256: undefined, load: "not_run" }));
    expect(await f.service.setPermissions(reset)).toMatchObject({ ok: true, observation: { vantage: "unestablished", file: "unverified" } });
  });

  it("refuses a profile that fails to load and keeps the previous one", async () => {
    const observe = vi.fn(async () => observation());
    const f = fixture(observe);
    await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Use it" });
    observe.mockResolvedValueOnce(observation({ load: "failed", detail: "Codex profile 'broken' failed to load: invalid TOML\n  Fix: check the TOML" }));
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "broken", actor: "operator@codex-team", reason: "Try it" }))
      .toMatchObject({ ok: false, message: expect.stringMatching(/failed to load.*Fix/s) });
    expect(f.db.prepare("SELECT codex_config_profile p FROM nodes WHERE id = ?").get(f.a.id)).toEqual({ p: "lease" });
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "../escape", actor: "operator@codex-team", reason: "Bad" }))
      .toMatchObject({ ok: false });
  });
});

describe("both writers: the spec at creation, the setter afterwards, every launch reading the seat's record", () => {
  const authored = (profile: string | undefined, permissions?: CodexMemberPermissions) => ({ version: "0.2", name: "authored", pods: [{ id: "dev", label: "Dev", members: [
    { id: "impl", agent_ref: "local:impl.agent.yaml", profile: "default", runtime: "codex", cwd: "/same/project", codex_config_profile: profile,
      ...(permissions ? { codex_permissions: permissions } : {}) },
  ], edges: [] }], edges: [] });
  const materialize = async (db: Database.Database, raw: unknown) => {
    const setup = createTestApp(db, { podInstantiatorFsOps: {
      readFile: () => 'name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []', exists: () => true,
    } });
    const result = await setup.podInstantiator.materializeStructured(raw as never, "/project");
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("materialize failed");
    return { setup, node: setup.rigRepo.getRig(result.result.rigId)!.nodes[0]!, rigId: result.result.rigId };
  };

  it("launches a changed spec's profile, then the setter's, and exports the current record", async () => {
    const f = fixture(async () => observation());
    expect(RigSpecSchema.validate(authored("spec-profile", lease)).valid).toBe(true);
    const { setup, node, rigId } = await materialize(f.db, authored("spec-profile", lease));
    expect(node.codexConfigProfile).toBe("spec-profile");
    expect(readCodexMemberPermissions(f.db, node.id)).toEqual(lease);
    const instantiator = setup.podInstantiator as unknown as { liveCodexProfile(nodeId: string, authored?: string): string | undefined };
    expect(instantiator.liveCodexProfile(node.id, "spec-profile")).toBe("spec-profile");

    const service = new SeatLifecycleService({ db: f.db, rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, eventBus: setup.eventBus,
      tmuxAdapter: {} as TmuxAdapter, runtimeAdapters: { codex: { runtime: "codex", observeProfile: async () => observation() } as unknown as RuntimeAdapter } });
    const seat = "dev-impl@authored";
    setup.sessionRegistry.registerSession(node.id, seat);
    expect(await service.setPermissions({ seatRef: seat, codexProfile: "seat-profile", actor: "operator@authored", reason: "Retained update" })).toMatchObject({ ok: true });
    // The same launch read, now the setter's value; a cleared profile stays cleared rather than falling back to the spec.
    expect(instantiator.liveCodexProfile(node.id, "spec-profile")).toBe("seat-profile");
    f.db.prepare("UPDATE nodes SET codex_config_profile = NULL WHERE id = ?").run(node.id);
    expect(instantiator.liveCodexProfile(node.id, "spec-profile")).toBeUndefined();
    f.db.prepare("UPDATE nodes SET codex_config_profile = 'seat-profile' WHERE id = ?").run(node.id);

    await service.setPermissions({ seatRef: seat, codexPermissions: reader, actor: "operator@authored", reason: "Read only" });
    const exported = new RigSpecExporter({ rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, podRepo: new PodRepository(f.db) }).exportRig(rigId);
    const member = RigSpecSchema.normalize(RigSpecCodec.parse(RigSpecCodec.serialize(exported as import("../src/domain/types.js").RigSpec))).pods[0]!.members[0]!;
    expect(member.codexPermissions).toEqual(reader);
    expect(member.codexConfigProfile).toBe("seat-profile");
    const wrongRuntime = structuredClone(authored("p", lease)); wrongRuntime.pods[0]!.members[0]!.runtime = "claude-code";
    expect(RigSpecSchema.validate(wrongRuntime).errors.join(" ")).toContain("codex_permissions");
  });

  it("materializes and exports the filesystem choice with a named profile", async () => {
    const f = fixture();
    const policy: CodexMemberPermissions = { approval: "never", filesystem: { ":minimal": "read", "/lease/a": "write", "/lease/a/private": "deny" }, network_access: false };
    const raw = authored("model-only", policy);
    expect(RigSpecSchema.validate(raw).valid).toBe(true);
    const { setup, node, rigId } = await materialize(f.db, raw);
    expect(readCodexMemberPermissions(f.db, node.id)).toEqual(policy);
    const exported = new RigSpecExporter({ rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, podRepo: new PodRepository(f.db) }).exportRig(rigId);
    const decoded = RigSpecSchema.normalize(RigSpecCodec.parse(RigSpecCodec.serialize(exported as import("../src/domain/types.js").RigSpec)));
    expect(decoded.pods[0]!.members[0]!.codexPermissions).toEqual(policy);
    expect(decoded.pods[0]!.members[0]!.codexConfigProfile).toBe("model-only");
    setup.sessionRegistry.registerSession(node.id, "dev-impl@authored");
    const service = new SeatLifecycleService({ db: f.db, rigRepo: setup.rigRepo, sessionRegistry: setup.sessionRegistry, eventBus: setup.eventBus,
      tmuxAdapter: {} as TmuxAdapter });
    expect(await service.setPermissions({ seatRef: "dev-impl@authored", codexProfile: "other-model", actor: "operator@authored", reason: "Model selection" }))
      .toMatchObject({ ok: true });
    expect(await service.setPermissions({ seatRef: "dev-impl@authored", codexPermissions: policy, actor: "operator@authored", reason: "Keep policy" }))
      .toMatchObject({ ok: true });
    expect(readCodexMemberPermissions(f.db, node.id)).toEqual(policy);
  });

  it("restores with the seat's current profile, so an older snapshot can't bring back a replaced one", async () => {
    const f = fixture();
    const setup = createTestApp(f.db);
    const orchestrator = setup.restoreOrchestrator as unknown as { liveCodexProfile(rigId: string, node: { logicalId: string; codexConfigProfile?: string | null }): string | null };
    f.db.prepare("UPDATE nodes SET codex_config_profile = 'current' WHERE id = ?").run(f.a.id);
    expect(orchestrator.liveCodexProfile(f.rig.id, { logicalId: "dev.a", codexConfigProfile: "from-snapshot" })).toBe("current");
    f.db.prepare("UPDATE nodes SET codex_config_profile = NULL WHERE id = ?").run(f.a.id);
    expect(orchestrator.liveCodexProfile(f.rig.id, { logicalId: "dev.a", codexConfigProfile: "from-snapshot" })).toBeNull();
    expect(orchestrator.liveCodexProfile(f.rig.id, { logicalId: "dev.gone", codexConfigProfile: "from-snapshot" })).toBe("from-snapshot");
  });

  it("refuses to materialize a codex_permissions declaration on a non-Codex node", () => {
    const f = fixture();
    expect(() => f.rigRepo.addNode(f.rig.id, "dev.new", { runtime: "claude-code", codexPermissions: lease })).toThrow(/codex seat/);
    expect(f.db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.new'").get()).toBeUndefined();
  });
});

describe("legacy flat specs carry the envelope too", () => {
  it("validates, normalizes and round-trips a no-pod Codex seat's envelope", () => {
    const f = fixture();
    const raw = { name: "flat", version: "1", nodes: [{ id: "impl", runtime: "codex", cwd: "/same/project", codex_permissions: reader }] };
    expect(LegacyRigSpecSchema.validate(raw).errors).toEqual([]);
    expect(LegacyRigSpecSchema.normalize(raw).nodes[0]!.codexPermissions).toEqual(reader);
    const wrong = { ...raw, nodes: [{ ...raw.nodes[0], runtime: "claude-code" }] };
    expect(LegacyRigSpecSchema.validate(wrong).errors.join(" ")).toContain("codex_permissions");
    f.db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(lease), f.a.id);
    const exported = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry: new SessionRegistry(f.db) }).exportRig(f.a.rigId);
    const parsed = LegacyRigSpecCodec.parse(LegacyRigSpecCodec.serialize(exported as import("../src/domain/types.js").LegacyRigSpec));
    expect(LegacyRigSpecSchema.normalize(parsed).nodes.find(n => n.codexPermissions)!.codexPermissions).toEqual(lease);
    expect(LegacyRigSpecSchema.validate({ ...raw, nodes: [{ ...raw.nodes[0], codex_config_profile: "model-only",
      codex_permissions: { approval: "never", filesystem: { ":project_roots": "write" } } }] }).errors).toEqual([]);
  });
});

describe("the setter's profile hash is bounded evidence, never a blocker", () => {
  const dir = () => { const d = fs.mkdtempSync(nodePath.join(os.tmpdir(), "codex-profile-")); return d; };

  it("hashes a regular file and reports a missing one", async () => {
    const d = dir(); const file = nodePath.join(d, "lease.config.toml"); fs.writeFileSync(file, 'sandbox_mode = "read-only"\n');
    expect(await readProfileFingerprint(file)).toMatchObject({ state: "present", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await readProfileFingerprint(nodePath.join(d, "missing.config.toml"))).toEqual({ state: "absent" });
    expect(await readProfileFingerprint(file, 4)).toMatchObject({ state: "unreadable", reason: expect.stringContaining("larger") });
  });

  it.skipIf(process.platform === "win32")("doesn't wait on a FIFO or read a directory", async () => {
    const d = dir(); const fifo = nodePath.join(d, "fifo.config.toml"); execFileSync("mkfifo", [fifo]);
    const started = Date.now();
    expect(await readProfileFingerprint(fifo)).toEqual({ state: "unreadable", reason: "not a regular file" });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await readProfileFingerprint(d)).toEqual({ state: "unreadable", reason: "not a regular file" });
  }, 10_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports a read error as a reason", async () => {
    const d = dir(); const file = nodePath.join(d, "locked.config.toml"); fs.writeFileSync(file, "x = 1\n"); fs.chmodSync(file, 0o000);
    try { expect(await readProfileFingerprint(file)).toMatchObject({ state: "unreadable", reason: "EACCES" }); }
    finally { fs.chmodSync(file, 0o600); }
  });

  it("keeps a loading profile accepted when its bytes can't be read, and reports a check that couldn't run", async () => {
    // observeProfile reads no adapter filesystem: the profile check runs through its two injected seams.
    const tmux = {} as TmuxAdapter, fsOps = {} as CodexAdapterFsOps;
    const unread = new CodexRuntimeAdapter({ tmux, fsOps, codexHome: "/codex-home", profileFingerprint: async () => ({ state: "unreadable", reason: "not a regular file" }),
      verifyProfilePreflight: async profile => ({ ok: true, profile }) });
    expect(await unread.observeProfile("lease", "/same", "node-a")).toMatchObject({ file: "unreadable", load: "ok", detail: expect.stringContaining("not a regular file") });
    const broken = new CodexRuntimeAdapter({ tmux, fsOps, codexHome: "/codex-home", profileFingerprint: async () => { throw new Error("EIO"); },
      verifyProfilePreflight: async () => { throw new Error("spawn failed"); } });
    expect(await broken.observeProfile("lease", "/same", "node-a")).toMatchObject({ file: "unreadable", load: "not_run" });
  });

  it("checks and hashes the profile in the home this seat's launches use: its own CODEX_HOME, else the daemon's", async () => {
    // The profile loads in seat a's own home and fails in the daemon's. Seat b declares no home, so its launches use the daemon's.
    const checked: Array<string | undefined> = [], hashed: string[] = [];
    let f!: ReturnType<typeof fixture>;
    const adapter = new CodexRuntimeAdapter({ tmux: {} as TmuxAdapter, fsOps: {} as CodexAdapterFsOps, codexHome: "/daemon-home",
      seatHome: (nodeId) => nodeId === f.a.id ? "/seat-home" : undefined,
      profileFingerprint: async (file) => { hashed.push(file); return { state: "present", sha256: "b".repeat(64) }; },
      verifyProfilePreflight: async (profile, _cwd, home) => {
        checked.push(home);
        return home === "/seat-home" ? { ok: true, profile } : { ok: false, profile, error: `Codex profile '${profile}' failed to load from /daemon-home.` };
      } });
    f = fixture((profile, cwd, nodeId) => adapter.observeProfile(profile, cwd, nodeId));
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Own home" }))
      .toMatchObject({ ok: true, to: "lease", observation: { home: "/seat-home", load: "ok", sha256: "b".repeat(64) } });
    expect(hashed).toEqual(["/seat-home/lease.config.toml"]);
    expect(checked).toEqual(["/seat-home"]);
    expect(await f.service.setPermissions({ seatRef: "dev-b@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Daemon home" }))
      .toMatchObject({ ok: false, code: "permission_selection_refused", message: expect.stringContaining("/daemon-home") });
    expect(hashed.at(-1)).toBe("/daemon-home/lease.config.toml");
    expect(checked.at(-1)).toBeUndefined();
  });

  it("answers the route instead of failing when the check itself throws", async () => {
    const f = fixture(async () => { throw new Error("EISDIR"); }), app = new Hono();
    app.use("*", async (c, next) => {
      for (const [key, value] of Object.entries({ rigRepo: f.rigRepo, eventBus: f.eventBus, sessionRegistry: new SessionRegistry(f.db), tmuxAdapter: {},
        runtimeAdapters: { codex: { runtime: "codex", observeProfile: async () => { throw new Error("EISDIR"); } } } })) c.set(key as never, value as never);
      await next();
    });
    app.route("/api/seat", seatRoutes);
    expect(await f.service.setPermissions({ seatRef: "dev-a@codex-team", codexProfile: "lease", actor: "operator@codex-team", reason: "Check" }))
      .toMatchObject({ ok: true, observation: { load: "not_run", detail: expect.stringContaining("EISDIR") } });
    const response = await app.request("/api/seat/set-permissions/dev-a%40codex-team", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-session": "actual@codex-team" }, body: JSON.stringify({ codexProfile: "lease", reason: "Check" }) });
    expect(response.status).toBe(200);
  });
});

function fixtureLess(f: ReturnType<typeof fixture>): SeatLifecycleService {
  return new SeatLifecycleService({ db: f.db, rigRepo: f.rigRepo, sessionRegistry: new SessionRegistry(f.db), eventBus: f.eventBus, tmuxAdapter: {} as TmuxAdapter });
}

describe("withSeatGitDirs: a filesystem envelope's git dirs, as a plain launch's add-dirs (#2000)", () => {
  const envelope = (filesystem: Record<string, "read" | "write" | "deny">) => ({ approval: "never" as const, filesystem, network_access: false });
  const dirs = ["/repo/.git", "/common/repo.git"];

  it("adds a write rule for each git dir when the envelope lets the seat write its folder", () => {
    for (const rules of [{ ":workspace_roots": "write" as const }, { ":project_roots": "write" as const }, { "/repo": "write" as const },
      { "/": "write" as const }, { "~/work": "write" as const }]) {
      const cwd = Object.hasOwn(rules, "~/work") ? "/home/me/work/repo" : "/repo";
      const out = withSeatGitDirs(envelope(rules), dirs, cwd, "/home/me");
      expect(out).toEqual(envelope({ ...rules, "/repo/.git": "write", "/common/repo.git": "write" }));
    }
  });

  it("leaves a read-only, denied or unrelated envelope, a legacy envelope and an authored git-dir rule as they were", () => {
    for (const rules of [{ ":workspace_roots": "read" as const }, { "/": "write" as const, "/repo": "deny" as const }, { "/elsewhere": "write" as const },
      { ":minimal": "read" as const }, { "/repo": "write" as const, "/repo/.git": "read" as const, "/common/repo.git": "deny" as const }]) {
      const authored = envelope(rules);
      expect(withSeatGitDirs(authored, dirs, "/repo", "/home/me")).toBe(authored);
    }
    const legacy = { sandbox: "workspace-write" as const, approval: "never" as const, network_access: true };
    expect(withSeatGitDirs(legacy as never, dirs, "/repo")).toBe(legacy);
    const partial = withSeatGitDirs(envelope({ "/repo": "write", "/repo/.git": "read" }), dirs, "/repo", "/home/me");
    expect(partial).toEqual(envelope({ "/repo": "write", "/repo/.git": "read", "/common/repo.git": "write" }));
  });

  // #4031 review X-F1: Codex resolves equally specific entries with write above read, so a write beside the person's own
  // read rule, written another way, would turn their read into write.
  it("treats another spelling of the same git dir (~/…, a trailing slash) as already named", () => {
    for (const [rules, cwd] of [
      [{ "~/work/repo": "write", "~/work/repo/.git": "read" }, "/home/me/work/repo"],
      [{ "/repo": "write", "/repo/.git/": "read" }, "/repo"],
      [{ "/repo/": "write", "/repo/./.git": "deny" }, "/repo"],
    ] as const) {
      const authored = envelope({ ...rules });
      expect(withSeatGitDirs(authored, [`${cwd}/.git`], cwd, "/home/me")).toBe(authored);
    }
  });
});

describe("runningSeatPermissions: the envelope a running Codex was launched with (#4031 review X-F2)", () => {
  const envelope = (filesystem: Record<string, "read" | "write" | "deny">, network_access = false) => ({ approval: "never" as const, filesystem, network_access });
  const authored = envelope({ ":workspace_roots": "write", ":minimal": "read" });
  const config = (permissions: ReturnType<typeof envelope>) => codexFilesystemOverrides(permissions)[1]!;

  it("reads back the authored envelope, alone or with only added write rules, exactly as it ran", () => {
    expect(runningSeatPermissions(authored, config(authored))).toEqual(authored);
    const withGit = envelope({ ":workspace_roots": "write", ":minimal": "read", "/repo/.git": "write", "/common/repo.git": "write" });
    const carried = runningSeatPermissions(authored, config(withGit));
    expect(carried).toEqual(withGit);
    expect(config(carried!)).toBe(config(withGit));
  });

  // Accepted limit 1: a removed authored write rule whose own path looks like git metadata is still carried.
  it("still carries a removed authored write rule whose path looks like git metadata (an accepted limit)", () => {
    const launched = envelope({ ":workspace_roots": "write", ":minimal": "read", "/other/repo.git": "write" });
    expect(runningSeatPermissions(authored, config(launched), [])).toEqual(launched);
  });

  it("carries git-dir write rules by the resolver's current answer or by their git-metadata path, so a failed resolver keeps them", () => {
    const linked = envelope({ ":workspace_roots": "write", ":minimal": "read", "/repo/.git/worktrees/side": "write", "/repo/.git": "write" });
    expect(runningSeatPermissions(authored, config(linked), [])).toEqual(linked);
    const named = envelope({ ":workspace_roots": "write", ":minimal": "read", "/outside/repo-metadata": "write" });
    expect(runningSeatPermissions(authored, config(named), ["/outside/repo-metadata"])).toEqual(named);
    expect(runningSeatPermissions(authored, config(named), [])).toBeUndefined();
  });

  it("is undefined when the saved choice changed since launch, an added rule isn't write, or the override can't be read", () => {
    expect(runningSeatPermissions(authored, config(envelope({ ":workspace_roots": "read", ":minimal": "read" })))).toBeUndefined();
    expect(runningSeatPermissions(authored, config(envelope({ ":workspace_roots": "write", ":minimal": "read", "/secret": "deny" })))).toBeUndefined();
    expect(runningSeatPermissions(authored, config(envelope({ ":workspace_roots": "write", ":minimal": "read" }, true)))).toBeUndefined();
    expect(runningSeatPermissions(authored, "permissions={not toml")).toBeUndefined();
    // #4031 round 3: a write grant removed from the saved envelope since launch isn't a git-dir rule, so it isn't carried.
    expect(runningSeatPermissions(authored, config(envelope({ ":workspace_roots": "write", ":minimal": "read", "/scratch": "write" })), ["/repo/.git"])).toBeUndefined();
    expect(runningSeatPermissions(authored, 'permissions={"other"={filesystem={}}}')).toBeUndefined();
  });
});
