import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { completeCommand } from "../src/commands/completion.js";
import { DaemonClient } from "../src/daemon-client.js";
import { parseCommand } from "../src/grammar.js";
import { hydrateSnapshot } from "../src/hydrate.js";
import { renderScreen } from "../src/render.js";
import { computeExplorerRows, createViewState } from "../src/state.js";
import { rowStatusGlyph, statusGlyph } from "../src/topology/glyphs.js";
import { displayTime } from "../src/time.js";

// Fixtures mirror the SERVED shapes traced firsthand at 5f3b5bd4 (Phase-2
// endpoint-shape survey): real field names, real enum values, real evidence
// strings — fixture realism is the point (a text-only stub would false-green).

const FIXTURES: Record<string, unknown> = {
  "/healthz": { ok: true, selfHostId: "mm2-openrig1" },
  "/api/hosts": { ownName: "localhost", selected: "local", hosts: [] },
  "/api/health?limit=200": {
    schema: "openrig.health-list/v0alpha1",
    evaluatedAt: "2026-09-05T12:00:00.000Z",
    total: 1,
    limit: 200,
    truncated: false,
    records: [{
      schema: "openrig.health/v0alpha1",
      id: "health-context-dev-impl",
      detector: "context.pressure",
      category: "context",
      scope: { type: "seat", rigId: "01JRIG", seatId: "01JNODEIMPL" },
      severity: "warning",
      confidence: "high",
      status: "active",
      startedAt: "2026-09-05T11:50:00.000Z",
      lastObservedAt: "2026-09-05T11:59:00.000Z",
      window: { source: "context-usage", startedAt: "2026-09-04T12:00:00.000Z", endedAt: "2026-09-05T12:00:00.000Z", limit: 3, retentionSeconds: 86400 },
      freshness: { state: "fresh", evaluatedAt: "2026-09-05T12:00:00.000Z", newestSourceAt: "2026-09-05T11:59:00.000Z", maxAgeSeconds: 600, ageSeconds: 60 },
      summary: "Seat context utilization reached 96%.",
      evidence: [{ type: "context-usage", sourceOrder: 0, observedAt: "2026-09-05T11:59:00.000Z", nodeId: "01JNODEIMPL", sessionId: "session-1", usedPercentage: 96, available: true, fresh: true }],
      threshold: "fresh context utilization >= 95% (critical at >= 99%)",
      explanation: "The latest sample reports 96% utilization.",
      suggestedInspection: "Inspect the seat's context source, recency, and continuity state.",
      indeterminateReason: null,
    }],
  },
  "/api/rigs/summary": [
    { id: "01JRIG", name: "myrig", nodeCount: 4, hasServices: false, latestSnapshotAt: null, latestSnapshotId: null, archivedAt: null, lifecycleState: "running" },
    { id: "01JDOWN", name: "downrig", nodeCount: 2, hasServices: false, latestSnapshotAt: null, latestSnapshotId: null, archivedAt: null, lifecycleState: "recoverable" },
  ],
  "/api/rigs/01JDOWN/nodes": [],
  "/api/rigs/01JDOWN/spec.json": { schemaVersion: 1, name: "downrig", version: "0.1.0", nodes: [], edges: [] },
  // myrig reads running, but one of its seats doesn't: the TUI reads its rig-status for seats restore keeps down.
  "/api/rigs/01JRIG/status": {
    rigId: "01JRIG", rigName: "myrig", isKernel: false, status: "running", seatsTotal: 2, seatsRunning: 1,
    recoverable: false, perSeat: [], src: [],
  },
  "/api/rigs/01JDOWN/status": {
    rigId: "01JDOWN", rigName: "downrig", isKernel: false, status: "down", seatsTotal: 2, seatsRunning: 0,
    recoverable: true, perSeat: [], src: ["ps: 0/2 running · lifecycle=recoverable"],
  },
  "/api/specs/library/a1/review": {
    sourceState: "library_item", kind: "rig", name: "myrig", version: "0.2",
    format: "pod_aware",
    pods: [{
      id: "dev", label: "Development",
      members: [
        { id: "impl", agentRef: "local:../../../agents/development/implementer", runtime: "codex", profile: "default" },
        { id: "qa", agentRef: "qa-agent", runtime: "codex", profile: "default" },
      ],
      edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
    }],
    edges: [{ from: "dev.impl", to: "review.r1", kind: "collaborates_with" }],
    graph: { nodes: [], edges: [] }, raw: "name: myrig",
    libraryEntryId: "a1", sourcePath: "/s/rig.yaml",
  },
  "/api/specs/library/a2/review": {
    sourceState: "library_item", kind: "agent", name: "implementer", version: "0.1.0",
    description: "Implements locked slices",
    profiles: [{ name: "default" }],
    resources: { skills: [], guidance: ["guidance.md"], plugins: ["openrig-core"], subagents: ["reviewer"] },
    startup: { files: [{ path: "STARTUP.md", required: true }], actions: [] },
    raw: [
      "name: implementer",
      "defaults:",
      "  runtime: claude-code",
      "profiles:",
      "  default:",
      "    uses:",
      "      skills: [using-superpowers, tdd]",
    ].join("\n"),
  },
  "/api/rigs/01JRIG/nodes": [
    {
      nodeId: "01JNODEIMPL", rigId: "01JRIG", rigName: "myrig", logicalId: "dev.impl", podId: "01JPOD", podNamespace: "dev",
      role: "implementer", canonicalSessionName: "dev-impl@myrig", nodeKind: "agent", runtime: "claude-code",
      sessionStatus: "running", startupStatus: "ready", restoreOutcome: "resumed", oriented: "verified",
      terminalActive: false, lastActivityAt: "2026-08-02T09:15:00.000Z",
      lifecycleState: "running", occupantLifecycle: "active", continuityOutcome: null, handoverResult: null,
      previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null,
      recoveryGuidance: null, latestError: null, model: null, agentRef: "implementer", profile: "default",
      resolvedSpecName: "implementer", resolvedSpecVersion: "0.1.0", resolvedSpecHash: "ab12", cwd: "/repo",
      restorePolicy: "resume_if_possible", resumeType: "native", resumeToken: "sess-abc", startupCompletedAt: null,
      contextUsage: { availability: "known", reason: null, source: "claude_statusline_json", usedPercentage: 42.5, remainingPercentage: 57.5, contextWindowSize: 200000, totalInputTokens: 120345, totalOutputTokens: 8422, currentUsage: null, transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: true },
      hasAssignedWork: true, pendingWorkCount: 2,
    },
    {
      nodeId: "01JNODEQA", rigId: "01JRIG", rigName: "myrig", logicalId: "dev.qa", podId: "01JPOD", podNamespace: "dev",
      role: "qa", canonicalSessionName: "dev-qa@myrig", nodeKind: "agent", runtime: "codex",
      sessionStatus: null, startupStatus: null, restoreOutcome: "n-a", oriented: "n-a",
      terminalActive: null, lastActivityAt: null,
      lifecycleState: "detached", occupantLifecycle: "unknown", continuityOutcome: null, handoverResult: null,
      previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null,
      recoveryGuidance: null, latestError: null, model: null, agentRef: "qa", profile: "default",
      resolvedSpecName: "qa-agent", resolvedSpecVersion: null, resolvedSpecHash: null, cwd: null,
      restorePolicy: null, resumeType: null, resumeToken: null, startupCompletedAt: null,
      contextUsage: { availability: "unknown", reason: "missing_sidecar", source: null, usedPercentage: null, remainingPercentage: null, contextWindowSize: null, totalInputTokens: null, totalOutputTokens: null, currentUsage: null, transcriptPath: null, sessionId: null, sessionName: null, sampledAt: null, fresh: false },
      hasAssignedWork: false, pendingWorkCount: 0,
    },
    { rigId: "01JRIG", rigName: "myrig", logicalId: "svc.db", podId: null, podNamespace: null, role: null, canonicalSessionName: null, nodeKind: "infrastructure", runtime: null, sessionStatus: null, startupStatus: null, restoreOutcome: "n-a", oriented: "n-a", lifecycleState: "running", occupantLifecycle: "unknown", continuityOutcome: null, handoverResult: null, previousOccupant: null, handoverAt: null, tmuxAttachCommand: null, resumeCommand: null, recoveryGuidance: null, latestError: null, model: null, agentRef: null, profile: null, resolvedSpecName: null, resolvedSpecVersion: null, resolvedSpecHash: null, cwd: null, restorePolicy: null, resumeType: null, resumeToken: null, startupCompletedAt: null },
  ],
  // slice-17: the topology view consumes the DECLARED graph read — the
  // closed route enumeration gains the row; assertions below are unchanged
  "/api/rigs/01JRIG/graph": { nodes: [], edges: [] },
  "/api/rigs/01JDOWN/graph": { nodes: [], edges: [] },
  "/api/rigs/01JRIG/spec.json": {
    version: "0.2", name: "myrig",
    pods: [{ id: "dev", label: "Development", members: [{ id: "impl", agentRef: "local:../../../agents/development/implementer", profile: "default", runtime: "claude-code", cwd: "/repo" }, { id: "qa", agentRef: "qa-agent", profile: "default", runtime: "codex", cwd: "/repo" }], edges: [] }],
    edges: [],
  },
  "/api/specs/library": [
    { id: "a1", kind: "rig", name: "myrig", version: "0.2", sourceType: "user_file", sourcePath: "/s/rig.yaml", relativePath: "rig.yaml", updatedAt: "2026-08-01T00:00:00.000Z" },
    { id: "a2", kind: "agent", name: "implementer", version: "0.1.0", sourceType: "builtin", sourcePath: "/s/implementer.yaml", relativePath: "agents/implementer.yaml", updatedAt: "2026-08-01T00:00:00.000Z" },
    { id: "a3", kind: "workflow", name: "conveyor", version: "0.3.0", sourceType: "user_file", sourcePath: "/s/conveyor.yaml", relativePath: "workflows/conveyor.yaml", updatedAt: "2026-08-01T00:00:00.000Z", isBuiltIn: false, rolesCount: 4, stepsCount: 9, status: "valid", errorMessage: null },
  ],
  "/api/review/fleet": {
    scope: "rig",
    needsYou: {
      items: [
        { source: "agent", identity: "qitem-2026080201", summary: "approve slice 11 proof", leg: "human-routed", where: "human@kernel", ageIso: "2026-08-02T08:40:00.000Z", priority: "high", tier: "human-gate", evidenceRef: "proof/qa.md", unblocks: null, qitemId: "qitem-2026080201", destinationSession: "human@kernel", derived: null, hostId: "local" },
        { source: "agent", identity: "qitem-remote", summary: "remote founder gate", leg: "human-routed", where: "human@kernel", ageIso: "2026-08-02T08:41:00.000Z", priority: "high", tier: "human-gate", evidenceRef: null, unblocks: null, qitemId: "qitem-remote", destinationSession: "human@kernel", derived: null, hostId: "mm2-host" },
        { source: "derived", identity: "dev-impl@myrig|stuck|2026-08-02T08:43:00.000Z", summary: "impl looks stuck", leg: "stuck", where: "rig", ageIso: null, priority: null, tier: null, evidenceRef: null, unblocks: null, qitemId: null, destinationSession: null, derived: { kind: "stuck", evidence: "idle 47m >= 30m default · holds 2", threshold: "idle-with-work >= 30m" }, hostId: "local" },
        { source: "derived", identity: "dev-qa@myrig|too-long-in-state|2026-08-02T05:00:00.000Z", summary: "qa has not transitioned in 180m", leg: "stuck", where: "rig", ageIso: null, priority: null, tier: null, evidenceRef: null, unblocks: null, qitemId: null, destinationSession: null, derived: { kind: "stuck", evidence: "no transition for 180m >= 120m default · holds 2", threshold: "too-long-in-state >= 120m" }, hostId: "local" },
      ],
      provenance: "computed from queue+ps (rig scope) · window: today at 2026-08-02T09:30:00.000Z",
    },
    agents: { scope: "rig", rows: [], provenance: "computed", coordinationHealth: null },
    settled: [], settledProvenance: "computed", composedAt: "2026-08-02T09:30:00.000Z",
    hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }, { hostId: "mm2-host", status: { hostId: "mm2-host", status: "ok" } }],
  },
  "/api/stream/list?limit=5&direction=latest": [
    { streamItemId: "si-1", tsEmitted: "2026-08-02T10:00:00.000Z", streamSortKey: "k1", sourceSession: "dev-guard@myrig", body: "gate cleared: slice-11", format: "text", hintType: null, hintUrgency: null, hintDestination: null, hintTags: null, interrupt: false, archivedAt: null },
  ],
  "/api/queue/attention-aggregate": {
    items: [],
    hosts: [
      { hostId: "local", status: "ok" },
      { hostId: "mm2-host", status: "unreachable", error: "read timed out after 5000ms", failedStep: "remote-daemon-unreachable" },
    ],
  },
  // PULSE exception joins (increment 2) — default empty; per-test responses override
  "/api/queue/list?attention=1": [],

  "/api/scopes?detail=1": { missions: [] },
  "/api/views/execution": { rowCount: 1, rows: [{ view: "execution", mission: "release-0.5.8", q1_lanes: [], q2_sequencing: [], q4_ladder: [], q5_park: [], sources: {} }] },
  "/api/queue/list?state=blocked": [],
  // PULSE ◌ PARKED WITH BATON source (increment 2b) — in-progress qitems
  "/api/queue/list?state=in-progress": [],
  // PULSE ○ UP NEXT + ✓ JUST FINISHED lane sources (increment 3) — same /list route
  "/api/queue/list?state=pending&limit=50": [],
  "/api/queue/list?state=done,handed-off&sort=updated&limit=20": [],
  "/api/queue/recent-transitions?scope=rig&rig=myrig&limit=20": [],
  "/api/queue/hosted-members": { hostId: "mm2-openrig1", members: [] },
};

function fixtureClient(
  overrides: Record<string, { status: number; body?: unknown } | undefined> = {},
  responses: Record<string, unknown> = {},
  calls?: string[],
): DaemonClient {
  const fetchImpl = (async (url: unknown) => {
    const route = String(url).replace("http://x", "");
    calls?.push(route);
    const failure = overrides[route];
    // Status 0 stands for a read that never got an answer, such as a dropped connection.
    if (failure?.status === 0) throw new Error("fetch failed");
    if (failure) return { ok: false, status: failure.status, json: async () => failure.body ?? null } as Response;
    if (route in responses) return { ok: true, json: async () => responses[route] } as Response;
    if (!(route in FIXTURES)) throw new Error(`unexpected route in test: ${route}`);
    return { ok: true, json: async () => FIXTURES[route] } as Response;
  }) as typeof fetch;
  return new DaemonClient({ baseUrl: "http://x", fetchImpl });
}

// The summary serves myrig before downrig (creation order); the snapshot lists rigs by name.
function myrig(snap: Awaited<ReturnType<typeof hydrateSnapshot>>) {
  return snap.hosts.find((h) => h.id === "local")!.rigs.find((r) => r.name === "myrig")!;
}

function expectIncompleteNeedsTruth(snap: Awaited<ReturnType<typeof hydrateSnapshot>>): void {
  const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
  view.dispatch({ type: "jump", section: "needs" });
  const text = renderScreen(view.get(), snap, { cols: 140, rows: 34 }).lines.join("\n");
  // A legacy fleet read cannot stand in for the dedicated Attention authority.
  expect(text).toContain("Unavailable: Feed sources have not answered.");
  expect(text).not.toContain("(read pending)");
  expect(text).not.toContain("no fleet attention items right now");
}

describe("snapshot hydration over the §4.A reads (Phase 2)", () => {
  it("kept-down restore forecast tolerates non-array pool warning metadata", async () => {
    const baseline = FIXTURES["/api/rigs/01JDOWN/status"] as Record<string, unknown>;
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JDOWN/status": { ...baseline, warnings: {} } }));
    expect(snap.hostsDown.find(row => row.hostId === "rig:downrig")?.error).toBe("0/2 seats running");
  });

  it.each([false,true])("carries rig-status restore caveats into the TUI detail: %s",async withWarning=>{
    const warning="Restore: the seat pool read failed; restore treats worker-s1 as an ordinary seat.";
    const baseline=FIXTURES["/api/rigs/01JDOWN/status"] as Record<string,unknown>;
    const snap=await hydrateSnapshot(fixtureClient({}, {"/api/rigs/01JDOWN/status":{
      ...baseline,...(withWarning?{warnings:[warning]}:{}),
    }}));
    const row=snap.hostsDown.find(row=>row.hostId==="rig:downrig");
    expect(row?.error).toBe("0/2 seats running"+(withWarning?"\n"+warning:""));
  });

  it("names what restore keeps down on a seat that isn't running, from rig-status's plan, on a rig that reads running (#3395)", async () => {
    const node = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const seat = (logicalId: string, extra: Record<string, unknown> = {}) =>
      ({ ...node, logicalId, nodeId: `n-${logicalId}`, canonicalSessionName: `${logicalId.replace(".", "-")}@myrig`, ...extra });
    const down = { lifecycleState: "recoverable", sessionStatus: "exited", startupStatus: null, needsAttention: null, agentActivity: null, activityState: null, terminalActive: null };
    const calls: string[] = [];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/rigs/01JRIG/nodes": [
        seat("dev.live"),
        seat("dev.pw-s2", down),
        seat("dev.ns", { ...down, lifecycleState: "attention_required", startupStatus: "attention_required", intentionallyStopped: true }),
        seat("dev.idle", down),
      ],
      "/api/rigs/01JRIG/status": {
        rigId: "01JRIG", rigName: "myrig", status: "running", seatsTotal: 4, seatsRunning: 1, perSeat: [
          { logicalId: "dev.live", intendedAction: "kept-down", reason: "a running seat keeps its own state" },
          { logicalId: "dev.pw-s2", intendedAction: "kept-down", reason: "drained pool agent, not started" },
          { logicalId: "dev.ns", intendedAction: "kept-down", reason: "stopped before its first start, not started. Start it with: rig launch myrig dev.ns" },
          { logicalId: "dev.idle", intendedAction: "resume-original" },
        ],
      },
    }, calls));
    const agents = myrig(snap).pods.flatMap((pod) => pod.agents);
    const agent = (name: string) => agents.find((a) => a.name === name)!;
    expect(calls).toContain("/api/rigs/01JRIG/status");
    expect(agent("dev.pw-s2")).toMatchObject({ status: "kept-down", keptDown: "drained pool agent, not started" });
    expect(agent("dev.ns")).toMatchObject({ status: "kept-down", keptDown: "stopped before its first start, not started. Start it with: rig launch myrig dev.ns" });
    expect(agent("dev.live").status).not.toBe("kept-down");
    expect(agent("dev.live").keptDown).toBeUndefined();
    expect(agent("dev.idle").keptDown).toBeUndefined();
  });

  // A drilled rig: a running seat, a drained pool agent, a seat stopped before its first start, and an ordinary seat that
  // needs attention and isn't kept down (#3395).
  const keptDownRig = () => {
    const node = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const down = { sessionStatus: "exited", needsAttention: null, agentActivity: null, activityState: null, terminalActive: null };
    const attention = { ...down, lifecycleState: "attention_required", startupStatus: "attention_required" };
    const seat = (logicalId: string, extra: Record<string, unknown>) =>
      ({ ...node, ...extra, logicalId, nodeId: `n-${logicalId}`, canonicalSessionName: `${logicalId.replace(".", "-")}@myrig` });
    return {
      "/api/rigs/01JRIG/nodes": [node, seat("dev.pw-s2", { ...down, lifecycleState: "recoverable", startupStatus: null }),
        seat("dev.ns", attention), seat("dev.other", attention)],
      "/api/rigs/01JRIG/status": { rigId: "01JRIG", rigName: "myrig", status: "running", seatsTotal: 4, seatsRunning: 1, perSeat: [
        { logicalId: node.logicalId, intendedAction: "resume-original" },
        { logicalId: "dev.pw-s2", intendedAction: "kept-down", reason: "drained pool agent, not started" },
        { logicalId: "dev.ns", intendedAction: "kept-down", reason: "stopped before its first start, not started. Start it with: rig launch myrig dev.ns" },
        { logicalId: "dev.other", intendedAction: "awaiting-decision", reason: "no token available" },
      ] },
    };
  };
  const drilledRig = async (tab: "table" | "overview", responses: Record<string, unknown>) => {
    const full = await hydrateSnapshot(fixtureClient({}, responses));
    const view = createViewState({ instanceId: "t", getSnapshot: () => full });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    if (tab !== "table") view.dispatch({ type: "tab", tab });
    const { section, viewTab, drill: segments } = view.get();
    expect(viewTab).toBe(tab);
    const calls: string[] = [];
    const snap = await hydrateSnapshot(fixtureClient({}, responses, calls), undefined, undefined, undefined, "myrig", { section, viewTab, drill: segments });
    const page = createViewState({ instanceId: "t", getSnapshot: () => snap });
    page.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    if (tab !== "table") page.dispatch({ type: "tab", tab });
    return { snap, calls, screen: renderScreen(page.get(), snap, { cols: 180, rows: 80 }).lines.join("\n") };
  };

  it("a drilled rig's Table tab, its default view, reads rig-status and names each kept-down seat's reason (#3395)", async () => {
    const { snap, calls, screen } = await drilledRig("table", keptDownRig());
    expect(calls).toContain("/api/rigs/01JRIG/status");
    const agents = myrig(snap).pods.flatMap((pod) => pod.agents);
    const agent = (name: string) => agents.find((a) => a.name === name)!;
    expect(agent("dev.pw-s2")).toMatchObject({ status: "kept-down", keptDown: "drained pool agent, not started" });
    expect(agent("dev.ns")).toMatchObject({ status: "kept-down", keptDown: "stopped before its first start, not started. Start it with: rig launch myrig dev.ns" });
    // Controls: the ordinary seat needing attention and the running seat keep their own state.
    expect(agent("dev.other")).toMatchObject({ status: "attention_required" });
    expect(agent("dev.other").keptDown).toBeUndefined();
    expect(agents[0]!.keptDown).toBeUndefined();
    expect(agents[0]!.status).not.toBe("kept-down");
    expect(screen).toContain("pw-s2 kept down: drained pool agent, not started");
    expect(screen).toContain("ns kept down: stopped before its first start, not started. Start it with: rig launch myrig dev.ns");
    expect(screen).not.toContain("other kept down");
    // Only the ordinary seat needs attention; the two kept-down seats don't.
    expect(/(\d+) need attention/.exec(screen)?.[1]).toBe("1");
  });

  it("this host's Table tab reads each rig's status too, so a kept-down seat reads kept down, not needs you (#3395)", async () => {
    const responses = keptDownRig();
    const full = await hydrateSnapshot(fixtureClient({}, responses));
    const host = full.hosts.find((h) => h.id === "local")!;
    const view = createViewState({ instanceId: "t", getSnapshot: () => full });
    view.dispatch({ type: "drill", resource: "host", name: host.name });
    const { section, viewTab, drill: segments } = view.get();
    expect([viewTab, segments.at(-1)?.kind]).toEqual(["table", "host"]);
    const calls: string[] = [];
    const snap = await hydrateSnapshot(fixtureClient({}, responses, calls), undefined, undefined, undefined, undefined, { section, viewTab, drill: segments });
    expect(calls).toContain("/api/rigs/01JRIG/status");
    const page = createViewState({ instanceId: "t", getSnapshot: () => snap });
    page.dispatch({ type: "drill", resource: "host", name: host.name });
    const rows = renderScreen(page.get(), snap, { cols: 200, rows: 80 }).lines;
    const row = (seat: string) => rows.find((line) => new RegExp(`[○◐✕·?●] ${seat}\\b`).test(line)) ?? "";
    expect(row("ns")).toContain("kept down");
    expect(row("ns")).not.toContain("needs you");
    expect(row("pw-s2")).toContain("kept down");
    // The control: an ordinary seat that needs attention still says so.
    expect(row("other")).toContain("needs you");
  });

  it.each([
    { alias: "laptop", navigationName: "pull:laptop", label: "laptop (pull receiver)" },
    { alias: "mm2-openrig1", navigationName: "pull:mm2-openrig1", label: "mm2-openrig1 (pull)" },
  ])("shows pull receiver $alias without probing its rigs or showing it as reachable", async ({ alias, navigationName, label }) => {
    const responses = {
      "/api/hosts": {
        ownName: "localhost", selected: "local", hosts: [{ id: "team", status: "reachable" }],
        pullReceivers: [{ id: alias, hostId: "host-laptop", queue_delivery: "pull" }],
      },
    };
    const calls: string[] = [];
    const snap = await hydrateSnapshot(fixtureClient({}, responses, calls), undefined, undefined, undefined, undefined, {
      section: "topology", viewTab: "table", drill: [{ kind: "host", name: navigationName }],
    });
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "host", name: navigationName });
    const screen = renderScreen(view.get(), snap, { cols: 180, rows: 80 }).lines.join("\n");

    expect(snap.hosts.filter((host) => host.name === navigationName)).toEqual([
      { id: alias, name: navigationName, reachable: null, pullReceiver: true, rigs: [] },
    ]);
    expect(snap.hosts.find((host) => host.id === "local")).toMatchObject({ name: "mm2-openrig1", reachable: true });
    expect(snap.hosts.find((host) => host.name === "team")?.reachable).toBe(true);
    expect(screen).toContain(label);
    expect(screen).toContain(`${alias} · pull receiver`);
    expect(screen).toContain("Queue items wait here for this receiver to pull.");
    expect(calls).toContain("/api/hosts");
    expect(calls.some((path) => path.includes("?host="))).toBe(false);
  });

  it("keeps an open pull receiver drill when health recovers with the same local host ID", async () => {
    const responses = {
      "/api/hosts": { ownName: "localhost", selected: "local", hosts: [], pullReceivers: [{ id: "laptop" }] },
      "/healthz": { ok: true, selfHostId: "laptop" },
    };
    const calls: string[] = [];
    let snap = await hydrateSnapshot(fixtureClient({ "/healthz": { status: 503 } }, responses, calls));
    expect(snap.hosts[0]).toMatchObject({ id: "local", name: "local" });
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "topology" });
    const receiver = computeExplorerRows(view.get(), snap).find((row) => row.label.includes("laptop (pull receiver)"));
    expect(receiver).toBeDefined();
    view.dispatch(receiver!.action);
    expect(renderScreen(view.get(), snap, { cols: 180, rows: 80 }).lines.join("\n")).toContain("laptop · pull receiver");

    const { section, viewTab, drill } = view.get();
    snap = await hydrateSnapshot(fixtureClient({}, responses, calls), undefined, undefined, undefined, undefined, {
      section, viewTab, drill,
    });

    expect(snap.hosts[0]).toMatchObject({ id: "local", name: "laptop" });
    const lines = renderScreen(view.get(), snap, { cols: 180, rows: 80 }).lines;
    const screen = lines.join("\n");
    expect(screen).toContain("laptop · pull receiver");
    expect(screen).toContain("Queue items wait here for this receiver to pull.");
    expect(lines.at(-1)).toContain("topology · laptop");
    expect(calls.some((path) => new URL(path, "http://x").searchParams.has("host"))).toBe(false);
  });

  it.each([
    { selfHostId: "mm2-openrig1", typedKey: "pull:laptop", candidates: ["laptop", "mm2-openrig1"] },
    { selfHostId: "laptop", typedKey: "laptop", candidates: ["laptop", "pull:laptop"] },
  ])("preserves host command aliases with local ID $selfHostId", async ({ selfHostId, typedKey, candidates }) => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/healthz": { ok: true, selfHostId },
      "/api/hosts": { ownName: "localhost", selected: "local", hosts: [], pullReceivers: [{ id: "laptop" }] },
      "/api/queue/attention-aggregate": { items: [], hosts: [] },
    }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch(parseCommand("host laptop"));
    expect(view.get().drill).toEqual([{ kind: "host", name: typedKey }]);
    expect(completeCommand("host ", { state: view.get(), snapshot: snap }).candidates).toEqual(candidates);

    view.dispatch(parseCommand("host pull:laptop"));
    expect(view.get().drill).toEqual([{ kind: "host", name: "pull:laptop" }]);
  });

  it("keeps one passive pull receiver when the attention aggregate also names it", async () => {
    const calls: string[] = [];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/hosts": { ownName: "localhost", selected: "local", hosts: [], pullReceivers: [{ id: "laptop" }] },
      "/api/queue/attention-aggregate": { items: [], hosts: [{ hostId: "laptop", status: "ok" }] },
    }, calls));

    expect(calls).toContain("/api/queue/attention-aggregate");
    expect(snap.hosts.filter((host) => host.id === "laptop")).toEqual([
      { id: "laptop", name: "pull:laptop", reachable: null, pullReceiver: true, rigs: [] },
    ]);
  });

  it("a drilled rig's Overview reads rig-status too, so its pod states say kept-down, not attention (#3395)", async () => {
    const responses = keptDownRig();
    responses["/api/rigs/01JRIG/nodes"] = responses["/api/rigs/01JRIG/nodes"].slice(0, 3);
    const { calls, screen } = await drilledRig("overview", responses);
    expect(calls).toContain("/api/rigs/01JRIG/status");
    const podLine = screen.split("\n").find((line) => /\bdev\s+\d+ agents\b/.test(line)) ?? "";
    expect(podLine).toContain("3 agents");
    expect(podLine).toContain("kept-down");
    expect(podLine).not.toContain("attention_required");
  });

  it("hydrates the execution projection through the existing generic view route", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.execution).toMatchObject({ view: "execution", mission: "release-0.5.8" });
  });
  it("hydrates the bounded canonical health projection and stable node join", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect((snap as unknown as { health: unknown }).health).toMatchObject({
      availability: "loaded",
      total: 1,
      truncated: false,
      records: [{ id: "health-context-dev-impl", scope: { seatId: "01JNODEIMPL" } }],
    });
    expect(myrig(snap).pods[0]?.agents[0]).toMatchObject({ nodeId: "01JNODEIMPL" });
  });
  it("shows attention as unknown when an older daemon omits the seat flag", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(myrig(snap).pods[0]!.agents[0]!.needsAttention).toBeNull();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "host", name: snap.hosts[0]!.name });
    const output = renderScreen(view.get(), snap, { cols: 160, rows: 60 });
    expect(output.lines.join("\n")).toContain("attention unknown");
  });
  it.each([
    { agentActivity: { state: "needs_input" }, startupStatus: "ready" as const, status: "needs_input" },
    { agentActivity: null, startupStatus: "attention_required" as const, status: "attention_required" },
  ])("keeps an older daemon's $status visible in rows and graph", async ({ status, ...fields }) => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": [{ ...base, ...fields }] }));
    const agent = myrig(snap).pods[0]!.agents[0]!;
    expect(agent.needsAttention).toBeNull();
    expect(agent.status).toBe(status);
    expect(rowStatusGlyph(agent).glyph).toBe("◐");
    const graph = { logicalId: agent.name, runtime: agent.runtime, model: null, nodeKind: "agent" as const,
      contextUsedPercentage: null, status: "running", ...fields };
    expect(statusGlyph(graph).glyph).toBe("◐");
    expect(statusGlyph({ ...graph, needsAttention: false }).glyph).not.toBe("◐");
  });
  it.each([
    ["runtime_hook", "hook"], ["pane_heuristic", "pane"], [undefined, "unknown"],
  ])("shows a raw prompt as needs_input with %s evidence labelled %s", async (evidenceSource, label) => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": [{ ...base,
      needsAttention: true, arbitratedNeedsInput: null, agentActivity: { state: "needs_input", evidenceSource },
    }] }));
    const agent = myrig(snap).pods[0]!.agents[0]!;
    expect(agent.status).toBe("needs_input");
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "agent", name: agent.name, target: { host: "mm2-openrig1", rig: "myrig" } });
    expect(renderScreen(view.get(), snap, { cols: 180, rows: 60 }).lines.join("\n")).toContain(`needs-input evidence ${label}`);
  });
  it("leaves health unassessed when a focused view skips the projection read", async () => {
    const context = { section: "topology" as const, viewTab: "table" as const, drill: [] };
    const snap = await hydrateSnapshot(fixtureClient(), undefined, undefined, undefined, undefined, context);
    expect(snap.health).toBeUndefined();
  });
  it("lists rigs by name as rig ps does, not in the summary's creation order (#2130)", async () => {
    const rig = (id: string, name: string) => ({ id, name, nodeCount: 0, hasServices: false, latestSnapshotAt: null,
      latestSnapshotId: null, archivedAt: null, lifecycleState: "running" });
    // Creation order, as the summary serves it. rig ps orders by name as SQLite compares it: uppercase before
    // lowercase, and two rigs with the same name stay in creation order.
    const summary = [rig("r1", "web"), rig("r2", "api"), rig("r3", "Zeta"), rig("r4", "build"), rig("r5", "api")];
    const context = { section: "topology" as const, viewTab: "table" as const, drill: [] };
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/summary": summary }), undefined, undefined, undefined, undefined, context);
    expect(snap.hosts.find((h) => h.id === "local")?.rigs.map((r) => r.id)).toEqual(["r3", "r2", "r5", "r4", "r1"]);
  });
  // The focused views that render the HEALTH summary line must hydrate the projection they read.
  const focusedHealthViews = [
    ["instance Table", { resource: "host", name: "mm2-openrig1" }, "table"],
    ["rig Table", { resource: "rig", name: "myrig", target: { host: "mm2-openrig1" } }, "table"],
    ["rig Overview", { resource: "rig", name: "myrig", target: { host: "mm2-openrig1" } }, "overview"],
    ["pod Table", { resource: "pod", name: "dev", target: { host: "mm2-openrig1", rig: "myrig" } }, "table"],
    ["pod Overview", { resource: "pod", name: "dev", target: { host: "mm2-openrig1", rig: "myrig" } }, "overview"],
    ["agent detail", { resource: "agent", name: "dev.impl", target: { host: "mm2-openrig1", rig: "myrig", pod: "dev" } }, "table"],
  ] as const;
  it.each(focusedHealthViews)("loads health for the focused %s so its summary reports the served findings", async (_label, drill, tab) => {
    const calls: string[] = [];
    const coverage = [{ source: "passive-ceremony", unit: "handoff families", limit: 2, total: 3,
      evaluated: 2, omitted: 1, partial: true, order: "fixture order" }];
    const health = { ...(FIXTURES["/api/health?limit=200"] as Record<string, unknown>), coverage };
    const full = await hydrateSnapshot(fixtureClient());
    const view = createViewState({ instanceId: "t", getSnapshot: () => full });
    view.dispatch({ type: "drill", ...drill } as never);
    view.dispatch({ type: "tab", tab });
    const { section, viewTab, drill: segments } = view.get();
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/health?limit=200": health,
      "/api/seat/effort/dev.impl%40myrig": { ok: true, saved: { effective: "high", source: "seat_choice" } },
    }, calls), undefined, undefined, undefined, segments.find((part) => part.kind === "rig")?.name, { section, viewTab, drill: segments });
    expect(calls.filter(route => route === "/api/health?limit=200")).toEqual(["/api/health?limit=200"]);
    expect(calls.filter(route => route === "/healthz")).toEqual(["/healthz"]);
    expect(snap.health).toMatchObject({ availability: "loaded", total: 1, truncated: false, coverage,
      records: [{ id: "health-context-dev-impl", scope: { rigId: "01JRIG", seatId: "01JNODEIMPL" }, severity: "warning" }] });
    const text = renderScreen(view.get(), snap, { cols: 220, rows: 60 }).lines.join("\n");
    if (_label === "agent detail") {
      expect(text).toContain("── HEALTH");
      expect(text).toContain("WARNING       Seat context utilization reached 96%.");
    } else {
      expect(text).toMatch(/HEALTH\s+ACTIVE.*WARN 1.*COVERAGE 2\/3.*context 1/);
    }
    expect(text).toContain("Seat context utilization reached 96%.");
    expect(text).not.toContain("Not assessed");
  });
  it.each(focusedHealthViews)("marks the focused %s summary unavailable when findings fail despite a healthy control plane", async (_label, drill, tab) => {
    const calls: string[] = [];
    const full = await hydrateSnapshot(fixtureClient());
    const view = createViewState({ instanceId: "t", getSnapshot: () => full });
    view.dispatch({ type: "drill", ...drill } as never);
    view.dispatch({ type: "tab", tab });
    const { section, viewTab, drill: segments } = view.get();
    const snap = await hydrateSnapshot(fixtureClient({ "/api/health?limit=200": { status: 503 } }, {
      "/api/seat/effort/dev.impl%40myrig": { ok: true, saved: { effective: "high", source: "seat_choice" } },
    }, calls), undefined, undefined, undefined, segments.find((part) => part.kind === "rig")?.name, { section, viewTab, drill: segments });
    expect(calls.filter(route => route === "/api/health?limit=200")).toEqual(["/api/health?limit=200"]);
    expect(snap.controlPlane).toMatchObject({ ok: true, selfHostId: "mm2-openrig1" });
    expect(snap.health).toMatchObject({ availability: "unavailable", records: [] });
    expect(snap.readErrors.join("\n")).toMatch(/health-findings:.*503/);
    const text = renderScreen(view.get(), snap, { cols: 220, rows: 60 }).lines.join("\n");
    expect(text).toMatch(/HEALTH\s+Unknown.*Unavailable.*canonical health records could not be read/);
    expect(text).not.toContain("Not assessed");
    expect(text).not.toContain("Seat context utilization reached 96%.");
  });
  // Views that do not render the summary stay lazy: no health request, nothing to assess.
  it.each([
    ["instance Overview", { resource: "host", name: "mm2-openrig1" }, "overview"],
    ["instance Graph", { resource: "host", name: "mm2-openrig1" }, "graph"],
    ["rig Graph", { resource: "rig", name: "myrig", target: { host: "mm2-openrig1" } }, "graph"],
    ["rig Recent", { resource: "rig", name: "myrig", target: { host: "mm2-openrig1" } }, "recent"],
  ] as const)("does not read health for the focused %s", async (_label, drill, tab) => {
    const calls: string[] = [];
    const full = await hydrateSnapshot(fixtureClient());
    const view = createViewState({ instanceId: "t", getSnapshot: () => full });
    view.dispatch({ type: "drill", ...drill } as never);
    view.dispatch({ type: "tab", tab });
    const { section, viewTab, drill: segments } = view.get();
    const snap = await hydrateSnapshot(fixtureClient({}, {}, calls), undefined, undefined, undefined, segments.find((part) => part.kind === "rig")?.name, { section, viewTab, drill: segments });
    expect(calls).not.toContain("/api/health?limit=200");
    expect(calls.filter(route => route === "/healthz")).toEqual(["/healthz"]);
    expect(snap.controlPlane).toMatchObject({ ok: true });
    expect(snap.health).toBeUndefined();
  });
  it("reads the rig's RECENT window on a pod's Recent tab, and only there among the pod's tabs", async () => {
    const route = "/api/queue/recent-transitions?scope=rig&rig=myrig&limit=20";
    const transitions = [{ transitionId: 7, qitemId: "q-7", ts: "2026-09-05T11:58:00.000Z", actorSession: "dev-impl@myrig",
      change: "completed", summary: "Ship the pod recent window", targetKind: "qitem", target: "q-7" }];
    const pod = async (tab: "table" | "recent" | "overview" | "graph" | "health") => {
      const calls: string[] = [];
      const full = await hydrateSnapshot(fixtureClient());
      const view = createViewState({ instanceId: "t", getSnapshot: () => full });
      view.dispatch({ type: "drill", resource: "pod", name: "dev", target: { host: "mm2-openrig1", rig: "myrig" } } as never);
      view.dispatch({ type: "tab", tab });
      const { section, viewTab, drill: segments } = view.get();
      const snap = await hydrateSnapshot(fixtureClient({}, { [route]: transitions }, calls), undefined, undefined, undefined, "myrig", { section, viewTab, drill: segments });
      return { calls, text: renderScreen(view.get(), snap, { cols: 220, rows: 60 }).lines.join("\n") };
    };
    const recent = await pod("recent");
    expect(recent.calls.filter((call) => call === route)).toEqual([route]);
    expect(recent.text).toContain("RECENT · rig myrig");
    expect(recent.text).toContain("Ship the pod recent window");
    expect(recent.text).not.toContain("RECENT window not served");
    // The pod's other tabs draw no RECENT window (the pod Table leaves out the rig's strip), so they skip the read.
    for (const tab of ["table", "overview", "graph", "health"] as const) expect((await pod(tab)).calls).not.toContain(route);
  });
  it("hydrates the seat queue on the focused topology table so Q / WORK / NOW can fill", async () => {
    const row = (qitemId: string, state: string, destinationSession: string) => ({ qitemId, state, destinationSession, blockedOn: null, handedOffTo: null, tier: null, tags: ["slice:OPR.1.0.2.7"], summary: `work ${qitemId}`, body: "", claimedAt: null, tsUpdated: "2026-09-12T10:00:00.000Z" });
    const context = { section: "topology" as const, viewTab: "table" as const, drill: [{ kind: "rig" as const, name: "myrig" }] };
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/queue/list?state=in-progress": [row("qi1", "in-progress", "dev-a@rig")],
      "/api/queue/list?state=pending&limit=50": [row("qp1", "pending", "dev-a@rig")],
    }), undefined, undefined, undefined, undefined, context);
    expect(snap.inProgress.map((q) => q.qitemId)).toEqual(["qi1"]);
    expect(snap.pending.map((q) => q.qitemId)).toEqual(["qp1"]);
    expect(snap.recentlyFinished).toEqual([]);
  });
  it("hydrates the seat's recently finished items on an agent page so RECENTLY FINISHED can fill", async () => {
    const row = (qitemId: string, state: string, destinationSession: string) => ({ qitemId, state, destinationSession, blockedOn: null, handedOffTo: null, tier: null, tags: [], summary: `work ${qitemId}`, body: "", claimedAt: null, tsUpdated: "2026-09-12T10:00:00.000Z" });
    const seatRead = "/api/queue/list?state=done,handed-off&sort=updated&limit=20&destinationSession=dev-impl%40myrig";
    const instanceRead = "/api/queue/list?state=done,handed-off&sort=updated&limit=20";
    // The instance window holds only another seat's finishes, as it does once 20 of them follow this seat's.
    const finished = { [seatRead]: [row("qd1", "done", "dev-impl@myrig")], [instanceRead]: [row("qd2", "done", "dev-qa@myrig")] };
    const page = async (drill: Record<string, unknown>, tab: "table" | "graph" = "table") => {
      const calls: string[] = [];
      const full = await hydrateSnapshot(fixtureClient());
      const view = createViewState({ instanceId: "t", getSnapshot: () => full });
      view.dispatch({ type: "drill", ...drill } as never);
      view.dispatch({ type: "tab", tab });
      const { section, viewTab, drill: segments } = view.get();
      const snap = await hydrateSnapshot(fixtureClient({}, finished, calls), undefined, undefined, undefined, "myrig", { section, viewTab, drill: segments });
      return { calls, snap, text: renderScreen(view.get(), snap, { cols: 220, rows: 120 }).lines.join("\n") };
    };
    const agent = await page({ resource: "agent", name: "dev.impl", target: { host: "mm2-openrig1", rig: "myrig", pod: "dev" } });
    expect(agent.calls).toContain(seatRead);
    expect(agent.calls).not.toContain(instanceRead);
    expect(agent.snap.recentlyFinished.map((q) => q.qitemId)).toEqual(["qd1"]);
    expect(agent.text).toContain("RECENTLY FINISHED · bounded window");
    expect(agent.text).toContain("qd1 · done");
    expect(agent.text).not.toContain("qd2");
    // The rig table and graph draw no finished items, so they keep that read off.
    for (const tab of ["table", "graph"] as const) {
      const rig = await page({ resource: "rig", name: "myrig", target: { host: "mm2-openrig1" } }, tab);
      expect(rig.calls).not.toContain(instanceRead);
      expect(rig.calls).not.toContain(seatRead);
    }
  });
  it("marks health unavailable when the selected health view read fails", async () => {
    const context = { section: "topology" as const, viewTab: "health" as const, drill: [] };
    const snap = await hydrateSnapshot(fixtureClient({ "/api/health?limit=200": { status: 503 } }), undefined, undefined, undefined, undefined, context);
    expect(snap.health).toMatchObject({ availability: "unavailable", records: [] });
  });
  it("requests the currently selected mission rather than reusing the daemon default", async () => {
    const mission = "release-next";
    const route = `/api/views/execution?mission=${mission}`;
    const snap = await hydrateSnapshot(fixtureClient({}, {
      [route]: { rowCount: 1, rows: [{ view: "execution", mission, q1_lanes: [], q2_sequencing: [], q4_ladder: [], q5_park: [], sources: {} }] },
    }), undefined, mission);
    expect(snap.execution).toMatchObject({ view: "execution", mission });
    expect(snap.executionMission).toBe(mission);
  });
  it("hydrates the existing rich slice detail only for the selected slice directory", async () => {
    const slice = "11-production-tui-composed-system";
    const route = `/api/slices/${slice}`;
    const detail = {
      name: slice,
      status: "active",
      rawStatus: "building",
      qitemIds: ["qitem-s11"],
      commitRefs: ["5f7bc3c2c"],
      lastActivityAt: "2026-09-03T22:20:25.862Z",
      story: { events: [] },
      decisions: { rows: [] },
    };
    const snap = await hydrateSnapshot(fixtureClient({}, { [route]: detail }), undefined, "release-0.5.9", slice);
    expect(snap.sliceDetail).toEqual(detail);
    expect(snap.sliceDetailName).toBe(slice);
  });
  it("maps topology: pods grouped, agent rows VERBATIM from the maintained projection (PIN 2)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    const rig = myrig(snap);
    const dev = rig.pods.find((p) => p.name === "dev");
    expect(dev?.agents.map((a) => a.name)).toEqual(["dev.impl", "dev.qa"]);
    const impl = dev?.agents[0];
    expect(impl).toMatchObject({
      runtime: "claude-code", spec: "implementer", context: 43, tokens: "129k", status: "idle", canRun: false,
      contextWindowSize: 200000, totalInputTokens: 120345, totalOutputTokens: 8422,
      hasAssignedWork: true, pendingWorkCount: 2,
    });
    // honest-unknown: availability "unknown" → null cells; lifecycleState verbatim
    const qa = dev?.agents[1];
    expect(qa).toMatchObject({ context: null, tokens: null, status: "unknown", canRun: true });
    // infrastructure nodes are not agent rows
    expect(rig.pods.flatMap((p) => p.agents.map((a) => a.name))).not.toContain("svc.db");
  });

  it("keeps the two stuck legs DISTINCT — served evidence/threshold strings verbatim, no client threshold", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    const stuck = snap.needs.filter((n) => n.kind === "stuck");
    expect(stuck).toHaveLength(2);
    expect(stuck[0]).toMatchObject({ target: "dev-impl@myrig", hostId: "local" });
    expect(stuck[0]?.detail).toContain("idle 47m >= 30m default");
    expect(stuck[1]?.target).toBe("dev-qa@myrig");
    expect(stuck[1]?.detail).toContain("no transition for 180m >= 120m default");
  });

  it("composes host-down AND rig-down BESIDE the items, never into the item shape (PIN 3)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.hostsDown).toEqual([
      { hostId: "mm2-host", status: "unreachable", error: "read timed out after 5000ms" },
      { hostId: "rig:downrig", status: "recoverable (down)", error: "0/2 seats running" },
    ]);
    expect(snap.needs.some((n) => n.target === "mm2-host" || n.target.includes("downrig"))).toBe(false);
    // and the unreachable host appears in topology with honest reachability
    expect(snap.hosts.find((h) => h.name === "mm2-host")?.reachable).toBe(false);
    // the non-running rig carries its served lifecycleState verbatim (QA blocker 3)
    expect(snap.hosts.find((h) => h.id === "local")?.rigs.find((r) => r.name === "downrig")?.lifecycleState).toBe("recoverable");
  });

  it("hydrates agent-spec structured detail from the LIVE /:id/review route (QA blocker 2)", async () => {
    const cache = new Map();
    const snap = await hydrateSnapshot(fixtureClient(), cache);
    const impl = snap.specs.find((s) => s.name === "implementer");
    expect(impl).toMatchObject({
      version: "0.1.0",
      sourcePath: "/s/implementer.yaml",
      description: "Implements locked slices",
      runtime: "claude-code",
      skills: ["using-superpowers", "tdd"],
      hasGuidance: true,
      startupFiles: [{ path: "STARTUP.md", required: true }],
      profiles: ["default"],
      resources: {
        skills: [],
        guidance: ["guidance.md"],
        plugins: ["openrig-core"],
        subagents: ["reviewer"],
      },
    });
    expect(cache.size).toBe(2); // rig + agent reviews memoized by id@updatedAt
  });

  it("hydrates the locked rig-spec structure and library provenance from the LIVE /:id/review route", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.specs.find((s) => s.name === "myrig")).toMatchObject({
      sourceState: "library_item",
      sourceType: "user_file",
      sourcePath: "/s/rig.yaml",
      relativePath: "rig.yaml",
      format: "pod_aware",
      pods: [{
        id: "dev",
        label: "Development",
        members: [
          { id: "impl", agentRef: "implementer", runtime: "codex", profile: "default" },
          { id: "qa", agentRef: "qa-agent", runtime: "codex", profile: "default" },
        ],
        edges: [{ from: "impl", to: "qa", kind: "delegates_to" }],
      }],
      edges: [{ from: "dev.impl", to: "review.r1", kind: "collaborates_with" }],
    });
  });

  it("maps the human-queue leg and marks it PROBED (proven-empty vs not-yet-known)", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.humanQueueProbed).toBe(true);
    expect(snap.needs.filter((item) => item.source === "agent")).toEqual([
      { source: "agent", kind: "human-routed", target: "human@kernel", detail: "approve slice 11 proof", hostId: "local", qitemId: "qitem-2026080201", evidenceRef: "proof/qa.md", unblocks: null },
      { source: "agent", kind: "human-routed", target: "human@kernel", detail: "remote founder gate", hostId: "mm2-host", qitemId: "qitem-remote", evidenceRef: null, unblocks: null },
    ]);
  });

  it("preserves the daemon's fleet-wide Needs priority order across agent and derived sources", async () => {
    const ordered = [
      { source: "derived", identity: "urgent@rig|stuck|1", summary: "urgent derived", leg: "stuck", where: "rig", priority: "urgent", derived: { kind: "stuck", evidence: "urgent evidence" }, hostId: "local" },
      { source: "agent", identity: "q-high", summary: "high human", leg: "human-routed", where: "human@kernel", priority: "high", destinationSession: "human@kernel", derived: null, hostId: "local" },
      { source: "derived", identity: "normal@rig|stuck|2", summary: "normal derived", leg: "stuck", where: "rig", priority: "normal", derived: { kind: "stuck", evidence: "normal evidence" }, hostId: "local" },
      { source: "agent", identity: "q-low", summary: "low human", leg: "human-routed", where: "human@kernel", priority: "low", destinationSession: "human@kernel", derived: null, hostId: "local" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: ordered },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
      },
    }));

    expect(snap.needs.map((item) => [item.source, item.detail.split(" — ")[0]])).toEqual([
      ["derived", "urgent derived"],
      ["agent", "high human"],
      ["derived", "normal derived"],
      ["agent", "low human"],
    ]);
  });

  it("preserves legacy fleet priority data without substituting it for the Attention authority", async () => {
    const items = [
      { source: "agent", identity: "q-high", summary: "HIGH HUMAN APPROVAL", leg: "human-routed", where: "human@kernel", priority: "high", destinationSession: "human@kernel", derived: null, hostId: "local" },
      ...Array.from({ length: 30 }, (_, index) => ({
        source: "derived", identity: `normal-${index}@rig|stuck|${index}`, summary: `normal exception ${index}`, leg: "stuck", where: "rig", priority: "normal",
        derived: { kind: "stuck", evidence: `normal evidence ${index}` }, hostId: "local",
      })),
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
      },
    }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "needs" });
    const screen = renderScreen(view.get(), snap, { cols: 140, rows: 34 });

    expect(snap.needs[0]?.detail).toContain("HIGH HUMAN APPROVAL");
    const text = screen.lines.join("\n");
    expect(text).toContain("Unavailable: Feed");
    expect(text).not.toContain("HIGH HUMAN APPROVAL");
    expect(text).not.toContain("normal exception 0");
  });

  it("marks fleet attention incomplete when any remote host is absent, never proven-empty", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: [] },
        hosts: [
          { hostId: "local", status: { hostId: "local", status: "ok" } },
          { hostId: "mm2-host", status: { hostId: "mm2-host", status: "unreachable" } },
        ],
      },
    }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.needs).toEqual([]);
    expectIncompleteNeedsTruth(snap);
  });

  it("treats a fleet registry error as named incomplete state, never proven-empty", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/review/fleet": {
        needsYou: { items: [] },
        hosts: [{ hostId: "local", status: { hostId: "local", status: "ok" } }],
        registryError: "failed to parse hosts.yaml",
      },
    }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.readErrors).toContain("review-fleet registry: failed to parse hosts.yaml");
    expectIncompleteNeedsTruth(snap);
  });

  it("carries configured effort and its provenance from the node inventory", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const nodes = [
      { ...base, logicalId: "dev.choice", effort: "high", effortSource: "seat_choice" },
      { ...base, logicalId: "dev.authored", effort: "medium", effortSource: "authored" },
      { ...base, logicalId: "dev.default", effort: null, effortSource: "runtime_default" },
      // An older daemon omits both fields: that is unknown, not a runtime default.
      { ...base, logicalId: "dev.old" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const byName = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent]));
    expect(byName["dev.choice"]).toMatchObject({ effort: "high", effortSource: "seat_choice" });
    expect(byName["dev.authored"]).toMatchObject({ effort: "medium", effortSource: "authored" });
    expect(byName["dev.default"]).toMatchObject({ effort: null, effortSource: "runtime_default" });
    expect(byName["dev.old"]).toMatchObject({ effort: null, effortSource: null });
  });

  it("carries the configured account and leaves old-daemon values unknown", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const nodes = [
      { ...base, logicalId: "dev.label", configuredAccount: "long-account-label" },
      { ...base, logicalId: "dev.old" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const byName = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent]));
    expect(byName["dev.label"]?.configuredAccount).toBe("long-account-label");
    expect(byName["dev.old"]?.configuredAccount).toBeNull();
  });

  it("reads seat effort once on agent detail and not at all on the rig table", async () => {
    const calls: string[] = [];
    const rigContext = { section: "topology" as const, viewTab: "table" as const, drill: [{ kind: "rig" as const, name: "myrig" }] };
    const tableSnap = await hydrateSnapshot(fixtureClient({}, {}, calls), undefined, undefined, undefined, "myrig", rigContext);
    expect(tableSnap.seatEffort).toBeUndefined();
    expect(calls.filter((route) => route.startsWith("/api/seat/effort/"))).toEqual([]);

    calls.length = 0;
    const detailContext = {
      section: "topology" as const, viewTab: "table" as const,
      drill: [
        { kind: "host" as const, name: "local" },
        { kind: "rig" as const, name: "myrig" },
        { kind: "pod" as const, name: "dev" },
        { kind: "agent" as const, name: "dev.impl" },
      ],
    };
    const report = { ok: true, saved: { effective: "high", source: "seat_choice" } };
    const detailSnap = await hydrateSnapshot(
      fixtureClient({}, { "/api/seat/effort/dev.impl%40myrig": report }, calls),
      undefined, undefined, undefined, "myrig", detailContext,
    );
    expect(detailSnap.seatEffort).toEqual({ seatRef: "dev.impl@myrig", report });
    expect(calls.filter((route) => route.startsWith("/api/seat/effort/"))).toHaveLength(1);
  });

  it("keeps a refused seat-effort report in the agent detail", async () => {
    const detailContext = {
      section: "topology" as const, viewTab: "table" as const,
      drill: [
        { kind: "host" as const, name: "local" },
        { kind: "rig" as const, name: "myrig" },
        { kind: "pod" as const, name: "dev" },
        { kind: "agent" as const, name: "dev.impl" },
      ],
    };
    const report = { ok: false, code: "effort_unsupported_runtime", message: "runtime does not report effort" };
    const snap = await hydrateSnapshot(
      fixtureClient({ "/api/seat/effort/dev.impl%40myrig": { status: 409, body: report } }),
      undefined, undefined, undefined, "myrig", detailContext,
    );
    expect(snap.seatEffort).toEqual({ seatRef: "dev.impl@myrig", report });
    expect(snap.readErrors.some((error) => error.startsWith("seat-effort"))).toBe(false);
  });

  it("keeps the agent detail usable when the seat-effort read is missing", async () => {
    const detailContext = {
      section: "topology" as const, viewTab: "table" as const,
      drill: [
        { kind: "host" as const, name: "local" },
        { kind: "rig" as const, name: "myrig" },
        { kind: "pod" as const, name: "dev" },
        { kind: "agent" as const, name: "dev.impl" },
      ],
    };
    const snap = await hydrateSnapshot(
      fixtureClient({ "/api/seat/effort/dev.impl%40myrig": { status: 404 } }),
      undefined, undefined, undefined, "myrig", detailContext,
    );
    expect(snap.seatEffort).toEqual({ seatRef: "dev.impl@myrig", report: null });
    expect(snap.readErrors.some((error) => error.startsWith("seat-effort"))).toBe(false);
  });

  it("gives failed, attention, and needs-input truth precedence over terminal active/idle", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;

    const nodes = [
      { ...base, logicalId: "dev.failed", startupStatus: "failed", lifecycleState: "attention_required", terminalActive: true },
      { ...base, logicalId: "dev.attention", needsAttention: true, startupStatus: "attention_required", lifecycleState: "attention_required", terminalActive: false },
      { ...base, logicalId: "dev.input", needsAttention: true, arbitratedNeedsInput: true, startupStatus: "ready", agentActivity: { state: "needs_input" }, terminalActive: true },
      { ...base, logicalId: "dev.active", startupStatus: "ready", agentActivity: { state: "running" }, terminalActive: true },
      { ...base, logicalId: "dev.mismatch", startupStatus: "ready", lifecycleState: "attention_required", agentActivity: { state: "running" }, terminalActive: true, identityVerdict: { verdict: "mismatch" } },
      { ...base, logicalId: "dev.missing", startupStatus: "ready", lifecycleState: "attention_required", agentActivity: { state: "running" }, terminalActive: true, identityVerdict: { verdict: "pane_missing" } },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.failed": "failed",
      "dev.attention": "attention_required",
      "dev.input": "needs_input",
      "dev.active": "active",
      "dev.mismatch": "attention_required",
      "dev.missing": "attention_required",
    });
    const byName = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent]));
    expect(byName["dev.mismatch"]?.canRun).toBe(false);
    expect(byName["dev.missing"]?.canRun).toBe(false);
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const output = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(output.lines.find((line) => /\bmismatch\s/.test(line))).not.toContain("run ▸");
    expect(output.lines.find((line) => /\bmissing\s/.test(line))).not.toContain("run ▸");
  });
  // #4042: a seat joined with rig attach runs in an outside program. OpenRig can't start it (its launch refuses a bound seat),
  // so the TUI never offers run for it, whatever its session reads; a tmux seat that's gone still offers it.
  it("offers no run action for a seat attached from an outside program, whose liveness is unknown", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const quiet = { terminalActive: null, agentActivity: null, activityState: null, needsAttention: false };
    const nodes = [
      { ...base, ...quiet, logicalId: "dev.desk", attachmentType: "external_cli", sessionStatus: "attached", lifecycleState: "unknown" },
      { ...base, ...quiet, logicalId: "dev.ended", attachmentType: "external_cli", sessionStatus: "exited", lifecycleState: "detached" },
      { ...base, ...quiet, logicalId: "dev.gone", attachmentType: "tmux", sessionStatus: "detached", lifecycleState: "detached" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const byName = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent]));
    expect(byName["dev.desk"]).toMatchObject({ status: "attached", live: false, canRun: false });
    expect(byName["dev.ended"]?.canRun).toBe(false);
    expect(byName["dev.gone"]?.canRun).toBe(true);
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const output = renderScreen(view.get(), snap, { cols: 140, rows: 34 });
    expect(output.lines.find((line) => /\bdesk\s/.test(line))).not.toContain("run ▸");
    expect(output.lines.find((line) => /\bgone\s/.test(line))).toContain("run ▸");
  });

  it("shows a quiet seat the daemon reads as unknown as unknown, never idle, for a community harness and a built-in runtime alike", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const quiet = { startupStatus: "ready", sessionStatus: "running", terminalActive: false, agentActivity: { state: "unknown" },
      activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: null } };
    const nodes = [
      { ...base, ...quiet, logicalId: "dev.app-quiet", runtime: "synth-harness", communityHarness: { harness: "synth-harness" } },
      { ...base, ...quiet, logicalId: "dev.app-moving", runtime: "synth-harness", communityHarness: { harness: "synth-harness" }, terminalActive: true },
      { ...base, ...quiet, logicalId: "dev.app-prompt", needsAttention: true, arbitratedNeedsInput: null, runtime: "synth-harness", communityHarness: { harness: "synth-harness" }, agentActivity: { state: "needs_input" } },
      { ...base, ...quiet, logicalId: "dev.pi-quiet", runtime: "pi" },
      { ...base, ...quiet, logicalId: "dev.claude-quiet", runtime: "claude-code" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.app-quiet": "unknown",
      "dev.app-moving": "active",
      "dev.app-prompt": "needs_input",
      "dev.pi-quiet": "unknown",
      "dev.claude-quiet": "unknown",
    });
  });

  it("keeps the daemon's idle and working words, and the screen fallback only for a daemon that serves no activity word", async () => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const running = { startupStatus: "ready", sessionStatus: "running", runtime: "claude-code", agentActivity: { state: "unknown" } };
    const served = (display: string) => ({ activity: display === "idle" ? "idle-at-prompt" : display, display, needsInput: { count: 0, reason: null }, decidedBy: null });
    const nodes = [
      { ...base, ...running, logicalId: "dev.served-idle", terminalActive: false, activityState: served("idle") },
      { ...base, ...running, logicalId: "dev.served-working", terminalActive: false, activityState: served("working") },
      { ...base, ...running, logicalId: "dev.unknown-moving", terminalActive: true, activityState: served("unknown") },
      { ...base, ...running, logicalId: "dev.limit-moving", runtime: "codex", terminalActive: true,
        activityState: { ...served("unknown"), decidedBy: "window-sampling", usageLimit: { rung: "window-sampling", observedAt: "2026-12-04T07:30:00.000Z", resetsAt: null } } },
      { ...base, ...running, logicalId: "dev.legacy-quiet", terminalActive: false, activityState: undefined },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.served-idle": "idle",
      "dev.served-working": "active",
      "dev.unknown-moving": "active",
      "dev.limit-moving": "unknown",
      "dev.legacy-quiet": "idle",
    });
  });

  it("lists connected assistants and their check-in under the seat tables, one rig's in the rig view", async () => {
    const hosted = { hostId: "mm2-openrig1", members: [
      { seat: "chat@myrig", rung: false, status: "check-in-overdue", lastCheckInAt: "2026-11-12T13:05:00.000Z", expectedMinutes: 60, onRequest: false, reporter: "openrig-observed" },
      { seat: "desk@myrig", rung: false, status: "on-request", lastCheckInAt: "2026-11-12T12:00:00.000Z", expectedMinutes: null, onRequest: true, reporter: "openrig-observed" },
      { seat: "bot@downrig", rung: false, status: "a-newer-status", lastCheckInAt: null, expectedMinutes: null, onRequest: false, reporter: "openrig-observed", reason: "not shown" },
    ] };
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/queue/hosted-members": hosted }));
    expect(snap.readErrors.some((error) => error.includes("hosted"))).toBe(false);

    const rigView = createViewState({ instanceId: "t", getSnapshot: () => snap });
    rigView.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const rigLines = renderScreen(rigView.get(), snap, { cols: 220, rows: 60 }).lines.join("\n");
    expect(rigLines).toContain("Connected assistants (outside the terminal; each checks its own queue):");
    expect(rigLines).toContain(`chat@myrig  overdue: last check-in ${displayTime("2026-11-12T13:05:00.000Z")}, expected every 60 min; its schedule may be off or waiting for an approval`);
    expect(rigLines).toContain(`desk@myrig  on request: it checks its queue when a person asks it; last check-in ${displayTime("2026-11-12T12:00:00.000Z")}`);
    expect(rigLines).not.toContain("bot@downrig");

    const instanceView = createViewState({ instanceId: "t", getSnapshot: () => snap });
    instanceView.dispatch({ type: "drill", resource: "host", name: snap.hosts[0]!.name });
    const instanceLines = renderScreen(instanceView.get(), snap, { cols: 160, rows: 60 }).lines.join("\n");
    expect(instanceLines).toContain("chat@myrig  overdue:");
    // A status this TUI doesn't know reads unknown, without the newer daemon's reason.
    expect(instanceLines).toContain("bot@downrig  unknown");
    expect(instanceLines).not.toContain("not shown");
  });

  it("shows inherited-property check-in statuses as unknown", async () => {
    const hosted = { members: ["constructor", "toString"].map((status, i) => ({
      seat: `guest${i}@myrig`, status, reason: "unrecognized reason",
    })) };
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/queue/hosted-members": hosted }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const lines = renderScreen(view.get(), snap, { cols: 160, rows: 60 }).lines.join("\n");
    expect(lines).toContain("guest0@myrig  unknown");
    expect(lines).toContain("guest1@myrig  unknown");
    expect(lines).not.toContain("unrecognized reason");
  });

  it("shows connected check-ins beside a failed rig nodes read", async () => {
    const hosted = { members: [
      { seat: "chat@myrig", status: "on-request", lastCheckInAt: null },
      { seat: "other@downrig", status: "checking-in", lastCheckInAt: null },
    ] };
    const snap = await hydrateSnapshot(fixtureClient({ "/api/rigs/01JRIG/nodes": { status: 500 } },
      { "/api/queue/hosted-members": hosted }));
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const lines = renderScreen(view.get(), snap, { cols: 160, rows: 60 }).lines.join("\n");
    expect(lines).toContain("Inventory unavailable for myrig");
    expect(lines).toContain("chat@myrig  on request:");
    expect(lines).not.toContain("other@downrig");
  });

  it("a known-empty list of connected assistants stays quiet", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.hosts[0]!.connectedAssistants).toEqual([]);
    expect(snap.hosts[0]!.connectedAssistantsUnavailable).toBeUndefined();
    const view = createViewState({ instanceId: "t", getSnapshot: () => snap });
    view.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    expect(renderScreen(view.get(), snap, { cols: 160, rows: 60 }).lines.join("\n")).not.toContain("Connected assistants");
  });

  it.each([
    ["an older daemon without the route", { overrides: { "/api/queue/hosted-members": { status: 404 } } }, "this daemon doesn't serve it"],
    ["a failed read", { overrides: { "/api/queue/hosted-members": { status: 500 } } }, "the read failed: HTTP 500"],
    ["a dropped connection", { overrides: { "/api/queue/hosted-members": { status: 0 } } }, "the read failed: fetch failed"],
    ["an answer without a members list", { responses: { "/api/queue/hosted-members": { hostId: "mm2-openrig1" } } }, "the daemon's answer couldn't be read"],
  ])("%s says check-in is unavailable, not that there are none", async (_case, setup, reason) => {
    const snap = await hydrateSnapshot(fixtureClient("overrides" in setup ? setup.overrides : {}, "responses" in setup ? setup.responses : {}));
    expect(snap.hosts[0]!.connectedAssistants).toBeUndefined();
    expect(snap.hosts[0]!.connectedAssistantsUnavailable).toBe(reason);
    // Optional, like the other enrichment: the page itself still reads as whole.
    expect(snap.readErrors).toEqual([]);
    const line = `Connected assistants: check-in unavailable (${reason})`;

    const rigView = createViewState({ instanceId: "t", getSnapshot: () => snap });
    rigView.dispatch({ type: "drill", resource: "rig", name: "myrig" });
    const rigLines = renderScreen(rigView.get(), snap, { cols: 160, rows: 60 }).lines.join("\n");
    expect(rigLines).toContain(line);
    expect(rigLines).not.toContain("each checks its own queue");

    const instanceView = createViewState({ instanceId: "t", getSnapshot: () => snap });
    instanceView.dispatch({ type: "drill", resource: "host", name: snap.hosts[0]!.name });
    expect(renderScreen(instanceView.get(), snap, { cols: 160, rows: 60 }).lines.join("\n")).toContain(line);
  });

  it.each(["session_missing", "session_missing_tmux_unavailable"])("shows confirmed missing sessions as detached unless lifecycle still requires attention: %s", async reason => {
    const base = (FIXTURES["/api/rigs/01JRIG/nodes"] as Array<Record<string, unknown>>)[0]!;
    const nodes = [
      {
        ...base,
        logicalId: "dev.missing-session",
        sessionStatus: "detached",
        startupStatus: "failed",
        lifecycleState: "detached",
        terminalActive: false,
        identityVerdict: { verdict: "pane_missing", reason },
      },
      {
        ...base,
        logicalId: "dev.missing-attention",
        needsAttention: true,
        sessionStatus: "detached",
        startupStatus: "attention_required",
        lifecycleState: "attention_required",
        terminalActive: false,
        identityVerdict: { verdict: "pane_missing", reason },
      },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/rigs/01JRIG/nodes": nodes }));
    const statuses = Object.fromEntries(myrig(snap).pods[0]!.agents.map((agent) => [agent.name, agent.status]));
    expect(statuses).toEqual({
      "dev.missing-session": "detached",
      "dev.missing-attention": "attention_required",
    });
  });

  it.each([
    [String.raw`local:..\..\agents\development\implementer` + "\\", "implementer"],
    [String.raw`path:C:\团队\agents\implementer.yaml`, "implementer"],
    [String.raw`path:C:\团队\agents\unavailable.yaml`, String.raw`path:C:\团队\agents\unavailable.yaml`],
  ])("joins served native agent ref %s without inventing an unavailable spec", async (ref, expected) => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/specs/library/a1/review": {
        ...(FIXTURES["/api/specs/library/a1/review"] as Record<string, unknown>),
        pods: [{ id: "dev", label: "Development", members: [{ id: "impl", agentRef: ref, runtime: "codex", profile: "default" }], edges: [] }],
      },
    }));
    expect(snap.specs.find(s => s.name === "myrig")?.agentRefs).toEqual([expected]);
    if (expected === "implementer") expect(snap.specs.find(s => s.name === "implementer")?.usedByRigs).toEqual(["myrig"]);
  });

  it("joins Specs↔Topology over existing reads: rig agentRefs + agent usedByRigs", async () => {
    const snap = await hydrateSnapshot(fixtureClient());
    expect(snap.specs.find((s) => s.name === "myrig")?.agentRefs).toEqual(["implementer", "qa-agent"]);
    expect(snap.specs.find((s) => s.name === "implementer")?.usedByRigs).toEqual(["myrig"]);
    expect(snap.specs.find((s) => s.name === "conveyor")?.kind).toBe("workflow");
  });

  it("PULSE BLOCKED: resolves blockedOn (qitem id) to the blocker's OWNER via GET /:qitemId; human-park skipped; a miss degrades QUIETLY", async () => {
    const blockedList = [
      // agent-block: blockedOn is a qitem POINTER → resolves to the owner
      { qitemId: "b1", state: "blocked", destinationSession: "dev-a@rig", blockedOn: "qitem-blkA", handedOffTo: null, tier: null, tags: null, summary: "waiting", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
      // human-park: blockedOn is a SESSION → NOT resolved (no lookup, belongs under NEEDS YOU)
      { qitemId: "b2", state: "blocked", destinationSession: "dev-b@rig", blockedOn: "human-yeah@kernel", handedOffTo: null, tier: null, tags: null, summary: "human", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
      // agent-block whose blocker read 404s → blockerSession null, NO readError (enrichment)
      { qitemId: "b3", state: "blocked", destinationSession: "dev-c@rig", blockedOn: "qitem-gone", handedOffTo: null, tier: null, tags: null, summary: "stale", body: "", claimedAt: "2026-08-05T09:00:00.000Z", tsUpdated: "2026-08-05T09:00:00.000Z" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({ "/api/queue/qitem-gone": { status: 404 } }, {
      "/api/queue/list?state=blocked": blockedList,
      "/api/queue/qitem-blkA": { qitemId: "qitem-blkA", destinationSession: "review-r1@rig", state: "in-progress", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "the blocker", body: "", claimedAt: null, tsUpdated: "2026-08-05T09:00:00.000Z" },
    }));
    const by = Object.fromEntries(snap.blocked.map((q) => [q.qitemId, q]));
    expect(by["b1"]?.blockerSession).toBe("review-r1@rig"); // resolved owner = the blocking agent
    expect(by["b2"]?.blockerSession ?? null).toBeNull();     // human-park not resolved
    expect(by["b3"]?.blockerSession ?? null).toBeNull();     // 404 miss → null (fallback to raw at render)
    // the per-row enrichment is NOT load-bearing: a miss must not pollute readErrors
    expect(snap.readErrors.filter((e) => e.includes("queue-blocker") || e.includes("qitem-gone"))).toEqual([]);
  });

  it("PULSE PARKED (2b): builds per-seat ps/activity (session→terminalActive+lastActivityAt) from the nodes reads, and carries the in-progress read", async () => {
    const inProgress = [
      { qitemId: "qitem-p1", state: "in-progress", destinationSession: "dev-impl@myrig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "parked?", body: "", claimedAt: "2026-08-02T09:00:00.000Z", tsUpdated: "2026-08-02T09:00:00.000Z" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/queue/list?state=in-progress": inProgress }));

    // seatActivity: one entry per agent seat WITH a canonical session (svc.db has
    // none → excluded). lastActivityAt carried VERBATIM; terminalActive verbatim.
    const bySession = Object.fromEntries(snap.seatActivity.map((s) => [s.session, s]));
    expect(bySession["dev-impl@myrig"]).toEqual({ session: "dev-impl@myrig", logicalId: "dev.impl", terminalActive: false, lastActivityAt: "2026-08-02T09:15:00.000Z" });
    expect(bySession["dev-qa@myrig"]).toEqual({ session: "dev-qa@myrig", logicalId: "dev.qa", terminalActive: null, lastActivityAt: null });
    expect(snap.seatActivity.some((s) => s.session == null)).toBe(false); // infra seat (no session) excluded

    // in-progress read carried into the snapshot for the PARKED join
    expect(snap.inProgress.map((q) => q.qitemId)).toEqual(["qitem-p1"]);
    expect(snap.inProgress[0]?.destinationSession).toBe("dev-impl@myrig");
  });

  it("PULSE lanes (incr 3): carries the pending (UP NEXT) + done/handed-off (JUST FINISHED) reads and stamps hydratedAt", async () => {
    const pending = [
      { qitemId: "qp1", state: "pending", destinationSession: "dev-a@rig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "next up", body: "", claimedAt: null, tsUpdated: "2026-08-06T11:00:00.000Z" },
    ];
    const finished = [
      { qitemId: "qf1", state: "done", destinationSession: "dev-a@rig", blockedOn: null, handedOffTo: null, tier: null, tags: null, summary: "closed", body: "", claimedAt: "2026-08-06T10:00:00.000Z", tsUpdated: "2026-08-06T10:30:00.000Z" },
      { qitemId: "qf2", state: "handed-off", destinationSession: "dev-b@rig", blockedOn: null, handedOffTo: "rev@rig", tier: null, tags: null, summary: "passed on", body: "", claimedAt: "2026-08-06T09:00:00.000Z", tsUpdated: "2026-08-06T09:30:00.000Z" },
    ];
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/queue/list?state=pending&limit=50": pending,
      "/api/queue/list?state=done,handed-off&sort=updated&limit=20": finished,
    }));
    expect(snap.pending.map((q) => q.qitemId)).toEqual(["qp1"]);
    expect(snap.recentlyFinished.map((q) => q.qitemId)).toEqual(["qf1", "qf2"]);
    // hydratedAt is the TUI's own render-time completion stamp (not a daemon read) — a valid ISO
    expect(snap.hydratedAt).toBeDefined();
    expect(Number.isNaN(Date.parse(snap.hydratedAt!))).toBe(false);
  });

  it("leaves a failed read honest-empty with a NAMED error; other sections still hydrate", async () => {
    const snap = await hydrateSnapshot(fixtureClient({ "/api/review/fleet": { status: 503 } }));
    expect(snap.humanQueueProbed).toBe(false);
    expect(snap.needs).toEqual([]);
    expect(snap.readErrors).toEqual([expect.stringMatching(/review-fleet: .*503/)]);
    expect(snap.hosts.find((h) => h.id === "local")?.rigs.map((r) => r.name)).toContain("myrig");
    expectIncompleteNeedsTruth(snap);
  });
});

describe("footer stream tail via the bounded latest-active projection", () => {
  function streamClient(responses: unknown[][]): DaemonClient {
    const calls: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      const route = String(url).replace("http://x", "");
      calls.push(route);
      if (route.startsWith("/api/stream/list")) {
        return { ok: true, json: async () => responses.shift() ?? [] } as Response;
      }
      if (route in FIXTURES) return { ok: true, json: async () => FIXTURES[route] } as Response;
      return { ok: true, json: async () => [] } as Response;
    }) as typeof fetch;
    const client = new DaemonClient({ baseUrl: "http://x", fetchImpl });
    return Object.assign(client, { __calls: calls });
  }

  const item = (n: number) => ({
    streamItemId: `si-${n}`, tsEmitted: `2026-08-03T07:${String(n % 60).padStart(2, "0")}:00.000Z`,
    streamSortKey: `k${String(n).padStart(4, "0")}`, sourceSession: "qa@rig", body: `item-${n}`,
    format: "text", hintType: null, hintUrgency: null, hintDestination: null, hintTags: null, interrupt: false, archivedAt: null,
  });

  it("beyond-cap: with 6 unarchived items the ticker shows the SIXTH (QA's exact repro shape)", async () => {
    const six = Array.from({ length: 6 }, (_, i) => item(i + 1));
    const client = streamClient([six.slice(-5)]);
    const snap = await hydrateSnapshot(client, new Map());
    expect(snap.stream.at(-1)?.body).toBe("item-6");
    expect((client as unknown as { __calls: string[] }).__calls.filter((route) => route.startsWith("/api/stream/list"))).toEqual([
      "/api/stream/list?limit=5&direction=latest",
    ]);
  });

  it("archive truth replaces a cached newest row on the very next refresh", async () => {
    const client = streamClient([[item(1), item(2)], [item(1)]]);
    const first = await hydrateSnapshot(client, new Map());
    const afterArchive = await hydrateSnapshot(client, new Map());
    expect(first.stream.at(-1)?.body).toBe("item-2");
    expect(afterArchive.stream.at(-1)?.body).toBe("item-1");
  });

  it("an empty stream and a failed latest read stay honest instead of reusing stale rows", async () => {
    const empty = streamClient([[]]);
    const snap = await hydrateSnapshot(empty, new Map());
    expect(snap.stream).toEqual([]);

    const failing = new DaemonClient({
      baseUrl: "http://x",
      fetchImpl: (async (url: unknown) => {
        const route = String(url).replace("http://x", "");
        if (route.startsWith("/api/stream/list")) return { ok: false, status: 503, json: async () => ({}) } as Response;
        if (route in FIXTURES) return { ok: true, json: async () => FIXTURES[route] } as Response;
        return { ok: true, json: async () => [] } as Response;
      }) as typeof fetch,
    });
    const snap2 = await hydrateSnapshot(failing, new Map());
    expect(snap2.stream).toEqual([]);
    expect(snap2.readErrors.some((e) => e.startsWith("stream-tail"))).toBe(true);
  });

  it("one bounded read completes even when the source could always append another full page", async () => {
    let calls = 0;
    const client = streamClient([Array.from({ length: 5 }, (_, index) => item(index + 10))]);
    const original = (client as unknown as { __calls: string[] }).__calls;
    const snap = await hydrateSnapshot(client, new Map());
    calls = original.filter((route) => route.startsWith("/api/stream/list")).length;
    expect(calls).toBe(1);
    expect(snap.stream.at(-1)?.body).toBe("item-14");
  });

  it("concurrent hydrations have no shared cursor and report no false non-progress error", async () => {
    const client = streamClient([[item(1)], [item(2)]]);
    const [first, second] = await Promise.all([
      hydrateSnapshot(client, new Map()),
      hydrateSnapshot(client, new Map()),
    ]);
    expect([first.stream.at(-1)?.body, second.stream.at(-1)?.body].sort()).toEqual(["item-1", "item-2"]);
    expect([...first.readErrors, ...second.readErrors].filter((error) => error.startsWith("stream-tail"))).toEqual([]);
  });
});

describe("S05 authored source and observed consumers", () => {
  it("shows the shipped starter summary as its purpose", async () => {
    const raw = readFileSync(new URL("../../daemon/specs/rigs/launch/starter/rig.yaml", import.meta.url), "utf8");
    const { summary } = parseYaml(raw) as { summary: string };
    expect(summary).toContain("Claude Code builder and a Codex reviewer");
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw },
    }));
    expect(snap.specs.find((s) => s.name === "myrig")!.description).toBe(summary);
  });

  it.each([
    ["summary: Rig purpose\ndescription: Old purpose\nmetadata:\n  description: Older purpose", "Rig purpose"],
    ["description: Legacy purpose\nmetadata:\n  description: Older purpose", "Legacy purpose"],
    ["metadata:\n  description: Metadata purpose", "Metadata purpose"],
    ["summary: '  '\ndescription: Legacy purpose", "Legacy purpose"],
    ["summary: 123\ndescription: Legacy purpose", "Legacy purpose"],
    ["name: myrig", undefined],
    ["summary: '  '", undefined],
  ])("keeps authored purpose precedence and absence honest: %s", async (raw, expected) => {
    const snap = await hydrateSnapshot(fixtureClient({}, {
      "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw },
    }));
    expect(snap.specs.find((s) => s.name === "myrig")!.description).toBe(expected);
  });

  it("separates library declarations from served rig and seat consumers", async () => {
    const snap = await hydrateSnapshot(fixtureClient({}, { "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw: "name: myrig\ndescription: Build and review software" } }));
    const rig = snap.specs.find((s) => s.name === "myrig")!;
    expect(rig.description).toBe("Build and review software");
    expect(rig.consumers).toContainEqual(expect.objectContaining({ rig: "myrig", host: "mm2-openrig1" }));
    const agent = snap.specs.find((s) => s.name === "implementer")!;
    expect(agent.consumers).toEqual([expect.objectContaining({ agent: "dev.impl", rig: "myrig", runtime: "claude-code" })]);
    const view = createViewState({ instanceId: "proof", getSnapshot: () => snap });
    view.dispatch({ type: "jump", section: "specs" });
    view.dispatch({ type: "filter", text: "implementer" });
    view.dispatch({ type: "drill", resource: "spec", name: "implementer" });
    view.dispatch({ type: "layout", contentMaxOffset: 60, contentTargetCount: 2 });
    view.dispatch({ type: "content-scroll", delta: 6 });
    const origin = view.get();
    view.dispatch({ type: "drill", resource: "agent", name: "dev.impl", target: { host: "mm2-openrig1", rig: "myrig" } });
    expect(view.get().lastError).toBeNull();
    expect(view.get().filter).toBe("");
    view.dispatch({ type: "back" });
    expect(view.get()).toMatchObject({ drill: origin.drill, filter: "implementer", contentOffset: 6, viewTab: origin.viewTab });
  });

  it("does not report an agent spec's running seats as none when the Specs page did not read them", async () => {
    const specPage = async (focused: boolean) => {
      const full = await hydrateSnapshot(fixtureClient());
      const view = createViewState({ instanceId: "proof", getSnapshot: () => full });
      view.dispatch({ type: "jump", section: "specs" });
      view.dispatch({ type: "drill", resource: "spec", name: "implementer" });
      // The live TUI hydrates with the view context; the Specs page reads the library, not the seat inventory.
      const snap = focused ? await hydrateSnapshot(fixtureClient({}, { "/api/files/roots": { roots: [] } }), undefined, undefined, undefined, undefined, view.get()) : full;
      return renderScreen(view.get(), snap, { cols: 160, rows: 80 }).lines.join("\n");
    };
    expect(await specPage(false)).toMatch(/seats now:\s+dev\.impl/);
    const text = await specPage(true);
    expect(text).toContain("Consumer projection unavailable.");
    expect(text).toMatch(/seats now:\s+not loaded in this view/);
    expect(text).not.toMatch(/seats now:\s+\(none\)/);
  });
  it("refreshes the selected file even with the same library revision and does not hide a later failure behind its cache", async () => {
    const cache = new Map();
    const context = { section: "specs", viewTab: "configuration" as const, drill: [{ kind: "spec" as const, name: "myrig" }] };
    await hydrateSnapshot(fixtureClient(), cache, undefined, undefined, undefined, context);
    const changed = await hydrateSnapshot(fixtureClient({}, { "/api/specs/library/a1/review": { ...(FIXTURES["/api/specs/library/a1/review"] as object), raw: "summary: Changed on disk" } }), cache, undefined, undefined, undefined, context);
    expect(changed.specs.find((s) => s.name === "myrig")!.description).toBe("Changed on disk");
    const failed = await hydrateSnapshot(fixtureClient({ "/api/specs/library/a1/review": { status: 404 } }, { "/api/specs/library": [{ ...(FIXTURES["/api/specs/library"] as object[])[0], summary: "Stale index purpose" }] }), cache, undefined, undefined, undefined, context);
    const view = createViewState({ instanceId: "proof", getSnapshot: () => failed });
    view.dispatch({ type: "drill", resource: "spec", name: "myrig" });
    view.dispatch({ type: "tab", tab: "configuration" });
    const screen = renderScreen(view.get(), failed, { cols: 90, rows: 40 });
    const body = screen.lines.join("\n");
    expect(body).toContain("Source unavailable");
    expect(body).not.toContain("Stale index purpose");
    expect(failed.specs.find((s) => s.name === "myrig")!.description).toBeUndefined();
    expect(body).not.toContain("0 pods");
    expect(body).toContain("Observed consumers");
    expect(screen.lines.every((line) => line.length <= 90)).toBe(true);
  });
});
