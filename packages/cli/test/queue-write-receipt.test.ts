import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { DaemonConnectionError } from "../src/client.js";
import { createProgram } from "../src/index.js";
import { compactOutputEnabled } from "../src/queue-receipt.js";
import { ConfigStore } from "../src/config-store.js";

/**
 * Slice 15 (OPR.0.7.0.15) P1 — queue writes print a short receipt when the
 * `output.compact` switch is on. Switch off, `--full`, and every error response
 * print today's output byte for byte.
 */

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

type Row = Record<string, unknown>;
const BODY = "Do the thing.\n".repeat(40) + "é";

/** The daemon's write response, shaped as `rowToItem` returns it. */
function row(over: Row = {}, waiting: Row = {}): Row {
  const id = (over.qitemId as string | undefined) ?? "qitem-20261010180000-aaaa";
  const state = (over.state as string | undefined) ?? "pending";
  return {
    pickup: { state: "unclaimed" },
    waiting: {
      obligation: id, owner: "worker@r", state, actionableSince: "2026-10-10T18:00:00.000Z", blocker: null,
      lastMeaningfulChange: { id: 7, at: "2026-10-10T18:00:00.000Z" },
      liveness: { subject: "worker@r", activity: "idle", needsInput: { count: 0, reason: null }, confidence: "oracle" },
      nextBackstop: { owner: "lead@r", mechanism: "queue-stuck-sweep:unclaimed", dueAt: "2026-10-10T19:00:00.000Z", intervalSeconds: 300 },
      deadlineAt: null,
      ...waiting,
    },
    qitemId: id, tsCreated: "2026-10-10T18:00:00.000Z", tsUpdated: "2026-10-10T18:00:00.000Z",
    sourceSession: "lead@r", destinationSession: "worker@r", state, priority: "routine", tier: null,
    tags: ["mission:m"], blockedOn: null, handedOffTo: null, handedOffFrom: null, expiresAt: null, chainOfRecord: null,
    body: BODY, summary: "Ship the receipt", evidenceRef: null, humanIntent: null, humanDetail: null, replyTo: null,
    humanQuestions: null, humanAnswers: null, closureReason: null, closureTarget: null, closureRequiredAt: null,
    claimedAt: null, lastNudgeAttempt: null, lastNudgeResult: null, lastHeartbeat: null, resolution: null, targetRepo: null,
    ...over,
  };
}

let requestPaths: string[] = [];

type RouteEntry = { status: number; data: unknown } | Error;

function makeDeps(routes: Record<string, RouteEntry | RouteEntry[]>): QueueDeps {
  let lastCreate: Record<string, unknown> | undefined;
  const transitions: Array<{ transitionId: number; transitionNote: string | null; actorSession: string }> =
    [{ transitionId: 1, transitionNote: null, actorSession: "stub@rig" }];
  const pick = (key: string, fallback: { status: number; data: unknown }): RouteEntry => {
    const r = routes[key];
    return (Array.isArray(r) ? r.shift() : r) ?? fallback;
  };
  return {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: () => ({
      // The sender this stub stamps; the transitions it records carry it as their actor, as the daemon does.
      senderIdentity: async () => ({ session: "stub@rig", originUnknown: false }),
      get: vi.fn(async (p: string) => {
        requestPaths.push(p);
        const explicit = routes[`GET ${p}`];
        if (explicit) {
          const entry = Array.isArray(explicit) ? explicit.shift() : explicit;
          if (entry instanceof Error) throw entry;
          if (entry) return entry;
        }
        if (p.endsWith("/transitions")) return { status: 200, data: transitions };
        // #3269: a current daemon answers the by-sender read with this sender's row: the row this stub holds under the
        // id, with the create fields it received (a daemon stores them unchanged), or the route's own 404.
        // A daemon reports its host id unless a test says otherwise.
        if (p === "/healthz") return { status: 200, data: { selfHostId: "h1" } };
        const bySender = /^\/api\/queue\/by-sender\/([^?]+)\?/.exec(p);
        if (bySender) {
          const held = routes[`GET /api/queue/${bySender[1]}`];
          const row = Array.isArray(held) ? held[0] : held;
          if (!row || row instanceof Error || row.status !== 200) return { status: 404, data: { error: "qitem_not_found", rowUnderId: "none" } };
          const stored = Object.fromEntries(["summary", "priority", "tier", "humanIntent", "humanAlert", "humanDetail", "humanQuestions", "evidenceRef", "targetRepo"].flatMap((k) => lastCreate && lastCreate[k] !== undefined ? [[k, lastCreate[k]]] : []));
          // #4345 item 10: a current daemon says which side it read back.
          const sideApplied = new URLSearchParams(p.split("?")[1]).get("side");
          return { status: 200, data: { ...(row.data as Record<string, unknown>), ...stored, senderQitemId: decodeURIComponent(bySender[1]!), sideApplied } };
        }
        const update = routes[`POST ${p}/update`];
        if (update) {
          const response = Array.isArray(update) ? update[0] : update;
          return { status: 200, data: response && !(response instanceof Error) ? response.data : {} };
        }
        return { status: 200, data: {} };
      }),
      post: vi.fn(async (p: string, body: unknown) => {
        if (p === "/api/queue/create") lastCreate = body as Record<string, unknown>;
        const response = pick(`POST ${p}`, { status: 500, data: { error: "unrouted" } });
        if (response instanceof Error) throw response;
        const transitionNote = body && typeof body === "object" ? (body as { transitionNote?: unknown }).transitionNote : undefined;
        if (response.status < 400 && typeof transitionNote === "string") {
          transitions.push({ transitionId: transitions.length + 1, transitionNote, actorSession: "stub@rig" });
        }
        return response;
      }),
    }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
  };
}

let logs: string[];
let errors: string[];
let stderr: string[];

async function run(argv: string[], routes: Parameters<typeof makeDeps>[0]): Promise<string> {
  const program = createProgram({ queueDeps: makeDeps(routes) });
  program.exitOverride();
  await program.parseAsync(["node", "rig", "queue", ...argv]);
  return logs.join("\n");
}

const today = (body: unknown, json: boolean) => (json ? JSON.stringify(body) : JSON.stringify(body, null, 2));

/** Every write verb with a response that verb's route returns. */
const VERBS: Array<{ verb: string; argv: string[]; route: string; data: unknown; status: number }> = [
  { verb: "create", argv: ["create", "--destination", "worker@r", "--body", BODY, "--summary", "s", "--id", "qitem-20261010180000-aaaa"],
    route: "POST /api/queue/create", data: row(), status: 201 },
  { verb: "claim", argv: ["claim", "qitem-20261010180000-aaaa"], route: "POST /api/queue/qitem-20261010180000-aaaa/claim",
    data: row({ state: "in-progress", claimedAt: "2026-10-10T18:01:00.000Z", lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-10T18:00:01.000Z" }), status: 200 },
  { verb: "unclaim", argv: ["unclaim", "qitem-20261010180000-aaaa"], route: "POST /api/queue/qitem-20261010180000-aaaa/unclaim", data: row(), status: 200 },
  { verb: "update", argv: ["update", "qitem-20261010180000-aaaa", "--note", "n"], route: "POST /api/queue/qitem-20261010180000-aaaa/update",
    data: row({ state: "in-progress" }), status: 200 },
  { verb: "block", argv: ["block", "qitem-20261010180000-aaaa", "--on", "external:ci", "--wake-after", "15m"],
    route: "POST /api/queue/qitem-20261010180000-aaaa/update",
    data: row({ state: "blocked", blockedOn: "external:ci" }, { blocker: { ref: "external:ci", owner: null, state: null },
      nextBackstop: { owner: "worker@r", mechanism: "watchdog:job-1", intervalSeconds: 900, dueAt: "2026-10-10T18:15:00.000Z" } }), status: 200 },
  { verb: "handoff", argv: ["handoff", "qitem-20261010180000-aaaa", "--to", "next@r", "--summary", "s"],
    route: "POST /api/queue/qitem-20261010180000-aaaa/handoff",
    data: { closed: row({ state: "handed-off", handedOffTo: "next@r", closureReason: "handed_off_to", closureTarget: "next@r" }, { nextBackstop: { owner: "worker@r", mechanism: "none (terminal obligation)", dueAt: null, intervalSeconds: null } }),
      created: row({ qitemId: "qitem-20261010180100-bbbb", destinationSession: "next@r", sourceSession: "worker@r", handedOffFrom: "qitem-20261010180000-aaaa" }) }, status: 201 },
  { verb: "handoff-and-complete", argv: ["handoff-and-complete", "qitem-20261010180000-aaaa", "--to", "next@r", "--summary", "s"],
    route: "POST /api/queue/qitem-20261010180000-aaaa/handoff-and-complete",
    data: { closed: row({ state: "done", closureReason: "handed_off_to", closureTarget: "next@r" }),
      created: row({ qitemId: "qitem-20261010180100-cccc", destinationSession: "next@r" }) }, status: 201 },
];

describe("queue write receipt (output.compact)", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@r");
    requestPaths = [];
    logs = []; errors = []; stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => { stderr.push(String(s)); return true; }) as typeof process.stderr.write);
    process.exitCode = undefined;
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

  describe("unchanged unless the switch is on", () => {
    for (const v of VERBS) {
      for (const json of [false, true]) {
        it(`${v.verb}${json ? " --json" : ""}: switch off prints today's output, and so does --full`, async () => {
          const argv = [...v.argv, ...(json ? ["--json"] : [])];
          expect(await run(argv, { [v.route]: { status: v.status, data: v.data } })).toBe(today(v.data, json));
          logs = [];
          expect(await run([...argv, "--full"], { [v.route]: { status: v.status, data: v.data } })).toBe(today(v.data, json));
        });
        it(`${v.verb}${json ? " --json" : ""}: switch on with --full prints today's output byte for byte`, async () => {
          vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
          expect(await run([...v.argv, ...(json ? ["--json"] : []), "--full"], { [v.route]: { status: v.status, data: v.data } }))
            .toBe(today(v.data, json));
        });
      }
    }
  });

  describe("switch on: the receipt", () => {
    beforeEach(() => { vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1"); });

    it("describes the stored expiry date as informational in create help and the receipt", async () => {
      const program = createProgram({ queueDeps: makeDeps({}) });
      const create = program.commands.find((command) => command.name() === "queue")?.commands
        .find((command) => command.name() === "create");
      let help = "";
      create?.configureOutput({ writeOut: (chunk) => { help += chunk; } });
      create?.outputHelp();

      const expiresAt = "2026-10-10T19:00:00+01:00";
      const plain = await run(
        ["create", "--destination", "worker@r", "--body", BODY, "--summary", "s",
          "--id", "qitem-20261010180000-aaaa", "--expires-at", expiresAt],
        { "POST /api/queue/create": { status: 201, data: row({ expiresAt }) } },
      );

      expect(help).toMatch(/--expires-at <iso>\s+Informational ISO timestamp/);
      expect(plain).toContain(`expiry date (informational) ${expiresAt}`);
      for (const output of [help, plain]) {
        expect(output).toContain("rig queue block <qitemId> --on <blocker> --wake-after <duration> --continuation <text>");
      }
    });

    for (const v of VERBS) {
      it(`${v.verb}: shows identity, state, owner, tsCreated and body size, never the body, and names the full read`, async () => {
        const plain = await run(v.argv, { [v.route]: { status: v.status, data: v.data } });
        logs = [];
        const json = JSON.parse(await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } })) as Row;
        const rows = (v.data as Row).closed ? [(v.data as Row).closed as Row, (v.data as Row).created as Row] : [v.data as Row];
        for (const r of rows) {
          expect(plain).toContain(String(r.qitemId));
          expect(plain).toContain(` · ${String(r.state)} · owner ${String(r.destinationSession)}`);
          expect(plain).toContain(`created ${String(r.tsCreated)}`);
          expect(plain).toContain(`body ${Buffer.byteLength(BODY).toLocaleString("en-US")} bytes`);
          expect(plain).toContain(`rig queue show '${String(r.qitemId)}' --full --json`);
        }
        expect(plain).not.toContain("Do the thing.");
        expect(plain).toMatch(/receipt: (bodies|body) and \d+ other fields not shown \(output\.compact\)/);
        expect(plain.length).toBeLessThan(today(v.data, false).length);
        const jsonRows = rows.length === 2 ? [json.closed as Row, json.created as Row] : [json];
        jsonRows.forEach((jr, i) => {
          expect(jr).toMatchObject({ qitemId: rows[i]!.qitemId, state: rows[i]!.state, destinationSession: rows[i]!.destinationSession,
            tsCreated: rows[i]!.tsCreated, bodyBytes: Buffer.byteLength(BODY) });
          expect(jr).not.toHaveProperty("body");
        });
        const receipt = json.receipt as Row;
        expect(receipt.omitted).toEqual(expect.arrayContaining([rows.length === 2 ? "created.body" : "body"]));
        if (rows.length === 2) expect(receipt.fullCommands).toHaveLength(2);
        else expect(receipt.fullCommand).toBe(`rig queue show '${String(rows[0]!.qitemId)}' --full --json`);
      });
    }

    it("lists every response field it does not show, nested waiting fields included", async () => {
      const v = VERBS[0]!;
      const json = JSON.parse(await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } })) as Row;
      const shown = new Set(Object.keys(json));
      const omitted = (json.receipt as Row).omitted as string[];
      for (const k of Object.keys(v.data as Row)) {
        if (k === "waiting" || k === "lastNudgeResult" || k === "lastNudgeAttempt") continue; // projected / carried by wake
        expect(shown.has(k) || omitted.includes(k), k).toBe(true);
      }
      expect(omitted).toEqual(expect.arrayContaining(["chainOfRecord", "waiting.liveness", "waiting.lastMeaningfulChange"]));
      expect(omitted).not.toContain("tags");
    });

    for (const v of VERBS) {
      it(`${v.verb} --json: every kept field sits at today's key, path and type; additions are only bodyBytes, wake, host and receipt`, async () => {
        const json = JSON.parse(await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } })) as Row;
        const todays = JSON.parse(today(v.data, true)) as Row;
        const pairs: Array<[Row, Row]> = todays.closed ? [[json.closed as Row, todays.closed as Row], [json.created as Row, todays.created as Row]] : [[json, todays]];
        const ADDED = new Set(["bodyBytes", "wake", "host", "receipt"]);
        for (const [receipt, full] of pairs) {
          for (const [k, val] of Object.entries(receipt)) {
            if (ADDED.has(k)) continue;
            if (k === "waiting") {
              for (const [wk, wv] of Object.entries(val as Row)) expect(wv, `waiting.${wk}`).toEqual((full.waiting as Row)[wk]);
              continue;
            }
            expect(val, k).toEqual(full[k]);
          }
          // The fields jq filters rely on, present even when null or routine.
          for (const k of ["qitemId", "state", "destinationSession", "sourceSession", "tsCreated", "tsUpdated", "priority", "summary", "lastNudgeResult", "lastNudgeAttempt"]) {
            expect(receipt, k).toHaveProperty(k);
          }
          expect((receipt.pickup as Row).state).toBe((full.pickup as Row).state);
          expect((receipt.waiting as Row).nextBackstop).toEqual((full.waiting as Row).nextBackstop);
          expect((receipt.waiting as Row).blocker).toEqual((full.waiting as Row).blocker);
        }
      });
    }

    it("a parked write shows the blocker and its timer backstop", async () => {
      const v = VERBS.find((x) => x.verb === "block")!;
      const plain = await run(v.argv, { [v.route]: { status: v.status, data: v.data } });
      expect(plain).toContain("parked qitem-20261010180000-aaaa · blocked · owner worker@r");
      expect(plain).toContain("blocked on external:ci");
      expect(plain).toContain("backstop: watchdog:job-1 · due 2026-10-10T18:15:00.000Z · owner worker@r");
    });

    it("a parked write with no timer says so in the daemon's own words", async () => {
      const data = row({ state: "blocked", blockedOn: "external:ci" }, { blocker: { ref: "external:ci", owner: null, state: null },
        nextBackstop: { owner: "worker@r", mechanism: "UNVERIFIED: no timed backstop", dueAt: null, intervalSeconds: null } });
      const plain = await run(["block", "qitem-20261010180000-aaaa", "--on", "external:ci"], { "POST /api/queue/qitem-20261010180000-aaaa/update": { status: 200, data } });
      expect(plain).toContain("backstop: UNVERIFIED: no timed backstop · owner worker@r");
    });

    it("a park on another host's item shows what this daemon last read of it and whether the backstop is armed", async () => {
      const ref = "host:far/qitem-20261010170000-ffff";
      const remote = (over: Row) => ({ hostId: "far", qitemId: "qitem-20261010170000-ffff", lastObservedState: null, observedAt: null,
        checkedAt: "2026-10-10T18:00:00.000Z", nextCheckAt: "2026-10-10T18:05:00.000Z", ...over });
      const parked = (over: Row, armed: boolean, blocker: Row) => ({
        ...row({ state: "blocked", blockedOn: ref, ...over }, { blocker: { ref, owner: null, state: null, ...blocker },
          nextBackstop: { owner: "worker@r", mechanism: "periodic-reminder", dueAt: "2026-10-10T18:15:00.000Z", intervalSeconds: 900 } }),
        parkTimerRecorded: armed, backstopArmed: armed,
      });
      const route = "POST /api/queue/qitem-20261010180000-aaaa/update";
      const argv = ["block", "qitem-20261010180000-aaaa", "--on", ref, "--wake-after", "15m"];

      const unknown = await run(argv, { [route]: { status: 200, data: parked({}, true, { remote: remote({ status: "unknown", reason: "unreachable", state: null,
        lastObservedState: "in-progress", observedAt: "2026-10-10T17:59:00.000Z" }) }) } });
      expect(unknown).toContain(`blocked on ${ref}`);
      expect(unknown).toContain("remote: far/qitem-20261010170000-ffff · state unknown (unreachable; last seen in-progress at 2026-10-10T17:59:00.000Z)");
      expect(unknown).toContain("backstop: periodic-reminder · due 2026-10-10T18:15:00.000Z · owner worker@r · armed");

      logs = [];
      const unchecked = await run(argv, { [route]: { status: 200, data: parked({}, false, { remote: remote({ status: "unknown", reason: "unchecked", state: null, checkedAt: null }) }) } });
      expect(unchecked).toContain("remote: far/qitem-20261010170000-ffff · state unknown (unchecked)");
      expect(unchecked).toContain("owner worker@r · NOT armed");

      logs = [];
      const observedRow = parked({}, true, { owner: "peer@r", state: "in-progress", remote: remote({ status: "observed", state: "in-progress",
        lastObservedState: "in-progress", observedAt: "2026-10-10T18:00:00.000Z" }) });
      const observed = await run(argv, { [route]: { status: 200, data: observedRow } });
      expect(observed).toContain(`blocked on ${ref} (owner peer@r, state in-progress)`);
      expect(observed).toContain("remote: far/qitem-20261010170000-ffff · state in-progress (observed 2026-10-10T18:00:00.000Z)");

      logs = [];
      const json = JSON.parse(await run([...argv, "--json"], { [route]: { status: 200, data: observedRow } })) as Row;
      expect(json.backstopArmed).toBe(true);
      expect(((json.waiting as Row).blocker as Row).remote).toEqual((((observedRow as Row).waiting as Row).blocker as Row).remote);
      expect((json.receipt as Row).omitted).not.toContain("backstopArmed");
    });

    it("an update that parks on another host's item keeps the write's backstopArmed, which the stored row doesn't carry", async () => {
      const ref = "host:far/qitem-20261010170000-ffff";
      const parkedRow = row({ state: "blocked", blockedOn: ref }, { blocker: { ref, owner: null, state: null },
        nextBackstop: { owner: "worker@r", mechanism: "watchdog:job-1", intervalSeconds: 900, dueAt: "2026-10-10T18:15:00.000Z" } });
      const routes = () => ({
        "POST /api/queue/qitem-20261010180000-aaaa/update": { status: 200, data: { ...parkedRow, backstopArmed: true } },
        "GET /api/queue/qitem-20261010180000-aaaa": { status: 200, data: parkedRow },
      });
      const argv = ["update", "qitem-20261010180000-aaaa", "--state", "blocked", "--blocked-on", ref, "--wake-after", "15m"];
      expect(await run(argv, routes())).toContain("owner worker@r · armed");
      logs = [];
      expect((JSON.parse(await run([...argv, "--json"], routes())) as Row).backstopArmed).toBe(true);
    });

    it("a park with no backstopArmed in the response prints the backstop line as before", async () => {
      const v = VERBS.find((x) => x.verb === "block")!;
      const plain = await run(v.argv, { [v.route]: { status: v.status, data: v.data } });
      expect(plain).not.toMatch(/armed/);
      expect(plain).not.toContain("remote:");
    });

    it("a handoff shows the closed row's closure and the new row", async () => {
      const v = VERBS.find((x) => x.verb === "handoff")!;
      const plain = await run(v.argv, { [v.route]: { status: v.status, data: v.data } });
      expect(plain).toMatch(/^closed qitem-20261010180000-aaaa · handed-off · owner worker@r/m);
      expect(plain).toContain("closure: handed_off_to → next@r");
      expect(plain).toMatch(/^created qitem-20261010180100-bbbb · pending · owner next@r/m);
      expect(plain).toContain("rig queue show 'qitem-20261010180000-aaaa' --full --json · rig queue show 'qitem-20261010180100-bbbb' --full --json");
    });

    it("advisories, handoff advisories and warnings appear whole", async () => {
      const advisory = { code: "unmatched_destination_seat", destinationSession: "wrkr@r", availableDestinations: ["worker@r"], message: "No seat named wrkr@r; did you mean worker@r?" };
      const handoffAdvisory = { status: "unverified", target: "x@other", reason: "no-live-local-successor", message: "Successor custody for 'x@other' is unverified on this daemon." };
      const data = { ...row({ state: "done", closureReason: "handed_off_to", closureTarget: "x@other", handoffAdvisory }), advisories: [advisory] };
      const route = { "POST /api/queue/qitem-20261010180000-aaaa/update": { status: 200, data } };
      const argv = ["update", "qitem-20261010180000-aaaa", "--state", "done", "--closure-reason", "handed_off_to", "--closure-target", "x@other"];
      const plain = await run(argv, route);
      expect(plain).toContain(`advisory: ${advisory.message}`);
      expect(plain).toContain(`advisory: ${handoffAdvisory.message}`);
      logs = [];
      const json = JSON.parse(await run([...argv, "--json"], route)) as Row;
      expect(json.advisories).toEqual([advisory]);
      expect(json.handoffAdvisory).toEqual(handoffAdvisory);
    });

    it("tags sit at today's key, path and type on every verb, and print in plain form", async () => {
      for (const v of VERBS) {
        logs = [];
        const json = JSON.parse(await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } })) as Row;
        const rows = json.closed ? [json.closed as Row, json.created as Row] : [json];
        for (const r of rows) expect(r.tags, v.verb).toEqual(["mission:m"]);
        logs = [];
        expect(await run(v.argv, { [v.route]: { status: v.status, data: v.data } }), v.verb).toContain("  tags: mission:m");
      }
      logs = [];
      const untagged = JSON.parse(await run(["claim", "qitem-x", "--json"], { "POST /api/queue/qitem-x/claim": { status: 200, data: row({ qitemId: "qitem-x", tags: null }) } })) as Row;
      expect(untagged).toHaveProperty("tags", null);
    });

    it("each write's --full help says the receipt's waiting keeps only blocker and nextBackstop", () => {
      const queue = createProgram({ queueDeps: makeDeps({}) }).commands.find((c) => c.name() === "queue")!;
      for (const v of VERBS) {
        const full = queue.commands.find((c) => c.name() === v.verb)!.options.find((o) => o.long === "--full")!;
        expect(full.description, v.verb).toContain("the receipt's waiting keeps only blocker and nextBackstop");
      }
    });

    it("an unrecognized response shape prints whole rather than guess", async () => {
      const data = { surprise: true };
      expect(await run(["claim", "qitem-x"], { "POST /api/queue/qitem-x/claim": { status: 200, data } })).toBe(today(data, false));
    });
  });

  describe("switch on: failed and indeterminate writes read exactly as today", () => {
    beforeEach(() => { vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1"); });

    it("a refusal prints whole with exit 1", async () => {
      const data = { error: "unknown_target_repo", message: "target_repo \"x\" does not match any repo in rig r's workspace; check rig whoami --full --json | jq .workspace.repos to see declared repos", rigName: "r", knownRepos: ["a"] };
      for (const json of [false, true]) {
        logs = []; process.exitCode = undefined;
        const out = await run(["create", "--destination", "worker@r", "--body", "b", "--summary", "s", "--target-repo", "x", ...(json ? ["--json"] : [])],
          { "POST /api/queue/create": { status: 400, data } });
        expect(out).toBe(today(data, json));
        expect(process.exitCode).toBe(1);
      }
    });

    it("an indeterminate cross-host create prints whole, warns on stderr and exits 2", async () => {
      const data = { error: "remote_queue_write_failed", hostId: "far", failureClass: "unreachable", outcome: "indeterminate", detail: "socket hang up" };
      const out = await run(["create", "--destination", "worker@r", "--host", "far", "--body", "b", "--summary", "s", "--id", "qitem-fixed", "--json"],
        { "POST /api/queue/create": { status: 502, data } });
      const printed = JSON.parse(out) as Row;
      expect(printed).toMatchObject({ ...data, qitemId: "qitem-fixed" });
      expect(printed.recovery).toEqual(expect.stringContaining("--id 'qitem-fixed'"));
      expect(errors.join("\n")).toContain("The write outcome is INDETERMINATE");
      expect(process.exitCode).toBe(2);
    });

    it("a missing row prints whole with the host hint", async () => {
      const out = await run(["claim", "qitem-gone"], {
        "POST /api/queue/qitem-gone/claim": { status: 404, data: { error: "qitem_not_found" } },
        "GET /healthz": { status: 200, data: { selfHostId: "h1" } },
      });
      expect(JSON.parse(out)).toMatchObject({ error: "qitem_not_found", hint: expect.stringContaining('daemon "h1"') });
      expect(process.exitCode).toBe(1);
    });
  });

  describe("switch on: wake evidence is only what the write proves", () => {
    beforeEach(() => { vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1"); });
    const create = async (extra: string[], data: Row) =>
      run(["create", "--destination", "worker@r", "--body", BODY, "--summary", "s", ...extra], { "POST /api/queue/create": { status: 201, data } });

    it("suppressed with --no-nudge", async () => {
      const out = await create(["--no-nudge"], row());
      expect(out).toContain("wake: --no-nudge: no wake was requested");
    });

    it("an unconfirmed park stays a request in the compact receipt", async () => {
      const id = "qitem-20261010180000-aaaa";
      const message = "An older receiving daemon may save this row as pending, where work can start early.";
      const data = row({
        qitemId: id,
        sourceSession: "stub@rig",
        state: "pending",
        parkReceipt: { confirmed: false, state: "pending", blockedOn: null, wakeKind: null, wakeAfterSeconds: null },
        parkWarning: { code: "qitem_park_not_confirmed", message },
      });
      const out = await create(["--id", id, "--wake-after", "15m"], data);
      expect(out).toContain("park: not confirmed");
      expect(out).toContain("wake: park request: no immediate terminal wake was requested; the returned row did not confirm the park");
      expect(out).toContain(`WARNING: ${message}`);

      logs = [];
      const json = JSON.parse(await create(["--id", id, "--wake-after", "15m", "--json"], data)) as Row;
      expect(json).toMatchObject({ qitemId: id });
      expect(json).not.toHaveProperty("persisted");
      expect(json).not.toHaveProperty("parkReceipt");
      expect((json.receipt as { omitted: string[] }).omitted).toContain("parkReceipt");
      expect(json.parkWarning).toMatchObject({ code: "qitem_park_not_confirmed" });
      expect(json.parkWarning.message).toBe(message);
      expect(json.wake).toMatchObject({
        evidence: "suppressed",
        detail: "park request: no immediate terminal wake was requested; the returned row did not confirm the park",
      });
    });

    it("explicit parkWarning: null on a direct blocked create confirms the park in compact output", async () => {
      const id = "qitem-20261010180000-aaaa";
      const data = row({
        qitemId: id,
        sourceSession: "stub@rig",
        state: "blocked",
        blockedOn: "external:release",
        parkWarning: null,
      });
      const out = await create(["--id", id, "--blocked-on", "external:release", "--wake-after", "15m"], data);
      expect(out).toContain("  park: confirmed");
      expect(out).not.toContain("park: not confirmed");
      expect(out).toContain("wake: parked create: no immediate terminal wake was requested; the returned row confirms the blocked state");

      logs = [];
      const json = JSON.parse(await create(["--id", id, "--blocked-on", "external:release", "--wake-after", "15m", "--json"], data)) as Row;
      expect(json.wake).toEqual({
        evidence: "suppressed",
        detail: "parked create: no immediate terminal wake was requested; the returned row confirms the blocked state",
      });
    });

    it.each(["blocked", "pending"] as const)(
      "an older daemon create response without parkWarning (%s) never claims park confirmation in compact output",
      async (state) => {
        const id = "qitem-20261010180000-aaaa";
        const data = row({
          qitemId: id,
          sourceSession: "stub@rig",
          state,
          ...(state === "blocked" ? { blockedOn: "external:release" } : {}),
        });
        const out = await create(["--id", id, "--blocked-on", "external:release", "--wake-after", "15m"], data);
        expect(out).toContain("  park: not confirmed");
        expect(out).not.toContain("park: confirmed");
        expect(out).toContain("wake: park request: no immediate terminal wake was requested; the returned row did not confirm the park");

        logs = [];
        const json = JSON.parse(await create(["--id", id, "--blocked-on", "external:release", "--wake-after", "15m", "--json"], data)) as Row;
        expect(json.wake).toEqual({
          evidence: "suppressed",
          detail: "park request: no immediate terminal wake was requested; the returned row did not confirm the park",
        });
      },
    );

    it.each<readonly [string, Row]>([
      ["without parkWarning", {}],
      ["even when GET payload carries parkWarning: null", { parkWarning: null }],
    ])(
      "a GET-recovered parked create (%s) never claims park confirmation in compact output",
      async (_label, extraRowFields) => {
        const id = "qitem-20261010180000-aaaa";
        const recoveredRow = row({
          qitemId: id,
          sourceSession: "stub@rig",
          state: "blocked",
          blockedOn: "external:release",
          ...extraRowFields,
        });
        const baseArgv = [
          "create", "--destination", "worker@r", "--body", BODY, "--summary", "s",
          "--id", id, "--blocked-on", "external:release", "--wake-after", "15m",
        ];

        const out = await run(baseArgv, {
          "POST /api/queue/create": new DaemonConnectionError("connection dropped", "ECONNRESET"),
          // #3269: the read-back names this daemon as the sender, so it reads its host id first.
          "GET /healthz": { status: 200, data: { selfHostId: "h1" } },
          [`GET /api/queue/${id}`]: { status: 200, data: recoveredRow },
        });
        expect(requestPaths.some((path) => path.startsWith(`/api/queue/by-sender/${id}?`))).toBe(true);
        expect(out).toContain("  park: not confirmed");
        expect(out).not.toContain("park: confirmed");
        expect(out).toContain("wake: park request: no immediate terminal wake was requested; the returned row did not confirm the park");

        logs = [];
        requestPaths = [];
        const json = JSON.parse(await run([...baseArgv, "--json"], {
          "POST /api/queue/create": new DaemonConnectionError("connection dropped", "ECONNRESET"),
          // #3269: the read-back names this daemon as the sender, so it reads its host id first.
          "GET /healthz": { status: 200, data: { selfHostId: "h1" } },
          [`GET /api/queue/${id}`]: { status: 200, data: recoveredRow },
        })) as Row;
        expect(requestPaths.some((path) => path.startsWith(`/api/queue/by-sender/${id}?`))).toBe(true);
        expect(json.wake).toEqual({
          evidence: "suppressed",
          detail: "park request: no immediate terminal wake was requested; the returned row did not confirm the park",
        });
      },
    );

    it.each<readonly [string, { status: number; data: unknown }]>([
      ["502 indeterminate forwarded response", { status: 502, data: { error: "remote_queue_write_failed", failureClass: "unreachable", outcome: "indeterminate", detail: "socket hang up" } }],
    ])(
      "a parked create recovered after %s never claims park confirmation in compact output",
      async (_label, postReply) => {
        const id = "qitem-20261010180000-aaaa";
        const recoveredRow = row({
          qitemId: id,
          sourceSession: "stub@rig",
          state: "blocked",
          blockedOn: "external:release",
        });
        const baseArgv = [
          "create", "--destination", "worker@r", "--body", BODY, "--summary", "s",
          "--id", id, "--blocked-on", "external:release", "--wake-after", "15m",
        ];

        const out = await run(baseArgv, {
          "POST /api/queue/create": postReply,
          [`GET /api/queue/${id}`]: { status: 200, data: recoveredRow },
        });
        expect(requestPaths.some((path) => path.startsWith(`/api/queue/by-sender/${id}?`))).toBe(true);
        expect(out).toContain("  park: not confirmed");
        expect(out).not.toContain("park: confirmed");
        expect(out).toContain("wake: park request: no immediate terminal wake was requested; the returned row did not confirm the park");

        logs = [];
        requestPaths = [];
        const json = JSON.parse(await run([...baseArgv, "--json"], {
          "POST /api/queue/create": postReply,
          [`GET /api/queue/${id}`]: { status: 200, data: recoveredRow },
        })) as Row;
        expect(requestPaths.some((path) => path.startsWith(`/api/queue/by-sender/${id}?`))).toBe(true);
        expect(json).not.toHaveProperty("persisted");
        expect(json.wake).toEqual({
          evidence: "suppressed",
          detail: "park request: no immediate terminal wake was requested; the returned row did not confirm the park",
        });
      },
    );

    it("staging failed: the row saved, the wake did not", async () => {
      const out = await create([], row({ lastNudgeResult: "failed:wake not retained: outbox locked", lastNudgeAttempt: "2026-10-10T18:00:00.500Z" }));
      expect(out).toContain("wake: failed:wake not retained: outbox locked at 2026-10-10T18:00:00.500Z — the row saved but its wake was NOT staged");
    });

    it("an idempotent create that returned an existing row says no new wake, and its warning stays on stderr", async () => {
      const createWarning = { code: "qitem_body_not_saved", message: "qitem q already exists with a different body. The supplied body was not saved; the existing row is returned unchanged. No new work or delivery was created." };
      const out = await create(["--id", "qitem-20261010180000-aaaa"], { ...row({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-09T00:00:00.000Z" }), createWarning });
      expect(out).toContain("wake: an existing row was returned; this write started no new wake (the row's earlier wake result: verified at 2026-10-09T00:00:00.000Z)");
      expect(out).toContain(`WARNING: ${createWarning.message}`);
      expect(errors.join("\n")).toContain(`Warning: ${createWarning.message}`);
    });

    it.each(["verified", "delivered-ack-pending", "retained:typing_guard", "failed:tmux reports no session", "indeterminate:timeout"])(
      "no outbox: shows the daemon's recorded result %s as recorded", async (result) => {
        const out = await create([], row({ lastNudgeResult: result, lastNudgeAttempt: "2026-10-10T18:00:01.000Z" }));
        expect(out).toContain(`wake: ${result} at 2026-10-10T18:00:01.000Z — the daemon's recorded wake result`);
      });

    it("outbox path: a null result is one honest line, never 'scheduled'", async () => {
      const out = await create([], row());
      const wakeLines = out.split("\n").filter((l) => l.includes("wake:"));
      expect(wakeLines).toEqual(["  wake: no wake result recorded yet (delivery, if staged, follows the write)"]);
      expect(out.toLowerCase()).not.toMatch(/scheduled|delivered|failed/);
      logs = [];
      const json = JSON.parse(await create(["--json"], row())) as Row;
      expect(json.wake).toEqual({ evidence: "none-recorded", detail: "no wake result recorded yet (delivery, if staged, follows the write)" });
    });

    it("--id with a null result notes that an existing row starts no new wake", async () => {
      const out = await create(["--id", "qitem-20261010180000-aaaa"], row());
      expect(out).toContain("wake: no wake result recorded yet (delivery, if staged, follows the write); if --id named an existing row, it was returned with no new wake");
    });

    it("--verify keeps persisted and the whole delivery object", async () => {
      const id = "qitem-20261010180000-aaaa";
      const program = createProgram({ queueDeps: {
        ...makeDeps({
          "POST /api/queue/create": { status: 201, data: row() },
          [`GET /api/queue/${id}`]: { status: 200, data: { qitemId: id, deliveryOutcome: "posted" } },
        }),
        deliveryVerify: { timeoutMs: 50, intervalMs: 0, sleep: async () => {} },
      } });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "queue", "create", "--destination", "worker@r", "--body", "b", "--summary", "s", "--verify", "--json"]);
      const json = JSON.parse(logs.at(-1)!) as Row;
      expect(json).toMatchObject({ qitemId: id, persisted: true, delivery: { outcome: "posted", connectorAccepted: true, humanReadership: "unknown", nextAction: null } });
      expect(json).not.toHaveProperty("body");
    });

    it("--verify to an agent (terminal receipt and claim): off and --full print today's body, the receipt keeps delivery whole", async () => {
      const id = "qitem-20261010180000-aaaa";
      const claimedRow = row({ state: "in-progress", claimedAt: "2026-10-10T18:01:00.000Z", lastNudgeResult: "claimed", pickup: { state: "working" } });
      const verifyRun = async (extra: string[]) => {
        logs = [];
        const program = createProgram({ queueDeps: {
          ...makeDeps({
            "POST /api/queue/create": { status: 201, data: row() },
            [`GET /api/queue/${id}`]: { status: 200, data: claimedRow },
          }),
          deliveryVerify: { timeoutMs: 50, intervalMs: 0, sleep: async () => {} },
        } });
        program.exitOverride();
        await program.parseAsync(["node", "rig", "queue", "create", "--destination", "worker@r", "--body", "b", "--summary", "s", "--verify", ...extra]);
        return logs.join("\n");
      };
      for (const json of [false, true]) {
        const flag = json ? ["--json"] : [];
        vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "0");
        const off = await verifyRun(flag);
        const full = JSON.parse(off) as Row;
        expect(full.delivery).toMatchObject({ receiptSource: "terminal", destinationKind: "agent", outcome: "claimed", claim: { observed: true, pickup: "working" } });
        expect(off).toBe(today({ ...row(), qitemId: id, persisted: true, delivery: full.delivery }, json));
        vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "1");
        expect(await verifyRun([...flag, "--full"])).toBe(off);
        const on = await verifyRun(flag);
        if (json) {
          const receipt = JSON.parse(on) as Row;
          expect(receipt).toMatchObject({ qitemId: id, persisted: true });
          expect(receipt.delivery).toEqual(full.delivery);
        } else {
          expect(on).toContain(`  delivery: ${JSON.stringify(full.delivery)}`);
        }
        expect(on).not.toContain("Do the thing.");
      }
    });

    it("claim, unclaim, update and block start no wake: no wake line, and the row's earlier wake fields stay as data", async () => {
      for (const verb of ["claim", "unclaim", "update", "block"]) {
        const w = VERBS.find((x) => x.verb === verb)!;
        const earlier = { ...(w.data as Row), lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-10T18:00:01.000Z" };
        logs = [];
        const plain = await run(w.argv, { [w.route]: { status: w.status, data: earlier } });
        expect(plain, verb).not.toContain("wake:");
        expect(plain, verb).not.toContain("verified");
        expect(plain, verb).not.toContain("2026-10-10T18:00:01.000Z");
      }
      const v = VERBS.find((x) => x.verb === "claim")!;
      logs = [];
      const json = JSON.parse(await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } })) as Row;
      expect(json).not.toHaveProperty("wake");
      expect(json).toMatchObject({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-10T18:00:01.000Z" });
    });

    const createVia = async (extra: string[], data: Row, health: { status: number; data: unknown }) =>
      run(["create", "--destination", "worker@r", "--body", BODY, "--summary", "s", ...extra],
        { "POST /api/queue/create": { status: 201, data }, "GET /healthz": health });

    it("a --host create to another daemon names the host and the remote read", async () => {
      const out = await createVia(["--host", "far"], row(), { status: 200, data: { selfHostId: "here" } });
      expect(out).toContain("host: far (the row lives on that daemon)");
      expect(out).toContain("rig queue show 'qitem-20261010180000-aaaa' --host 'far' --full --json");
    });

    it("a --host naming this daemon's own host id is local, as the daemon resolves it: no remote host, a local read", async () => {
      const out = await createVia(["--host", "here"], row(), { status: 200, data: { selfHostId: "here" } });
      expect(out).not.toContain("host:");
      expect(out).not.toContain("OPENRIG_URL");
      expect(out).toContain("full row: rig queue show 'qitem-20261010180000-aaaa' --full --json");
      logs = [];
      const json = JSON.parse(await createVia(["--host", "here", "--json"], row(), { status: 200, data: { selfHostId: "here" } })) as Row;
      expect(json).not.toHaveProperty("host");
      expect((json.receipt as Row).fullCommand).toBe("rig queue show 'qitem-20261010180000-aaaa' --full --json");
    });

    it("a --host whose locality can't be confirmed says so rather than assert the row is remote", async () => {
      const out = await createVia(["--host", "far"], row(), { status: 503, data: {} });
      expect(out).toContain("host: far (this daemon's own host id could not be read; if it is not far, the row lives on that daemon)");
      logs = [];
      const json = JSON.parse(await createVia(["--host", "far", "--json"], row(), { status: 503, data: {} })) as Row;
      expect(json).toMatchObject({ host: "far", hostUnconfirmed: true });
    });

    it("an unconfirmed --host offers both reads as alternatives, in the footer and in --json, for a create and a handoff's new row", async () => {
      const local = "rig queue show 'qitem-20261010180000-aaaa' --full --json";
      const remote = "rig queue show 'qitem-20261010180000-aaaa' --host 'far' --full --json";
      const out = await createVia(["--host", "far"], row(), { status: 503, data: {} });
      expect(out).toContain(`full row: ${local} if this daemon is host far, otherwise ${remote}, or add --full to the create`);
      logs = [];
      const json = JSON.parse(await createVia(["--host", "far", "--json"], row(), { status: 503, data: {} })) as Row;
      expect(json.receipt).toMatchObject({ fullCommand: local, fullCommandOnHost: remote });

      const v = VERBS.find((x) => x.verb === "handoff")!;
      const newId = ((v.data as Row).created as Row).qitemId as string;
      const routes = { [v.route]: { status: v.status, data: v.data }, "GET /healthz": { status: 503, data: {} } };
      logs = [];
      const plain = await run([...v.argv, "--host", "far"], routes);
      expect(plain).toContain(`rig queue show 'qitem-20261010180000-aaaa' --full --json · rig queue show '${newId}' --full --json if this daemon is host far, otherwise rig queue show '${newId}' --host 'far' --full --json, or add --full to the handoff`);
      logs = [];
      const hj = JSON.parse(await run([...v.argv, "--host", "far", "--json"], routes)) as Row;
      expect(hj.receipt).toMatchObject({
        fullCommands: ["rig queue show 'qitem-20261010180000-aaaa' --full --json", `rig queue show '${newId}' --full --json`],
        createdFullCommandOnHost: `rig queue show '${newId}' --host 'far' --full --json`,
      });
    });

    it("a same-body --id retry with a recorded result labels it as possibly an earlier wake's, never as this write's", async () => {
      const out = await create(["--id", "qitem-20261010180000-aaaa"], row({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-09T00:00:00.000Z" }));
      const wake = out.split("\n").filter((l) => l.includes("wake:"));
      expect(wake).toEqual(["  wake: the daemon's recorded wake result; if --id named an existing row, it was returned with no new wake (the row's recorded result, possibly an earlier wake's: verified at 2026-10-09T00:00:00.000Z)"]);
      expect(wake[0]).not.toMatch(/wake: verified/);
      logs = [];
      const json = JSON.parse(await create(["--id", "qitem-20261010180000-aaaa", "--json"], row({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-09T00:00:00.000Z" }))) as Row;
      expect(json.wake).toMatchObject({ evidence: "recorded", result: "verified", maybeEarlier: true });
      expect(json).toMatchObject({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-09T00:00:00.000Z" });
    });

    it("without --id a recorded result stays this write's, unlabelled", async () => {
      const out = await create([], row({ lastNudgeResult: "verified", lastNudgeAttempt: "2026-10-10T18:00:01.000Z" }));
      expect(out).toContain("wake: verified at 2026-10-10T18:00:01.000Z — the daemon's recorded wake result\n");
    });
  });
});

describe("the output.compact switch: one resolution, the config store's", () => {
  let home: string;
  let real: ConfigStore;
  beforeEach(() => {
    vi.unstubAllEnvs();
    home = fs.mkdtempSync(path.join(process.env.OPENRIG_HOME ?? "/tmp", "compact-"));
    real = new ConfigStore(path.join(home, "config.json"));
    stderr = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => { stderr.push(String(s)); return true; }) as typeof process.stderr.write);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  /** The switch must read exactly what `rig config get output.compact` reports. */
  const agree = (expected: boolean) => {
    expect(compactOutputEnabled(real)).toBe(expected);
    expect(real.get("output.compact")).toBe(expected);
  };

  it("is off by default", () => agree(false));
  it("rig config set output.compact true / false turns it on and off", () => {
    real.set("output.compact", "true");
    agree(true);
    real.set("output.compact", "false");
    agree(false);
  });
  it.each(["1", "true"])("env %s is on, over a config of false", (v) => {
    real.set("output.compact", "false");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", v);
    agree(true);
  });
  it.each(["0", "false"])("env %s is off, over a config of true", (v) => {
    real.set("output.compact", "true");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", v);
    agree(false);
  });
  it.each(["yes", "on", "TRUE", " 1", "2"])("an invalid env value %j is rejected with the store's warning and falls back to the file, for config get and writes alike", (v) => {
    real.set("output.compact", "true");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", v);
    agree(true);
    expect(stderr.join("")).toContain("env override for output.compact rejected");
    real.set("output.compact", "false");
    agree(false);
  });
  it("an empty env defers to the config", () => {
    real.set("output.compact", "true");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "");
    agree(true);
  });
  it("an unreadable config is off", () => {
    expect(compactOutputEnabled({ get: () => { throw new Error("bad config"); } })).toBe(false);
  });
});

describe("review case: config file true + OPENRIG_OUTPUT_COMPACT=yes", () => {
  const configPath = () => path.join(process.env.OPENRIG_HOME!, "config.json");
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "worker@r");
    logs = []; errors = []; stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a) => { logs.push(a.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a) => { errors.push(a.join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => { stderr.push(String(s)); return true; }) as typeof process.stderr.write);
    process.exitCode = undefined;
  });
  afterEach(() => { fs.rmSync(configPath(), { force: true }); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("rig config get and a queue write agree: both read true from the file", async () => {
    new ConfigStore().set("output.compact", "true");
    vi.stubEnv("OPENRIG_OUTPUT_COMPACT", "yes");
    const resolved = new ConfigStore().resolveWithSource("output.compact");
    expect(resolved).toMatchObject({ value: true, source: "file" });
    const v = VERBS.find((x) => x.verb === "claim")!;
    const out = await run([...v.argv, "--json"], { [v.route]: { status: v.status, data: v.data } });
    expect(JSON.parse(out)).toHaveProperty("receipt"); // the receipt, as config get reports
    expect(stderr.join("")).toContain("env override for output.compact rejected");
  });
});
