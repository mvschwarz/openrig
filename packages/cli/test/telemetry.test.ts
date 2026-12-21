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
    it("orders cross-seat events by time and exposes both scan and result truncation without reading payloads", async () => {
        const db = new Database(":memory:");
        databases.push(db);
        db.exec(eventsSchema.sql);
        const insert = db.prepare("INSERT INTO events(rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, 'private command', ?)");
        db.transaction(() => {
            for (let i = 0; i < 2048; i++)
                insert.run("rig-a", "seat-a", "unrelated.event", "2026-10-04 09:00:00");
            insert.run("rig-b", "seat-a", "node.startup_failed", "2026-10-04 10:00:01");
            insert.run("rig-a", null, "restore.started", "2026-10-04 09:59:57");
            insert.run("rig-a", "", "restore.completed", "2026-10-04 09:59:58");
            insert.run("rig-a", "x".repeat(257), "node.launched", "2026-10-04 09:59:59");
            insert.run("rig-a", "seat-b", "seat.keep_alive.recovered", "2026-10-04 10:00:02");
            insert.run("rig-a", "seat-a", "node.startup_failed", "2026-10-04 10:00:01");
            insert.run("rig-a", "seat-b", "seat.keep_alive.attempted", "2026-10-04 10:00:00");
            insert.run("rig-a", "seat-b", "node.startup_failed", "unknown");
        })();
        const app = new Hono().route("/api/telemetry", telemetryRoutes({ db: () => db, source: { hostId: "fixture", bootEpoch: "boot" } }));
        const respond = async (path: string) => {
            const response = await app.request(path);
            return { status: response.status, data: await response.json() };
        };
        const result = await run(["timeline", "rig-a", "--since", "2026-10-04T11:00:00+01:00", "--limit", "2", "--json"], respond);
        const output = result.logs.join("\n");
        expect(output).not.toContain("private command");
        expect(JSON.parse(output)).toMatchObject({
            source: { stream: "events", hostId: "fixture", bootEpoch: "boot" },
            rows: [
                { nodeId: "seat-a", type: "node.startup_failed", createdAt: "2026-10-04T10:00:01.000Z" },
                { nodeId: "seat-b", type: "seat.keep_alive.recovered", createdAt: "2026-10-04T10:00:02.000Z" },
            ],
            coverage: { scanned: 2048, scanTruncated: true, resultTruncated: true, undated: 1, nodeIdentityUnavailable: 3 },
        });
        const seat = await run(["timeline", "rig-a", "--node", "seat-b", "--until", "2026-10-04T10:00:00Z"], respond);
        expect(seat.logs.join("\n")).toContain('"seat-b"  seat.keep_alive.attempted');
        expect(seat.logs.join("\n")).not.toContain("seat.keep_alive.recovered");
        expect(seat.logs.join("\n")).toContain("Source scan truncated");
        expect(seat.logs.join("\n")).toContain("Events without usable node identities in the scan: 3");
        const invalid = await run(["timeline", "rig-a", "--since", "2026-10-04T10:00:00", "--json"], respond);
        expect(invalid.exit).toBe(1);
        expect(JSON.parse(invalid.logs.join("\n"))).toMatchObject({ code: "telemetry_invalid_request" });
        const impossible = await run(["timeline", "rig-a", "--since", "2026-02-30T00:00:00Z", "--json"], respond);
        expect(impossible.exit).toBe(1);
        const wide = await run(["timeline", "rig-a", "--since", "2024-02-29T00:00:00Z",
            "--until", "9999-12-31T23:59:59-01:00", "--json"], respond);
        const rows = JSON.parse(wide.logs.join("\n")).rows;
        expect(rows).toHaveLength(6);
        expect(rows.slice(0, 3)).toMatchObject([
            { nodeId: null, type: "restore.started" },
            { nodeId: null, type: "restore.completed" },
            { nodeId: null, type: "node.launched" },
        ]);
    });
});
