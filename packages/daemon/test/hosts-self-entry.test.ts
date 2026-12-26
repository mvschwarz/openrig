// GET /api/hosts marks a registry entry that names this daemon itself (`self: true`): a host registered before it was known to be
// this machine, or left behind by a move. It stays listed as the registry holds it; a client that lists this machine already skips it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { hostsRoutes } from "../src/routes/hosts.js";
import { setSelfHostId } from "../src/domain/hosts/fanout-contract.js";

const SELF = "home-box";
let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "hosts-self-entry-"));
  savedHome = process.env["OPENRIG_HOME"];
  process.env["OPENRIG_HOME"] = home;
  setSelfHostId(SELF);
  // Daemons by URL origin: this daemon's own address answers /healthz with its own id; the other machine with its own.
  const ids: Record<string, string> = { "http://127.0.0.1:7433": SELF, "http://127.0.0.1:7501": "lab-box" };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const id = ids[url.origin];
    if (!id) throw new TypeError("fetch failed: connect ECONNREFUSED");
    if (url.pathname === "/healthz") return Response.json({ ok: true, selfHostId: id });
    return new Response(null, { status: 404 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSelfHostId(null);
  if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

it("marks an entry named for this machine, or whose address answers as this machine, as self; another machine isn't", async () => {
  writeFileSync(join(home, "hosts.yaml"), JSON.stringify({ hosts: [
    { id: SELF, transport: "http", url: "http://127.0.0.1:9" },
    { id: "studio", transport: "http", url: "http://127.0.0.1:7433" },
    { id: "lab", transport: "http", url: "http://127.0.0.1:7501" },
    { id: "down", transport: "http", url: "http://127.0.0.1:9" },
  ] }));
  const app = new Hono();
  app.route("/api/hosts", hostsRoutes());
  const res = await app.request("/api/hosts");
  expect(res.status).toBe(200);
  const body = await res.json() as { hosts: Array<Record<string, unknown>> };
  expect(body.hosts.map((h) => [h.id, h.self ?? false])).toEqual([[SELF, true], ["studio", true], ["lab", false], ["down", false]]);
  // No directory to join: the rows carry no machineId, as before.
  expect(body.hosts.every((h) => !("machineId" in h))).toBe(true);
});
