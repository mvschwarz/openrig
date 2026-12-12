import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator, RigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { RigSpecPreflight } from "../src/domain/rigspec-preflight.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { claudePostureFlag } from "../src/adapters/yolo-mode.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { RigSpec, LegacyRigSpec } from "../src/domain/types.js";

const ROOT = "/project/new-team";
const dbs: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });
function fixture() {
  const db = createFullTestDb(); dbs.push(db);
  const rigRepo = new RigRepository(db), podRepo = new PodRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
  const tmux = { createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
    sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })), hasSession: vi.fn(async () => true),
    listSessions: vi.fn(async () => []), listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: ROOT, width: 80, height: 24, active: true }]),
    getPanePid: vi.fn(async () => 4242), getPaneCommand: vi.fn(async () => "claude") } as unknown as TmuxAdapter;
  const adapter = (runtime: string) => ({ runtime, listInstalled: vi.fn(async () => []), project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })), checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })) }) as unknown as RuntimeAdapter;
  const adapters = { "claude-code": adapter("claude-code"), codex: adapter("codex"), "omp-tui": adapter("omp-tui") };
  const nodeLauncher = new NodeLauncher({ db, rigRepo, sessionRegistry: registry, eventBus, tmuxAdapter: tmux });
  const startup = new StartupOrchestrator({ db, sessionRegistry: registry, eventBus, tmuxAdapter: tmux, sleep: async () => {},
    listProcesses: async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "claude", command: "claude", argv: ["claude"], startedAt: "Sat Jan  1 12:00:00 2000" }] });
  const files: Record<string, string> = { [ROOT + "/agent/agent.yaml"]: 'name: worker\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []' };
  const fsOps = { readFile: (p: string) => { if (p in files) return files[p]!; throw new Error("missing " + p); }, exists: (p: string) => p in files };
  const inst = new PodRigInstantiator({ db, rigRepo, podRepo, sessionRegistry: registry, eventBus, nodeLauncher,
    startupOrchestrator: startup, fsOps, adapters, tmuxAdapter: tmux });
  const legacy = new RigInstantiator({ db, rigRepo, sessionRegistry: registry, eventBus, nodeLauncher, tmuxAdapter: tmux,
    preflight: new RigSpecPreflight({ rigRepo, tmuxAdapter: tmux, exec: async () => "", cmuxExec: async () => "" }) });
  return { db, rigRepo, inst, legacy, store: new NativePermissionStore(db), adapters, files, tmux };
}
function spec(name = "new-team"): RigSpec {
  return { version: "0.2", name, pods: [{ id: "dev", label: "Dev", members: [
    { id: "worker", agentRef: "local:agent", profile: "default", runtime: "claude-code", cwd: "." },
    { id: "review", agentRef: "local:agent", profile: "default", runtime: "codex", cwd: "." },
  ], edges: [] }], edges: [] };
}

describe("native Auto for new Claude teams", () => {
  for (const door of ["instantiate", "materialize"] as const) {
    it(`${door}: an unavailable new-default read reports and preserves an unread Manual choice and siblings`, async () => {
      const f = fixture(); const original = NativePermissionStore.prototype.read;
      let failed = false;
      vi.spyOn(NativePermissionStore.prototype, "read").mockImplementation(function (nodeId) {
        if (!failed && (f.db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(nodeId) as { logical_id: string }).logical_id === "dev.worker") { failed = true; throw new Error("selection storage unavailable"); }
        return original.call(this, nodeId);
      });
      const s = spec(); s.pods[0]!.members.push({ ...s.pods[0]!.members[0]!, id: "sibling" });
      const result = await f.inst[door](RigSpecCodec.serialize(s), ROOT, { recordCreated: (rigId, nodeId) => {
        if (nodeId && f.rigRepo.getRig(rigId)!.nodes.find(n => n.id === nodeId)?.logicalId === "dev.worker")
          f.store.write(nodeId, { runtime: "claude-code", mode: "manual" }, "person", "Prefer Manual");
      } });
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      expect(result.result.warnings?.join(" ")).toMatch(/Auto default.*unavailable/i);
      const nodes = f.rigRepo.getRig(result.result.rigId)!.nodes;
      expect(nodes).toHaveLength(3);
      expect(f.store.read(nodes.find(n => n.logicalId === "dev.worker")!.id)).toMatchObject({ mode: "manual", actor: "person" });
      expect(f.store.read(nodes.find(n => n.logicalId === "dev.sibling")!.id)).toMatchObject({ mode: "auto" });
      expect(result.result.nodes.every(n => n.status !== "failed")).toBe(true);
    });
    it(`${door}: a failed automatic write reports without rolling back topology`, async () => {
      const f = fixture(); const original = NativePermissionStore.prototype.write;
      vi.spyOn(NativePermissionStore.prototype, "write").mockImplementation(function (nodeId, selection, actor, reason) {
        if (selection?.mode === "auto") throw new Error("default write unavailable");
        return original.call(this, nodeId, selection, actor, reason);
      });
      const result = await f.inst[door](RigSpecCodec.serialize(spec()), ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      expect(result.result.warnings?.join(" ")).toMatch(/Auto default.*unavailable/i);
      expect(f.rigRepo.getRig(result.result.rigId)!.nodes).toHaveLength(2);
    });
  }
  it("legacy creation keeps topology and reports an unavailable new-default read", async () => {
    const f = fixture(); vi.mocked(f.tmux.hasSession).mockResolvedValue(false);
    vi.spyOn(NativePermissionStore.prototype, "read").mockImplementationOnce(() => { throw new Error("selection storage unavailable"); });
    const s: LegacyRigSpec = { schemaVersion: 1, name: "legacy", version: "1.0.0", nodes: [
      { id: "worker", runtime: "claude-code", role: "worker", cwd: "/" }, { id: "review", runtime: "codex", role: "reviewer", cwd: "/" },
    ], edges: [] };
    const result = await f.legacy.instantiate(s);
    expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
    expect(result.result.warnings?.join(" ")).toMatch(/Auto default.*unavailable/i);
    expect(f.rigRepo.getRig(result.result.rigId)!.nodes).toHaveLength(2);
  });
  for (const door of ["instantiate", "materialize"] as const) {
    it(`${door}: records Auto once and keeps the Codex team workspace default`, async () => {
      const f = fixture(); const result = await f.inst[door](RigSpecCodec.serialize(spec()), ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      const nodes = f.rigRepo.getRig(result.result.rigId)!.nodes;
      const claude = nodes.find(n => n.logicalId === "dev.worker")!, codex = nodes.find(n => n.logicalId === "dev.review")!;
      expect(f.store.read(claude.id)).toMatchObject({ runtime: "claude-code", mode: "auto", actor: "openrig", reason: "Native Auto default for a new Claude team." });
      const plan = new NativePermissionStore(f.db).launchOverride(claude.id, "claude-code");
      expect(plan).toMatchObject({ permissionMode: "auto", kernelAuthority: false, teamPermissionDefault: false });
      expect(claudePostureFlag({}, plan.launchPosture, plan.permissionMode)).toBe("--permission-mode auto");
      expect(f.store.read(codex.id)).toBeNull();
      expect(f.store.launchOverride(codex.id, "codex")).toMatchObject({ teamPermissionDefault: true });
      if (door === "instantiate") expect(f.adapters["claude-code"].launchHarness).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "auto" }), expect.anything());
      f.store.write(claude.id, { runtime: "claude-code", mode: "manual" }, "person", "Prefer Manual");
      expect(new NativePermissionStore(f.db).launchOverride(claude.id, "claude-code").permissionMode).toBe("manual");
    });
    for (const policy of ["none", "builtin:locked", "builtin:auto"]) it(`${door}: keeps declared rig policy ${policy}`, async () => {
      const f = fixture(); const s = spec(); s.permissionPolicy = policy;
      const result = await f.inst[door](RigSpecCodec.serialize(s), ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      for (const node of f.rigRepo.getRig(result.result.rigId)!.nodes) expect(f.store.read(node.id)).toBeNull();
    });
    it(`${door}: keeps a stored Manual selection without declared rules`, async () => {
      const f = fixture(); const s = spec();
      const result = await f.inst[door](RigSpecCodec.serialize(s), ROOT, { recordCreated: (_rig, node) => {
        if (node && f.rigRepo.getRig(_rig)!.nodes.find(n => n.id === node)?.runtime === "claude-code") f.store.write(node, { runtime: "claude-code", mode: "manual" }, "person", "existing selection");
      } });
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      const node = f.rigRepo.getRig(result.result.rigId)!.nodes.find(n => n.runtime === "claude-code")!;
      expect(f.store.read(node.id)).toMatchObject({ mode: "manual", actor: "person" });
      expect(f.store.launchOverride(node.id, "claude-code").permissionMode).toBe("manual");
    });
    it(`${door}: keeps custom member policy and independently declared native rules`, async () => {
      const f = fixture(); f.files[ROOT + "/policy.md"] = "---\nsource: custom\nname: custom-choice\nsurface: flag\nlaunch_posture: floor\npolicy_schema_version: 1\ndescription: explicit custom choice\n---\nCustom policy.\n";
      const s = spec(); const member = s.pods[0]!.members[0]!; member.permissionPolicy = "policy.md";
      s.pods[0]!.members.push({ ...member, id: "rules", permissionPolicy: undefined, claudePermissions: { allow: ["Read"], deny: [] } });
      const result = await f.inst[door](RigSpecCodec.serialize(s), ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      for (const n of f.rigRepo.getRig(result.result.rigId)!.nodes) expect(f.store.read(n.id)).toBeNull();
      const custom = f.rigRepo.getRig(result.result.rigId)!.nodes.find(n => n.logicalId === "dev.worker")!;
      expect(f.store.resolve(custom.id, "claude-code")).toMatchObject({ source: "member_spec", launchPosture: "floor" });
    });
    it(`${door}: keeps the kernel default`, async () => {
      const f = fixture(); const result = await f.inst[door](RigSpecCodec.serialize(spec("kernel")), ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
      const node = f.rigRepo.getRig(result.result.rigId)!.nodes.find(n => n.runtime === "claude-code")!;
      expect(f.store.read(node.id)).toBeNull();
      expect(f.store.launchOverride(node.id, "claude-code")).toMatchObject({ kernelAuthority: true, teamPermissionDefault: false });
    });
  }
  it("materializing seats into an existing team keeps its existing default and selections", async () => {
    const f = fixture(); const rig = f.rigRepo.createRig("existing");
    const existing = f.rigRepo.addNode(rig.id, "original", { runtime: "claude-code", cwd: ROOT });
    f.store.write(existing.id, { runtime: "claude-code", mode: "manual" }, "person", "existing choice");
    const result = await f.inst.materialize(RigSpecCodec.serialize(spec()), ROOT, { targetRigId: rig.id });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    for (const n of f.rigRepo.getRig(rig.id)!.nodes.filter(n => n.id !== existing.id)) expect(f.store.read(n.id)).toBeNull();
    expect(f.store.read(existing.id)).toMatchObject({ mode: "manual", actor: "person" });
  });
  it("the legacy creation door records the same Claude choice without changing Codex", async () => {
    const f = fixture(); vi.mocked(f.tmux.hasSession).mockResolvedValue(false); const s: LegacyRigSpec = { schemaVersion: 1, name: "legacy", version: "1.0.0", nodes: [
      { id: "worker", runtime: "claude-code", role: "worker", cwd: "/" }, { id: "review", runtime: "codex", role: "reviewer", cwd: "/" },
    ], edges: [] };
    const result = await f.legacy.instantiate(s); expect(result.ok, JSON.stringify(result)).toBe(true); if (!result.ok) return;
    for (const n of f.rigRepo.getRig(result.result.rigId)!.nodes) expect(f.store.read(n.id)?.mode ?? null).toBe(n.runtime === "claude-code" ? "auto" : null);
  });
});
