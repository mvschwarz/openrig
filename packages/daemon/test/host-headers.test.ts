import { describe, it, expect, vi } from "vitest";
import { readHostHeaders, redirectWithHeaders } from "../src/domain/hosts/host-headers.js";
import { remoteJsonRequest, remoteRawRequest } from "../src/domain/hosts/remote-daemon-http.js";
import { remoteTerminalReach } from "../src/domain/hosts/remote-terminal.js";
import type { HttpHostEntry } from "../src/domain/hosts/hosts-registry-reader.js";

// A host's extra request headers (hosts.yaml headers_file): sent to that host's URL only, never followed through a
// redirect, and never put in a result or error. CANARY stands for a service-token value.
const CANARY = "canary-secret-7f3a";
const FILE = "/secrets/host-gw.headers";
const HEADERS_TEXT = `CF-Access-Client-Id: client.id\nCF-Access-Client-Secret: ${CANARY}\n`;
const HOST: HttpHostEntry = { id: "gw", transport: "http", url: "https://gw.example/", bearer_env: "T", headers_file: FILE };
const ENV = { T: "tok-1" };
const files = (text: string) => (path: string) => { if (path === FILE) return text; throw new Error("ENOENT"); };

type Captured = { url: string; init: RequestInit };
function fetchStub(status: number, calls: Captured[], location?: string) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(status >= 300 && status < 400 ? "" : JSON.stringify({ ok: true }), {
      status, headers: { "Content-Type": "application/json", ...(location ? { Location: location } : {}) },
    });
  }) as typeof fetch;
}
const sentHeaders = (call: Captured) => call.init.headers as Record<string, string>;

describe("readHostHeaders: the headers file's grammar", () => {
  it("reads Name: value lines, skipping blank ones", () => {
    expect(readHostHeaders({ id: "gw", headers_file: FILE }, files(`\n${HEADERS_TEXT}\n\n`))).toEqual({ ok: true,
      headers: { "CF-Access-Client-Id": "client.id", "CF-Access-Client-Secret": CANARY } });
    expect(readHostHeaders({ id: "gw" })).toEqual({ ok: true, headers: {} });
  });

  it.each([
    ["Authorization: Bearer x", "line 1 can't set Authorization: the request sets it"],
    ["host: elsewhere", "line 1 can't set host"],
    ["Content-Type: text/plain", "line 1 can't set Content-Type"],
    ["Content-Length: 3", "line 1 can't set Content-Length"],
    ["X-OpenRig-Session: someone@else", "line 1 can't set X-OpenRig-Session"],
    [`A: 1\nnot a header ${CANARY}`, "line 2 must be Name: value"],
    [`A: 1\na: ${CANARY}`, "names a twice"],
    ["\n\n", "has no headers"],
  ])("refuses %j, naming only the file and line", (text, said) => {
    const result = readHostHeaders({ id: "gw", headers_file: FILE }, files(text));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toContain(said);
    expect(result.detail).toContain(FILE);
    expect(result.detail).not.toContain(CANARY);
  });

  it("a reverse host's file still sends the door's pass; another name is left out and said once, by file, line and header, never the value; an http host keeps every header", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reverse = { id: "mini", headers_file: FILE, headers_carried: ["Openrig-Door-Pass"] };
      expect(readHostHeaders(reverse, files("openrig-door-pass: p1\n"))).toEqual({ ok: true, headers: { "openrig-door-pass": "p1" } });
      const note = `headers file ${FILE} line 2 sets X-Access-Token, which doesn't reach host mini: its channel carries only Openrig-Door-Pass from this file, so X-Access-Token is left out`;
      const kept = readHostHeaders(reverse, files(`Openrig-Door-Pass: p1\nX-Access-Token: ${CANARY}\n`));
      expect(kept).toEqual({ ok: true, headers: { "Openrig-Door-Pass": "p1" }, ignored: [note] });
      // Read again for the next request: the pass still goes, and the warning isn't repeated.
      expect(readHostHeaders(reverse, files(`Openrig-Door-Pass: p1\nX-Access-Token: ${CANARY}\n`))).toEqual(kept);
      expect(warn.mock.calls).toEqual([[`warning: ${note}`]]);
      expect(JSON.stringify([kept, warn.mock.calls])).not.toContain(CANARY);
      // With no pass in it, the file goes on as before this check: nothing the channel carries is sent, and nothing is refused.
      expect(readHostHeaders(reverse, files(`X-Other: ${CANARY}\n`))).toMatchObject({ ok: true, headers: {} });
      expect(readHostHeaders({ id: "gw", headers_file: FILE }, files(`X-Access-Token: ${CANARY}\n`)).ok).toBe(true);
    } finally { warn.mockRestore(); }
  });

  it("a file it can't read fails, naming the path", () => {
    expect(readHostHeaders({ id: "gw", headers_file: "/missing" }, files(""))).toEqual({ ok: false, detail: "headers file /missing not readable for host gw" });
  });

  it("doesn't follow a redirect whenever there are headers, keeping a caller's own error choice", () => {
    expect(redirectWithHeaders({}, undefined)).toBeUndefined();
    expect(redirectWithHeaders({}, "manual")).toBe("manual");
    expect(redirectWithHeaders({ A: "1" }, undefined)).toBe("manual");
    expect(redirectWithHeaders({ A: "1" }, "follow")).toBe("manual");
    expect(redirectWithHeaders({ A: "1" }, "error")).toBe("error");
    // A configured file that was read keeps a redirect unfollowed even when nothing from it is sent (a reverse host's file with no pass).
    expect(redirectWithHeaders({}, undefined, true)).toBe("manual");
    expect(redirectWithHeaders({}, "error", true)).toBe("error");
  });
});

describe("the daemon's requests to a host send its headers there, and follow no redirect with them", () => {
  it("a JSON request carries the bearer and the headers, without following a redirect", async () => {
    const calls: Captured[] = [];
    const res = await remoteJsonRequest(HOST, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, readFile: files(HEADERS_TEXT), fetchImpl: fetchStub(200, calls) });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://gw.example/api/ps");
    expect(sentHeaders(calls[0]!)).toMatchObject({ Authorization: "Bearer tok-1", "CF-Access-Client-Id": "client.id", "CF-Access-Client-Secret": CANARY });
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("a redirect (an access gateway's login) is reported, not followed, and no value shows", async () => {
    const calls: Captured[] = [];
    const res = await remoteJsonRequest(HOST, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, readFile: files(HEADERS_TEXT),
      fetchImpl: fetchStub(302, calls, "https://login.example/") });
    expect(calls).toHaveLength(1);
    expect(res).toMatchObject({ ok: false, kind: "http", status: 302, detail: "redirected (HTTP 302); not followed, so this host's extra headers didn't go to another address" });
    expect(JSON.stringify(res)).not.toContain(CANARY);
  });

  it("a file that can't be used stops the request before anything is sent", async () => {
    const calls: Captured[] = [];
    const res = await remoteJsonRequest(HOST, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, readFile: files(`Authorization: ${CANARY}`), fetchImpl: fetchStub(200, calls) });
    expect(calls).toHaveLength(0);
    expect(res).toMatchObject({ ok: false, kind: "bearer" });
    expect(JSON.stringify(res)).not.toContain(CANARY);
  });

  it("a host without a headers file is unchanged: no extra headers, fetch's own redirect handling", async () => {
    const calls: Captured[] = [];
    const { headers_file: _none, ...plain } = HOST;
    await remoteJsonRequest(plain, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, fetchImpl: fetchStub(200, calls) });
    expect(Object.keys(sentHeaders(calls[0]!))).toEqual(["Authorization"]);
    expect(calls[0]!.init.redirect).toBeUndefined();
  });

  // A reverse host's file is read for each request; with no door pass in it the filter leaves nothing to send, and a door's 302 to its
  // login page must still come back unfollowed, never followed into a 200 (A9QPS).
  it("a reverse host's file with no pass still follows no redirect; with the pass, and with no file, as before", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reverse: HttpHostEntry = { ...HOST, id: "mini", headers_carried: ["Openrig-Door-Pass"] };
      const noPass: Captured[] = [];
      const res = await remoteJsonRequest(reverse, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, readFile: files(`X-Other: ${CANARY}\n`),
        fetchImpl: fetchStub(302, noPass, "https://login.example/") });
      expect(noPass[0]!.init.redirect).toBe("manual");
      expect(Object.keys(sentHeaders(noPass[0]!))).toEqual(["Authorization"]);
      expect(res).toMatchObject({ ok: false, kind: "http", status: 302 });
      const raw: Captured[] = [];
      await remoteRawRequest(reverse, "/api/transcripts/s/tail", { timeoutMs: 1000, env: ENV, readFile: files(`X-Other: ${CANARY}\n`),
        fetchImpl: fetchStub(302, raw, "https://login.example/") });
      expect(raw[0]!.init.redirect).toBe("manual");
      const withPass: Captured[] = [];
      await remoteJsonRequest(reverse, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, readFile: files(`Openrig-Door-Pass: p1\nX-Other: ${CANARY}\n`),
        fetchImpl: fetchStub(200, withPass) });
      expect(sentHeaders(withPass[0]!)).toMatchObject({ "Openrig-Door-Pass": "p1" });
      expect(sentHeaders(withPass[0]!)).not.toHaveProperty("X-Other");
      expect(withPass[0]!.init.redirect).toBe("manual");
      const { headers_file: _none, ...plain } = reverse;
      const none: Captured[] = [];
      await remoteJsonRequest(plain, "/api/ps", { method: "GET", timeoutMs: 1000, env: ENV, fetchImpl: fetchStub(200, none) });
      expect(none[0]!.init.redirect).toBeUndefined();
    } finally { warn.mockRestore(); }
  });

  it("a raw read carries the headers, and passes a redirect through as the origin answered, unfollowed", async () => {
    const calls: Captured[] = [];
    const res = await remoteRawRequest(HOST, "/api/transcripts/s/tail", { timeoutMs: 1000, env: ENV, readFile: files(HEADERS_TEXT), fetchImpl: fetchStub(302, calls, "https://login.example/") });
    expect(calls).toHaveLength(1);
    expect(sentHeaders(calls[0]!)).toMatchObject({ "CF-Access-Client-Secret": CANARY });
    expect(calls[0]!.init.redirect).toBe("manual");
    expect(res).toMatchObject({ ok: true, status: 302 });
  });
});

describe("a terminal on that host: the check and the socket's handshake carry its headers", () => {
  const registry = () => ({ ok: true as const, registry: { hosts: [HOST], pullReceivers: [] } });

  it("the check sends them without following a redirect, and the socket gets them to send", async () => {
    const calls: Captured[] = [];
    const reach = await remoteTerminalReach("gw", "dev-impl@lab", { loadRegistry: registry, env: ENV, readFile: files(HEADERS_TEXT), fetchImpl: fetchStub(200, calls) });
    expect(reach).toMatchObject({ ok: true, socketUrl: "wss://gw.example/api/terminal/dev-impl%40lab", token: "tok-1",
      headers: { "CF-Access-Client-Id": "client.id", "CF-Access-Client-Secret": CANARY } });
    expect(sentHeaders(calls[0]!)).toMatchObject({ Authorization: "Bearer tok-1", "CF-Access-Client-Secret": CANARY });
    expect(calls[0]!.init.redirect).toBe("manual");
  });

  it("a redirect on the check isn't followed, and the reason names no value", async () => {
    const calls: Captured[] = [];
    const reach = await remoteTerminalReach("gw", "dev-impl@lab", { loadRegistry: registry, env: ENV, readFile: files(HEADERS_TEXT), fetchImpl: fetchStub(302, calls, "https://login.example/") });
    expect(calls).toHaveLength(1);
    expect(reach).toMatchObject({ ok: false, why: "unavailable" });
    expect(JSON.stringify({ ...reach, open: undefined })).not.toContain(CANARY);
  });

  // A projected reverse host's file that holds no pass: the filter leaves no header, but the file was read, so the check still follows
  // no redirect and reports the door's 302 rather than reading its login page as the terminal route.
  it("a reverse host's file with no pass: the check still follows no redirect and reports it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const reverse: HttpHostEntry = { ...HOST, id: "mini", headers_carried: ["Openrig-Door-Pass"] };
      const reverseRegistry = () => ({ ok: true as const, registry: { hosts: [reverse], pullReceivers: [] } });
      const calls: Captured[] = [];
      const reach = await remoteTerminalReach("mini", "dev-impl@lab", { loadRegistry: reverseRegistry, env: ENV, readFile: files(`X-Other: ${CANARY}\n`),
        fetchImpl: fetchStub(302, calls, "https://login.example/") });
      expect(calls[0]!.init.redirect).toBe("manual");
      expect(Object.keys(sentHeaders(calls[0]!))).toEqual(["Authorization"]);
      expect(reach).toMatchObject({ ok: false, why: "unavailable" });
      expect(reach).not.toHaveProperty("headers");
      expect(JSON.stringify(reach)).not.toContain(CANARY);
    } finally { warn.mockRestore(); }
  });

  it("a headers file that can't be used is a credential problem, naming no value", async () => {
    const reach = await remoteTerminalReach("gw", "dev-impl@lab", { loadRegistry: registry, env: ENV, readFile: files(`Host: ${CANARY}`), fetchImpl: fetchStub(200, []) });
    expect(reach).toMatchObject({ ok: false, why: "credential" });
    expect(JSON.stringify(reach)).not.toContain(CANARY);
  });
});
