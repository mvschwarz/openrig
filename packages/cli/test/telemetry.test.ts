import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { telemetryRoutes } from "../../daemon/src/routes/telemetry.js";
import { eventsSchema } from "../../daemon/src/db/migrations/003_events.js";
import { telemetryCommand } from "../src/commands/telemetry.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
const databases: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0))
    db.close(); });
async function run(args: string[], respond: (path: string) => Promise<{
    status: number;
    data: unknown;
}>, running = true) {
    const paths: string[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const saved = process.exitCode;
    vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
    const deps = {
        lifecycleDeps: {
            readFile: (path: string) => running && path === STATE_FILE ? JSON.stringify({ pid: 123, port: 17433, db: "fixture.sqlite", startedAt: "2026-10-04T09:00:00Z" }) : null,
            exists: (path: string) => running && path === STATE_FILE, isProcessAlive: () => running,
            fetch: async () => {
                if (!running) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
                return { ok: true };
            },
        },
        clientFactory: () => ({ get: async (path: string) => { paths.push(path); return respond(path); } }),
    } as unknown as StatusDeps;
    process.exitCode = undefined;
    try {
        await new Command().addCommand(telemetryCommand(deps)).parseAsync(["node", "rig", "telemetry", ...args]);
        return { paths, logs, errors, exit: process.exitCode };
    }
    finally {
        process.exitCode = saved;
    }
}
const envelope = {
    schemaVersion: 1, stream: "events", source: { bootEpoch: "boot", sequenceSpaceId: null },
    rows: [{ seq: "9007199254740993" }],
    page: { scanned: 128, returned: 1, through: "9007199254741000", hasMore: true, nextCursor: "next-token", restartCursor: null },
    coverage: { status: "partial", historyCompleteness: "unknown", gaps: [{ code: "retained_sequence_gap" }], gapCount: 1 },
};
describe("rig telemetry", () => {
    it("reports a stopped daemon to JSON callers before requesting a page", async () => {
        const result = await run(["events", "--json"], async () => { throw new Error("unexpected request"); }, false);
        expect(result.paths).toEqual([]);
        expect(result.exit).toBe(1);
        expect(JSON.parse(result.logs.join(""))).toMatchObject({ ok: false, error: { code: "daemon_not_running", outcome: "not_delivered" } });
    });
    it("passes filters and cursor to one read and preserves the complete JSON envelope", async () => {
        const result = await run(["events", "--cursor", "cursor-token", "--limit", "17", "--node", "node-a", "--rig", "rig-a", "--json"], async () => ({ status: 200, data: envelope }));
        expect(result.paths).toHaveLength(1);
        const url = new URL(result.paths[0]!, "http://fixture");
        expect(url.pathname).toBe("/api/telemetry/v1/events");
        expect(Object.fromEntries(url.searchParams)).toEqual({ cursor: "cursor-token", limit: "17", nodeId: "node-a", rigId: "rig-a" });
        expect(JSON.parse(result.logs.join("\n"))).toEqual(envelope);
        expect(result.exit).toBeUndefined();
    });
    it("prints gaps and continuation explicitly, without draining another page", async () => {
        const result = await run(["events", "--start", "retained"], async () => ({ status: 200, data: envelope }));
        expect(result.paths).toHaveLength(1);
        expect(result.logs.join("\n")).toContain("Gap: retained_sequence_gap");
        expect(result.logs.join("\n")).toContain("Next cursor: next-token");
        expect(result.logs.join("\n")).toContain("this command read one page");
    });
    it("maps transition and tenure grammar without importing private database state", async () => {
        const transitions = await run(["transitions", "--start", "retained", "--qitem", "q-a", "--json"], async () => ({ status: 200, data: envelope }));
        expect(transitions.paths).toEqual(["/api/telemetry/v1/queue-transitions?start=retained&qitemId=q-a"]);
        const tenures = await run(["tenures", "node/a", "--limit", "32", "--json"], async () => ({ status: 200, data: envelope }));
        expect(tenures.paths).toEqual(["/api/telemetry/v1/nodes/node%2Fa/tenures?limit=32"]);
    });
    it.each([400, 503])("retains the HTTP %i error and nonzero exit", async (status) => {
        const body = { code: "telemetry_read_unavailable", error: "Unavailable" };
        const result = await run(["events", "--json"], async () => ({ status, data: body }));
        expect(result.exit).toBe(status === 400 ? 1 : 2);
        expect(JSON.parse(result.logs.join("\n"))).toEqual(body);
    });
    it("feeds actual Commander arguments through actual Hono/SQLite with the same bounded response", async () => {
        const db = new Database(":memory:");
        databases.push(db);
        db.exec(eventsSchema.sql);
        const insert = db.prepare("INSERT INTO events(node_id,type,payload) VALUES ('node-a','node.started','private')");
        db.transaction(() => { for (let i = 0; i < 5; i++)
            insert.run(); })();
        const app = new Hono().route("/api/telemetry", telemetryRoutes({ db: () => db, source: { hostId: "fixture", bootEpoch: "boot" } }));
        const result = await run(["events", "--start", "retained", "--limit", "2", "--node", "unmatched", "--json"], async (path) => {
            const response = await app.request(path);
            return { status: response.status, data: await response.json() };
        });
        expect(result.paths).toHaveLength(1);
        const body = JSON.parse(result.logs.join("\n"));
        expect(body.rows).toEqual([]);
        expect(body.page).toMatchObject({ scanned: 2, filtered: 2, lastScanned: "2", through: "5", hasMore: true });
        expect(body.coverage.historyCompleteness).toBe("unknown");
    });
});

describe("rig telemetry overhead: the human reading says when a seat was read only in part", () => {
  it("names unreadable records and unread old sessions beside the number, and counts them on the coverage line", async () => {
    const { overheadLines } = await import("../src/commands/telemetry.js");
    const shares = { total: 1, P: 0.6, C: 0.3, O: 0.1, H: 0, overhead: 0.4 };
    const lines = overheadLines({
      rig: { name: "demo" }, window: { since: "2026-12-24T10:00:00.000Z", until: null }, observedAt: "2026-12-24T11:00:00.000Z",
      team: { shares, seatsMeasured: 2, seatsRough: 0, tally: { calls: { P: 6, C: 3, O: 1, H: 0 } } },
      seats: [
        { logicalId: "lead", runtime: "claude-code", status: "measured", reason: null, rough: false, shares, tally: { calls: { P: 3, C: 1, O: 1, H: 0 } }, transcripts: { read: 1, unreadable: 2 } },
        { logicalId: "impl", runtime: "claude-code", status: "measured", reason: null, rough: false, shares, tally: { calls: { P: 3, C: 2, O: 0, H: 0 } }, transcripts: { read: 3, unreadable: 0, truncated: true } },
        { logicalId: "qa", runtime: "claude-code", status: "measured", reason: null, rough: false, shares, tally: { calls: { P: 1, C: 0, O: 0, H: 0 } }, transcripts: { read: 1, unreadable: 0 } },
        { logicalId: "ops", runtime: "claude-code", status: "measured", reason: "no_cost_recorded", rough: false, shares: null, tally: { calls: { P: 2, C: 0, O: 0, H: 0 } }, transcripts: { read: 1, unreadable: 0 } },
      ],
      coverage: { seats: 3, measured: 3, noCalls: 0, unknown: 0 },
    });
    expect(lines.find((l) => l.includes("lead:"))).toMatch(/partial \(2 unreadable\)$/);
    expect(lines.find((l) => l.includes("impl:"))).toMatch(/partial \(oldest sessions not read\)$/);
    expect(lines.find((l) => l.includes("qa:"))).not.toMatch(/partial/);
    expect(lines.find((l) => l.includes("ops:"))).toBe("  ops: 2 calls, no cost recorded");
    expect(lines.find((l) => l.startsWith("coverage:"))).toMatch(/; 2 read in part$/);
    expect(lines.at(-1)).toMatch(/add --json$/);
  });
  it("a pi seat reads like any measured seat: no rough flag, that is Codex's", async () => {
    const { overheadLines } = await import("../src/commands/telemetry.js");
    const shares = { total: 1, P: 0.3, C: 0.5, O: 0.2, H: 0, overhead: 0.7 };
    const lines = overheadLines({
      rig: { name: "coordination" }, window: { since: "2026-12-13T22:10:42.000Z", until: null }, observedAt: "2026-12-24T11:00:00.000Z",
      team: { shares, seatsMeasured: 1, seatsRough: 0, tally: { calls: { P: 1, C: 2, O: 1, H: 0 } } },
      seats: [{ logicalId: "core.supervisor", runtime: "pi", status: "measured", reason: null, rough: false, shares,
        tally: { calls: { P: 1, C: 2, O: 1, H: 0 } }, transcripts: { read: 1, unreadable: 0 } }],
      coverage: { seats: 1, measured: 1, noCalls: 0, unknown: 0 },
    });
    expect(lines.find((l) => l.includes("core.supervisor:"))).toBe("  core.supervisor: 70% (C 50%, O 20%, P 30%, H 0%) 4 calls");
    expect(lines[1]).toContain("1 seat(s)");
    expect(lines.join("\n")).not.toContain("rough");
  });
  it("a team whose counted calls carry no cost says how many calls, not that there were none", async () => {
    const { overheadLines } = await import("../src/commands/telemetry.js");
    const base = { rig: { name: "demo" }, window: { since: "2026-12-24T10:00:00.000Z", until: null }, observedAt: "2026-12-24T11:00:00.000Z" };
    const seat = { logicalId: "ops", runtime: "claude-code", status: "measured", reason: "no_cost_recorded", rough: false, shares: null,
      tally: { calls: { P: 2, C: 1, O: 0, H: 0 } }, transcripts: { read: 1, unreadable: 0 } };
    const noCost = overheadLines({ ...base, team: { shares: null, seatsMeasured: 1, seatsRough: 0, tally: { calls: { P: 2, C: 1, O: 0, H: 0 } } },
      seats: [seat], coverage: { seats: 1, measured: 1, noCalls: 0, unknown: 0 } });
    expect(noCost[1]).toBe("team: 3 calls over 1 seat(s), no cost recorded, so no share to give");
    const none = overheadLines({ ...base, team: { shares: null, seatsMeasured: 0, seatsRough: 0, tally: { calls: { P: 0, C: 0, O: 0, H: 0 } } },
      seats: [], coverage: { seats: 0, measured: 0, noCalls: 0, unknown: 0 } });
    expect(none[1]).toBe("team: not measurable yet (no model calls read in this window)");
  });
});
