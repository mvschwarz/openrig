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
import { contextCheckRoutes, resolveSeatRef } from "../src/routes/context-check.js";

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

  it("resolves rig names and unqualified sessions to the newest live rig, ignoring archived generations while still allowing explicit archived rig ids", async () => {
    const repo = new RigRepository(db);
    const oldRigId = rigId;
    const oldNode = db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = 'dev1.impl'").get(oldRigId) as { id: string };
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-old-canon', ?, 'dev1-impl@acme', 'exited')").run(oldNode.id);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-old-adopted', ?, 'my-existing-claude', 'exited')").run(oldNode.id);
    repo.archiveRig(oldRigId);

    const liveRigId = repo.createRig("acme").id;
    const liveCwd = path.join(root, "work", "live-seat");
    const liveDev1 = repo.addNode(liveRigId, "dev1.impl", { runtime: "claude-code", cwd: liveCwd });
    write(path.join(liveCwd, "CLAUDE.md"), `# dev1-impl\nRead ${root}/docs/team/playbook.md first.\n`);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(liveDev1.id, "[]", "[]", "[]", "claude-code");
    const qaCwd = path.join(root, "work", "live-qa");
    const liveQa = repo.addNode(liveRigId, "dev2.qa", { runtime: "claude-code", cwd: qaCwd });
    write(path.join(qaCwd, "CLAUDE.md"), "# dev2-qa\n");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(liveQa.id, "[]", "[]", "[]", "claude-code");

    const app = checkApp();

    // Name lookup resolves the live generation (0 gaps, includes new seat dev2.qa), not the archived one (1 gap).
    const liveCheck = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "acme" }), headers: { "content-type": "application/json" } });
    expect(liveCheck.status).toBe(200);
    const liveCheckBody = await liveCheck.json() as { rig: { id: string; name: string }; counts: { gaps: number }; seats: Array<{ seat: { logicalId: string } }> };
    expect(liveCheckBody.rig).toEqual({ id: liveRigId, name: "acme" });
    expect(liveCheckBody.counts.gaps).toBe(0);
    expect(liveCheckBody.seats.map((s) => s.seat.logicalId).sort()).toEqual(["dev1.impl", "dev2.qa"]);

    // New seat in the live generation is found by rig name.
    const qaRes = await app.request("/api/context/seat?seat=dev2.qa&rig=acme");
    expect(qaRes.status).toBe(200);
    expect(((await qaRes.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: liveRigId, logicalId: "dev2.qa" });

    // Unqualified session name skips the archived generation's stored session and resolves to the live rig even before the live seat has a session row.
    const bySession = await app.request("/api/context/seat?seat=dev1-impl@acme");
    expect(bySession.status).toBe(200);
    expect(((await bySession.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: liveRigId, logicalId: "dev1.impl" });

    const checkBySession = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ seat: "dev1-impl@acme" }), headers: { "content-type": "application/json" } });
    expect(checkBySession.status).toBe(200);
    expect(await checkBySession.json()).toMatchObject({ rig: { id: liveRigId, name: "acme" }, counts: { gaps: 0 } });

    // An adopted session belonging only to an archived rig does not match unqualified lookups, but explicit archived rig id still resolves it.
    expect((await app.request("/api/context/seat?seat=my-existing-claude")).status).toBe(404);
    const explicitAdopted = await app.request(`/api/context/seat?seat=my-existing-claude&rig=${encodeURIComponent(oldRigId)}`);
    expect(explicitAdopted.status).toBe(200);
    expect(((await explicitAdopted.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: oldRigId, logicalId: "dev1.impl" });

    const explicitOldCheck = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: oldRigId }), headers: { "content-type": "application/json" } });
    expect(explicitOldCheck.status).toBe(200);
    expect(await explicitOldCheck.json()).toMatchObject({ rig: { id: oldRigId, name: "acme" }, counts: { gaps: 1 } });

    // When two unarchived rigs share the same name (e.g., after unarchiving an older generation) even with equal created_at,
    // both name and unqualified session lookups resolve the newest generation rather than an older rig's stored session row,
    // and a seat removed in the newer generation does not leak through from the shadowed older generation.
    const oldOnlyNode = repo.addNode(oldRigId, "legacy.ops", { runtime: "claude-code", cwd: path.join(root, "work", "legacy-ops") });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-old-only', ?, 'legacy-ops@acme', 'exited')").run(oldOnlyNode.id);
    repo.unarchiveRig(oldRigId);
    db.prepare("UPDATE rigs SET created_at = '2026-12-27 12:00:00' WHERE id IN (?, ?)").run(oldRigId, liveRigId);
    const twoUnarchivedCheck = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "acme" }), headers: { "content-type": "application/json" } });
    expect(twoUnarchivedCheck.status).toBe(200);
    expect(await twoUnarchivedCheck.json()).toMatchObject({ rig: { id: liveRigId, name: "acme" }, counts: { gaps: 0 } });
    const twoUnarchivedSeat = await app.request("/api/context/seat?seat=dev1-impl@acme");
    expect(twoUnarchivedSeat.status).toBe(200);
    expect(((await twoUnarchivedSeat.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: liveRigId, logicalId: "dev1.impl" });
    expect((await app.request("/api/context/seat?seat=legacy-ops@acme")).status).toBe(404);
    expect((await app.request(`/api/context/seat?seat=legacy-ops@acme&rig=${encodeURIComponent(oldRigId)}`)).status).toBe(200);

    // An archived-only rig is 404 by name or unqualified session (even if a session name ends in `@<archived-rig-id>`), but reachable by explicit id.
    const retiredId = repo.createRig("retired").id;
    const retiredNode = repo.addNode(retiredId, "lead.pm", { runtime: "claude-code", cwd: path.join(root, "work", "retired") });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-retired', ?, 'lead-pm@retired', 'exited')").run(retiredNode.id);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-retired-id-suffix', ?, ?, 'exited')").run(retiredNode.id, `lead-pm@${retiredId}`);
    repo.archiveRig(retiredId);

    expect((await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: "retired" }), headers: { "content-type": "application/json" } })).status).toBe(404);
    expect((await app.request("/api/context/seat?seat=lead-pm@retired")).status).toBe(404);
    expect((await app.request(`/api/context/seat?seat=${encodeURIComponent(`lead-pm@${retiredId}`)}`)).status).toBe(404);
    expect((await app.request(`/api/context/seat?seat=${encodeURIComponent(`lead-pm@${retiredId}`)}&rig=${encodeURIComponent(retiredId)}`)).status).toBe(200);
    expect((await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ rig: retiredId }), headers: { "content-type": "application/json" } })).status).toBe(200);
  });

  it("prefers an exact stored adopted session name in another live rig over a derived canonical match in an unlaunched suffix rig", async () => {
    const repo = new RigRepository(db);
    // Archive `acme` (which has an unlaunched `dev1.impl` node and no stored session row), adopt `dev1-impl@acme` into live rig `beta`,
    // then unarchive `acme`: both endpoints still resolve the adopted session in `beta` before falling back to `acme`'s derived node.
    repo.archiveRig(rigId);

    const betaId = repo.createRig("beta").id;
    const betaCwd = path.join(root, "work", "beta-support");
    const supportNode = repo.addNode(betaId, "support.pm", { runtime: "claude-code", cwd: betaCwd });
    write(path.join(betaCwd, "CLAUDE.md"), "# support-pm\n");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(supportNode.id, "[]", "[]", "[]", "claude-code");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-adopted-beta', ?, 'dev1-impl@acme', 'running')").run(supportNode.id);

    repo.unarchiveRig(rigId);
    const app = checkApp();

    const seatRes = await app.request("/api/context/seat?seat=dev1-impl@acme");
    expect(seatRes.status).toBe(200);
    expect(((await seatRes.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: betaId, logicalId: "support.pm" });

    const checkRes = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ seat: "dev1-impl@acme" }), headers: { "content-type": "application/json" } });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({ rig: { id: betaId, name: "beta" }, counts: { gaps: 0 } });

    // Explicitly naming `rig: "acme"` still scopes to `acme`'s own node.
    const explicitAcme = await app.request("/api/context/seat?seat=dev1-impl@acme&rig=acme");
    expect(explicitAcme.status).toBe(200);
    expect(((await explicitAcme.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId, logicalId: "dev1.impl" });
  });

  it("prefers a newer adopted session in another live rig over an older exited registration in the suffix rig", async () => {
    const repo = new RigRepository(db);
    const acmeNode = db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = 'dev1.impl'").get(rigId) as { id: string };
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-acme-exited', ?, 'dev1-impl@acme', 'exited')").run(acmeNode.id);

    const betaId = repo.createRig("beta").id;
    const betaCwd = path.join(root, "work", "beta-adopted");
    const supportNode = repo.addNode(betaId, "support.pm", { runtime: "claude-code", cwd: betaCwd });
    write(path.join(betaCwd, "CLAUDE.md"), "# support-pm\n");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(supportNode.id, "[]", "[]", "[]", "claude-code");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-beta-adopted', ?, 'dev1-impl@acme', 'running')").run(supportNode.id);

    // Even when `acme` has a newer created_at than `beta`, the newer session registration (`s.rowid DESC`) wins.
    db.prepare("UPDATE rigs SET created_at = '2026-12-27 10:00:00' WHERE id = ?").run(betaId);
    db.prepare("UPDATE rigs SET created_at = '2026-12-27 12:00:00' WHERE id = ?").run(rigId);

    const app = checkApp();

    const seatRes = await app.request("/api/context/seat?seat=dev1-impl@acme");
    expect(seatRes.status).toBe(200);
    expect(((await seatRes.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId: betaId, logicalId: "support.pm" });

    const checkRes = await app.request("/api/context/check", { method: "POST", body: JSON.stringify({ seat: "dev1-impl@acme" }), headers: { "content-type": "application/json" } });
    expect(checkRes.status).toBe(200);
    expect(await checkRes.json()).toMatchObject({ rig: { id: betaId, name: "beta" }, counts: { gaps: 0 } });

    // Explicit `rig: "acme"` still scopes to `acme`.
    const explicitAcme = await app.request("/api/context/seat?seat=dev1-impl@acme&rig=acme");
    expect(explicitAcme.status).toBe(200);
    expect(((await explicitAcme.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId, logicalId: "dev1.impl" });

    // Once `acme` registers an even newer session under `dev1-impl@acme`, unqualified lookup resolves back to `acme`.
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-acme-restarted', ?, 'dev1-impl@acme', 'running')").run(acmeNode.id);
    const restartedRes = await app.request("/api/context/seat?seat=dev1-impl@acme");
    expect(restartedRes.status).toBe(200);
    expect(((await restartedRes.json()) as { seat: { rigId: string; logicalId: string } }).seat).toMatchObject({ rigId, logicalId: "dev1.impl" });
  });

  it("rethrows unexpected database errors from the stored-session query instead of silently falling back", () => {
    const failingDb = {
      prepare(sql: string) {
        if (sql.includes("FROM sessions")) {
          return { get() { throw new Error("SQLITE_BUSY: database is locked"); } };
        }
        return db.prepare(sql);
      },
    } as unknown as Database.Database;
    expect(() => resolveSeatRef(failingDb, "dev1-impl@acme")).toThrow("SQLITE_BUSY");
    expect(() => resolveSeatRef(failingDb, "dev1-impl@acme", "acme")).toThrow("SQLITE_BUSY");

    const missingTableDb = {
      prepare(sql: string) {
        if (sql.includes("FROM sessions")) {
          return { get() { throw new Error("no such table: sessions"); } };
        }
        return db.prepare(sql);
      },
    } as unknown as Database.Database;
    expect(resolveSeatRef(missingTableDb, "dev1-impl@acme")).toEqual({ rigId, logicalId: "dev1.impl" });
    expect(resolveSeatRef(missingTableDb, "dev1-impl@acme", "acme")).toEqual({ rigId, logicalId: "dev1.impl" });
  });
});
