// Talk: a send to, and a capture of, a seat on another registered machine, through this daemon's own transport routes.
// That machine's /api/transport routes are faked here at the fetch boundary; this daemon's local transport is a stub that
// must not be used for a remote seat. No database is attached: a remote send writes nothing on this machine.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { transportRoutes } from "../src/routes/transport.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { isReadThroughPath } from "../src/domain/hosts/read-through.js";
import { requestNeverConnected } from "../src/domain/hosts/remote-daemon-http.js";

const REGISTRY = {
  hosts: [
    { id: "box2", transport: "http" as const, url: "http://box2.test:7433" },
    { id: "box3", transport: "ssh" as const, target: "box3.test" },
  ],
  pullReceivers: [],
};

interface Call { url: string; method: string; headers: Record<string, string>; body: Record<string, unknown> }
let calls: Call[];
let answer: (call: Call) => Promise<Response>;
let local: { resolveSessions: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; capture: ReturnType<typeof vi.fn> };
let app: Hono;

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
    c.set("hostRegistryLoader" as never, (() => ({ ok: true, registry: REGISTRY })) as never);
    c.set("remoteFetchImpl" as never, fakeFetch as never);
    await next();
  });
  app.route("/api/transport", transportRoutes());
});
afterEach(() => { setSelfHostId(null); });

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
