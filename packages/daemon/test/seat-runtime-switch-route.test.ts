// Slice 16: the runtime switch through the production seat routes. What's checked is what a caller gets back: a
// malformed request is refused with the field named, only the staged successor (its session and its reserved generation)
// can confirm, and the summary `rig send` reads says whether the seat is switching. The switch itself is covered with
// fakes in seat-runtime-switch-service.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SeatRuntimeSwitchService } from "../src/domain/seat-runtime-switch-service.js";

const SEAT = "dev-impl@seat-rig";
const SUCCESSOR = "0b9d8c7e-successor-generation";

describe("the runtime switch routes", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let nodeId: string;

  beforeEach(() => {
    db = createFullTestDb();
    setup = createTestApp(db);
    const rig = setup.rigRepo.createRig("seat-rig");
    nodeId = setup.rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", cwd: "/work" }).id;
    const session = setup.sessionRegistry.registerSession(nodeId, SEAT);
    setup.sessionRegistry.updateStatus(session.id, "running");
    setup.sessionRegistry.updateBinding(nodeId, { attachmentType: "tmux", tmuxSession: SEAT, tmuxPane: "%0" });
  });
  afterEach(() => db.close());

  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await setup.app.request(`/api/seat/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const openSwitch = () => db.prepare(`INSERT INTO seat_runtime_switches (id, node_id, canonical_session, staging_session, predecessor_pane,
      predecessor_generation, successor_generation, from_runtime, to_runtime, reason, plan_json, deadline_at)
      VALUES ('sw1', ?, ?, 'openrig-switch-sw1', '%0', 'predecessor-generation', ?, 'codex', 'claude-code', 'Codex limit', '{}', '2026-10-24T03:00:00.000Z')`)
    .run(nodeId, SEAT, SUCCESSOR);

  it.each([
    [{ runtime: 7, reason: "x" }, /runtime must be a string/],
    [{ runtime: "claude-code", reason: "x", dryRun: "yes" }, /dryRun must be true or false/],
    [{ runtime: "claude-code", reason: "x", confirmTimeoutSeconds: 5 }, /from 10 to 3600/],
    [[], /must be a JSON object/],
  ])("a malformed request %j is refused with the field named, before the seat is looked at", async (body, message) => {
    const { status, body: result } = await post(`set-runtime/${encodeURIComponent(SEAT)}`, body);
    expect(status).toBe(400);
    expect(result).toMatchObject({ ok: false, code: "invalid_runtime_settings" });
    expect(result.message).toMatch(message);
  });

  it("a seat that doesn't exist is a 404 that names it", async () => {
    const { status, body } = await post("set-runtime/nobody%40seat-rig", { runtime: "claude-code", reason: "Codex limit", dryRun: true });
    expect(status).toBe(404);
    expect(body).toMatchObject({ ok: false, code: "seat_not_found" });
  });

  describe("confirming a staged successor", () => {
    beforeEach(openSwitch);
    const confirm = (headers: Record<string, string>, note = "picking up the review") =>
      post(`set-runtime/${encodeURIComponent(SEAT)}/confirm`, { switchId: "sw1", note }, headers);

    it("another process of the seat can't confirm: the generation is the staged successor's alone", async () => {
      for (const headers of [{ "X-OpenRig-Session": SEAT }, { "X-OpenRig-Session": SEAT, "X-OpenRig-Occupant-Generation": "predecessor-generation" },
        { "X-OpenRig-Session": "orch-lead@seat-rig", "X-OpenRig-Occupant-Generation": SUCCESSOR }]) {
        const { status, body } = await confirm(headers);
        expect(status).toBe(409);
        expect(body).toMatchObject({ code: "runtime_switch_confirmation_refused" });
        expect(body.message).toMatch(/Only the staged successor of dev-impl@seat-rig for switch sw1 can confirm it\. Nothing was changed\./);
      }
      expect(db.prepare("SELECT phase FROM seat_runtime_switches WHERE id = 'sw1'").get()).toEqual({ phase: "preparing" });
    });

    it("the staged successor confirms with a note, and the note is kept with the switch", async () => {
      const { status, body } = await confirm({ "X-OpenRig-Session": SEAT, "X-OpenRig-Occupant-Generation": SUCCESSOR });
      expect(status).toBe(200);
      expect(body.message).toMatch(/Confirmed\. OpenRig is moving dev-impl@seat-rig to you now\. Wait for the activation message/);
      expect(db.prepare("SELECT phase, confirmation_note FROM seat_runtime_switches WHERE id = 'sw1'").get())
        .toEqual({ phase: "confirmed", confirmation_note: "picking up the review" });
    });

    it("a confirmation without a note is refused and says what the note is for", async () => {
      const { status, body } = await confirm({ "X-OpenRig-Session": SEAT, "X-OpenRig-Occupant-Generation": SUCCESSOR }, "  ");
      expect(status).toBe(409);
      expect(body.message).toMatch(/--note .* saying what you'll do first/);
    });
  });

  // #4692 r3: another seat's tmux session can hold this seat's dotted logical-id spelling, and seat status then finds that seat by
  // that name, as delivery does. The recovery direction names this seat by its address, which no other seat can hold.
  it("the recovery direction recovers the switching seat, even when another seat's tmux session holds its dotted spelling", async () => {
    const other = setup.rigRepo.addNode(setup.rigRepo.findRigsByName("seat-rig")[0]!.id, "other.seat", { runtime: "codex", cwd: "/work" }).id;
    const session = setup.sessionRegistry.registerSession(other, "dev.impl@seat-rig");
    setup.sessionRegistry.updateStatus(session.id, "running");
    setup.sessionRegistry.updateBinding(other, { attachmentType: "tmux", tmuxSession: "dev.impl@seat-rig", tmuxPane: "%1" });
    openSwitch();
    const pending = await post(`set-runtime/${encodeURIComponent(SEAT)}`, { runtime: "claude-code", reason: "Codex limit", dryRun: true });
    expect(pending.body).toMatchObject({ ok: false, code: "runtime_switch_pending", switchId: "sw1" });
    const ref = /rig seat set-runtime (\S+) --recover/.exec(JSON.stringify(pending.body))?.[1];
    expect(ref).toBe(SEAT);
    // What's checked is which seat the route recovers; the recovery itself is covered with fakes in the service test.
    const recover = vi.spyOn(SeatRuntimeSwitchService.prototype, "recover").mockResolvedValue({ ok: true, outcome: "checked", switchId: "sw1" });
    try {
      await post(`set-runtime/${encodeURIComponent(ref!)}/recover`, {});
      expect(recover).toHaveBeenCalledWith(nodeId);
    } finally { recover.mockRestore(); }
  });

  it("the seat's status says whether it is switching, and until when", async () => {
    const read = async () => (await (await setup.app.request(`/api/seat/status/${encodeURIComponent(SEAT)}`)).json()) as { runtimeSwitch?: unknown };
    expect((await read()).runtimeSwitch).toBeUndefined();
    openSwitch();
    expect((await read()).runtimeSwitch).toMatchObject({ id: "sw1", phase: "preparing", from: "codex", to: "claude-code", committed: false,
      deadlineAt: "2026-10-24T03:00:00.000Z" });
  });

  // The staged successor's own permission question can wait on a person for up to an hour. The switch keeps waiting in the
  // daemon; the call answers at once (202), naming the question and who has it, and saying the seat's messages and wakes are
  // held meanwhile, instead of blocking that long.
  it.each([false, true])("answers at once, naming the question, when the staged successor waits on a person; the switch goes on (fallback=%s)", async fallback => {
    const warnings = fallback ? ["Native Auto default unavailable; the earlier permission defaults were used."] : [];
    let finish!: (value: unknown) => void;
    const run = vi.spyOn(SeatRuntimeSwitchService.prototype, "setRuntime").mockImplementation(async (input) => {
      input.onWaitingForPerson?.({ switchId: "sw1", seat: SEAT, askId: "qitem-permission-ask", askedOf: "human-owner@external",
        answerBy: "2026-12-11T18:00:00.000Z", stagingSession: "openrig-switch-sw1", warnings });
      return new Promise((resolve) => { finish = resolve; }) as never;
    });
    const res = await post(`set-runtime/${encodeURIComponent(SEAT)}`, { runtime: "claude-code", reason: "Select account" });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, waiting: true, switchId: "sw1", seat: { ref: SEAT },
      ask: { id: "qitem-permission-ask", askedOf: "human-owner@external", answerBy: "2026-12-11T18:00:00.000Z" } });
    expect(String(res.body.message)).toContain("asked a permission question (qitem-permission-ask); it's in human-owner@external's Needs you.");
    expect(String(res.body.message)).toContain("The switch waits in the daemon up to an hour from its start for the person, then gives the successor its usual time to confirm");
    expect(String(res.body.message)).toContain(`messages and queue wakes to ${SEAT} are held, not typed`);
    expect(String(res.body.message)).toContain(`rig seat status ${SEAT} shows the switch and how it ended.`);
    expect(res.body.warnings ?? []).toEqual(warnings);
    expect(res.body).not.toHaveProperty("changed");
    // The switch itself is still running in the daemon; it settles later on its own.
    expect(run).toHaveBeenCalledTimes(1);
    finish({ ok: false, code: "runtime_switch_failed", message: "settled later" });
    run.mockRestore();
  });
});
