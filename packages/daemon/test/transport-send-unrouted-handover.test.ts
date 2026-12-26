import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { transportRoutes } from "../src/routes/transport.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";

// A person's own agent that hands its new team the goal with a plain, unsigned `rig send` gets a receipt saying the send
// created no task and no return route, with the queue create that records the same goal as routed work. The trigger is
// structural (no sender identity, one agent seat on a team's rig); the message's text is never read.
describe("an unsigned send to one team seat says it created no task or return route", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  const ROUTED = "rig queue create --destination dev-impl@my-team --return-route auto --summary \"<the goal in a sentence>\" --body-file <file>";

  // A bound terminal seat on the team's rig, as `send()` recognises one (terminal-seat.ts): its shell gets exact text, not work.
  function seedTerminalSeat() {
    const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
    const node = rigs.addNode(rigs.createRig("my-team").id, "shell", { runtime: "terminal" });
    const session = sessions.registerSession(node.id, "shell@my-team");
    sessions.updateStatus(session.id, "running");
    sessions.updateBinding(node.id, { tmuxSession: "shell@my-team" });
  }

  function post(opts: { sessions: Array<{ sessionName: string; rigName: string }>; result: Record<string, unknown>; sender?: string; text?: string;
    extra?: Record<string, unknown> }) {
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
      body: JSON.stringify({ session: opts.sessions[0]!.sessionName, text: opts.text ?? "Build the login page", ...opts.extra }),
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
    expect(String(body.warning)).toContain("rig queue create --source <you>@external");
    expect(String(body.warning)).not.toContain("--return-route auto");
  });

  // An unsigned "catch me up" to a kernel seat was answered in that seat's pane, which the asker could only read by capturing
  // it. The notice says where the answer to the declared-sender task comes back, and how to read it whole.
  it("the sign-it notice says the seat's answer comes back on that task, read whole with rig queue show --full", async () => {
    const advisor = [{ sessionName: "advisor-lead@kernel", rigName: "kernel" }];
    const body = (await (await post({ sessions: advisor, result: { ...sent, sessionName: "advisor-lead@kernel" } })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toContain("rig queue create --source <you>@external");
    expect(String(body.warning)).toContain("The seat's answer comes back on that task, not on its screen: once the task is closed, "
      + "`rig queue show <id> --full`, with the ID the create printed, gives who closed it and their whole note.");
  });

  // Whether the destination is a terminal seat is read from the destination, as send() reads it, not from the result: a raw
  // send, --dangerously-interact or an MCP rig_send carries no exactText, so the result never says envelopeOmitted.
  const shell = [{ sessionName: "shell@my-team", rigName: "my-team" }];
  const shellSent = { ...sent, sessionName: "shell@my-team" };
  it.each([
    ["a send with exact text (the result says the envelope was left off)", { exactText: "ls" }, { envelopeOmitted: true }],
    ["a raw send, or an MCP rig_send, which carries no exact text", {}, {}],
    ["keys for a prompt (--dangerously-interact)", { dangerouslyInteract: true, reason: "answer the prompt" }, {}],
  ])("keeps the existing notice for a terminal seat: %s", async (_name, extra, resultExtra) => {
    seedTerminalSeat();
    const body = (await (await post({ sessions: shell, result: { ...shellSent, ...resultExtra }, extra })).json()) as Record<string, unknown>;
    expect(String(body.warning)).toMatch(/^Delivered without sender identity/);
    expect(String(body.warning)).not.toContain("--return-route auto");
  });

  // Keys for a dialog and the bare Enter that submits staged text are aimed at the prompt, not a message the seat reads.
  it.each([
    ["keys for a prompt (--dangerously-interact)", { dangerouslyInteract: true, reason: "answer the prompt" }],
    ["the bare Enter that submits staged text (submitOnly)", { submitOnly: true }],
  ])("keeps the existing notice for an agent seat given %s", async (_name, extra) => {
    const body = (await (await post({ sessions: team, result: sent, extra })).json()) as Record<string, unknown>;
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

  // From a plain shell on this host, the CLI names this machine's default person as the send's default return route (or says
  // why there's none). The receipt says which: the route the message carries, or that none is attached and how to set one.
  it("with a default return route, says the questions can come back to that person, and that the route approves nothing", async () => {
    const body = (await (await post({ sessions: team, result: sent, extra: { defaultReturnRoute: "ada@external" } })).json()) as Record<string, unknown>;
    const warning = String(body.warning);
    expect(warning).toContain("dev-impl@my-team has no way of knowing who sent it");
    expect(warning).toContain("Its default return route is ada@external, the receiving daemon's default person");
    expect(warning).toContain("dev-impl@my-team's questions go to ada@external's Needs you");
    expect(warning).toContain("approves nothing");
    expect(warning).not.toContain("can't send its questions back");
    expect(warning).toContain(ROUTED); // recording the goal as a task still signs it and tracks it
  });

  it("with no default person, says no return route is attached and how to set one", async () => {
    const body = (await (await post({ sessions: team, result: sent, extra: { noDefaultReturnRoute: "no person is registered" } })).json()) as Record<string, unknown>;
    const warning = String(body.warning);
    expect(warning).toContain("can't send its questions back to this conversation");
    expect(warning).toContain("No return route is attached: no person is registered.");
    expect(warning).toContain("rig gateway human add <your id>");
    expect(warning).toContain("rig gateway default <id>");
    expect(warning).toContain(ROUTED);
  });

  it("ignores a default return route on a signed send", async () => {
    const body = (await (await post({ sessions: team, result: sent, sender: "dev-qa@my-team", extra: { defaultReturnRoute: "ada@external" } })).json()) as Record<string, unknown>;
    expect(body.warning).toBeUndefined();
  });

  // The same send relayed from another host (`rig send --host`, MCP rig_send with a host). A queue task created from there
  // can't bring the seat's questions back: its route names the caller's host, and this host delivers only to routes on its
  // own. So the receipt says so and offers no queue create, which, followed there, would make the task on the caller's host.
  const relayed = { fromAnotherHost: true };
  it("relayed from another host, says a task from there wouldn't bring the questions back, and offers no queue create", async () => {
    const body = (await (await post({ sessions: team, result: sent, extra: relayed })).json()) as Record<string, unknown>;
    const warning = String(body.warning);
    expect(warning).toContain("dev-impl@my-team has no way of knowing who sent it");
    expect(warning).toContain("created no queue task and no return route");
    expect(warning).toContain("It was sent from a different host than dev-impl@my-team's");
    expect(warning).toContain("dev-impl@my-team's host doesn't deliver to a return route on another host");
    expect(warning).toContain("so they'd take the usual path on dev-impl@my-team's host");
    expect(warning).toContain("wouldn't bring dev-impl@my-team's questions back to this conversation");
    expect(warning).not.toContain("rig queue create");
    expect(warning).not.toContain("--return-route");
    expect({ ok: body.ok, verified: body.verified, submission: body.submission }).toEqual({ ok: true, verified: false, submission: "reported" });
  });

  // There the sign-it notice keeps its two signing routes and leaves out the declared-sender queue create, which run where the
  // notice is read would make the task on the caller's host.
  it("relayed from another host, keeps the sign-it notice where a local send keeps it, without its queue create, and adds nothing to a signed send", async () => {
    const operator = [{ sessionName: "operator-agent@kernel", rigName: "kernel" }];
    const kernel = (await (await post({ sessions: operator, result: { ...sent, sessionName: "operator-agent@kernel" }, extra: relayed })).json()) as Record<string, unknown>;
    expect(String(kernel.warning)).toMatch(/^Delivered without sender identity/);
    expect(String(kernel.warning)).toContain("has no way of knowing who sent it. Follow up and sign it: from a seat shell the header stamps automatically");
    expect(String(kernel.warning)).toContain("rig attach --self");
    expect(String(kernel.warning)).not.toContain("rig queue create");
    seedTerminalSeat();
    const terminal = (await (await post({ sessions: shell, result: shellSent, extra: relayed })).json()) as Record<string, unknown>;
    expect(String(terminal.warning)).toMatch(/^Delivered without sender identity/);
    expect(String(terminal.warning)).not.toContain("rig queue create");
    const signed = (await (await post({ sessions: team, result: sent, sender: "dev-qa@my-team", extra: relayed })).json()) as Record<string, unknown>;
    expect(signed.warning).toBeUndefined();
  });
});
