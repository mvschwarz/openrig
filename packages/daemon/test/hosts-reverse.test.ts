// a machine that dials in (transport: reverse) on the home's /api/hosts surface: listed with its live channel status and its name
// read over the channel; reachable by this daemon's own clients through /api/hosts/<id>/via/<path> with the pairing token; and
// Forget closes its channel and deletes the token file pairing wrote, so pairing the same machine again starts clean.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostsRoutes } from "../src/routes/hosts.js";
import { recordPairedToken } from "../src/domain/hosts/paired-token.js";
import { ReverseChannelHub, type ChannelWire, type HomeChannel } from "../src/domain/hosts/reverse-channel.js";

const PAIRING_TOKEN = "pairing-token-not-a-secret";
let home = "";
const prevHome = process.env.OPENRIG_HOME;
const seen: Array<{ method: string; path: string; authorization?: string }> = [];

/** A machine on the far end of a channel: answers each request frame like a small daemon would. */
function machine(hub: ReverseChannelHub, id: string): { wire: ChannelWire; channel: HomeChannel } {
  let channel!: HomeChannel;
  const wire = {
    readyState: 1,
    send(data: string) {
      const f = JSON.parse(data) as { t: string; id: string; method: string; path: string; headers: Record<string, string> };
      if (f.t !== "req") return;
      seen.push({ method: f.method, path: f.path, authorization: f.headers.authorization });
      if (f.path === "/api/transport/send?drop=1") { queueMicrotask(() => channel.drop()); return; }   // the channel drops mid-request
      const body = f.path === "/api/info" ? { name: "Mini in the office" } : { echoed: f.path };
      const markers = f.path.startsWith("/api/queue/list") ? { "x-openrig-limit": "2", "x-openrig-truncated": "true" } : {};
      queueMicrotask(() => channel.onFrame(JSON.stringify({ t: "res", id: f.id, status: 200, headers: { "content-type": "application/json", ...markers }, body: JSON.stringify(body) })));
    },
    close() { wire.readyState = 3; },
  };
  channel = hub.attach(id, wire);
  return { wire, channel };
}

function app(hub: ReverseChannelHub | null) {
  const a = new Hono();
  a.route("/api/hosts", hostsRoutes({ bearerToken: null, reverseHub: hub }));
  return a;
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "hosts-reverse-"));
  process.env.OPENRIG_HOME = home;
  mkdirSync(join(home, "secrets"), { recursive: true });
  writeFileSync(join(home, "secrets", "host-mini.token"), `${PAIRING_TOKEN}\n`, { mode: 0o600 });
  writeFileSync(join(home, "secrets", "host-other.token"), "other-token\n", { mode: 0o600 });
  writeFileSync(join(home, "my-own.token"), "a file someone pointed an entry at\n", { mode: 0o600 });
  // Pairing wrote these two, and left its marker beside each. host-handpath.token sits at the pairing path, but a person put it there.
  recordPairedToken(join(home, "secrets", "host-mini.token"));
  recordPairedToken(join(home, "secrets", "host-other.token"));
  writeFileSync(join(home, "secrets", "host-handpath.token"), "written by hand\n", { mode: 0o600 });
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome; });

function registry() {
  writeFileSync(join(home, "hosts.yaml"), [
    "hosts:",
    "  - id: mini",
    "    transport: reverse",
    `    bearer_file: ${join(home, "secrets", "host-mini.token")}`,
    "  - id: byhand",
    "    transport: http",
    "    url: http://127.0.0.1:1",
    `    bearer_file: ${join(home, "my-own.token")}`,
    "  - id: other",
    "    transport: http",
    "    url: http://127.0.0.1:1",
    `    bearer_file: ${join(home, "secrets", "host-other.token")}`,
    "  - id: handpath",
    "    transport: http",
    "    url: http://127.0.0.1:1",
    `    bearer_file: ${join(home, "secrets", "host-handpath.token")}`,
    "",
  ].join("\n"));
}

describe("a machine that dials in, on /api/hosts", () => {
  it("is listed with its channel's status and the name it reports over the channel; never probed at an address", async () => {
    registry();
    const hub = new ReverseChannelHub();
    expect((await (await app(hub).request("/api/hosts")).json() as { hosts: Array<Record<string, unknown>> }).hosts.find((h) => h.id === "mini"))
      .toMatchObject({ transport: "reverse", status: "unreachable", link: { state: "never-connected" }, terminal: false, name: null });
    machine(hub, "mini");
    const listed = (await (await app(hub).request("/api/hosts")).json() as { hosts: Array<Record<string, unknown>> }).hosts;
    expect(listed.find((h) => h.id === "mini")).toMatchObject({ transport: "reverse", status: "reachable", link: { state: "connected" }, terminal: true, name: "Mini in the office" });
    expect(listed.find((h) => h.id === "mini")).not.toHaveProperty("url");
    expect(seen.at(-1)).toEqual({ method: "GET", path: "/api/info", authorization: `Bearer ${PAIRING_TOKEN}` });
    hub.detach("mini", 1012, "drop");
    expect(hub.status("mini")).toMatchObject({ state: "down" });
    // Without a hub (reverse channels off on this daemon) the entry is still listed, as unavailable.
    expect((await (await app(null).request("/api/hosts")).json() as { hosts: Array<Record<string, unknown>> }).hosts.find((h) => h.id === "mini"))
      .toMatchObject({ link: { state: "unavailable" } });
  });

  it("is reached through /api/hosts/<id>/via/<path> with the pairing token; an http host isn't (it's called directly)", async () => {
    registry();
    const hub = new ReverseChannelHub();
    const a = app(hub);
    expect((await a.request("/api/hosts/mini/via/api/ps")).status).toBe(502);   // no channel: never sent
    machine(hub, "mini");
    const r = await a.request("/api/hosts/mini/via/api/queue/list?limit=2", { headers: { authorization: "Bearer home-own-ignored" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-openrig-limit")).toBe("2");
    expect(r.headers.get("x-openrig-truncated")).toBe("true");
    expect(await r.json()).toEqual({ echoed: "/api/queue/list?limit=2" });
    expect(seen.at(-1)).toEqual({ method: "GET", path: "/api/queue/list?limit=2", authorization: `Bearer ${PAIRING_TOKEN}` });
    const post = await a.request("/api/hosts/mini/via/api/transport/send", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(post.status).toBe(200);
    expect(seen.at(-1)).toMatchObject({ method: "POST", path: "/api/transport/send" });
    // Dropped with the request in flight: 202 unconfirmed, remote talk's convention (the CLI reads it so), never "unreachable".
    const dropped = await a.request("/api/hosts/mini/via/api/transport/send?drop=1", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(dropped.status).toBe(202);
    expect(await dropped.json()).toMatchObject({ ok: false, outcome: "unconfirmed" });
    machine(hub, "mini");
    expect((await a.request("/api/hosts/other/via/api/ps")).status).toBe(404);
    expect((await app(null).request("/api/hosts/mini/via/api/ps")).status).toBe(503);
    hub.detach("mini");
  });

  it("Forget closes the live channel and deletes the token file pairing wrote; a file someone pointed an entry at stays", async () => {
    registry();
    const hub = new ReverseChannelHub();
    const { wire } = machine(hub, "mini");
    const res = await (await app(hub).request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "mini" }) })).json();
    expect(res).toMatchObject({ ok: true, tokenFileRemoved: true });
    expect(wire.readyState).toBe(3);
    expect(hub.isConnected("mini")).toBe(false);
    expect(hub.status("mini")).toEqual({ state: "never-connected" });
    expect(existsSync(join(home, "secrets", "host-mini.token"))).toBe(false);
    expect(existsSync(join(home, "secrets", "host-mini.token.paired"))).toBe(false);
    // An http host paired the ordinary way: its pairing file goes too, so re-pairing it starts clean as well.
    expect(await (await app(hub).request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "other" }) })).json())
      .toMatchObject({ ok: true, tokenFileRemoved: true });
    expect(existsSync(join(home, "secrets", "host-other.token"))).toBe(false);
    // A credential file someone pointed an entry at by hand is theirs.
    const byhand = await (await app(hub).request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "byhand" }) })).json();
    expect(byhand).toMatchObject({ ok: true });
    expect(byhand).not.toHaveProperty("tokenFileRemoved");
    expect(existsSync(join(home, "my-own.token"))).toBe(true);
    // At the pairing path but written by hand (no marker, as the reference's own example): theirs too, so it stays.
    const handpath = await (await app(hub).request("/api/hosts/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "handpath" }) })).json();
    expect(handpath).toMatchObject({ ok: true });
    expect(handpath).not.toHaveProperty("tokenFileRemoved");
    expect(existsSync(join(home, "secrets", "host-handpath.token"))).toBe(true);
  });
});
