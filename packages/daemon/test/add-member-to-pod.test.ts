import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareSeatLaunchAdditions, recordConversationPrompt, recordForkConversationPrompt, seatLaunchAdditions, systemPromptPendingNote } from "../src/domain/seat-launch-additions.js";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { readClaudeSeatTokenRef } from "../src/domain/claude-seat-token.js";
import { ProviderAccountAssignmentsRepository } from "../src/domain/provider/provider-account-assignments.js";
import { ProviderAccountRefsRepository } from "../src/domain/provider/provider-account-refs.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import type { ExpansionRequest } from "../src/domain/types.js";
import { readSeatOnDemand } from "../src/domain/seat-standby.js";

// OPR.0.3.3.24 Chunk 2 — add_member converge op.
// Focused daemon coverage for PodRigInstantiator.addMemberToPod: the happy path
// (member created into an EXISTING pod + launched), the kept per-member dup
// guard (AC-3), pod/rig not-found honesty, validation, and the load-bearing
// identity-migration-free property (AC-2: a pod-mate is untouched before/after).
describe("PodRigInstantiator.addMemberToPod", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
  });

  afterEach(() => { db.close(); });

  function terminalMember(id: string) {
    return { id, runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" };
  }

  function terminalPodFragment(id = "infra", memberId = "server"): ExpansionRequest["pod"] {
    return {
      id,
      label: "Infrastructure",
      members: [
        { id: memberId, runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" },
      ],
      edges: [],
    };
  }

  // Seed a live rig with one existing pod (infra) holding one member (infra.server).
  async function seedRigWithPod() {
    const rig = setup.rigRepo.createRig("test-rig");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: terminalPodFragment() });
    expect(expanded.ok).toBe(true);
    return rig;
  }

  it("adds a member into an existing pod and launches it", async () => {
    const rig = await seedRigWithPod();

    const result = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "infra",
      terminalMember("server2"),
      ".",
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.podNamespace).toBe("infra");
    expect(result.result.node.logicalId).toBe("infra.server2");
    expect(result.result.node.status).toBe("launched");
    expect(result.result.node.sessionName).toBeTruthy();

    // The new node is in the live rig, under the SAME existing pod.
    const updatedRig = setup.rigRepo.getRig(rig.id)!;
    const newNode = updatedRig.nodes.find((n) => n.logicalId === "infra.server2");
    expect(newNode).toBeDefined();
    expect(newNode!.podId).toBe(result.result.podId);
  });

  it("Launch paths (`materializeStructured`, `launchMaterialized`, `addMemberToPod`) return the pool advisory in their warnings exactly once.", async () => {
    // #3395 C7, the addMemberToPod case: a malformed pool block on the added member is one warning, never an error
    const rig = await seedRigWithPod();
    const advisory = "infra.server2 pool.max: must be at least min (4); pool not used";

    const result = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "infra",
      { ...terminalMember("server2"), pool: { max: 2, min: 4 } },
      ".",
    );

    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    expect(result.result.node.status).toBe("launched");
    expect(result.result.warnings.filter((w) => w.includes(" pool."))).toEqual([advisory]);
    expect(JSON.stringify(result).split(advisory).length - 1).toBe(1);
  });

  function podRowsForRig(rigId: string) {
    return db.prepare("SELECT id, namespace FROM pods WHERE rig_id = ?").all(rigId) as Array<{ id: string; namespace: string }>;
  }

  it.each([[undefined, true], [false, false], [true, true]] as const)("a member added later to an on_demand pod (its own flag: %s) is on_demand: %s", async (own, expected) => {
    const rig = setup.rigRepo.createRig("test-rig");
    const expanded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: { ...terminalPodFragment(), onDemand: true } as ExpansionRequest["pod"] });
    expect(expanded.ok).toBe(true);
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra",
      { ...terminalMember("server2"), ...(own === undefined ? {} : { on_demand: own }) }, ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(readSeatOnDemand(db, result.result.node.nodeId, "infra.server2")).toBe(expected);
  });

  it.each([[undefined, true], [false, false], [true, true]] as const)("a terminal-only rig from its spec: a member added later to its on_demand pod (own flag %s) is on_demand: %s", async (own, expected) => {
    // The rig is brought up from its spec (bootstrap), with only a terminal in its on_demand pod.
    const spec = { version: "0.2", name: "terminal-rig", pods: [{ id: "infra", label: "Infrastructure", on_demand: true,
      members: [{ id: "server", runtime: "terminal", agent_ref: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] }], edges: [] };
    const outcome = await setup.podInstantiator.instantiate(JSON.stringify(spec), ".");
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const rig = setup.rigRepo.listRigs().find((r) => r.name === "terminal-rig")!;
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra",
      { ...terminalMember("server2"), ...(own === undefined ? {} : { on_demand: own }) }, ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(readSeatOnDemand(db, result.result.node.nodeId, "infra.server2")).toBe(expected);
  });

  it("creates the member under the EXISTING pod — no new pod is created", async () => {
    const rig = await seedRigWithPod();
    const podsBefore = podRowsForRig(rig.id);
    expect(podsBefore).toHaveLength(1);
    const existingPodId = podsBefore[0]!.id;

    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Pod count unchanged; the new node's pod_id is the pre-existing pod.
    const podsAfter = podRowsForRig(rig.id);
    expect(podsAfter).toHaveLength(1);
    expect(result.result.podId).toBe(existingPodId);
    const newNode = setup.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.server2");
    expect(newNode!.podId).toBe(existingPodId);

    // Exactly one new node.added event for the added member.
    const added = db.prepare("SELECT payload FROM events WHERE type = 'node.added'").all() as Array<{ payload: string }>;
    const addedLogicalIds = added.map((e) => JSON.parse(e.payload).logicalId);
    expect(addedLogicalIds).toContain("infra.server2");
  });

  it("identity-migration-free: a pod-mate is untouched before/after (AC-2)", async () => {
    const rig = await seedRigWithPod();
    const mateBefore = setup.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.server")!;
    const mateNodeIdBefore = mateBefore.id;
    const matePodIdBefore = mateBefore.podId;
    const mateSessionBefore = setup.sessionRegistry.getSessionsForRig(rig.id).find((s) => s.nodeId === mateNodeIdBefore);

    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const mateAfter = setup.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.server")!;
    // The existing seat's identity is unchanged: same node id, same logical id,
    // same pod. The new node is a DISTINCT fresh node id.
    expect(mateAfter.id).toBe(mateNodeIdBefore);
    expect(mateAfter.logicalId).toBe("infra.server");
    expect(mateAfter.podId).toBe(matePodIdBefore);
    expect(result.result.node.nodeId).not.toBe(mateNodeIdBefore);

    // The pod-mate's session is not re-keyed: same session id + name.
    const mateSessionAfter = setup.sessionRegistry.getSessionsForRig(rig.id).find((s) => s.nodeId === mateNodeIdBefore);
    expect(mateSessionAfter?.id).toBe(mateSessionBefore?.id);
    expect(mateSessionAfter?.sessionName).toBe(mateSessionBefore?.sessionName);
    // (LIVE-RIG QA additionally proves continuity_state + queue routing untouched.)
  });

  it("rejects a duplicate member id in the target pod (AC-3, dup guard KEPT)", async () => {
    const rig = await seedRigWithPod();

    // "server" already exists in pod "infra".
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server"), ".");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("member_conflict");
    expect(result.message).toContain("infra.server");
  });

  it("returns pod_not_found for an unknown pod namespace", async () => {
    const rig = await seedRigWithPod();

    const result = await setup.podInstantiator.addMemberToPod(rig.id, "nope", terminalMember("x"), ".");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pod_not_found");
    // Honest: names the missing namespace and lists the available ones.
    expect(result.message).toContain("nope");
    expect(result.message).toContain("infra");
  });

  it("returns rig_not_found for an unknown rig", async () => {
    const result = await setup.podInstantiator.addMemberToPod("nonexistent", "infra", terminalMember("x"), ".");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_found");
  });

  it("returns validation_failed for a malformed member fragment", async () => {
    const rig = await seedRigWithPod();

    // Missing agent_ref (required by the schema).
    const result = await setup.podInstantiator.addMemberToPod(
      rig.id,
      "infra",
      { id: "broken", runtime: "claude-code", profile: "default", cwd: "/tmp" },
      ".",
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("validation_failed");
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("the new seat is queue-addressable as ${pod}-${member}@${rig} (AC-1 derived session)", async () => {
    const rig = await seedRigWithPod();

    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.node.sessionName).toBe("infra-server2@test-rig");
  });

  // Governance FM2: optional pod-local edges are PRESERVED, never silently dropped.
  function edgeRows(rigId: string) {
    return db.prepare("SELECT source_id, target_id, kind FROM edges WHERE rig_id = ?").all(rigId) as Array<{ source_id: string; target_id: string; kind: string }>;
  }

  it("defaults to no edges when none are declared", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.edges).toEqual([]);
  });

  it("persists a declared pod-local edge from the new member to an existing pod-mate", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".", {
      edges: [{ from: "server2", to: "server", kind: "delegates_to" }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Reported with qualified endpoints.
    expect(result.result.edges).toEqual([{ from: "infra.server2", to: "infra.server", kind: "delegates_to" }]);

    // Persisted as a real graph edge between the two node ids.
    const nodes = setup.rigRepo.getRig(rig.id)!.nodes;
    const newId = nodes.find((n) => n.logicalId === "infra.server2")!.id;
    const mateId = nodes.find((n) => n.logicalId === "infra.server")!.id;
    const rows = edgeRows(rig.id);
    expect(rows).toContainEqual({ source_id: newId, target_id: mateId, kind: "delegates_to" });
  });

  it("rejects a pod-local edge to an unresolvable endpoint (edge_unresolved) and creates no node", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".", {
      edges: [{ from: "server2", to: "ghost", kind: "delegates_to" }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("edge_unresolved");
    expect(result.message).toContain("infra.ghost");

    // Fail-fast: no orphan node, no edge.
    expect(setup.rigRepo.getRig(rig.id)!.nodes.some((n) => n.logicalId === "infra.server2")).toBe(false);
    expect(edgeRows(rig.id)).toHaveLength(0);
  });

  it("rejects a malformed edge (empty kind) with validation_failed", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".", {
      edges: [{ from: "server2", to: "server", kind: "" }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("validation_failed");
    // No orphan node from a rejected declaration.
    expect(setup.rigRepo.getRig(rig.id)!.nodes.some((n) => n.logicalId === "infra.server2")).toBe(false);
  });

  it("rejects an edge kind outside the canonical set (validation_failed, shared VALID_EDGE_KINDS)", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".", {
      edges: [{ from: "server2", to: "server", kind: "nonsense_kind" }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("validation_failed");
    expect(result.errors.join(" ")).toContain("delegates_to");
    expect(edgeRows(rig.id)).toHaveLength(0);
  });

  it("rejects a present-but-non-array edges field with validation_failed (no silent drop)", async () => {
    const rig = await seedRigWithPod();
    const result = await setup.podInstantiator.addMemberToPod(rig.id, "infra", terminalMember("server2"), ".", {
      edges: { from: "server2", to: "server", kind: "delegates_to" } as never,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("validation_failed");
    expect(setup.rigRepo.getRig(rig.id)!.nodes.some((n) => n.logicalId === "infra.server2")).toBe(false);
  });
});

describe("a fork's launch additions through add-member (OPR.0.7.0.9)", () => {
  let db: Database.Database;
  let home: string;
  let saved: string | undefined;
  beforeEach(() => {
    db = createFullTestDb();
    saved = process.env["OPENRIG_HOME"];
    home = mkdtempSync(join(tmpdir(), "add-member-additions-"));
    process.env["OPENRIG_HOME"] = home;
    mkdirSync(join(home, "agent"));
    writeFileSync(join(home, "agent", "agent.yaml"), "name: impl\nversion: \"1.0.0\"\nprofiles:\n  default:\n    uses:\n      skills: []\n");
    writeFileSync(join(home, "prompt.md"), "Source prompt.\n");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
    rmSync(home, { recursive: true, force: true });
  });

  const sourceSeat = () => seatSkillPaths({ rigId: "src", logicalId: "dev.impl", runtime: "claude-code" });
  const claude = (id: string) => ({ id, runtime: "claude-code", agent_ref: "local:agent", profile: "default", cwd: home });
  async function claudeRig() {
    const launchHarness = vi.fn(async () => ({ ok: true as const }));
    const adapter = { runtime: "claude-code", listInstalled: vi.fn(async () => []), launchHarness,
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })), deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })) } as unknown as RuntimeAdapter;
    const app = createTestApp(db, { tmux: mockTmuxAdapter(), adapters: { "claude-code": adapter },
      podInstantiatorFsOps: { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") } });
    const rig = app.rigRepo.createRig("test-rig");
    const pod = { id: "infra", label: "Infra", members: [{ id: "a_b", runtime: "terminal", agentRef: "builtin:terminal", profile: "none", cwd: "/tmp" }], edges: [] };
    expect((await app.rigExpansionService.expand({ rigId: rig.id, pod })).ok).toBe(true);
    return { app, rig, launchHarness };
  }

  it("a fork refused for its target leaves every seat's store, files and record, byte-identical", async () => {
    const { app, rig } = await claudeRig();
    expect(prepareSeatLaunchAdditions(sourceSeat(), { appendSystemPromptFile: join(home, "prompt.md") }).ok).toBe(true);
    writeFileSync(join(home, "own.md"), "The existing seat's own prompt.\n");
    expect(prepareSeatLaunchAdditions(seatSkillPaths({ rigId: rig.id, logicalId: "infra.a_b", runtime: "claude-code" }),
      { appendSystemPromptFile: join(home, "own.md") }).ok).toBe(true);
    const seats = join(home, "state", "seats");
    const snapshot = () => (readdirSync(seats, { recursive: true }) as string[]).sort()
      .map((f) => statSync(join(seats, f)).isFile() ? `${f}=${readFileSync(join(seats, f), "utf8")}` : f);
    const before = snapshot();
    for (const [rigId, pod, id, code] of [[rig.id, "infra", "a/b", "preflight_failed"], [rig.id, "infra", "a_b", "member_conflict"],
      [rig.id, "nope", "x", "pod_not_found"], ["nonexistent", "infra", "x", "rig_not_found"]] as const) {
      const result = await app.podInstantiator.addMemberToPod(rigId, pod, claude(id), home, { launchAdditionsFrom: sourceSeat() });
      expect(result, `${rigId} ${pod}.${id}`).toMatchObject({ ok: false, code });
    }
    expect(snapshot()).toEqual(before);
  });

  it("a Claude seat added to a rig with a Claude account assignment starts on that account", async () => {
    const { app, rig } = await claudeRig();
    const tokenFile = join(home, "sub2.token");
    writeFileSync(tokenFile, "token\n", { mode: 0o600 });
    new ProviderAccountRefsRepository(db).add({ provider: "claude", label: "sub2", tokenFile });
    new ProviderAccountAssignmentsRepository(db).setIntent({ rigId: rig.id, provider: "claude", label: "sub2", reference: tokenFile,
      requestedBy: null, at: new Date().toISOString() });
    const result = await app.podInstantiator.addMemberToPod(rig.id, "infra", claude("builder"), home);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const node = app.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.builder")!;
    expect(readClaudeSeatTokenRef(db, node.id)).toEqual({ label: "sub2", tokenFile });
    // The seat follows the assignment: pointed at another account later, the plan moves it, it doesn't keep it as an override.
    const sub3 = join(home, "sub3.token");
    writeFileSync(sub3, "token\n", { mode: 0o600 });
    new ProviderAccountRefsRepository(db).add({ provider: "claude", label: "sub3", tokenFile: sub3 });
    const svc = new ProviderServiceImpl({ db, listRigs: () => db.prepare("SELECT id FROM rigs ORDER BY id").all() as Array<{ id: string }>,
      env: { HOME: home }, platform: "linux", now: () => "2026-11-21T07:00:00.000Z",
      claudePrecedence: async () => ({ conflicts: [], checked: ["the pane environment"], notChecked: [] }) });
    const planned = await svc.assignmentPlan({ rig: rig.id, provider: "claude", label: "sub3", includeOverrides: false, daemon: "host-a" });
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) return;
    const row = planned.plan.rows.find((r) => r.seat.startsWith("infra-builder@"));
    expect(row?.effect, JSON.stringify(planned.plan.rows)).toBe("change");
    // A member that names its own token keeps it.
    const own = join(home, "own.token");
    writeFileSync(own, "token\n", { mode: 0o600 });
    const named = await app.podInstantiator.addMemberToPod(rig.id, "infra", { ...claude("own"), claude_token: { label: "mine", file: own } }, home);
    expect(named.ok, JSON.stringify(named)).toBe(true);
    const ownNode = app.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.own")!;
    expect(readClaudeSeatTokenRef(db, ownNode.id)).toEqual({ label: "mine", tokenFile: own });
    // A member whose own env: names an absolute config dir keeps that account: no token from the rig, and the plan keeps it.
    const ownHome = join(home, "claude-mine");
    const homed = await app.podInstantiator.addMemberToPod(rig.id, "infra", { ...claude("homed"), env: { CLAUDE_CONFIG_DIR: ownHome } }, home);
    expect(homed.ok, JSON.stringify(homed)).toBe(true);
    const homedNode = app.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "infra.homed")!;
    expect(readClaudeSeatTokenRef(db, homedNode.id)).toBeNull();
    const replanned = await svc.assignmentPlan({ rig: rig.id, provider: "claude", label: "sub3", includeOverrides: false, daemon: "host-a" });
    expect(replanned.ok, JSON.stringify(replanned)).toBe(true);
    if (!replanned.ok) return;
    const homedRow = replanned.plan.rows.find((r) => r.seat.startsWith("infra-homed@"));
    expect(homedRow?.effect, JSON.stringify(replanned.plan.rows)).toBe("kept_override");
  });

  it("Claude seats in a pod added with expand start on the rig's Claude account, and members' own accounts are kept", async () => {
    const { app, rig } = await claudeRig();
    const tokenFile = join(home, "sub2.token");
    writeFileSync(tokenFile, "token\n", { mode: 0o600 });
    new ProviderAccountRefsRepository(db).add({ provider: "claude", label: "sub2", tokenFile });
    new ProviderAccountAssignmentsRepository(db).setIntent({ rigId: rig.id, provider: "claude", label: "sub2", reference: tokenFile,
      requestedBy: null, at: new Date().toISOString() });
    const own = join(home, "own.token");
    writeFileSync(own, "token\n", { mode: 0o600 });
    const member = (id: string) => ({ id, runtime: "claude-code", agentRef: "local:agent", profile: "default", cwd: home });
    const expanded = await app.rigExpansionService.expand({ rigId: rig.id, rigRoot: home, pod: { id: "web", label: "Web", edges: [], members: [
      member("lead"), { ...member("own"), claudeToken: { label: "mine", file: own } },
      { ...member("homed"), env: { CLAUDE_CONFIG_DIR: join(home, "claude-mine") } }] } });
    expect(expanded.ok, JSON.stringify(expanded)).toBe(true);
    const nodeId = (logicalId: string) => app.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === logicalId)!.id;
    expect(readClaudeSeatTokenRef(db, nodeId("web.lead"))).toEqual({ label: "sub2", tokenFile });
    expect(readClaudeSeatTokenRef(db, nodeId("web.own"))).toEqual({ label: "mine", tokenFile: own });
    expect(readClaudeSeatTokenRef(db, nodeId("web.homed"))).toBeNull();
    // A later assignment to another account moves the seat that took the rig's account and keeps the one with its own config dir.
    const sub3 = join(home, "sub3.token");
    writeFileSync(sub3, "token\n", { mode: 0o600 });
    new ProviderAccountRefsRepository(db).add({ provider: "claude", label: "sub3", tokenFile: sub3 });
    const svc = new ProviderServiceImpl({ db, listRigs: () => db.prepare("SELECT id FROM rigs ORDER BY id").all() as Array<{ id: string }>,
      env: { HOME: home }, platform: "linux", now: () => "2026-11-21T07:00:00.000Z",
      claudePrecedence: async () => ({ conflicts: [], checked: ["the pane environment"], notChecked: [] }) });
    const planned = await svc.assignmentPlan({ rig: rig.id, provider: "claude", label: "sub3", includeOverrides: false, daemon: "host-a" });
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) return;
    const effect = (seat: string) => planned.plan.rows.find((r) => r.seat.startsWith(`${seat}@`))?.effect;
    expect(effect("web-lead"), JSON.stringify(planned.plan.rows)).toBe("change");
    expect(effect("web-homed"), JSON.stringify(planned.plan.rows)).toBe("kept_override");
  });

  it("a Claude seat materialized into a rig without a launch (rig adopt) does not take the rig's account", async () => {
    const { app, rig } = await claudeRig();
    const tokenFile = join(home, "sub2.token");
    writeFileSync(tokenFile, "token\n", { mode: 0o600 });
    new ProviderAccountRefsRepository(db).add({ provider: "claude", label: "sub2", tokenFile });
    new ProviderAccountAssignmentsRepository(db).setIntent({ rigId: rig.id, provider: "claude", label: "sub2", reference: tokenFile,
      requestedBy: null, at: new Date().toISOString() });
    // Adoption binds a process already running on its own login; recording it as on sub2 would hide the switch from the plan.
    const spec = JSON.stringify({ version: "0.2", name: "test-rig", pods: [{ id: "web", label: "Web", members: [claude("adopted")], edges: [] }], edges: [] });
    const materialized = await app.podInstantiator.materialize(spec, home, { targetRigId: rig.id });
    expect(materialized.ok, JSON.stringify(materialized)).toBe(true);
    const node = app.rigRepo.getRig(rig.id)!.nodes.find((n) => n.logicalId === "web.adopted")!;
    expect(readClaudeSeatTokenRef(db, node.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM provider_assignment_results WHERE node_id = ?").get(node.id)).toEqual({ n: 0 });
  });

  it("a source record that isn't launch additions is named and not carried, and the fork still launches", async () => {
    const { app, rig, launchHarness } = await claudeRig();
    mkdirSync(sourceSeat().root, { recursive: true });
    writeFileSync(join(sourceSeat().root, "launch-additions.json"), "{}\n");
    const result = await app.podInstantiator.addMemberToPod(rig.id, "infra", claude("forked"), home, { launchAdditionsFrom: sourceSeat() });
    expect(result).toMatchObject({ ok: true, result: { launchAdditions: { status: "not_carried", kept: false, omitted: [expect.stringContaining("launch-additions.json")] } } });
    expect(launchHarness).toHaveBeenCalled();
  });

  it("a starting-prompt record that can't be written keeps the copies, names the gap, and the fork still launches", async () => {
    const { app, rig, launchHarness } = await claudeRig();
    expect(prepareSeatLaunchAdditions(sourceSeat(), { appendSystemPromptFile: join(home, "prompt.md") }).ok).toBe(true);
    recordConversationPrompt(sourceSeat(), "parent");
    const fork = seatSkillPaths({ rigId: rig.id, logicalId: "infra.forked", runtime: "claude-code" });
    const write = fs.writeFileSync;
    let records = 0;
    vi.spyOn(fs, "writeFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(file).startsWith(join(fork.root, "launch-additions.json")) && ++records === 2) throw new Error("ENOSPC: no space left on device");
      return (write as (...args: unknown[]) => void)(file, ...rest);
    }) as typeof fs.writeFileSync);
    const result = await app.podInstantiator.addMemberToPod(rig.id, "infra", claude("forked"), home, { launchAdditionsFrom: sourceSeat() });
    expect(result).toMatchObject({ ok: true, result: { launchAdditions: { status: "partial", kept: true, omitted: [expect.stringContaining("ENOSPC")] } } });
    expect(launchHarness).toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(readFileSync(seatLaunchAdditions(fork)!.appendSystemPromptFile!, "utf8")).toBe("Source prompt.\n");
    recordForkConversationPrompt(fork, "child", "parent");
    expect(systemPromptPendingNote(fork, "child")).toContain("system_prompt_unknown");
  });
});
