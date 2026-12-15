// C4 O2: a machine that dials its home learns the home's own host id when the channel opens (the home's /healthz selfHostId) and
// keeps it in dial-home.json, so a reply line naming that id can tell it's this machine's home (reply-route-hint.ts). The read
// carries the home's sign-in door pass, never follows a redirect, and any failure keeps the file as it was.
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DialerEvent } from "../src/domain/hosts/reverse-channel.js";
import { HomeDialer, loadDialHomeConfig } from "../src/domain/hosts/home-dialer.js";

const TOKEN = "machine-operator-token-not-a-secret";
const ATTEMPT = "abcdefghijklmnopqrstuv";
const HOME_URL = "https://home.example:7433";
const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("condition not met in time"); await new Promise((r) => setTimeout(r, 10)); }
};
const saved = (dir: string) => JSON.parse(readFileSync(join(dir, "dial-home.json"), "utf8")) as Record<string, unknown>;

/** A linked dialer whose channel opens when the test says so; `healthz` answers its /healthz read. */
async function linked(healthz: (url: string, init: RequestInit) => Promise<Response>, opts: { headersFile?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dial-home-id-"));
  let emit: ((e: DialerEvent) => void) | undefined;
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => healthz(String(url), init ?? {}));
  const d = new HomeDialer({ home: () => dir, token: TOKEN, localUrl: () => "http://127.0.0.1:1", fetch: fetchImpl as unknown as typeof fetch,
    attemptDial: async () => ({ outcome: "approved", hostId: "office" }),
    dial: async (o) => { emit = o.onEvent; await new Promise((r) => o.signal.addEventListener("abort", r, { once: true })); } });
  await d.link(HOME_URL, ATTEMPT, opts);
  await until(() => !!emit);
  return { dir, d, fetchImpl, open: () => emit!({ kind: "open" }) };
}

describe("HomeDialer learns its home's host id when the channel opens", () => {
  it("reads the home's /healthz, without following a redirect, and keeps its selfHostId in dial-home.json", async () => {
    const { dir, d, fetchImpl, open } = await linked(async () => Response.json({ selfHostId: "host-91a681c0" }));
    expect(saved(dir).homeHostId).toBeUndefined();
    open();
    await until(() => saved(dir).homeHostId === "host-91a681c0");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]!.toString()).toBe(`${HOME_URL}/healthz`);
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
    expect(loadDialHomeConfig(() => dir)).toMatchObject({ homeUrl: HOME_URL, hostId: "office", homeHostId: "host-91a681c0" });
    d.stop();
  });

  it("a home behind a sign-in door: the read carries the door's pass from the headers file", async () => {
    const pass = join(mkdtempSync(join(tmpdir(), "dial-home-pass-")), "door.headers");
    writeFileSync(pass, "Openrig-Door-Pass: pass-1\n", { mode: 0o600 });
    const { dir, d, fetchImpl, open } = await linked(async () => Response.json({ selfHostId: "host-91a681c0" }), { headersFile: pass });
    open();
    await until(() => saved(dir).homeHostId === "host-91a681c0");
    expect(fetchImpl.mock.calls[0]![1]!.headers).toMatchObject({ "Openrig-Door-Pass": "pass-1" });
    d.stop();
  });

  it.each([
    ["a refusal", async () => new Response("no", { status: 401 })],
    ["a redirect", async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/healthz" } })],
    ["no self id yet", async () => Response.json({ ok: true })],
    ["an id that isn't one", async () => Response.json({ selfHostId: "not an id/../x" })],
    ["an unreachable home", async () => { throw new TypeError("fetch failed"); }],
  ] as const)("%s keeps dial-home.json as it was", async (_case, healthz) => {
    const { dir, d, fetchImpl, open } = await linked(healthz);
    const before = readFileSync(join(dir, "dial-home.json"), "utf8");
    open();
    await until(() => fetchImpl.mock.calls.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(readFileSync(join(dir, "dial-home.json"), "utf8")).toBe(before);
    d.stop();
  });

  it("a link replaced while the read was out is left as it is", async () => {
    let answer: (r: Response) => void = () => {};
    const { dir, d, open } = await linked(() => new Promise<Response>((r) => { answer = r; }));
    open();
    const newer = { homeUrl: "https://other-home.example", hostId: "office", pairedAt: "2026-12-08T12:00:00.000Z" };
    writeFileSync(join(dir, "dial-home.json"), `${JSON.stringify(newer)}\n`);
    answer(Response.json({ selfHostId: "host-91a681c0" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(saved(dir)).toEqual(newer);
    d.stop();
  });
});
