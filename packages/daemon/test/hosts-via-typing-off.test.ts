// A machine that dials in (transport: reverse) is reached by this daemon's own clients, every CLI --host verb included, through
// /api/hosts/<id>/via/<path>. That forwarder relays input as Talk does, so the machine's typing_off list holds there too: a send or
// broadcast to a listed seat isn't sent, by any name that machine knows the seat by, while watching, reads, queue work and every
// other request pass unchanged. The registry is read for each request, so an edit applies to the next one.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostsRoutes } from "../src/routes/hosts.js";
import { ReverseChannelHub, type HomeChannel } from "../src/domain/hosts/reverse-channel.js";
import { TYPING_OFF_DETAIL } from "../src/domain/hosts/typing-off.js";

let home = "";
const prevHome = process.env.OPENRIG_HOME;
let seen: Array<{ method: string; path: string; body?: string }> = [];
// How that machine answers a broadcast: its usual JSON, or an answer this relay can't read.
let broadcastReply: "json" | "text" | "empty" | "refused" = "json";
// The id each machine resolves as itself, as its /healthz says it (none: a health answer without one); and every machine asked.
let selfIds: Record<string, string | undefined> = {};
let healthAsked: string[] = [];

// That machine's seats, as its own seat status answers for each name. The lead desk's seat is also known by its attached terminal's name.
const LEAD = { current_occupant: "desk-term", rig_name: "team", logical_id: "lead.desk" };
const SEATS: Record<string, typeof LEAD> = {
  "lead-desk@team": LEAD,
  "desk-term": LEAD,
  "worker-a@team": { current_occupant: "worker-a@team", rig_name: "team", logical_id: "worker.a" },
};

/** That machine, on the far end of its channel: answers seat status for the names above and its health with its own id, records
 *  everything else it's sent, and answers a broadcast for the seats it was asked to reach. */
function machine(hub: ReverseChannelHub, id: string): HomeChannel {
  let channel!: HomeChannel;
  const answer = (frameId: string, status: number, body: unknown, raw?: string) => queueMicrotask(() => channel.onFrame(JSON.stringify(
    { t: "res", id: frameId, status, headers: { "content-type": raw === undefined ? "application/json" : "text/plain" }, body: raw ?? JSON.stringify(body) })));
  const wire = {
    readyState: 1,
    send(data: string) {
      const f = JSON.parse(data) as { t: string; id: string; method: string; path: string; body?: string };
      if (f.t !== "req") return;
      if (f.path.startsWith("/api/seat/status/")) {
        const seat = SEATS[decodeURIComponent(f.path.slice("/api/seat/status/".length))];
        answer(f.id, seat ? 200 : 404, seat ?? { error: "seat_not_found" });
        return;
      }
      if (f.path === "/healthz") {
        healthAsked.push(id);
        answer(f.id, 200, { status: "ok", ...(selfIds[id] ? { selfHostId: selfIds[id] } : {}) });
        return;
      }
      seen.push({ method: f.method, path: f.path, ...(f.body !== undefined ? { body: f.body } : {}) });
      if (f.path === "/api/transport/broadcast") {
        const sessions = (JSON.parse(f.body ?? "{}") as { sessions?: string[] }).sessions ?? ["worker-a@team"];
        if (broadcastReply !== "json") { answer(f.id, broadcastReply === "refused" ? 409 : 200, null, broadcastReply === "text" ? "Bad Gateway" : broadcastReply === "refused" ? "Conflict" : ""); return; }
        answer(f.id, 200, { total: sessions.length, sent: sessions.length, failed: 0, results: sessions.map((s) => ({ ok: true, sessionName: s, sent: true })) });
        return;
      }
      answer(f.id, 200, { ok: true, sent: true, echoed: f.path });
    },
    close() { wire.readyState = 3; },
  };
  channel = hub.attach(id, wire);
  return channel;
}

/** This daemon's registry: "mini", and with `office`, a second machine that dials in, with its own list. */
function registry(typingOff?: string[], office?: string[], miniSelf?: string) {
  writeFileSync(join(home, "hosts.yaml"), JSON.stringify({ hosts: [
    { id: "mini", transport: "reverse", bearer_file: join(home, "secrets", "host-mini.token"), ...(miniSelf ? { hostId: miniSelf } : {}),
      ...(typingOff ? { typing_off: typingOff } : {}) },
    ...(office ? [{ id: "office", transport: "reverse", bearer_file: join(home, "secrets", "host-mini.token"), typing_off: office }] : []),
  ] }));
}

let a: Hono;
const post = (path: string, body: unknown) => a.request(`/api/hosts/mini/via${path}`,
  { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const forwarded = (path: string) => seen.filter((s) => s.path === path);

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "hosts-via-typing-off-"));
  process.env.OPENRIG_HOME = home;
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(join(home, "secrets", "host-mini.token"), "pairing-token-not-a-secret\n", { mode: 0o600 });
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome; });
beforeEach(() => {
  seen = [];
  broadcastReply = "json";
  selfIds = { mini: "mini-self", office: "office-self" };
  healthAsked = [];
  registry(["lead-desk@team"]);
  const hub = new ReverseChannelHub();
  machine(hub, "mini");
  machine(hub, "office");
  a = new Hono();
  a.route("/api/hosts", hostsRoutes({ bearerToken: null, reverseHub: hub }));
});

describe("typing_off through the forwarder a dial-home machine is reached by", () => {
  it("a send to a listed seat isn't sent, by any name that machine knows it by, and its text isn't echoed", async () => {
    const refusal = { ok: false, host: "mini", sent: false, outcome: "refused", error: "protected_target", detail: TYPING_OFF_DETAIL };
    const res = await post("/api/transport/send", { session: "lead-desk@team", text: "MARKER-NOT-SENT" });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toEqual({ ...refusal, session: "lead-desk@team" });
    expect(JSON.stringify(body)).not.toContain("MARKER-NOT-SENT");
    // The attached terminal's name is the same seat; send-expected is the same handler there; the path as that machine's router
    // reads it (decoded, without its query) is the same route.
    expect(await (await post("/api/transport/send", { session: "desk-term", text: "x" })).json()).toEqual({ ...refusal, session: "desk-term" });
    expect((await post("/api/transport/send-expected", { session: "lead-desk@team", text: "x", expected: "y" })).status).toBe(403);
    expect((await post("/api/transport/%73end", { session: "lead-desk@team", text: "x" })).status).toBe(403);
    expect((await post("/api/transport/send?verify=1", { session: "lead-desk@team", text: "x" })).status).toBe(403);
    expect(seen.filter((s) => s.path.startsWith("/api/transport/"))).toEqual([]);

    // A seat that isn't listed gets the request exactly as it was sent.
    const sentBody = JSON.stringify({ session: "worker-a@team", text: "hello" });
    expect((await post("/api/transport/send", sentBody)).status).toBe(200);
    expect(forwarded("/api/transport/send")).toEqual([{ method: "POST", path: "/api/transport/send", body: sentBody }]);
  });

  it("a broadcast leaves listed seats out and sends the rest; one to a rig, pod or every seat that could reach a listed seat isn't sent", async () => {
    const leftOut = { ok: false, sessionName: "desk-term", sent: false, inputPhase: "not_reached", reason: "protected_target", error: TYPING_OFF_DETAIL };
    const mixed = await post("/api/transport/broadcast", { sessions: ["desk-term", "worker-a@team"], text: "hi", envelopeSender: "someone" });
    expect(mixed.status).toBe(200);
    expect(await mixed.json()).toEqual({ total: 2, sent: 1, failed: 1,
      results: [{ ok: true, sessionName: "worker-a@team", sent: true }, leftOut] });
    expect(forwarded("/api/transport/broadcast").map((s) => JSON.parse(s.body!)))
      .toEqual([{ sessions: ["worker-a@team"], text: "hi", envelopeSender: "someone" }]);

    // Every named seat listed: nothing goes to that machine.
    seen = [];
    const none = await post("/api/transport/broadcast", { sessions: ["lead-desk@team"], text: "hi" });
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ host: "mini", total: 1, sent: 0, failed: 1, results: [{ ...leftOut, sessionName: "lead-desk@team" }] });
    for (const target of [{ rig: "team" }, { pod: "lead", rig: "team" }, {}]) {
      const res = await post("/api/transport/broadcast", { ...target, text: "hi" });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, host: "mini", sent: 0, error: "protected_target",
        detail: expect.stringContaining("Typing into lead-desk@team is off here") });
    }
    expect(forwarded("/api/transport/broadcast")).toEqual([]);

    // A pod that holds no listed seat goes as sent.
    expect((await post("/api/transport/broadcast", { pod: "worker", rig: "team", text: "hi" })).status).toBe(200);
    expect(forwarded("/api/transport/broadcast")).toHaveLength(1);
  });

  it("watching, reads, queue work and other requests pass; not knowing refuses nothing; an edit to the list applies to the next request", async () => {
    for (const [path, body] of [["/api/transport/capture", { session: "lead-desk@team" }],
      ["/api/queue/create", { destinationSession: "lead-desk@team", body: "work for the seat" }]] as const) {
      expect((await post(path, body)).status).toBe(200);
      expect(forwarded(path)).toHaveLength(1);
    }
    expect((await a.request("/api/hosts/mini/via/api/ps")).status).toBe(200);
    // A body that isn't a JSON object, and a name that machine can't place, go on as before: that machine answers them.
    expect((await post("/api/transport/send", "not json")).status).toBe(200);
    expect((await post("/api/transport/send", { session: "someone-else", text: "x" })).status).toBe(200);
    expect(forwarded("/api/transport/send")).toHaveLength(2);

    // Off, then on again, on the same daemon and channel, with no restart.
    registry();
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x" })).status).toBe(200);
    registry(["lead-desk@team"]);
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x" })).status).toBe(403);
    expect(forwarded("/api/transport/send")).toHaveLength(3);
  });

  // That machine sends a body naming another machine (`host`) on to it, so the seats it reaches are that machine's: this entry's
  // list doesn't apply to them, and this relay's own list for the named machine does. Naming this entry itself is this entry.
  it("a send or broadcast that names another machine is checked against that machine's list, not this entry's", async () => {
    const sendOn = JSON.stringify({ session: "lead-desk@team", text: "x", host: "elsewhere" });
    expect((await post("/api/transport/send", sendOn)).status).toBe(200);
    const broadcastOn = { sessions: ["desk-term", "worker-a@team"], text: "hi", host: "elsewhere" };
    expect((await post("/api/transport/broadcast", broadcastOn)).status).toBe(200);
    expect((await post("/api/transport/broadcast", { rig: "team", text: "hi", host: "elsewhere" })).status).toBe(200);
    expect(forwarded("/api/transport/send")).toEqual([{ method: "POST", path: "/api/transport/send", body: sendOn }]);
    expect(forwarded("/api/transport/broadcast").map((s) => JSON.parse(s.body!))).toEqual([broadcastOn, { rig: "team", text: "hi", host: "elsewhere" }]);

    // Naming this entry is the local destination: its list holds.
    seen = [];
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "mini" })).status).toBe(403);
    expect((await post("/api/transport/broadcast", { rig: "team", text: "hi", host: "mini" })).status).toBe(403);
    expect(seen.filter((s) => s.path.startsWith("/api/transport/"))).toEqual([]);

    // This relay's list for the named machine holds for input it relays toward that machine.
    registry(["lead-desk@team"], ["lead-desk@team"]);
    const onward = await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "office" });
    expect(onward.status).toBe(403);
    expect(await onward.json()).toMatchObject({ host: "office", error: "protected_target" });
    expect((await post("/api/transport/broadcast", { rig: "team", text: "hi", host: "office" })).status).toBe(403);
    expect(seen.filter((s) => s.path.startsWith("/api/transport/"))).toEqual([]);
  });

  // That machine treats a `host` it resolves as itself (none or empty, "local", or its own id) as local: those requests reach its own
  // seats, so its list holds, as it did before onward hosts were told apart. A seat not on the list still gets the send.
  it("a body naming the dial-home machine as local, empty or its own id is that machine: its list holds for a send and a broadcast", async () => {
    registry(["lead-desk@team"], undefined, "mini-self");
    for (const host of ["local", "", "mini-self", " local "]) {
      expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host })).status).toBe(403);
      expect((await post("/api/transport/broadcast", { rig: "team", text: "hi", host })).status).toBe(403);
      expect((await post("/api/transport/broadcast", { sessions: ["desk-term"], text: "hi", host })).status).toBe(200);
    }
    expect(forwarded("/api/transport/send")).toEqual([]);
    expect(forwarded("/api/transport/broadcast")).toEqual([]);
    expect((await post("/api/transport/send", { session: "worker-a@team", text: "x", host: "local" })).status).toBe(200);
    expect(forwarded("/api/transport/send")).toHaveLength(1);
    // Without a recorded self id (pairing doesn't record one), that machine's own answer says which id it resolves as itself.
    registry(["lead-desk@team"]);
    seen = [];
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "mini" })).status).toBe(403);
    const bySelf = await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "mini-self" });
    expect(bySelf.status).toBe(403);
    expect(await bySelf.json()).toMatchObject({ host: "mini", session: "lead-desk@team", error: "protected_target" });
    expect((await post("/api/transport/broadcast", { rig: "team", text: "hi", host: "mini-self" })).status).toBe(403);
    expect(seen.filter((s) => s.path.startsWith("/api/transport/"))).toEqual([]);
  });

  // That machine is asked for its own id only for a name no entry here answers to, and only when this entry has a list. An answer
  // without an id leaves the name onward, as before.
  it("that machine's own id is asked over its channel only when its list could apply; an answer without one refuses nothing", async () => {
    registry(["lead-desk@team"], ["worker-a@team"]);
    for (const host of ["local", "", "mini", "office"]) await post("/api/transport/send", { session: "lead-desk@team", text: "x", host });
    expect(healthAsked).toEqual([]);
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "elsewhere" })).status).toBe(200);
    expect(healthAsked).toEqual(["mini"]);
    // A seat not on the list, named through that machine's own id, still gets the send.
    expect((await post("/api/transport/send", { session: "worker-a@team", text: "x", host: "mini-self" })).status).toBe(200);
    // No list: nothing to check, nothing asked.
    registry();
    healthAsked = [];
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "mini-self" })).status).toBe(200);
    expect(healthAsked).toEqual([]);
    // A machine whose health answer carries no id: the name goes on as sent.
    registry(["lead-desk@team"]);
    selfIds = {};
    expect((await post("/api/transport/send", { session: "lead-desk@team", text: "x", host: "mini-self" })).status).toBe(200);
    expect(healthAsked).toEqual(["mini"]);
    expect(forwarded("/api/transport/send").map((s) => JSON.parse(s.body!).host)).toEqual(["office", "elsewhere", "mini-self", "mini-self", "mini-self"]);
  });

  it("a broadcast target is read as that machine's route reads it: sessions null, an object or empty is no list", async () => {
    for (const body of [{ sessions: null, rig: "team", text: "hi" }, { sessions: null, text: "hi" }, { sessions: {}, rig: "team", text: "hi" },
      { sessions: [], rig: "team", text: "hi" }]) {
      const res = await post("/api/transport/broadcast", body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ host: "mini", sent: 0, error: "protected_target" });
    }
    expect(forwarded("/api/transport/broadcast")).toEqual([]);
  });

  it("a mixed broadcast whose answer can't be read keeps the seats left out, unconfirmed for the rest", async () => {
    for (const reply of ["text", "empty"] as const) {
      broadcastReply = reply;
      const res = await post("/api/transport/broadcast", { sessions: ["desk-term", "worker-a@team"], text: "hi" });
      expect(res.status).toBe(202);
      expect(await res.json()).toMatchObject({ ok: false, outcome: "unconfirmed", remoteStatus: 200,
        leftOut: [{ sessionName: "desk-term", sent: false, reason: "protected_target" }], guidance: expect.stringContaining("Don't send the whole broadcast again") });
    }
  });

  it("a mixed broadcast that machine refuses (a 4xx it can't read) is refused, and the seats left out are still reported", async () => {
    broadcastReply = "refused";
    const res = await post("/api/transport/broadcast", { sessions: ["desk-term", "worker-a@team"], text: "hi" });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, outcome: "refused", remoteStatus: 409,
      leftOut: [{ sessionName: "desk-term", sent: false, reason: "protected_target" }] });
    expect(body.guidance).toBeUndefined();
  });

  // A seat command's `wake` carries the caller's text to the seat its path names, as a send does; its `cancel` carries none.
  it("a seat command's wake to a listed seat isn't sent; a cancel, and a wake to another seat, pass", async () => {
    const wake = await post("/api/seat/command/lead-desk%40team", { type: "wake", requestId: "r1", question: "MARKER-NOT-SENT" });
    expect(wake.status).toBe(403);
    const body = await wake.json();
    expect(body).toMatchObject({ host: "mini", session: "lead-desk@team", error: "protected_target" });
    expect(JSON.stringify(body)).not.toContain("MARKER-NOT-SENT");
    expect((await post("/api/seat/command/desk-term", { type: "wake", requestId: "r2", question: "x" })).status).toBe(403);
    expect(forwarded("/api/seat/command/lead-desk%40team")).toEqual([]);
    expect((await post("/api/seat/command/lead-desk%40team", { type: "cancel", requestId: "r3", target: { runId: "a", nativeTurnId: "b" } })).status).toBe(200);
    expect((await post("/api/seat/command/worker-a%40team", { type: "wake", requestId: "r4", question: "x" })).status).toBe(200);
    expect(forwarded("/api/seat/command/lead-desk%40team")).toHaveLength(1);
    expect(forwarded("/api/seat/command/worker-a%40team")).toHaveLength(1);
  });
});
