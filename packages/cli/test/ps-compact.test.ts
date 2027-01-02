// OPR.0.4.0.25 — rig ps token-safe defaults (compact-by-default projection-trim).
// Large multi-rig fixture exercises compact default, --full byte-equivalence,
// --rig/--session filters, and field-set honesty. Mirrors ps.test.ts harness.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { DaemonClient } from "../src/client.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errLogs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const errLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { errLogs.push(args.map(String).join(" ")); };
    process.exitCode = undefined;
    try { await fn(); } catch { /* commander throws on exitOverride */ }
    const exitCode = process.exitCode;
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExitCode;
    resolve({ logs, errLogs, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-06-19T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

// --- Large multi-rig fixture ---
// 3 rigs, ~15 nodes total, with fat fields (contextUsage, agentActivity,
// resumeCommand, tmuxAttachCommand, extra [key:string]:unknown fields).
// This is the minimum to prove the compact-default token regression.

function makeFatNode(rigId: string, rigName: string, logicalId: string, opts?: {
  needsAttention?: boolean;
  lifecycleState?: string;
  sessionStatus?: string;
  startupStatus?: string;
  activityState?: string;
  activityReason?: string;
  identityReason?: string;
  hasAssignedWork?: boolean;
  assignedWorkCount?: number;
  pendingWorkCount?: number;
  inProgressWorkCount?: number;
  blockedWorkCount?: number;
  latestError?: string | null;
  contextPercent?: number | null;
}) {
  return {
    rigId,
    rigName,
    nodeId: `node-${logicalId}`,
    needsAttention: opts?.needsAttention ?? false,
    arbitratedNeedsInput: null,
    needsInputEvidence: null,
    logicalId,
    podId: `pod-${logicalId.split(".")[0]}`,
    podNamespace: logicalId.split(".")[0],
    canonicalSessionName: `${logicalId.replace(".", "-")}@${rigName}`,
    // Slice 13 fix 2 — the daemon stamps every served row with its boot-reconciled
    // self-id; the fixture mirrors the served shape so the compact/full ratio guard
    // measures real surfaces.
    hostSelfId: "host-84c37990",
    nodeKind: "agent" as const,
    runtime: "claude-code",
    sessionStatus: opts?.sessionStatus ?? "running",
    modelObservation: opts?.sessionStatus && opts.sessionStatus !== "running" ? {
      status: "unknown", model: null, source: null, observedAt: null,
      generation: "11111111-1111-4111-8111-111111111111", reason: "seat-not-running",
    } : {
      status: "observed", model: "claude-opus-4-20250514", source: "claude-assistant-response",
      observedAt: "2026-06-19T12:00:00.000Z", generation: "11111111-1111-4111-8111-111111111111", reason: null,
    },
    startupStatus: opts?.startupStatus ?? "ready",
    restoreOutcome: "n-a",
    lifecycleState: opts?.lifecycleState ?? "running",
    identityVerdict: opts?.identityReason ? { verdict: "pane_missing", reason: opts.identityReason } : null,
    tmuxAttachCommand: `tmux attach -t ${logicalId.replace(".", "-")}@${rigName}`,
    resumeCommand: `claude --resume /path/to/session/${logicalId}`,
    latestError: opts?.latestError ?? null,
    terminalActive: true,
    hasAssignedWork: opts?.hasAssignedWork ?? false,
    assignedWorkCount: opts?.assignedWorkCount ?? opts?.pendingWorkCount ?? 0,
    pendingWorkCount: opts?.pendingWorkCount ?? 0,
    inProgressWorkCount: opts?.inProgressWorkCount ?? 0,
    blockedWorkCount: opts?.blockedWorkCount ?? 0,
    agentActivity: {
      state: opts?.activityState ?? "running",
      reason: opts?.activityReason ?? "mid_work_pattern",
      evidenceSource: "pane_heuristic",
      sampledAt: "2026-06-19T12:00:00.000Z",
      evidence: "Working on slice 25",
    },
    contextUsage: {
      availability: opts?.contextPercent === null ? "unknown" : "known",
      usedPercentage: opts?.contextPercent ?? 45,
      fresh: true,
      state: (opts?.contextPercent ?? 45) >= 80 ? "critical" : (opts?.contextPercent ?? 45) >= 60 ? "warning" : "low",
      sampledAt: "2026-06-19T12:00:00.000Z",
    },
    // Extra unknown fields that [key: string]: unknown picks up — these MUST
    // survive in --full but be dropped in compact.
    resolvedSpecHash: "abc123def456",
    agentRef: { provider: "anthropic", model: "claude-opus-4-20250514" },
    recoveryGuidance: "If this node is stuck, try: rig restart --session " + `${logicalId.replace(".", "-")}@${rigName}` + ". Detailed recovery steps: check tmux session, verify daemon health, ensure the agent process is running and responsive to signals. Additional context: this is a long recovery guidance string that adds significant token weight to every node entry in the default output.",
  };
}

const RIG_A_NODES = [
  makeFatNode("rig-a", "openrig-build", "orch1.lead"),
  makeFatNode("rig-a", "openrig-build", "orch1.peer"),
  makeFatNode("rig-a", "openrig-build", "dev1.impl"),
  makeFatNode("rig-a", "openrig-build", "dev1.qa"),
  makeFatNode("rig-a", "openrig-build", "rev1.r1"),
  makeFatNode("rig-a", "openrig-build", "rev1.r2"),
  // One attention node — reason must appear in compact
  makeFatNode("rig-a", "openrig-build", "dev1.design", {
    needsAttention: true,
    lifecycleState: "attention_required",
    startupStatus: "attention_required",
    activityState: "needs_input",
    activityReason: "approval_pending",
    latestError: "Compaction imminent",
    hasAssignedWork: true,
    assignedWorkCount: 6,
    pendingWorkCount: 3,
    inProgressWorkCount: 2,
    blockedWorkCount: 1,
    contextPercent: 92,
  }),
  makeFatNode("rig-a", "openrig-build", "ops.missing", {
    lifecycleState: "detached", sessionStatus: "detached", activityState: "unknown",
    identityReason: "session_missing",
  }),
];

const RIG_B_NODES = [
  makeFatNode("rig-b", "openrig-comms", "orch1.lead"),
  makeFatNode("rig-b", "openrig-comms", "orch1.peer"),
  makeFatNode("rig-b", "openrig-comms", "content1.writer"),
  makeFatNode("rig-b", "openrig-comms", "content1.editor"),
  makeFatNode("rig-b", "openrig-comms", "comm1.social"),
];

const RIG_C_NODES = [
  makeFatNode("rig-c", "openrig-velocity", "orch1.lead", {
    hasAssignedWork: true,
    assignedWorkCount: 7,
    pendingWorkCount: 5,
    inProgressWorkCount: 1,
    blockedWorkCount: 1,
  }),
  makeFatNode("rig-c", "openrig-velocity", "dev1.driver"),
  makeFatNode("rig-c", "openrig-velocity", "dev1.qa"),
];

const ALL_NODES = [...RIG_A_NODES, ...RIG_B_NODES, ...RIG_C_NODES];
const TOTAL_NODE_COUNT = ALL_NODES.length; // 15

const PS_DATA = [
  { rigId: "rig-a", name: "openrig-build", rigName: "openrig-build", nodeCount: 7, runningCount: 7, status: "running", lifecycleState: "attention_required", uptime: "2h", latestSnapshot: null },
  { rigId: "rig-b", name: "openrig-comms", rigName: "openrig-comms", nodeCount: 5, runningCount: 5, status: "running", lifecycleState: "running", uptime: "1h", latestSnapshot: null },
  { rigId: "rig-c", name: "openrig-velocity", rigName: "openrig-velocity", nodeCount: 3, runningCount: 3, status: "running", lifecycleState: "running", uptime: "30m", latestSnapshot: null },
];

const NODES_BY_RIG: Record<string, unknown[]> = {
  "rig-a": RIG_A_NODES,
  "rig-b": RIG_B_NODES,
  "rig-c": RIG_C_NODES,
};

describe("OPR.0.4.0.25 — rig ps token-safe defaults", () => {
  let server: http.Server;
  let port: number;
  let savedSessionName: string | undefined;
  // The kernel's status, served only by the tests that set it (otherwise 404, as a daemon without a kernel answers).
  let kernelStatus: Record<string, unknown> | null = null;

  beforeAll(async () => {
    savedSessionName = process.env.OPENRIG_SESSION_NAME;
    delete process.env.OPENRIG_SESSION_NAME;
    server = http.createServer((req, res) => {
      const m = req.url?.match(/^\/api\/rigs\/([^/]+)\/nodes(?:\?.*)?$/);
      if (m && req.method === "GET") {
        const rigId = decodeURIComponent(m[1]!);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(NODES_BY_RIG[rigId] ?? []));
      } else if (req.url?.split("?")[0] === "/api/ps" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(PS_DATA));
      } else if (req.url === "/api/kernel/status" && req.method === "GET" && kernelStatus) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(kernelStatus));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    allowFetchTarget(`http://127.0.0.1:${port}`);
  });

  afterAll(() => {
    server.close();
    resetFetchAllowlist();
    if (savedSessionName !== undefined) process.env.OPENRIG_SESSION_NAME = savedSessionName;
  });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(psCommand(runningDeps(port)));
    return prog;
  }

  // -- AC-1: token-safe default (the regression) --
  it.each(["observed", "unknown"])("r2: AC-1 compact stays below full /2.7 with real %s observations on every row", async status => {
    const originals = ALL_NODES.map(n => n.modelObservation);
    if (status === "unknown") for (const n of ALL_NODES) n.modelObservation = {
      status: "unknown", model: null, source: null, observedAt: null,
      generation: "11111111-1111-4111-8111-111111111111", reason: n.sessionStatus === "running" ? "record-identity-missing-or-ambiguous" : "seat-not-running",
    } as unknown as typeof n.modelObservation;
    try {
    const { logs: defaultLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const { logs: fullLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--full"]);
    });

    const defaultOutput = defaultLogs.join("");
    const fullOutput = fullLogs.join("");

    // Compact must be significantly smaller than full. Re-based /3 → /2.8 for
    // slice 13 fix 2: hostSelfId is one ruled scalar added to BOTH projections
    // (host attribution must ride the token-safe default — a merged roster
    // without it reads as authoritative), which moves the ratio without any
    // heavy field returning. Re-based /2.8 → /2.7 when compact gained the one
    // decided `activity` word per row (the word rig ps and MCP show), again no
    // heavy field. The real regression guard — heavy fields stay
    // omitted from compact — is asserted directly in AC-7.
    expect(defaultOutput.length).toBeLessThan(fullOutput.length / 2.7);
    // Sanity: full output exists and is nontrivial
    expect(fullOutput.length).toBeGreaterThan(1000);
    } finally { ALL_NODES.forEach((n, i) => n.modelObservation = originals[i]!); }
  });

  // -- AC-2: same breadth (no node dropped) --
  it("AC-2: compact default lists ALL nodes (same count as --full)", async () => {
    const { logs: defaultLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const { logs: fullLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--full"]);
    });

    const defaultNodes = JSON.parse(defaultLogs.join(""));
    const fullNodes = JSON.parse(fullLogs.join(""));

    expect(Array.isArray(defaultNodes)).toBe(true);
    expect(Array.isArray(fullNodes)).toBe(true);
    expect(defaultNodes.length).toBe(TOTAL_NODE_COUNT);
    expect(fullNodes.length).toBe(TOTAL_NODE_COUNT);
  });

  // -- AC-3: --full --json is byte-equivalent to today's default --
  // Today's default emits the raw fat array. After this slice, --full must
  // emit that same raw array. We capture today's behavior as the golden.
  it("AC-3: --full --json is byte-equivalent to today's raw default", async () => {
    // Today's default IS the full raw array (no compact yet).
    // After slice-25, --full must produce the same output as today's default.
    const { logs: fullLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--full"]);
    });

    const fullOutput = fullLogs.join("");
    const fullParsed = JSON.parse(fullOutput);

    // Must be a bare array (not an envelope)
    expect(Array.isArray(fullParsed)).toBe(true);
    expect(fullParsed.length).toBe(TOTAL_NODE_COUNT);

    // Must preserve [key: string]: unknown extras
    const firstNode = fullParsed[0];
    expect(firstNode.resolvedSpecHash).toBeDefined();
    expect(firstNode.agentRef).toBeDefined();
    expect(firstNode.recoveryGuidance).toBeDefined();

    // Must preserve full agentActivity object
    expect(firstNode.agentActivity).toBeDefined();
    expect(firstNode.agentActivity.evidenceSource).toBeDefined();
    expect(firstNode.agentActivity.evidence).toBeDefined();

    // Must preserve full contextUsage object
    expect(firstNode.contextUsage).toBeDefined();
    expect(firstNode.contextUsage.usedPercentage).toBeDefined();
  });

  // -- AC-4: compact field set --
  it("AC-4: compact projection includes the specified field set", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const nodes = JSON.parse(logs.join(""));

    for (const node of nodes) {
      // Required fields present
      expect(node).toHaveProperty("rigName");
      expect(node).toHaveProperty("canonicalSessionName");
      expect(node).toHaveProperty("lifecycleState");
      expect(node.agentActivity).toBeDefined();
      expect(node.agentActivity).toHaveProperty("state");
      expect(node).toHaveProperty("hasAssignedWork");
      expect(node).toHaveProperty("assignedWorkCount");
      expect(node).toHaveProperty("pendingWorkCount");
      // Detailed state siblings stay available through --full/--fields; compact
      // keeps every base key plus the total needed to render claimed work honestly.
      expect(node.inProgressWorkCount).toBeUndefined();
      expect(node.blockedWorkCount).toBeUndefined();

      // Excluded heavy fields absent
      expect(node.contextUsage).toBeUndefined();
      expect(node.recoveryGuidance).toBeUndefined();
      expect(node.resolvedSpecHash).toBeUndefined();
      expect(node.agentRef).toBeUndefined();
      expect(node.resumeCommand).toBeUndefined();
      expect(node.tmuxAttachCommand).toBeUndefined();

      // agentActivity is compact (state only, plus reason when attention)
      expect(node.agentActivity.evidenceSource).toBeUndefined();
      expect(node.agentActivity.evidence).toBeUndefined();
      expect(node.agentActivity.sampledAt).toBeUndefined();
    }
  });

  it("AC-4: attention node includes reason + latestError; healthy node omits reason", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const nodes = JSON.parse(logs.join(""));

    // dev1.design is the attention node
    const attentionNode = nodes.find((n: { canonicalSessionName: string }) =>
      n.canonicalSessionName === "dev1-design@openrig-build"
    );
    expect(attentionNode).toBeDefined();
    expect(attentionNode.agentActivity.state).toBe("needs_input");
    expect(attentionNode.agentActivity.reason).toBe("approval_pending");
    expect(attentionNode.latestError).toBe("Compaction imminent");

    // orch1.lead is healthy — reason should be omitted
    const healthyNode = nodes.find((n: { canonicalSessionName: string }) =>
      n.canonicalSessionName === "orch1-lead@openrig-build"
    );
    expect(healthyNode).toBeDefined();
    expect(healthyNode.agentActivity.state).toBe("running");
    expect(healthyNode.agentActivity.reason).toBeUndefined();
    expect(healthyNode.latestError).toBeUndefined();
  });

  it.each([false, true])("keeps old-daemon diagnostics with unknown attention (failed: %s)", async (failed) => {
    const node = RIG_B_NODES[0]!;
    const original = { ...node };
    Reflect.deleteProperty(node, "needsAttention");
    Object.assign(node, { startupStatus: failed ? "failed" : "ready", latestError: failed ? "startup failure" : null,
      agentActivity: { ...node.agentActivity, state: "needs_input", reason: "approval_pending" } });
    try {
      const json = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--json"]).then(() => {}));
      const entry = JSON.parse(json.logs.join(""))[0];
      expect(entry).not.toHaveProperty("needsAttention");
      expect(entry.agentActivity.reason).toBe("approval_pending");
      if (failed) expect(entry.latestError).toBe("startup failure");
      const text = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms"]).then(() => {}));
      expect(text.logs.join("\n")).toContain(failed ? "startup failure" : "approval_pending");
      expect(text.logs.find((line) => line.includes(node.canonicalSessionName))).toMatch(/\?\s+(startup failure|approval_pending)/);
    } finally { Object.assign(node, original); }
  });

  it.each([
    // A served question on a seat that also carries a recorded startup error: the question's reason.
    { arbitrated: true, questionReason: "permission_prompt", expected: "permission_prompt" },
    // A served question whose reason isn't served: never the recorded error.
    { arbitrated: true, questionReason: null, expected: "reason unavailable" },
    // A served "no" with a stale needs_input hook: no question, so the recorded error leads as before.
    { arbitrated: false, questionReason: null, expected: "startup failure" },
  ])("REASON names a live question's reason over a recorded error, with the daemon's precedence (arbitrated: $arbitrated)", async ({ arbitrated, questionReason, expected }) => {
    const node = RIG_B_NODES[0]!;
    const original = { ...node };
    Object.assign(node, { needsAttention: true, arbitratedNeedsInput: arbitrated, startupStatus: "failed", latestError: "startup failure",
      activityState: { activity: "needs_input", display: "needs input", needsInput: { count: arbitrated ? 1 : 0, reason: questionReason }, decidedBy: "hook" },
      agentActivity: { ...node.agentActivity, state: "needs_input", reason: "approval_pending" } });
    try {
      const text = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms"]).then(() => {}));
      expect(text.logs.find((line) => line.includes(node.canonicalSessionName))).toMatch(new RegExp(`yes\\s+${expected}\\s*$`));
    } finally {
      // Restore the shared fixture exactly, including dropping keys it didn't have (activityState).
      for (const key of Object.keys(node)) if (!(key in original)) Reflect.deleteProperty(node, key);
      Object.assign(node, original);
    }
  });

  it.each([[false, false], [true, false], [false, true]])("shows current limits without hiding startup failures (stale: %s, failed: %s)", async (stale, failed) => {
    const node = RIG_B_NODES[0]!;
    const original = { agentActivity: node.agentActivity, startupStatus: node.startupStatus, latestError: node.latestError, needsAttention: node.needsAttention };
    node.agentActivity = {
      ...original.agentActivity, state: "unknown", reason: "usage_limit", evidenceSource: "runtime_hook",
      rawEvent: "at_limit", stale, fallback: false,
    } as typeof original.agentActivity;
    if (failed) Object.assign(node, { startupStatus: "failed", latestError: "startup failure", needsAttention: true });
    try {
      const json = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--json"]).then(() => {}));
      const activity = JSON.parse(json.logs.join(""))[0].agentActivity;
      expect(activity.state).toBe("unknown");
      expect.soft(activity.reason).toBe(stale ? undefined : "usage_limit");
      const text = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms"]).then(() => {}));
      expect(text.logs.join("\n").includes("usage_limit")).toBe(!stale && !failed);
      if (failed) expect(text.logs.join("\n")).toContain("startup failure");
    } finally {
      Object.assign(node, original);
    }
  });

  // #99: a Claude seat held at its usage limit (the oracle's limit, not Codex's at_limit hook) reads as the limit and its
  // reset in the table, keeps its reason and the limit in compact JSON, and the rig's ACTIVE cell says it isn't working.
  it("shows a Claude seat held at its usage limit, its reset, and how many active seats are at their limit", async () => {
    const node = RIG_B_NODES[0]!;
    const original = { ...node };
    const usageLimit = { rung: "lifecycle-hooks", observedAt: "2026-12-30T17:00:00.000Z", resetsAt: "2026-12-30T19:00:00.000Z", reset: "pending" };
    Object.assign(node, {
      activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", usageLimit },
      agentActivity: { state: "unknown", reason: "usage_limit", evidenceSource: "runtime_hook", sampledAt: usageLimit.observedAt, evidence: null,
        resetsAt: usageLimit.resetsAt, stale: false },
      terminalActive: true,
    });
    const rig = PS_DATA.find((r) => r.rigId === "rig-b")!;
    const rigOriginal = { ...rig };
    Object.assign(rig, { activeCount: 2, usageLimitCount: 1, activeAtUsageLimitCount: 1 });
    try {
      const json = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--json"]).then(() => {}));
      const row = JSON.parse(json.logs.join(""))[0];
      expect(row.activity).toBe("usage limit");
      expect(row.agentActivity).toEqual({ state: "unknown", reason: "usage_limit" });
      expect(row.usageLimit).toEqual({ observedAt: usageLimit.observedAt, resetsAt: usageLimit.resetsAt, reset: "pending" });
      const text = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms"]).then(() => {}));
      expect(text.logs.find((l) => l.includes(node.canonicalSessionName!))).toMatch(/usage limit\s.*resets 2026-12-30 19:00Z\s*$/);
      const rigs = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps"]).then(() => {}));
      expect(rigs.logs.find((l) => l.includes("openrig-comms"))).toContain("2 (1 at limit)");
    } finally {
      for (const key of Object.keys(node)) if (!(key in original)) Reflect.deleteProperty(node, key);
      Object.assign(node, original);
      for (const key of Object.keys(rig)) if (!(key in rigOriginal)) Reflect.deleteProperty(rig, key);
      Object.assign(rig, rigOriginal);
    }
  });

  // An older daemon serves the limit without its reset state: the compact JSON reads the stated time against the clock.
  // A sign-in failure the daemon keeps beside a held limit keeps its own reason in REASON, with the reset after it.
  it("reads an unstated reset state from the clock, and keeps a provider failure's reason beside the reset", async () => {
    const node = RIG_B_NODES[0]!;
    const original = { ...node };
    const usageLimit = { rung: "lifecycle-hooks", observedAt: "2020-01-01T00:00:00.000Z", resetsAt: "2020-01-01T09:00:00.000Z" };
    Object.assign(node, {
      activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "lifecycle-hooks", usageLimit },
      agentActivity: { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: usageLimit.observedAt, evidence: null, stale: false },
      needsAttention: true, latestError: null,
    });
    try {
      const json = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--json"]).then(() => {}));
      expect(JSON.parse(json.logs.join(""))[0].usageLimit.reset).toBe("passed");
      const text = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms"]).then(() => {}));
      expect(text.logs.find((l) => l.includes(node.canonicalSessionName!))).toContain("provider_auth_error; reset 2020-01-01 09:00Z passed");
      const full = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--full"]).then(() => {}));
      expect(full.logs.join("\n")).toContain("provider_auth_error; reset 2020-01-01 09:00Z passed");
    } finally {
      for (const key of Object.keys(node)) if (!(key in original)) Reflect.deleteProperty(node, key);
      Object.assign(node, original);
    }
  });

  // The full table keeps its diagnostic first (a recorded error here) and adds the held limit's reset after it, as the compact
  // table does, with or without a counted question.
  it.each([[0], [1]])("the full table keeps a recorded error and adds the held reset (counted questions: %i)", async (questions) => {
    const node = RIG_B_NODES[0]!;
    const original = { ...node };
    const usageLimit = { rung: "lifecycle-hooks", observedAt: "2020-01-01T00:00:00.000Z", resetsAt: null, reset: "unknown" };
    Object.assign(node, {
      activityState: { activity: "unknown", display: questions ? "needs-input" : "unknown", needsInput: { count: questions, reason: questions ? "permission_prompt" : null },
        decidedBy: "lifecycle-hooks", usageLimit },
      latestError: "startup failure", needsAttention: true,
    });
    try {
      const full = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-comms", "--full"]).then(() => {}));
      const row = full.logs.find((l) => l.includes(node.canonicalSessionName!))!;
      expect(row).toContain("startup failure; reset not stated");
    } finally {
      for (const key of Object.keys(node)) if (!(key in original)) Reflect.deleteProperty(node, key);
      Object.assign(node, original);
    }
  });

  // -- AC-5: --rig and --session filters compose --
  it("AC-5: --rig narrows to nodes of that rig", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--json", "--rig", "openrig-comms"]);
    });
    const nodes = JSON.parse(logs.join(""));
    expect(nodes.length).toBe(RIG_B_NODES.length);
    for (const n of nodes) {
      expect(n.rigName).toBe("openrig-comms");
    }
  });

  it("AC-5: --session narrows to matching session", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--session", "dev1-driver@openrig-velocity"]);
    });
    const nodes = JSON.parse(logs.join(""));
    expect(nodes.length).toBe(1);
    expect(nodes[0].canonicalSessionName).toBe("dev1-driver@openrig-velocity");
  });

  it("AC-5: --rig composes with --full (full payload, rig-filtered)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--json", "--rig", "openrig-velocity", "--full"]);
    });
    const nodes = JSON.parse(logs.join(""));
    expect(nodes.length).toBe(RIG_C_NODES.length);
    // Full payload has the heavy fields
    expect(nodes[0].contextUsage).toBeDefined();
    expect(nodes[0].recoveryGuidance).toBeDefined();
    expect(nodes[0].resolvedSpecHash).toBeDefined();
  });

  it("AC-5: --session composes with compact (compact payload, session-filtered)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--session", "orch1-lead@openrig-build"]);
    });
    const nodes = JSON.parse(logs.join(""));
    expect(nodes.length).toBe(1);
    // Compact — no heavy fields
    expect(nodes[0].contextUsage).toBeUndefined();
    expect(nodes[0].recoveryGuidance).toBeUndefined();
  });

  // -- AC-6: help text --
  it("AC-6: help text documents compact default, --full, --rig, --session, queue frontier", () => {
    const psCmd = psCommand(runningDeps(port));
    let helpOutput = "";
    psCmd.configureOutput({ writeOut: (s) => { helpOutput += s; } });
    psCmd.outputHelp();
    expect(helpOutput).toContain("--full");
    expect(helpOutput).toContain("--rig");
    expect(helpOutput).toContain("--session");
    expect(helpOutput).toContain("current-rig");
    expect(helpOutput).toContain("compact");
  });

  // -- AC-7: both paths in one suite --
  it("AC-7: default compact and --full exercised on same fixture (regression guard)", async () => {
    const { logs: compactLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const { logs: fullLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--full"]);
    });

    const compact = JSON.parse(compactLogs.join(""));
    const full = JSON.parse(fullLogs.join(""));

    // Both are bare arrays with the same node count
    expect(Array.isArray(compact)).toBe(true);
    expect(Array.isArray(full)).toBe(true);
    expect(compact.length).toBe(full.length);

    // Compact is much smaller (re-based /3 → /2.8 → /2.7 with AC-1 — see its comment)
    expect(compactLogs.join("").length).toBeLessThan(fullLogs.join("").length / 2.7);

    // Full preserves all fields; compact omits heavy ones
    expect(full[0].contextUsage).toBeDefined();
    expect(compact[0].contextUsage).toBeUndefined();
    expect(full[0]).toHaveProperty("inProgressWorkCount");
    expect(full[0]).toHaveProperty("blockedWorkCount");
  });

  // -- Composition: --fields overrides compact (existing behavior preserved) --
  it("--fields overrides compact (explicit projection takes precedence)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "rigName,canonicalSessionName"]);
    });
    const parsed = JSON.parse(logs.join(""));
    // --fields triggers envelope
    const entries = parsed.entries;
    expect(entries.length).toBe(TOTAL_NODE_COUNT);
    expect(Object.keys(entries[0])).toEqual(["rigName", "canonicalSessionName"]);
  });

  it("--fields exposes the exact assigned-work state breakdown omitted from compact rows", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync([
        "node", "rig", "ps", "--nodes", "-A", "--json", "--fields",
        "canonicalSessionName,assignedWorkCount,pendingWorkCount,inProgressWorkCount,blockedWorkCount",
      ]);
    });
    const entries = JSON.parse(logs.join("")).entries;
    const assigned = entries.find((entry: Record<string, unknown>) =>
      entry.canonicalSessionName === "dev1-design@openrig-build");
    expect(assigned).toEqual({
      canonicalSessionName: "dev1-design@openrig-build",
      assignedWorkCount: 6,
      pendingWorkCount: 3,
      inProgressWorkCount: 2,
      blockedWorkCount: 1,
    });
  });

  it.each([
    { mode: "compact", args: [] },
    { mode: "full", args: ["--full"] },
    { mode: "fields", args: ["--fields", "logicalId,intentionallyStopped"] },
  ])(
    "preserves explicit stop intent in $mode node JSON",
    async ({ args: extra }) => {
      const original = NODES_BY_RIG["rig-c"];
      NODES_BY_RIG["rig-c"] = [
        { ...RIG_C_NODES[0], intentionallyStopped: true, sessionStatus: "exited" },
        { ...RIG_C_NODES[1], intentionallyStopped: false },
        RIG_C_NODES[2], // Older daemons omit the field.
      ];
      try {
        const { logs, errLogs, exitCode } = await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-velocity", "--json", ...extra]);
        });
        expect(exitCode ?? 0, errLogs.join("\n")).toBe(0);
        const output = JSON.parse(logs.join(""));
        const entries = Array.isArray(output) ? output : output.entries;
        expect(entries[0].intentionallyStopped).toBe(true);
        expect(entries[1].intentionallyStopped).toBe(false);
        expect(entries[2]).not.toHaveProperty("intentionallyStopped");
      } finally {
        NODES_BY_RIG["rig-c"] = original;
      }
    },
  );

  // -- --verbose alias --
  it("--verbose is an alias for --full", async () => {
    const { logs: fullLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--full"]);
    });
    const { logs: verboseLogs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--verbose"]);
    });
    expect(fullLogs.join("")).toBe(verboseLogs.join(""));
  });

  // -- Default shape is bare array (back-compat) --
  it("compact default --json stays a bare array (not envelope)", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]);
    });
    const parsed = JSON.parse(logs.join(""));
    expect(Array.isArray(parsed)).toBe(true);
    // Not an envelope object — a bare array has no own 'entries' property
    expect(Object.prototype.hasOwnProperty.call(parsed, "entries")).toBe(false);
  });

  // -- Human table compact --
  it.each(["compact", "full", "json"])("preserves a pending startup continuation in %s node output", async mode => {
    const node = RIG_A_NODES.find(n => n.startupStatus === "attention_required")!;
    const previous = node.latestError;
    const command = `rig seat continue '${node.canonicalSessionName}'`;
    node.latestError = `Startup requires attention: resolve the native provider prerequisite before startup context can be delivered; After resolving it in ${node.canonicalSessionName}, run: ${command}`;
    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", ...(mode === "full" ? ["--full"] : mode === "json" ? ["--json"] : [])]);
      });
      const output = logs.join("\n");
      expect(output).toContain(command);
      expect(output).toContain(node.canonicalSessionName);
      if (mode === "json") expect(Array.isArray(JSON.parse(output))).toBe(true);
      else expect(output).toContain(`Startup details (${node.canonicalSessionName}):`);
    } finally { node.latestError = previous; }
  });

  // #5275: a kernel boot whose queue worker's startup turn failed on its Claude sign-in. Its recorded error says to continue the
  // seat; with the kernel's sign-in unconfirmed, its one recovery is the fresh launch, so every view shows that instead.
  it.each(["compact", "full", "json"])("#5275: a kernel seat whose Claude sign-in failed shows that failure and the fresh launch in %s node output", async mode => {
    const seat = "queue-worker@kernel";
    const recorded = "Claude is running but cannot continue until the user logs in.; The seat hasn't read its startup context. "
      + "Continuing delivers the whole startup again, the refused turn included.; "
      + `After resolving it in ${seat}, run: rig seat continue '${seat}'`;
    const shown = `provider_auth_error (authentication_failed). Claude sign-in failed for ${seat}. Once Claude's login is in place (a stored `
      + "login, or CLAUDE_CODE_OAUTH_TOKEN exported in your shell's startup files), start it again in a new terminal. A token exported in "
      + "your shell's startup files never reaches the old terminal, which rig seat continue, rig seat restart and a daemon restart keep. "
      + `Start it with: rig seat launch ${seat} --fresh --stop --reason "Claude sign-in"`;
    const worker = { ...makeFatNode("rig-k", "kernel", "queue.worker", { needsAttention: true, startupStatus: "attention_required",
      lifecycleState: "attention_required", latestError: recorded }),
      agentActivity: { state: "unknown", reason: "provider_auth_error", evidenceSource: "runtime_hook", sampledAt: "2026-12-22T23:00:00Z",
        evidence: null, rawEvent: "StopFailure", rawSubtype: "authentication_failed", stale: false } };
    PS_DATA.push({ rigId: "rig-k", name: "kernel", rigName: "kernel", nodeCount: 1, runningCount: 1, status: "running",
      lifecycleState: "attention_required", uptime: "5m", latestSnapshot: null });
    NODES_BY_RIG["rig-k"] = [worker];
    kernelStatus = { kernel_state: "bootstrap_failed", sign_in_unconfirmed: "Claude's sign-in wasn't confirmed: this daemon was started by a command Claude Code ran.",
      agents: [{ session_name: seat, runtime: "claude-code", startup_status: "attention_required" }] };
    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "kernel", ...(mode === "full" ? ["--full"] : mode === "json" ? ["--json"] : [])]);
      });
      const output = logs.join("\n");
      expect(output).not.toContain(`rig seat continue '${seat}'`);
      if (mode === "json") {
        expect((JSON.parse(output) as Array<Record<string, unknown>>).find(n => n.canonicalSessionName === seat)?.latestError).toBe(shown);
      } else {
        expect(output).toContain(`Startup details (${seat}): ${shown}`);
        expect(output.split("\n").find(line => line.includes(seat) && !line.startsWith("Startup details"))).toContain("provider_auth_error");
      }
      // A kernel whose sign-in was confirmed keeps the seat's recorded error and its continue advice.
      kernelStatus = { kernel_state: "bootstrap_failed", agents: kernelStatus.agents };
      const confirmed = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "kernel", ...(mode === "json" ? ["--json"] : [])]);
      });
      expect(confirmed.logs.join("\n")).toContain(`rig seat continue '${seat}'`);
    } finally {
      PS_DATA.pop();
      delete NODES_BY_RIG["rig-k"];
      kernelStatus = null;
    }
  });

  it("a seat the daemon put to sleep reads asleep, and an on_demand seat says so in compact JSON", async () => {
    const node = RIG_C_NODES[0] as Record<string, unknown>;
    const saved = { ...node };
    Object.assign(node, { standbyStopped: true, onDemand: true, sessionStatus: "exited", lifecycleState: "recoverable" });
    try {
      const { logs } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
      const line = logs.join("\n").split("\n").find((l) => l.includes(String(node["canonicalSessionName"])));
      expect(line).toContain("asleep");
      const { logs: json } = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
      const rows = JSON.parse(json.join("")) as Array<Record<string, unknown>>;
      expect(rows.find((r) => r["canonicalSessionName"] === node["canonicalSessionName"])).toMatchObject({ standbyStopped: true, onDemand: true });
    } finally {
      for (const key of Object.keys(node)) delete node[key];
      Object.assign(node, saved);
    }
  });

  it("compact default human table uses compact columns and omits full-only columns", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]);
    });
    const output = logs.join("\n");
    // Compact headers present
    expect(output).toContain("RIG");
    expect(output).toContain("SESSION");
    expect(output).toContain("LIFECYCLE");
    expect(output).toContain("ACTIVITY");
    expect(output).toContain("WORK");
    // Full-only headers absent
    expect(output).not.toContain("CTX");
    expect(output).not.toContain("RESTORE");
    expect(output).not.toContain("RUNTIME");
    expect(output).not.toContain("STARTUP");
    expect(output).not.toContain("TERMINAL");
    expect(output).not.toContain("POD");
    expect(output).not.toContain("MEMBER");
    // All nodes rendered (same breadth)
    expect(output).toContain("orch1-lead@openrig-build");
    expect(output).toContain("dev1-driver@openrig-velocity");
    const assignedLine = output.split("\n").find((line) => line.includes("dev1-design@openrig-build"));
    expect(assignedLine).toBeDefined();
    // WORK begins after the fixed RIG/SESSION/LIFECYCLE/ACTIVITY columns, each followed by a one-space separator.
    // It renders the total active assignment count (6), never the pending-only count (3).
    expect(assignedLine!.slice(22 + 38 + 11 + 17 + 4, 22 + 38 + 11 + 17 + 4 + 6).trim()).toBe("6");
  });

  it("compact human table allows for count suffix in ACTIVITY without overflowing into WORK", async () => {
    const node = RIG_A_NODES.find((n) => n.logicalId === "dev1.impl")!;
    const previousActivityState = (node as unknown as Record<string, unknown>).activityState;
    const previousHasWork = node.hasAssignedWork;
    (node as unknown as Record<string, unknown>).activityState = {
      activity: "needs_input",
      display: "needs-input",
      needsInput: { count: 1, reason: null },
      decidedBy: null,
    };
    node.hasAssignedWork = true;
    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]);
      });
      const output = logs.join("\n");
      const line = output.split("\n").find((l) => l.includes("dev1-impl@openrig-build"));
      expect(line).toBeDefined();
      expect(line).not.toContain("needs-input x1yes");
      expect(line).toMatch(/needs-input x1\s+yes/);
      expect(line!.slice(22 + 38 + 11 + 3, 22 + 38 + 11 + 3 + 17)).toBe("needs-input x1   ");
      expect(line!.slice(22 + 38 + 11 + 17 + 4, 22 + 38 + 11 + 17 + 4 + 6)).toBe("yes   ");
    } finally {
      (node as unknown as Record<string, unknown>).activityState = previousActivityState;
      node.hasAssignedWork = previousHasWork;
    }
  });

  it("human node views explain a missing tmux session and the recovery path", async () => {
    for (const extra of [[], ["--full"]]) {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--session", "ops-missing@openrig-build", ...extra]);
      });
      expect(logs.join("\n")).toContain("tmux session missing; restore or relaunch the seat");
      expect(logs.join("\n")).toContain("Background work (ops-missing@openrig-build): unknown; a missing tmux session does not prove its processes have exited.");
    }
  });

  it("shows sampled descendant identities from the existing health response", async () => {
    const options = runningDeps(port);
    options.lifecycleDeps.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ backgroundWork: [{
        nodeId: "node-ops.missing", rigId: "rig-a", sessionName: "ops-missing@openrig-build", state: "unknown", reason: "session_missing",
        observedAt: "2026-07-02T12:00:00Z", processes: [{ pid: 42, command: "node", startedAt: "2026-07-02T11:00:00Z" }],
      }] }),
    })) as never;
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(psCommand(options));
    const { logs } = await captureLogs(async () => {
      await prog.parseAsync(["node", "rig", "ps", "--nodes", "-A", "--session", "ops-missing@openrig-build"]);
    });
    expect(logs.join("\n")).toContain("Observed descendant: pid 42, command node, started 2026-07-02T11:00:00Z");
    const summary = new Command();
    summary.exitOverride();
    summary.addCommand(psCommand(options));
    const summaryOutput = await captureLogs(async () => { await summary.parseAsync(["node", "rig", "ps"]); });
    expect(summaryOutput.logs.join("\n")).toContain("Background work (ops-missing@openrig-build, node node-ops.missing): unknown");
    expect(summaryOutput.logs.join("\n")).toContain("Observed descendant: pid 42, command node");
    for (const args of [["--summary"], ["--limit", "0"]]) {
      const bounded = new Command();
      bounded.exitOverride();
      bounded.addCommand(psCommand(options));
      const output = await captureLogs(async () => { await bounded.parseAsync(["node", "rig", "ps", ...args]); });
      expect(output.logs.join("\n")).not.toContain("Background work (");
      expect(output.logs.join("\n")).not.toContain("Observed descendant:");
    }
  });

  it("reports unknown background work for a confirmed lost pane, but not an intentional stop", async () => {
    const lost = { ...makeFatNode("rig-a", "openrig-build", "ops.lost"), identityVerdict: { verdict: "pane_missing", reason: "pane_pid_gone" } };
    const stopped = { ...makeFatNode("rig-a", "openrig-build", "ops.stopped"), identityVerdict: { verdict: "pane_missing", reason: "pane_exited" }, intentionallyStopped: true };
    RIG_A_NODES.push(...([lost, stopped] as unknown as typeof RIG_A_NODES));
    try {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]);
      });
      expect(logs.join("\n")).toContain("Background work (ops-lost@openrig-build): unknown; a missing tmux pane does not prove its processes have exited.");
      expect(logs.join("\n")).not.toContain("Background work (ops-stopped@openrig-build)");
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 2);
    }
  });

  it("shows retained stopped evidence with the later unavailable reading beside it", async () => {
    const node = { ...makeFatNode("rig-a", "openrig-build", "ops.retained", { sessionStatus: "detached", lifecycleState: "detached" }),
      storedSessionStatus: "running", identityVerdict: { verdict: "pane_missing", reason: "session_missing_tmux_unavailable" } };
    RIG_A_NODES.push(node as unknown as typeof RIG_A_NODES[number]);
    try {
      for (const extra of [[], ["--full"]]) {
        const { logs } = await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...extra]);
        });
        const out = logs.join("\n");
        expect(out).toContain("tmux session last observed missing; latest tmux reading unavailable; restore or relaunch the seat");
        expect(out).not.toContain("Liveness (ops-retained@");
      }
    } finally { RIG_A_NODES.pop(); }
  });

  it("discloses recorded running with tmux unavailable as liveness unconfirmed, and leaves other states alone", async () => {
    const at = "2026-06-19T11:58:00.000Z";
    const seat = (logicalId: string, verdict: Record<string, unknown>, opts?: Parameters<typeof makeFatNode>[3]) => ({
      ...makeFatNode("rig-a", "openrig-build", logicalId, opts), storedSessionStatus: opts?.sessionStatus ?? "running", identityVerdict: verdict,
    });
    const unavailable = { verdict: "tmux_unavailable", reason: "tmux_unavailable", evidenceSource: "tmux_session", evidence: { command: "tmux list-sessions", pid: 4242 } };
    const extra = [
      seat("ops.unavail", { ...unavailable, observedAt: at }),
      seat("ops.untimed", unavailable),
      seat("ops.verified", { verdict: "verified", reason: null, observedAt: at }),
      { ...seat("ops.stopped", { ...unavailable, observedAt: at }, { sessionStatus: "exited" }), intentionallyStopped: true },
      seat("ops.codex", { verdict: "mismatch", reason: "tmux_unavailable", observedAt: at }, { needsAttention: true, lifecycleState: "attention_required", latestError: "codex identity mismatch" }),
    ];
    RIG_A_NODES.push(...(extra as unknown as typeof RIG_A_NODES));
    try {
      const run = async (...args: string[]) => (await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...args]);
      })).logs.join("\n");
      const row = (rows: Array<Record<string, any>>, id: string) => rows.find((r) => r.logicalId === id)!;

      const compact = JSON.parse(await run("--json"));
      expect(row(compact, "ops.unavail")).toMatchObject({
        sessionStatus: "running", storedSessionStatus: "running",
        identityVerdict: { verdict: "tmux_unavailable", reason: "tmux_unavailable", observedAt: at },
      });
      expect(row(compact, "ops.unavail").identityVerdict).not.toHaveProperty("evidence");
      expect(row(compact, "ops.untimed").identityVerdict).toEqual({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
      expect(row(compact, "ops.codex")).toMatchObject({ needsAttention: true, lifecycleState: "attention_required", latestError: "codex identity mismatch" });
      const selected = JSON.parse(await run("--json", "--fields", "logicalId,storedSessionStatus,identityVerdict")).entries;
      expect(row(selected, "ops.unavail")).toMatchObject({ storedSessionStatus: "running", identityVerdict: { reason: "tmux_unavailable", observedAt: at } });

      for (const view of [[], ["--full"]]) {
        const out = await run(...view);
        expect(out).toContain(`Liveness (ops-unavail@openrig-build): recorded running, not confirmed: tmux was unavailable at the last observation (${at}).`);
        expect(out).toContain("Liveness (ops-untimed@openrig-build): recorded running, not confirmed: tmux was unavailable at the last observation (time unknown).");
        for (const other of ["ops-verified", "ops-stopped", "ops-codex", "orch1-lead"]) expect(out).not.toContain(`Liveness (${other}@`);
        expect(out.split("\n").filter((line) => line.includes("ops-unavail@")).join("\n")).not.toMatch(/detached|restore|relaunch/);
        expect(out).toContain("tmux session missing; restore or relaunch the seat");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - extra.length);
    }
  });

  // A seat recorded running whose tmux server doesn't answer: "no answer" in the narrow cells, "not answering" as its
  // reason, and a Terminal line in place of the liveness one.
  it("shows a seat whose tmux server doesn't answer as not answering, not running and not merely unconfirmed", async () => {
    const at = "2026-12-24T06:03:30.000Z";
    const node = { ...makeFatNode("rig-a", "openrig-build", "ops.frozen", { lifecycleState: "not_answering", activityState: "unknown", activityReason: "tmux_unavailable" }), storedSessionStatus: "running",
      identityVerdict: { verdict: "tmux_unavailable", reason: "tmux_not_answering", observedAt: at } };
    RIG_A_NODES.push(node as unknown as typeof RIG_A_NODES[number]);
    try {
      for (const view of [[], ["--full"]]) {
        const { logs } = await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...view]);
        });
        const out = logs.join("\n");
        const row = out.split("\n").find((line) => line.includes("ops-frozen@"))!;
        expect(row).toContain("no answer");
        expect(row).toContain("not answering");
        expect(row).not.toMatch(/\brunning\b|\brun\b|liveness unconfirmed/);
        expect(out).toContain(`Terminal (ops-frozen@openrig-build): not answering: recorded running, but its tmux server gave no answer at the last check (${at}). Nothing can be typed into it until it answers.`);
        expect(out).not.toContain("Liveness (ops-frozen@");
      }
    } finally { RIG_A_NODES.pop(); }
  });

  // Slice 60: Hermes was killed and its pane's shell lived on; the seat read "run" before and after. The daemon's
  // agentLiveness shows it beside the unchanged lifecycle, and an ordinary seat's row stays as it was.
  it("shows a running seat's agent as not verified beside its lifecycle, and leaves an ordinary seat alone", async () => {
    const at = "2026-11-27T12:15:30.000Z";
    const hermes = { ...makeFatNode("rig-a", "openrig-build", "ops.hermes"), runtime: "hermes", storedSessionStatus: "running",
      identityVerdict: { verdict: "unconfirmed", reason: "process_identity_unconfirmed", observedAt: at, evidence: { observedCommand: "zsh" } },
      agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "zsh", observedAt: at } };
    const ordinary = { ...makeFatNode("rig-a", "openrig-build", "ops.idle"), storedSessionStatus: "running",
      identityVerdict: { verdict: "verified", reason: null, observedAt: at } };
    RIG_A_NODES.push(...([hermes, ordinary] as unknown as typeof RIG_A_NODES));
    try {
      const run = async (...args: string[]) => (await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...args]);
      })).logs.join("\n");
      const row = (rows: Array<Record<string, any>>, id: string) => rows.find((r) => r.logicalId === id)!;
      const compact = JSON.parse(await run("--json"));
      expect(row(compact, "ops.hermes")).toMatchObject({ lifecycleState: "running",
        agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "zsh", observedAt: at } });
      expect(row(compact, "ops.idle")).not.toHaveProperty("agentLiveness");
      for (const view of [[], ["--full"]]) {
        const out = await run(...view);
        const lines = out.split("\n");
        const hermesRow = lines.find((line) => line.includes("ops-hermes@openrig-build") && !line.startsWith("Liveness ("))!;
        expect(hermesRow).toContain("run");
        expect(hermesRow).toContain("agent not verified");
        expect(out).toContain(`Liveness (ops-hermes@openrig-build): recorded running, agent not verified: the pane's foreground is zsh, `
          + `not a verified hermes agent (identity check at ${at}). It may have exited to its shell, or run behind a wrapper; `
          + "rig capture ops-hermes@openrig-build shows the pane.");
        const idleRow = lines.find((line) => line.includes("ops-idle@openrig-build"))!;
        expect(idleRow).not.toContain("agent not verified");
        expect(out).not.toContain("Liveness (ops-idle@");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 2);
    }
  });

  // A seat still needing attention whose only cause is a kept, unproven resume reads as unverified, not as its raw
  // launch error, in both views; a seat with a real error keeps its error.
  it("names an attention seat's unproven resume as conversation unverified, and keeps a real error", async () => {
    const detail = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
    const unproven = { ...makeFatNode("rig-a", "openrig-build", "ops.unp"), runtime: "claude-code", storedSessionStatus: "running",
      startupStatus: "attention_required", needsAttention: true, latestError: `Harness launch requires attention: ${detail}`,
      conversationUnverified: { since: "2026-12-04T15:00:20Z", detail } };
    const failed = { ...makeFatNode("rig-a", "openrig-build", "ops.err"), runtime: "codex", storedSessionStatus: "running",
      startupStatus: "attention_required", needsAttention: true, latestError: "Harness launch requires attention: Codex needs a sign-in" };
    RIG_A_NODES.push(...([unproven, failed] as unknown as typeof RIG_A_NODES));
    try {
      for (const view of [[], ["--full"]]) {
        const out = (await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...view]);
        })).logs.join("\n");
        const lines = out.split("\n");
        const unprovenRow = lines.find((line) => line.includes("ops-unp@openrig-build") && !line.startsWith("Conversation ("))!;
        expect(unprovenRow).toContain("conversation unverified");
        expect(unprovenRow).not.toContain("Harness launch");
        const failedRow = lines.find((line) => line.includes("ops-err@openrig-build"))!;
        expect(failedRow).not.toContain("conversation unverified");
        expect(failedRow).toContain("Harness launch");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 2);
    }
  });

  // An agent proven exited into its shell: the step is true for any seat (a Codex one here). rig launch --plan shows the
  // snapshot it would use, and --snapshot-id brings it back on its conversation.
  it("names the stop, the launch plan and the snapshot launch for a seat whose agent exited to its shell", async () => {
    const at = "2026-11-27T12:15:30.000Z";
    // As the daemon serves it: the identity mismatch ranks it attention_required and sets its attention flag (node-inventory).
    const codex = { ...makeFatNode("rig-a", "openrig-build", "ops.codex", { needsAttention: true, lifecycleState: "attention_required" }),
      runtime: "codex", storedSessionStatus: "running",
      identityVerdict: { verdict: "mismatch", reason: "agent_exited_to_shell", observedAt: at, evidence: { observedCommand: "zsh" } },
      agentLiveness: { state: "exited", reason: "agent_exited_to_shell", command: "zsh", observedAt: at } };
    RIG_A_NODES.push(codex as unknown as (typeof RIG_A_NODES)[number]);
    try {
      for (const view of [[], ["--full"]]) {
        const out = (await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...view]);
        })).logs.join("\n");
        expect(out).toContain(`Liveness (ops-codex@openrig-build): recorded running, agent exited: the pane holds an idle zsh `
          + `with nothing running in it (identity check at ${at}). `
          + "To bring it back on its conversation: run rig snapshot openrig-build now, while this seat is still recorded running, and use the id it prints: that snapshot records the seat's current conversation (one taken after the stop records the seat absent, and an earlier one can hold an older conversation). Just before the stop, check that rig seat status ops-codex@openrig-build still says its agent exited; if an agent is running there again, don't stop it. Then rig seat stop ops-codex@openrig-build --reason \"<why>\", and rig launch openrig-build ops.codex --snapshot-id <that id> resumes the conversation it records where the seat's restore policy allows, or says what it would do instead (a seat set to relaunch_fresh starts a new one).");
        expect(out).not.toContain("rig seat restart");
        expect(out).not.toContain("An adopted seat");
        // Its REASON names the proven state, as its Liveness line does: "agent exited", not "agent not verified".
        const row = out.split("\n").find((line) => line.includes("ops-codex@openrig-build") && !line.startsWith("Liveness"));
        expect(row, out).toContain("agent exited");
        expect(out).not.toContain("agent not verified");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 1);
    }
  });

  // A launch that failed into its shell reads as exited too, but its REASON keeps the launch's own error: the agent never ran.
  it("a launch that failed into its shell keeps its error as the REASON, not 'agent exited'", async () => {
    const at = "2026-11-27T12:15:30.000Z";
    const node = { ...makeFatNode("rig-a", "openrig-build", "ops.fail", { needsAttention: true, lifecycleState: "attention_required",
      startupStatus: "failed", latestError: "Harness launch failed: ENOENT" }), storedSessionStatus: "running",
      identityVerdict: { verdict: "mismatch", reason: "agent_exited_to_shell", observedAt: at, evidence: { observedCommand: "zsh" } },
      agentLiveness: { state: "exited", reason: "agent_exited_to_shell", command: "zsh", observedAt: at } };
    RIG_A_NODES.push(node as unknown as (typeof RIG_A_NODES)[number]);
    try {
      const out = (await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build"]);
      })).logs.join("\n");
      const row = out.split("\n").find((line) => line.includes("ops-fail@openrig-build") && !line.startsWith("Liveness"));
      expect(row, out).toContain("Harness launch failed");
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 1);
    }
  });

  // An adopted seat (origin=claimed): rig seat stop refuses it, so rig ps gives it rig unclaim, as rig seat status does.
  it("gives an adopted seat whose agent exited rig unclaim, not the stop and launch steps", async () => {
    const at = "2026-11-27T12:15:30.000Z";
    const codex = { ...makeFatNode("rig-a", "openrig-build", "ops.codex"), runtime: "codex", storedSessionStatus: "running",
      agentLiveness: { state: "exited", reason: "agent_exited_to_shell", command: "zsh", observedAt: at, adopted: true } };
    RIG_A_NODES.push(codex as unknown as (typeof RIG_A_NODES)[number]);
    try {
      for (const view of [[], ["--full"]]) {
        const out = (await captureLogs(async () => {
          await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...view]);
        })).logs.join("\n");
        expect(out).toContain(`Liveness (ops-codex@openrig-build): recorded running, agent exited: the pane holds an idle zsh `
          + `with nothing running in it (identity check at ${at}). `
          + "It was adopted (origin=claimed), so rig seat stop refuses it: run rig unclaim ops-codex@openrig-build (it releases the session from OpenRig and leaves its process running), then end that process and its tmux session.");
        expect(out).not.toContain("rig seat stop ops-codex@openrig-build");
        expect(out).not.toContain("rig snapshot openrig-build");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 1);
    }
  });

  // #4443: a ready Codex pane is the runtime, not the conversation it was asked to resume. The daemon's
  // conversationUnverified shows beside the ready startup, and a proven seat's row stays as it was.
  it("shows a ready Codex seat's unproven conversation beside its startup, and leaves a proven seat alone", async () => {
    const since = "2026-12-04T15:00:20Z";
    const detail = "Codex resume could not be proven within the resume window: no_log_row. The session was preserved; nothing was restarted.";
    const codex = { ...makeFatNode("rig-a", "openrig-build", "ops.cdx"), runtime: "codex", storedSessionStatus: "running",
      startupStatus: "ready", conversationUnverified: { since, detail } };
    const proven = { ...makeFatNode("rig-a", "openrig-build", "ops.cdxok"), runtime: "codex", storedSessionStatus: "running", startupStatus: "ready" };
    RIG_A_NODES.push(...([codex, proven] as unknown as typeof RIG_A_NODES));
    try {
      const run = async (...args: string[]) => (await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "--rig", "openrig-build", ...args]);
      })).logs.join("\n");
      const row = (rows: Array<Record<string, any>>, id: string) => rows.find((r) => r.logicalId === id)!;
      const compact = JSON.parse(await run("--json"));
      expect(row(compact, "ops.cdx")).toMatchObject({ startupStatus: "ready", conversationUnverified: { since, detail } });
      expect(row(compact, "ops.cdxok")).not.toHaveProperty("conversationUnverified");
      for (const view of [[], ["--full"]]) {
        const out = await run(...view);
        const lines = out.split("\n");
        const codexRow = lines.find((line) => line.includes("ops-cdx@openrig-build") && !line.startsWith("Conversation ("))!;
        expect(codexRow).toContain("conversation unverified");
        expect(out).toContain(`Conversation (ops-cdx@openrig-build): unverified since ${since}: the seat is running, but the `
          + "conversation it was asked to resume isn't proven. A later proof of that conversation marks it verified. "
          + `Startup said: ${detail}`);
        const provenRow = lines.find((line) => line.includes("ops-cdxok@openrig-build"))!;
        expect(provenRow).not.toContain("conversation unverified");
        expect(out).not.toContain("Conversation (ops-cdxok@");
      }
    } finally {
      RIG_A_NODES.splice(RIG_A_NODES.length - 2);
    }
  });

  it("--full human table uses full-detail columns", async () => {
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--full"]);
    });
    const output = logs.join("\n");
    // Full headers present
    expect(output).toContain("CTX");
    expect(output).toContain("RESTORE");
    expect(output).toContain("RUNTIME");
    expect(output).toContain("STARTUP");
    expect(output).toContain("TERMINAL");
    expect(output).toContain("POD");
    expect(output).toContain("MEMBER");
    const assignedLine = output.split("\n").find((line) => line.includes("dev1-design@openrig-build"));
    expect(assignedLine).toBeDefined();
    // WORK begins after the fixed columns through TERMINAL in the full table, each followed by a one-space separator.
    expect(assignedLine!.slice(30 + 10 + 14 + 34 + 12 + 17 + 10 + 10 + 9 + 11 + 9 + 11,
      30 + 10 + 14 + 34 + 12 + 17 + 10 + 10 + 9 + 11 + 9 + 11 + 6).trim()).toBe("6");
  });
});
