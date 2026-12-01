import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { transportRoutes } from "../src/routes/transport.js";
import { createFullTestDb } from "./helpers/test-app.js";

// A person's own agent that hands its new team the goal with a plain, unsigned `rig send` gets a receipt saying the send
// created no task and no return route, with the queue create that records the same goal as routed work. The trigger is
// structural (no sender identity, one agent seat on a team's rig); the message's text is never read.
describe("an unsigned send to one team seat says it created no task or return route", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  const ROUTED = "rig queue create --destination dev-impl@my-team --return-route auto --summary \"<the goal in a sentence>\" --body-file <file>";

  function post(opts: { sessions: Array<{ sessionName: string; rigName: string }>; result: Record<string, unknown>; sender?: string; text?: string }) {
    const transport = {
      resolveSessions: async () => ({ ok: true, sessions: opts.sessions.map(s => ({ ...s, nodeLogicalId: "dev.impl" })) }),
      send: async () => ({ ...opts.result }),
    } as unknown as SessionTransport;
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("sessionTransport" as never, transport);
      c.set("db" as never, db);
      await next();
    });
    app.route("/api/transport", transportRoutes());
    return app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(opts.sender ? { "X-OpenRig-Session": opts.sender } : {}) },
      body: JSON.stringify({ session: opts.sessions[0]!.sessionName, text: opts.text ?? "Build the login page" }),
    });
  }
  const team = [{ sessionName: "dev-impl@my-team", rigName: "my-team" }];
  const sent = { ok: true, sessionName: "dev-impl@my-team", verified: false, submission: "reported" };

  it("names the missing task and route, and the queue create that records the same goal", async () => {
    const res = await post({ sessions: team, result: sent });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    const warning = String(body.warning);
    expect(warning).toContain("dev-impl@my-team has no way of knowing who sent it");
    expect(warning).toContain("created no queue task and no return route");
    expect(warning).toContain("record the same goal as a queue task, which also signs it");
    expect(warning).toContain("dev-impl@my-team can't send its questions back to this conversation");
    expect(warning).toContain(ROUTED);
    expect(warning).toContain("it's the goal you just sent");
    expect(warning).toContain("not a second assignment");
    expect(warning).toContain("use it for this work from then on");
    // It replaces the sign-it advice, whose --source route gives the seat no way back to this conversation.
    expect(warning).not.toContain("--source <you>@external");
  });

  it("keeps the transport's own result: an unconfirmed submission stays unconfirmed, and nothing says delivered", async () => {
    const unconfirmed = { ok: true, sessionName: "dev-impl@my-team", verified: false, submission: "unconfirmed" };
    const body = (await (await post({ sessions: team, result: unconfirmed })).json()) as Record<string, unknown>;
    expect({ ok: body.ok, verified: body.verified, submission: body.submission }).toEqual({ ok: true, verified: false, submission: "unconfirmed" });
    expect(String(body.warning)).toContain(ROUTED);
    expect(String(body.warning)).not.toMatch(/\b(delivered|sent to)\b/i);
  });

  it("joins a warning the transport already gave", async () => {
    const body = (await (await post({ sessions: team, result: { ...sent, warning: "dev-impl@my-team was mid-work." } })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toMatch(/^dev-impl@my-team was mid-work\. This message carries no sender identity/);
  });

  it("doesn't depend on the message: a short, non-task text gets the same receipt", async () => {
    const body = (await (await post({ sessions: team, result: sent, text: "thanks" })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toContain(ROUTED);
  });

  it("keeps the kernel's pane path as it was: an unsigned send to the operator gets the existing sign-it notice", async () => {
    const operator = [{ sessionName: "operator-agent@kernel", rigName: "kernel" }];
    const body = (await (await post({ sessions: operator, result: { ...sent, sessionName: "operator-agent@kernel" } })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toMatch(/^Delivered without sender identity/);
    expect(String(body.warning)).toContain("Follow up and sign it");
    expect(String(body.warning)).not.toContain("--return-route auto");
  });

  it("keeps the existing notice for a terminal seat, which gets exact text rather than work", async () => {
    const body = (await (await post({ sessions: team, result: { ...sent, envelopeOmitted: true } })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toMatch(/^Delivered without sender identity/);
    expect(String(body.warning)).not.toContain("--return-route auto");
  });

  it("keeps the existing notice when the send reached more than one session", async () => {
    const two = [...team, { sessionName: "dev-qa@my-team", rigName: "my-team" }];
    const body = (await (await post({ sessions: two, result: sent })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toMatch(/^Delivered without sender identity/);
  });

  it("adds nothing to a signed send", async () => {
    const body = (await (await post({ sessions: team, result: sent, sender: "dev-qa@my-team" })).json()) as Record<string, unknown>;
    expect(body.warning).toBeUndefined();
  });
});
