// PROOF (the CLI relay to a machine behind its own sign-in door): `rig <verb> --host <a machine that dials in>` goes through this daemon's
// /api/hosts/<id>/via/<path>, which sends it over that machine's channel. Behind that machine's door the request needs the door's pass
// from the entry's headers_file, read per request, exactly as the home's read-through sends it; before this the relay sent only the
// pairing token and the door answered 401. The file never replaces the pairing token.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostsRoutes } from "../src/routes/hosts.js";
import { ReverseChannelHub, type HomeChannel } from "../src/domain/hosts/reverse-channel.js";

const PAIRING_TOKEN = "pairing-token-not-a-secret";
let home = "";
const prevHome = process.env.OPENRIG_HOME;
const seen: Array<Record<string, string>> = [];
const redirects: Array<string | undefined> = [];

function machine(hub: ReverseChannelHub, id: string): HomeChannel {
  let channel!: HomeChannel;
  const wire = {
    readyState: 1,
    send(data: string) {
      const f = JSON.parse(data) as { t: string; id: string; headers: Record<string, string>; redirect?: string };
      if (f.t !== "req") return;
      seen.push(f.headers); redirects.push(f.redirect);
      queueMicrotask(() => channel.onFrame(JSON.stringify({ t: "res", id: f.id, status: 200, headers: { "content-type": "application/json" }, body: "[]" })));
    },
    close() { wire.readyState = 3; },
  };
  channel = hub.attach(id, wire);
  return channel;
}
const app = (hub: ReverseChannelHub) => { const a = new Hono(); a.route("/api/hosts", hostsRoutes({ bearerToken: null, reverseHub: hub })); return a; };
const registry = (headersFile?: string) => writeFileSync(join(home, "hosts.yaml"), ["hosts:", "  - id: behind-door", "    transport: reverse",
  `    bearer_file: ${join(home, "host-behind-door.token")}`, ...(headersFile ? [`    headers_file: ${headersFile}`] : []), ""].join("\n"));

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "hosts-via-door-"));
  process.env.OPENRIG_HOME = home;
  writeFileSync(join(home, "host-behind-door.token"), `${PAIRING_TOKEN}\n`, { mode: 0o600 });
});
afterAll(() => { rmSync(home, { recursive: true, force: true }); if (prevHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = prevHome; });

describe("/api/hosts/<id>/via/<path> to a machine behind a sign-in door", () => {
  it("carries the door's pass from the entry's headers_file, read per request, beside the pairing token", async () => {
    const file = join(home, "behind-door.headers");
    writeFileSync(file, "Openrig-Door-Pass: pass-1\n", { mode: 0o600 });
    registry(file);
    const hub = new ReverseChannelHub(); machine(hub, "behind-door");
    expect((await app(hub).request("/api/hosts/behind-door/via/api/ps")).status).toBe(200);
    expect(seen.at(-1)?.["openrig-door-pass"]).toBe("pass-1");
    expect(seen.at(-1)?.authorization).toBe(`Bearer ${PAIRING_TOKEN}`);
    expect(redirects.at(-1)).toBe("manual");   // with the pass on it, that machine doesn't follow a redirect
    writeFileSync(file, "Openrig-Door-Pass: pass-2\n", { mode: 0o600 });   // renewed
    await app(hub).request("/api/hosts/behind-door/via/api/ps");
    expect(seen.at(-1)?.["openrig-door-pass"]).toBe("pass-2");
    hub.detach("behind-door");
  });

  it("an unreadable headers file sends nothing and says why; an entry without one is unchanged", async () => {
    registry(join(home, "missing.headers"));
    const hub = new ReverseChannelHub(); machine(hub, "behind-door");
    const before = seen.length;
    const r = await app(hub).request("/api/hosts/behind-door/via/api/ps");
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ error: "headers" });
    expect(seen.length).toBe(before);
    registry();
    expect((await app(hub).request("/api/hosts/behind-door/via/api/ps")).status).toBe(200);
    expect(seen.at(-1)?.["openrig-door-pass"]).toBeUndefined();
    expect(seen.at(-1)?.authorization).toBe(`Bearer ${PAIRING_TOKEN}`);
    expect(redirects.at(-1)).toBeUndefined();   // no file: the relay's redirect handling is as before
    hub.detach("behind-door");
  });
});
