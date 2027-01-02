import { seatSkillsPointerStartupFile, seatSkillsStartupFiles } from "../src/domain/seat-skills-pointer.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { getNodeInventory } from "../src/domain/node-inventory.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import {
  RestoreCheckService,
  type RestoreCheckDeps,
  type NodeInventoryEntry,
  type CheckEntry,
} from "../src/domain/restore-check-service.js";

const RELAY_PATH = "/custom-instance/state/claude-activity-hooks/activity-relay.cjs";

const VALID_HOST_INFRA_DECLARATION = JSON.stringify({
  schemaVersion: 1,
  daemonBootstrap: {
    declared: true,
    mechanism: "launchd",
    evidence: "com.openrig.daemon",
  },
  supportingInfra: [
    {
      id: "supervisor-wake",
      declared: true,
      required: true,
      evidence: "kernel rig infra seat or host launch agent",
    },
  ],
});

function v2HostInfraDeclaration(overrides?: {
  daemonEvidencePaths?: string[];
  supportingInfra?: Array<Record<string, unknown>>;
}): string {
  return JSON.stringify({
    schemaVersion: 2,
    daemonBootstrap: {
      declared: true,
      mechanism: "launchd",
      evidence: "com.openrig.daemon",
      evidencePaths: overrides?.daemonEvidencePaths,
    },
    supportingInfra: overrides?.supportingInfra ?? [
      {
        id: "supervisor-wake",
        declared: true,
        required: true,
        evidence: "kernel rig infra seat or host launch agent",
        evidencePaths: ["${OPENRIG_HOME}/supervisor-wake/README.md"],
      },
    ],
  });
}

function claudeNode(overrides?: Partial<NodeInventoryEntry> & { cwd?: string | null }): NodeInventoryEntry {
  return {
    nodeId: "node-1",
    rigId: "rig-1", rigName: "test-rig", logicalId: "dev.impl",
    podId: "dev", podNamespace: "dev",
    canonicalSessionName: "dev-impl@test-rig",
    nodeKind: "agent", runtime: "claude-code",
    sessionStatus: "running", startupStatus: "ready",
    tmuxAttachCommand: "tmux attach -t dev-impl@test-rig",
    latestError: null,
    ...overrides,
  } as NodeInventoryEntry;
}

function startupContextProbe(options?: {
  status?: "ok" | "missing" | "malformed" | "probe_error";
  evidence?: string;
  resolvedStartupFiles?: Array<{ absolutePath: string; required: boolean; path?: string; deliveryHint?: string; ownerRoot?: string }>;
  projectionEntries?: Array<{ absolutePath: string; effectiveId?: string; category?: string; sourcePath?: string; resourceType?: string; resourcePath?: string }>;
  runtime?: string;
}) {
  if (options?.status && options.status !== "ok") {
    return {
      status: options.status,
      evidence: options.evidence ?? "startup context unavailable",
    };
  }

  return {
    status: "ok",
    runtime: options?.runtime ?? "claude-code",
    resolvedStartupFiles: options?.resolvedStartupFiles ?? [],
    projectionEntries: options?.projectionEntries ?? [],
  };
}

function mockDeps(overrides?: Partial<RestoreCheckDeps & {
  getStartupContext: (nodeId: string) => unknown;
}>): RestoreCheckDeps {
  const deps: RestoreCheckDeps = {
    stateDir: "/custom-instance",
    listRigs: () => [{ rigId: "rig-1", name: "test-rig" }],
    getNodeInventory: () => [
      {
        nodeId: "node-1",
        rigId: "rig-1", rigName: "test-rig", logicalId: "dev.impl",
        podId: "dev", podNamespace: "dev",
        canonicalSessionName: "dev-impl@test-rig",
        nodeKind: "agent", runtime: "claude-code",
        sessionStatus: "running", startupStatus: "ready",
        tmuxAttachCommand: "tmux attach -t dev-impl@test-rig",
        latestError: null,
      } as NodeInventoryEntry,
    ],
    hasSnapshot: () => true,
    // Independent fixture for the newly shared snapshot pre-validation. Its nodes are the rig's seats, as a snapshot of
    // the rig records them, so restore's membership includes every seat the test's inventory has.
    getRestoreInputs: (rigId) => ({
      snapshot: { id: "snap-1", kind: "full", data: {
        rig: { id: rigId, name: "test-rig", createdAt: "", updatedAt: "" },
        nodes: deps.getNodeInventory(rigId).flatMap((node) => node.nodeId ? [{ id: node.nodeId, logicalId: node.logicalId }] : []),
        sessions: [], edges: [], checkpoints: {},
      } } as never,
      servicesRecord: null,
    }),
    getLatestSnapshot: () => null,
    probeDaemonHealth: () => ({ healthy: true, evidence: "Daemon running on port 7433" }),
    exists: () => true,
    readFile: () => VALID_HOST_INFRA_DECLARATION,
    getStartupContext: () => startupContextProbe(),
    probeQueueStore: () => ({ available: true, evidence: "SQLite queue store is available" }),
    getDesiredClaudeActivityHooks: () => ({ status: "known", selected: false }),
    getClaudeActivityHookEvents: () => ["SessionStart", "UserPromptSubmit"],
    ...overrides,
  };
  return deps;
}

describe("RestoreCheckService", () => {
  describe("kept-down restore demand", () => {
    function fixture(drained = true) {
      const pool = claudeNode({ nodeId: "pool-node", logicalId: "pool.s1", canonicalSessionName: "pool-s1@test-rig",
        sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null,
        resumeType: "claude-session", resumeToken: "pool-token" });
      const nodes = [claudeNode(), pool];
      const deps = mockDeps({ getNodeInventory: () => nodes });
      const inputs = deps.getRestoreInputs;
      const poolState = { drainedByLogicalId: new Map(drained ? [[pool.logicalId, pool.nodeId!]] : []), warnings: [] as string[] };
      deps.getRestoreInputs = rigId => ({ ...inputs(rigId), poolState });
      const check = () => new RestoreCheckService(deps).check({ noQueue: true, noHooks: true }) as any;
      const seatCheck = (result: any, kind: string) => result.checks.find((entry: CheckEntry) =>
        entry.check === `seat.${pool.canonicalSessionName ?? pool.logicalId}.${kind}`);
      return { pool, nodes, deps, poolState, check, seatCheck };
    }

    it.each(["detached", "attached"])("retains known pool facts and warnings when the current-state roster read fails: %s", sessionStatus => {
      const f = fixture(); f.pool.sessionStatus = sessionStatus; f.pool.startupStatus = "failed";
      f.pool.resumeType = null; f.pool.resumeToken = null;
      f.deps.getStartupContext = id => id === f.pool.nodeId
        ? startupContextProbe({ status: "missing", evidence: "Pool startup context missing" }) : startupContextProbe();
      f.poolState.warnings.push("Pool observation warning retained");
      f.deps.getRestoreInputs = () => ({ currentStateRehydrate: { ok: true, blockers: [] }, reason: "No usable snapshot", poolState: f.poolState });
      f.deps.getMaterializedRoster = () => { throw new Error("roster read failed"); };
      const result = f.check();
      expect(result.verdict).toBe("unknown");
      expect(result.recovery).toMatchObject({ status: "unknown", actions: [] });
      expect(result.checks.find((entry: CheckEntry) => entry.check.endsWith(".restore-preconditions")).evidence)
        .toContain("Pool observation warning retained");
      expect(f.seatCheck(result, "readiness")).toMatchObject({ status: "yellow", evidence: expect.stringContaining("drained") });
      expect(f.seatCheck(result, "startup-context")).toMatchObject({ status: "yellow" });
    });

    it("retains a known pool fact when restore inputs are returned unavailable", () => {
      const f = fixture();
      f.pool.resumeToken = null;
      f.deps.getStartupContext = id => id === f.pool.nodeId
        ? startupContextProbe({ status: "missing", evidence: "Pool startup context missing" }) : startupContextProbe();
      f.deps.getRestoreInputs = () => ({ unavailable: "snapshot selection failed", poolState: f.poolState });
      expect(f.check()).toMatchObject({ verdict: "unknown", recovery: { status: "unknown", actions: [] } });
    });

    it("does not demote an ordinary seat after a failed pool read and unknown roster", () => {
      const f = fixture(false);
      f.pool.resumeToken = null;
      f.deps.getStartupContext = id => id === f.pool.nodeId
        ? startupContextProbe({ status: "missing", evidence: "Ordinary startup context missing" }) : startupContextProbe();
      f.poolState.warnings.push("seat pool read failed");
      f.deps.getRestoreInputs = () => ({ currentStateRehydrate: { ok: true, blockers: [] }, reason: "No usable snapshot", poolState: f.poolState });
      f.deps.getMaterializedRoster = () => { throw new Error("roster read failed"); };
      const result = f.check();
      expect(result.verdict).toBe("not_restorable");
      expect(f.seatCheck(result, "startup-context").status).toBe("red");
      expect(result.checks.find((entry: CheckEntry) => entry.check.endsWith(".restore-preconditions")).evidence).toContain("seat pool read failed");
    });

    it.each(["detached", "running", "attached"])("does not demand a restore for a drained agent, with real %s counts", status => {
      const f = fixture(); f.pool.sessionStatus = status;
      const result = f.check();
      expect(result.recovery).toMatchObject({ status: "not_needed", actions: [] });
      expect(result.rigs[0]).toMatchObject({ expectedNodes: 2, runningReadyNodes: status === "detached" ? 1 : 2 });
      if (status !== "detached") expect(f.seatCheck(result, "readiness").evidence).not.toContain("Seat not running/ready");
      if (status === "detached") expect(result.recovery.summary).not.toContain("All observable rigs are already running/ready");
    });

    it("still recommends recovery for a stopped ordinary resumable seat", () => {
      const f = fixture(false); const result = f.check();
      expect(result.recovery).toMatchObject({ status: "actionable", actions: [expect.objectContaining({ blocking: true, command: expect.stringContaining("rig up --existing") })] });
      expect(result.rigs[0]).toMatchObject({ expectedNodes: 2, runningReadyNodes: 1 });
    });

    it.each(["missing", "malformed", "probe_error", "required-file-missing"])("does not require a drained agent's %s startup inputs or prescribe repairs", kind => {
      const f = fixture();
      f.deps.getStartupContext = id => id !== f.pool.nodeId ? startupContextProbe()
        : kind === "required-file-missing" ? startupContextProbe({ resolvedStartupFiles: [{ path: "role.md", absolutePath: "/missing/pool-role.md", ownerRoot: "/missing", required: true }] })
        : startupContextProbe({ status: kind as "missing" | "malformed" | "probe_error", evidence: "Pool context unavailable" });
      f.deps.exists = name => name !== "/missing/pool-role.md";
      const result = f.check();
      expect(result.verdict).not.toBe("unknown");
      expect(result.verdict).not.toBe("not_restorable");
      expect(f.seatCheck(result, "startup-context")).toMatchObject({ status: "yellow", remediation: "", evidence: expect.stringContaining("drained pool agent, not started") });
      expect(f.seatCheck(result, "resume-path")).toMatchObject({ status: "yellow", remediation: "" });
      expect(result.repairPacket ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ command: expect.stringContaining("pool-role.md") })]));
    });

    it("does not demand a canonical identity for a stopped drained agent", () => {
      const f = fixture(); f.pool.canonicalSessionName = null;
      const result = f.check();
      expect(f.seatCheck(result, "readiness")).toMatchObject({ status: "yellow", evidence: expect.stringContaining("drained") });
      expect(result.recovery).toMatchObject({ status: "not_needed", actions: [] });
      expect(result.rigs[0]).toMatchObject({ expectedNodes: 2, runningReadyNodes: 1 });
    });

    it.each([false, true])("keeps recorded transcripts but prescribes no unused transcript repair: present=%s", present => {
      const f = fixture();
      f.deps.exists = name => !name.endsWith(".log") || present;
      const result = f.check();
      const transcript = f.seatCheck(result, "transcript");
      expect(transcript.status).toBe(present ? "green" : "yellow");
      expect(transcript.remediation).toBe("");
      if (!present) expect(transcript.evidence).toContain("drained pool agent, not started");
    });

    it.each(["detached", "running"])("checks live hook readiness but prescribes no unused launch hook repair: %s", status => {
      const f = fixture(); f.pool.sessionStatus = status;
      f.deps.getStartupContext = id => id === f.pool.nodeId
        ? startupContextProbe({ status: "missing", evidence: "Pool startup context missing" }) : startupContextProbe();
      const result = new RestoreCheckService(f.deps).check({ noQueue: true, noHooks: false }) as any;
      const hooks = f.seatCheck(result, "hooks");
      if (status === "detached") expect(hooks).toMatchObject({ status: "yellow", remediation: "", evidence: expect.stringContaining("drained pool agent, not started") });
      else expect(hooks.remediation).toContain("startup context");
    });

    it("does not hide a live drained agent's missing identity", () => {
      const f = fixture(); f.pool.canonicalSessionName = null; f.pool.sessionStatus = "running";
      expect(f.seatCheck(f.check(), "readiness")).toMatchObject({ status: "red", evidence: "Missing canonical session identity" });
    });
  });
  describe("seats stopped before their first start, beside drained pool agents", () => {
    function fixture() {
      const ordinary = claudeNode();
      const pool = claudeNode({ nodeId: "pool-node", logicalId: "pool.s1", canonicalSessionName: "pool-s1@test-rig",
        sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null,
        resumeType: "claude-session", resumeToken: "pool-token" });
      // A seat whose only launch ended before it was ready, then a person stopped it.
      const stopped = claudeNode({ nodeId: "new-node", logicalId: "dev.new", canonicalSessionName: "dev-new@test-rig",
        sessionStatus: "exited", startupStatus: "failed", tmuxAttachCommand: null, resumeType: null, resumeToken: null });
      const nodes = [ordinary, pool, stopped];
      const deps = mockDeps({ getNodeInventory: () => nodes,
        getStartupContext: id => id === ordinary.nodeId ? startupContextProbe()
          : startupContextProbe({ status: "missing", evidence: "No startup context saved" }) });
      const inputs = deps.getRestoreInputs;
      const kept = {
        poolState: { drainedByLogicalId: new Map([[pool.logicalId, pool.nodeId!]]), warnings: [] as string[] },
        stoppedBeforeStart: new Set([stopped.nodeId!]),
      };
      deps.getRestoreInputs = rigId => ({ ...inputs(rigId), ...kept });
      const check = () => new RestoreCheckService(deps).check({ noQueue: true, noHooks: true }) as any;
      const seatCheck = (result: any, node: NodeInventoryEntry, kind: string) => result.checks.find((entry: CheckEntry) =>
        entry.check === `seat.${node.canonicalSessionName ?? node.logicalId}.${kind}`);
      return { ordinary, pool, stopped, deps, kept, check, seatCheck };
    }

    it("demands no restore for either kept seat, and names each one's own reason", () => {
      const f = fixture(); const result = f.check();
      expect(result.recovery).toMatchObject({ status: "not_needed", actions: [] });
      expect(result.verdict).not.toBe("not_restorable");
      expect(result.rigs[0]).toMatchObject({ expectedNodes: 3, runningReadyNodes: 1 });
      const readiness = f.seatCheck(result, f.stopped, "readiness");
      expect(readiness).toMatchObject({ status: "yellow", remediation: "" });
      expect(readiness.evidence).toContain("stopped before its first start, not started. Start it with: rig launch test-rig dev.new");
      expect(readiness.evidence).not.toContain("pool");
      expect(f.seatCheck(result, f.pool, "readiness").evidence).toContain("drained pool agent, not started");
      // Its missing startup context is a caveat for a seat restore doesn't start, with no repair.
      for (const kind of ["startup-context", "resume-path"]) {
        expect(f.seatCheck(result, f.stopped, kind)).toMatchObject({ status: "yellow", remediation: "",
          evidence: expect.stringContaining("stopped before its first start, not started") });
      }
      expect(JSON.stringify(result.repairPacket ?? [])).not.toContain("dev.new");
    });

    it("still recommends recovery for an ordinary stopped resumable seat beside them", () => {
      const f = fixture();
      Object.assign(f.ordinary, { sessionStatus: "detached", tmuxAttachCommand: null, resumeType: "claude-session", resumeToken: "saved-token" });
      const result = f.check();
      expect(result.recovery).toMatchObject({ status: "actionable",
        actions: [expect.objectContaining({ blocking: true, command: expect.stringContaining("rig up --existing") })] });
      expect(result.rigs[0]).toMatchObject({ expectedNodes: 3, runningReadyNodes: 0 });
      expect(f.seatCheck(result, f.stopped, "readiness").evidence).toContain("stopped before its first start, not started");
      expect(f.seatCheck(result, f.pool, "readiness").evidence).toContain("drained pool agent, not started");
    });

    it.each(["unavailable", "no usable snapshot"])("keeps both kept seats when restore's inputs are %s", kind => {
      const f = fixture();
      f.deps.getRestoreInputs = () => kind === "unavailable"
        ? { unavailable: "snapshot selection failed", ...f.kept }
        : { currentStateRehydrate: { ok: true, blockers: [] }, reason: "No usable snapshot", ...f.kept };
      const result = f.check();
      expect(result.recovery.actions).toEqual([]);
      expect(result.recovery.status).toBe(kind === "unavailable" ? "unknown" : "not_needed");
      expect(f.seatCheck(result, f.stopped, "readiness")).toMatchObject({ status: "yellow",
        evidence: expect.stringContaining("stopped before its first start, not started") });
      expect(f.seatCheck(result, f.pool, "readiness").evidence).toContain("drained pool agent, not started");
      expect(f.seatCheck(result, f.stopped, "startup-context").status).toBe("yellow");
    });

    it("gives the pool's reason to a seat in both sets", () => {
      const f = fixture(); f.kept.stoppedBeforeStart.add(f.pool.nodeId!);
      const evidence = f.seatCheck(f.check(), f.pool, "readiness").evidence;
      expect(evidence).toContain("drained pool agent, not started");
      expect(evidence).not.toContain("stopped before its first start");
    });

    it.each(["drained", "stopped"])("keeps a running, ready %s seat's own startup-context and resume-path checks", kind => {
      const f = fixture(); const node = kind === "drained" ? f.pool : f.stopped;
      Object.assign(node, { sessionStatus: "running", startupStatus: "ready" });
      f.deps.getStartupContext = () => startupContextProbe();
      const result = f.check();
      expect(f.seatCheck(result, node, "startup-context")).toMatchObject({ status: "green" });
      const resumePath = f.seatCheck(result, node, "resume-path");
      expect(resumePath.evidence).toBe("No attach command available");
      expect(resumePath.evidence).not.toContain("not started");
    });
  });

  it.each([false, true])("r3 kept-down resume wording: drained=%s", drained => {
    const deps = mockDeps({
      getNodeInventory: () => [claudeNode({ sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null,
        resumeType: "claude-session", resumeToken: "saved-token" })],
      getStartupContext: () => startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" }),
    });
    const inputs = deps.getRestoreInputs;
    deps.getRestoreInputs = rigId => ({ ...inputs(rigId), poolState: {
      drainedByLogicalId: new Map(drained ? [["dev.impl", "node-1"]] : []), warnings: [],
    } });
    const result = new RestoreCheckService(deps).check({ noQueue: true, noHooks: true }) as any;
    const check = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.startup-context");
    expect(check.status).toBe("yellow");
    if (drained) {
      expect(check.evidence).toContain("drained pool agent, not started");
      expect(check.evidence).not.toContain("saved conversation");
      expect(check.remediation).not.toContain("restore it");
    } else {
      expect(check.evidence).toContain("saved conversation without replaying a saved startup plan");
    }
  });

  it.each(["ready", "failed", "attention_required"])("identity projection advice preserves the stored %s outcome", stored => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'test-rig')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1','rig-1','dev.impl','claude-code')").run();
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES ('session-1','node-1','dev-impl@test-rig','running',?,'2026-07-01 00:00:00')").run(stored);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('binding-1','node-1','tmux','dev-impl@test-rig','%1')").run();
      new SeatIdentityStore(db).upsert({
        nodeId: "node-1", verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_ambiguous",
        evidence: { registeredPane: "%1", observedPid: 123, observedCommand: "node", matchedLayer: null },
        sessionName: "dev-impl@test-rig", observedAt: "2026-07-02T12:00:00.000Z",
      });
      const service = new RestoreCheckService(mockDeps({ getNodeInventory: rigId => getNodeInventory(db, rigId) }));
      const result = service.check({ noQueue: true, noHooks: true }) as any;
      const check = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness");
      expect(check.status).toBe("red");
      expect(check.remediationSafe).toBe(false);
      if (stored === "ready") {
        expect(check.evidence).toContain("verdict=mismatch reason=process_identity_ambiguous");
        expect(check.remediation).toContain("Verify the current pane identity");
        expect(check.remediation).toContain("rig seat clear-attention");
        expect(check.remediation).not.toMatch(/relaunch/i);
      } else {
        expect(check.remediation).toContain("Restore or relaunch");
      }
    } finally { db.close(); }
  });

  it("missing-session identity advice offers recovery and conditional pane rebinding", () => {
    const node = claudeNode({
      storedStartupStatus: "ready", startupStatus: "attention_required",
      identityVerdict: {
        nodeId: "node-1", verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
        evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
        sessionName: "dev-impl@test-rig", observedAt: "2026-07-02T12:00:00.000Z",
      },
    });
    const result = new RestoreCheckService(mockDeps({ getNodeInventory: () => [node] }))
      .check({ noQueue: true, noHooks: true }) as any;
    const check = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness");
    expect(check.status).toBe("red");
    expect(check.remediationSafe).toBe(false);
    expect(check.evidence).toContain("verdict=pane_missing reason=session_missing");
    expect(check.remediation).toContain("restore or relaunch");
    expect(check.remediation).toContain("another pane of its session");
    expect(check.remediation).toContain("rig seat clear-attention");
    expect(check.remediation).toContain("rerun rig restore-check");
  });

  let previousOpenRigHome: string | undefined;
  let testOpenRigHome: string | null;

  beforeEach(() => {
    previousOpenRigHome = process.env["OPENRIG_HOME"];
    testOpenRigHome = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-openrig-home-"));
    process.env["OPENRIG_HOME"] = testOpenRigHome;
  });

  afterEach(() => {
    if (previousOpenRigHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = previousOpenRigHome;
    if (testOpenRigHome) fs.rmSync(testOpenRigHome, { recursive: true, force: true });
    testOpenRigHome = null;
  });

  // --- Daemon false-green regression matrix ---

  it("daemon-down: exact 'Daemon not running' text produces red", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running — start it with: rig daemon start" }),
    }));
    const result = service.check({});
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("red");
  });

  it("daemon-down: lowercase 'daemon not running' produces red", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "daemon not running" }),
    }));
    const result = service.check({});
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("red");
  });

  it("daemon-down: empty output produces red", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "" }),
    }));
    const result = service.check({});
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("red");
  });

  it("daemon-down: suspicious text containing 'running' non-anchored produces red", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: true, evidence: "Something is running but not the daemon" }),
    }));
    const result = service.check({});
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("red");
  });

  it("daemon-up: canonical anchored 'Daemon running' produces green", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: true, evidence: "Daemon running on port 7433" }),
    }));
    const result = service.check({});
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("green");
  });

  // --- Probe error → unknown (not not_restorable) ---

  it("probeDaemonHealth throw produces verdict unknown (not not_restorable)", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => { throw new Error("socket unavailable"); },
    }));
    const result = service.check({});
    expect(result.verdict).toBe("unknown");
    const daemon = result.checks.find((c) => c.check === "daemon.reachable");
    expect(daemon?.status).toBe("red");
    expect(daemon?.evidence).toContain("unable to determine");
  });

  it("listRigs probe error produces verdict unknown (not not_restorable)", () => {
    const service = new RestoreCheckService(mockDeps({
      listRigs: () => { throw new Error("database locked"); },
    }));
    const result = service.check({});
    expect(result.verdict).toBe("unknown");
    const probe = result.checks.find((c) => c.check === "probe.error");
    expect(probe?.status).toBe("red");
    expect(probe?.evidence).toContain("database locked");
  });

  it("getNodeInventory probe error produces verdict unknown", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => { throw new Error("query timeout"); },
    }));
    const result = service.check({});
    expect(result.verdict).toBe("unknown");
  });

  // --- Read-only invariant ---

  it("state-dir check does not create probe file or mutate directory mtime (read-only)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-readonly-"));
    const probePath = path.join(tmpDir, ".restore-check-probe");
    const previous = process.env["OPENRIG_HOME"];

    // Pin mtime to a known past value so any mutation is detectable
    fs.utimesSync(tmpDir, new Date(946684800000), new Date(946684800000));
    const before = fs.statSync(tmpDir).mtimeMs;

    process.env["OPENRIG_HOME"] = tmpDir;
    try {
      const service = new RestoreCheckService(mockDeps());
      const result = service.check({ noQueue: true, noHooks: true });

      // No probe file created
      expect(fs.existsSync(probePath)).toBe(false);
      // Directory mtime unchanged — no filesystem mutation
      expect(fs.statSync(tmpDir).mtimeMs).toBe(before);
      // Check itself ran and produced a result
      const stateDir = result.checks.find((c) => c.check === "host.state-dir-writable");
      expect(stateDir).toBeDefined();
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // --- Host-infra declaration ---

  it("missing host-infra declaration is a non-blocking caveat and prevents ready", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-missing-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: (p) => p === declarationPath ? fs.existsSync(p) : true,
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check).toEqual(expect.objectContaining({
        status: "yellow",
      }));
      expect(check?.evidence).toContain(declarationPath);
      expect(check?.remediation).toContain(declarationPath);
      expect(result.hostInfra.status).toBe("not_declared");
      expect(result.hostInfra.evidence).toContain(declarationPath);
      expect(result.verdict).toBe("restorable_with_caveats");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.readiness.reason).toBe("caveats_present");
      expect(result.repairPacket).toEqual([
        expect.objectContaining({
          command: expect.stringContaining(declarationPath),
          safe: false,
          blocking: false,
        }),
      ]);
      expect(fs.existsSync(declarationPath)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("unknown rig preserves missing host-infra declaration state on not_restorable result", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-missing-rig-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: (p) => p === declarationPath ? fs.existsSync(p) : true,
      }));
      const result = service.check({ rig: "missing-rig", noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(result.verdict).toBe("not_restorable");
      expect(check).toEqual(expect.objectContaining({
        status: "yellow",
        evidence: expect.stringContaining(declarationPath),
      }));
      expect(result.hostInfra).toEqual(expect.objectContaining({
        status: "not_declared",
        evidence: check?.evidence,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("unknown rig preserves declared host-infra state on not_restorable result", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-declared-rig-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => VALID_HOST_INFRA_DECLARATION,
      }));
      const result = service.check({ rig: "missing-rig", noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(result.verdict).toBe("not_restorable");
      expect(check).toEqual(expect.objectContaining({
        status: "green",
        evidence: expect.stringContaining(declarationPath),
      }));
      expect(result.hostInfra).toEqual(expect.objectContaining({
        status: "declared",
        evidence: check?.evidence,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("malformed host-infra declaration is yellow with exact path and parse error", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-malformed-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: (p) => p === declarationPath ? "{ bad json" : VALID_HOST_INFRA_DECLARATION,
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain(declarationPath);
      expect(check?.evidence).toMatch(/parse|JSON/i);
      expect(result.hostInfra.status).toBe("not_declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.repairPacket?.[0]).toEqual(expect.objectContaining({
        command: expect.stringContaining(declarationPath),
        safe: false,
        blocking: false,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("arbitrary JSON is not accepted as a declared host-infra contract", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-invalid-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: (p) => p === declarationPath ? JSON.stringify({ arbitrary: true }) : VALID_HOST_INFRA_DECLARATION,
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain(declarationPath);
      expect(check?.evidence).toContain("schemaVersion");
      expect(check?.evidence).toContain("daemonBootstrap.mechanism");
      expect(check?.evidence).toContain("supportingInfra");
      expect(result.hostInfra.status).toBe("not_declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("valid host-infra declaration is green declared-not-verified evidence", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-valid-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => VALID_HOST_INFRA_DECLARATION,
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("green");
      expect(check?.evidence).toContain(declarationPath);
      expect(check?.evidence).toContain("declared, not verified");
      expect(check?.evidence).toContain("mechanism=launchd");
      expect(check?.evidence).toContain("requiredSupportingInfra=1");
      expect(result.hostInfra.status).toBe("declared");
      expect(result.hostInfra.evidence).toContain("declared, not verified");
      expect(result.verdict).toBe("restorable");
      expect(result.readiness.status).toBe("ready");
      expect(result.readiness.reason).toBe("all_observable_checks_green_host_infra_declared_not_verified");
      expect(result.repairPacket).toBeNull();
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 with all evidence paths present is green without autostart overclaim", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-present-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const supportPath = path.join(tmpDir, "supervisor-wake", "README.md");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: [daemonPath],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("green");
      expect(check?.evidence).toContain("declared, evidence paths present, not autostart verified");
      expect(check?.evidence).toContain(daemonPath);
      expect(check?.evidence).toContain(supportPath);
      expect(result.hostInfra.status).toBe("declared");
      expect(result.hostInfra.evidence).toContain("not autostart verified");
      expect(result.verdict).toBe("restorable");
      expect(result.readiness.status).toBe("ready");
      expect(result.repairPacket).toBeNull();
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 requires daemonBootstrap evidencePaths", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-no-daemon-evidence-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const supportPath = path.join(tmpDir, "supervisor-wake", "README.md");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => v2HostInfraDeclaration(),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain("daemonBootstrap.evidencePaths");
      expect(result.hostInfra.status).toBe("declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.readiness.reason).toBe("caveats_present");
      expect(result.repairPacket?.[0]).toEqual(expect.objectContaining({
        command: expect.stringContaining("daemonBootstrap.evidencePaths"),
        safe: false,
        blocking: false,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("accepts real OPENRIG_HOME evidence inside a literal dot-prefixed directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "restore-dot-prefix-"));
    const evidence = path.join(root, "..cache", "launchd.plist");
    const declaration = path.join(root, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = root;
    fs.mkdirSync(path.dirname(evidence));
    fs.writeFileSync(evidence, "synthetic local launch evidence");
    fs.writeFileSync(declaration, v2HostInfraDeclaration({
      daemonEvidencePaths: ["${OPENRIG_HOME}/..cache/launchd.plist"], supportingInfra: [],
    }));
    try {
      const service = new RestoreCheckService(mockDeps({
        listRigs: () => [], exists: fs.existsSync,
        readFile: (candidate) => fs.readFileSync(candidate, "utf8"),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");
      expect(check?.status).toBe("green");
      expect(check?.evidence).toContain(evidence);
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 missing daemon evidence path is yellow with exact path", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-missing-daemon-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const supportPath = path.join(tmpDir, "supervisor-wake", "README.md");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: (p) => p !== daemonPath,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain(daemonPath);
      expect(result.hostInfra.status).toBe("declared");
      expect(result.hostInfra.evidence).toContain(daemonPath);
      expect(result.repairPacket?.[0]).toEqual(expect.objectContaining({
        command: expect.stringContaining(daemonPath),
        safe: false,
        blocking: false,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 missing required supporting evidence path is yellow with exact path", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-missing-support-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const supportPath = path.join(tmpDir, "supervisor-wake", "README.md");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: (p) => p !== supportPath,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain(supportPath);
      expect(result.hostInfra.status).toBe("declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.repairPacket?.[0]).toEqual(expect.objectContaining({
        command: expect.stringContaining(supportPath),
        safe: false,
        blocking: false,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 required supportingInfra without evidencePaths is insufficient evidence", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-required-no-evidence-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
          supportingInfra: [{
            id: "supervisor-wake",
            declared: true,
            required: true,
            evidence: "kernel rig infra seat or host launch agent",
          }],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain("supportingInfra[supervisor-wake].evidencePaths");
      expect(result.hostInfra.status).toBe("declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.repairPacket?.[0]).toEqual(expect.objectContaining({
        command: expect.stringContaining("supportingInfra[supervisor-wake].evidencePaths"),
        safe: false,
        blocking: false,
      }));
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 optional supportingInfra without evidencePaths does not create a caveat", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-optional-no-evidence-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
          supportingInfra: [{
            id: "optional-dashboard",
            declared: true,
            required: false,
            evidence: "nice-to-have dashboard helper",
          }],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("green");
      expect(check?.evidence).toContain("declared, evidence paths present, not autostart verified");
      expect(result.verdict).toBe("restorable");
      expect(result.readiness.status).toBe("ready");
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 rejects plain relative and traversal evidence paths", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-relative-reject-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(tmpDir, "daemon", "launchd.plist");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: () => v2HostInfraDeclaration({
          daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
          supportingInfra: [
            {
              id: "relative",
              declared: true,
              required: true,
              evidencePaths: ["relative/path.txt"],
            },
            {
              id: "traversal",
              declared: true,
              required: true,
              evidencePaths: ["${OPENRIG_HOME}/../escape.txt"],
            },
          ],
        }),
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain("relative/path.txt");
      expect(check?.evidence).toContain("${OPENRIG_HOME}/../escape.txt");
      expect(result.hostInfra.status).toBe("declared");
      expect(result.readiness.status).toBe("ready_with_caveats");
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("schemaVersion 2 evidence path checks are read-only", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-v2-readonly-"));
    const daemonDir = path.join(tmpDir, "daemon");
    const supportDir = path.join(tmpDir, "supervisor-wake");
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(supportDir, { recursive: true });
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const daemonPath = path.join(daemonDir, "launchd.plist");
    const supportPath = path.join(supportDir, "README.md");
    fs.writeFileSync(daemonPath, "daemon evidence");
    fs.writeFileSync(supportPath, "support evidence");
    fs.utimesSync(tmpDir, new Date(946684800000), new Date(946684800000));
    const before = fs.statSync(tmpDir).mtimeMs;
    const readPaths: string[] = [];
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: (p) => {
          readPaths.push(p);
          return v2HostInfraDeclaration({
            daemonEvidencePaths: ["${OPENRIG_HOME}/daemon/launchd.plist"],
          });
        },
      }));
      const result = service.check({ noQueue: true, noHooks: true });

      expect(result.verdict).toBe("restorable");
      expect(readPaths).toEqual([declarationPath]);
      expect(fs.statSync(tmpDir).mtimeMs).toBe(before);
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("host-infra read exception is caught inside service as unknown caveat", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-check-host-infra-read-error-"));
    const declarationPath = path.join(tmpDir, "host-infra.json");
    const previous = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = tmpDir;

    try {
      const service = new RestoreCheckService(mockDeps({
        exists: () => true,
        readFile: (p) => {
          if (p === declarationPath) throw new Error("EACCES");
          return VALID_HOST_INFRA_DECLARATION;
        },
      }));
      const result = service.check({ noQueue: true, noHooks: true });
      const check = result.checks.find((entry) => entry.check === "host.bootstrap-autostart.declaration");

      expect(result.verdict).toBe("restorable_with_caveats");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.readiness.reason).toBe("caveats_present");
      expect(result.hostInfra.status).toBe("unknown");
      expect(check?.status).toBe("yellow");
      expect(check?.evidence).toContain(declarationPath);
      expect(check?.evidence).toContain("EACCES");
    } finally {
      if (previous === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = previous;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // --- Rig spec/root checks ---

  it("missing rig root is a not-checked caveat, not a blocker (#130: rigs launch from specs elsewhere)", () => {
    const service = new RestoreCheckService(mockDeps({
      substrateRoot: "/shared-docs",
      exists: (p) => !p.includes(path.join("rigs", "test-rig")),
    }));
    const result = service.check({ noHooks: true });
    const spec = result.checks.find((c) => c.check === "rig.test-rig.spec-present");
    expect(spec?.status).toBe("yellow");
    expect(spec?.evidence).toContain("Not checked: no launch spec location could be established");
    expect(spec?.evidence).toContain(path.join("/shared-docs", "rigs", "test-rig", "rig.yaml"));
    expect(spec?.remediationSafe).toBe(true);
    expect(result.counts.red).toBe(0);
    expect(result.verdict).toBe("restorable_with_caveats");
    expect(result.rigs[0]).toEqual(expect.objectContaining({ status: "ready_with_caveats", blockingChecks: [] }));
  });

  it("rig root exists but rig.yaml missing produces spec-present yellow", () => {
    const service = new RestoreCheckService(mockDeps({
      exists: (p) => !p.endsWith("rig.yaml"),
    }));
    const result = service.check({});
    const spec = result.checks.find((c) => c.check === "rig.test-rig.spec-present");
    expect(spec?.status).toBe("yellow");
    expect(spec?.evidence).toContain("rig.yaml missing");
  });

  it("rig root + rig.yaml present produces spec-present green", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({});
    const spec = result.checks.find((c) => c.check === "rig.test-rig.spec-present");
    expect(spec?.status).toBe("green");
  });

  // --- Rig-level checks ---

  it("missing snapshot produces yellow (not red)", () => {
    const service = new RestoreCheckService(mockDeps({ hasSnapshot: () => false }));
    const result = service.check({});
    const snap = result.checks.find((c) => c.check === "rig.test-rig.snapshot");
    expect(snap?.status).toBe("yellow");
  });

  // --- Seat-level checks ---

  it("missing transcript for agent node produces yellow", () => {
    const service = new RestoreCheckService(mockDeps({ exists: (p) => !p.includes(".log") }));
    const result = service.check({});
    const transcript = result.checks.find((c) => c.check === "seat.dev-impl@test-rig.transcript");
    expect(transcript?.status).toBe("yellow");
    expect(transcript?.evidence).toContain("missing");
  });

  it("terminal/infra node transcript check is exempt without creating a caveat", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [{
        nodeId: "node-1",
        rigId: "rig-1", rigName: "test-rig", logicalId: "infra.board",
        podId: "infra", podNamespace: "infra",
        canonicalSessionName: "infra-board@test-rig",
        nodeKind: "infrastructure", runtime: "terminal",
        sessionStatus: "running", startupStatus: "ready",
        tmuxAttachCommand: null, latestError: null,
      } as NodeInventoryEntry],
      exists: () => false,
    }));
    const result = service.check({});
    const transcript = result.checks.find((c) => c.check === "seat.infra-board@test-rig.transcript");
    expect(transcript?.status).toBe("green");
    expect(transcript?.evidence).toContain("exempt");
  });

  it("unavailable SQLite queue store produces yellow", () => {
    const service = new RestoreCheckService(mockDeps({
      probeQueueStore: () => ({ available: false, evidence: "queue_items table is unavailable" }),
    }));
    const result = service.check({});
    const queue = result.checks.find((c) => c.check === "seat.dev-impl@test-rig.queue-store");
    expect(queue?.status).toBe("yellow");
    expect(queue?.evidence).toContain("unavailable");
  });

  it("SQLite queue-store probe errors remain a readable caveat", () => {
    const service = new RestoreCheckService(mockDeps({
      probeQueueStore: () => { throw new Error("database closed"); },
    }));
    const queue = service.check({}).checks.find((c) => c.check === "seat.dev-impl@test-rig.queue-store");
    expect(queue?.status).toBe("yellow");
    expect(queue?.evidence).toContain("database closed");
  });

  it("--no-queue skips SQLite queue-store checks", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noQueue: true });
    const queueChecks = result.checks.filter((c) => c.check.includes("queue-store"));
    expect(queueChecks).toHaveLength(0);
  });

  it("--no-hooks skips hook checks", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });
    const hookChecks = result.checks.filter((c) => c.check.includes("hooks"));
    expect(hookChecks).toHaveLength(0);
  });

  it.each([undefined, "*", "startup|resume", "startup, resume", "^(startup|resume)$"].flatMap(matcher => ["node", "'/runtime/node'", "exec node", "exec '/runtime/node'"].map(executable => ({ matcher, executable }))))("checks usable selected activity-hook matcher $matcher / $executable", ({ matcher, executable }) => {
    const cwd = path.join(os.tmpdir(), "restore-check-activity-seat");
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const relayPath = RELAY_PATH;
    const events = ["SessionStart", "UserPromptSubmit"];
    const settings = JSON.stringify({ hooks: Object.fromEntries(events.map((event) => [event, [{ matcher, hooks: [
      { type: "command", command: `${executable} '${relayPath}'` },
    ] }]])) });
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{
        absolutePath: "/source/openrig-core", effectiveId: "shared:openrig-core",
        category: "runtime_resource", resourceType: "claude_activity_hooks",
      }] }),
      getClaudeActivityHookEvents: () => events,
      exists: (candidate) => candidate === settingsPath || candidate === relayPath || candidate.endsWith("host-infra.json"),
      readFile: (candidate) => candidate === settingsPath ? settings : VALID_HOST_INFRA_DECLARATION,
    }));

    const hook = service.check({}).checks.find((entry) => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("green");
    expect(hook?.evidence).toContain("activity hooks are projected");
    expect(hook?.evidence).toContain(relayPath);
  });

  it.each(["disabled", "compact-only", "prompt-handler", "invalid-matcher", "substring-matcher"])("keeps %s selected activity hooks as a caveat", (kind) => {
    const cwd = path.join(os.tmpdir(), "restore-check-activity-seat-unusable");
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const relayPath = RELAY_PATH;
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{
        absolutePath: "/source/openrig-core", category: "runtime_resource", resourceType: "claude_activity_hooks",
      }] }),
      getClaudeActivityHookEvents: () => ["SessionStart"],
      exists: (candidate) => candidate === settingsPath || candidate === relayPath || candidate.endsWith("host-infra.json"),
      readFile: (candidate) => candidate === settingsPath ? JSON.stringify({
        disableAllHooks: kind === "disabled",
        hooks: { SessionStart: [{
          ...(kind === "compact-only" ? { matcher: "compact" } : {}),
          ...(kind === "invalid-matcher" ? { matcher: "[" } : {}),
          ...(kind === "substring-matcher" ? { matcher: "start|sum" } : {}),
          hooks: [{ type: kind === "prompt-handler" ? "prompt" : "command", command: `node '${relayPath}'` }],
        }] },
      }) : VALID_HOST_INFRA_DECLARATION,
    }));
    const hook = service.check({}).checks.find((entry) => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("yellow");
    expect(hook?.remediationSafe).toBe(false);
    expect(hook?.evidence).toContain(kind === "disabled" ? "disabled" : "SessionStart");
  });

  it("does not accept a similarly named command as the projected Claude activity hook", () => {
    const cwd = path.join(os.tmpdir(), "restore-check-activity-seat-lookalike");
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const relayPath = RELAY_PATH;
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{
        absolutePath: "/source/openrig-core", effectiveId: "shared:openrig-core",
        category: "runtime_resource", resourceType: "claude_activity_hooks",
      }] }),
      getClaudeActivityHookEvents: () => ["SessionStart"],
      exists: (candidate) => candidate === settingsPath || candidate === relayPath || candidate.endsWith("host-infra.json"),
      readFile: (candidate) => candidate === settingsPath
        ? JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node '${relayPath}.backup'` }] }] } })
        : VALID_HOST_INFRA_DECLARATION,
    }));

    const hook = service.check({}).checks.find((entry) => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("yellow");
    expect(hook?.evidence).toContain("SessionStart");
  });

  it("warns when a selected Claude activity hook event is not projected", () => {
    const cwd = path.join(os.tmpdir(), "restore-check-activity-seat-partial");
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const relayPath = RELAY_PATH;
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{
        absolutePath: "/source/openrig-core", effectiveId: "shared:openrig-core",
        category: "runtime_resource", resourceType: "claude_activity_hooks",
      }] }),
      getClaudeActivityHookEvents: () => ["SessionStart", "UserPromptSubmit"],
      exists: (candidate) => candidate === settingsPath || candidate === relayPath || candidate.endsWith("host-infra.json"),
      readFile: (candidate) => candidate === settingsPath
        ? JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `node '${relayPath}'` }] }] } })
        : VALID_HOST_INFRA_DECLARATION,
    }));

    const hook = service.check({}).checks.find((entry) => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("yellow");
    expect(hook?.evidence).toContain("UserPromptSubmit");
  });

  it.each(["managed", "plugin", "both"])("keeps old equal-version %s delivery ready without the optional diagnostic or elicitation hooks", channel => {
    const cwd = "/fixture-project", pluginDir = "/custom-instance/plugins/openrig-core";
    const settingsPath = path.join(cwd, ".claude/settings.local.json");
    const oldEvents = ["SessionStart", "UserPromptSubmit", "PostToolBatch", "Stop", "StopFailure", "Notification"];
    const files = new Map([
      [settingsPath, JSON.stringify({ hooks: Object.fromEntries(oldEvents.map(event => [event, [{
        hooks: [{ type: "command", command: `node '${RELAY_PATH}'` }],
      }]])) })],
      [RELAY_PATH, "// old managed relay"],
      [path.join(pluginDir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "openrig-core", version: "0.1.24", hooks: "./hooks/claude.json" })],
      [path.join(pluginDir, "hooks/claude.json"), JSON.stringify({ hooks: Object.fromEntries(oldEvents.map(event => [event, [{
        hooks: [{ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/scripts/activity-relay.cjs" --from-plugin' }],
      }]])) })],
      [path.join(pluginDir, "hooks/scripts/activity-relay.cjs"), "// old plugin relay"],
    ]);
    const projectionEntries = [
      ...(channel !== "plugin" ? [{ absolutePath: "/source/activity-hooks", category: "runtime_resource", resourceType: "claude_activity_hooks" }] : []),
      ...(channel !== "managed" ? [{ absolutePath: pluginDir, category: "plugin" }] : []),
    ];
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries }),
      getClaudeActivityHookEvents: () => ["SessionStart", "UserPromptSubmit", "PermissionRequest", "Elicitation", "ElicitationResult",
        "PostToolBatch", "Stop", "StopFailure", "Notification"],
      exists: file => files.has(file) || file.endsWith("host-infra.json"),
      readFile: file => files.get(file) ?? VALID_HOST_INFRA_DECLARATION,
    }));
    const hook = service.check({}).checks.find(entry => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("green");
    expect(hook?.evidence).not.toContain("missing");
    expect(files.has(path.join(pluginDir, "hooks/scripts/permission-stop-descriptor.cjs"))).toBe(false);
  });

  it("does not count stale project-local commands as delivered instance hooks", () => {
    const cwd = "/project";
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const legacy = path.join(cwd, ".openrig", "hooks", "scripts", "activity-relay.cjs");
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{
        absolutePath: "/source/openrig-core", category: "runtime_resource", resourceType: "claude_activity_hooks",
      }] }),
      getClaudeActivityHookEvents: () => ["Stop"],
      exists: () => true,
      readFile: candidate => candidate === settingsPath
        ? JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `node '${legacy}'` }] }] } })
        : VALID_HOST_INFRA_DECLARATION,
    }));
    const hook = service.check({}).checks.find(entry => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("yellow");
    expect(hook?.evidence).toContain("Stop");
    expect(hook?.evidence).toContain("launch settings");
    expect(hook?.remediation).toBe("");
  });

  it("treats deliberately unselected Claude activity hooks as not applicable", () => {
    const hook = new RestoreCheckService(mockDeps()).check({}).checks.find((entry) => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook?.status).toBe("green");
    expect(hook?.evidence).toContain("not selected");
  });

  it.each(["selected", "unknown", "throws"])("keeps absent saved channels with %s desired metadata nonblocking", (kind) => {
    const desired = () => {
      if (kind === "throws") throw new Error("unreadable source");
      return kind === "selected" ? { status: "known" as const, selected: true }
        : { status: "unknown" as const, evidence: "unreadable source" };
    };
    const service = new RestoreCheckService(mockDeps({ getDesiredClaudeActivityHooks: desired }));
    for (const opts of [{}, { compact: true, includeReady: true }]) {
      const result = service.check(opts);
      expect(result.verdict).toBe("restorable_with_caveats");
      expect(result.readiness.status).toBe("ready_with_caveats");
      expect(result.rigs[0]?.classCounts.ready_with_caveats).toBe(1);
      const hook = result.checks.find(c => c.check.endsWith(".hooks"));
      expect(hook).toMatchObject({ status: "yellow", remediation: "" });
      expect(hook?.evidence).toContain(kind === "selected" ? "stale selection" : "unknown");
      expect(result.repairPacket?.some(step => step.rationale === hook?.evidence) ?? false).toBe(false);
      expect(result.recovery.actions).toEqual([]);
    }
  });

  it("does not add desired-profile resolution to omitted ready detail or composed no-hooks polls", () => {
    let reads = 0;
    const service = new RestoreCheckService(mockDeps({ getDesiredClaudeActivityHooks: () => {
      reads++; return { status: "known", selected: true };
    } }));
    expect(service.check({ compact: true }).checks.some(c => c.check.endsWith(".hooks"))).toBe(false);
    service.check({ noHooks: true, recoveryOnly: true });
    expect(reads).toBe(0);
    service.check({ compact: true, includeReady: true });
    expect(reads).toBe(1);
  });

  // A seat that isn't running is named by what restore does with it; it blocks the rig only when restore can't bring it back.
  it.each([
    ["kept attached as an external CLI", { attachmentType: "external_cli" }, null, "Restore leaves this seat as it is: it's attached as an external CLI"],
    ["outside the roster restore uses", {}, [], "Restore leaves this seat as it is: it isn't in the roster this restore uses"],
    ["brought back from its saved startup context", { restorePolicy: "relaunch_fresh" }, null, "restore brings it back from its saved startup context"],
  ] as const)("a detached seat %s reads yellow, named, and doesn't block the rig", (_label, seat, rosterIds, said) => {
    const result = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null, ...seat })],
      ...(rosterIds ? { getRestoreInputs: (rigId: string) => ({
        snapshot: { id: "snap-1", kind: "full", data: { rig: { id: rigId, name: "test-rig", createdAt: "", updatedAt: "" },
          nodes: [], sessions: [], edges: [], checkpoints: {}, topologyRoster: { version: 1, source: "materialized_topology", intendedNodeIds: [...rosterIds] } } },
        servicesRecord: null,
      }) as never } : {}),
    })).check({ noQueue: true, noHooks: true }) as any;
    const readiness = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness");
    expect(readiness).toMatchObject({ status: "yellow", evidence: expect.stringContaining(said) });
    expect(result.checks.filter((entry: { status: string }) => entry.status === "red")).toEqual([]);
    expect(result.verdict).not.toBe("not_restorable");
  });

  const emptyRosterInputs = (rigId: string) => ({
    snapshot: { id: "snap-1", kind: "full", data: { rig: { id: rigId, name: "test-rig", createdAt: "", updatedAt: "" },
      nodes: [], sessions: [], edges: [], checkpoints: {}, topologyRoster: { version: 1, source: "materialized_topology", intendedNodeIds: [] } } },
    servicesRecord: null,
  }) as never;

  // A running, ready seat keeps its true readiness, and restore-check names what restore would do with it beside that, in
  // compact output too.
  it.each([
    ["kept attached as an external CLI", { attachmentType: "external_cli" }, false, "it's attached as an external CLI"],
    ["outside the roster restore uses", {}, true, "it isn't in the roster this restore uses"],
  ] as const)("a running, ready seat %s is named with what restore does", (_label, seat, emptyRoster, said) => {
    const result = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode(seat)],
      ...(emptyRoster ? { getRestoreInputs: emptyRosterInputs } : {}),
    })).check({ compact: true, noQueue: true, noHooks: true }) as any;
    const readiness = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness");
    expect(readiness).toMatchObject({ status: "yellow", evidence: expect.stringContaining(`Seat running and ready: dev-impl@test-rig. Restore leaves this seat as it is: ${said}`) });
    expect(result.rigs[0]).toMatchObject({ runningReadyNodes: 1 });
    expect(result.verdict).toBe("restorable_with_caveats");
  });

  // Restore doesn't launch a seat it leaves as it is, so that seat's missing startup context or startup file doesn't block
  // the rig; it's still named.
  it.each([
    ["external CLI", "no saved startup context", { attachmentType: "external_cli" }, false, startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" })],
    ["roster-excluded", "no saved startup context", {}, true, startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" })],
    ["external CLI", "a missing required startup file", { attachmentType: "external_cli" }, false, startupContextProbe({ resolvedStartupFiles: [{ absolutePath: "/gone/notes.md", required: true }] })],
    ["roster-excluded", "a missing required startup file", {}, true, startupContextProbe({ resolvedStartupFiles: [{ absolutePath: "/gone/notes.md", required: true }] })],
  ] as const)("a detached %s seat with %s and no resume token doesn't block the rig", (_kind, _missing, seat, emptyRoster, context) => {
    const result = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null, ...seat })],
      getStartupContext: () => context,
      exists: (target: string) => target !== "/gone/notes.md",
      ...(emptyRoster ? { getRestoreInputs: emptyRosterInputs } : {}),
    })).check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((entry: { check: string }) => entry.check.startsWith("seat.dev-impl@test-rig.startup"));
    expect(startup).toMatchObject({ status: "yellow", evidence: expect.stringContaining("Restore doesn't launch this seat") });
    expect(result.checks.filter((entry: { status: string }) => entry.status === "red")).toEqual([]);
    expect(result.verdict).toBe("restorable_with_caveats");
  });

  // A snapshot from before rosters were recorded restores its own nodes, so restore skips a seat added since. restore-check
  // reads that same membership: the later seat is left as it is, never brought back, and its startup inputs don't block.
  it.each([
    ["saved startup inputs", startupContextProbe(), "green"],
    ["missing startup inputs", startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" }), "yellow"],
  ] as const)("a seat added after a pre-roster snapshot, with %s, reads left as it is", (_label, lateContext, startupStatus) => {
    const late = claudeNode({ nodeId: "node-2", logicalId: "dev.late", canonicalSessionName: "dev-late@test-rig",
      sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null, restorePolicy: "relaunch_fresh" });
    const result = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode(), late],
      getStartupContext: (nodeId: string) => nodeId === "node-2" ? lateContext : startupContextProbe(),
      getRestoreInputs: (rigId: string) => ({
        snapshot: { id: "snap-1", kind: "full", data: { rig: { id: rigId, name: "test-rig", createdAt: "", updatedAt: "" },
          nodes: [{ id: "node-1", logicalId: "dev.impl" }], sessions: [], edges: [], checkpoints: {} } },
        servicesRecord: null,
      }) as never,
    })).check({ noQueue: true, noHooks: true }) as any;
    const lateChecks = result.checks.filter((entry: { check: string }) => entry.check.startsWith("seat.dev-late@test-rig."));
    expect(lateChecks.find((entry: { check: string }) => entry.check.endsWith(".readiness"))).toMatchObject({
      status: "yellow", evidence: expect.stringContaining("Restore leaves this seat as it is: it isn't in the roster this restore uses"),
    });
    expect(lateChecks.find((entry: { check: string }) => entry.check.endsWith(".startup-context"))?.status).toBe(startupStatus);
    expect(result.checks.some((entry: { evidence: string }) => entry.evidence.includes("brings it back"))).toBe(false);
    expect(result.checks.filter((entry: { status: string }) => entry.status === "red")).toEqual([]);
    expect(result.verdict).toBe("restorable_with_caveats");
  });

  // Restore stops a resume-policy seat that had a session but has no resume token before it starts anything, so a saved
  // startup context doesn't bring it back: it stays red.
  it("a detached resume seat with no resume token stays red, though its startup context is saved", () => {
    const result = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null })],
    })).check({ noQueue: true, noHooks: true }) as any;
    const readiness = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness");
    expect(readiness).toMatchObject({ status: "red", evidence: expect.not.stringContaining("brings it back") });
    expect(result.verdict).toBe("not_restorable");
  });

  it("forecasts a tokenless Pi seat whose own launch named a written session file as restore resumes it (#5224)", () => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null });
    const written = vi.fn(() => ({ written: true, record: null }));
    const resumed = new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat], writtenPiConversation: written }))
      .check({ noQueue: true, noHooks: true }) as any;
    expect(resumed.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness"))
      .toMatchObject({ status: "yellow", evidence: expect.stringContaining("restore resumes the session file Pi wrote") });
    expect(written).toHaveBeenCalledWith(expect.objectContaining({ runtime: "pi" }));
    // No such evidence: restore's own stop, red as before.
    const stopped = new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat], writtenPiConversation: () => ({ written: false, record: null }) }))
      .check({ noQueue: true, noHooks: true }) as any;
    expect(stopped.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness"))
      .toMatchObject({ status: "red", evidence: expect.not.stringContaining("brings it back") });
  });

  it("reads that seat's missing startup context as restore does, resuming the written file with no saved plan (#5224)", () => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null });
    const startupCheck = (written: boolean) => (new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat],
      getStartupContext: () => startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" }),
      writtenPiConversation: () => ({ written, record: null }) })).check({ noQueue: true, noHooks: true }) as any)
      .checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.startup-context");
    expect(startupCheck(true)).toMatchObject({ status: "yellow",
      evidence: expect.stringContaining("Restore resumes the session file Pi wrote for dev-impl@test-rig, though no resume token was recorded, without replaying a saved startup plan") });
    // No written file (or one another launch named): restore's own stop, as before.
    expect(startupCheck(false).status).toBe("red");
  });

  it.each(["relaunch_fresh", "checkpoint_only"])("doesn't read a %s seat's missing startup context as resuming its written file: restore resumes it only under the resume policy (#5224)", policy => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null, restorePolicy: policy });
    const written = vi.fn(() => ({ written: true, record: null }));
    const check = (new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat],
      getStartupContext: () => startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" }),
      writtenPiConversation: written })).check({ noQueue: true, noHooks: true }) as any)
      .checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.startup-context");
    expect(check.evidence).not.toContain("resumes the session file Pi wrote");
    expect(check.status).toBe("red");
    expect(written).not.toHaveBeenCalled();
  });

  it.each([
    ["known-unused", null, "Seat not running/ready: sessionStatus=detached startupStatus=ready. Conversation record: unused."],
    ["used", null, "Seat not running/ready: sessionStatus=detached startupStatus=ready. Conversation record: used."],
    ["unknown", "boom", "Seat not running/ready: sessionStatus=detached startupStatus=ready latestError=boom. Conversation record: unknown."],
    [null, null, "Seat not running/ready: sessionStatus=detached startupStatus=ready"],
  ] as const)("states a stopped tokenless Pi seat's %s conversation record, and keeps its verdict (#5224)", (record, latestError, evidence) => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null,
      resumeToken: null, latestError });
    const result = new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat],
      writtenPiConversation: () => ({ written: false, record }) })).check({ noQueue: true, noHooks: true }) as any;
    expect(result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness"))
      .toMatchObject({ status: "red", evidence, remediation: "Restore or relaunch the seat, then rerun rig restore-check" });
  });

  it.each([
    ["a seat with a token", { resumeToken: "/tmp/kept.jsonl" }, undefined],
    ["a rig whose restore inputs couldn't be read", { resumeToken: null }, () => ({ unavailable: "snapshot selection failed" })],
  ] as const)("states no record for %s (#5224)", (_name, over, getRestoreInputs) => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "detached", startupStatus: "ready", tmuxAttachCommand: null, ...over });
    const result = new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat], ...(getRestoreInputs ? { getRestoreInputs } : {}),
      writtenPiConversation: () => ({ written: false, record: "known-unused" }) })).check({ noQueue: true, noHooks: true }) as any;
    const evidence = result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness").evidence;
    expect(evidence).toContain("Seat not running/ready");
    expect(evidence).not.toContain("Conversation record");
  });

  it("states no record for a running seat that isn't ready (#5224)", () => {
    const seat = claudeNode({ runtime: "pi", sessionStatus: "running", startupStatus: "failed", resumeToken: null });
    const forecast = vi.fn(() => ({ written: false, record: "known-unused" as const }));
    const result = new RestoreCheckService(mockDeps({ getNodeInventory: () => [seat], writtenPiConversation: forecast }))
      .check({ noQueue: true, noHooks: true }) as any;
    expect(result.checks.find((entry: { check: string }) => entry.check === "seat.dev-impl@test-rig.readiness").evidence)
      .not.toContain("Conversation record");
  });

  it("preserves independent red and unknown causes alongside a stale selection", () => {
    const overrides = { getDesiredClaudeActivityHooks: () => ({ status: "known" as const, selected: true }) };
    // A stopped seat restore can't bring back (no saved startup context, no resume token) stays red.
    expect(new RestoreCheckService(mockDeps({ ...overrides, probeQueueStore: () => ({ available: false, evidence: "broken" }),
      getNodeInventory: () => [claudeNode({ sessionStatus: "exited" })],
      getStartupContext: () => startupContextProbe({ status: "missing", evidence: "Persisted startup context missing" }),
    })).check({}).verdict).toBe("not_restorable");
    // One restore brings back (a fresh-start seat with its saved startup context) is named yellow instead, and doesn't
    // block the rig on its own.
    expect(new RestoreCheckService(mockDeps({ ...overrides, probeQueueStore: () => ({ available: false, evidence: "broken" }),
      getNodeInventory: () => [claudeNode({ sessionStatus: "exited", restorePolicy: "relaunch_fresh" })],
    })).check({}).verdict).toBe("restorable_with_caveats");
    expect(new RestoreCheckService(mockDeps({ ...overrides, getRestoreInputs: () => { throw new Error("unreadable snapshot"); },
    })).check({}).verdict).toBe("unknown");
  });

  it.each(["available", "missing-manifest", "malformed-manifest", "unreadable-relay", "disabled", "malformed-settings", "missing-event"])("inspects saved core plugin %s without treating selection as delivery", (kind) => {
    const dir = "/custom-instance/plugins/openrig-core", cwd = "/fixture-project";
    const settingsPath = path.join(cwd, ".claude/settings.local.json");
    const files = new Map([
      [path.join(dir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "openrig-core", hooks: "./hooks/claude.json" })],
      [path.join(dir, "hooks/claude.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "node activity-relay.cjs" }] }] } })],
      [path.join(dir, "hooks/scripts/activity-relay.cjs"), "// fixture relay"],
      [settingsPath, JSON.stringify({ disableAllHooks: kind === "disabled" })],
    ]);
    if (kind === "missing-manifest") files.delete(path.join(dir, ".claude-plugin/plugin.json"));
    if (kind === "malformed-manifest") files.set(path.join(dir, ".claude-plugin/plugin.json"), "{");
    if (kind === "malformed-settings") files.set(settingsPath, "{");
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{ category: "plugin", absolutePath: dir }] }),
      getClaudeActivityHookEvents: () => kind === "missing-event" ? ["Stop", "SessionStart", "PermissionRequest"] : ["Stop", "PermissionRequest"],
      exists: f => files.has(f) || f.endsWith("host-infra.json"),
      readFile: f => {
        if (kind === "unreadable-relay" && f.endsWith("activity-relay.cjs")) throw new Error("unreadable");
        if (files.has(f)) return files.get(f)!;
        if (f.endsWith("host-infra.json")) return VALID_HOST_INFRA_DECLARATION;
        throw new Error("missing");
      },
    }));
    const hook = service.check({}).checks.find(c => c.check.endsWith(".hooks"));
    expect(hook?.status).toBe(kind === "available" ? "green" : "yellow");
    expect(hook?.evidence).toContain("Saved openrig-core plugin channel is selected");
    expect(hook?.remediation).toBe("");
  });

  // A workspace restored onto another home: the saved selection names the old home's plugin folder. A plugin selected
  // under the OpenRig home is read in this instance's home, as restore will launch it, so it still counts as selected.
  it("reads a saved core plugin selected under the OpenRig home in this instance's home, after the home moved", () => {
    const dir = "/custom-instance/plugins/openrig-core", cwd = "/fixture-project";
    const files = new Map([
      [path.join(dir, ".claude-plugin/plugin.json"), JSON.stringify({ name: "openrig-core", hooks: "./hooks/claude.json" })],
      [path.join(dir, "hooks/claude.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "node activity-relay.cjs" }] }] } })],
      [path.join(dir, "hooks/scripts/activity-relay.cjs"), "// fixture relay"],
      [path.join(cwd, ".claude/settings.local.json"), JSON.stringify({})],
    ]);
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [{ category: "plugin", resourcePath: "openrig-home:plugins/openrig-core",
        absolutePath: "/old-home/.openrig/plugins/openrig-core" }] }),
      getClaudeActivityHookEvents: () => ["Stop", "PermissionRequest"],
      exists: f => files.has(f) || f.endsWith("host-infra.json"),
      readFile: f => {
        if (files.has(f)) return files.get(f)!;
        if (f.endsWith("host-infra.json")) return VALID_HOST_INFRA_DECLARATION;
        throw new Error("missing");
      },
    }));
    const hook = service.check({}).checks.find(c => c.check.endsWith(".hooks"));
    expect(hook?.status).toBe("green");
    expect(hook?.evidence).toContain("Saved openrig-core plugin channel is selected");
  });

  it("keeps projected activity-resource evidence when a selected core plugin is broken", () => {
    const cwd = "/fixture-project";
    const settingsPath = path.join(cwd, ".claude", "settings.local.json");
    const pluginDir = "/custom-instance/plugins/openrig-core";
    const events = ["SessionStart", "UserPromptSubmit"];
    const settings = JSON.stringify({ hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [
      { type: "command", command: `node '${RELAY_PATH}'` },
    ] }]])) });
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({ cwd })],
      getStartupContext: () => startupContextProbe({ projectionEntries: [
        { absolutePath: "/source/activity-hooks", category: "runtime_resource", resourceType: "claude_activity_hooks" },
        { absolutePath: pluginDir, category: "plugin" },
      ] }),
      getClaudeActivityHookEvents: () => events,
      exists: () => true,
      readFile: candidate => {
        if (candidate === settingsPath) return settings;
        if (candidate === path.join(pluginDir, ".claude-plugin", "plugin.json")) return "{";
        return VALID_HOST_INFRA_DECLARATION;
      },
    }));

    const result = service.check({});
    const hook = result.checks.find(entry => entry.check === "seat.dev-impl@test-rig.hooks");
    expect(hook).toMatchObject({ status: "yellow", remediation: "" });
    expect(hook?.evidence).toContain(`activity hooks are projected in ${settingsPath}`);
    expect(hook?.evidence).toContain(`relay present at ${RELAY_PATH}`);
    expect(hook?.evidence).toContain("hook execution is not verified");
    expect(hook?.evidence).toContain("Saved openrig-core plugin channel is selected but its assets could not be trusted");
    expect(result.verdict).toBe("restorable_with_caveats");
    expect(result.readiness.status).toBe("ready_with_caveats");
    expect(result.repairPacket?.some(step => step.rationale === hook?.evidence) ?? false).toBe(false);
  });

  it("Codex and infrastructure hook checks are green not-applicable without hook repair steps", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [
        {
          nodeId: "node-1",
          rigId: "rig-1", rigName: "test-rig", logicalId: "dev.qa",
          podId: "dev", podNamespace: "dev",
          canonicalSessionName: "dev-qa@test-rig",
          nodeKind: "agent", runtime: "codex",
          sessionStatus: "running", startupStatus: "ready",
          tmuxAttachCommand: "tmux attach -t dev-qa@test-rig",
          latestError: null,
        } as NodeInventoryEntry,
        {
          rigId: "rig-1", rigName: "test-rig", logicalId: "infra.board",
          podId: "infra", podNamespace: "infra",
          canonicalSessionName: "infra-board@test-rig",
          nodeKind: "infrastructure", runtime: "terminal",
          sessionStatus: "running", startupStatus: "ready",
          tmuxAttachCommand: null,
          latestError: null,
        } as NodeInventoryEntry,
      ],
    }));
    const result = service.check({});
    const hookChecks = result.checks.filter((c) => c.check.includes("hooks"));

    expect(hookChecks).toHaveLength(2);
    for (const hook of hookChecks) {
      expect(hook.status).toBe("green");
      expect(hook.evidence).toContain("not applicable");
      expect(hook.remediation).toBe("");
    }
    expect(result.repairPacket?.some((step) => step.rationale.includes("Claude Code hook")) ?? false).toBe(false);
  });

  // --- Verdict aggregation ---

  it("all green produces verdict restorable (with --no-hooks to avoid yellow placeholder)", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true }) as any;
    expect(result.verdict).toBe("restorable");
    expect(result.counts.red).toBe(0);
    expect(result.readiness.status).toBe("ready");
    expect(result.readiness).toEqual(expect.objectContaining({
      status: "ready",
      reason: "all_observable_checks_green_host_infra_declared_not_verified",
      blockingRigCount: 0,
      caveatRigCount: 0,
      unknownRigCount: 0,
    }));
    expect(result.hostInfra).toEqual(expect.objectContaining({
      status: "declared",
    }));
    expect(result.rigs).toEqual([
      expect.objectContaining({
        rigId: "rig-1",
        rigName: "test-rig",
        status: "ready",
        expectedNodes: 1,
        runningReadyNodes: 1,
        blockedNodes: 0,
        caveatNodes: 0,
        blockingChecks: [],
        caveatChecks: [],
      }),
    ]);
    expect(result.recovery).toEqual({
      status: "not_needed",
      summary: expect.stringContaining("no recovery action needed"),
      actions: [],
      blocked: [],
      unknown: [],
    });
  });

  it("any yellow (no red) produces verdict restorable_with_caveats", () => {
    const service = new RestoreCheckService(mockDeps({ hasSnapshot: () => false }));
    const result = service.check({}) as any;
    expect(result.verdict).toBe("restorable_with_caveats");
    expect(result.readiness.status).toBe("ready_with_caveats");
    expect(result.readiness.reason).toBe("caveats_present");
    expect(result.readiness.caveatRigCount).toBeGreaterThan(0);
    expect(result.counts.yellow).toBeGreaterThan(0);
    expect(result.counts.red).toBe(0);
    expect(result.recovery).toEqual({
      status: "not_needed",
      summary: expect.stringContaining("no recovery action needed"),
      actions: [],
      blocked: [],
      unknown: [],
    });
  });

  it("any red produces verdict not_restorable", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running" }),
    }));
    const result = service.check({}) as any;
    expect(result.verdict).toBe("not_restorable");
    expect(result.readiness.status).toBe("not_ready");
    expect(result.readiness.blockingRigCount).toBeGreaterThanOrEqual(0);
    expect(result.counts.red).toBeGreaterThan(0);
  });

  it("probe error produces unknown readiness, not false green", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => { throw new Error("socket unavailable"); },
    }));
    const result = service.check({}) as any;

    expect(result.verdict).toBe("unknown");
    expect(result.readiness.status).toBe("unknown");
    expect(result.readiness).toEqual(expect.objectContaining({
      status: "unknown",
      reason: "unknown_probe_state",
    }));
    expect(result.recovery).toEqual(expect.objectContaining({
      status: "unknown",
      actions: [],
      blocked: [],
      unknown: [
        expect.objectContaining({
          scope: "host",
          reason: expect.stringContaining("unable to determine"),
        }),
      ],
    }));
  });

  it("stopped snapshot-backed rig produces actionable recovery command", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({
        canonicalSessionName: "dev-impl@test-rig",
        sessionStatus: "stopped",
        startupStatus: "failed",
        tmuxAttachCommand: null,
        latestError: "seat crashed",
      })],
      getLatestSnapshot: () => ({ id: "snap-123", kind: "auto-pre-down" }),
    }));

    const result = service.check({ noHooks: true }) as any;

    expect(result.readiness.status).toBe("not_ready");
    expect(result.recovery).toEqual({
      status: "actionable",
      summary: expect.stringContaining("1 rig can be recovered"),
      actions: [
        expect.objectContaining({
          scope: "rig",
          rigId: "rig-1",
          rigName: "test-rig",
          action: "restore_from_latest_snapshot",
          command: "rig up --existing test-rig",
          safe: false,
          blocking: true,
        }),
      ],
      blocked: [],
      unknown: [],
    });
  });

  it("missing canonical session identity with latest snapshot is blocked, not actionable", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({
        canonicalSessionName: null,
        sessionStatus: "stopped",
        startupStatus: "failed",
        tmuxAttachCommand: null,
        latestError: "seat crashed",
      })],
      getLatestSnapshot: () => ({ id: "snap-123", kind: "auto-pre-down" }),
    }));

    const result = service.check({ noHooks: true }) as any;

    expect(result.readiness.status).toBe("not_ready");
    expect(result.recovery).toEqual({
      status: "blocked",
      summary: expect.stringContaining("1 rig blocked"),
      actions: [],
      blocked: [
        expect.objectContaining({
          scope: "rig",
          rigId: "rig-1",
          rigName: "test-rig",
          reason: expect.stringContaining("Missing canonical session identity"),
        }),
      ],
      unknown: [],
    });
  });

  it("running/ready node with persisted startup context and existing required files is green", () => {
    const requiredPath = path.join(os.tmpdir(), "restore-check-startup-required-present.md");
    const service = new RestoreCheckService(mockDeps({
      getStartupContext: () => startupContextProbe({
        resolvedStartupFiles: [{ absolutePath: requiredPath, required: true }],
      }) as never,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "green",
      remediation: "",
    }));
    expect(startup.evidence).toContain(requiredPath);
    expect(result.repairPacket).toBeNull();
  });

  it("non-ready snapshot-backed node with missing startup context is blocked, not actionable", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({
        nodeId: "node-1" as never,
        sessionStatus: "stopped",
        startupStatus: "failed",
        latestError: "seat crashed",
      })],
      getStartupContext: () => startupContextProbe({
        status: "missing",
        evidence: "Persisted startup context missing for node node-1",
      }) as never,
      getLatestSnapshot: () => ({ id: "snap-123", kind: "auto-pre-down" }),
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "red",
    }));
    expect(startup.evidence).toContain("Persisted startup context missing");
    expect(result.recovery).toEqual(expect.objectContaining({
      status: "blocked",
      actions: [],
      blocked: [
        expect.objectContaining({
          scope: "rig",
          reason: expect.stringContaining("Persisted startup context missing"),
        }),
      ],
    }));
  });

  it("running/ready node with missing startup context is a yellow caveat, not a recovery block", () => {
    const service = new RestoreCheckService(mockDeps({
      getStartupContext: () => startupContextProbe({
        status: "missing",
        evidence: "Persisted startup context missing for node node-1",
      }) as never,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
    }));
    expect(startup.evidence).toContain("Persisted startup context missing");
    expect(result.recovery).toEqual({
      status: "not_needed",
      summary: expect.stringContaining("no recovery action needed"),
      actions: [],
      blocked: [],
      unknown: [],
    });
  });

  it("non-ready node with missing required startup file is a red restore-input blocker", () => {
    const requiredPath = path.join(os.tmpdir(), "restore-check-startup-required-missing.md");
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [claudeNode({
        sessionStatus: "stopped",
        startupStatus: "failed",
        latestError: "seat crashed",
      })],
      getStartupContext: () => startupContextProbe({
        resolvedStartupFiles: [{ absolutePath: requiredPath, required: true }],
      }) as never,
      getLatestSnapshot: () => ({ id: "snap-123", kind: "auto-pre-down" }),
      exists: (p) => p !== requiredPath,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "red",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain(requiredPath);
    expect(result.recovery).toEqual(expect.objectContaining({
      status: "blocked",
      actions: [],
      blocked: [
        expect.objectContaining({
          scope: "rig",
          reason: expect.stringContaining(requiredPath),
        }),
      ],
    }));
  });

  // #261: restore-check inspects and REPORTS the paths replay will use. A stale old-install built-in or
  // shipped-spec resource is judged at the running install; red/yellow semantics are unchanged.
  it("unchanged Codex native pointer and catalog stay green in restore-check", async () => {
    const paths = { root: "/seat/codex", catalogPath: "/seat/codex/catalog.md" };
    const files = seatSkillsStartupFiles("codex", paths);
    const service = new RestoreCheckService(mockDeps({ getStartupContext: () => startupContextProbe({ runtime: "codex", resolvedStartupFiles: files }) }));
    const result = await service.checkWithStartupSelection({ noQueue: true, noHooks: true, compact: true, includeReady: true }, async () => ({ ok: true, files, guidance: [], actions: [] }));
    const check = result.checks.find(c => c.check.endsWith(".startup-context"));
    expect(check?.status).toBe("green");
    expect(check?.evidence).not.toContain("no longer selected");
    expect(files).toEqual([seatSkillsPointerStartupFile(), expect.objectContaining({ absolutePath: paths.catalogPath, deliveryHint: "send_text" })]);
  });

  it("names saved files no longer selected while keeping the exact-replay diagnosis", async () => {
    const old = { path: "old.md", absolutePath: "/spec/old.md", ownerRoot: "/spec", deliveryHint: "send_text", required: true };
    const service = new RestoreCheckService(mockDeps({ getStartupContext: () => startupContextProbe({ resolvedStartupFiles: [old] }), exists: p => p !== old.absolutePath }));
    const result = await service.checkWithStartupSelection({ noQueue: true, noHooks: true, includeReady: true }, async () => ({ ok: true, files: [], guidance: [], actions: [] }));
    const check = result.checks.find(c => c.check.endsWith(".startup-context"));
    expect(check?.evidence).toContain("no longer selected for explicit fresh launch: /spec/old.md");
    expect(check?.evidence).toContain("missing required startup file");
  });

  describe("#261 stale old-install paths are judged at the running install", () => {
    const OLD = "/old-openrig/lib/node_modules/@openrig/cli/daemon";
    const RUN_ASSETS = path.resolve(import.meta.dirname, "../assets");
    const RUN_SPECS = path.resolve(import.meta.dirname, "../specs");
    const files = [{ path: "CULTURE-default.md", absolutePath: `${OLD}/assets/guidance/CULTURE-default.md`, ownerRoot: `${OLD}/assets`, required: true }];
    const entries = [{ absolutePath: `${OLD}/specs/agents/shared/runtime/claude-settings.fragment.json`, sourcePath: `${OLD}/specs/agents/shared`, effectiveId: "shared:claude-default-settings", category: "runtime_resource" }];
    const stoppedNode = () => claudeNode({ sessionStatus: "stopped", startupStatus: "failed", latestError: "seat crashed" });

    it("old install removed, current present: green, and evidence names only the running paths", () => {
      const service = new RestoreCheckService(mockDeps({
        getNodeInventory: () => [stoppedNode()],
        getStartupContext: () => startupContextProbe({ resolvedStartupFiles: files, projectionEntries: entries }) as never,
        getLatestSnapshot: () => ({ id: "snap-261", kind: "auto-pre-down" }),
        exists: (p) => !p.startsWith("/old-openrig"),
      }));
      const startup = (service.check({ noQueue: true, noHooks: true }) as any).checks.find((c: { check: string }) => c.check === "seat.dev-impl@test-rig.startup-context");
      expect(startup.status).toBe("green");
      expect(startup.evidence).toContain(path.join(RUN_ASSETS, "guidance", "CULTURE-default.md"));
      expect(startup.evidence).toContain(path.join(RUN_SPECS, "agents", "shared", "runtime", "claude-settings.fragment.json"));
      expect(startup.evidence).not.toContain("/old-openrig");
    });

    it("current built-in genuinely missing on a non-ready seat: still red, reporting the running path", () => {
      const runningCulture = path.join(RUN_ASSETS, "guidance", "CULTURE-default.md");
      const service = new RestoreCheckService(mockDeps({
        getNodeInventory: () => [stoppedNode()],
        getStartupContext: () => startupContextProbe({ resolvedStartupFiles: files }) as never,
        getLatestSnapshot: () => ({ id: "snap-261", kind: "auto-pre-down" }),
        exists: (p) => !p.startsWith("/old-openrig") && p !== runningCulture,
      }));
      const startup = (service.check({ noQueue: true, noHooks: true }) as any).checks.find((c: { check: string }) => c.check === "seat.dev-impl@test-rig.startup-context");
      expect(startup.status).toBe("red");
      expect(startup.evidence).toContain(runningCulture);
      expect(startup.remediation).toContain(runningCulture);
      expect(startup.evidence).not.toContain("/old-openrig");
    });

    it("shipped-spec rig culture: stale old path is judged at the running specs (green when present, red naming it when missing)", () => {
      const culture = [{ path: "culture/CULTURE.md", absolutePath: `${OLD}/specs/rigs/launch/kernel/culture/CULTURE.md`, ownerRoot: `${OLD}/specs/rigs/launch/kernel`, required: true }];
      const runningCulture = path.join(RUN_SPECS, "rigs", "launch", "kernel", "culture", "CULTURE.md");
      const check = (exists: (p: string) => boolean) => (new RestoreCheckService(mockDeps({
        getNodeInventory: () => [stoppedNode()],
        getStartupContext: () => startupContextProbe({ resolvedStartupFiles: culture }) as never,
        getLatestSnapshot: () => ({ id: "snap-261", kind: "auto-pre-down" }),
        exists,
      })).check({ noQueue: true, noHooks: true }) as any).checks.find((c: { check: string }) => c.check === "seat.dev-impl@test-rig.startup-context");
      const present = check((p) => !p.startsWith("/old-openrig"));
      expect(present.status).toBe("green");
      expect(present.evidence).toContain(runningCulture);
      const missing = check((p) => !p.startsWith("/old-openrig") && p !== runningCulture);
      expect(missing.status).toBe("red");
      expect(missing.evidence).toContain(runningCulture);
      expect(missing.evidence).not.toContain("/old-openrig");
    });

    it("current built-in missing on a running/ready seat stays yellow (red/yellow rule unchanged)", () => {
      const runningCulture = path.join(RUN_ASSETS, "guidance", "CULTURE-default.md");
      const service = new RestoreCheckService(mockDeps({
        getStartupContext: () => startupContextProbe({ resolvedStartupFiles: files }) as never,
        exists: (p) => !p.startsWith("/old-openrig") && p !== runningCulture,
      }));
      const startup = (service.check({ noQueue: true, noHooks: true }) as any).checks.find((c: { check: string }) => c.check === "seat.dev-impl@test-rig.startup-context");
      expect(startup.status).toBe("yellow");
    });

    it("a missing custom file with a built-in basename is reported as stored, still red on a non-ready seat", () => {
      const custom = [{ path: "CULTURE-default.md", absolutePath: "/user-rig/CULTURE-default.md", ownerRoot: "/user-rig", required: true }];
      const service = new RestoreCheckService(mockDeps({
        getNodeInventory: () => [stoppedNode()],
        getStartupContext: () => startupContextProbe({ resolvedStartupFiles: custom }) as never,
        getLatestSnapshot: () => ({ id: "snap-261", kind: "auto-pre-down" }),
        exists: (p) => p !== "/user-rig/CULTURE-default.md",
      }));
      const startup = (service.check({ noQueue: true, noHooks: true }) as any).checks.find((c: { check: string }) => c.check === "seat.dev-impl@test-rig.startup-context");
      expect(startup.status).toBe("red");
      expect(startup.evidence).toContain("/user-rig/CULTURE-default.md");
    });
  });

  it("running/ready node with missing required startup file is a yellow caveat", () => {
    const requiredPath = path.join(os.tmpdir(), "restore-check-startup-required-ready-missing.md");
    const service = new RestoreCheckService(mockDeps({
      getStartupContext: () => startupContextProbe({
        resolvedStartupFiles: [{ absolutePath: requiredPath, required: true }],
      }) as never,
      exists: (p) => p !== requiredPath,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain(requiredPath);
    expect(result.recovery.status).toBe("not_needed");
  });

  it("missing optional startup file is a yellow caveat", () => {
    const optionalPath = path.join(os.tmpdir(), "restore-check-startup-optional-missing.md");
    const service = new RestoreCheckService(mockDeps({
      getStartupContext: () => startupContextProbe({
        resolvedStartupFiles: [{ absolutePath: optionalPath, required: false }],
      }) as never,
      exists: (p) => p !== optionalPath,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain(optionalPath);
  });

  it("missing projection-entry source path is a yellow caveat, not a blocker", () => {
    const projectionPath = path.join(os.tmpdir(), "restore-check-projection-source-missing.md");
    const service = new RestoreCheckService(mockDeps({
      getStartupContext: () => startupContextProbe({
        projectionEntries: [{ absolutePath: projectionPath, effectiveId: "openrig-user", category: "guidance" }],
      }) as never,
      exists: (p) => p !== projectionPath,
    }));

    const result = service.check({ noQueue: true, noHooks: true }) as any;
    const startup = result.checks.find((check: { check: string }) => check.check === "seat.dev-impl@test-rig.startup-context");

    expect(startup).toEqual(expect.objectContaining({
      status: "yellow",
      remediationSafe: false,
    }));
    expect(startup.evidence).toContain(projectionPath);
    expect(result.recovery.status).toBe("not_needed");
  });

  it("stopped rig without a usable snapshot is unknown because auto-rehydrate is not inspected", () => {
    const service = new RestoreCheckService(mockDeps({
      hasSnapshot: () => false,
      getNodeInventory: () => [claudeNode({
        canonicalSessionName: "dev-impl@test-rig",
        sessionStatus: "stopped",
        startupStatus: "failed",
        tmuxAttachCommand: null,
      })],
      getLatestSnapshot: () => null,
      getRestoreInputs: () => ({ unavailable: "No usable snapshot; current-state auto-rehydrate is not inspected" }),
    }));

    const result = service.check({ noHooks: true }) as any;

    // With restore's inputs unreadable, what restore does with the stopped seat is unknown (a caveat), so the unknown
    // restore input decides the aggregate, and stays named.
    expect(result.readiness.status).toBe("unknown");
    expect(result.rigs[0].status).toBe("unknown");
    expect(result.recovery).toEqual({
      status: "unknown",
      summary: expect.stringContaining("1 unknown"),
      actions: [],
      unknown: [
        expect.objectContaining({
          scope: "rig",
          rigId: "rig-1",
          rigName: "test-rig",
          reason: expect.stringContaining("auto-rehydrate is not inspected"),
        }),
      ],
      blocked: [],
    });
  });

  it("stopped infrastructure node is represented in readiness and prevents ready", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [{
        rigId: "rig-1", rigName: "test-rig", logicalId: "infra.board",
        podId: "infra", podNamespace: "infra",
        canonicalSessionName: "infra-board@test-rig",
        nodeKind: "infrastructure", runtime: "terminal",
        sessionStatus: "stopped", startupStatus: "ready",
        tmuxAttachCommand: null, latestError: null,
      } as NodeInventoryEntry],
    }));

    const result = service.check({ noHooks: true }) as any;

    expect(result.readiness.status).toBe("not_ready");
    expect(result.readiness.blockingRigCount).toBe(1);
    expect(result.rigs[0]).toEqual(expect.objectContaining({
      expectedNodes: 1,
      runningReadyNodes: 0,
      blockedNodes: 1,
      status: "not_ready",
    }));
    expect(result.rigs[0].blockingChecks.some((check: { check: string }) => check.check.includes("readiness"))).toBe(true);
    expect(result.repairPacket?.some((step: { blocking: boolean; safe: boolean }) => step.blocking && step.safe === false)).toBe(true);
  });

  it("running infrastructure node counts ready while transcript-exempt", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [{
        nodeId: "node-1",
        rigId: "rig-1", rigName: "test-rig", logicalId: "infra.board",
        podId: "infra", podNamespace: "infra",
        canonicalSessionName: "infra-board@test-rig",
        nodeKind: "infrastructure", runtime: "terminal",
        sessionStatus: "running", startupStatus: "ready",
        tmuxAttachCommand: "tmux attach -t infra-board@test-rig", latestError: null,
      } as NodeInventoryEntry],
    }));

    const result = service.check({ noHooks: true }) as any;

    expect(result.verdict).toBe("restorable");
    expect(result.readiness.status).toBe("ready");
    expect(result.rigs[0]).toEqual(expect.objectContaining({
      expectedNodes: 1,
      runningReadyNodes: 1,
      blockedNodes: 0,
      caveatNodes: 0,
    }));
    const transcript = result.checks.find((check: { check: string }) => check.check === "seat.infra-board@test-rig.transcript");
    expect(transcript.status).toBe("green");
  });

  it("missing canonical session identity blocks ready", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [{
        rigId: "rig-1", rigName: "test-rig", logicalId: "dev.impl",
        podId: "dev", podNamespace: "dev",
        canonicalSessionName: null,
        nodeKind: "agent", runtime: "claude-code",
        sessionStatus: "running", startupStatus: "ready",
        tmuxAttachCommand: null, latestError: null,
      } as NodeInventoryEntry],
    }));

    const result = service.check({ noHooks: true }) as any;

    expect(result.readiness.status).toBe("not_ready");
    expect(result.rigs[0].blockingChecks.some((check: { check: string; evidence: string }) => (
      check.check.includes("readiness") && check.evidence.includes("canonical session")
    ))).toBe(true);
  });

  // --- Rig filter ---

  it("--rig filters to named rig only", () => {
    const service = new RestoreCheckService(mockDeps({
      listRigs: () => [
        { rigId: "rig-1", name: "rig-a" },
        { rigId: "rig-2", name: "rig-b" },
      ],
    }));
    const result = service.check({ rig: "rig-a" });
    // Only rig-specific + seat checks present — no rig-b contamination
    const rigSpecificChecks = result.checks.filter((c) => c.check.startsWith("rig.") || c.check.startsWith("seat."));
    expect(rigSpecificChecks.length).toBeGreaterThan(0);
    expect(rigSpecificChecks.some((c) => c.check.includes("rig-b"))).toBe(false);
  });

  it("--rig with unknown name produces red", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ rig: "nonexistent" });
    expect(result.verdict).toBe("not_restorable");
    const notFound = result.checks.find((c) => c.check.includes("nonexistent"));
    expect(notFound?.status).toBe("red");
  });

  // --- JSON shape ---

  it("restorable result has repairPacket null", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });
    expect(result.verdict).toBe("restorable");
    expect(result.repairPacket).toBeNull();
  });

  it("not_restorable result includes blocking repair steps with explicit severity", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running" }),
    }));

    const result = service.check({ noHooks: true });

    expect(result.verdict).toBe("not_restorable");
    expect(result.repairPacket).toEqual([
      expect.objectContaining({
        step: 1,
        command: "Start the daemon with: rig daemon start",
        rationale: "Daemon not running",
        blocking: true,
        safe: expect.any(Boolean),
      }),
    ]);
  });

  it("restorable_with_caveats result includes non-blocking repair steps with prose actions", () => {
    const service = new RestoreCheckService(mockDeps({
      exists: (p) => !p.includes(".log"),
    }));

    const result = service.check({ noHooks: true });

    expect(result.verdict).toBe("restorable_with_caveats");
    expect(result.repairPacket).toEqual([
      expect.objectContaining({
        step: 1,
        command: "Transcript will be created on next session launch",
        rationale: expect.stringContaining("Transcript missing"),
        blocking: false,
        safe: expect.any(Boolean),
      }),
    ]);
  });

  it("repairPacket orders blockers before caveats and keeps 1-indexed steps", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running" }),
      hasSnapshot: () => false,
    }));

    const result = service.check({ noHooks: true });
    const packet = result.repairPacket as Array<{ step: number; command: string; blocking: boolean }> | null;

    expect(packet).not.toBeNull();
    expect(packet?.map((entry) => entry.step)).toEqual([1, 2]);
    expect(packet?.[0]).toEqual(expect.objectContaining({
      command: "Start the daemon with: rig daemon start",
      blocking: true,
    }));
    expect(packet?.[1]).toEqual(expect.objectContaining({
      command: "Create a snapshot with: rig snapshot <rigId>",
      blocking: false,
    }));
  });

  it("unknown result includes restore-blocking probe repair steps without changing verdict", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => { throw new Error("socket unavailable"); },
    }));

    const result = service.check({});

    expect(result.verdict).toBe("unknown");
    expect(result.repairPacket).toEqual([
      expect.objectContaining({
        step: 1,
        command: "Start the daemon with: rig daemon start",
        rationale: expect.stringContaining("unable to determine state"),
        blocking: true,
        safe: expect.any(Boolean),
      }),
    ]);
  });

  it("every check has check/status/evidence/remediation fields", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({});
    for (const check of result.checks) {
      expect(typeof check.check).toBe("string");
      expect(["green", "yellow", "red"]).toContain(check.status);
      expect(typeof check.evidence).toBe("string");
      expect(typeof check.remediation).toBe("string");
    }
  });

  // --- Slice 2: repair packet ---

  it("not_restorable verdict has repairPacket with blocking:true entries for red checks", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running" }),
    }));
    const result = service.check({ noQueue: true, noHooks: true });

    expect(result.verdict).toBe("not_restorable");
    expect(result.repairPacket).not.toBeNull();
    expect(result.repairPacket!.length).toBeGreaterThan(0);

    const blocker = result.repairPacket!.find((s) => s.blocking);
    expect(blocker).toBeDefined();
    expect(blocker!.step).toBe(1);
    expect(typeof blocker!.command).toBe("string");
    expect(blocker!.command.length).toBeGreaterThan(0);
    expect(typeof blocker!.rationale).toBe("string");
    // Daemon start is a mutating action → safe: false
    expect(blocker!.safe).toBe(false);
    expect(blocker!.blocking).toBe(true);
  });

  it("restorable_with_caveats has repairPacket with blocking:false entries for yellow checks", () => {
    const service = new RestoreCheckService(mockDeps({ hasSnapshot: () => false }));
    const result = service.check({ noQueue: true, noHooks: true });

    expect(result.verdict).toBe("restorable_with_caveats");
    expect(result.repairPacket).not.toBeNull();

    const caveat = result.repairPacket!.find((s) => !s.blocking);
    expect(caveat).toBeDefined();
    // Snapshot creation is a mutating action → safe: false
    expect(caveat!.safe).toBe(false);
    expect(caveat!.blocking).toBe(false);
  });

  it("restorable verdict has repairPacket null (nothing to repair)", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });

    expect(result.verdict).toBe("restorable");
    expect(result.repairPacket).toBeNull();
  });

  it("repair packet orders blockers before caveats with 1-indexed steps", () => {
    // Red daemon + yellow missing snapshot = blocker first, caveat second
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => ({ healthy: false, evidence: "Daemon not running" }),
      hasSnapshot: () => false,
    }));
    const result = service.check({ noQueue: true, noHooks: true });

    expect(result.repairPacket).not.toBeNull();
    const steps = result.repairPacket!;
    expect(steps.length).toBeGreaterThanOrEqual(2);
    // First entry should be a blocker (daemon red)
    expect(steps[0]!.blocking).toBe(true);
    expect(steps[0]!.step).toBe(1);
    // Last entry should be a caveat (snapshot yellow)
    const lastCaveat = steps.find((s) => !s.blocking);
    expect(lastCaveat).toBeDefined();
    // Steps are sequential
    for (let i = 0; i < steps.length; i++) {
      expect(steps[i]!.step).toBe(i + 1);
    }
  });

  it("unknown verdict has repairPacket with blocking:true entries", () => {
    const service = new RestoreCheckService(mockDeps({
      listRigs: () => { throw new Error("database locked"); },
    }));
    const result = service.check({});

    expect(result.verdict).toBe("unknown");
    expect(result.repairPacket).not.toBeNull();
    const entry = result.repairPacket![0]!;
    expect(entry.blocking).toBe(true);
  });

  it("repair entry command contains prose remediation, not shell command prefix", () => {
    const service = new RestoreCheckService(mockDeps({ hasSnapshot: () => false }));
    const result = service.check({ noQueue: true, noHooks: true });

    expect(result.repairPacket).not.toBeNull();
    const snapshotStep = result.repairPacket!.find((s) => s.rationale.includes("snapshot"));
    expect(snapshotStep).toBeDefined();
    // Command is prose guidance, not prefixed with $ or auto-executable
    expect(snapshotStep!.command).not.toMatch(/^\$/);
    expect(snapshotStep!.command.length).toBeGreaterThan(0);
  });

  it("omitted remediationSafe defaults to safe:false (conservative)", () => {
    // getNodeInventory throw has remediation "Check daemon status" with no
    // explicit remediationSafe — conservative default must produce safe:false
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => { throw new Error("query timeout"); },
    }));
    const result = service.check({});

    expect(result.verdict).toBe("unknown");
    expect(result.repairPacket).not.toBeNull();
    const entry = result.repairPacket!.find((s) => s.rationale.includes("query timeout"));
    expect(entry).toBeDefined();
    // Omitted remediationSafe → safe:false (conservative default)
    expect(entry!.safe).toBe(false);
    expect(entry!.blocking).toBe(true);
  });

  it("new readiness repair steps preserve blocking severity versus execution safety", () => {
    const service = new RestoreCheckService(mockDeps({
      getNodeInventory: () => [{
        rigId: "rig-1", rigName: "test-rig", logicalId: "dev.impl",
        podId: "dev", podNamespace: "dev",
        canonicalSessionName: "dev-impl@test-rig",
        nodeKind: "agent", runtime: "claude-code",
        sessionStatus: "stopped", startupStatus: "failed",
        tmuxAttachCommand: null, latestError: "launch failed",
      } as NodeInventoryEntry],
    }));

    const result = service.check({ noHooks: true });
    const readinessRepair = result.repairPacket?.find((step) => step.rationale.includes("not running/ready"));

    expect(readinessRepair).toEqual(expect.objectContaining({
      blocking: true,
      safe: false,
    }));
  });

  // --- H62 absence proofs ---

  it("result has no top-level fullyBack field", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true }) as Record<string, unknown>;
    expect("fullyBack" in result).toBe(false);
  });

  it("result has no top-level assertion field", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true }) as Record<string, unknown>;
    expect("assertion" in result).toBe(false);
  });

  it("per-rig status uses readiness vocabulary, not fully_back/not_fully_back", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });
    for (const rig of result.rigs) {
      expect(["ready", "ready_with_caveats", "not_ready", "unknown"]).toContain(rig.status);
      expect(rig.status).not.toBe("fully_back");
      expect(rig.status).not.toBe("not_fully_back");
    }
  });

  // --- H62 continuity assertions ---

  it("continuity is always not_proven in v1 with populated unprovenCapabilities", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });
    expect(result.continuity.status).toBe("not_proven");
    expect(result.continuity.evidence).toBeTruthy();
    expect(result.continuity.unprovenCapabilities.length).toBeGreaterThan(0);
    expect(result.continuity.unprovenCapabilities).toContain("provider_session_resume");
    expect(result.continuity.unprovenCapabilities).toContain("context_window_preservation");
    expect(result.continuity.unprovenCapabilities).toContain("interrupted_work_functional_resume");
  });

  it("all-green observable rig still has continuity not_proven", () => {
    const service = new RestoreCheckService(mockDeps());
    const result = service.check({ noHooks: true });
    expect(result.readiness.status).toBe("ready");
    expect(result.continuity.status).toBe("not_proven");
  });

  it("unknown/probe-error result has continuity not_proven", () => {
    const service = new RestoreCheckService(mockDeps({
      probeDaemonHealth: () => { throw new Error("socket unavailable"); },
    }));
    const result = service.check({});
    expect(result.readiness.status).toBe("unknown");
    expect(result.continuity.status).toBe("not_proven");
  });
});
