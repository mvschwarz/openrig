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
function front(status: number, get: { status: number; headers?: Record<string, string> }) {
  const gets: string[] = [];
  const server = http.createServer((req, res) => { gets.push(req.url ?? ""); res.writeHead(get.status, get.headers ?? {}); res.end(); });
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
  it("a firewall's 403 in front of the home: refused, from Cloudflare, nothing reached the home, and a next step that can help", async () => {
    const f = await front(403, { status: 403, headers: { server: "cloudflare", "cf-ray": "0000000000000000-AAA" } });
    const r = await dial(f.url);
    expect(r.outcome).toBe("unreached");
    expect(r.why).toBe(`${f.url} refused the connection (HTTP 403 from Cloudflare). Nothing reached the home, so this link command is still unused. Try from another network, or ask whoever runs that machine, then run the same command again while it's under 10 minutes old.`);
    expect(f.gets).toEqual([`/api/reverse-channel/attempt/${ATTEMPT}`]);
  });

  it("any other refusal names its status, without claiming Cloudflare", async () => {
    const f = await front(403, { status: 403 });
    expect((await dial(f.url)).why).toContain(`${f.url} refused the connection (HTTP 403). Nothing reached the home`);
  });

  it("the home itself answering (426 to a plain GET) turned this link command down: used, expired, or for another machine", async () => {
    const f = await front(401, { status: 426 });
    const r = await dial(f.url);
    expect(r.outcome).toBe("turned-down");
    expect(r.why).toBe("The home answered, but didn't take this link command: it's been used, it expired, or it was made for another machine. Make a new one on the home.");
  });

  it("a sign-in door's own 401 asks for its pass; a redirect is named and never followed", async () => {
    const door = await front(401, { status: 401, headers: { "x-openrig-front-door": "closed" } });
    expect((await dial(door.url)).why).toContain(`A sign-in door in front of ${door.url} refused the connection (HTTP 401). Nothing reached the home, so this link command is still unused. Give its pass with --headers-file`);
    const elsewhere = await front(401, { status: 302, headers: { location: "https://signin.example/login" } });
    const r = await dial(elsewhere.url);
    expect(r.why).toContain(`${elsewhere.url} sent the connection elsewhere (HTTP 302 to signin.example)`);
    expect(elsewhere.gets).toHaveLength(1);
  });

  it("an address nothing answers at couldn't be reached, with the system's reason", async () => {
    const f = await front(403, { status: 403 });
    const url = f.url; await new Promise((r) => { const s = servers.pop()!; s.close(() => r(null)); });
    const r = await dial(url);
    expect(r.outcome).toBe("unreached");
    expect(r.why).toContain(`${url} couldn't be reached from this machine (ECONNREFUSED). Nothing reached the home, so this link command is still unused. Check the address, or try from another network`);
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
});
