import { describe, it, expect, vi, afterEach } from "vitest";
import {
  composeAttentionRollup,
  attentionMarker,
  renderStatus,
  renderInstanceList,
  humanSeconds,
} from "../src/commands/workflow-render.js";
import type { WorkflowDeps } from "../src/commands/workflow.js";
import { createProgram } from "../src/index.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

/**
 * OPR.0.4.6.WF3 FR-3 part B — the `status` rollup pins (commit 5).
 *
 * RAIL 1 is structurally pinned here: every fixture provides ONLY the
 * API-carried deadline.state/evidence — no timestamps the CLI could
 * do threshold math on — and classification still works, proving the
 * composer consumes and never recomputes.
 */

const HEALTHY = {
  instanceId: "WF-H",
  workflowName: "conveyor",
  status: "active",
  deadline: { state: "healthy", evidence: null },
};

const FAILED = {
  instanceId: "WF-F",
  workflowName: "conveyor",
  status: "failed",
  deadline: { state: "healthy", evidence: null },
};

const STUCK = {
  instanceId: "WF-S",
  workflowName: "pipeline",
  status: "active",
  deadline: {
    state: "overdue-unclaimed",
    evidence: { stepId: "review", ownerSession: "rev@rig", overdueBySeconds: 7200 },
  },
};

const WAITING = {
  instanceId: "WF-W",
  workflowName: "pipeline",
  status: "waiting",
  deadline: { state: "healthy", evidence: null },
  lastContinuationDecision: { blockedOn: "founder-gate-2" },
};

// The dedup fixture: waiting AND overdue at once (waiting keeps its
// frontier packet per WF-1, so both classes are simultaneously real).
const WAITING_AND_STUCK = {
  instanceId: "WF-WS",
  workflowName: "pipeline",
  status: "waiting",
  deadline: {
    state: "overdue-unclaimed",
    evidence: { stepId: "gate", ownerSession: "human@rig", overdueBySeconds: 60 },
  },
  lastContinuationDecision: { blockedOn: "external-gate" },
};

const COMPLETED = { instanceId: "WF-C", workflowName: "conveyor", status: "completed" };

describe("composeAttentionRollup (WF3 FR-3b)", () => {
  it("mixed fixture: every attention-worthy instance appears exactly once with class + reason + affordance; healthy only in counts", () => {
    const rollup = composeAttentionRollup([HEALTHY, FAILED, STUCK, WAITING, COMPLETED]);
    expect(rollup.counts).toEqual({ total: 5, active: 2, waiting: 1, completed: 1, failed: 1, aborted: 0 });
    expect(rollup.attention).toHaveLength(3);
    const ids = rollup.attention.map((r) => r.instanceId);
    expect(ids).toEqual(expect.arrayContaining(["WF-F", "WF-S", "WF-W"]));
    expect(ids).not.toContain("WF-H");
    expect(ids).not.toContain("WF-C");
    const stuck = rollup.attention.find((r) => r.instanceId === "WF-S");
    expect(stuck?.classes).toEqual(["stuck"]);
    expect(stuck?.reasons[0]).toContain("overdue-unclaimed at step review (owner rev@rig)");
    expect(stuck?.reasons[0]).toContain("120m"); // 7200s consumed, not computed
    expect(stuck?.affordance).toContain("rig workflow route WF-S");
    const failed = rollup.attention.find((r) => r.instanceId === "WF-F");
    expect(failed?.affordance).toContain("rig workflow trace WF-F");
    const waiting = rollup.attention.find((r) => r.instanceId === "WF-W");
    expect(waiting?.reasons[0]).toBe("waiting on founder-gate-2");
  });

  it("RAIL 2 dedup: waiting+stuck instance renders ONCE with BOTH classes and reasons", () => {
    const rollup = composeAttentionRollup([WAITING_AND_STUCK]);
    expect(rollup.attention).toHaveLength(1);
    const row = rollup.attention[0];
    expect(row?.classes).toEqual(["stuck", "waiting"]);
    expect(row?.reasons).toHaveLength(2);
  });

  it("RAIL 1 structural pin: classification works from deadline.state ALONE — no timestamps provided, none needed", () => {
    const bare = { instanceId: "X", status: "active", deadline: { state: "overdue-claimed" } };
    const rollup = composeAttentionRollup([bare]);
    expect(rollup.attention[0]?.classes).toEqual(["stuck"]);
    // And absent deadline (pre-fixback payloads) degrades to not-stuck, never a crash.
    const legacy = { instanceId: "Y", status: "active" };
    expect(composeAttentionRollup([legacy]).attention).toHaveLength(0);
  });

  it("proven-empty: clean fleet renders counts + the explicit empty statement, never blank", () => {
    const lines = renderStatus(composeAttentionRollup([HEALTHY, COMPLETED]));
    expect(lines[0]).toBe("2 instances: 1 active · 0 waiting · 1 completed · 0 failed · 0 aborted");
    expect(lines[1]).toContain("No instances need attention");
  });

  it("keeps an unresolved branch failure visible while an independent sibling remains active", () => {
    const activeWithFailure = {
      ...HEALTHY,
      failureOccurrences: [{ occurrenceId: "Q-A", stepId: "left", status: "unresolved" as const, targetedAction: "resume" as const }],
    };
    const rollup = composeAttentionRollup([activeWithFailure]);
    expect(rollup.attention).toMatchObject([{ classes: ["failed-branch"], reasons: ["1 unresolved branch failure"] }]);
    expect(attentionMarker(activeWithFailure)).toBe("▲ failed-branch");
  });

  it("does not classify terminal unresolved history with targetedAction=none as live attention", () => {
    const abortedWithHistory = {
      instanceId: "WF-A",
      workflowName: "conveyor",
      status: "aborted",
      failureOccurrences: [{ occurrenceId: "Q-HISTORY", stepId: "build", status: "unresolved" as const, targetedAction: "none" as const }],
    };
    const rollup = composeAttentionRollup([abortedWithHistory]);
    expect(rollup.counts.aborted).toBe(1);
    expect(rollup.attention).toEqual([]);
    expect(attentionMarker(abortedWithHistory)).toBe("");
  });

  it("human render: table with CLASS column and per-row affordance line", () => {
    const lines = renderStatus(composeAttentionRollup([WAITING_AND_STUCK, FAILED]));
    const text = lines.join("\n");
    expect(text).toMatch(/INSTANCE\s+WORKFLOW\s+CLASS\s+REASON/);
    expect(text).toContain("stuck+waiting");
    expect(text).toContain("└ ");
  });
});

describe("attentionMarker stuck upgrade (list column)", () => {
  it("stuck marker consumed from the API field; priority failed > stuck > waiting", () => {
    expect(attentionMarker(STUCK)).toBe("▲ stuck");
    expect(attentionMarker({ ...STUCK, status: "failed" })).toBe("▲ failed");
    expect(attentionMarker(WAITING)).toBe("▲ waiting");
    expect(attentionMarker(WAITING_AND_STUCK)).toBe("▲ stuck");
    expect(attentionMarker(HEALTHY)).toBe("");
  });

  it("list rows render the stuck marker", () => {
    const lines = renderInstanceList([STUCK], "2026-07-07T00:00:00Z");
    expect(lines[1]).toContain("▲ stuck");
  });
});

describe("humanSeconds", () => {
  it("compacts plain seconds on the shared scale", () => {
    expect(humanSeconds(30)).toBe("30s");
    expect(humanSeconds(7200)).toBe("120m");
  });
});

describe("status verb wire behavior", () => {
  afterEach(() => vi.restoreAllMocks());

  function makeDeps(routes: Record<string, { status: number; data: unknown }>): WorkflowDeps {
    return {
      lifecycleDeps: {} as WorkflowDeps["lifecycleDeps"],
      clientFactory: () =>
        ({
          get: async (path: string) => routes[`GET ${path}`] ?? { status: 200, data: [] },
          post: async () => ({ status: 200, data: {} }),
        }) as never,
    };
  }

  it("status --json emits the rollup structurally (counts + attention)", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = createProgram({
      workflowDeps: makeDeps({ "GET /api/workflow/list?finished=counts": { status: 200, data: [FAILED, HEALTHY] } }),
    });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "workflow", "status", "--json"]);
    const out = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(out.counts.failed).toBe(1);
    expect(out.attention).toHaveLength(1);
    expect(out.attention[0].instanceId).toBe("WF-F");
  });

  // #5295: the daemon counts finished instances instead of returning them; one from before that returns every row.
  it("status prints the same rollup from the daemon's counts as from every row", async () => {
    const done = (id: string, status: string) => ({ ...HEALTHY, instanceId: id, status });
    const rows = [HEALTHY, STUCK, FAILED, WAITING, done("WF-C1", "completed"), done("WF-C2", "completed"), done("WF-A", "aborted")];
    const counted = { counts: { total: 7, active: 2, waiting: 1, completed: 2, failed: 1, aborted: 1 }, instances: rows.slice(0, 4) };
    const outputs: string[] = [];
    for (const data of [rows, counted]) {
      for (const flags of [[], ["--json"]]) {
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const program = createProgram({ workflowDeps: makeDeps({ "GET /api/workflow/list?finished=counts": { status: 200, data } }) });
        program.exitOverride();
        await program.parseAsync(["node", "rig", "workflow", "status", ...flags]);
        outputs.push(logSpy.mock.calls.map((call) => String(call[0])).join("\n"));
        logSpy.mockRestore();
      }
    }
    expect(outputs[0]).toContain("7 instances: 2 active · 1 waiting · 2 completed · 1 failed · 1 aborted");
    expect(outputs.slice(2)).toEqual(outputs.slice(0, 2));
  });

  it("status reads ONLY the shipped list surface (no new daemon route)", async () => {
    const calls: string[] = [];
    const deps: WorkflowDeps = {
      lifecycleDeps: {} as WorkflowDeps["lifecycleDeps"],
      clientFactory: () =>
        ({
          get: async (path: string) => {
            calls.push(path);
            return { status: 200, data: [] };
          },
          post: async () => ({ status: 200, data: {} }),
        }) as never,
    };
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const program = createProgram({ workflowDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "workflow", "status"]);
    logSpy.mockRestore();
    expect(calls).toEqual(["/api/workflow/list?finished=counts"]);
  });
});

// route adopted a queue handoff's successor: only a live successor is the owner's to project from; any other state,
// a canceled one included, gets the pointer to inspect it.
describe("route's next step after an adopted handoff", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["pending", "The owner advances with the action rig workflow show WF-1 prints for packet q-new (it carries any --evidence-ref or acceptance flags the step needs)"],
    ["blocked", "The owner advances with the action rig workflow show WF-1 prints for packet q-new (it carries any --evidence-ref or acceptance flags the step needs)"],
    ["done", "The successor is already done; its outcome is on rig queue show q-new"],
    ["canceled", "The successor is already canceled; its outcome is on rig queue show q-new"],
  ])("a %s successor", async (state, next) => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    const deps: WorkflowDeps = {
      lifecycleDeps: {} as WorkflowDeps["lifecycleDeps"],
      clientFactory: () => ({
        get: async () => ({ status: 200, data: [] }),
        post: async () => ({ status: 200, data: { stepId: "review", closedPacketId: "q-old", newPacketId: "q-new", toSession: "r2@rig",
          instanceStatus: "active", adoptedHandoff: { successorState: state } } }),
      }) as never,
    };
    const program = createProgram({ workflowDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "workflow", "route", "WF-1", "--to", "r2@rig"]);
    expect(lines.join("\n")).toContain(next);
  });
});

// A routed or redriven packet's close can need --evidence-ref or acceptance flags, so the next step names the command
// that carries them (workflow show's action) instead of a bare project command that a receipt-required step refuses.
describe("route's and resume's next step point to the exact command", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["route", ["route", "WF-1", "--to", "r2@rig"], { stepId: "review", closedPacketId: "q-old", newPacketId: "q-new", fromSession: "r1@rig", toSession: "r2@rig", instanceStatus: "active" }, "The new owner"],
    ["resume", ["resume", "WF-1"], { stepId: "review", newPacketId: "q-new", ownerSession: "r2@rig", ownerSource: "resolved", resumeCount: 1 }, "The owner"],
  ])("%s", async (_verb, argv, data, who) => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    const deps: WorkflowDeps = {
      lifecycleDeps: {} as WorkflowDeps["lifecycleDeps"],
      clientFactory: () => ({
        get: async () => ({ status: 200, data: [] }),
        post: async () => ({ status: 200, data }),
      }) as never,
    };
    const program = createProgram({ workflowDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "workflow", ...argv]);
    const output = lines.join("\n");
    expect(output).toContain(`next:  ${who} advances with the action rig workflow show WF-1 prints for packet q-new (it carries any --evidence-ref or acceptance flags the step needs)`);
    expect(output).not.toContain("--current-packet q-new --exit <exit>");
  });
});
