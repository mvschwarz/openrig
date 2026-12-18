// 51-08 A4 — `rig usage` CLI (plan-lock rev-1, PM decision 4: the SAME projection
// serves CLI + HTTP). Param-faithful daemon-backed grammar per the provider.ts
// precedent: values must ARRIVE at the route (option-parity doctrine), --json is
// verbatim, and the human render keeps the honest-unknown rail explicit.
// RED-first: written before commands/usage.ts existed.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import http from "node:http";
import { usageCommand } from "../src/commands/usage.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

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
function runningDeps(port: number): StatusDeps {
  const state: DaemonState = { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" };
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      fetch: vi.fn(async () => ({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}
async function run(args: string[], deps: StatusDeps): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log, origErr = console.error, origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  try {
    await usageCommand(deps).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errors, exitCode };
}

const TOP_PAYLOAD = {
  windowHours: 1.5,
  sinceIso: "2026-08-07T10:30:00.000Z",
  ranked: [
    { seatSession: "burner@r", tokensPerHour: 300000, tokensDelta: 600000, resets: 0, spanHours: 2, samples: 3, windows: [] },
  ],
  unknown: [{ seatSession: "stale@r", reason: "no_fresh_samples" }],
  totalRankedSeats: 1,
};
const SERIES_PAYLOAD = { rows: [{ id: 1, lane: "context", seatSession: "a@r", capturedAt: "t1", totalInputTokens: 5 }] };
// What the route serves for since=garbage: main's (empty) rows plus the advisory.
const ADVISED_PAYLOAD = {
  rows: [],
  advisories: ['since "garbage" was not recognised as a date or time; the existing text comparison against captured_at was used'],
};

describe("rig usage CLI grammar (daemon-backed)", () => {
  let server: http.Server;
  let port: number;
  const seen: Array<{ url: string }> = [];
  let failure: { status: number; data: Record<string, unknown> } | undefined;
  let contextRows: Array<Record<string, unknown>> | undefined;

  beforeEach(() => { failure = undefined; contextRows = undefined; });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "" });
      res.setHeader("content-type", "application/json");
      if (failure) {
        res.statusCode = failure.status;
        res.end(JSON.stringify(failure.data));
        return;
      }
      if ((req.url ?? "").includes("/usage/top")) res.end(JSON.stringify(TOP_PAYLOAD));
      else if ((req.url ?? "").includes("since=garbage")) res.end(JSON.stringify(ADVISED_PAYLOAD));
      else if (contextRows) {
        const query = new URL(req.url!, "http://localhost").searchParams;
        const rows = contextRows.filter((row) => String(row.capturedAt) >= query.get("since")!
          && String(row.capturedAt) < query.get("until")!
          && (!query.has("seat") || row.seatSession === query.get("seat")));
        res.end(JSON.stringify({ rows: rows.slice(0, Number(query.get("limit"))) }));
      }
      else res.end(JSON.stringify(SERIES_PAYLOAD));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
    allowFetchTarget(`http://127.0.0.1:${port}`);
  });
  afterAll(() => {
    resetFetchAllowlist();
    server.close();
  });

  it("usage top --window 90m --top 5 --json: the parsed window ARRIVES as window_hours=1.5 and --json is verbatim", async () => {
    seen.length = 0;
    const { logs, exitCode } = await run(["top", "--window", "90m", "--top", "5", "--json"], runningDeps(port));
    expect(exitCode).toBeUndefined();
    expect(seen[0]!.url).toContain("/api/telemetry/usage/top");
    expect(seen[0]!.url).toContain("window_hours=1.5");
    expect(seen[0]!.url).toContain("top=5");
    expect(JSON.parse(logs.join("\n"))).toEqual(TOP_PAYLOAD); // byte-faithful projection
  });

  it("usage top human render: burner ranked with tokens/hour AND the unknown rail explicit (never 0)", async () => {
    const { logs } = await run(["top", "--window", "1h"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("burner@r");
    expect(out).toMatch(/300[,.]?000|300k/i);
    expect(out).toContain("stale@r");
    expect(out).toMatch(/no_fresh_samples|unknown/i);
  });

  it("usage series --seat a@r --json passes the seat through and serves rows verbatim", async () => {
    seen.length = 0;
    const { logs } = await run(["series", "--seat", "a@r", "--json"], runningDeps(port));
    expect(seen[0]!.url).toContain("/api/telemetry/usage/series");
    expect(seen[0]!.url).toContain("seat=a%40r");
    expect(JSON.parse(logs.join("\n"))).toEqual(SERIES_PAYLOAD);
  });

  it("usage series --since garbage prints the advisory on stderr and keeps the empty series on stdout", async () => {
    const { logs, errors, exitCode } = await run(["series", "--since", "garbage"], runningDeps(port));
    expect(errors).toEqual([`note: ${ADVISED_PAYLOAD.advisories[0]}`]);
    expect(logs).toEqual(["no samples match — the series is empty for this filter"]);
    expect(exitCode).toBeUndefined();
  });

  it("usage series --since garbage --json stays one payload carrying the advisory, nothing on stderr", async () => {
    const { logs, errors, exitCode } = await run(["series", "--since", "garbage", "--json"], runningDeps(port));
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toEqual(ADVISED_PAYLOAD);
    expect(errors).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  it("usage series with no advisory prints rows and nothing on stderr", async () => {
    const { logs, errors, exitCode } = await run(["series", "--since", "2026-08-07T11"], runningDeps(port));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("a@r");
    expect(errors).toEqual([]);
    expect(exitCode).toBeUndefined();
  });

  it("an unparseable --window is a teaching error, exit 1, no request fired", async () => {
    seen.length = 0;
    const { logs, errors, exitCode } = await run(["top", "--window", "soon"], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs).toEqual([]);
    expect(errors.join("\n")).toMatch(/--window/);
    expect(errors.join("\n")).toMatch(/1h|90m|2d/); // teaches the accepted forms
    expect(seen.length).toBe(0);
  });

  describe("usage compare", () => {
    const end = Date.parse("2026-08-07T12:00:00.000Z");
    const sample = (seatSession: string, minute: number, input: number | null, output = 0, nativeSessionId = "s1") => ({
      seatSession, capturedAt: new Date(end + minute * 60_000).toISOString(),
      nodeId: seatSession, source: "fixture", nativeSessionId, totalInputTokens: input, totalOutputTokens: output, currentRig: null,
    });
    async function compare(args: string[] = []) {
      const clock = vi.spyOn(Date, "now").mockReturnValue(end);
      try {
        return await run(["compare", ...args], runningDeps(port));
      } finally {
        clock.mockRestore();
      }
    }

    it("requests consecutive equal windows and compares same-history pairs within each boundary", async () => {
      seen.length = 0;
      contextRows = [
        sample("a@r", -121, 0), sample("a@r", -120, 100), sample("a@r", -90, 120),
        sample("a@r", -60, 1000), sample("a@r", -40, null), sample("a@r", -30, 1010),
        sample("a@r", 0, 99999), sample("other@r", -20, 1),
      ];
      const { logs, exitCode } = await compare(["--seat", "a@r", "--json"]);
      expect(exitCode).toBeUndefined();
      const request = new URL(seen[0]!.url, "http://localhost");
      expect(request.pathname).toBe("/api/telemetry/usage/series");
      expect(Object.fromEntries(request.searchParams)).toMatchObject({
        lane: "context", since: "2026-08-07T10:00:00.000Z", until: "2026-08-07T12:00:00.000Z", seat: "a@r", include_rig: "true",
      });
      expect(JSON.parse(logs[0]!)).toEqual({
        previous: { since: "2026-08-07T10:00:00.000Z", until: "2026-08-07T11:00:00.000Z" },
        current: { since: "2026-08-07T11:00:00.000Z", until: "2026-08-07T12:00:00.000Z" },
        attribution: "current_registry", groups: [],
        seats: [{
          seatSession: "a@r", nodeId: "a@r", currentRig: null,
          previous: { status: "observed", tokens: 20, samples: 2, pairs: 1, resets: 0 },
          current: { status: "observed", tokens: 10, samples: 3, pairs: 1, resets: 0 },
          deltaTokens: -10, percentChange: -50,
        }],
      });
    });

    it("summarizes contributions by registry ID, preserving partial coverage and unassigned seats", async () => {
      const a = { id: "rig-a", name: "workers" }, b = { id: "rig-b", name: "workers" };
      const member = (nodeId: string, currentRig: typeof a | null, seat = "worker") =>
        (minute: number, input: number) => ({ ...sample(seat, minute, input), nodeId, currentRig });
      const first = member("a1", a), second = member("a2", a, "helper"), other = member("b1", b), unassigned = member("gone", null);
      contextRows = [
        first(-115, 10), first(-70, 15), first(-55, 10), first(-30, 15),
        second(-115, 10), second(-70, 15), second(-55, 90), second(-40, 1), second(-20, 11),
        other(-115, 3), other(-70, 4), other(-55, 5),
        unassigned(-115, 1), unassigned(-70, 100), unassigned(-55, 1), unassigned(-10, 100),
      ].sort((x, y) => x.capturedAt.localeCompare(y.capturedAt));
      const payload = JSON.parse((await compare(["--json"])).logs[0]!);
      expect(payload.groups).toMatchObject([
        { rig: a, previous: { observedTokens: 10, observedMembers: 2, resets: 0 },
          current: { observedTokens: 15, observedMembers: 2, resets: 1 }, deltaTokens: 5, percentChange: 50,
          members: [
            { nodeId: "a2", deltaTokens: 5, currentRank: 1, previousSharePercent: 50, currentSharePercent: (10 / 15) * 100 },
            { nodeId: "a1", deltaTokens: 0, currentRank: 2, previousSharePercent: 50, currentSharePercent: (5 / 15) * 100 },
          ] },
        { rig: b, previous: { observedTokens: 1, observedMembers: 1 },
          current: { observedTokens: null, observedMembers: 0 }, deltaTokens: null, percentChange: null,
          members: [{ nodeId: "b1", deltaTokens: null, currentRank: null, previousSharePercent: 100, currentSharePercent: null }] },
      ]);
      expect(payload.seats).toContainEqual(expect.objectContaining({ nodeId: "gone", currentRig: null, deltaTokens: 0 }));
      const out = (await compare()).logs.join("\n");
      expect(out).toContain("workers [rig-a]");
      expect(out).toContain("workers [rig-b]");
      expect(out).toContain("15 observed tokens [2/2 members observed, 1 resets]");
      expect(out).toContain("share of observed tokens: 50.0% → 66.7%");
      expect(out).toContain("unknown [0/1 members observed, 0 resets]");
      expect(out).toContain("worker [unassigned, gone]");
    });

    it("counts ordered counter growth at the same capture timestamp", async () => {
      contextRows = [sample("a", -30, 10), sample("a", -30, 20), sample("a", -20, 30)];
      const payload = JSON.parse((await compare(["--json"])).logs[0]!);
      expect(payload.seats[0].current).toMatchObject({ tokens: 20, pairs: 2, resets: 0 });
    });

    it("keeps seat results when an older daemon cannot report rig attribution", async () => {
      contextRows = [{ ...sample("a", -15, 10), currentRig: undefined }];
      const payload = JSON.parse((await compare(["--json"])).logs[0]!);
      expect(payload).toMatchObject({ attribution: "unavailable", groups: [], seats: [{ seatSession: "a" }] });
      expect((await compare()).logs.join("\n")).toContain("Rig attribution unavailable");
    });

    it("keeps absent, insufficient, zero and reset-only evidence distinct", async () => {
      contextRows = [
        sample("zero", -119, 10), sample("zero", -100, 10), sample("zero", -50, 12), sample("zero", -30, 17),
        sample("new", -50, 100), sample("new", -10, 120),
        sample("old", -119, 0), sample("old", -70, 20),
        sample("reset", -119, 10), sample("reset", -100, 20),
        sample("reset", -55, 10, 4), sample("reset", -50, 5, 20), sample("reset", -10, 500, 0, "s2"),
        sample("mixed", -119, 10), sample("mixed", -70, 20),
        sample("mixed", -55, 100), sample("mixed", -50, 10), sample("mixed", -10, 30),
      ];
      contextRows.sort((a, b) => String(a.capturedAt).localeCompare(String(b.capturedAt)));
      const { logs } = await compare(["--json"]);
      expect(JSON.parse(logs[0]!).seats).toMatchObject([
        { seatSession: "mixed", current: { tokens: 20, resets: 1 }, deltaTokens: 10, percentChange: 100 },
        { seatSession: "new", previous: { status: "no_samples", tokens: null }, current: { tokens: 20 }, deltaTokens: null, percentChange: null },
        { seatSession: "old", previous: { tokens: 20 }, current: { status: "no_samples", tokens: null }, deltaTokens: null, percentChange: null },
        { seatSession: "reset", current: { status: "insufficient_samples", tokens: null, resets: 1 }, deltaTokens: null, percentChange: null },
        { seatSession: "zero", previous: { tokens: 0 }, current: { tokens: 5 }, deltaTokens: 5, percentChange: null },
      ]);
      const out = (await compare()).logs.join("\n");
      expect(out).toContain("change: +5 tokens (% unavailable: zero previous burn)");
      expect(out).toContain("unknown (no samples)");
      expect(out).toContain("unknown (no comparable samples)");
    });

    it("rejects an unsupported duration before contacting the daemon", async () => {
      seen.length = 0;
      const { errors, exitCode } = await compare(["--window", "0.00000001m"]);
      expect(exitCode).toBe(1);
      expect(errors[0]).toContain("invalid --window");
      expect(seen).toEqual([]);
    });

    it("reports empty windows and refuses to compare truncated samples", async () => {
      contextRows = [];
      expect(JSON.parse((await compare(["--json"])).logs[0]!).seats).toEqual([]);
      contextRows = Array.from({ length: 20_001 }, () => sample("busy", -30, 1));
      const { exitCode, logs } = await compare(["--json"]);
      expect(exitCode).toBe(1);
      expect(JSON.parse(logs[0]!).error).toContain("more than 20000 samples");
    });
  });

  describe.each(["top", "series", "compare"])("usage %s HTTP errors", (command) => {
    it.each([400, 503])("keeps an HTTP %s response intact on stdout with --json", async (status) => {
      failure = { status, data: { error: "usage query failed", detail: "fixture error detail" } };
      const { logs, errors, exitCode } = await run([command, "--json"], runningDeps(port));

      expect(logs).toHaveLength(1);
      expect(JSON.parse(logs[0]!)).toEqual(failure.data);
      expect(errors).toEqual([]);
      expect(exitCode).toBe(status >= 500 ? 2 : 1);
    });

    it.each([400, 503])("keeps HTTP %s errors on stderr in human output", async (status) => {
      failure = { status, data: { error: "usage query failed" } };
      const { logs, errors, exitCode } = await run([command], runningDeps(port));

      expect(logs).toEqual([]);
      expect(errors).toEqual([failure.data.error]);
      expect(exitCode).toBe(status >= 500 ? 2 : 1);
    });
  });
});

describe("rig usage cost lines (OPR.0.7.0.2)", () => {
  it("labels a Claude estimate, its window and staleness; never prints a dollar figure for absent or Codex seats", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const reported = costLine({ seatSession: "dev@r", status: "reported", costUsd: 1.5, resets: 1, stale: true, ageSeconds: 900,
      window: { nativeSessionId: "s1", since: "2026-10-13T10:00:00.000Z", asOf: "2026-10-13T10:05:00.000Z" }, tokens: { input: 10, output: 2 } });
    expect(reported).toContain("$1.50 client-side estimate (Claude statusline) for session s1 since 2026-10-13T10:00:00.000Z");
    expect(reported).toContain("1 reset");
    expect(reported).toContain("STALE (900s old; kept as history)");
    const absent = costLine({ seatSession: "dev@r", status: "absent", reason: "Claude's statusline has reported no cost for this session", tokens: { input: 1, output: 1 } });
    expect(absent).toContain("cost: not reported");
    expect(absent).not.toContain("$");
    const codex = costLine({ seatSession: "cx@r", status: "no-cost-method", note: "no cost reported by the inspected method (Codex token_count events carry tokens only)", tokens: { input: 5000, output: 400 } });
    expect(codex).toContain("tokens in 5000 / out 400");
    expect(codex).not.toContain("$");
  });
});

describe("rig usage cost: a tiny estimate never reads as zero (OPR.0.7.0.2)", () => {
  it("prints <$0.01 below half a cent, rounds normally above, and keeps an exact reported zero", async () => {
    const { formatUsd, costLine } = await import("../src/commands/usage.js");
    expect(formatUsd(0.0004)).toBe("<$0.01");
    expect(formatUsd(0.0049)).toBe("<$0.01");
    expect(formatUsd(0.005)).toBe("$0.01");
    expect(formatUsd(1.234)).toBe("$1.23");
    expect(formatUsd(0)).toBe("$0.00");
    const line = costLine({ seatSession: "dev@r", status: "reported", costUsd: 0.0003, resets: 0, stale: false, ageSeconds: 5,
      window: { nativeSessionId: "s1", since: "2026-10-13T10:00:00.000Z", asOf: "2026-10-13T10:00:05.000Z" }, tokens: { input: 1, output: 1 } });
    expect(line).toContain("<$0.01 client-side estimate");
    expect(line).not.toContain("$0.00");
  });
});

describe("rig usage cost: Pi seats (OPR.0.7.0.2)", () => {
  it("names the model-priced estimate, its session and what isn't in it", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const line = costLine({ seatSession: "devpi@r", runtime: "pi", status: "reported", costUsd: 0.0675,
      window: { piSessionId: "fork-1", since: "2026-10-13T16:00:09.000Z", asOf: "2026-10-13T16:00:10.000Z" },
      entries: { own: 2, ownWithoutCost: 1, errorOrAborted: 2, inherited: { count: 5, costUsd: 0.0175 }, unknownOrigin: { count: 0, costUsd: null } },
      tokens: { input: 200, output: 40 } });
    expect(line).toContain("$0.07 model-priced estimate (Pi persisted entries, 2 own entries) for Pi session fork-1");
    expect(line).toContain("1 entry without a cost");
    expect(line).toContain("2 error/aborted turns included");
    expect(line).toContain("5 inherited from the fork, not counted ($0.02)");
    const absent = costLine({ seatSession: "devpi@r", runtime: "pi", status: "absent", reason: "Pi recorded no cost on this session's own entries",
      window: { piSessionId: "s" }, entries: { own: 1, ownWithoutCost: 1 }, tokens: { input: 1, output: 1 } });
    expect(absent).toContain("cost: not reported (Pi recorded no cost on this session's own entries)");
    expect(absent).not.toContain("$0.00");
  });
});

describe("rig usage cost: OpenRouter charge beside the Pi estimate (OPR.0.7.0.2 K4)", () => {
  const seat = (providerCharge: Record<string, unknown>) => ({ seatSession: "devpi@r", runtime: "pi", status: "reported", costUsd: 0.18,
    window: { piSessionId: "s1" }, entries: { own: 4 }, tokens: { input: 1, output: 1 }, providerCharge });
  it("names the provider charge, its coverage and account context, apart from the estimate", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const line = costLine(seat({ status: "partial", costUsd: 0.042, estimateForChargedUsd: 0.03,
      requests: { covered: 3, charged: 2, pending: 0, unavailable: { count: 1, reasons: { "not available after 5 lookups (last: HTTP 404)": 1 } }, notCovered: { count: 1 } },
      accountContext: { credentialSources: ["OPENROUTER_API_KEY (forwarded by OpenRig)"] } }));
    expect(line).toContain("$0.18 model-priced estimate");
    expect(line).toContain("OpenRouter charge $0.04 USD for 2 of 3 requests via OPENROUTER_API_KEY (forwarded by OpenRig), Pi estimate for them $0.03");
    expect(line).toContain("1 unavailable (not available after 5 lookups (last: HTTP 404)), 1 not covered (provider-reported, not added to the estimate)");
  });
  it("says unavailable or not looked up, never a $0 charge", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const unavailable = costLine(seat({ status: "unavailable", requests: { covered: 1, unavailable: { count: 1, reasons: { "HTTP 401": 1 } }, notCovered: { count: 0 } } }));
    expect(unavailable).toContain("OpenRouter charge unavailable (HTTP 401)");
    expect(unavailable).not.toContain("$0.00");
    expect(costLine(seat({ status: "none", requests: { covered: 2, notCovered: { count: 0 } } }))).toContain("OpenRouter charge not looked up");
    expect(costLine(seat({ status: "not-applicable", requests: { covered: 0, notCovered: { count: 0 } } }))).not.toContain("OpenRouter");
  });
});
