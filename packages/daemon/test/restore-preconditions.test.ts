import { describe, expect, it, vi } from "vitest";
import { validatePreRestore } from "../src/domain/restore-preconditions.js";
import { RestoreCheckService, type RestoreCheckDeps, type NodeInventoryEntry } from "../src/domain/restore-check-service.js";
import type { SnapshotData, RigServicesRecord } from "../src/domain/types.js";

function data(): SnapshotData {
  return {
    rig: { id: "rig-1", name: "test-rig", createdAt: "", updatedAt: "" },
    nodes: [{ id: "node-1", logicalId: "seat", cwd: "/project" }],
    sessions: [], edges: [], checkpoints: {},
    nodeStartupContext: { "node-1": {
      runtime: "claude-code", projectionEntries: [], startupActions: [],
      resolvedStartupFiles: [{ path: "notes.md", ownerRoot: "/owner", absolutePath: "/files/notes.md", required: true }],
    } },
  } as SnapshotData;
}

function services(): RigServicesRecord {
  return { rigId: "rig-1", kind: "compose", specJson: "{}", rigRoot: "/services", composeFile: "/services/compose.yaml", projectName: "test", latestReceiptJson: null, createdAt: "", updatedAt: "" };
}

function node(rigId = "rig-1", running = false): NodeInventoryEntry {
  return {
    nodeId: "node-1", logicalId: "seat", rigId, rigName: rigId,
    podId: null, canonicalSessionName: `seat@${rigId}`, nodeKind: "infrastructure", runtime: "terminal",
    sessionStatus: running ? "running" : "exited", startupStatus: "ready", tmuxAttachCommand: null, latestError: null,
  };
}

function deps(overrides: Partial<RestoreCheckDeps> = {}): RestoreCheckDeps {
  return {
    listRigs: () => [{ rigId: "rig-1", name: "test-rig" }],
    getNodeInventory: () => [node()],
    getStartupContext: () => ({ status: "ok", runtime: "terminal", resolvedStartupFiles: [], projectionEntries: [] }),
    hasSnapshot: () => true,
    getRestoreInputs: () => ({ snapshot: { id: "chosen-snapshot", kind: "manual", data: data() }, servicesRecord: services() }),
    probeDaemonHealth: () => ({ healthy: true, evidence: "Daemon running" }),
    exists: () => true,
    readFile: () => JSON.stringify({ schemaVersion: 1, daemonBootstrap: { declared: true, mechanism: "service", evidence: "fixture" }, supportingInfra: [] }),
    ...overrides,
  };
}

const cases = [
  ["/owner", "startup_owner_root_missing", "Required startup file owner root is missing for seat: /owner", "Restore the agent/source root or capture a new snapshot with reachable startup context."],
  ["/services", "service_rig_root_missing", "Service rig root is missing: /services", "Restore the service rig root or update the services record before retrying restore."],
  ["/services/compose.yaml", "service_compose_file_missing", "Service compose file is missing: /services/compose.yaml", "Restore the compose file or update the services record before retrying restore."],
] as const;

describe("shared restore preconditions", () => {
  it("reports a saved profile cleared on the current Codex seat through restore-check", () => {
    const snapshot = data();
    snapshot.nodes[0]!.runtime = "codex";
    snapshot.nodes[0]!.codexConfigProfile = "limited";
    const current = { ...node(), runtime: "codex", codexConfigProfile: null };
    const service = new RestoreCheckService(deps({
      getNodeInventory: () => [current],
      getRestoreInputs: () => ({ snapshot: { id: "snapshot-1", kind: "manual", data: snapshot }, servicesRecord: null }),
    }));
    const check = service.check({ noHooks: true, noQueue: true }).checks.find((entry) => entry.check === "rig.test-rig.restore-preconditions");
    expect(check?.status).toBe("yellow");
    expect(check?.evidence).toContain("had Codex profile limited in this snapshot");
    expect(check?.evidence).toContain("does not prove what a prior process enforced");
    for (const profiles of [{ seat: "limited" }, {}, { seat: "other" }]) {
      expect(validatePreRestore(snapshot, { currentRuntimes: { seat: "codex" }, currentCodexProfiles: profiles }).warnings).toEqual([]);
    }
  });

  it.each(cases)("preserves the exact refusal for missing %s", (missing, code, message, remediation) => {
    const result = validatePreRestore(data(), { fsOps: { exists: (path) => path !== missing }, servicesRecord: services() });
    expect(result).toEqual({
      blockers: [{ code, severity: "critical", message, remediation, path: missing,
        ...(code === "startup_owner_root_missing"
          ? { nodeId: "node-1", logicalId: "seat", target: "notes.md" }
          : { target: code === "service_rig_root_missing" ? "services.rigRoot" : "services.composeFile" }),
      }], warnings: [],
    });
  });

  it("retains blocker order and optional-file warnings", () => {
    const snapshot = data();
    snapshot.nodeStartupContext!["node-1"]!.resolvedStartupFiles.push({ path: "optional.md", ownerRoot: "/optional", absolutePath: "/optional/file", required: false } as never);
    const result = validatePreRestore(snapshot, { fsOps: { exists: () => false }, servicesRecord: services() });
    expect(result.blockers.map((b) => b.code)).toEqual([
      "startup_owner_root_missing", "required_startup_file_missing", "service_rig_root_missing", "service_compose_file_missing",
    ]);
    expect(result.warnings).toEqual(["Restore pre-validation: optional startup file missing for seat: /optional/file"]);
  });

  it("does not validate replay-only files on native resume; explicit fresh does", () => {
    const snapshot = data();
    snapshot.sessions = [{ id: "session-1", nodeId: "node-1", status: "exited", resumeToken: "native-token", resumeType: "claude_id", restorePolicy: "resume_if_possible" }] as SnapshotData["sessions"];
    snapshot.activeSessionIdByNode = { "node-1": "session-1" };
    const opts = { fsOps: { exists: () => false }, servicesRecord: null };
    expect(validatePreRestore(snapshot, opts)).toEqual({ blockers: [], warnings: [] });
    expect(validatePreRestore(snapshot, { ...opts, freshLogicalIds: ["seat"] }).blockers.map((b) => b.code))
      .toEqual(["startup_owner_root_missing", "required_startup_file_missing"]);
  });

  it("returns the invalid_snapshot_data blocker instead of throwing when sessions is missing", () => {
    const snapshot = data();
    delete (snapshot as Partial<SnapshotData>).sessions;
    const result = validatePreRestore(snapshot, { fsOps: { exists: () => true } });
    expect(result).toEqual({
      blockers: [expect.objectContaining({ code: "invalid_snapshot_data", target: "snapshot.sessions" })],
      warnings: [],
    });
  });

  it.each([
    ["a drive with backslashes", "C:\\rigs\\team"],
    ["a drive with forward slashes", "C:/rigs/team"],
    ["a UNC share", "\\\\server\\share\\team"],
    ["a relative backslash path", ".\\team"],
    ["a parent-relative backslash path", "..\\team"],
  ])("checks Windows paths too: %s", (_style, root) => {
    const snapshot = data();
    snapshot.nodeStartupContext!["node-1"]!.resolvedStartupFiles = [
      { path: "notes.md", ownerRoot: `${root}\\owner`, absolutePath: `${root}\\files\\notes.md`, required: true } as never,
    ];
    const windowsServices = { ...services(), rigRoot: `${root}\\services`, composeFile: `${root}\\services\\compose.yaml` };
    const result = validatePreRestore(snapshot, { fsOps: { exists: () => false }, servicesRecord: windowsServices });
    expect(result.blockers.map((b) => [b.code, b.path])).toEqual([
      ["startup_owner_root_missing", `${root}\\owner`],
      ["required_startup_file_missing", `${root}\\files\\notes.md`],
      ["service_rig_root_missing", `${root}\\services`],
      ["service_compose_file_missing", `${root}\\services\\compose.yaml`],
    ]);
  });

  // #5272: restore projects a saved entry whose own path exists, even when the spec directory that selected it is gone.
  it("warns that a projection will be skipped only when the entry itself is missing", () => {
    const snapshot = data();
    const oldSpec = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs/agents/shared";
    snapshot.nodeStartupContext!["node-1"]!.projectionEntries = [
      { category: "plugin", effectiveId: "shared:openrig-core", sourceSpec: "shared", sourcePath: oldSpec, resourcePath: "p", absolutePath: "/plugins/openrig-core" },
    ] as never;
    expect(validatePreRestore(snapshot, { fsOps: { exists: (path) => path !== oldSpec } }).warnings).toEqual([]);
    const gone = validatePreRestore(snapshot, { fsOps: { exists: (path) => path !== oldSpec && path !== "/plugins/openrig-core" } });
    expect(gone.warnings).toEqual([
      `projection_drift: source root missing for seat: ${oldSpec} (projection will be skipped at startup; session continuity is unaffected)`,
      "projection_drift: entry missing for seat: /plugins/openrig-core (projection will be skipped at startup; session continuity is unaffected)",
    ]);
  });

  it("preserves the absent-service and default-existence behavior", () => {
    expect(validatePreRestore(data(), {})).toEqual({ blockers: [], warnings: [] });
  });

  // A terminal seat saved with resume_if_possible and no token relaunches fresh and replays its startup files, so a
  // missing required file blocks. That holds only while the saved and current runtime are both terminal and the
  // seat's sessions carry no resume token; otherwise main's reading stands (the seat waits, so nothing is replayed).
  describe("replay validation for a terminal seat", () => {
    function terminalSeat(token?: string): SnapshotData {
      const snapshot = data();
      (snapshot.nodes[0] as { runtime?: string }).runtime = "terminal";
      snapshot.nodeStartupContext!["node-1"]!.runtime = "terminal";
      snapshot.sessions = [{
        id: "session-1", nodeId: "node-1", status: "exited", restorePolicy: "resume_if_possible",
        ...(token ? { resumeToken: token, resumeType: "claude_id" } : { resumeToken: null, resumeType: null }),
      }] as SnapshotData["sessions"];
      snapshot.activeSessionIdByNode = { "node-1": "session-1" };
      return snapshot;
    }
    const opts = { fsOps: { exists: () => false }, servicesRecord: null };

    it("blocks on a missing required file when the seat is a terminal now too", () => {
      const result = validatePreRestore(terminalSeat(), { ...opts, currentRuntimes: { seat: "terminal" } });
      expect(result.blockers.map((b) => b.code)).toEqual(["startup_owner_root_missing", "required_startup_file_missing"]);
    });

    it.each(["claude-code", "codex"])("does not validate replay files when the seat is now %s", (current) => {
      expect(validatePreRestore(terminalSeat(), { ...opts, currentRuntimes: { seat: current } })).toEqual({ blockers: [], warnings: [] });
    });

    it("does not validate replay files when the saved sessions carry a resume token", () => {
      expect(validatePreRestore(terminalSeat("claude-thread"), { ...opts, currentRuntimes: { seat: "terminal" } }))
        .toEqual({ blockers: [], warnings: [] });
    });
  });
});

describe("restore-check consumes the shared snapshot validation", () => {
  it.each(cases)("reports %s as red with the original message, remediation and snapshot", (missing, code, message, remediation) => {
    const result = new RestoreCheckService(deps({ exists: (path) => path !== missing })).check({ compact: true, noQueue: true, noHooks: true });
    expect(result.checks.find((c) => c.check === "rig.test-rig.restore-preconditions")).toEqual({
      check: "rig.test-rig.restore-preconditions", status: "red",
      evidence: `Snapshot chosen-snapshot: ${code}: ${message}`, remediation, remediationSafe: false,
    });
    expect(result.verdict).toBe("not_restorable");
    expect(result.recovery.status).toBe("blocked");
    expect(result.recovery.actions).toEqual([]);
    expect(result.recovery.blocked[0]?.reason).toContain(message);
  });

  // A seat's own missing startup file holds only a seat restore launches; restore keeps an external CLI attachment instead,
  // so for that seat it's a named caveat, and a service input that's missing still blocks the rig.
  it("names a missing startup file of a seat restore leaves attached as a caveat, not a rig blocker", () => {
    const external = () => [{ ...node(), attachmentType: "external_cli" } as NodeInventoryEntry];
    const result = new RestoreCheckService(deps({ getNodeInventory: external, exists: (path) => path !== "/files/notes.md" }))
      .check({ compact: true, noQueue: true, noHooks: true });
    expect(result.checks.find((c) => c.check === "rig.test-rig.restore-preconditions")).toMatchObject({
      status: "yellow",
      evidence: "Snapshot chosen-snapshot: required_startup_file_missing: Required startup file is missing for seat: /files/notes.md (restore doesn't launch this seat, so this doesn't block a restore)",
    });
    expect(result.verdict).toBe("restorable_with_caveats");
    const services = new RestoreCheckService(deps({ getNodeInventory: external, exists: (path) => path !== "/services" }))
      .check({ compact: true, noQueue: true, noHooks: true });
    expect(services.checks.find((c) => c.check === "rig.test-rig.restore-preconditions")?.status).toBe("red");
  });

  it("uses yellow for warnings only and green for a completed empty result", () => {
    const snapshot = data();
    snapshot.nodeStartupContext!["node-1"]!.resolvedStartupFiles[0]!.required = false;
    const getRestoreInputs = () => ({ snapshot: { id: "optional", kind: "manual", data: snapshot }, servicesRecord: null });
    const warning = new RestoreCheckService(deps({ getRestoreInputs, exists: (path) => path !== "/files/notes.md" })).check({});
    expect(warning.checks.find((c) => c.check.endsWith("restore-preconditions"))?.status).toBe("yellow");
    const green = new RestoreCheckService(deps({ getRestoreInputs })).check({});
    expect(green.checks.find((c) => c.check.endsWith("restore-preconditions"))?.status).toBe("green");
  });

  it.each(["no usable current-occupant snapshot", "snapshot read failed"])("isolates unavailable inputs: %s", (reason) => {
    const getRestoreInputs = vi.fn((rigId: string) => {
      if (rigId === "rig-1") {
        if (reason === "snapshot read failed") throw new Error(reason);
        return { unavailable: reason };
      }
      return { snapshot: { id: "other-snapshot", kind: "manual", data: data() }, servicesRecord: null };
    });
    const result = new RestoreCheckService(deps({
      listRigs: () => [{ rigId: "rig-1", name: "broken" }, { rigId: "rig-2", name: "healthy" }],
      getNodeInventory: (id) => [node(id)], getRestoreInputs,
    })).check({ noQueue: true, noHooks: true });
    expect(getRestoreInputs).toHaveBeenCalledTimes(2);
    // No stopped seat blocks (restore brings each back from its saved startup context), so the unavailable inputs make
    // the verdict unknown; the rigs stay isolated below.
    expect(result.verdict).toBe("unknown");
    expect(result.rigs.find((r) => r.rigId === "rig-1")?.status).toBe("unknown");
    expect(result.rigs.find((r) => r.rigId === "rig-2")?.status).not.toBe("unknown");
    expect(result.recovery.unknown[0]?.reason).toContain(reason);
    expect(result.recovery.actions.map((a) => a.rigId)).toEqual(["rig-2"]);
    expect(result.checks.find((c) => c.check === "rig.healthy.restore-preconditions")?.status).toBe("green");
  });

  it("skips added reads only for all-ready recovery polls, never an explicit check", () => {
    const getRestoreInputs = vi.fn(deps().getRestoreInputs);
    const service = new RestoreCheckService(deps({ getRestoreInputs, getNodeInventory: () => [node("rig-1", true)] }));
    expect(service.check({ recoveryOnly: true }).recovery.status).toBe("not_needed");
    expect(getRestoreInputs).not.toHaveBeenCalled();
    service.check({});
    expect(getRestoreInputs).toHaveBeenCalledTimes(1);
  });

  // #4042: a seat attached from an outside program (rig attach) is left attached by restore, so a routine poll of a rig whose
  // other seats are ready adds no reads for it, as it didn't while its record read running.
  it("adds no reads to a recovery poll for a seat attached from an outside program", () => {
    const attached: NodeInventoryEntry = { ...node("rig-1", true), nodeId: "node-2", logicalId: "desk", canonicalSessionName: "desk@rig-1",
      sessionStatus: "attached", attachmentType: "external_cli" };
    const getRestoreInputs = vi.fn(deps().getRestoreInputs);
    const service = new RestoreCheckService(deps({ getRestoreInputs, getNodeInventory: () => [node("rig-1", true), attached] }));
    expect(service.check({ recoveryOnly: true }).recovery.status).toBe("not_needed");
    expect(getRestoreInputs).not.toHaveBeenCalled();
    // An explicit check names it, and a missing startup context doesn't block its rig: restore leaves it attached.
    const missing = new RestoreCheckService(deps({ getNodeInventory: () => [node("rig-1", true), attached],
      getStartupContext: (nodeId) => nodeId === "node-2" ? { status: "missing", evidence: "No startup context recorded" } : deps().getStartupContext(nodeId) }));
    const checks = missing.check({}).checks.filter((c) => c.check.startsWith("seat.desk@rig-1."));
    expect(checks.find((c) => c.check === "seat.desk@rig-1.startup-context")?.status).toBe("yellow");
    expect(checks.filter((c) => c.status === "red")).toEqual([]);
  });

  it("validates mixed and empty rigs even in recovery-only mode", () => {
    for (const nodes of [[], [node("rig-1", true), node("rig-1", false)]]) {
      const getRestoreInputs = vi.fn(deps().getRestoreInputs);
      new RestoreCheckService(deps({ getRestoreInputs, getNodeInventory: () => nodes })).check({ recoveryOnly: true });
      expect(getRestoreInputs).toHaveBeenCalledTimes(1);
    }
  });
});
