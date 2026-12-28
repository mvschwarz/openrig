import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { downCommand } from "../src/commands/down.js";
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

function captureLogs(fn: () => Promise<void>, onLine?: (line: string) => void): Promise<{ logs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    console.error = (...args: unknown[]) => { const line = args.join(" "); logs.push(line); onLine?.(line); };
    try { await fn(); } finally { console.log = origLog; console.error = origErr; }
    const exitCode = process.exitCode;
    process.exitCode = origExitCode;
    resolve({ logs, exitCode });
  });
}

function runningDeps(port: number): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" } as DaemonState);
        return null;
      }),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}

describe("Down CLI", () => {
  let server: http.Server;
  let port: number;
  let lastBody: Record<string, unknown> | undefined;
  let responseOverride: { status: number; body: Record<string, unknown> } | null;
  // When null, GET /api/rigs/summary returns 404 -> down falls back to today's
  // id-only behavior (so every pre-existing id-based test passes unchanged).
  // When set, the summary is served at 200 to exercise name resolution.
  let summaryOverride: Array<{ id: string; name: string; archivedAt?: string | null; lifecycleState?: string }> | null;
  // Count POST /api/down calls so the AC-3 discriminator can assert that an
  // ambiguous name reaches teardown ZERO times (fail-safe).
  let downCallCount: number;
  let inventory: { status: number; data: unknown } | null;
  let events: string[];
  let callerIdentity: { rigId: string; attachmentType?: string } | null = null;
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

  beforeAll(async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    responseOverride = null;
    summaryOverride = null;
    downCallCount = 0;
    server = http.createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;

      if (req.url?.startsWith("/api/whoami?") && req.method === "GET") {
        res.writeHead(callerIdentity ? 200 : 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(callerIdentity ? { identity: callerIdentity } : { error: "unknown seat" }));
        return;
      }

      if (req.url?.split("?")[0] === "/api/rigs/summary" && req.method === "GET") {
        if (summaryOverride === null) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(summaryOverride));
        return;
      }

      if (req.url === "/api/rigs/rig-1/nodes" && req.method === "GET") {
        events.push("inventory");
        if (inventory?.status === 0) { req.socket.destroy(); return; }
        res.writeHead(inventory?.status ?? 404, { "Content-Type": "application/json" });
        res.end(JSON.stringify(inventory?.data ?? { error: "not found" }));
        return;
      }
      if (req.url === "/api/down" && req.method === "POST") {
        events.push("down");
        downCallCount += 1;
        lastBody = JSON.parse(body);

        if (responseOverride) {
          res.writeHead(responseOverride.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(responseOverride.body));
          return;
        }

        const rigId = lastBody?.["rigId"] as string;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          rigId, sessionsKilled: 2, snapshotId: null,
          deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        }));
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.close();
    if (stdinTTY) Object.defineProperty(process.stdin, "isTTY", stdinTTY);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  beforeEach(() => {
    responseOverride = null;
    summaryOverride = null;
    downCallCount = 0;
    lastBody = undefined;
    inventory = null;
    events = [];
    callerIdentity = null;
  });

  function makeCmd(promptYesNo?: (question: string) => Promise<boolean>): Command {
    const prog = new Command();
    prog.exitOverride();
    const deps = { ...runningDeps(port), promptYesNo };
    prog.addCommand(downCommand(deps));
    return prog;
  }

  function node(logicalId: string, fields: Record<string, unknown> = {}) {
    return { logicalId, nodeKind: "agent", sessionStatus: "running", canonicalSessionName: `${logicalId}@team`, ...fields };
  }

  function insideRig(rigId = "rig-1", attachmentType = "tmux") {
    vi.stubEnv("OPENRIG_SESSION_NAME", "lead@team");
    callerIdentity = { rigId, attachmentType };
  }

  it.each([{ flags: [] }, { flags: ["--force"] }])("warns without stopping its caller's rig when headless ($flags)", async ({ flags }) => {
    insideRig();
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", ...flags], { from: "user" }).then(() => {}));
    expect(downCallCount).toBe(0);
    expect(exitCode).toBe(1);
    expect(logs.join("\n")).toContain("your own session");
    expect(logs.join("\n")).toContain("--yes");
  });

  it("returns a structured confirmation request without stopping in JSON mode", async () => {
    insideRig();
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--json"], { from: "user" }).then(() => {}));
    expect(downCallCount).toBe(0);
    expect(exitCode).toBe(1);
    expect(logs).toHaveLength(1);
    const result = JSON.parse(logs[0]!);
    expect(result.error.code).toBe("own_rig_confirmation_required");
    expect(result.error.consequence).toContain("your own session");
    expect(result.error.action).toContain("--yes");
  });

  it.each([false, true])("asks before stopping its caller's rig (answer %s)", async answer => {
    insideRig();
    const ask = vi.fn(async (_question: string) => { expect(downCallCount).toBe(0); return answer; });
    const { exitCode } = await captureLogs(() => makeCmd(ask).parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0]?.[0]).toContain("[y/N]");
    expect(downCallCount).toBe(answer ? 1 : 0);
    expect(exitCode).toBe(answer ? undefined : 1);
  });

  it("accepts --yes for its resolved rig name and keeps delete/force/snapshot semantics", async () => {
    insideRig();
    summaryOverride = [{ id: "rig-1", name: "team" }];
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "team", "--yes", "--delete", "--force", "--snapshot", "--json"], { from: "user" }).then(() => {}));
    expect(downCallCount).toBe(1);
    expect(lastBody).toEqual({ rigId: "rig-1", delete: true, force: true, snapshot: true });
    expect(exitCode).toBeUndefined();
    expect(JSON.parse(logs[0]!).warning.consequence).toContain("your own session");
  });

  it("discloses that OpenRig does not stop an externally attached caller", async () => {
    insideRig("rig-1", "external_cli");
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--json"], { from: "user" }).then(() => {}));
    expect(downCallCount).toBe(0);
    expect(JSON.parse(logs[0]!).error.consequence).toContain("OpenRig doesn't stop externally attached sessions");
  });

  it("stops another rig without asking, even when the caller session name suggests the target", async () => {
    insideRig("other-rig");
    const ask = vi.fn(async () => false);
    const { exitCode } = await captureLogs(() => makeCmd(ask).parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(ask).not.toHaveBeenCalled();
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  it("keeps teardown available when the caller cannot be resolved", async () => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "unresolved@team");
    const { exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  it("names live agent sessions and served activity before teardown without prompting", async () => {
    inventory = { status: 200, data: [
      node("busy", { activityState: { display: "working" } }),
      node("idle", { activityState: { display: "idle" } }),
      node("uncertain", { activityState: { display: "unknown" }, agentActivity: { state: "running" }, hasAssignedWork: true }),
      node("waiting", { activityState: { display: "needs-input" } }),
      node("tool", { nodeKind: "infrastructure" }),
      node("gone", { sessionStatus: "exited" }),
      node("unbound", { sessionStatus: null }),
    ] };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["down", "rig-1"], { from: "user" });
    }, line => { if (line.startsWith("Before stopping")) events.push("notice"); });
    expect(logs[0]).toBe("Before stopping rig-1: recorded agent sessions: busy@team (activity: working), idle@team (activity: idle), uncertain@team (activity: unknown), waiting@team (activity: needs-input); terminal sessions: tool@team.");
    expect(events).toEqual(["inventory", "notice", "down"]);
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  it("does not infer activity from a live process or assigned work and supports legacy activity", async () => {
    inventory = { status: 200, data: [
      node("no-sample", { canonicalSessionName: null, hasAssignedWork: true }),
      node("legacy-working", { agentActivity: { state: "running" } }),
      node("legacy-idle", { sessionStatus: "idle", agentActivity: { state: "idle" } }),
      node("legacy-waiting", { sessionStatus: "unknown", agentActivity: { state: "needs_input" } }),
    ] };
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(logs[0]).toContain("no-sample (activity: unknown)");
    expect(logs[0]).toContain("legacy-working@team (activity: working)");
    expect(logs[0]).toContain("legacy-idle@team (activity: idle)");
    expect(logs[0]).toContain("legacy-waiting@team (activity: needs-input)");
    expect(downCallCount).toBe(1);
  });

  it.each([
    { status: 0, data: null },
    { status: 503, data: { error: "unavailable" } },
    { status: 200, data: { items: [] } },
    { status: 200, data: [null] },
  ])("continues teardown with named unknown facts on unavailable or malformed inventory (%j)", async unavailable => {
    inventory = unavailable;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["down", "rig-1"], { from: "user" });
    });
    expect(logs[0]).toBe("Before stopping rig-1: agent sessions unknown; work status unknown.");
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  it("reports an empty live roster without claiming to stop absent agents", async () => {
    inventory = { status: 200, data: [node("gone", { sessionStatus: "exited" })] };
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(logs[0]).toBe("Before stopping rig-1: no agent sessions reported live.");
    expect(downCallCount).toBe(1);
  });

  it("names a live terminal session it will stop, since a terminal isn't an agent", async () => {
    inventory = { status: 200, data: [node("fixture.terminal", { nodeKind: "infrastructure", canonicalSessionName: "fixture-terminal@team" })] };
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1"], { from: "user" }).then(() => {}));
    expect(logs[0]).toBe("Before stopping rig-1: no agent sessions reported live; terminal sessions: fixture-terminal@team.");
    expect(downCallCount).toBe(1);
  });

  it("preserves one JSON result without an inventory read or human notice", async () => {
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--json"], { from: "user" }).then(() => {}));
    expect(events).toEqual(["down"]);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!).rigId).toBe("rig-1");
  });

  // T1: down success -> exit 0
  it.each([false, true])("reports an older daemon's missing scope outcome (json=%s)", async json => {
    responseOverride = { status: 200, body: { rigId: "rig-1", sessionsKilled: 1, deleted: false, errors: [] } };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync([
      "down", "rig-1", "--stop-scopes", ...(json ? ["--json"] : []),
    ], { from: "user" }).then(() => {}));
    expect(exitCode).toBe(2);
    expect(logs.join("\n")).toContain("did not report scope cleanup");
    if (json) expect(JSON.parse(logs[0]!).errors).toHaveLength(1);
  });
  it("forwards opt-in scope cleanup and succeeds when already stopped", async () => {
    responseOverride = { status: 200, body: { rigId: "rig-1", sessionsKilled: 0, alreadyStopped: true, deleted: false,
      errors: [], scopeStops: [{ session: "a@fixture", state: "not_scoped", message: "No running process" }] } };
    let parseError: unknown;
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--stop-scopes"], { from: "user" })
      .then(() => {}, error => { parseError = error; }));
    expect(parseError).toBeUndefined();
    expect(lastBody).toMatchObject({ stopScopes: true });
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("No running process");
  });
  it("allows the existing teardown window plus concurrent scope cleanup", async () => {
    responseOverride = { status: 200, body: { rigId: "rig-1", sessionsKilled: 0, errors: [], scopeStops: [] } };
    const post = vi.spyOn(DaemonClient.prototype, "post");
    try {
      await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--stop-scopes", "--json"], { from: "user" }).then(() => {}));
      expect(post).toHaveBeenCalledWith("/api/down", expect.objectContaining({ stopScopes: true }), { timeoutMs: 165_000 });
    } finally { post.mockRestore(); }
  });
  for (const status of [409, 500]) it.each([false, true])(`retains partial scope reports and cause on HTTP ${status} (json=%s)`, async json => {
    const body = { rigId: "rig-1", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: status === 409,
      alreadyStopped: false, errors: ["Kill failed for sibling: fixture failure"], scopeStops: [
        { session: "a@fixture", state: "stopped", unit: "openrig-seat-a-1234.scope", message: "Captured scope stopped" },
        { session: "b@fixture", state: "unverified", unit: "openrig-seat-b-5678.scope", message: "Target changed; scope left alone" },
      ] };
    responseOverride = { status, body };
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1", "--stop-scopes",
      ...(status === 409 ? ["--delete"] : []), ...(json ? ["--json"] : [])], { from: "user" }).then(() => {}));
    expect(exitCode).toBe(2);
    if (json) expect(JSON.parse(logs[0]!)).toEqual(body);
    else {
      const printed = logs.join("\n");
      expect(printed).toContain("fixture failure");
      for (const report of body.scopeStops) {
        expect(printed).toContain(report.session); expect(printed).toContain(report.unit); expect(printed).toContain(report.message);
      }
      expect(printed).not.toContain("unknown error");
    }
  });
  it.each([
    { body: { error: "legacy refusal" }, message: "legacy refusal" },
    { body: { code: "legacy-refusal" }, message: "unknown error" },
  ])("keeps an ordinary HTTP failure without scope reports ($message)", async ({ body, message }) => {
    responseOverride = { status: 500, body };
    let parseError: unknown;
    const { logs, exitCode } = await captureLogs(() => makeCmd().parseAsync(["down", "rig-1"], { from: "user" })
      .then(() => {}, error => { parseError = error; }));
    expect(parseError).toBeUndefined(); expect(exitCode).toBe(2);
    expect(logs.join("\n")).toContain(`Down failed: ${message}`);
  });

  it("down success prints summary and exits 0", async () => {
    responseOverride = null;
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs.some((l) => l.includes("stopped"))).toBe(true);
    expect(logs.some((l) => l.includes("2 session(s) killed"))).toBe(true);
    expect(exitCode).toBeUndefined(); // 0
  });

  it.each([
    ["workshop", "'workshop'"],
    ["my-team", "'my-team'"],
    ["team's work; draft", "'team'\\''s work; draft'"],
  ])("prints an explicit existing-rig restore command for %s after a snapshot-backed stop", async (rigName, quotedName) => {
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", rigName, isUniqueName: true, sessionsKilled: 2,
        snapshotId: "snap-1", deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("Snapshot: snap-1");
    expect(logs.filter(line => line.startsWith("To restore:"))).toEqual([
      `To restore: rig up ${quotedName} --existing`,
    ]);
    expect(exitCode).toBeUndefined();
  });

  it("names retained skill files, an edited or unrecorded one apart from OpenRig's own saved copy of a changed source", async () => {
    const file = "/work/seat/skills/house-style/SKILL.md";
    const saved = "/work/seat/skills/review-pr/SKILL.md";
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 1, snapshotId: null,
        deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        keptSkills: [file], keptSavedSkills: [saved],
      },
    };
    const { logs } = await captureLogs(() => makeCmd().parseAsync(["node", "rig", "down", "rig-1"]).then(() => {}));
    expect(logs).toContain("Kept 1 team skill file(s) in the seats' own storage (edited since OpenRig wrote them, or not recorded as OpenRig's):");
    expect(logs).toContain(`  ${file}`);
    expect(logs).toContain("Kept 1 team skill file(s) OpenRig wrote, unedited, because their source has changed or can't be read; a restore uses these saved copies:");
    expect(logs).toContain(`  ${saved}`);
  });

  it("names each edited OpenRig guidance block it kept", async () => {
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        keptGuidance: ["/work/project/CLAUDE.md: openrig-seat-skills.md"],
      },
    };
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("Kept 1 edited OpenRig block(s) in guidance files; remove them by hand if you don't want them:");
    expect(logs).toContain("  /work/project/CLAUDE.md: openrig-seat-skills.md");
  });

  // A session OpenRig didn't start (joined with rig attach --self, adopted, bound or reconciled) keeps running: down
  // released its seat, says so, and that's a clean result.
  it("names each seat it released, whose session keeps running as its owner's, and exits 0", async () => {
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        released: ["dev-impl@rig-1"],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("Released, not stopped: dev-impl@rig-1. OpenRig didn't start these sessions (joined with rig attach --self, adopted, bound or reconciled), so each is left running as its owner's; the seat is no longer bound to it.");
    expect(exitCode).toBeUndefined();
  });

  // #3901: how each agent ended before its terminal closed.
  it("says which agents exited through their own shutdown and which were stopped by a signal, and why", async () => {
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 3, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        runtimeExits: [
          { session: "dev-impl@rig-1", path: "graceful", detail: "Claude Code exited on TERM in 0.4 s." },
          { session: "dev-qa@rig-1", path: "graceful", detail: "Codex exited through /exit in 0.5 s." },
          { session: "dev-lead@rig-1", path: "forced", detail: "Codex was ended with TERM, which doesn't run its own shutdown, because /exit couldn't be used: its input box held text." },
        ],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("Exited through its own shutdown, or had already exited: dev-impl@rig-1, dev-qa@rig-1.");
    expect(logs).toContain("Stopped without its own shutdown: dev-lead@rig-1. Codex was ended with TERM, which doesn't run its own shutdown, because /exit couldn't be used: its input box held text.");
    expect(exitCode).toBeUndefined();
  });

  // #3901 (X-F3): an exit that wasn't seen is said as such; only the stop's own result says whether a terminal closed.
  const unverifiedDown = {
    rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false,
    errors: ["Kill failed for session 'dev-impl@rig-1': tmux refused"],
    runtimeExits: [{ session: "dev-impl@rig-1", path: "unverified", detail: "Claude Code couldn't be identified in the pane, so it wasn't sent its own exit." }],
  };

  it("an agent whose end wasn't seen, in a terminal whose stop failed, is said as unverified, never as stopped", async () => {
    responseOverride = { status: 200, body: unverifiedDown };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    const output = logs.join("\n");
    expect(output).toContain("Agent's exit not confirmed: dev-impl@rig-1. Claude Code couldn't be identified in the pane, so it wasn't sent its own exit.");
    expect(output).toContain("Rig rig-1: 0 session(s) killed");
    expect(output).toContain("  warning: Kill failed for session 'dev-impl@rig-1': tmux refused");
    expect(output).not.toMatch(/Stopped without its own shutdown|terminal was closed/);
    expect(exitCode).toBe(2);
  });

  it("--json keeps the unverified exit and the failed stop apart", async () => {
    responseOverride = { status: 200, body: unverifiedDown };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--json"]);
    });
    const parsed = JSON.parse(logs.join(""));
    expect(parsed.runtimeExits).toEqual(unverifiedDown.runtimeExits);
    expect(parsed).toMatchObject({ sessionsKilled: 0, errors: unverifiedDown.errors });
    expect(exitCode).toBe(2);
  });

  it("names each file in a Claude seat's cwd that still holds OpenRig's additions, and keeps the exit code", async () => {
    const kept = "/work/project/.openrig/context-collector.cjs: not the shipped collector's bytes, so it was kept";
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        keptFiles: [kept],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("Kept 1 file(s) that still hold OpenRig's additions; check them by hand:");
    expect(logs).toContain(`  ${kept}`);
    expect(exitCode).toBeUndefined();
  });

  it("names each Claude seat whose launch folder wasn't recorded, and keeps the exit code", async () => {
    const seat = "dev-impl@rig-1: /work/project";
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
        launchFolderUnrecorded: [seat],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs).toContain("The launch folder was not recorded for 1 Claude seat(s). Only saved and recorded folders can be checked automatically; if one was started elsewhere (rig up --existing --cwd), check that folder's .claude/settings.local.json and .openrig by hand:");
    expect(logs).toContain(`  ${seat}`);
    expect(exitCode).toBeUndefined();
  });

  it.each([
    { rigName: "workshop", isUniqueName: false },
    {},
  ])("keeps the snapshot-ID restore command when the name is not usable: %j", async (nameFields) => {
    responseOverride = {
      status: 200,
      body: {
        rigId: "rig-1", ...nameFields, sessionsKilled: 2,
        snapshotId: "snap-1", deleted: false, deleteBlocked: false, alreadyStopped: false, errors: [],
      },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs.filter(line => line.startsWith("To restore:"))).toEqual([
      "To restore: rig restore snap-1 --rig rig-1",
    ]);
    expect(exitCode).toBeUndefined();
  });

  // T2a: down alreadyStopped (no delete) -> exit 1
  it("down alreadyStopped with no delete exits 1", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: true, errors: [] },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs.some((l) => l.includes("already stopped"))).toBe(true);
    expect(exitCode).toBe(1);
  });

  // T2b: down alreadyStopped + deleted -> exit 0 (deletion succeeded)
  it("down alreadyStopped with successful delete exits 0", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: true, deleteBlocked: false, alreadyStopped: true, errors: [] },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs.some((l) => l.includes("deleted"))).toBe(true);
    expect(exitCode).toBeUndefined(); // 0
  });

  // T2c: deleted + snapshot error -> exit 2
  it("down deleted with snapshot errors exits 2", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 2, snapshotId: null, deleted: true, deleteBlocked: false, alreadyStopped: false, errors: ["Snapshot failed: disk full"] },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(logs.some((l) => l.includes("warning"))).toBe(true);
    expect(exitCode).toBe(2);
  });

  // T3: down with errors, deleted=false -> exit 2
  it("down with errors and no delete exits 2", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 1, snapshotId: null, deleted: false, deleteBlocked: true, alreadyStopped: false, errors: ["Kill failed for session 'r01-x': timeout"] },
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(exitCode).toBe(2);
  });

  // T4: down --delete sends delete:true
  it("down --delete sends delete flag", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 2, snapshotId: null, deleted: true, deleteBlocked: false, alreadyStopped: false, errors: [] },
    };
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--delete"]);
    });
    expect(lastBody?.["delete"]).toBe(true);
  });

  // T5: down --snapshot sends snapshot:true
  it("down --snapshot sends snapshot flag", async () => {
    responseOverride = null;
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--snapshot"]);
    });
    expect(lastBody?.["snapshot"]).toBe(true);
  });

  // T6: down --force sends force:true
  it("down --force sends force flag", async () => {
    responseOverride = null;
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--force"]);
    });
    expect(lastBody?.["force"]).toBe(true);
  });

  // T7: down --json raw output
  it("down --json outputs raw JSON", async () => {
    responseOverride = null;
    const { logs } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--json"]);
    });
    const parsed = JSON.parse(logs.join(""));
    expect(parsed.rigId).toBe("rig-1");
    expect(parsed.sessionsKilled).toBe(2);
  });

  // T8: down 404 -> exit 2
  it("down with 404 exits 2", async () => {
    responseOverride = { status: 404, body: { error: "Rig not found: missing" } };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "missing"]);
    });
    expect(exitCode).toBe(2);
  });

  // T9: --json + alreadyStopped -> exit 1
  it("down --json with alreadyStopped exits 1", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 0, snapshotId: null, deleted: false, deleteBlocked: false, alreadyStopped: true, errors: [] },
    };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--json"]);
    });
    expect(exitCode).toBe(1);
  });

  // T10: --json + 200 + errors -> exit 2
  it("down --json with errors exits 2", async () => {
    responseOverride = {
      status: 200,
      body: { rigId: "rig-1", sessionsKilled: 2, snapshotId: null, deleted: true, deleteBlocked: false, alreadyStopped: false, errors: ["Snapshot failed: disk full"] },
    };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1", "--json"]);
    });
    expect(exitCode).toBe(2);
  });

  // ---- OPR.0.3.3.22: down accepts name-or-id ----

  // AC-1: down by name resolves the name to its id and tears down.
  it("AC-1: down by name resolves the name to its id and tears down", async () => {
    summaryOverride = [{ id: "rig-abc", name: "product-team" }];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "product-team"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-abc"); // resolved id, not the name
    expect(downCallCount).toBe(1);
    expect(logs.some((l) => l.includes("rig-abc") && l.includes("stopped"))).toBe(true);
    expect(exitCode).toBeUndefined(); // 0
  });

  // AC-2: down by id still works when the id is present in the summary (no regression).
  it("AC-2: down by exact id resolves directly (id-match wins, even if a name also matches)", async () => {
    // A rig whose NAME equals another rig's id-shaped handle would be a trap;
    // assert the exact-id match is taken first and posts that id.
    summaryOverride = [
      { id: "rig-xyz", name: "alpha" },
      { id: "rig-collide", name: "rig-xyz" }, // name collides with the first rig's id
    ];
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-xyz"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-xyz"); // id-exact-match wins, not the name-collision rig
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  // AC-3 (LOAD-BEARING DISCRIMINATOR): ambiguous active name tears down NOTHING.
  it("AC-3: ambiguous name is refused and NEITHER rig is torn down (no /api/down POST)", async () => {
    summaryOverride = [
      { id: "rig-1a", name: "product-team" },
      { id: "rig-2b", name: "product-team" },
    ];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "product-team"]);
    });
    // The discriminator: teardown was never attempted.
    expect(downCallCount).toBe(0);
    expect(lastBody).toBeUndefined(); // no POST body ever parsed
    // Honest 3-part error listing both ids + the remediation.
    const out = logs.join("\n");
    expect(out).toContain("rig-1a");
    expect(out).toContain("rig-2b");
    expect(out).toMatch(/rig down rig-1a|rig down rig-2b/);
    expect(out.toLowerCase()).toContain("ambiguous");
    expect(exitCode).toBe(2);
  });

  // AC-3 --json: same fail-safe, structured error with candidate ids, no POST.
  it("AC-3 --json: ambiguous name emits structured error with candidates and does not POST", async () => {
    summaryOverride = [
      { id: "rig-1a", name: "product-team" },
      { id: "rig-2b", name: "product-team" },
    ];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "product-team", "--json"]);
    });
    expect(downCallCount).toBe(0);
    const parsed = JSON.parse(logs.join(""));
    expect(parsed.error.candidates).toEqual(["rig-1a", "rig-2b"]);
    expect(exitCode).toBe(2);
  });

  // AC-4: honest not-found when a good summary contains no id/name match. No POST.
  it("AC-4: not-found name halts with an honest error and no teardown", async () => {
    summaryOverride = [{ id: "rig-abc", name: "product-team" }];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "no-such-rig"]);
    });
    expect(downCallCount).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("no-such-rig");
    expect(out).toContain("rig ps");
    expect(exitCode).toBe(2);
  });

  // AC-5 regression: flags flow through unchanged when a name resolves to an id.
  it("AC-5: --delete/--force/--snapshot flow through when a name resolves", async () => {
    summaryOverride = [{ id: "rig-abc", name: "product-team" }];
    await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "product-team", "--delete", "--force", "--snapshot"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-abc");
    expect(lastBody?.["delete"]).toBe(true);
    expect(lastBody?.["force"]).toBe(true);
    expect(lastBody?.["snapshot"]).toBe(true);
  });

  // Passthrough: summary unavailable (non-200) -> today's id-only behavior preserved.
  it("falls back to id-only POST when the rig summary is unavailable", async () => {
    summaryOverride = null; // GET /api/rigs/summary -> 404
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-1"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-1"); // raw handle posted, as today
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  // AC-2 (archived): an archived rig's id still reaches the canonical /api/down
  // id path. The summary is fetched with includeArchived=true, so the archived
  // id id-matches and POSTs (today's behavior preserved).
  it("AC-2 archived: down by an archived rig id still POSTs the id (no regression)", async () => {
    summaryOverride = [{ id: "rig-arch", name: "old-team", archivedAt: "2026-06-01T00:00:00Z" }];
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "rig-arch"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-arch");
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  // Governance pt-5: an active+archived same-name pair is NOT ambiguous - only
  // the ACTIVE candidate counts for name resolution; it resolves and tears down.
  it("active+archived same-name pair resolves the ACTIVE rig (not ambiguous)", async () => {
    summaryOverride = [
      { id: "rig-active", name: "product-team", archivedAt: null },
      { id: "rig-archived", name: "product-team", archivedAt: "2026-06-01T00:00:00Z" },
    ];
    const { exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "product-team"]);
    });
    expect(lastBody?.["rigId"]).toBe("rig-active"); // the active one, not ambiguous
    expect(downCallCount).toBe(1);
    expect(exitCode).toBeUndefined();
  });

  // An archived-only name does not resolve by name (use the id / archive path).
  it("archived-only name does not resolve by name (not_found, no teardown)", async () => {
    summaryOverride = [{ id: "rig-archived", name: "old-team", archivedAt: "2026-06-01T00:00:00Z" }];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd().parseAsync(["node", "rig", "down", "old-team"]);
    });
    expect(downCallCount).toBe(0); // name path excludes archived -> no match -> halt
    expect(logs.join("\n")).toContain("old-team");
    expect(exitCode).toBe(2);
  });
});

describe("rig down help", () => {
  it("says an external CLI seat keeps its claim only without --delete", () => {
    let out = "";
    const cmd = downCommand();
    cmd.configureOutput({ writeOut: (text) => { out += text; } });
    cmd.outputHelp();
    const help = out.replace(/\s+/g, " ");
    expect(help).toContain("A seat joined with rig attach as an external CLI, outside tmux, is never stopped, and rig down lists it as not stopped.");
    expect(help).toContain("It keeps its claim, unless --delete removes the rig record, and the claim with it.");
  });
});
