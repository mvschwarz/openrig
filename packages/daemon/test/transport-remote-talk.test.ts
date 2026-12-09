// Talk: a send to, and a capture of, a seat on another registered machine, through this daemon's own transport routes.
// That machine's /api/transport routes are faked here at the fetch boundary; this daemon's local transport is a stub that
// must not be used for a remote seat. No database is attached: a remote send writes nothing on this machine.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { transportRoutes } from "../src/routes/transport.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { isReadThroughPath } from "../src/domain/hosts/read-through.js";
import { requestNeverConnected } from "../src/domain/hosts/remote-daemon-http.js";

const REGISTRY = {
  hosts: [
    { id: "box2", transport: "http" as const, url: "http://box2.test:7433" },
    { id: "box3", transport: "ssh" as const, target: "box3.test" },
    // STAGE: this relay doesn't type into founder-desk@ops on box4; other seats there are as before.
    { id: "box4", transport: "http" as const, url: "http://box4.test:7433", typing_off: ["founder-desk@ops"] },
    // The same seat listed by its tmux session name instead.
    { id: "box5", transport: "http" as const, url: "http://box5.test:7433", typing_off: ["ops-founder-tmux"] },
  ],
  pullReceivers: [],
};

interface Call { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }
let calls: Call[];
let answer: (call: Call) => Promise<Response>;
let local: { resolveSessions: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; capture: ReturnType<typeof vi.fn> };
let app: Hono;
let senderDb: Database.Database | undefined;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const failWith = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

beforeEach(() => {
  setSelfHostId("host-self");
  calls = [];
  answer = async () => json(200, { ok: true, sessionName: "dev-impl@lab", sent: true, verified: false });
  local = {
    resolveSessions: vi.fn(async () => ({ ok: false, code: "ambiguous", error: "two seats match" })),
    send: vi.fn(),
    capture: vi.fn(),
  };
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call = { url: String(url), method: String(init.method), headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sessionTransport" as never, local as never);
    if (senderDb) c.set("db" as never, senderDb as never);
    c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry: REGISTRY })) as never);
    c.set("remoteFetchImpl" as never, fakeFetch as never);
    await next();
  });
  app.route("/api/transport", transportRoutes());
});
afterEach(() => { senderDb?.close(); senderDb = undefined; setSelfHostId(null); });

const send = async (body: Record<string, unknown>, sender?: string) => {
  const res = await app.request("/api/transport/send", { method: "POST",
    headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": sender } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const capture = async (body: Record<string, unknown>) => {
  const res = await app.request("/api/transport/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};

it("delivers through the other machine's own send route, wrapped as rig send --host wraps it, with the sender as its origin triple", async () => {
  const out = await send({ session: "dev-impl@lab", text: "Which audience?", host: "box2" }, "dev-lead@lab");
  expect(out.status).toBe(200);
  expect(out.data).toMatchObject({ ok: true, host: "box2", session: "dev-impl@lab", outcome: "delivered",
    remote: { ok: true, sessionName: "dev-impl@lab", sent: true } });
  expect(calls).toHaveLength(1);
  const call = calls[0]!;
  expect([call.method, call.url]).toEqual(["POST", "http://box2.test:7433/api/transport/send"]);
  expect(call.headers).toMatchObject({ "X-OpenRig-Session": "dev-lead@lab@host-self", "X-OpenRig-Relay": "host-self" });
  expect(call.body).toMatchObject({ session: "dev-impl@lab", exactText: "Which audience?", actorSession: "dev-lead@lab", fromAnotherHost: true });
  const text = String(call.body.text);
  expect(text.split("\n")[0]).toBe("From: dev-lead@lab@host-self");
  expect(text).toContain("Which audience?");
  // The reply view finds the message in the seat's transcript by its Sent: line.
  expect(out.data.sentLine).toMatch(/^Sent: /);
  expect(text.split("\n")).toContain(out.data.sentLine);
  expect(Date.parse(out.data.stamp)).not.toBeNaN();
  expect(call.body).not.toHaveProperty("host");
  // This machine's transport never touched the remote seat.
  expect(local.resolveSessions).not.toHaveBeenCalled();
  expect(local.send).not.toHaveBeenCalled();
});

it("carries readsBack to the other machine only when the caller says it shows the sender this seat's conversation", async () => {
  await send({ session: "dev-impl@lab", text: "Which audience?", host: "box2", readsBack: true }, "owner@external");
  await send({ session: "dev-impl@lab", text: "Which audience?", host: "box2" }, "owner@external");
  expect(calls[0]!.body).toMatchObject({ fromAnotherHost: true, readsBack: true });
  expect(calls[1]!.body).not.toHaveProperty("readsBack");
});

it("an unsigned send goes unsigned: no sender header, and the envelope's unknown-sender marker", async () => {
  const out = await send({ session: "dev-impl@lab", text: "hello", host: "box2", actorSession: "claimed@lab" });
  expect(out.status).toBe(200);
  expect(calls[0]!.headers).not.toHaveProperty("X-OpenRig-Session");
  // A body claim never becomes the sender.
  expect(String(calls[0]!.body.text)).not.toContain("claimed@lab");
  expect(calls[0]!.body.actorSession).toBeNull();
});

it("a send that may have arrived without an answer is unconfirmed (never failed); one that never connected is unavailable", async () => {
  answer = async () => { throw failWith("ECONNRESET"); };
  const reset = await send({ session: "dev-impl@lab", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(reset.status).toBe(202);
  expect(reset.data).toMatchObject({ ok: false, host: "box2", outcome: "unconfirmed" });
  expect(reset.data.guidance).toContain("may have reached the seat");
  expect(reset.data.sentLine).toMatch(/^Sent: /);

  answer = async () => { throw failWith("ECONNREFUSED"); };
  const refused = await send({ session: "dev-impl@lab", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(refused.status).toBe(502);
  expect(refused.data).toMatchObject({ ok: false, host: "box2", outcome: "unavailable" });

  // The deadline running out (before or during the answer) is unconfirmed too.
  expect(requestNeverConnected({ ok: false, kind: "timeout", phase: "request", detail: "" })).toBe(false);
  expect(requestNeverConnected({ ok: false, kind: "timeout", phase: "body", status: 200, detail: "" })).toBe(false);
  expect(requestNeverConnected({ ok: false, kind: "network", status: 200, outcome: "indeterminate", detail: "" })).toBe(false);
  expect(requestNeverConnected({ ok: false, kind: "network", causeCode: "UND_ERR_CONNECT_TIMEOUT", detail: "" })).toBe(true);
  expect(requestNeverConnected({ ok: false, kind: "network", detail: "no code" })).toBe(false);
});

it("the other machine's refusal rides through as refused, and its auth refusal as auth-failed", async () => {
  answer = async () => json(404, { ok: false, error: "Session 'dev-nope@lab' not found" });
  const notFound = await send({ session: "dev-nope@lab", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(notFound.status).toBe(502);
  expect(notFound.data).toMatchObject({ ok: false, outcome: "refused", remoteStatus: 404, remote: { error: "Session 'dev-nope@lab' not found" } });

  answer = async () => json(401, { error: "unauthorized" });
  const auth = await send({ session: "dev-impl@lab", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(auth.data).toMatchObject({ outcome: "auth-failed", remoteStatus: 401 });
});

it("an unknown or ssh-registered machine is refused before any connection, and local-only options aren't carried", async () => {
  const unknown = await send({ session: "dev-impl@lab", text: "hello", host: "box9" }, "dev-lead@lab");
  expect(unknown).toMatchObject({ status: 404, data: { ok: false, host: "box9", error: "unknown_host" } });
  const ssh = await send({ session: "dev-impl@lab", text: "hello", host: "box3" }, "dev-lead@lab");
  expect(ssh).toMatchObject({ status: 409, data: { error: "unsupported_transport" } });
  for (const extra of [{ submitOnly: true }, { deliveryId: "d-1" }]) {
    const out = await send({ session: "dev-impl@lab", text: "hello", host: "box2", ...extra }, "dev-lead@lab");
    expect(out).toMatchObject({ status: 400, data: { reason: "remote_send_unsupported_option" } });
  }
  expect(calls).toHaveLength(0);
});

it("no host, or one naming this machine, is today's local send", async () => {
  for (const host of [undefined, "local", "host-self"]) {
    local.resolveSessions.mockClear();
    const out = await send({ session: "dev-impl@lab", text: "hello", ...(host ? { host } : {}) }, "dev-lead@lab");
    expect(out.status).toBe(409);
    expect(local.resolveSessions).toHaveBeenCalledTimes(1);
  }
  expect(calls).toHaveLength(0);
});

it("captures a seat's screen on another machine through its own capture route (the labeled 'screen now'), one session only", async () => {
  answer = async () => json(200, { ok: true, sessionName: "dev-impl@lab", content: "screen text" });
  const out = await capture({ session: "dev-impl@lab", lines: 40, host: "box2" });
  expect(out).toMatchObject({ status: 200, data: { ok: true, content: "screen text", host: "box2" } });
  expect([calls[0]!.url, calls[0]!.body]).toEqual(["http://box2.test:7433/api/transport/capture", { session: "dev-impl@lab", lines: 40 }]);
  expect(local.capture).not.toHaveBeenCalled();

  expect(await capture({ rig: "lab", host: "box2" })).toMatchObject({ status: 400 });
  answer = async () => { throw failWith("ECONNREFUSED"); };
  expect(await capture({ session: "dev-impl@lab", host: "box2" })).toMatchObject({ status: 502, data: { outcome: "unavailable", host: "box2" } });
});

it("the seat's transcript tail is a read the primary passes through to its machine; the grep sibling isn't", () => {
  expect(isReadThroughPath("/api/transcripts/dev-impl@lab/tail")).toBe(true);
  expect(isReadThroughPath("/api/transcripts/dev-impl@lab/grep")).toBe(false);
  expect(isReadThroughPath("/api/transcripts/dev-impl@lab/tail/more")).toBe(false);
});

it.each([
  { stage: "accepted" },
  { stage: "queued" },
  { stage: "submitted", result: { submissionUnknown: true } },
  { stage: "completed", erasedAt: "2026-12-03T20:00:00Z" },
])("an accepted native receipt without known delivery stays unconfirmed: %j", async (runnerReceipt) => {
  answer = async () => json(200, { ok: true, runnerReceipt,
    ...(runnerReceipt.stage === "completed" ? { sent: true } : {}) });
  const out = await send({ session: "dev-impl@lab", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(out).toMatchObject({ status: 202, data: { ok: false, outcome: "unconfirmed", remote: { runnerReceipt } } });
});

it("a remote unconfirmed storage result is not relabeled as a refusal", async () => {
  const remote = { ok: false, outcome: "unconfirmed", sent: false, persisted: null,
    error: "Message-record storage is unconfirmed; no delivery was attempted." };
  answer = async () => json(503, remote);
  const out = await send({ session: "dev-impl@lab", text: "hello", host: "box2" });
  expect(out).toMatchObject({ status: 202, data: { outcome: "unconfirmed", remoteStatus: 503, remote } });
});

it.each(["not JSON", "{}", "null"])("a success status without a usable send result stays unconfirmed: %s", async (body) => {
  answer = async () => new Response(body, { status: 200 });
  const out = await send({ session: "dev-impl@lab", text: "hello", host: "box2" });
  expect(out).toMatchObject({ status: 202, data: { ok: false, outcome: "unconfirmed" } });
});

it("keeps a declared remote retention result and a confirmed native submission", async () => {
  const retained = { ok: true, outcome: "retained", sent: false };
  answer = async () => json(200, retained);
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 200, data: { ok: true, outcome: "retained", remote: retained } });
  answer = async () => json(200, { ok: true, sent: true, runnerReceipt: { stage: "submitted" } });
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 200, data: { ok: true, outcome: "delivered" } });
});

it("uses an issued conversation's existing reply route, determined on the sending daemon", async () => {
  // Only the existing issued-address lookup reads this fixture; no destination or local send is involved.
  senderDb = new Database(":memory:");
  senderDb.exec("CREATE TABLE queue_items (return_route TEXT, return_route_basis TEXT)");
  const sender = "conversation-0123456789ab@kernel";
  senderDb.prepare("INSERT INTO queue_items (return_route, return_route_basis) VALUES (?, 'issued')").run(sender);
  await send({ session: "dev-impl@lab", text: "hello", host: "box2", actorSession: "body-claim@lab" }, sender);
  expect(calls[0]!.headers["X-OpenRig-Session"]).toBe(sender + "@host-self");
  const text = String(calls[0]!.body.text);
  expect(text).toContain("the person's conversation reads it when it next looks");
  expect(text).toContain("rig queue create --destination " + sender + "@host-self");
  expect(text).not.toContain("body-claim@lab");
});

it.each([502, 409])("a partial remote write keeps its outcome and input evidence: HTTP %s", async (status) => {
  const remote = { ok: false, outcome: "failed", sent: true, inputPhase: "written", reason: "submit_failed",
    error: "Text was typed; Enter could not be confirmed." };
  answer = async () => json(status, remote);
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 202, data: { outcome: "unconfirmed", sent: true, inputPhase: "written", remoteStatus: status, remote } });
});

it("a server error without a no-input result stays unconfirmed", async () => {
  answer = async () => json(500, { error: "No result was returned." });
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 202, data: { outcome: "unconfirmed", remoteStatus: 500 } });
});

it("a pre-input failure remains a refusal rather than suggesting text was typed", async () => {
  const remote = { ok: false, sent: false, inputPhase: "not_reached", reason: "guard_target_changed" };
  answer = async () => json(502, remote);
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 502, data: { outcome: "refused", remoteStatus: 502, remote } });
});

it("an ordinary typed send without a submission field keeps the CLI's success semantics", async () => {
  const remote = { ok: true, sessionName: "dev-impl@lab" };
  answer = async () => json(200, remote);
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 200, data: { ok: true, outcome: "delivered", remote } });
});

it.each([undefined, false])("a lost attempted write remains unconfirmed, even without sent: %s", async (sent) => {
  const remote = { ok: false, outcome: "failed", inputPhase: "attempted", reason: "guard_target_changed",
    ...(sent === undefined ? {} : { sent }), error: "A text write was issued, but its result was lost." };
  answer = async () => json(409, remote);
  expect(await send({ session: "dev-impl@lab", text: "hello", host: "box2" })).toMatchObject({
    status: 202, data: { outcome: "unconfirmed", inputPhase: "attempted", remoteStatus: 409, remote } });
});

it.each([[401, "send"], [403, "send"], [401, "capture"], [403, "capture"]] as const)(
"a received auth status survives a response-body read error: %s %s", async (status, route) => {
  answer = async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("body read failed")); } }), { status });
  const out = route === "send" ? await send({ session: "dev-impl@lab", text: "hello", host: "box2" })
    : await capture({ session: "dev-impl@lab", host: "box2" });
  expect(out).toMatchObject({ status: 502, data: { outcome: "auth-failed", remoteStatus: status } });
});

it.each([[401, "send"], [403, "send"], [401, "capture"], [403, "capture"]] as const)(
"a received auth status survives a response-body timeout: %s %s", async (status, route) => {
  vi.useFakeTimers();
  let received!: () => void;
  const headers = new Promise<void>(resolve => { received = resolve; });
  let finishBody: (() => void) | undefined;
  answer = async () => {
    const stream = new ReadableStream({ start(controller) { finishBody = () => controller.close(); } });
    received();
    return new Response(stream, { status });
  };
  try {
    const pending = route === "send" ? send({ session: "dev-impl@lab", text: "hello", host: "box2" })
      : capture({ session: "dev-impl@lab", host: "box2" });
    await headers;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await pending).toMatchObject({ status: 502, data: { outcome: "auth-failed", remoteStatus: status } });
  } finally { finishBody?.(); vi.useRealTimers(); }
});

// STAGE (Root's O1, D2): a seat on that machine's typing_off list gets no direct typing from this relay, in any send form.
it("refuses every form of send to a seat on that machine's typing_off list, sends nothing there, and doesn't echo the text", async () => {
  // typeWithoutChecking goes with dangerouslyInteract and a reason; alone it keeps its existing 400 before any host is read.
  for (const extra of [{}, { dangerouslyInteract: true, reason: "checking" }, { dangerouslyInteract: true, typeWithoutChecking: true, reason: "checking" }, { urgent: true, waitForIdleMs: 10 }]) {
    const out = await send({ session: "founder-desk@ops", text: "private words", host: "box4", ...extra }, "dev-lead@lab");
    expect(out).toMatchObject({ status: 403, data: { ok: false, error: "protected_target", host: "box4", session: "founder-desk@ops", sent: false } });
    expect(out.data.detail).toContain("Nothing was sent");
    expect(JSON.stringify(out.data)).not.toContain("private words");
  }
  // Unsigned, and with the seat name's own spacing, it's the same seat.
  expect(await send({ session: " founder-desk@ops ", text: "private words", host: "box4" })).toMatchObject({ status: 403 });
  expect(calls).toHaveLength(0);
  expect(local.send).not.toHaveBeenCalled();
});

it("still sends to an unlisted seat on the same machine, and still captures a listed seat's screen", async () => {
  const other = await send({ session: "dev-impl@lab", text: "hello", host: "box4" }, "dev-lead@lab");
  expect(other).toMatchObject({ status: 200, data: { ok: true, outcome: "delivered" } });
  answer = async () => json(200, { ok: true, content: "screen" });
  const read = await capture({ session: "founder-desk@ops", host: "box4" });
  expect(read).toMatchObject({ status: 200, data: { content: "screen", host: "box4" } });
  // That machine lists a seat, so it's asked which names it knows the requested one by, before the send; a capture isn't checked.
  expect(calls.map((c) => c.url)).toEqual(["http://box4.test:7433/api/seat/status/dev-impl%40lab",
    "http://box4.test:7433/api/transport/send", "http://box4.test:7433/api/transport/capture"]);
});

it("keeps the existing refusals of local-only options to another machine first, unchanged for a listed seat", async () => {
  for (const extra of [{ submitOnly: true }, { deliveryId: "d-1" }]) {
    const out = await send({ session: "founder-desk@ops", text: "hello", host: "box4", ...extra }, "dev-lead@lab");
    expect(out).toMatchObject({ status: 400, data: { reason: "remote_send_unsupported_option" } });
  }
  expect(calls).toHaveLength(0);
});

// #4692 r1: the choice follows the seat. That machine knows a seat by its address and by its tmux session, and its transport
// delivers to the seat under either, so a listed seat is refused under both, whichever one the list names.
const FOUNDER = { rig_name: "ops", logical_id: "founder.desk", current_occupant: "ops-founder-tmux" };
const DEV = { rig_name: "ops", logical_id: "dev.impl", current_occupant: "dev-tmux" };
const withSeats = (seats: Record<string, Record<string, unknown>>, rest: (call: Call) => Promise<Response>) => async (call: Call) => {
  const named = /\/api\/seat\/status\/([^/?]+)$/.exec(call.url);
  if (!named) return rest(call);
  const seat = seats[decodeURIComponent(named[1]!)];
  return seat ? json(200, seat) : json(404, { ok: false, code: "seat_not_found" });
};
const delivered = async () => json(200, { ok: true, sent: true });

it("refuses a listed seat under the other name that machine knows it by, whichever name the list has", async () => {
  answer = withSeats({ "ops-founder-tmux": FOUNDER, "founder-desk@ops": FOUNDER }, delivered);
  // Listed by its address, named by its tmux session.
  const byTmux = await send({ session: "ops-founder-tmux", text: "private words", host: "box4" }, "dev-lead@lab");
  expect(byTmux).toMatchObject({ status: 403, data: { error: "protected_target", session: "ops-founder-tmux", sent: false } });
  // Listed by its tmux session, named by its address.
  const byAddress = await send({ session: "founder-desk@ops", text: "private words", host: "box5" }, "dev-lead@lab");
  expect(byAddress).toMatchObject({ status: 403, data: { error: "protected_target", session: "founder-desk@ops", sent: false } });
  // Only the lookups went out: nothing was sent, and the text isn't echoed.
  expect(calls.map((c) => [c.method, c.url])).toEqual([
    ["GET", "http://box4.test:7433/api/seat/status/ops-founder-tmux"],
    ["GET", "http://box5.test:7433/api/seat/status/founder-desk%40ops"]]);
  expect(JSON.stringify([byTmux.data, byAddress.data])).not.toContain("private words");
  // Every send form, as for the listed name.
  for (const extra of [{ dangerouslyInteract: true, reason: "checking" }, { dangerouslyInteract: true, typeWithoutChecking: true, reason: "checking" }]) {
    expect(await send({ session: "ops-founder-tmux", text: "private words", host: "box4", ...extra }, "dev-lead@lab")).toMatchObject({ status: 403 });
  }
});

it("still sends to an unlisted seat named by its tmux session, and when that machine can't say whose name it is", async () => {
  answer = withSeats({ "dev-tmux": DEV }, delivered);
  expect(await send({ session: "dev-tmux", text: "hello", host: "box4" }, "dev-lead@lab")).toMatchObject({ status: 200, data: { outcome: "delivered" } });
  // A name it doesn't know: the name asked decides.
  expect(await send({ session: "other-tmux", text: "hello", host: "box4" }, "dev-lead@lab")).toMatchObject({ status: 200 });
  // A name that matches two seats there, and a lookup that fails: not knowing refuses nothing.
  answer = async (call) => call.method === "GET" ? json(409, { ok: false, code: "seat_ambiguous" }) : delivered();
  expect(await send({ session: "ops-founder-tmux", text: "hello", host: "box4" }, "dev-lead@lab")).toMatchObject({ status: 200 });
  answer = async (call) => { if (call.method === "GET") throw failWith("ECONNRESET"); return delivered(); };
  expect(await send({ session: "ops-founder-tmux", text: "hello", host: "box4" }, "dev-lead@lab")).toMatchObject({ status: 200 });
  // A machine whose entry lists no seat isn't asked.
  calls = [];
  await send({ session: "ops-founder-tmux", text: "hello", host: "box2" }, "dev-lead@lab");
  expect(calls.map((c) => c.method)).toEqual(["POST"]);
});
