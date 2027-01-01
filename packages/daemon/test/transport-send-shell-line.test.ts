import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { rawShellLineWarning, transportRoutes } from "../src/routes/transport.js";
import { createFullTestDb } from "./helpers/test-app.js";

// A line typed into a Claude Code prompt that starts with `!` runs as a shell command there. A send typed exactly as given
// (`rig send --raw`, its fan-out, the MCP rig_send tool: no exactText, no envelopeSender) still goes ahead, and its result
// warns. The route is where both the CLI and the MCP tool pass, so the check lives here.
describe("a send typed as given warns about a line a Claude Code prompt runs as a shell command", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  const SHELL = /starts with "!".*shell command/;

  function app(transport: Partial<SessionTransport>) {
    const a = new Hono();
    a.use("*", async (c, next) => {
      c.set("sessionTransport" as never, transport as SessionTransport);
      c.set("db" as never, db);
      await next();
    });
    a.route("/api/transport", transportRoutes());
    return a;
  }

  function send(body: Record<string, unknown>, result: Record<string, unknown> = { ok: true, sessionName: "dev-impl@my-rig" }) {
    const typed: string[] = [];
    const a = app({
      resolveSessions: (async () => ({ ok: true, sessions: [{ sessionName: "dev-impl@my-rig", rigName: "my-rig", nodeLogicalId: "dev.impl" }] })) as never,
      send: (async (_session: string, text: string) => { typed.push(text); return { ...result }; }) as never,
    });
    const res = a.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", ...body }),
    });
    return { res, typed };
  }

  it.each([
    ["leading !", "!echo hi"],
    ["indented !", "  \t!echo hi"],
    ["! after LF", "status ok\n!echo hi"],
    ["! after CR", "status ok\r!echo hi"],
    ["! after CRLF", "status ok\r\n  !echo hi"],
  ])("a raw or MCP send with %s is typed as given and warns", async (_name, text) => {
    const { res, typed } = send({ text });
    const response = await res;
    expect(response.status).toBe(200);
    expect(typed).toEqual([text]);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(String(body.warning)).toMatch(SHELL);
    expect(String(body.warning)).toContain("--dangerously-interact");
  });

  it.each([["! later in the line", "hello! world"], ["no !", "/compact"], ["! after other text", "a !b"]])(
    "no warning for %s", async (_name, text) => {
      const body = (await (await send({ text }).res).json()) as Record<string, unknown>;
      expect(body.warning).toBeUndefined();
    });

  it("an enveloped send (exactText present) is unchanged: the From/To line comes first", async () => {
    const body = (await (await send({ text: "From: orch@my-rig\n---\n!echo hi\n---", exactText: "!echo hi" }).res).json()) as Record<string, unknown>;
    expect(body.warning).toBeUndefined();
  });

  it("--dangerously-interact --reason and the bare Enter are aimed at the prompt and get no warning", async () => {
    const keys = (await (await send({ text: "!", dangerouslyInteract: true, reason: "answer a prompt" }).res).json()) as Record<string, unknown>;
    expect(keys.warning).toBeUndefined();
    const enter = (await (await send({ text: "!x", submitOnly: true }).res).json()) as Record<string, unknown>;
    expect(enter.warning).toBeUndefined();
  });

  it("joins a warning the transport already gave, and a retained send warns too", async () => {
    const joined = (await (await send({ text: "!x" }, { ok: true, warning: "dev-impl@my-rig was mid-work." }).res).json()) as Record<string, unknown>;
    expect(String(joined.warning)).toMatch(/^dev-impl@my-rig was mid-work\. A line of this message starts with "!"/);
    const retained = (await (await send({ text: "!x" }, { ok: true, outcome: "retained", sent: false }).res).json()) as Record<string, unknown>;
    expect(String(retained.warning)).toMatch(SHELL);
  });

  it("a refused send carries no warning: nothing was typed", async () => {
    const { res } = send({ text: "!x" }, { ok: false, reason: "mid_work", error: "busy" });
    const body = (await (await res).json()) as Record<string, unknown>;
    expect(body.warning).toBeUndefined();
  });

  it("an unsigned raw send keeps the unknown-sender notice after the warning", async () => {
    const a = app({
      resolveSessions: (async () => ({ ok: true, sessions: [{ sessionName: "dev-impl@my-rig", rigName: "my-rig", nodeLogicalId: "dev.impl" }] })) as never,
      send: (async () => ({ ok: true, sessionName: "dev-impl@my-rig" })) as never,
    });
    const res = await a.request("/api/transport/send", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "!x" }) });
    const warning = String(((await res.json()) as Record<string, unknown>).warning);
    expect(warning).toMatch(/^A line of this message starts with "!"/);
    expect(warning).toContain("carries no sender identity");
  });

  function broadcast(body: Record<string, unknown>, result: Record<string, unknown> = { total: 2, sent: 2, failed: 0, results: [] }) {
    const a = app({ broadcast: (async () => ({ ...result })) as never });
    return a.request("/api/transport/broadcast", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ sessions: ["a@my-rig", "b@my-rig"], ...body }) });
  }

  it("a raw fan-out (no envelopeSender) warns; an enveloped fan-out or rig broadcast doesn't", async () => {
    const raw = (await (await broadcast({ text: "ok\r!echo hi" })).json()) as Record<string, unknown>;
    expect(raw.sent).toBe(2);
    expect(String(raw.warning)).toMatch(SHELL);
    const enveloped = (await (await broadcast({ text: "!echo hi", envelopeSender: "orch@my-rig" })).json()) as Record<string, unknown>;
    expect(enveloped.warning).toBeUndefined();
    const keys = (await (await broadcast({ text: "!", dangerouslyInteract: true, reason: "answer" })).json()) as Record<string, unknown>;
    expect(keys.warning).toBeUndefined();
    const none = (await (await broadcast({ text: "!x" }, { total: 2, sent: 0, failed: 2, results: [] })).json()) as Record<string, unknown>;
    expect(none.warning).toBeUndefined();
  });

  it("rawShellLineWarning splits on LF, CR and CRLF and ignores a later !", () => {
    expect(rawShellLineWarning("a\r\n!b")).toMatch(SHELL);
    expect(rawShellLineWarning("a !b\nc!")).toBeNull();
  });

  it("the advice qualifies the ordinary-message remedy for terminal seats and marks the flags as CLI", () => {
    const warning = String(rawShellLineWarning("!ls"));
    expect(warning).toContain("may run it as a shell command");
    expect(warning).not.toContain("runs that line");
    expect(warning).toContain("From the CLI, an ordinary message (without --raw) adds the envelope at an agent seat; a terminal seat gets the exact text either way.");
    expect(warning).not.toContain("or send it as an ordinary message");
    expect(warning).toContain("from the CLI, use --dangerously-interact --reason");
  });
});
