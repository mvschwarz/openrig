import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { createProgram } from "../src/index.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";

// OPR.0.5.5.19 A7 — `rig parked [seat]` verb wiring. RED at base: no command answers
// "are we parked?" at all. The diagnosis itself is pinned daemon-side; these pins cover
// the verb, its JSON passthrough, and the unreachable-daemon honesty.

function stubParkedDaemon(payload: unknown): Promise<{ server: Server; url: string; urls: string[] }> {
  const urls: string[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url!, "http://x");
      urls.push(req.url!);
      if (!u.pathname.endsWith("/api/activity/parked")) { res.writeHead(404); res.end("{}"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, "127.0.0.1", () => {
      const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      allowFetchTarget(url);
      resolve({ server, url, urls });
    });
  });
}

const SEAT_DIAG = {
  seatNodeId: "node-1",
  sessionName: "dev50-qa@v-openrig-build",
  parked: true,
  reason: "idle-at-prompt with 1 open obligation(s) — a turn ended without a handoff",
  activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null }, decidedBy: "window-sampling", confidence: "oracle" },
  obligations: {
    scope: "destination=dev50-qa@v-openrig-build state=pending,in-progress,blocked limit=500",
    openCount: 1,
    heldCount: 1,
    unhealthyHeldCount: 1,
    complete: true,
    limit: 500,
    items: [{ qitemId: "qitem-1", state: "pending", summary: "review" }],
    held: [{ qitemId: "qitem-held", state: "blocked", summary: "waiting", wake: null }],
  },
  confidence: { activity: "high", obligations: "complete" },
};

describe("rig parked (S19 A7)", () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let prevUrl: string | undefined;
  beforeEach(() => {
    logSpy = vi.spyOn(console, "log");
    errSpy = vi.spyOn(console, "error");
    prevUrl = process.env.OPENRIG_URL;
    process.exitCode = undefined;
  });
  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    resetFetchAllowlist();
    if (prevUrl === undefined) delete process.env.OPENRIG_URL; else process.env.OPENRIG_URL = prevUrl;
    process.exitCode = undefined;
  });

  it("is wired via createProgram (at base NO command answers 'are we parked?')", () => {
    expect(createProgram().commands.find((c) => c.name() === "parked")).toBeDefined();
  });

  it("rig-level: renders the verdict and only the interesting seats", async () => {
    const { server, url } = await stubParkedDaemon({
      ok: true,
      rig: { parked: true, reason: "1 seat(s) parked: dev50-qa@v-openrig-build", seats: [SEAT_DIAG, { ...SEAT_DIAG, sessionName: "busy@rig", parked: false }] },
    });
    process.env.OPENRIG_URL = url;
    try {
      const p = createProgram();
      p.exitOverride();
      await p.parseAsync(["node", "rig", "parked"]);
      expect(process.exitCode).toBeUndefined();
      const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("rig: PARKED");
      expect(out).toContain("dev50-qa@v-openrig-build: PARKED");
      expect(out).toContain("qitem-1");
      expect(out).toContain("qitem-held");
      expect(out).toMatch(/watchdog id|timer|live blocker/i);
      expect(out).not.toContain("busy@rig:"); // not-parked seats stay quiet
    } finally {
      server.close();
    }
  });

  it("seat-level --json passes the full diagnosis through (both confidences visible)", async () => {
    const { server, url } = await stubParkedDaemon({ ok: true, seat: SEAT_DIAG });
    process.env.OPENRIG_URL = url;
    try {
      const p = createProgram();
      p.exitOverride();
      await p.parseAsync(["node", "rig", "parked", "node-1", "--json"]);
      const out = JSON.parse(logSpy.mock.calls.at(-1)![0] as string) as { seat: typeof SEAT_DIAG };
      expect(out.seat.confidence).toEqual({ activity: "high", obligations: "complete" });
      expect(out.seat.obligations.scope).toContain("destination=");
    } finally {
      server.close();
    }
  });

  it("shows a held item's blocker alongside its timer", async () => {
    const seat = { ...SEAT_DIAG, obligations: { ...SEAT_DIAG.obligations,
      held: [{ qitemId: "qitem-held", state: "blocked", summary: "waiting", blockedOn: "qitem-dependency",
        healthy: true, wake: { kind: "timer", ref: "timer-1", live: true } }] } };
    const { server, url } = await stubParkedDaemon({ ok: true, seat });
    process.env.OPENRIG_URL = url;
    try {
      const p = createProgram();
      p.exitOverride();
      await p.parseAsync(["node", "rig", "parked", "node-1"]);
      const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("HELD qitem-held — waiting [timer timer-1: live]");
      expect(out).toContain("blocked on: qitem-dependency");
    } finally {
      server.close();
    }
  });

  it("#1933: an event-only external: hold is shown with its blocker and last update, how it ends, and no remedy", async () => {
    const seat = {
      ...SEAT_DIAG, parked: false, reason: "stopped with 1 HELD row(s), all healthy: 0 with a live wake, 1 waiting on an external event (shown, not reminded) — not parked",
      obligations: { ...SEAT_DIAG.obligations, openCount: 0, unhealthyHeldCount: 0, items: [],
        held: [{ qitemId: "qitem-held", state: "blocked", summary: "waiting", wake: null, healthy: true, eventOnly: true,
          blockedOn: "external:release-window", updatedAt: "2026-11-22T09:00:00.000Z" }] },
    };
    const { server, url } = await stubParkedDaemon({ ok: true, seat });
    process.env.OPENRIG_URL = url;
    try {
      const p = createProgram();
      p.exitOverride();
      await p.parseAsync(["node", "rig", "parked", "node-1"]);
      const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("HELD qitem-held — waiting [event-only on external:release-window: shown, not reminded; last updated 2026-11-22T09:00:00.000Z]");
      expect(out).toContain('rig queue resolve qitem-held --decision "<what happened>"');
      expect(out).not.toContain("Remedy:");
    } finally {
      server.close();
    }
  });

  it("#1933: rig-wide output still shows a seat whose only obligation is an event-only hold, read as not parked", async () => {
    const waiting = {
      ...SEAT_DIAG, sessionName: "waiting@rig", parked: false,
      reason: "stopped with 1 HELD row(s), all healthy: 0 with a live wake, 1 waiting on an external event (shown, not reminded) — not parked",
      obligations: { ...SEAT_DIAG.obligations, openCount: 0, unhealthyHeldCount: 0, items: [],
        held: [{ qitemId: "qitem-held", state: "blocked", summary: "waiting", wake: null, healthy: true, eventOnly: true,
          blockedOn: "external:release-window", updatedAt: "2026-11-22T09:00:00.000Z" }] },
    };
    const { server, url } = await stubParkedDaemon({
      ok: true,
      rig: { parked: false, reason: "no seat is parked", seats: [{ ...SEAT_DIAG, sessionName: "busy@rig", parked: false }, waiting] },
    });
    process.env.OPENRIG_URL = url;
    try {
      const p = createProgram();
      p.exitOverride();
      await p.parseAsync(["node", "rig", "parked"]);
      const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("waiting@rig: not parked");
      expect(out).toContain("HELD qitem-held — waiting [event-only on external:release-window: shown, not reminded; last updated 2026-11-22T09:00:00.000Z]");
      expect(out).toContain('rig queue resolve qitem-held --decision "<what happened>"');
      expect(out).not.toContain("busy@rig:"); // a not-parked seat with no event-only hold stays quiet
    } finally {
      server.close();
    }
  });

  it("Wave-O B2: the CLI carries the rig coordinate — --rig wins, else the shell's own seat identity", async () => {
    const { server, url, urls } = await stubParkedDaemon({ ok: true, rig: { parked: false, reason: "no seat is parked", seats: [], scope: { rig: "other-rig", resolvedFrom: "query-param" } } });
    process.env.OPENRIG_URL = url;
    const prevSession = process.env.OPENRIG_SESSION_NAME;
    process.env.OPENRIG_SESSION_NAME = "dev50-driver@v-openrig-build";
    try {
      const p1 = createProgram();
      p1.exitOverride();
      await p1.parseAsync(["node", "rig", "parked"]);
      expect(urls.at(-1)).toContain("rig=v-openrig-build"); // derived from the seat identity
      const p2 = createProgram();
      p2.exitOverride();
      await p2.parseAsync(["node", "rig", "parked", "--rig", "other-rig"]);
      expect(urls.at(-1)).toContain("rig=other-rig"); // explicit flag wins
      const out = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(out).toContain("scope: rig other-rig (from query-param)"); // AM-3 scope rendered
    } finally {
      if (prevSession === undefined) delete process.env.OPENRIG_SESSION_NAME; else process.env.OPENRIG_SESSION_NAME = prevSession;
      server.close();
    }
  });

  it("unreachable daemon refuses honestly — the diagnosis is live-derived, never cached", async () => {
    process.env.OPENRIG_URL = "http://127.0.0.1:9";
    const p = createProgram();
    p.exitOverride();
    try { await p.parseAsync(["node", "rig", "parked"]); } catch { /* exitCode path */ }
    expect(process.exitCode).toBe(1);
    const err = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(err).toMatch(/reachable daemon/i);
  });
});
