// The HTTP face of a seat's context and its check: GET /api/rigs/:rigId/nodes/:logicalId/context, POST /api/context/check,
// GET /api/context/repairs/:id and POST /api/context/repairs/:id/apply. The CLI and Studio read these, so they answer alike.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { contextCheckRoutes } from "../src/routes/context-check.js";

function write(p: string, text: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }

let root: string, db: Database.Database, rigId: string, guidance: string, savedHome: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "context-check-routes-"));
  savedHome = process.env.OPENRIG_HOME;
  process.env.OPENRIG_HOME = path.join(root, "openrig");
  db = createFullTestDb();
  const repo = new RigRepository(db);
  rigId = repo.createRig("acme").id;
  const cwd = path.join(root, "work", "seat");
  const node = repo.addNode(rigId, "dev1.impl", { runtime: "claude-code", cwd });
  write(path.join(root, "docs", "team", "playbook.md"), "the playbook");
  guidance = write(path.join(cwd, "CLAUDE.md"), `# dev1-impl\nRead ${root}/docs/playbook.md first.\n`);
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
    .run(node.id, "[]", "[]", JSON.stringify([{ type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start"], idempotent: true, builtin: "session_identity" }]), "claude-code");
});
afterEach(() => {
  db.close();
  if (savedHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = savedHome;
  fs.rmSync(root, { recursive: true, force: true });
});

function checkApp(operatorToken: string | null = null) {
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("rigRepo" as never, new RigRepository(db) as never); await next(); });
  app.route("/api/context", contextCheckRoutes({ operatorToken }));
  return app;
}

describe("GET /api/rigs/:rigId/nodes/:logicalId/context", () => {
  it("serves the seat's ordered pieces with their sources, and 404s an unknown seat", async () => {
    const { app } = createTestApp(db);
    const res = await app.request(`/api/rigs/${rigId}/nodes/dev1.impl/context`);
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ order: number; kind: string; source: { layer: string } }>; seat: { logicalId: string } };
    expect(body.seat.logicalId).toBe("dev1.impl");
    expect(body.pieces.map((p) => [p.kind, p.source.layer])).toEqual([["seat-text", "seat"], ["identity", "openrig"]]);
    expect((await app.request(`/api/rigs/${rigId}/nodes/nope.nope/context`)).status).toBe(404);
  });
});

describe("/api/context", () => {
  it("checks a rig by name, keeps the repair, serves it, applies it, and the rerun passes", async () => {
    const app = checkApp();
    const res = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "acme" }), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(200);
    const body = await res.json() as { counts: { gaps: number; repairs: number }; seats: Array<{ findings: Array<{ repair?: { id: string; diff: string } }> }> };
    expect(body.counts).toMatchObject({ gaps: 1, repairs: 1 });
    const id = body.seats[0]!.findings[0]!.repair!.id;

    const shown = await app.request(`/api/context/repairs/${id}`);
    expect(shown.status).toBe(200);
    expect(((await shown.json()) as { file: string }).file).toBe(guidance);

    // An agent's call isn't refused (Build's read of #5439, C3): it applies, and the record names who asked; then it's undone the same way.
    const byAgent = await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme" } });
    expect(byAgent.status).toBe(200);
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ applied: { by: "dev2-qa@acme" } });
    const undoneByAgent = await app.request(`/api/context/repairs/${id}/undo`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme" } });
    expect(undoneByAgent.status).toBe(200);
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ undone: { by: "dev2-qa@acme" } });
    expect(fs.readFileSync(guidance, "utf8")).not.toContain(`${root}/docs/team/playbook.md`);

    // A person at their own terminal: no seat behind the call.
    const applied = await app.request(`/api/context/repairs/${id}/apply`, { method: "POST" });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({ ok: true, gone: true });
    expect(fs.readFileSync(guidance, "utf8")).toContain(`${root}/docs/team/playbook.md`);

    const undone = await app.request(`/api/context/repairs/${id}/undo`, { method: "POST", headers: { "x-openrig-session": "pat@external" } });
    expect(undone.status).toBe(200);
    expect(fs.readFileSync(guidance, "utf8")).not.toContain(`${root}/docs/team/playbook.md`);
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ undone: { by: "pat@external" } });
    expect((await app.request(`/api/context/repairs/${id}/apply`, { method: "POST" })).status).toBe(200);

    const again = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: rigId, seat: "dev1.impl" }), headers: { "content-type": "application/json" } });
    expect(((await again.json()) as { counts: { gaps: number } }).counts.gaps).toBe(0);
  });

  it("with an operator bearer configured, proposing, applying and undoing a repair take a seat on this machine or the bearer; reading and checking take neither (#5439)", async () => {
    const app = checkApp("op-secret");
    const checked = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "acme" }), headers: { "content-type": "application/json" } });
    expect(checked.status).toBe(200);
    const id = ((await checked.json()) as { seats: Array<{ findings: Array<{ repair?: { id: string } }> }> }).seats.flatMap((s) => s.findings).find((f) => f.repair)!.repair!.id;
    expect((await app.request(`/api/context/repairs/${id}`)).status).toBe(200);
    for (const verb of ["propose", "apply", "undo"]) {
      const res = await app.request(`/api/context/repairs/${id}/${verb}`, { method: "POST", body: JSON.stringify({ person: "pat" }), headers: { "content-type": "application/json" } });
      expect(res.status, verb).toBe(401);
    }
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/playbook.md first.`);
    // A seat on this machine holds no bearer: its own apply and undo go through, recorded as that seat.
    const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const bySeat = await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme" } }, local);
    expect(bySeat.status).toBe(200);
    // Another seat's repair (dev1.impl's) acted on by dev2-qa: allowed in this trusted room, and recorded as attribution with how the name
    // came, never as the repair seat's own act (A1).
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ applied: { by: "dev2-qa@acme", via: "local-client" } });
    expect((await app.request(`/api/context/repairs/${id}/undo`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme" } }, local)).status).toBe(200);
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ undone: { by: "dev2-qa@acme", via: "local-client" } });
    // A seat header from off this machine, or naming another host, isn't a seat here.
    expect((await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme" } }, { incoming: { socket: { remoteAddress: "203.0.113.9" } } })).status).toBe(401);
    expect((await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme@other-host" } }, local)).status).toBe(401);
    expect((await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme", "x-forwarded-for": "203.0.113.9" } }, local)).status).toBe(401);
    // Nor one its own client marked origin-unknown: a seat on a direct endpoint that couldn't show it's on this machine (a forwarded port
    // from another machine looks local), which the queue doesn't count as this machine's own either.
    expect((await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { "x-openrig-session": "dev2-qa@acme", "x-openrig-origin-unknown": "true" } }, local)).status).toBe(401);
    // The operator's bearer, with no seat.
    const applied = await app.request(`/api/context/repairs/${id}/apply`, { method: "POST", headers: { authorization: "Bearer op-secret" } });
    expect(applied.status).toBe(200);
    expect(await (await app.request(`/api/context/repairs/${id}`)).json()).toMatchObject({ applied: { by: null, via: "operator-token" } });
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${root}/docs/team/playbook.md first.`);
  });

  it("says plainly what's wrong with a request", async () => {
    const app = checkApp();
    expect((await app.request("/api/context/check", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "nope" }), headers: { "content-type": "application/json" } })).status).toBe(404);
    expect((await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "acme", seat: "x.y" }), headers: { "content-type": "application/json" } })).status).toBe(404);
    // An adopted seat keeps the session name it came with: found by that name, with or without its rig (#5439).
    const node = db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = 'dev1.impl'").get(rigId) as { id: string };
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-adopted', ?, 'my-existing-claude', 'running')").run(node.id);
    for (const body of [{ seat: "my-existing-claude" }, { rig: "acme", seat: "my-existing-claude" }]) {
      const res = await app.request("/api/context/check", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
      expect(res.status, JSON.stringify(body)).toBe(200);
    }
    // A rig that isn't on this daemon is a 404, never "any rig": a same-named seat elsewhere isn't checked in its place (IyK-i).
    const elsewhere = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "nope", seat: "my-existing-claude" }), headers: { "content-type": "application/json" } });
    expect(elsewhere.status).toBe(404);
    expect((await app.request("/api/context/seat?seat=my-existing-claude&rig=nope")).status).toBe(404);
    // Nothing after the "@" is not found, never a lookup that repeats until the stack runs out (I1LoC).
    expect((await app.request("/api/context/seat?seat=missing@")).status).toBe(404);
    expect((await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ seat: "missing@" }), headers: { "content-type": "application/json" } })).status).toBe(404);
    expect((await app.request("/api/context/repairs/0123456789abcdef")).status).toBe(404);
    expect((await app.request("/api/context/repairs/..%2F..%2Fx/apply", { method: "POST" })).status).toBe(404);
  });
});
