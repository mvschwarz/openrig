import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { createApp } from "../src/server.js";
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import * as eligibility from "../src/domain/rehydrate-eligibility.js";
import * as preconditions from "../src/domain/restore-preconditions.js";
import { chooseRestoreSnapshot } from "../src/domain/existing-rig-restore.js";

describe("restore-check current-state eligibility correction", () => {
  let setup: ReturnType<typeof createTestApp>;
  let app: ReturnType<typeof createApp>;
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "restore-eligibility-"));
    vi.stubEnv("OPENRIG_HOME", home);
    setup = createTestApp(createFullTestDb());
    app = createApp(setup);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setup.db.close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function seed(name: string, partial = false) {
    const { rigRepo, sessionRegistry, db } = setup;
    const rig = rigRepo.createRig(name);
    for (let i = 0; i < (partial ? 2 : 1); i++) {
      const node = rigRepo.addNode(rig.id, `seat${i}`, { runtime: "claude-code", cwd: home });
      const session = sessionRegistry.registerSession(node.id, `seat${i}@${name}`);
      sessionRegistry.updateStatus(session.id, partial && i === 1 ? "running" : "stopped");
      sessionRegistry.updateStartupStatus(session.id, "ready");
      db.prepare("UPDATE sessions SET resume_type='claude_id',resume_token='fixture-native-token' WHERE id=?").run(session.id);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
    }
    return rig;
  }

  function snapshot(rigId: string, stale = false) {
    const rig = setup.rigRepo.getRig(rigId)!;
    const sessions = setup.sessionRegistry.getSessionsForRig(rigId).map((s) => stale ? { ...s, id: `older-${s.id}` } : s);
    return setup.snapshotRepo.createSnapshot(rigId, "auto-pre-down", {
      rig: rig.rig, nodes: rig.nodes, edges: rig.edges, sessions, checkpoints: {},
      activeSessionIdByNode: Object.fromEntries(sessions.map((s) => [s.nodeId, s.id])),
    });
  }
  const changes = () => setup.db.prepare("SELECT total_changes() AS n").get();
  const check = (rig: string, compact = false) => app.request(`/api/restore-check?rig=${rig}&noQueue=true&noHooks=true${compact ? "&compact=1" : ""}`).then((r) => r.json());

  // Retains the stale-occupant specimen: stopped Claude, current token,
  // persisted context, and an older session id in the selected snapshot.
  it.each([false, true])("keeps the stale-occupant manual up hint without capture (compact=%s)", async (compact) => {
    const rig = seed("stale-occupant");
    snapshot(rig.id, true);
    const capture = vi.spyOn(setup.snapshotCapture, "captureSnapshot");
    const validate = vi.spyOn(preconditions, "validatePreRestore");
    const before = changes();
    const result = await check(rig.name, compact);
    const input = result.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions"));
    expect(input.status).toBe("yellow");
    expect(input.evidence).toContain("older occupant");
    expect(input.evidence).toContain("restore inputs not inspected");
    expect(result.recovery.status).toBe("actionable");
    expect(result.recovery.actions[0]).toMatchObject({ command: "rig up --existing stale-occupant", safe: false });
    const status = await (await app.request(`/api/rigs/${rig.id}/status`)).json();
    expect(status).toMatchObject({ status: "down", recoverable: true });
    expect(status.perSeat[0].intendedAction).toBe("resume-original");
    const planResponse = await app.request(`/api/rigs/${rig.id}/up`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: true }) });
    expect(planResponse.status).toBe(200);
    expect(await planResponse.json()).toMatchObject({ mutated: false, wouldCaptureCurrentState: true });
    expect(validate).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(changes()).toEqual(before);
  });

  it.each([false, true])("preserves eligible no-snapshot lifecycle (partial=%s), with one eligibility read per rig", async (partial) => {
    const rig = seed("no-snapshot", partial);
    const decide = vi.spyOn(eligibility, "assessCurrentStateRehydrateEligibility");
    const validate = vi.spyOn(preconditions, "validatePreRestore");
    const prepare = vi.spyOn(setup.db, "prepare");
    const before = changes();
    const result = await check(rig.name);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(validate).not.toHaveBeenCalled();
    expect(prepare.mock.calls.filter(([sql]) => /SELECT node_id, resume_token/.test(sql))).toHaveLength(1);
    expect(prepare.mock.calls.filter(([sql]) => /SELECT 1 FROM node_startup_context/.test(sql))).toHaveLength(partial ? 2 : 1);
    expect(result.recovery.actions[0].command).toBe("rig up --existing no-snapshot");
    expect(result.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions")).status).toBe("yellow");
    const status = await (await app.request(`/api/rigs/${rig.id}/status`)).json();
    expect(status).toMatchObject({ status: partial ? "partial" : "down", recoverable: true });
    expect(changes()).toEqual(before);
  });

  it.each(["no-nodes", "no-sessions", "missing-inputs"])("does not make an ineligible rig recoverable: %s", async (kind) => {
    const rig = kind === "no-nodes" ? setup.rigRepo.createRig(kind) : seed(kind);
    if (kind === "no-sessions") setup.db.prepare("UPDATE sessions SET status='superseded'").run();
    if (kind === "missing-inputs") {
      setup.db.prepare("DELETE FROM node_startup_context").run();
      setup.db.prepare("UPDATE sessions SET resume_token=NULL").run();
    }
    const before = changes();
    const result = await check(rig.name);
    const input = result.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions"));
    expect(input.status).toBe("red");
    expect(input.evidence).toContain("not eligible");
    expect(result.recovery).toMatchObject({ status: "blocked", actions: [] });
    const status = await (await app.request(`/api/rigs/${rig.id}/status`)).json();
    expect(status).toMatchObject({ status: "blocked", recoverable: false });
    expect(changes()).toEqual(before);
  });

  it.each(["missing-rig", "eligibility-read", "snapshot-read"])("retains named unknown input: %s", (failure) => {
    const rig = seed("unavailable");
    if (failure === "missing-rig") vi.spyOn(setup.rigRepo, "getRig").mockReturnValue(null);
    if (failure === "eligibility-read") vi.spyOn(eligibility, "assessCurrentStateRehydrateEligibility").mockImplementation(() => { throw new Error("fixture eligibility read failed"); });
    if (failure === "snapshot-read") vi.spyOn(setup.snapshotRepo, "selectRestoreUsable").mockImplementation(() => { throw new Error("fixture snapshot read failed"); });
    const before = changes();
    const result = createRestoreCheckService(setup.rigRepo, setup.snapshotRepo).check({ noQueue: true, noHooks: true });
    expect(result.rigs[0].status).toBe("unknown");
    expect(result.recovery.status).toBe("unknown");
    expect(result.recovery.actions).toEqual([]);
    expect(result.recovery.unknown[0].reason).toContain(failure === "missing-rig" ? "no longer exists" : "read failed");
    expect(changes()).toEqual(before);
  });

  it.each(["required-file", "awaiting-decision"])("eligibility never conceals the concrete blocker: %s", async (kind) => {
    const rig = seed("blocked");
    if (kind === "required-file") {
      setup.db.prepare("UPDATE node_startup_context SET resolved_files_json=?").run(JSON.stringify([{ absolutePath: path.join(home, "absent-required.md"), required: true }]));
    } else setup.db.prepare("UPDATE sessions SET resume_token=NULL").run();
    const before = changes();
    const result = await check(rig.name);
    expect(result.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions")).status).toBe("yellow");
    if (kind === "required-file") expect(result.recovery).toMatchObject({ status: "blocked", actions: [] });
    const status = await (await app.request(`/api/rigs/${rig.id}/status`)).json();
    expect(status).toMatchObject({ status: "blocked", recoverable: false });
    if (kind === "awaiting-decision") expect(status.perSeat[0].intendedAction).toBe("awaiting-decision");
    expect(changes()).toEqual(before);
  });

  it.each([false, true])("known red wins over unrelated unknown; other results remain intact (compact=%s)", async (compact) => {
    const bad = setup.rigRepo.createRig("known-red");
    const unknown = setup.rigRepo.createRig("unknown-input");
    const good = setup.rigRepo.createRig("unaffected");
    snapshot(bad.id); snapshot(good.id);
    setup.rigRepo.setServicesRecord(bad.id, { kind: "compose", specJson: "{}", rigRoot: path.join(home, "missing-service"), composeFile: path.join(home, "missing-compose.yaml") });
    const select = setup.snapshotRepo.selectRestoreUsable.bind(setup.snapshotRepo);
    vi.spyOn(setup.snapshotRepo, "selectRestoreUsable").mockImplementation((id) => { if (id === unknown.id) throw new Error("fixture unrelated unavailable"); return select(id); });
    const validate = vi.spyOn(preconditions, "validatePreRestore");
    const before = changes();
    const result = await (await app.request(`/api/restore-check?noQueue=true&noHooks=true${compact ? "&compact=1" : ""}`)).json();
    expect(result.verdict).toBe("not_restorable");
    expect(result.readiness).toMatchObject({ status: "not_ready", unknownRigCount: 1 });
    expect(result.counts.red).toBeGreaterThan(0);
    expect(result.counts.yellow).toBeGreaterThan(0);
    expect(result.rigs.find((r: { rigId: string }) => r.rigId === unknown.id).status).toBe("unknown");
    expect(result.rigs.find((r: { rigId: string }) => r.rigId === good.id).status).not.toBe("unknown");
    expect(result.checks.some((c: { evidence: string }) => c.evidence.includes("fixture unrelated unavailable"))).toBe(true);
    expect(validate).toHaveBeenCalledTimes(2);
    expect((await (await app.request(`/api/rigs/${bad.id}/status`)).json()).status).toBe("blocked");
    expect((await (await app.request(`/api/rigs/${unknown.id}/status`)).json()).status).toBe("unknown");
    expect(changes()).toEqual(before);
  });

  // A seat that only ever resumed or was attached has no saved startup context. With a resume token, restore resumes it
  // with an empty plan; eligibility and restore-check follow the same rule.
  function seedMoved(name: string, token: boolean, pod = true) {
    const { rigRepo, sessionRegistry, db } = setup;
    const rig = rigRepo.createRig(name);
    if (pod) db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(`pod-${name}`, rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, pod ? "dev.moved" : "moved", { runtime: "codex", cwd: home, ...(pod ? { podId: `pod-${name}` } : {}) });
    const session = sessionRegistry.registerSession(node.id, pod ? `dev-moved@${name}` : `moved@${name}`);
    sessionRegistry.updateStatus(session.id, "stopped");
    if (token) db.prepare("UPDATE sessions SET resume_type='codex_id',resume_token='fixture-codex-token' WHERE id=?").run(session.id);
    return rig;
  }
  const startupContextCheck = (result: { checks: Array<{ check: string }> }) =>
    result.checks.find((c) => c.check.endsWith(".startup-context")) as { status: string; evidence: string; remediation: string };

  it("a pod-aware seat with a resume token and no saved startup context is eligible, and restore-check says it resumes", async () => {
    const rig = seedMoved("moved", true);
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, setup.rigRepo.getRig(rig.id)!)).toEqual({ ok: true, blockers: [] });
    const ctx = startupContextCheck(await check(rig.name));
    expect(ctx).toMatchObject({ status: "yellow", evidence: expect.stringContaining("Restore tries dev-moved@moved's saved conversation without replaying a saved startup plan, and names this gap.") });
    // A fresh seat launch refuses without a saved startup context, so none is offered.
    expect(ctx.remediation).toBe("No startup-context repair is needed to restore it.");
  });

  it("a legacy seat with a resume token and no saved startup context reads yellow without promising a named gap", async () => {
    const rig = seedMoved("legacy-moved", true, false);
    const ctx = startupContextCheck(await check(rig.name));
    expect(ctx).toMatchObject({ status: "yellow", evidence: expect.stringContaining("without replaying a saved startup plan.") });
    expect(ctx.evidence).not.toContain("names this gap");
    expect(ctx.remediation).toContain("No startup-context repair is needed to restore it.");
  });

  // A member outside the restore roster (joined later with `rig attach --self`, say) is left as it is, so its saved
  // conversation isn't tried: from the selected snapshot's roster, or, on a current-state rehydrate, from the rig's
  // recorded roster. With no recorded roster everyone is restored, as the eligible case above shows.
  function seedOutside(name: string) {
    const rig = seedMoved(name, true);
    const lead = setup.rigRepo.addNode(rig.id, "dev.lead", { runtime: "codex", cwd: home, podId: `pod-${name}` });
    return { rig, lead };
  }
  async function expectLeftAttached(rigName: string) {
    const ctx = (await check(rigName)).checks.find((c: { check: string }) => c.check === `seat.dev-moved@${rigName}.startup-context`) as
      { status: string; evidence: string; remediation: string };
    expect(ctx).toMatchObject({ status: "yellow",
      evidence: expect.stringContaining(`Restore leaves dev-moved@${rigName} attached and doesn't restore it: it isn't in this rig's restore roster.`) });
    expect(ctx.evidence).not.toContain("Restore tries");
    expect(ctx.remediation).toBe("No startup-context repair is needed: restore doesn't touch this member.");
  }

  it("a member outside the selected snapshot's roster reads as left attached and not restored, not as a resume", async () => {
    const { rig, lead } = seedOutside("outside");
    const live = setup.rigRepo.getRig(rig.id)!;
    const sessions = setup.sessionRegistry.getSessionsForRig(rig.id);
    // The snapshot holds both members and their current occupants, so restore uses it; its roster names only the lead.
    setup.snapshotRepo.createSnapshot(rig.id, "auto-pre-down", {
      rig: live.rig, nodes: live.nodes, edges: live.edges, sessions, checkpoints: {},
      activeSessionIdByNode: Object.fromEntries(sessions.map((s) => [s.nodeId, s.id])),
      topologyRoster: { version: 1, source: "materialized_topology", intendedNodeIds: [lead.id] },
    });
    await expectLeftAttached(rig.name);
  });

  it("a member the selected snapshot doesn't hold at all (it joined later and its session exited) reads as left attached", async () => {
    const { rig, lead } = seedOutside("joined-after");
    // With no fresh-launch record, the occupant match skips an exited session, so restore uses a snapshot that holds
    // only the lead. Restore acts on that snapshot's roster and leaves the later member as it is.
    setup.sessionRegistry.updateStatus(setup.sessionRegistry.getSessionsForRig(rig.id)[0]!.id, "exited");
    const live = setup.rigRepo.getRig(rig.id)!;
    setup.snapshotRepo.createSnapshot(rig.id, "auto-pre-down", {
      rig: live.rig, nodes: live.nodes.filter((node) => node.id === lead.id), edges: [], sessions: [], checkpoints: {},
      activeSessionIdByNode: {},
      topologyRoster: { version: 1, source: "materialized_topology", intendedNodeIds: [lead.id] },
    });
    await expectLeftAttached(rig.name);
  });

  it("on a current-state rehydrate, a member outside the rig's recorded roster reads as left attached too", async () => {
    const { rig, lead } = seedOutside("outside-rehydrate");
    // No usable snapshot, so restore would rehydrate from current state, which takes the rig's recorded roster.
    setup.db.prepare("INSERT INTO events (rig_id, type, payload) VALUES (?, ?, ?)")
      .run(rig.id, "topology.roster_recorded", JSON.stringify({ intendedNodeIds: [lead.id], source: "materialized_topology" }));
    await expectLeftAttached(rig.name);
  });

  it("without a resume token the seat stays blocked, and restore-check names a supported command instead of 'recreate'", async () => {
    const rig = seedMoved("unmoved", false);
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, setup.rigRepo.getRig(rig.id)!).blockers)
      .toContain("node dev.moved is pod-aware but has no persisted startup context or resume token");
    const ctx = startupContextCheck(await check(rig.name));
    expect(ctx).toMatchObject({ status: "red", remediation: "No command records startup context for this seat yet. To see what restore would do for it, preview with: rig up unmoved --existing --plan (read-only; it records nothing)." });
    expect(ctx.remediation).not.toContain("--fresh");
  });

  // After a reboot that follows a restore, one seat's current row can carry no token while its siblings' rows do. That
  // seat's current occupant is still known, so current state stands in: restore keeps its row and null token and stops
  // it for a decision, and the siblings resume from their own rows. Both selection paths and restore-check decide
  // through the one eligibility rule.
  const WAITING = "node dev.moved has no persisted startup context or resume token: restore keeps its current session and leaves it unstarted, waiting for a decision; without startup context it can't be started fresh";
  const BLOCKED = "node dev.moved is pod-aware but has no persisted startup context or resume token";
  function seedPartial(name: string, shape: "known" | "ambiguous" | "relaunch-fresh" | "no-eligible-seat" | "lead-context-no-token" = "known") {
    const rig = seedMoved(name, false);
    const moved = setup.rigRepo.getRig(rig.id)!.nodes.find((node) => node.logicalId === "dev.moved")!;
    const lead = setup.rigRepo.addNode(rig.id, "dev.lead", { runtime: "codex", cwd: home, podId: `pod-${name}` });
    const leadRow = setup.sessionRegistry.registerSession(lead.id, `dev-lead@${name}`);
    setup.sessionRegistry.updateStatus(leadRow.id, "stopped");
    if (shape === "lead-context-no-token") {
      setup.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'codex')").run(lead.id);
    } else if (shape !== "no-eligible-seat") {
      setup.db.prepare("UPDATE sessions SET resume_type='codex_id',resume_token='fixture-lead-token' WHERE id=?").run(leadRow.id);
    }
    if (shape === "ambiguous") {
      // A second current row that never recorded a token: which one is the seat's occupant can't be told.
      setup.sessionRegistry.updateStatus(setup.sessionRegistry.registerSession(moved.id, `dev-moved@${name}`).id, "stopped");
    }
    if (shape === "relaunch-fresh") setup.db.prepare("UPDATE sessions SET restore_policy='relaunch_fresh' WHERE node_id=?").run(moved.id);
    return { rig, moved };
  }
  const plans = async (rigId: string, rigName: string) => Promise.all([
    app.request(`/api/rigs/${rigId}/up`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ plan: true }) }),
    app.request("/api/up", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourceRef: rigName, plan: true }) }),
  ]);

  it("a seat with no startup context or token whose current occupant is known waits for a decision instead of blocking its rig", async () => {
    const { rig, moved } = seedPartial("partial");
    const live = setup.rigRepo.getRig(rig.id)!;
    const before = changes();
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, live)).toEqual({ ok: true, blockers: [], awaitingDecision: [WAITING] });
    // `rig up --existing` and daemon start choose here; the choice is current state (no snapshot to restore from).
    expect(chooseRestoreSnapshot(setup, rig.id)).toMatchObject({ ok: true, snapshot: null });
    // `rig start`'s id-based route and the name-based route forecast the same: the lead resumes, dev.moved waits.
    for (const response of await plans(rig.id, rig.name)) {
      expect(response.status).toBe(200);
      const forecast = await response.json() as { wouldCaptureCurrentState: boolean; nodes: Array<{ logicalId: string; intendedAction: string; occupantSessionId: string | null }> };
      expect(forecast.wouldCaptureCurrentState).toBe(true);
      expect(Object.fromEntries(forecast.nodes.map((node) => [node.logicalId, node.intendedAction]))).toEqual({ "dev.lead": "resume-original", "dev.moved": "awaiting-decision" });
      expect(forecast.nodes.find((node) => node.logicalId === "dev.moved")!.occupantSessionId)
        .toBe(setup.sessionRegistry.getSessionsForRig(rig.id).find((session) => session.nodeId === moved.id)!.id);
    }
    // restore-check says a restore can be attempted, and names the seat it would leave waiting.
    const input = (await check(rig.name)).checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions"));
    expect(input).toMatchObject({ status: "yellow", evidence: expect.stringContaining(`It would not start every seat: ${WAITING}.`) });
    expect(changes()).toEqual(before);
  });

  it("a sibling with saved startup context but no resume token waits too, and is named; when no seat would start, the report says so", async () => {
    const { rig } = seedPartial("partial-lead-waits", "lead-context-no-token");
    const LEAD_WAITING = "node dev.lead has saved startup context but no resume token: restore leaves it unstarted, waiting for a decision";
    // No new gate: the rig stays eligible, as a rig whose seats all wait already restores that way.
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, setup.rigRepo.getRig(rig.id)!))
      .toEqual({ ok: true, blockers: [], awaitingDecision: [WAITING, LEAD_WAITING], noSeatStarts: true });
    for (const response of await plans(rig.id, rig.name)) {
      expect(response.status).toBe(200);
      const forecast = await response.json() as { nodes: Array<{ logicalId: string; intendedAction: string }> };
      expect(Object.fromEntries(forecast.nodes.map((node) => [node.logicalId, node.intendedAction]))).toEqual({ "dev.lead": "awaiting-decision", "dev.moved": "awaiting-decision" });
    }
    const input = (await check(rig.name)).checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions"));
    expect(input).toMatchObject({ status: "yellow", evidence: expect.stringContaining(`It would start no seat; every seat would wait for a decision: ${WAITING}; ${LEAD_WAITING}.`) });
  });

  it("a seat whose tokenless Pi occupant restore resumes from its written session file isn't forecast as waiting; eligibility is unchanged (#5224)", async () => {
    const { rig, moved } = seedPartial("partial-pi-written", "lead-context-no-token");
    setup.db.prepare("UPDATE nodes SET runtime = 'pi' WHERE id = ?").run(moved.id);
    const live = setup.rigRepo.getRig(rig.id)!;
    const LEAD_WAITING = "node dev.lead has saved startup context but no resume token: restore leaves it unstarted, waiting for a decision";
    const occupantId = setup.sessionRegistry.getSessionsForRig(rig.id).find((session) => session.nodeId === moved.id)!.id;
    // dev.moved's own launch named a session file Pi wrote: restore resumes it, so a seat starts and only dev.lead waits.
    const written = vi.fn((occupant: { id: string }, runtime: string | null) => runtime === "pi" && occupant.id === occupantId);
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, live, written))
      .toEqual({ ok: true, blockers: [], awaitingDecision: [LEAD_WAITING] });
    // Without that evidence, the forecast is as before: both wait and no seat starts. The eligibility decision is the same.
    expect(eligibility.assessCurrentStateRehydrateEligibility(setup.db, live, () => false))
      .toEqual({ ok: true, blockers: [], awaitingDecision: [WAITING, LEAD_WAITING], noSeatStarts: true });
    // Through restore-check, with the Pi adapter's sidecar read, the seat's own run grant and a written file.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-written-"));
    try {
      const file = path.join(dir, "2026-12-21T00-00-00-000Z_0197.jsonl");
      fs.writeFileSync(file, "first message\n");
      setup.db.prepare(`INSERT INTO activity_grants (grant_id, node_id, generation, token_sha256, issued_by, issued_at, run_id, session_id)
        VALUES ('agrant-moved', ?, 'g', 'sha-moved', 'runner-launch', '2026-12-21T00:00:00Z', 'launch-moved', ?)`).run(moved.id, occupantId);
      const pi = { readRunnerSidecar: () => ({ state: { launchId: "launch-moved", sessionFile: file } }) };
      const result = createRestoreCheckService(setup.rigRepo, setup.snapshotRepo, { pi }).check({ rig: rig.name, noQueue: true, noHooks: true }) as any;
      const input = result.checks.find((c: { check: string }) => c.check.endsWith(".restore-preconditions"));
      expect(input).toMatchObject({ status: "yellow", evidence: expect.stringContaining(`It would not start every seat: ${LEAD_WAITING}.`) });
      expect(input.evidence).not.toContain("It would start no seat");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ["its current occupant is ambiguous", "ambiguous"],
    ["its restore policy starts it fresh", "relaunch-fresh"],
    ["no other seat is eligible", "no-eligible-seat"],
  ] as const)("a seat with no startup context or token still blocks its rig when %s", async (_label, shape) => {
    const { rig } = seedPartial(`blocked-${shape}`, shape);
    const result = eligibility.assessCurrentStateRehydrateEligibility(setup.db, setup.rigRepo.getRig(rig.id)!);
    expect(result.ok).toBe(false);
    expect(result.blockers).toContain(BLOCKED);
    expect(result.awaitingDecision).toBeUndefined();
    expect(chooseRestoreSnapshot(setup, rig.id)).toMatchObject({ ok: false, status: 404, body: { code: "no_snapshot", blockers: expect.arrayContaining([BLOCKED]) } });
    for (const response of await plans(rig.id, rig.name)) expect(response.status).toBe(404);
  });
});
