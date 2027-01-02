// PROOF (a home behind a sign-in door): a machine's dial-home must enter a home whose daemon sits behind a sign-in door. The door admits
// only a request carrying its pass, so the attempt's socket, every steady channel dial and the refusal check all carry the pass from the
// dial-home headers file, read again for each dial (a renewed pass is used at the next one). The pass never replaces this machine's own
// Authorization (the pairing grant). A door's own 401 (x-openrig-front-door) isn't the home refusing this machine's grant.
import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { runAttemptDial } from "../src/domain/hosts/reverse-attempt.js";
import { runReverseChannelDialer, type DialerEvent } from "../src/domain/hosts/reverse-channel.js";
import { HomeDialer } from "../src/domain/hosts/home-dialer.js";

const TOKEN = "machine-operator-token-not-a-secret";
const ATTEMPT = "abcdefghijklmnopqrstuv";
const servers: http.Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(() => r(null)); }))); });

/** A stand-in home door: records each upgrade's headers and refuses it (the socket ends), and answers GETs as `get` says. */
function homeDoor(get: (req: http.IncomingMessage) => { status: number; headers?: Record<string, string> } = () => ({ status: 401 })) {
  const upgrades: http.IncomingHttpHeaders[] = [], urls: string[] = [], gets: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => { gets.push(req.headers); const a = get(req); res.writeHead(a.status, a.headers ?? {}); res.end(); });
  // One entry per distinct upgrade (its Sec-WebSocket-Key): some Node engines retry a refused upgrade with the same key, which is the
  // same dial, not a new one.
  const keys = new Set<string>();
  server.on("upgrade", (req, socket) => {
    socket.on("error", () => {});
    const key = String(req.headers["sec-websocket-key"] ?? "");
    if (!keys.has(key)) { keys.add(key); upgrades.push(req.headers); urls.push(req.url ?? ""); }
    socket.end("HTTP/1.1 401 Unauthorized\r\nx-openrig-front-door: closed\r\ncontent-length: 0\r\n\r\n");
  });
  servers.push(server);
  return new Promise<{ url: string; upgrades: typeof upgrades; urls: string[]; gets: typeof gets }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, upgrades, urls, gets })));
}
const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
};

describe("dial-home through a home's sign-in door", () => {
  it("the attempt's socket carries the door's pass (and nothing when none is given, as before)", async () => {
    const home = await homeDoor();
    const r = await runAttemptDial({ homeUrl: home.url, attempt: ATTEMPT, localUrl: "http://127.0.0.1:1", headers: { "Openrig-Door-Pass": "pass-1" }, deadlineMs: 3_000 });
    expect(r.outcome).toBe("not-opened");   // the upgrade was refused, and this stand-in's plain 401 carries no door mark (dial-home-unreached.test.ts)
    expect(home.urls[0]).toBe(`/api/reverse-channel/attempt/${ATTEMPT}`);
    expect(home.upgrades[0]?.["openrig-door-pass"]).toBe("pass-1");
    await runAttemptDial({ homeUrl: home.url, attempt: ATTEMPT, localUrl: "http://127.0.0.1:1", deadlineMs: 3_000 });
    expect(home.upgrades[1]?.["openrig-door-pass"]).toBeUndefined();
  });

  it("every steady dial reads the pass again, and it never replaces this machine's own Authorization", async () => {
    const home = await homeDoor(() => ({ status: 401, headers: { "x-openrig-front-door": "closed" } }));
    let pass = "pass-1", reads = 0;
    const ac = new AbortController(), events: DialerEvent[] = [];
    const run = runReverseChannelDialer({ homeUrl: home.url, hostId: "office", token: TOKEN, localUrl: "http://127.0.0.1:1", signal: ac.signal, random: () => 0,
      headers: () => { reads++; return { "Openrig-Door-Pass": pass, Authorization: "Bearer someone-else" }; }, onEvent: (e) => events.push(e) });
    await until(() => home.upgrades.length >= 1 && events.length >= 1);
    pass = "pass-2";   // renewed between dials
    await until(() => home.upgrades.length >= 2 && events.filter((e) => e.kind === "closed").length >= 2, 15_000);
    ac.abort(); await run;
    expect(home.upgrades[0]?.["openrig-door-pass"]).toBe("pass-1");
    expect(home.upgrades[1]?.["openrig-door-pass"]).toBe("pass-2");
    for (const h of home.upgrades) expect(h.authorization).toBe(`Bearer ${TOKEN}`);
    // The refusal check carries the pass too, and the door's own 401 isn't the home refusing this machine's grant.
    expect(home.gets[0]?.["openrig-door-pass"]).toBe("pass-1");
    expect(home.gets[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(home.gets[1]?.["openrig-door-pass"]).toBe("pass-2");
    expect(home.gets[1]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(events[0]).toMatchObject({ kind: "closed", refused: false, reason: "door" });
    expect(events[1]).toMatchObject({ kind: "closed", refused: false, reason: "door" });
    expect(reads).toBeGreaterThanOrEqual(4);
  }, 20_000);

  it("the refusal check never follows a redirect, so the door's pass and this machine's token never go to another address", async () => {
    const elsewhere = await homeDoor();   // a sign-in page somewhere else: it must hear nothing
    const home = await homeDoor(() => ({ status: 302, headers: { location: `${elsewhere.url}/signin` } }));
    const ac = new AbortController(), events: DialerEvent[] = [];
    const run = runReverseChannelDialer({ homeUrl: home.url, hostId: "office", token: TOKEN, localUrl: "http://127.0.0.1:1", signal: ac.signal, random: () => 0,
      headers: () => ({ "Openrig-Door-Pass": "pass-1" }), onEvent: (e) => events.push(e) });
    await until(() => home.gets.length >= 1 && events.length >= 1);
    ac.abort(); await run;
    expect(home.gets[0]?.["openrig-door-pass"]).toBe("pass-1");
    expect(elsewhere.gets).toEqual([]);
    expect(events[0]).toMatchObject({ kind: "closed", refused: false, reason: "redirect" });
  });

  it("a door's 401 with an empty door header is still the door's, never this machine's grant refused", async () => {
    const home = await homeDoor(() => ({ status: 401, headers: { "x-openrig-front-door": "" } }));
    const ac = new AbortController(), events: DialerEvent[] = [];
    const run = runReverseChannelDialer({ homeUrl: home.url, hostId: "office", token: TOKEN, localUrl: "http://127.0.0.1:1", signal: ac.signal, random: () => 0,
      headers: () => ({ "Openrig-Door-Pass": "pass-1" }), onEvent: (e) => events.push(e) });
    await until(() => home.gets.length >= 1 && events.length >= 1);
    ac.abort(); await run;
    expect(home.gets[0]?.["openrig-door-pass"]).toBe("pass-1");
    expect(events[0]).toMatchObject({ kind: "closed", refused: false, reason: "door" });
  });

  it("a 401 from the home itself (no door header) is still this machine's grant refused", async () => {
    const home = await homeDoor(() => ({ status: 401 }));
    const ac = new AbortController(), events: DialerEvent[] = [];
    const run = runReverseChannelDialer({ homeUrl: home.url, hostId: "office", token: TOKEN, localUrl: "http://127.0.0.1:1", signal: ac.signal, random: () => 0, onEvent: (e) => events.push(e) });
    await until(() => events.length >= 1);
    ac.abort(); await run;
    expect(events[0]).toMatchObject({ kind: "closed", refused: true });
    expect(events[0]).not.toHaveProperty("reason");   // the home's own refusal is "refused", never a door reason
  });
});

describe("HomeDialer: the dial-home headers file", () => {
  const home = () => mkdtempSync(join(tmpdir(), "dial-home-door-"));
  it("refuses a relative or unreadable file before an attempt is spent", () => {
    const d = new HomeDialer({ home, token: TOKEN, localUrl: () => "http://127.0.0.1:1", attemptDial: async () => { throw new Error("must not dial"); } });
    expect(() => d.link("https://home.example", ATTEMPT, { headersFile: "relative.headers" })).toThrow(/absolute path/);
    expect(() => d.link("https://home.example", ATTEMPT, { headersFile: join(home(), "missing.headers") })).toThrow(/not readable/);
  });

  it("links with the pass, keeps only the file's path, and the steady dialer reads the file again for each dial", async () => {
    const dir = home(), file = join(dir, "door.headers");
    writeFileSync(file, "Openrig-Door-Pass: pass-1\n", { mode: 0o600 });
    const attempts: Array<Record<string, string> | undefined> = [];
    let dialHeaders: (() => Record<string, string>) | undefined;
    const d = new HomeDialer({ home: () => dir, token: TOKEN, localUrl: () => "http://127.0.0.1:1",
      attemptDial: async (o) => { attempts.push(o.headers); return { outcome: "approved", hostId: "office" }; },
      dial: async (o) => { dialHeaders = o.headers; await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); } });
    const r = await d.link("https://home.example", ATTEMPT, { headersFile: file });
    expect(r.outcome).toBe("approved");
    expect(attempts[0]).toEqual({ "Openrig-Door-Pass": "pass-1" });
    const saved = JSON.parse(readFileSync(join(dir, "dial-home.json"), "utf8"));
    expect(saved).toMatchObject({ homeUrl: "https://home.example", hostId: "office", headersFile: file });
    expect(JSON.stringify(saved)).not.toContain("pass-1");
    expect(dialHeaders?.()).toEqual({ "Openrig-Door-Pass": "pass-1" });
    writeFileSync(file, "Openrig-Door-Pass: pass-2\n", { mode: 0o600 });
    expect(dialHeaders?.()).toEqual({ "Openrig-Door-Pass": "pass-2" });
    d.stop();
  });

  // dev60-review's F1 on the door PR: a door refusal (an expired pass, its most common failure) or a redirect read as plain "waiting",
  // the same as an unreachable home. The status now says why, so --status can tell a person to renew the pass.
  it("the dialer's status names the door: waiting with reason door or redirect; an unreachable home stays plain waiting", async () => {
    const dir = home();
    let emit: ((e: DialerEvent) => void) | undefined;
    const d = new HomeDialer({ home: () => dir, token: TOKEN, localUrl: () => "http://127.0.0.1:1",
      attemptDial: async () => ({ outcome: "approved", hostId: "office" }),
      dial: async (o) => { emit = o.onEvent; await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); } });
    await d.link("https://home.example", ATTEMPT);
    await until(() => !!emit);
    emit!({ kind: "closed", failures: 1, delayMs: 1000, refused: false, reason: "door" });
    expect(d.status()).toMatchObject({ state: "waiting", reason: "door" });
    emit!({ kind: "closed", failures: 2, delayMs: 2000, refused: false, reason: "redirect" });
    expect(d.status()).toMatchObject({ state: "waiting", reason: "redirect" });
    emit!({ kind: "closed", failures: 3, delayMs: 4000, refused: false });
    expect(d.status()).toMatchObject({ state: "waiting" }); expect(d.status()).not.toHaveProperty("reason");
    emit!({ kind: "closed", failures: 4, delayMs: 30000, refused: true });
    expect(d.status()).toMatchObject({ state: "refused" });
    d.stop();
  });

  it("a link without a headers file dials exactly as before", async () => {
    const dir = home();
    let attemptHeaders: unknown = "unset", dialHeaders: unknown = "unset";
    const d = new HomeDialer({ home: () => dir, token: TOKEN, localUrl: () => "http://127.0.0.1:1",
      attemptDial: async (o) => { attemptHeaders = o.headers; return { outcome: "approved", hostId: "office" }; },
      dial: async (o) => { dialHeaders = o.headers; await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); } });
    await d.link("https://home.example", ATTEMPT);
    expect(attemptHeaders).toBeUndefined();
    expect(dialHeaders).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, "dial-home.json"), "utf8")).headersFile).toBeUndefined();
    d.stop();
  });
});
