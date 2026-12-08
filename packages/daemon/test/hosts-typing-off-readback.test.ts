// STAGE (Root's O1, D1): GET /api/hosts reads back a machine's typing_off choice as it's configured on this daemon, and says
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
    { id: "parent", transport: "http", url: "http://127.0.0.1:9", typing_off: ["founder-desk@ops", "sre-admin@ops"] },
    { id: "other", transport: "http", url: "http://127.0.0.1:9" },
    { id: "mini", transport: "reverse", bearer_env: "MINI_T", typing_off: ["founder-desk@ops"] },
  ] }));
  const app = new Hono();
  app.route("/api/hosts", hostsRoutes());
  const res = await app.request("/api/hosts");
  expect(res.status).toBe(200);
  const body = await res.json() as { hosts: Array<Record<string, any>> };
  const byId = (id: string) => body.hosts.find((h) => h.id === id)!;
  expect(byId("parent").typing_off).toEqual(["founder-desk@ops", "sre-admin@ops"]);
  expect(byId("parent").typingOff).toEqual({ seats: ["founder-desk@ops", "sre-admin@ops"], enforcedBy: "this-relay",
    detail: expect.stringContaining("That machine isn't told and doesn't enforce it") });
  expect(byId("other")).not.toHaveProperty("typingOff");
  expect(byId("other")).not.toHaveProperty("typing_off");
  expect(byId("mini").typingOff).toMatchObject({ seats: ["founder-desk@ops"], enforcedBy: "this-relay" });
});
