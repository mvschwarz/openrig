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
    // this relay doesn't type into lead-desk@team on box4; other seats there are as before.
    { id: "box4", transport: "http" as const, url: "http://box4.test:7433", typing_off: ["lead-desk@team"] },
    // The same seat listed by its tmux session name instead.
    { id: "box5", transport: "http" as const, url: "http://box5.test:7433", typing_off: ["lead-tmux"] },
    // A seat listed by its attached terminal's name, which has an "@" but isn't the seat's address.
    { id: "box6", transport: "http" as const, url: "http://box6.test:7433", typing_off: ["alice@laptop"] },
    // A seat whose address is its pod alone (logical id "lead", no member part after it).
    { id: "box7", transport: "http" as const, url: "http://box7.test:7433", typing_off: ["lead@team"] },
  ],
  pullReceivers: [],
};

interface Call { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown>; signal?: AbortSignal | null }
let calls: Call[];
let answer: (call: Call) => Promise<Response>;
let local: { resolveSessions: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; capture: ReturnType<typeof vi.fn>; broadcast: ReturnType<typeof vi.fn> };
let app: Hono;
let senderDb: Database.Database | undefined;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
/** The conversation a paired seat is bound to, as its own machine names it. */
const EXPECTED = { nodeId: "node-1", sessionName: "worker-a@team", runtime: "claude-code", nativeId: "conv-1" };
const failWith = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

beforeEach(() => {
  setSelfHostId("host-self");
  calls = [];
  answer = async () => json(200, { ok: true, sessionName: "dev-impl@lab", sent: true, verified: false });
  local = {
    resolveSessions: vi.fn(async () => ({ ok: false, code: "ambiguous", error: "two seats match" })),
    send: vi.fn(),
    capture: vi.fn(),
    broadcast: vi.fn(async () => ({ total: 0, sent: 0, failed: 0, results: [] })),
  };
  const fakeFetch = (async (url: string, init: RequestInit) => {
    const call = { url: String(url), method: String(init.method), headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}, signal: init.signal };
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
  for (const extra of [{ submitOnly: true }, { expectedIdentity: EXPECTED, expectedActivity: { eventSeq: 1, occupantGeneration: "g-1" } }]) {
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

// a seat on that machine's typing_off list gets no direct typing from this relay, in any send form.
it("refuses every form of send to a seat on that machine's typing_off list, sends nothing there, and doesn't echo the text", async () => {
  // typeWithoutChecking goes with dangerouslyInteract and a reason; alone it keeps its existing 400 before any host is read.
  for (const extra of [{}, { dangerouslyInteract: true, reason: "checking" }, { dangerouslyInteract: true, typeWithoutChecking: true, reason: "checking" }, { urgent: true, waitForIdleMs: 10 }]) {
    const out = await send({ session: "lead-desk@team", text: "private words", host: "box4", ...extra }, "sender-a@team");
    expect(out).toMatchObject({ status: 403, data: { ok: false, error: "protected_target", host: "box4", session: "lead-desk@team", sent: false } });
    expect(out.data.detail).toContain("Nothing was sent");
    expect(JSON.stringify(out.data)).not.toContain("private words");
  }
  // Unsigned, and with the seat name's own spacing, it's the same seat.
  expect(await send({ session: " lead-desk@team ", text: "private words", host: "box4" })).toMatchObject({ status: 403 });
  expect(calls).toHaveLength(0);
  expect(local.send).not.toHaveBeenCalled();
});

it("still sends to an unlisted seat on the same machine, and still captures a listed seat's screen", async () => {
  const other = await send({ session: "worker-a@team", text: "hello", host: "box4" }, "sender-a@team");
  expect(other).toMatchObject({ status: 200, data: { ok: true, outcome: "delivered" } });
  answer = async () => json(200, { ok: true, content: "screen" });
  const read = await capture({ session: "lead-desk@team", host: "box4" });
  expect(read).toMatchObject({ status: 200, data: { content: "screen", host: "box4" } });
  // That machine lists a seat, so it's asked which names it knows the requested one by, before the send; a capture isn't checked.
  expect(calls.map((c) => c.url)).toEqual(["http://box4.test:7433/api/seat/status/worker-a%40team",
    "http://box4.test:7433/api/transport/send", "http://box4.test:7433/api/transport/capture"]);
});

it("keeps the existing refusals of local-only options to another machine first, unchanged for a listed seat", async () => {
  for (const extra of [{ submitOnly: true }, { expectedIdentity: EXPECTED, expectedActivity: { eventSeq: 1, occupantGeneration: "g-1" } }]) {
    const out = await send({ session: "lead-desk@team", text: "hello", host: "box4", ...extra }, "sender-a@team");
    expect(out).toMatchObject({ status: 400, data: { reason: "remote_send_unsupported_option" } });
  }
  expect(calls).toHaveLength(0);
});

// A checked send to another machine's seat: that machine's own checked send answers it, as it answers a local one.
it("a checked send goes to that machine's send-expected with its delivery id and expected conversation, and its receipt comes back", async () => {
  answer = async () => json(200, { ok: true, sessionName: "worker-a@team", sent: true, verified: false,
    identityContract: 1, checkedIdentity: EXPECTED, outboxIds: ["studio-1"] });
  const out = await send({ session: "worker-a@team", text: "Which audience?", host: "box2", deliveryId: "studio-1", expectedIdentity: EXPECTED }, "sender-a@team");
  expect(out.status).toBe(200);
  expect(out.data).toMatchObject({ ok: true, host: "box2", outcome: "delivered", identityContract: 1, checkedIdentity: EXPECTED, outboxIds: ["studio-1"] });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("http://box2.test:7433/api/transport/send-expected");
  expect(calls[0]!.body).toMatchObject({ session: "worker-a@team", deliveryId: "studio-1", expectedIdentity: EXPECTED, exactText: "Which audience?" });
  expect(calls[0]!.headers["X-OpenRig-Session"]).toBe("sender-a@team@host-self");
  expect(local.send).not.toHaveBeenCalled();
});

it("this machine's own checked-send path forwards the same way", async () => {
  const res = await app.request("/api/transport/send-expected", { method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender-a@team" },
    body: JSON.stringify({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-2", expectedIdentity: EXPECTED }) });
  expect(res.status).toBe(200);
  expect(calls.map((c) => c.url)).toEqual(["http://box2.test:7433/api/transport/send-expected"]);
  expect(calls[0]!.body).toMatchObject({ deliveryId: "studio-2", expectedIdentity: EXPECTED });
});

it("a delivery id without an expected conversation goes to that machine's own send route", async () => {
  const out = await send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-3" }, "sender-a@team");
  expect(out).toMatchObject({ status: 200, data: { ok: true, outcome: "delivered" } });
  expect(calls.map((c) => c.url)).toEqual(["http://box2.test:7433/api/transport/send"]);
  expect(calls[0]!.body).toMatchObject({ deliveryId: "studio-3" });
  expect(calls[0]!.body).not.toHaveProperty("expectedIdentity");
});

it("a plain send to another machine carries no delivery id or expected conversation", async () => {
  await send({ session: "worker-a@team", text: "hello", host: "box2" }, "sender-a@team");
  expect(calls[0]!.url).toBe("http://box2.test:7433/api/transport/send");
  expect(calls[0]!.body).not.toHaveProperty("deliveryId");
  expect(calls[0]!.body).not.toHaveProperty("expectedIdentity");
});

it("an invalid expected conversation is refused here, before any connection", async () => {
  const out = await send({ session: "worker-a@team", text: "hello", host: "box2", expectedIdentity: { nodeId: "n" } }, "sender-a@team");
  expect(out).toMatchObject({ status: 400, data: { reason: "invalid_expected_identity" } });
  expect(calls).toHaveLength(0);
});

it("an older machine without a checked send answers 404, and nothing was sent: said so, not as a refusal of the seat", async () => {
  answer = async (call) => json(404, { error: "not_found", path: new URL(call.url).pathname });
  const out = await send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-4", expectedIdentity: EXPECTED }, "sender-a@team");
  expect(out).toMatchObject({ status: 409, data: { ok: false, host: "box2", outcome: "unsupported", sent: false, reason: "remote_checked_send_unsupported" } });
  expect(out.data.error).toMatch(/without a checked send, so nothing was sent/);
  expect(calls).toHaveLength(1);
  // A missing seat on a current machine is that machine's own refusal, as before.
  answer = async () => json(404, { ok: false, reason: "session_missing", error: "Session 'worker-b@team' not found" });
  const missing = await send({ session: "worker-b@team", text: "hello", host: "box2", deliveryId: "studio-5", expectedIdentity: { ...EXPECTED, sessionName: "worker-b@team" } }, "sender-a@team");
  expect(missing.data).toMatchObject({ outcome: "refused", remoteStatus: 404 });
});

it("a repeat under a delivery id is that machine's answer, with what it means for the person; nothing is typed here", async () => {
  for (const [reason, says] of [
    ["delivery_already_attempted", /^This request typed nothing\. That machine has an earlier send under this delivery id that may already have been typed, or may still be in progress: check its own result, the seat's conversation and its input line\. Don't send it again under a new delivery id because it isn't in the conversation yet; a new id is a separate, second input, not a retry\. sent:false and inputPhase here describe this request, not the earlier send\.$/],
    ["delivery_identity_conflict", /Nothing was typed: that machine has a different message, or another conversation, under this delivery id/],
  ] as const) {
    answer = async () => json(409, { ok: false, sent: false, inputPhase: "not_reached", reason, identityContract: 1, outboxIds: ["studio-6"] });
    const out = await send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-6", expectedIdentity: EXPECTED }, "sender-a@team");
    expect(out.data, reason).toMatchObject({ ok: false, outcome: "refused", remoteStatus: 409, remote: { reason } });
    expect(out.status, reason).toBe(409);
    expect(out.data.guidance, reason).toMatch(says);
  }
  // A reason that names no repeat, even one that's a property name, carries no such guidance.
  for (const reason of ["expected_identity_mismatch", "constructor"]) {
    answer = async () => json(409, { ok: false, sent: false, inputPhase: "not_reached", reason });
    const other = await send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-6", expectedIdentity: EXPECTED }, "sender-a@team");
    expect(other.data, reason).not.toHaveProperty("guidance");
    expect(other.status, reason).toBe(409);
  }
  // Without a delivery id, the same refusal carries no such guidance.
  answer = async () => json(409, { ok: false, sent: false, inputPhase: "not_reached", reason: "delivery_identity_conflict" });
  const plain = await send({ session: "worker-a@team", text: "hello", host: "box2" }, "sender-a@team");
  expect(plain.data).not.toHaveProperty("guidance");
  // A send without an expected conversation keeps the 502 every other refusal has.
  expect(plain.status).toBe(502);
  expect(local.send).not.toHaveBeenCalled();
});

it("a checked send that machine refused before any input answers its 409; every other answer keeps its status", async () => {
  const checkedSend = () => send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-7", expectedIdentity: EXPECTED }, "sender-a@team");
  answer = async () => json(409, { ok: false, sent: false, inputPhase: "not_reached", reason: "draft_input_busy" });
  expect(await checkedSend()).toMatchObject({ status: 409, data: { ok: false, outcome: "refused", remoteStatus: 409, remote: { reason: "draft_input_busy" } } });
  // A 409 that may have typed stays unconfirmed; one that doesn't say it reached no input stays the 502 refusal it was.
  answer = async () => json(409, { ok: false, inputPhase: "attempted", reason: "delivery_indeterminate" });
  expect(await checkedSend()).toMatchObject({ status: 202, data: { outcome: "unconfirmed", remoteStatus: 409 } });
  answer = async () => json(409, { ok: false, reason: "delivery_indeterminate" });
  expect(await checkedSend()).toMatchObject({ status: 502, data: { outcome: "refused", remoteStatus: 409 } });
  // Another refusal status, a refused credential, and a machine without the checked route keep theirs.
  answer = async () => json(400, { ok: false, sent: false, inputPhase: "not_reached", reason: "invalid_wait_for_idle" });
  expect(await checkedSend()).toMatchObject({ status: 502, data: { outcome: "refused", remoteStatus: 400 } });
  answer = async () => json(401, { error: "unauthorized" });
  expect(await checkedSend()).toMatchObject({ status: 502, data: { outcome: "auth-failed", remoteStatus: 401 } });
  answer = async () => json(404, { ok: false, error: "not_found" });
  expect(await checkedSend()).toMatchObject({ status: 409, data: { outcome: "unsupported", reason: "remote_checked_send_unsupported" } });
  expect(local.send).not.toHaveBeenCalled();
});

it("a checked send whose answer is lost on the way back is unconfirmed, never failed", async () => {
  answer = async () => { throw failWith("ECONNRESET"); };
  const out = await send({ session: "worker-a@team", text: "hello", host: "box2", deliveryId: "studio-7", expectedIdentity: EXPECTED }, "sender-a@team");
  expect(out).toMatchObject({ status: 202, data: { ok: false, outcome: "unconfirmed" } });
});

// A broadcast naming another machine is that machine's to resolve and send, with this relay's typing_off list held.
const broadcast = async (body: Record<string, unknown>, sender?: string) => {
  const res = await app.request("/api/transport/broadcast", { method: "POST",
    headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": sender } : {}) }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() as Record<string, any> };
};
const fanned = (...seats: string[]) => async () => json(200, { total: seats.length, sent: seats.length, failed: 0,
  results: seats.map((sessionName) => ({ ok: true, sessionName, sent: true })) });

it("a broadcast naming another machine goes to that machine's own broadcast route, never to a rig of that name here", async () => {
  answer = fanned("worker-a@other", "worker-b@other");
  const out = await broadcast({ rig: "other", text: "standup in 5", host: "box2" }, "sender-a@team");
  expect(out).toMatchObject({ status: 200, data: { host: "box2", total: 2, sent: 2, failed: 0 } });
  expect(out.data.results.map((r: { sessionName: string }) => r.sessionName)).toEqual(["worker-a@other", "worker-b@other"]);
  expect(calls).toHaveLength(1);
  expect([calls[0]!.method, calls[0]!.url]).toEqual(["POST", "http://box2.test:7433/api/transport/broadcast"]);
  expect(calls[0]!.headers).toMatchObject({ "X-OpenRig-Session": "sender-a@team@host-self", "X-OpenRig-Relay": "host-self" });
  expect(calls[0]!.body).toMatchObject({ rig: "other", text: "standup in 5" });
  // A raw broadcast stays raw there, and the host isn't carried.
  expect(calls[0]!.body).not.toHaveProperty("envelopeSender");
  expect(calls[0]!.body).not.toHaveProperty("host");
  expect(local.broadcast).not.toHaveBeenCalled();
});

it("an enveloped fan-out asks that machine for the envelope; its From: comes from the relayed header, or none when unsigned", async () => {
  answer = fanned("worker-a@other");
  await broadcast({ sessions: ["worker-a@other"], text: "hello", host: "box2", envelopeSender: "claimed@other" }, "sender-a@team");
  await broadcast({ sessions: ["worker-a@other"], text: "hello", host: "box2", envelopeSender: "claimed@other" });
  expect(calls[0]!.body).toMatchObject({ sessions: ["worker-a@other"], envelopeSender: "sender-a@team@host-self" });
  expect(calls[1]!.headers).not.toHaveProperty("X-OpenRig-Session");
  expect(calls[1]!.body.envelopeSender).toBe("unknown");
  expect(JSON.stringify(calls)).not.toContain("claimed@other");
});

it("leaves a named seat on that machine's typing_off list out, says so for that seat, and sends to the rest", async () => {
  answer = fanned("worker-a@team");
  const out = await broadcast({ sessions: ["lead-desk@team", "worker-a@team"], text: "private words", host: "box4" }, "sender-a@team");
  // The unlisted name is looked up for the seat's other names first (this fake answers it with no names).
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0]!.body.sessions).toEqual(["worker-a@team"]);
  expect(out).toMatchObject({ status: 200, data: { host: "box4", total: 2, sent: 1, failed: 1 } });
  expect(out.data.results).toContainEqual(expect.objectContaining({ ok: false, sessionName: "lead-desk@team", sent: false,
    inputPhase: "not_reached", reason: "protected_target" }));
  expect(JSON.stringify(out.data)).not.toContain("private words");

  calls = [];
  const only = await broadcast({ sessions: ["lead-desk@team"], text: "private words", host: "box4" }, "sender-a@team");
  expect(only).toMatchObject({ status: 200, data: { total: 1, sent: 0, failed: 1 } });
  expect(calls).toHaveLength(0);
});

it.each([
  [{ rig: "team" }, "rig 'team'"],
  [{ pod: "lead", rig: "team" }, "pod 'lead' in rig 'team'"],
  [{ pod: "lead" }, "pod 'lead'"],
  [{}, "every seat"],
])("sends nothing when a broadcast there could reach a listed seat, and says why: %j", async (scope, what) => {
  const out = await broadcast({ ...scope, text: "private words", host: "box4" }, "sender-a@team");
  expect(out).toMatchObject({ status: 403, data: { ok: false, host: "box4", sent: 0, error: "protected_target" } });
  expect(out.data.detail).toContain("Nothing was sent to box4");
  expect(out.data.detail).toContain(`a broadcast to ${what}`);
  expect(out.data.detail).toContain("lead-desk@team");
  expect(JSON.stringify(out.data)).not.toContain("private words");
  // Only that machine's seat status was asked, for a rig or pod (here it can't place the seat, so its address decides).
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  expect(local.broadcast).not.toHaveBeenCalled();
});

it("a rig on that machine with no listed seat is broadcast as usual", async () => {
  answer = fanned("worker-a@other");
  expect(await broadcast({ rig: "other", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200, data: { sent: 1 } });
  expect(calls.map((c) => c.url)).toEqual(["http://box4.test:7433/api/seat/status/lead-desk%40team", "http://box4.test:7433/api/transport/broadcast"]);
});

it("a relayed broadcast that may have run is unconfirmed, never failed; one that never connected sent nothing", async () => {
  answer = async () => { throw failWith("ECONNRESET"); };
  const reset = await broadcast({ rig: "other", text: "hello", host: "box2" }, "sender-a@team");
  expect(reset).toMatchObject({ status: 202, data: { ok: false, host: "box2", outcome: "unconfirmed" } });
  expect(reset.data.guidance).toContain("Don't send the whole broadcast again");

  answer = async () => json(500, { error: "fan-out stopped" });
  expect(await broadcast({ rig: "other", text: "hello", host: "box2" })).toMatchObject({ status: 202, data: { outcome: "unconfirmed", remoteStatus: 500 } });

  answer = async () => new Response("not JSON", { status: 200 });
  expect(await broadcast({ rig: "other", text: "hello", host: "box2" })).toMatchObject({ status: 202, data: { outcome: "unconfirmed" } });

  answer = async () => { throw failWith("ECONNREFUSED"); };
  const refused = await broadcast({ rig: "other", text: "hello", host: "box2" });
  expect(refused).toMatchObject({ status: 502, data: { ok: false, outcome: "unavailable" } });
  expect(refused.data.error).toContain("nothing was sent there");

  answer = async () => json(400, { error: "Missing required field: text" });
  expect(await broadcast({ rig: "other", text: "hello", host: "box2" })).toMatchObject({ status: 502, data: { outcome: "refused", remoteStatus: 400 } });

  answer = async () => json(401, { error: "unauthorized" });
  expect(await broadcast({ rig: "other", text: "hello", host: "box2" })).toMatchObject({ status: 502, data: { outcome: "auth-failed", remoteStatus: 401 } });
  expect(local.broadcast).not.toHaveBeenCalled();
});

// That machine's sign-it warning for an unsigned broadcast names a declared-sender `rig queue create --destination <seat>`.
// Run where this answer is read, it would make the task on this machine, so the relay gives the relayed form instead, as a
// relayed send's notice is, keeping "Held for delivery" when nothing has arrived there yet.
it("an unsigned relayed broadcast's sign-it warning never tells this machine's reader to create the task here", async () => {
  const signIt = "Delivered without sender identity: this request carried no X-OpenRig-Session header, so your recipient has no way "
    + "of knowing who sent it. Follow up and sign it: send it as a declared sender, `rig queue create --source <you>@external "
    + "--destination <seat> --summary \"<one line>\" --body-file <file>`.";
  const result = (sent: boolean, warning: string) => async () => json(200, { total: 1, sent: sent ? 1 : 0, failed: 0,
    results: [{ ok: true, sessionName: "worker-a@other", sent }], warning });
  answer = result(true, signIt);
  const delivered = await broadcast({ sessions: ["worker-a@other"], text: "hello", host: "box2" });
  expect(delivered).toMatchObject({ status: 200, data: { host: "box2", sent: 1 } });
  expect(delivered.data.warning).toMatch(/^Delivered without sender identity/);
  expect(delivered.data.warning).toContain("rig attach --self");
  expect(delivered.data.warning).not.toContain("rig queue create");

  answer = result(false, signIt.replace(/^Delivered/, "Held for delivery"));
  const held = await broadcast({ rig: "other", text: "hello", host: "box2" });
  expect(held.data.warning).toMatch(/^Held for delivery without sender identity/);
  expect(held.data.warning).not.toContain("rig queue create");

  // A partial answer rides as `remote` on the unconfirmed path: the same relayed form there.
  answer = async () => json(500, { error: "fan-out stopped", sent: 1, warning: signIt });
  const partial = await broadcast({ rig: "other", text: "hello", host: "box2" });
  expect(partial).toMatchObject({ status: 202, data: { outcome: "unconfirmed", remote: { error: "fan-out stopped" } } });
  expect(JSON.stringify(partial.data)).not.toContain("rig queue create");

  // A signed broadcast gets no sign-it warning there; any warning it has is that machine's own, left as given.
  answer = result(true, "Seat worker-a@other was busy; sent after it went idle.");
  const signed = await broadcast({ sessions: ["worker-a@other"], text: "hello", host: "box2" }, "sender-a@team");
  expect(signed.data.warning).toBe("Seat worker-a@other was busy; sent after it went idle.");
});

it("an unknown or ssh-registered machine is refused before any connection; the existing 400s come first", async () => {
  expect(await broadcast({ rig: "other", text: "hello", host: "box9" })).toMatchObject({ status: 404, data: { error: "unknown_host" } });
  expect(await broadcast({ rig: "other", text: "hello", host: "box3" })).toMatchObject({ status: 409, data: { error: "unsupported_transport" } });
  expect(await broadcast({ rig: "other", host: "box2" })).toMatchObject({ status: 400 });
  expect(await broadcast({ rig: "other", text: "hello", host: "box2", typeWithoutChecking: true })).toMatchObject({ status: 400 });
  expect(calls).toHaveLength(0);
  expect(local.broadcast).not.toHaveBeenCalled();
});

it("no host, or one naming this machine, is today's local broadcast", async () => {
  for (const host of [undefined, "local", "host-self"]) {
    local.broadcast.mockClear();
    const out = await broadcast({ rig: "other", text: "hello", ...(host ? { host } : {}) }, "sender-a@team");
    expect(out.status).toBe(200);
    expect(local.broadcast).toHaveBeenCalledTimes(1);
    expect(local.broadcast.mock.calls[0]![0]).toEqual({ rig: "other" });
  }
  expect(calls).toHaveLength(0);
});

// #4692 r1: the choice follows the seat. That machine knows a seat by its address and by its tmux session, and its transport
// delivers to the seat under either, so a listed seat is refused under both, whichever one the list names.
const LEAD = { rig_name: "team", logical_id: "lead.desk", current_occupant: "lead-tmux" };
const WORKER = { rig_name: "team", logical_id: "worker.a", current_occupant: "worker-tmux" };
const withSeats = (seats: Record<string, Record<string, unknown>>, rest: (call: Call) => Promise<Response>) => async (call: Call) => {
  const named = /\/api\/seat\/status\/([^/?]+)$/.exec(call.url);
  if (!named) return rest(call);
  const seat = seats[decodeURIComponent(named[1]!)];
  return seat ? json(200, seat) : json(404, { ok: false, code: "seat_not_found" });
};
const delivered = async () => json(200, { ok: true, sent: true });

it("refuses a listed seat under the other name that machine knows it by, whichever name the list has", async () => {
  answer = withSeats({ "lead-tmux": LEAD, "lead-desk@team": LEAD }, delivered);
  // Listed by its address, named by its tmux session.
  const byTmux = await send({ session: "lead-tmux", text: "private words", host: "box4" }, "sender-a@team");
  expect(byTmux).toMatchObject({ status: 403, data: { error: "protected_target", session: "lead-tmux", sent: false } });
  // Listed by its tmux session, named by its address.
  const byAddress = await send({ session: "lead-desk@team", text: "private words", host: "box5" }, "sender-a@team");
  expect(byAddress).toMatchObject({ status: 403, data: { error: "protected_target", session: "lead-desk@team", sent: false } });
  // Only the lookups went out: nothing was sent, and the text isn't echoed.
  expect(calls.map((c) => [c.method, c.url])).toEqual([
    ["GET", "http://box4.test:7433/api/seat/status/lead-tmux"],
    ["GET", "http://box5.test:7433/api/seat/status/lead-desk%40team"]]);
  expect(JSON.stringify([byTmux.data, byAddress.data])).not.toContain("private words");
  // Every send form, as for the listed name.
  for (const extra of [{ dangerouslyInteract: true, reason: "checking" }, { dangerouslyInteract: true, typeWithoutChecking: true, reason: "checking" }]) {
    expect(await send({ session: "lead-tmux", text: "private words", host: "box4", ...extra }, "sender-a@team")).toMatchObject({ status: 403 });
  }
});

it("still sends to an unlisted seat named by its tmux session, and when that machine can't say whose name it is", async () => {
  answer = withSeats({ "worker-tmux": WORKER }, delivered);
  expect(await send({ session: "worker-tmux", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200, data: { outcome: "delivered" } });
  // A name it doesn't know: the name asked decides.
  expect(await send({ session: "other-tmux", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
  // A name that matches two seats there, and a lookup that fails: not knowing refuses nothing.
  answer = async (call) => call.method === "GET" ? json(409, { ok: false, code: "seat_ambiguous" }) : delivered();
  expect(await send({ session: "lead-tmux", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
  answer = async (call) => { if (call.method === "GET") throw failWith("ECONNRESET"); return delivered(); };
  expect(await send({ session: "lead-tmux", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
  // A machine whose entry lists no seat isn't asked.
  calls = [];
  await send({ session: "lead-tmux", text: "hello", host: "box2" }, "sender-a@team");
  expect(calls.map((c) => c.method)).toEqual(["POST"]);
});

// A broadcast holds the same choice for a seat known by two names (#4692 r1): left out by either name, and a rig broadcast that
// could reach a seat listed by its tmux session name sends nothing.
it("leaves a named seat out under the other name that machine knows it by, and asks only about names that aren't listed", async () => {
  answer = withSeats({ "lead-tmux": LEAD, "worker-tmux": WORKER }, fanned("worker-tmux"));
  const out = await broadcast({ sessions: ["lead-tmux", "worker-tmux"], text: "private words", host: "box4" }, "sender-a@team");
  expect(out).toMatchObject({ status: 200, data: { total: 2, sent: 1, failed: 1 } });
  expect(out.data.results).toContainEqual(expect.objectContaining({ sessionName: "lead-tmux", sent: false, reason: "protected_target" }));
  expect(calls.filter((c) => c.method === "POST").map((c) => c.body.sessions)).toEqual([["worker-tmux"]]);
  expect(JSON.stringify(out.data)).not.toContain("private words");
});

it("a rig broadcast that could reach a seat listed by its tmux session name sends nothing; another rig, or a seat it can't place, goes", async () => {
  answer = withSeats({ "lead-tmux": LEAD }, fanned("worker-a@other"));
  const ops = await broadcast({ rig: "team", text: "private words", host: "box5" }, "sender-a@team");
  expect(ops).toMatchObject({ status: 403, data: { error: "protected_target", sent: 0 } });
  expect(ops.data.detail).toContain("lead-tmux");
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  expect(await broadcast({ rig: "other", text: "hello", host: "box5" }, "sender-a@team")).toMatchObject({ status: 200, data: { sent: 1 } });
  // A whole-machine broadcast reaches every listed seat, whatever its rig: nothing is sent, and nothing needs looking up.
  calls = [];
  expect(await broadcast({ text: "private words", host: "box5" }, "sender-a@team")).toMatchObject({ status: 403 });
  expect(calls).toHaveLength(0);
  // That machine can't place the listed name: not knowing refuses nothing.
  answer = async (call) => call.method === "GET" ? json(404, { ok: false, code: "seat_not_found" }) : fanned("worker-a@team")();
  expect(await broadcast({ rig: "team", text: "hello", host: "box5" }, "sender-a@team")).toMatchObject({ status: 200, data: { sent: 1 } });
});

// #4718 r2 F1: a listed seat's rig and pod come from that machine's own record of the seat, never from the spelling of the
// listed name. An attached terminal's name can carry an "@" while its seat is in another rig.
const ATTACHED = { rig_name: "team", logical_id: "ops.alice", current_occupant: "alice@laptop" };

it("a rig or pod broadcast holds a seat listed by its attached terminal's name, by the rig and pod that machine places it in", async () => {
  answer = withSeats({ "alice@laptop": ATTACHED }, fanned("worker-a@team"));
  for (const scope of [{ rig: "team" }, { pod: "ops", rig: "team" }, { pod: "ops" }]) {
    const out = await broadcast({ ...scope, text: "private words", host: "box6" }, "sender-a@team");
    expect(out).toMatchObject({ status: 403, data: { error: "protected_target", sent: 0 } });
    expect(out.data.detail).toContain("alice@laptop");
  }
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  expect(calls.map((c) => c.url)).toContain("http://box6.test:7433/api/seat/status/alice%40laptop");
  // The name's "@" part isn't a rig there, and another pod in the seat's rig doesn't reach it: both go.
  expect(await broadcast({ rig: "laptop", text: "hello", host: "box6" }, "sender-a@team")).toMatchObject({ status: 200, data: { sent: 1 } });
  expect(await broadcast({ pod: "dev", rig: "team", text: "hello", host: "box6" }, "sender-a@team")).toMatchObject({ status: 200, data: { sent: 1 } });
  expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
});

it("when that machine can't place a listed seat, an ordinary address decides its rig and pod; any other name isn't counted", async () => {
  answer = async (call) => call.method === "GET" ? json(404, { ok: false, code: "seat_not_found" }) : fanned("worker-a@team")();
  // lead-desk@team on box4: in rig team, and its address starts with pod "lead".
  expect(await broadcast({ pod: "lead", rig: "team", text: "private words", host: "box4" }, "sender-a@team")).toMatchObject({ status: 403 });
  expect(await broadcast({ pod: "ops", rig: "team", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
  // lead-tmux on box5 isn't an address: not knowing refuses nothing.
  expect(await broadcast({ pod: "lead", text: "hello", host: "box5" }, "sender-a@team")).toMatchObject({ status: 200 });
});

// #4718 r2 F2: with a wait, a caller that goes away stops the request to that machine, whose own fan-out then doesn't type into
// a seat it hadn't started on. Without one, the request runs on, as a local fan-out does.
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

it("a waiting broadcast's caller going away cancels the request to that machine", async () => {
  answer = (call) => new Promise((_resolve, reject) => {
    const stop = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    if (call.signal?.aborted) stop(); else call.signal?.addEventListener("abort", stop, { once: true });
  });
  const caller = new AbortController();
  const pending = app.request("/api/transport/broadcast", { method: "POST", signal: caller.signal,
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender-a@team" },
    body: JSON.stringify({ sessions: ["worker-a@other"], text: "hello", host: "box2", waitForIdleMs: 60_000 }) });
  await settle();
  const post = calls.find((c) => c.method === "POST")!;
  expect(post.body).toMatchObject({ waitForIdleMs: 60_000 });
  expect(post.signal?.aborted).toBe(false);
  caller.abort();
  const res = await pending;
  expect(post.signal?.aborted).toBe(true);
  expect(res.status).toBe(202);
});

it("a broadcast without a wait runs on at that machine after its caller goes away", async () => {
  let finish!: () => void;
  answer = () => new Promise((resolve) => { finish = () => resolve(json(200, { total: 1, sent: 1, failed: 0,
    results: [{ ok: true, sessionName: "worker-a@other", sent: true }] })); });
  const caller = new AbortController();
  const pending = app.request("/api/transport/broadcast", { method: "POST", signal: caller.signal,
    headers: { "Content-Type": "application/json", "X-OpenRig-Session": "sender-a@team" },
    body: JSON.stringify({ sessions: ["worker-a@other"], text: "hello", host: "box2" }) });
  await settle();
  caller.abort();
  await settle();
  const post = calls.find((c) => c.method === "POST")!;
  expect(post.signal?.aborted).toBe(false);
  finish();
  const res = await pending;
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ host: "box2", sent: 1 });
});

// #4718 r3: two ways the group check could miss a listed seat that machine's pod broadcast still reaches.
it("reads an empty rig as no rig, as that machine's pod broadcast does, by its seat record and by an ordinary address", async () => {
  // By that machine's seat record (lead-desk@team is in pod lead of rig team).
  answer = withSeats({ "lead-desk@team": LEAD }, fanned("worker-a@other"));
  expect(await broadcast({ pod: "lead", rig: "", text: "private words", host: "box4" }, "sender-a@team")).toMatchObject({ status: 403 });
  expect(await broadcast({ pod: "lead", rig: "other", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
  // When that machine can't place it, by the listed address.
  answer = async (call) => call.method === "GET" ? json(404, { ok: false, code: "seat_not_found" }) : fanned("worker-a@other")();
  expect(await broadcast({ pod: "lead", rig: "", text: "private words", host: "box4" }, "sender-a@team")).toMatchObject({ status: 403 });
  expect(await broadcast({ pod: "lead", rig: "other", text: "hello", host: "box4" }, "sender-a@team")).toMatchObject({ status: 200 });
});

it("counts a listed address whose member part is the pod itself (lead@team for pod lead) when that machine can't place it", async () => {
  answer = async (call) => call.method === "GET" ? json(404, { ok: false, code: "seat_not_found" }) : fanned("worker-a@team")();
  const held = await broadcast({ pod: "lead", rig: "team", text: "private words", host: "box7" }, "sender-a@team");
  expect(held).toMatchObject({ status: 403, data: { error: "protected_target" } });
  expect(held.data.detail).toContain("lead@team");
  expect(await broadcast({ pod: "lead", text: "private words", host: "box7" }, "sender-a@team")).toMatchObject({ status: 403 });
  expect(await broadcast({ pod: "ops", rig: "team", text: "hello", host: "box7" }, "sender-a@team")).toMatchObject({ status: 200 });
});
