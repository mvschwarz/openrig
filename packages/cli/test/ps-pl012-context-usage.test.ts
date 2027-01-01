// PL-012 Token / Context Usage Surface v0 — `rig ps --nodes --filter
// contextUsage.percent>=N` + `contextUsage.state=…` + `--fields contextUsage`.
// Mirrors the PL-019 mock-daemon harness so this stays independent of
// any other slice in flight.

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { psCommand } from "../src/commands/ps.js";
import { DaemonClient } from "../src/client.js";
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
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

function nodeAt(logicalId: string, percent: number | null, fresh = true) {
  return {
    rigId: "rig-1",
    rigName: "demo",
    logicalId,
    podId: "p-1",
    canonicalSessionName: `demo-${logicalId}`,
    nodeKind: "agent" as const,
    runtime: "claude-code",
    sessionStatus: "running",
    startupStatus: "ready" as const,
    restoreOutcome: "n-a",
    tmuxAttachCommand: null,
    resumeCommand: null,
    latestError: null,
    contextUsage: {
      availability: percent === null ? "unknown" : "known",
      usedPercentage: percent,
      fresh,
      sampledAt: percent === null ? null : "2026-05-04T12:00:00.000Z",
    },
  };
}

function rigAt(rigId: string, name: string, status: "running" | "stopped", nodeCount: number, runningCount: number) {
  return {
    rigId,
    name,
    rigName: name,
    nodeCount,
    runningCount,
    activeCount: status === "running" ? 1 : 0,
    hasWorkCount: 0,
    attentionCount: 0,
    status,
    lifecycleState: "ready",
    uptime: "1h",
    latestSnapshot: null,
  };
}

const nodeOnlyFilterCases = [
  { filter: "agentActivity.state=running", key: "agentActivity.state", value: "running" },
  { filter: "contextUsage.percent>=80", key: "contextUsage.percent", value: "80" },
  { filter: "contextUsage.state=critical", key: "contextUsage.state", value: "critical" },
] as const;

describe("PL-012 ps --filter contextUsage.* + CTX field", () => {
  let server: http.Server;
  let port: number;
  let nodesByRig: Record<string, unknown[]>;
  let rigs: Array<Record<string, unknown>>;
  let savedSessionName: string | undefined;

  beforeAll(async () => {
    savedSessionName = process.env.OPENRIG_SESSION_NAME;
    delete process.env.OPENRIG_SESSION_NAME;
    server = http.createServer((req, res) => {
      const m = req.url?.match(/^\/api\/rigs\/([^/]+)\/nodes(?:\?.*)?$/);
      if (m && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(nodesByRig[decodeURIComponent(m[1]!)] ?? []));
      } else if (req.url && new URL(req.url, "http://127.0.0.1").pathname === "/api/ps" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rigs));
      } else if (req.url === "/api/queue/hosted-members" && req.method === "GET") {
        // A current daemon with no connected assistants.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ hostId: "host-a", members: [] }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  beforeEach(() => {
    nodesByRig = {};
    rigs = [rigAt("rig-1", "demo", "running", 4, 4)];
  });
  afterAll(() => {
    server.close();
    if (savedSessionName !== undefined) process.env.OPENRIG_SESSION_NAME = savedSessionName;
  });

  function makeCmd(): Command {
    const prog = new Command();
    prog.exitOverride();
    prog.addCommand(psCommand(runningDeps(port)));
    return prog;
  }

  it.each(["fresh", "stale", "missing", "collector"] as const)("shows launch status with %s samples in human and JSON nodes", async state => {
    const decision = { decision: "kept_custom", layer: "local", collectorAdded: false };
    const node = nodeAt("wrapper", state === "missing" ? null : 42, state !== "stale");
    nodesByRig["rig-1"] = [{ ...node, ...(state === "collector" ? {} : { statusLineDecision: decision }) }];
    const human = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    const status = human.logs.filter(line => line.startsWith("Status line ("));
    if (state === "collector") expect(status).toEqual([]);
    else {
      const sample = state === "fresh" ? `samples arriving (fresh as of ${node.contextUsage.sampledAt})`
        : state === "stale" ? `latest sample stale as of ${node.contextUsage.sampledAt}` : "no samples yet";
      expect(status).toEqual([`Status line (demo-wrapper): kept custom line (local); collector not added; ${sample}`]);
      expect(status.join("")).not.toContain("off");
    }
    for (const full of [false, true]) {
      const json = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", ...(full ? ["--full"] : [])]); });
      const body = JSON.parse(json.logs.join(""));
      const entries = Array.isArray(body) ? body : body.entries;
      if (state === "collector") expect(entries[0]).not.toHaveProperty("statusLineDecision");
      else {
        expect(entries[0].statusLineDecision).toEqual(decision);
        expect(entries[0].contextUsage).toMatchObject({ sampledAt: node.contextUsage.sampledAt, fresh: node.contextUsage.fresh });
      }
    }
  });

  it("allows explicit statusLineDecision field selection", async () => {
    const decision = { decision: "kept_custom", collectorAdded: false };
    nodesByRig["rig-1"] = [{ ...nodeAt("wrapper", null), statusLineDecision: decision }];
    const json = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "statusLineDecision,contextUsage"]); });
    const body = JSON.parse(json.logs.join(""));
    const entries = Array.isArray(body) ? body : body.entries;
    expect(entries[0]).toMatchObject({ statusLineDecision: decision, contextUsage: { sampledAt: null } });
  });

  it("shows the collector-added and unknown decisions in human and JSON nodes", async () => {
    const added = { decision: "collector_added", collectorAdded: true };
    const unknown = { decision: "unknown", reason: "private_staging_failed", collectorAdded: false };
    nodesByRig["rig-1"] = [
      { ...nodeAt("added", 42), statusLineDecision: added },
      { ...nodeAt("unknown", 42), statusLineDecision: unknown },
    ];
    const human = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    const status = human.logs.filter(line => line.startsWith("Status line ("));
    expect(status).toEqual([
      "Status line (demo-added): collector added",
      "Status line (demo-unknown): couldn't tell (private_staging_failed)",
    ]);
    const json = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json"]); });
    const body = JSON.parse(json.logs.join(""));
    const entries = Array.isArray(body) ? body : body.entries;
    expect(entries[0].statusLineDecision).toEqual(added);
    expect(entries[1].statusLineDecision).toEqual(unknown);
  });

  it("displays configured budget beside raw usage while filters still use raw usage", async () => {
    nodesByRig["rig-1"] = [{ ...nodeAt("budget", 15), contextUsage: {
      ...nodeAt("budget", 15).contextUsage, source: "claude_statusline_json",
      configuredBudget: { tokens: 200000, usedPercentage: 75, source: "CLAUDE_CODE_AUTO_COMPACT_WINDOW" },
    } }];
    const displayed = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(displayed.logs.join("\n")).toContain("15% / 75% budget");
    const filtered = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.percent>=60"]); });
    const body = JSON.parse(filtered.logs.join("\n"));
    expect(Array.isArray(body) ? body : body.entries).toEqual([]);
  });

  it("shows Claude's compaction figure beside full-window usage, in place of the budget estimate", async () => {
    const budget = { tokens: 200000, usedPercentage: 90, source: "CLAUDE_CODE_AUTO_COMPACT_WINDOW" };
    nodesByRig["rig-1"] = [
      { ...nodeAt("settings-window", 18), contextUsage: { ...nodeAt("settings-window", 18).contextUsage,
        source: "claude_statusline_json", configuredBudget: null, compactionUsedPercentage: 69 } },
      { ...nodeAt("env-window", 18), contextUsage: { ...nodeAt("env-window", 18).contextUsage,
        source: "claude_statusline_json", configuredBudget: budget, compactionUsedPercentage: 91 } },
      { ...nodeAt("same-window", 18), contextUsage: { ...nodeAt("same-window", 18).contextUsage,
        source: "claude_statusline_json", configuredBudget: null, compactionUsedPercentage: 18 } },
    ];
    const text = (await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); })).logs.join("\n");
    expect(text).toMatch(/settings-window[^\n]*\): 18% \/ 69% compaction \(Claude\); sample /);
    expect(text).toMatch(/env-window[^\n]*\): 18% \/ 91% compaction \(Claude\); configured 200000 tokens from CLAUDE_CODE_AUTO_COMPACT_WINDOW; sample /);
    expect(text).not.toMatch(/Context \([^)]*same-window/);
    expect(text).not.toContain("90% budget");
  });

  it("keeps unknown budgets out of the compact footer while retaining raw JSON telemetry", async () => {
    nodesByRig["rig-1"] = [{ ...nodeAt("unknown-budget", 15), contextUsage: {
      ...nodeAt("unknown-budget", 15).contextUsage, source: "claude_statusline_json", configuredBudget: null,
    } }];
    const displayed = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(displayed.logs.join("\n")).not.toContain("Context (");
    const json = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--full", "--json"]); });
    const body = JSON.parse(json.logs.join("\n"));
    const entries = Array.isArray(body) ? body : body.entries;
    expect(entries[0].contextUsage).toMatchObject({ usedPercentage: 15, configuredBudget: null });
  });

  it("labels a runner context percentage with its reporting source", async () => {
    nodesByRig["rig-1"] = [{ ...nodeAt("runner", 75), contextUsage: { ...nodeAt("runner", 75).contextUsage, source: "runner_reported" } }];
    const result = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(result.exitCode).toBeUndefined();
    expect(result.errLogs).toEqual([]);
    expect(result.logs.join("\n")).toContain("75% (runner-reported)");
  });

  it("labels a harness context percentage with its reporting source", async () => {
    nodesByRig["rig-1"] = [{ ...nodeAt("harness", 75), contextUsage: { ...nodeAt("harness", 75).contextUsage, source: "runner_reported", reporter: "harness" } }];
    const result = await captureLogs(async () => { await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A"]); });
    expect(result.exitCode).toBeUndefined();
    expect(result.errLogs).toEqual([]);
    expect(result.logs.join("\n")).toContain("75% (harness-reported)");
  });

  it("--filter contextUsage.percent>=80 narrows to critical seats", async () => {
    nodesByRig["rig-1"] = [
      nodeAt("alpha", 90),
      nodeAt("beta", 65),
      nodeAt("gamma", 30),
      nodeAt("delta", null),
    ];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.percent>=80"]);
    });
    expect(exitCode).toBeUndefined();
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries.map((e: { canonicalSessionName: string }) => e.canonicalSessionName)).toEqual(["demo-alpha"]);
  });

  it("--filter contextUsage.percent<60 picks low/ok seats only", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90), nodeAt("beta", 65), nodeAt("gamma", 30)];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.percent<60"]);
    });
    expect(exitCode).toBeUndefined();
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries.map((e: { canonicalSessionName: string }) => e.canonicalSessionName)).toEqual(["demo-gamma"]);
  });

  it("--filter contextUsage.percent>=N excludes nodes with no sample (unknown availability)", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90), nodeAt("delta", null)];
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.percent>=0"]);
    });
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries.map((e: { canonicalSessionName: string }) => e.canonicalSessionName)).toEqual(["demo-alpha"]);
  });

  it("--filter contextUsage.state=critical maps tier semantics correctly", async () => {
    nodesByRig["rig-1"] = [
      nodeAt("alpha", 90),  // critical
      nodeAt("beta", 65),   // warning
      nodeAt("gamma", 30),  // low
      nodeAt("delta", null),// unknown
    ];
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.state=critical"]);
    });
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries.map((e: { canonicalSessionName: string }) => e.canonicalSessionName)).toEqual(["demo-alpha"]);
  });

  it("takes the context state from Claude's compaction figure and leaves contextUsage.percent on the full window", async () => {
    const near = nodeAt("alpha", 18);
    const noFullWindow = nodeAt("beta", 40);
    nodesByRig["rig-1"] = [
      { ...near, contextUsage: { ...near.contextUsage, compactionUsedPercentage: 85 } },
      { ...noFullWindow, contextUsage: { ...noFullWindow.contextUsage, usedPercentage: null, compactionUsedPercentage: 90 } },
      nodeAt("gamma", 30),
    ];
    const names = async (filter: string) => {
      const { logs } = await captureLogs(async () => {
        await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", filter]);
      });
      const env = JSON.parse(logs.join(""));
      return (Array.isArray(env) ? env : env.entries).map((e: { canonicalSessionName: string }) => e.canonicalSessionName);
    };
    expect(await names("contextUsage.state=critical")).toEqual(["demo-alpha", "demo-beta"]);
    expect(await names("contextUsage.percent>=80")).toEqual([]);
  });

  it("--filter contextUsage.state=unknown picks no-sample seats", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90), nodeAt("delta", null)];
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.state=unknown"]);
    });
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries.map((e: { canonicalSessionName: string }) => e.canonicalSessionName)).toEqual(["demo-delta"]);
  });

  it.each(nodeOnlyFilterCases)("keeps the rig-tier JSON envelope for $filter", async ({ filter, key }) => {
    const result = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--json", "--filter", filter]);
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.logs).toHaveLength(1);
    expect(JSON.parse(result.logs.join(""))).toEqual({
      entries: [expect.objectContaining({ rigId: "rig-1", name: "demo" })],
      totalRigs: 1,
      truncated: false,
    });
    expect(result.errLogs).toHaveLength(1);
    expect(result.errLogs[0]).toContain(key);
    expect(result.errLogs[0]).toContain("was not applied");
    expect(result.errLogs[0]).toContain("--nodes");
  });

  it.each(nodeOnlyFilterCases)("keeps stopped rigs in the filtered table for $filter", async ({ filter, key }) => {
    rigs = [
      rigAt("rig-1", "demo", "running", 4, 4),
      rigAt("rig-2", "stopped-demo", "stopped", 2, 0),
    ];
    const result = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--filter", filter]);
    });
    const output = result.logs.join("\n");
    expect(result.exitCode).toBeUndefined();
    expect(output).toContain("demo");
    expect(output).toContain("stopped-demo");
    expect(output).toContain("stopped");
    expect(output).not.toContain("not shown: 1 stopped");
    expect(result.errLogs).toHaveLength(1);
    expect(result.errLogs[0]).toContain(key);
    expect(result.errLogs[0]).toContain("was not applied");
    expect(result.errLogs[0]).toContain("--nodes");
  });

  it.each(nodeOnlyFilterCases)("keeps the filtered empty-result message for $filter", async ({ filter, key, value }) => {
    rigs = [];
    const result = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--filter", filter]);
    });
    expect(result.exitCode).toBeUndefined();
    expect(result.logs).toEqual([`No rigs match --filter ${key}=${value} · daemon http://127.0.0.1:${port}`]);
    expect(result.errLogs).toHaveLength(1);
    expect(result.errLogs[0]).toContain(key);
    expect(result.errLogs[0]).toContain("was not applied");
    expect(result.errLogs[0]).toContain("--nodes");
  });

  it("--filter contextUsage.percent>=invalid fails fast with three-part error and exit 1", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90)];
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.percent>=banana"]);
    });
    expect(exitCode).toBe(1);
    const out = errLogs.join("\n");
    expect(out).toContain("contextUsage.percent>='banana'");
    expect(out).toContain("a finite number");
    expect(out).toContain("rig ps --nodes --fields contextUsage --json");
  });

  it("--filter contextUsage.state=bogus fails fast with three-part error and exit 1", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90)];
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "contextUsage.state=lol-no"]);
    });
    expect(exitCode).toBe(1);
    const out = errLogs.join("\n");
    expect(out).toContain("contextUsage.state='lol-no'");
    expect(out).toContain("critical, low, unknown, warning");
    expect(out).toContain("rig ps --nodes --fields contextUsage --json");
  });

  it("--filter contextUsage.percent>=N rejects equality-only on non-numeric keys cleanly", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 90)];
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--filter", "name>=demo"]);
    });
    expect(exitCode).toBe(1);
    expect(errLogs.join("\n")).toContain("numeric comparator on a non-numeric key");
  });

  it("--fields contextUsage projects only the contextUsage column", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 73)];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--json", "--fields", "logicalId,contextUsage"]);
    });
    expect(exitCode).toBeUndefined();
    const env = JSON.parse(logs.join(""));
    const entries = Array.isArray(env) ? env : env.entries;
    expect(entries[0]).toEqual({ logicalId: "alpha", contextUsage: expect.objectContaining({ usedPercentage: 73 }) });
  });

  it("CTX column appears in --full human output", async () => {
    nodesByRig["rig-1"] = [nodeAt("alpha", 73), nodeAt("delta", null)];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "ps", "--nodes", "-A", "--full"]);
    });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("CTX");
    expect(out).toContain("73%");
    expect(out).toContain("??"); // unknown placeholder
  });
});
