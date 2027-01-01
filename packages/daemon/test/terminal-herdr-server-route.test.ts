import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { terminalRoutes } from "../src/routes/terminal.js";

// Herdr for "Herdr in Studio": GET says whether this computer's Studio has Herdr and whether it runs; POST starts Herdr's own server, with
// the terminal token only (Studio's host sends it when a person asks for Herdr in Studio).
const TOKEN = "herdr-server-token";
function app(h?: { state(): { available: boolean; running: boolean }; start(): Promise<unknown> }) {
  const a = new Hono();
  a.use("*", async (c, next) => { if (h) c.set("studioHerdr" as never, h as never); await next(); });
  a.route("/api/terminal", terminalRoutes({ bearerToken: TOKEN }));
  return a;
}
const post = (a: Hono, token: string | null = TOKEN) => a.request("/api/terminal/herdr/server", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} });

describe("the Herdr server route", () => {
  it("reads the running Studio's Herdr, and without one says it has none", async () => {
    expect(await (await app({ state: () => ({ available: true, running: false }), start: async () => ({}) }).request("/api/terminal/herdr/server")).json()).toEqual({ ok: true, available: true, running: false });
    expect(await (await app().request("/api/terminal/herdr/server")).json()).toEqual({ ok: true, available: false, running: false });
  });

  it("starts it only with the terminal token, and says what happened", async () => {
    let calls = 0;
    const a = app({ state: () => ({ available: true, running: false }), start: async () => { calls++; return { ok: true, started: true }; } });
    expect((await post(a, null)).status).toBe(401);
    expect((await post(a, "wrong")).status).toBe(401);
    expect(calls).toBe(0);
    const r = await post(a);
    expect(r.status).toBe(200); expect(await r.json()).toEqual({ ok: true, started: true });
    expect(calls).toBe(1);
    const changed = await post(app({ state: () => ({ available: true, running: false }), start: async () => ({ ok: false, code: "herdr_changed", why: "Studio could not use the Herdr binary it found when it started. Check your Herdr installation, then restart Studio." }) }));
    expect(changed.status).toBe(409);
    expect((await changed.json()).code).toBe("herdr_changed");
    expect((await post(app())).status).toBe(404);
  });
});
