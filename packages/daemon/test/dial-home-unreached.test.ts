// `rig host dial-home` said only "The link didn't complete (closed)" when the home's address refused the connection before anything reached
// the home (a firewall's 403 in front of it): the person couldn't tell why, and "try again" couldn't help. When the attempt's connection never
// opens, the dialer now asks the same address once with a plain GET (which can't use an attempt) and says what answered instead.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { attemptRefusal, runAttemptDial } from "../src/domain/hosts/reverse-attempt.js";

const ATTEMPT = "abcdefghijklmnopqrstuv";
const servers: http.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(null)); }))); });

/** A stand-in for whatever answers at the home's address: refuses every upgrade with `status`, and answers plain GETs as `get` says. */
function front(status: number, get: { status: number; headers?: Record<string, string>; body?: string; hang?: boolean }) {
  const gets: string[] = [];
  const server = http.createServer((req, res) => { gets.push(req.url ?? ""); if (get.hang) return; res.writeHead(get.status, get.headers ?? {}); res.end(get.body ?? ""); });
  server.on("upgrade", (_req, socket) => {
    socket.on("error", () => {});
    const extra = Object.entries(get.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
    socket.end(`HTTP/1.1 ${status} Refused\r\n${extra}content-length: 0\r\n\r\n`);
  });
  servers.push(server);
  return new Promise<{ url: string; gets: string[] }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, gets })));
}
const dial = (homeUrl: string) => runAttemptDial({ homeUrl, attempt: ATTEMPT, localUrl: "http://127.0.0.1:1", deadlineMs: 3_000 });

describe("dial-home: a link whose connection never opened says what answered instead", () => {
  const CF = { server: "cloudflare", "cf-ray": "0000000000000000-AAA" };
  const BLOCK_PAGE = "<!DOCTYPE html><title>Attention Required! | Cloudflare</title><h1>Sorry, you have been blocked</h1>";
  it("a firewall's 403 in front of the home (Cloudflare's own block page): refused, from Cloudflare, nothing reached the home, and a next step", async () => {
    const f = await front(403, { status: 403, headers: CF, body: BLOCK_PAGE });
    const r = await dial(f.url);
    expect(r.outcome).toBe("unreached");
    expect(r.why).toBe(`${f.url} refused the connection (HTTP 403 from Cloudflare). Nothing reached the home, so this link command is still unused. Try from another network, or ask whoever runs that machine, then run the same command again while it's under 10 minutes old.`);
    expect(f.gets).toEqual([`/api/reverse-channel/attempt/${ATTEMPT}`]);
    // Cloudflare's own refusal is marked, with the home's host, so the command can say who lets this computer through.
    expect(r).toMatchObject({ blocked: true, home: new URL(f.url).host });
  });

  it("another answer may be the home's own, so it never claims nothing reached it; a 404 asks whether the home is current", async () => {
    const f = await front(403, { status: 403 });
    const r = await dial(f.url);
    expect(r.outcome).toBe("not-opened");
    expect(r.why).toBe(`${f.url} answered HTTP 403 instead of the home's link, so the connection didn't open, and whether this link command was used isn't known. Ask whoever runs that machine, then try the same command again while it's under 10 minutes old, or make a new one on the home.`);
    expect(r.why).not.toContain("Nothing reached the home");
    const old = await front(404, { status: 404 });
    expect((await dial(old.url)).why).toContain("answered HTTP 404 instead of the home's link, so the connection didn't open, and whether this link command was used isn't known. Check that OpenRig on the home is current");
  });

  it("the home answering a plain GET 426 says only that it's reachable: used or expired, or something in front not passing WebSocket connections", async () => {
    const f = await front(401, { status: 426 });
    const r = await dial(f.url);
    expect(r.outcome).toBe("not-opened");
    expect(r.why).toBe("The home answered, but the link's connection didn't open. This link command may have been used or expired (make a new one on the home), or something in front of the home doesn't pass WebSocket connections (ask whoever runs it).");
  });

  it("a sign-in door's own 401 asks for its pass; a redirect is named and never followed", async () => {
    const door = await front(401, { status: 401, headers: { "x-openrig-front-door": "closed" } });
    expect((await dial(door.url)).why).toContain(`A sign-in door in front of ${door.url} refused the connection (HTTP 401). Nothing reached the home, so this link command is still unused. Give its pass with --headers-file`);
    const elsewhere = await front(401, { status: 302, headers: { location: "https://signin.example/login" } });
    const r = await dial(elsewhere.url);
    expect(r.why).toContain(`${elsewhere.url} sent the connection elsewhere (HTTP 302 to signin.example)`);
    expect(elsewhere.gets).toHaveLength(1);
  });

  it("an answer that only passed through Cloudflare is the home's own: its 500 or 404 is not-opened, never 'from Cloudflare'", async () => {
    const f = await front(403, { status: 500, headers: CF, body: "upstream failed" });
    const r = await dial(f.url);
    expect(r.outcome).toBe("not-opened");
    expect(r.why).toContain(`${f.url} answered HTTP 500 instead of the home's link`);
    expect(r.why).not.toContain("Cloudflare");
    expect(r.blocked).toBeUndefined();   // the home's own answer through Cloudflare: never "blocked"
    const old = await front(404, { status: 404, headers: CF });
    expect((await dial(old.url)).why).toContain("Check that OpenRig on the home is current");
    // Cloudflare's own 521-523 and 525-530 and its challenge are its refusals; a 520 or 524 reached the home, so it's not-opened.
    for (const [status, headers] of [[522, CF], [526, CF], [403, { ...CF, "cf-mitigated": "challenge" }]] as const) {
      const c = await front(403, { status, headers });
      const r = await dial(c.url);
      expect(r.why).toContain(`refused the connection (HTTP ${status} from Cloudflare). Nothing reached the home`);
      // Only its protection (the challenge) turns this computer away; 522 and 526 are Cloudflare failing to reach the home.
      expect(r.blocked).toBe(status === 403 ? true : undefined);
    }
    // 520 and 524 reached the home, even with Cloudflare's own error page (cf-error-details) in the body: never "nothing reached it".
    for (const status of [520, 524]) for (const body of ["", `<div id="cf-error-details"><h1>Error ${status}</h1></div>`]) {
      const c = await front(403, { status, headers: CF, body });
      const r = await dial(c.url);
      expect(r.outcome).toBe("not-opened");
      expect(r.why).toContain(`answered HTTP ${status} instead of the home's link`);
    }
    // A block page found in the first 64 KB of a much longer body, which is never read whole.
    const big = await front(403, { status: 403, headers: CF, body: BLOCK_PAGE + "x".repeat(2_000_000) });
    expect((await dial(big.url)).outcome).toBe("unreached");
  });

  it("an address the check can't reach says it couldn't be reached, and that whether the command was used isn't known", async () => {
    const f = await front(403, { status: 403 });
    const url = f.url; await new Promise((r) => { const s = servers.pop()!; s.close(() => r(null)); });
    const r = await dial(url);
    expect(r.outcome).toBe("not-opened");
    expect(r.why).toContain(`${url} couldn't be reached from this machine (ECONNREFUSED), so the link's connection didn't open, and whether this link command was used isn't known. Check the address, or try from another network`);
    expect(r.why).not.toContain("still unused");
  });

  it("a check cancelled by its caller learns nothing: it rejects, and the dial ends as closed", async () => {
    const f = await front(403, { status: 403, hang: true });
    const ac = new AbortController();
    const check = attemptRefusal({ homeUrl: f.url, attempt: ATTEMPT, signal: ac.signal });
    ac.abort();
    await expect(check).rejects.toBeTruthy();
  });

  it("a cancel while the body is being read still rejects: a partial page is never classified", async () => {
    const ac = new AbortController();
    const enc = new TextEncoder();
    const fetchImpl = (async () => new Response(new ReadableStream({
      start(ctl) {
        ctl.enqueue(enc.encode("<html><title>Attention Required! | Cloudflare</title>"));   // a block page's start, then it stalls
        ac.signal.addEventListener("abort", () => ctl.error(ac.signal.reason), { once: true });
      },
    }), { status: 403, headers: { server: "cloudflare", "cf-ray": "0-AAA" } })) as unknown as typeof fetch;
    const check = attemptRefusal({ homeUrl: "http://home.example", attempt: ATTEMPT, signal: ac.signal, fetchImpl });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    await expect(check).rejects.toBeTruthy();
  });

  it("the check runs within the attempt's own time: a front that never answers the GET can't hold the dial past its deadline", async () => {
    const f = await front(403, { status: 403, hang: true });
    const started = Date.now();
    await runAttemptDial({ homeUrl: f.url, attempt: ATTEMPT, localUrl: "http://127.0.0.1:1", deadlineMs: 1_500 });
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("the check carries only the door's pass it was given, and is never followed", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => { seen.push(req.headers); res.writeHead(302, { location: "http://127.0.0.1:1/elsewhere" }); res.end(); });
    servers.push(server);
    const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    const r = await attemptRefusal({ homeUrl: url, attempt: ATTEMPT, headers: { "Openrig-Door-Pass": "pass-1" } });
    expect(r.outcome).toBe("unreached");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["openrig-door-pass"]).toBe("pass-1");
    expect(seen[0]?.authorization).toBeUndefined();
  });

  it("the check drops hop-by-hop headers, so a headers file's upgrade can never make it a socket request that claims the attempt", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => { seen.push(req.headers); res.writeHead(426); res.end(); });
    servers.push(server);
    const url = await new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
    await attemptRefusal({ homeUrl: url, attempt: ATTEMPT, headers: { "Openrig-Door-Pass": "pass-1", Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "x", Host: "elsewhere.example" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.upgrade).toBeUndefined();
    expect(seen[0]?.["sec-websocket-key"]).toBeUndefined();
    expect(String(seen[0]?.connection ?? "")).not.toMatch(/upgrade/i);
    expect(seen[0]?.host).not.toBe("elsewhere.example");
    expect(seen[0]?.["openrig-door-pass"]).toBe("pass-1");
  });
});
