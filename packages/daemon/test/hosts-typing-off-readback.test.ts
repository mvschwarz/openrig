// GET /api/hosts reads back a machine's typing_off choice as it's configured on this daemon, and says
// plainly where it's enforced (this daemon's relay only), never that the machine itself or any deployment enforces it.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { hostsRoutes } from "../src/routes/hosts.js";

let home: string;
let savedHome: string | undefined;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "typing-off-readback-"));
  savedHome = process.env["OPENRIG_HOME"];
  process.env["OPENRIG_HOME"] = home;
  // No machine answers: the read-back doesn't depend on reaching one.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

it("reads back each machine's configured seats, and that only this daemon's relay enforces them", async () => {
  writeFileSync(join(home, "hosts.yaml"), JSON.stringify({ hosts: [
    { id: "primary", transport: "http", url: "http://127.0.0.1:9", typing_off: ["lead-desk@team", "infra-admin@team"] },
    { id: "other", transport: "http", url: "http://127.0.0.1:9" },
    { id: "laptop", transport: "reverse", bearer_env: "LAPTOP_T", typing_off: ["lead-desk@team"] },
  ] }));
  const app = new Hono();
  app.route("/api/hosts", hostsRoutes());
  const res = await app.request("/api/hosts");
  expect(res.status).toBe(200);
  const body = await res.json() as { hosts: Array<Record<string, any>> };
  const byId = (id: string) => body.hosts.find((h) => h.id === id)!;
  expect(byId("primary").typing_off).toEqual(["lead-desk@team", "infra-admin@team"]);
  expect(byId("primary").typingOff).toEqual({ seats: ["lead-desk@team", "infra-admin@team"], enforcedBy: "this-relay",
    detail: expect.stringContaining("That machine isn't told and doesn't enforce it") });
  expect(byId("other")).not.toHaveProperty("typingOff");
  expect(byId("other")).not.toHaveProperty("typing_off");
  expect(byId("laptop").typingOff).toMatchObject({ seats: ["lead-desk@team"], enforcedBy: "this-relay" });
  // A machine called at its address is called directly by this machine's CLI; one that dials in is reached through this daemon,
  // so the CLI's --host verbs are relayed and the choice covers them.
  expect(byId("primary").typingOff.detail).toContain("anything that calls its daemon directly (including rig send --host");
  expect(byId("laptop").typingOff.detail).toContain("including rig send --host, rig broadcast --host and MCP rig_send with a host from this machine, since a machine that dials in is reached through this daemon");
  expect(byId("laptop").typingOff.detail).toContain("That machine isn't told and doesn't enforce it");
});
