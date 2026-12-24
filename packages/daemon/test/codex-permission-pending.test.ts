import { createRequire } from "node:module";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityRoutes, evidenceFromHookActivity } from "../src/routes/activity.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { CODEX_ACTIVITY_RUNG_INVENTORY } from "../src/domain/activity-taxonomy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { probeSessionActivity } from "../src/domain/session-transport.js";
import { makePermissionPromptReader, makePromptStateReader } from "../src/domain/queue-wake-ladder.js";
import { createFullTestDb } from "./helpers/test-app.js";

const require = createRequire(import.meta.url);
const { buildOpenRigPayload } = require("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");

describe("Codex pending permission requests", () => {
  function setup(options: { noReader?: boolean; reader?: () => Promise<boolean | null> } = {}) {
    let nowMs = 0;
    let visible: boolean | null = false;
    let sequence = 0;
    const changes: boolean[] = [];
    const reader = vi.fn(options.reader ?? (async () => visible));
    const service = new SeatActivityService({
      tmux: { readPaneLastActivity: async () => null },
      defaultWindowSeconds: 3,
      now: () => new Date(nowMs),
      permissionPromptReader: options.noReader ? undefined : reader,
      permissionPromptChanged: (_, confirmed) => changes.push(confirmed),
    });
    service.declareRungInventory({ seatNodeId: "seat", sessionName: "session" }, CODEX_ACTIVITY_RUNG_INVENTORY);
    const request = (id: string) => service.reportEvidence({
      seatNodeId: "seat", sessionName: "session", rung: "lifecycle-hooks", sourceId: "codex:hooks",
      seq: ++sequence, observedAt: new Date(nowMs).toISOString(), permissionRequest: { id },
    });
    const stop = () => service.reportEvidence({
      seatNodeId: "seat", sessionName: "session", rung: "lifecycle-hooks", sourceId: "codex:hooks",
      seq: ++sequence, observedAt: new Date(nowMs).toISOString(), activity: "idle-at-prompt",
      needsInput: { count: 0, reason: null },
    });
    return {
      service, request, stop, changes, reader,
      advance: (value: number) => { nowMs = value; },
      visible: (value: boolean | null) => { visible = value; },
      count: () => service.getSeatState("seat")!.needsInput.count,
    };
  }

  it("automatic review without a visible prompt never produces attention", async () => {
    const fixture = setup();
    fixture.request("turn");
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    fixture.stop();
    fixture.advance(4_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    expect(fixture.changes).toEqual([]);
  });

  it("waits for grace, then confirms and clears a visible prompt mid-turn", async () => {
    const fixture = setup();
    fixture.request("turn");
    fixture.visible(true);
    fixture.advance(2_999);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(1);
    fixture.visible(false);
    fixture.advance(4_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    expect(fixture.changes).toEqual([true, false]);
  });

  it("deduplicates requests by the real turn id without restarting grace", async () => {
    const fixture = setup();
    fixture.request("turn");
    fixture.advance(2_000);
    fixture.request("turn");
    fixture.visible(true);
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(1);
  });

  it.each(["missing reader", "missing pane", "capture failure"])("fails safe after grace with %s", async failure => {
    const fixture = setup({
      noReader: failure === "missing reader",
      reader: async () => {
        if (failure === "capture failure") throw new Error("capture failed");
        return null;
      },
    });
    fixture.request("turn");
    fixture.advance(2_999);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.getSeatState("seat")!.needsInput).toEqual({ count: 1, reason: "permission_request_unverified" });
    expect(fixture.changes).toEqual([true]);
  });

  it("clears the fail-safe attention when capture recovers with no prompt", async () => {
    const fixture = setup();
    fixture.request("turn");
    fixture.visible(null);
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    fixture.visible(false);
    fixture.advance(4_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    expect(fixture.changes).toEqual([true, false]);
  });

  it("backs off negative checks after ten seconds but still catches a late prompt", async () => {
    const fixture = setup();
    fixture.request("turn");
    for (let nowMs = 0; nowMs <= 10_000; nowMs += 1_000) {
      fixture.advance(nowMs);
      await fixture.service.pollSeat("session");
    }
    expect(fixture.reader).toHaveBeenCalledTimes(8);
    fixture.visible(true);
    for (let nowMs = 11_000; nowMs < 15_000; nowMs += 1_000) {
      fixture.advance(nowMs);
      await fixture.service.pollSeat("session");
      expect(fixture.count()).toBe(0);
    }
    fixture.advance(15_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(1);
    expect(fixture.reader).toHaveBeenCalledTimes(9);
  });

  it("Stop resets permission observations so later ordinary hooks can request attention", async () => {
    const fixture = setup();
    fixture.service.declareRungInventory({ seatNodeId: "seat", sessionName: "session" }, {
      ...CODEX_ACTIVITY_RUNG_INVENTORY,
      rungs: CODEX_ACTIVITY_RUNG_INVENTORY.rungs.map(rung => rung.rung === "lifecycle-hooks"
        ? { ...rung, initialTrust: "authoritative" as const } : rung),
    });
    fixture.request("turn");
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    fixture.stop();
    fixture.service.reportEvidence({
      seatNodeId: "seat", sessionName: "session", rung: "lifecycle-hooks", sourceId: "codex:hooks",
      seq: 3, observedAt: new Date(4_000).toISOString(), needsInput: { count: 1, reason: "elicitation_dialog" },
    });
    expect(fixture.service.getSeatState("seat")!.needsInput).toEqual({ count: 1, reason: "elicitation_dialog" });
  });

  it.each(["turn-a", "turn-b"])("discards an all-clear read overtaken by request %s, then accepts a fresh read", async id => {
    const fixture = setup();
    fixture.request("turn-a");
    fixture.visible(true);
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    let finishCapture!: (visible: boolean) => void;
    fixture.reader.mockImplementationOnce(() => new Promise(resolve => { finishCapture = resolve; }));
    fixture.advance(4_000);
    const polling = fixture.service.pollSeat("session");
    await vi.waitFor(() => expect(fixture.reader).toHaveBeenCalledTimes(2));
    fixture.request(id);
    finishCapture(false);
    await polling;
    expect(fixture.count()).toBe(1);
    expect(fixture.changes).not.toContain(false);
    fixture.visible(false);
    fixture.advance(7_000);
    await fixture.service.pollSeat("session");
    expect(fixture.count()).toBe(0);
    expect(fixture.changes.at(-1)).toBe(false);
  });

  it("tells its readers unknown inside the grace, clear once a read finds no prompt, blocked while one shows or can't be read", async () => {
    const fixture = setup();
    const raisedAt = new Date(0).toISOString();
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBeNull();
    fixture.request("turn");
    fixture.advance(2_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBe("unknown");
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBe("clear");
    // A read from before a later refusal doesn't clear it.
    expect(fixture.service.codexPermissionState("seat", raisedAt, new Date(4_000).toISOString())).toBe("unknown");
    fixture.visible(true);
    fixture.advance(4_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBe("blocked");
    fixture.visible(null);
    fixture.advance(5_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBe("blocked");
    fixture.stop();
    expect(fixture.service.codexPermissionState("seat", raisedAt)).toBeNull();
  });

  it("reads a same-turn request unknown until a read lands the grace after its hook", async () => {
    const fixture = setup();
    fixture.request("turn");
    fixture.advance(3_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", new Date(0).toISOString())).toBe("clear");
    fixture.advance(81_000);
    fixture.request("turn");
    const second = new Date(81_000).toISOString();
    expect(fixture.service.codexPermissionState("seat", second)).toBe("unknown");
    await fixture.service.pollSeat("session"); // read before the second request's grace
    expect(fixture.service.codexPermissionState("seat", second)).toBe("unknown");
    fixture.advance(86_000);
    await fixture.service.pollSeat("session");
    expect(fixture.service.codexPermissionState("seat", second)).toBe("clear");
  });

  it("doesn't clear a refusal that landed during the capture it reads", async () => {
    const fixture = setup();
    fixture.request("turn");
    let finishCapture!: (visible: boolean) => void;
    fixture.reader.mockImplementationOnce(() => new Promise(resolve => { finishCapture = resolve; }));
    fixture.advance(3_000);
    const polling = fixture.service.pollSeat("session");
    await vi.waitFor(() => expect(fixture.reader).toHaveBeenCalledOnce());
    fixture.advance(3_500); // the refusal at 3.2 s comes after this capture began
    finishCapture(false);
    await polling;
    const raisedAt = new Date(0).toISOString();
    expect(fixture.service.codexPermissionState("seat", raisedAt, new Date(3_200).toISOString())).toBe("unknown");
    expect(fixture.service.codexPermissionState("seat", raisedAt, new Date(2_900).toISOString())).toBe("clear");
  });

  it("does not resurrect a permission when Stop arrives during capture", async () => {
    let finishCapture!: (visible: boolean) => void;
    const fixture = setup({ reader: () => new Promise(resolve => { finishCapture = resolve; }) });
    fixture.request("turn");
    fixture.advance(3_000);
    const polling = fixture.service.pollSeat("session");
    await vi.waitFor(() => expect(fixture.reader).toHaveBeenCalledOnce());
    fixture.stop();
    finishCapture(true);
    await polling;
    expect(fixture.count()).toBe(0);
    expect(fixture.changes).toEqual([]);
  });
});

describe("real Codex permission hook chain", () => {
  const databases: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const database of databases.splice(0)) database.close(); });

  // `occupant`: the seat's live occupant generation, carried by its hooks and resolved by the store, as the daemon wires it.
  function setup(attachmentType: "tmux" | "external_cli" = "tmux", occupant?: string) {
    const db = createFullTestDb();
    databases.push(db);
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("permission-test");
    const node = rigRepo.addNode(rig.id, "worker", { runtime: "codex" });
    const registry = new SessionRegistry(db);
    const sessionName = "worker@permission-test";
    const session = registry.registerSession(node.id, sessionName);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { attachmentType, tmuxSession: attachmentType === "tmux" ? sessionName : null });
    let nowMs = 0;
    let visible = false;
    const now = () => new Date(nowMs);
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now,
      ...(occupant ? { resolveOccupantGeneration: () => occupant } : {}) });
    const tmux = {
      readPaneLastActivity: async () => null,
      hasSession: async () => true,
      capturePaneContent: async () => visible
        ? "Would you like to run the following command?\n› 1. Yes, proceed (y)\n  2. No (esc)"
        : "• Working (3s • esc to interrupt)",
    } as unknown as TmuxAdapter;
    const reader = vi.fn(async () => {
      const activity = await probeSessionActivity({ sessionName, runtime: "codex", attachmentType: "tmux", tmuxAdapter: tmux, now: now() });
      if (activity.state === "unknown") return null;
      return activity.state === "needs_input" && ["permission_prompt", "selection_prompt"].includes(activity.reason);
    });
    const service = new SeatActivityService({
      tmux, defaultWindowSeconds: 3, now,
      permissionPromptReader: reader,
      permissionPromptChanged: (name, confirmed) => {
        store.recordHookEvent({ sessionName: name, runtime: "codex", ...(occupant ? { generation: occupant } : {}),
          hookEvent: confirmed ? "PermissionPromptConfirmed" : "PermissionPromptCleared" });
      },
    });
    const app = new Hono();
    app.use("*", async (context, next) => {
      context.set("agentActivityStore" as never, store as never);
      context.set("activityHookToken" as never, "test-token" as never);
      context.set("seatActivityService" as never, service as never);
      await next();
    });
    app.route("/activity", activityRoutes);
    const responses: unknown[] = [];
    // `command`: the tool call's input. As Codex 0.171.0 sends them, a PermissionRequest adds its approval reason to the
    // input, and a PostToolUse carries the call's id and output.
    const hook = async (hookEvent: string, turnId = "turn", command = "echo hello") => {
      const payload = buildOpenRigPayload({
        hook_event_name: hookEvent, session_id: "codex-session", turn_id: turnId,
        transcript_path: null, cwd: "/project", model: "test-model", permission_mode: "default",
        tool_name: "shell",
        tool_input: hookEvent === "PermissionRequest" ? { command, description: "Allow this command?" } : { command },
        ...(hookEvent === "PostToolUse" ? { tool_use_id: "call-1", tool_response: "hello" } : {}),
      }, { OPENRIG_SESSION_NAME: sessionName, OPENRIG_RUNTIME: "codex",
        ...(occupant ? { OPENRIG_OCCUPANT_GENERATION: occupant } : {}) }, now);
      const response = await app.request("/activity/hooks", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" },
        body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
      responses.push(await response.json());
      return payload;
    };
    return {
      db, node, sessionName, store, service, reader, hook, responses,
      advance: (value: number) => { nowMs = value; },
      visible: (value: boolean) => { visible = value; },
      count: () => service.getSeatState(node.id)!.needsInput.count,
    };
  }

  it("relay → route → store → negative pane → positive pane → Stop uses only the real turn id", async () => {
    const fixture = setup();
    const payload = await fixture.hook("PermissionRequest");
    expect(payload).toMatchObject({ turnId: "turn", subtype: "shell" });
    for (const field of ["reviewer", "decision", "toolUseId"]) expect(payload).not.toHaveProperty(field);
    const pending = fixture.store.getLatestForNode({ sessionName: fixture.sessionName })!;
    expect(pending).toMatchObject({ state: "unknown", reason: "permission_request_pending", turnId: "turn" });
    expect(evidenceFromHookActivity({ seatNodeId: fixture.node.id, sessionName: fixture.sessionName,
      runtime: "codex", seq: 1, activity: pending })).toMatchObject({ permissionRequest: { id: "turn" } });
    fixture.advance(3_000);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
    expect(fixture.count()).toBe(0);
    expect(fixture.store.getLatestForNode({ sessionName: fixture.sessionName })!.state).toBe("unknown");
    fixture.visible(true);
    fixture.advance(4_000);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
    expect(fixture.count()).toBe(1);
    expect(fixture.store.getLatestForNode({ sessionName: fixture.sessionName })!.state).toBe("needs_input");
    await fixture.hook("Stop");
    expect(fixture.count()).toBe(0);
    expect(fixture.store.getLatestForNode({ sessionName: fixture.sessionName })!.state).toBe("idle");
    fixture.advance(5_000);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
    expect(fixture.count()).toBe(0);
    expect(fixture.reader).toHaveBeenCalledTimes(2);
  });

  // The wake ladder's two readers, wired as the daemon wires them, with the oracle's pane check of the request.
  function ladderReaders(fixture: ReturnType<typeof setup>, service: SeatActivityService = fixture.service) {
    const getLatestHook = (sessionName: string) => fixture.store.getLatestForNode({ sessionName, order: "arrival" });
    const promptState = makePromptStateReader({ db: fixture.db, getSeatState: id => service.getSeatState(id), getLatestHook,
      getCodexPermissionState: (id, raisedAt, after) => service.codexPermissionState(id, raisedAt, after) });
    const permissionPrompts = makePermissionPromptReader({ db: fixture.db, getLatestHook,
      getCodexPermissionState: (id, raisedAt) => service.codexPermissionState(id, raisedAt) });
    return {
      prompt: (refusedAtMs: number) => promptState(fixture.sessionName, new Date(refusedAtMs).toISOString()),
      permission: () => permissionPrompts(fixture.sessionName).find(o => o.destination === fixture.sessionName)?.state,
    };
  }
  const at = async (fixture: ReturnType<typeof setup>, ms: number) => {
    fixture.advance(ms);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
  };

  it("an auto-approved request reads clear at both ladder readers, at the two-minute step and past hook staleness", async () => {
    const fixture = setup("tmux", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("PermissionRequest");
    for (const ms of [3_000, 120_000, 301_000]) {
      await at(fixture, ms);
      expect([ms, ladder.prompt(1_000)]).toEqual([ms, "clear"]);
      expect([ms, ladder.permission()]).toEqual([ms, "clear"]);
    }
  });

  it("a prompt on screen still reads blocked at both, after a repeated request hook and past staleness", async () => {
    const fixture = setup("tmux", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("PermissionRequest");
    fixture.visible(true);
    await at(fixture, 3_000);
    fixture.advance(3_500);
    await fixture.hook("PermissionRequest"); // the duplicate registration's copy, or a later request in the turn
    for (const ms of [8_000, 304_000]) {
      await at(fixture, ms);
      expect([ms, ladder.prompt(1_000)]).toEqual([ms, "blocked"]);
      expect([ms, ladder.permission()]).toEqual([ms, "blocked"]);
    }
  });

  it("inside the grace, before the first pane read, both readers say unknown, not blocked", async () => {
    const fixture = setup("tmux", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("PermissionRequest");
    await at(fixture, 1_000);
    expect(ladder.prompt(500)).toBe("unknown");
    expect(ladder.permission()).toBe("unknown");
  });

  it("the oracle's grace holds at the refusal reader even when the activity read alone would clear it", async () => {
    const fixture = setup("tmux", "gen-1");
    await fixture.hook("PermissionRequest");
    fixture.advance(1_000);
    const read = makePromptStateReader({ db: fixture.db,
      // As a seat whose hooks are trusted would read: working, no prompt counted, observed after the refusal.
      getSeatState: () => ({ activity: "working", needsInput: { count: 0, reason: null },
        needsInputEvidence: { rung: "lifecycle-hooks", observedAt: new Date(1_000).toISOString() } }),
      getLatestHook: sessionName => fixture.store.getLatestForNode({ sessionName, order: "arrival" }),
      getCodexPermissionState: (id, raisedAt, after) => fixture.service.codexPermissionState(id, raisedAt, after) });
    expect(read(fixture.sessionName, new Date(500).toISOString())).toBe("unknown");
  });

  it("with no request tracked (the oracle rebuilt), the hook still reads blocked, fresh or stale, as before", async () => {
    const fixture = setup("tmux", "gen-1");
    const rebuilt = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null } as never, defaultWindowSeconds: 3,
      now: () => new Date(0) });
    const ladder = ladderReaders(fixture, rebuilt);
    await fixture.hook("PermissionRequest");
    fixture.advance(120_000);
    expect(ladder.prompt(1_000)).toBe("blocked");
    expect(ladder.permission()).toBe("blocked");
    // A held wake still escalates after the activity service is rebuilt (held-wake-escalation.test.ts).
    fixture.advance(301_000);
    expect(ladder.prompt(1_000)).toBe("blocked");
    expect(ladder.permission()).toBe("blocked");
  });

  it("the reported turn: two auto-approved requests 81 s apart, a hand-in, then Stop, never reads as a waiting prompt", async () => {
    // As reported: requests at 10:17:42Z and 10:19:03Z, a hand-in at 10:20:07Z and Stop at 10:20:15Z, then the ladder's
    // two-minute step after the hand-in.
    const fixture = setup("tmux", "gen-1");
    const ladder = ladderReaders(fixture);
    const seen = new Set<string | undefined>();
    for (let ms = 0; ms <= 265_000; ms += 1_000) {
      fixture.advance(ms);
      if (ms === 0 || ms === 81_000) await fixture.hook("PermissionRequest");
      if (ms === 153_000) await fixture.hook("Stop");
      await fixture.service.pollAllRunningTmuxSeats(fixture.db);
      seen.add(ladder.permission());
      if (ms >= 145_000) seen.add(ladder.prompt(145_000));
    }
    expect(seen.has("blocked")).toBe(false);
    expect(ladder.permission()).toBe("clear");
  });

  it("a running Codex seat without a tmux attachment fails safe on the production sweep", async () => {
    const fixture = setup("external_cli");
    await fixture.hook("PermissionRequest");
    fixture.advance(2_999);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
    expect(fixture.count()).toBe(0);
    fixture.advance(3_000);
    await fixture.service.pollAllRunningTmuxSeats(fixture.db);
    expect(fixture.count()).toBe(1);
    expect(fixture.reader).not.toHaveBeenCalled();
    expect(fixture.store.getLatestForNode({ sessionName: fixture.sessionName })!.state).toBe("needs_input");
  });

  // #896: Codex sends PostToolUse once a tool has run, so a request for that tool call has been answered. On Codex 0.171.0
  // it came after an auto-approved request and after a person's approval, and never while a request waited.
  const IGNORED = { ok: true, ignored: "not_a_permission_answer" };
  const CURL = "curl -sS https://example.com";

  it("#896: a request Codex answered on its own stops counting once that tool's PostToolUse arrives, where the pane can't be read", async () => {
    const fixture = setup("external_cli", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("PermissionRequest", "turn", CURL);
    await at(fixture, 3_000);
    // As before: a request on a pane that can't be read fails safe.
    expect(fixture.count()).toBe(1);
    expect(ladder.permission()).toBe("blocked");
    fixture.advance(4_000);
    await fixture.hook("PostToolUse", "turn", CURL);
    expect(fixture.responses.at(-1)).toMatchObject({ ok: true, activity: { reason: "permission_request_answered", state: "unknown" } });
    expect(fixture.count()).toBe(0);
    for (const ms of [4_000, 120_000, 305_000]) {
      await at(fixture, ms);
      expect([ms, fixture.count()]).toEqual([ms, 0]);
      expect([ms, ladder.permission()]).toEqual([ms, "clear"]);
      expect([ms, ladder.prompt(3_500)]).toEqual([ms, "clear"]);
    }
  });

  it("#896: another tool's result, one from another turn or from before the request doesn't end a request still waiting", async () => {
    const fixture = setup("tmux", "gen-1");
    // The service rebuilt: no request tracked, so only the hooks decide, as for a request still waiting on a person.
    const rebuilt = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null } as never, defaultWindowSeconds: 3,
      now: () => new Date(0) });
    const ladder = ladderReaders(fixture, rebuilt);
    // Codex's first, sandboxed try of the same command, before it asked to run it with network access.
    await fixture.hook("PostToolUse", "turn", CURL);
    await fixture.hook("PermissionRequest", "turn", CURL);
    fixture.advance(2_000);
    await fixture.hook("PostToolUse", "turn", "sleep 4 && echo done"); // a parallel tool that needed no approval
    await fixture.hook("PostToolUse", "turn-2", CURL);
    expect([fixture.responses[0], ...fixture.responses.slice(2)]).toEqual([IGNORED, IGNORED, IGNORED]);
    expect(fixture.store.getLatestForNode({ sessionName: fixture.sessionName }))
      .toMatchObject({ rawEvent: "PermissionRequest", reason: "permission_request_pending" });
    fixture.advance(120_000);
    expect(ladder.prompt(1_000)).toBe("blocked");
    expect(ladder.permission()).toBe("blocked");
  });

  // review R0-C-F1: arrival order alone can't settle a newer request.
  it("#896: a delayed or replayed older request and result, after a newer request, leave the newer one waiting", async () => {
    const fixture = setup("external_cli", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(1_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    fixture.advance(2_000);
    await fixture.hook("UserPromptSubmit", "turn-b");
    fixture.advance(3_000);
    await fixture.hook("PermissionRequest", "turn-b", "curl -sS https://example.org");
    await at(fixture, 7_000);
    expect(fixture.count()).toBe(1); // B waits; its pane can't be read
    // A's pair again, with its original times, arriving after B.
    fixture.advance(0);
    await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(1_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    await at(fixture, 12_000);
    // B still waits, and so does the replayed request itself: A's replayed result answered neither.
    expect(fixture.count()).toBe(2);
    expect(ladder.permission()).toBe("blocked");
  });

  it("#896: one of two requests pending together is answered only once the other is too, so the other keeps waiting", async () => {
    const fixture = setup("external_cli", "gen-1");
    await fixture.hook("PermissionRequest", "turn", CURL);
    await fixture.hook("PermissionRequest", "turn", "curl -sS https://example.org");
    await at(fixture, 4_000);
    expect(fixture.count()).toBe(1);
    await fixture.hook("PostToolUse", "turn", "curl -sS https://example.org");
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    expect(fixture.count()).toBe(1);
  });

  // review R1-F1: two requests with the same input in one turn are ambiguous, so neither is answered.
  it("#896: of two requests with the same input in one turn, the first result answers neither, so the other keeps waiting", async () => {
    const fixture = setup("external_cli", "gen-1");
    await fixture.hook("PermissionRequest", "turn", CURL);
    fixture.advance(500);
    await fixture.hook("PermissionRequest", "turn", CURL);
    await at(fixture, 4_000);
    expect(fixture.count()).toBe(1);
    fixture.advance(5_000);
    await fixture.hook("PostToolUse", "turn", CURL);
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    expect(fixture.count()).toBe(1);
  });

  // review R1-F2: a read that more than its window of replayed records fills can't show the newer request, so it answers nothing.
  it("#896: an older pair replayed past the read's window, after a newer request, still leaves the newer one waiting", async () => {
    const fixture = setup("external_cli", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("UserPromptSubmit", "turn-a");
    await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(1_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    fixture.advance(2_000);
    await fixture.hook("UserPromptSubmit", "turn-b");
    fixture.advance(3_000);
    await fixture.hook("PermissionRequest", "turn-b", "curl -sS https://example.org");
    await at(fixture, 7_000);
    fixture.advance(0);
    for (let i = 0; i < 201; i++) await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(1_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    await at(fixture, 12_000);
    expect(fixture.count()).toBe(2); // B, and the replayed request
    expect(ladder.permission()).toBe("blocked");
  });

  // review R3-F1: the turn's history decides, not a window by arrival.
  it("#896: replayed turn starts and a replayed request, past the window, after a newer request, still leave it waiting", async () => {
    const fixture = setup("external_cli", "gen-1");
    const ladder = ladderReaders(fixture);
    await fixture.hook("UserPromptSubmit", "turn-a");
    fixture.advance(1_000);
    await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(2_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    fixture.advance(3_000);
    await fixture.hook("UserPromptSubmit", "turn-b");
    fixture.advance(4_000);
    await fixture.hook("PermissionRequest", "turn-b", "curl -sS https://example.org");
    await at(fixture, 8_000);
    fixture.advance(0);
    for (let i = 0; i < 199; i++) await fixture.hook("UserPromptSubmit", "turn-a");
    fixture.advance(1_000);
    await fixture.hook("PermissionRequest", "turn-a", CURL);
    fixture.advance(2_000);
    await fixture.hook("PostToolUse", "turn-a", CURL);
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    await at(fixture, 12_000);
    expect(fixture.count()).toBe(2); // B, and the replayed request
    expect(ladder.permission()).toBe("blocked");
  });

  // review R4-F1: a rival turn at the same millisecond can't be shown earlier, so the request isn't answered.
  it("#896: another turn's start and request at the same time as the request leave it unanswered; strictly earlier ones don't", async () => {
    for (const rivalAt of [1_000, 999]) {
      const fixture = setup("external_cli", "gen-1");
      await fixture.hook("UserPromptSubmit", "turn-a");
      fixture.advance(1_000);
      await fixture.hook("PermissionRequest", "turn-a", CURL);
      fixture.advance(rivalAt);
      await fixture.hook("UserPromptSubmit", "turn-b");
      await fixture.hook("PermissionRequest", "turn-b", "curl -sS https://example.org");
      fixture.advance(2_000);
      await fixture.hook("PostToolUse", "turn-a", CURL);
      if (rivalAt === 1_000) expect([rivalAt, fixture.responses.at(-1)]).toEqual([rivalAt, IGNORED]);
      else expect(fixture.responses.at(-1)).toMatchObject({ activity: { reason: "permission_request_answered" } });
    }
  });

  // #896: a result dated in the request's own millisecond can't be shown to come after it.
  it("#896: a result dated in its request's millisecond doesn't answer it; a later result still does", async () => {
    const fixture = setup("external_cli", "gen-1");
    const ladder = ladderReaders(fixture);
    fixture.advance(1_000);
    await fixture.hook("PermissionRequest", "turn", CURL);
    // Codex's first, sandboxed try of the same command, dated in the request's millisecond, its relay posting second.
    await fixture.hook("PostToolUse", "turn", CURL);
    expect(fixture.responses.at(-1)).toEqual(IGNORED);
    await at(fixture, 4_000);
    expect(fixture.count()).toBe(1);
    expect(ladder.permission()).toBe("blocked");
    fixture.advance(5_000);
    await fixture.hook("PostToolUse", "turn", CURL);
    expect(fixture.responses.at(-1)).toMatchObject({ activity: { reason: "permission_request_answered" } });
    expect(fixture.count()).toBe(0);
  });

  it("#896: older records arriving late, however many, don't stop a request's own answer", async () => {
    const fixture = setup("external_cli", "gen-1");
    fixture.advance(100);
    await fixture.hook("UserPromptSubmit", "turn");
    fixture.advance(50);
    for (let i = 0; i < 200; i++) await fixture.hook("Stop", "turn-old");
    fixture.advance(200);
    await fixture.hook("PermissionRequest", "turn", CURL);
    fixture.advance(300);
    await fixture.hook("PostToolUse", "turn", CURL);
    expect(fixture.responses.at(-1)).toMatchObject({ activity: { reason: "permission_request_answered" } });
  });

  // review R0-C-F2: the pane check's own records can't hide a request from its answer.
  it("#896: a request still matches its answer after many pane-check records; a new turn in between still stops it", async () => {
    for (const newTurn of [false, true]) {
      const fixture = setup("external_cli", "gen-1");
      await fixture.hook("PermissionRequest", "turn", CURL);
      for (let i = 1; i <= 20; i++) {
        fixture.advance(i * 100);
        fixture.store.recordHookEvent({ sessionName: fixture.sessionName, runtime: "codex", generation: "gen-1",
          hookEvent: "PermissionPromptConfirmed", ...(i % 2 ? { subtype: "unverified" } : {}) });
      }
      if (newTurn) await fixture.hook("UserPromptSubmit", "turn-2");
      fixture.advance(3_000);
      await fixture.hook("PostToolUse", "turn", CURL);
      if (newTurn) expect(fixture.responses.at(-1)).toEqual(IGNORED);
      else expect(fixture.responses.at(-1)).toMatchObject({ activity: { reason: "permission_request_answered" } });
    }
  });

  // review R0-C-F3: the answer ends the person's wait at its own time.
  it("#896: a confirmed wait ends at its request's answer, not at the turn's much later Stop; an unverified one earns nothing", async () => {
    for (const unverified of [false, true]) {
      const fixture = setup("external_cli", "gen-1");
      await fixture.hook("PermissionRequest", "turn", CURL);
      fixture.advance(3_000);
      fixture.store.recordHookEvent({ sessionName: fixture.sessionName, runtime: "codex", generation: "gen-1",
        hookEvent: "PermissionPromptConfirmed", ...(unverified ? { subtype: "unverified" } : {}) });
      fixture.advance(10_000);
      await fixture.hook("PostToolUse", "turn", CURL);
      const waited = () => fixture.store.endedPersonWaits({ sessionName: fixture.sessionName, sinceMs: 0, untilMs: 500_000 });
      expect(waited()).toEqual(unverified ? null : { waitedMs: 7_000, lastEndedAt: new Date(10_000).toISOString() });
      fixture.advance(400_000);
      await fixture.hook("Stop", "turn");
      expect(waited()).toEqual(unverified ? null : { waitedMs: 7_000, lastEndedAt: new Date(10_000).toISOString() });
    }
  });

  it("#896: an answered request doesn't hide the turn's next one", async () => {
    const fixture = setup("tmux", "gen-1");
    const rebuilt = new SeatActivityService({ tmux: { readPaneLastActivity: async () => null } as never, defaultWindowSeconds: 3,
      now: () => new Date(0) });
    const ladder = ladderReaders(fixture, rebuilt);
    await fixture.hook("PermissionRequest", "turn", CURL);
    fixture.advance(100);
    await fixture.hook("PostToolUse", "turn", CURL);
    fixture.advance(1_000);
    await fixture.hook("PostToolUse", "turn", CURL); // the same result again (a repeat post) answers nothing more
    await fixture.hook("PermissionRequest", "turn", "curl -sS https://example.org");
    expect(fixture.responses.slice(1, 3)).toEqual([expect.objectContaining({ activity: expect.anything() }), IGNORED]);
    fixture.advance(120_000);
    expect(ladder.prompt(500)).toBe("blocked");
    expect(ladder.permission()).toBe("blocked");
  });
});

const CURL_INPUT = "curl -sS -o /dev/null -w %{http_code} https://example.com";

describe("#896: the relay's Codex tool-call fingerprint", () => {
  const env = { OPENRIG_SESSION_NAME: "worker@rig", OPENRIG_RUNTIME: "codex" };
  const post = (event: string, input: unknown, extra: Record<string, unknown> = {}, runtime = env) => buildOpenRigPayload({
    hook_event_name: event, session_id: "codex-session", turn_id: "turn", tool_name: "Bash", tool_input: input, ...extra,
  }, runtime, () => new Date(0));

  it("gives a request and its tool's result the same fingerprint, leaving out the request's approval reason", () => {
    const request = post("PermissionRequest", { command: CURL_INPUT, description: "Allow network access?" });
    const result = post("PostToolUse", { command: CURL_INPUT }, { tool_use_id: "exec-1", tool_response: "200" });
    expect(request.toolCallFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect(result.toolCallFingerprint).toBe(request.toolCallFingerprint);
    // Only the hash leaves the relay.
    expect(JSON.stringify([request, result])).not.toContain("example.com");
  });

  it("tells another command, turn or conversation apart, and adds nothing to other events or runtimes", () => {
    const base = post("PostToolUse", { command: CURL_INPUT }).toolCallFingerprint;
    expect(post("PostToolUse", { command: "curl -sS https://example.org" }).toolCallFingerprint).not.toBe(base);
    expect(post("PostToolUse", { command: CURL_INPUT }, { turn_id: "turn-2" }).toolCallFingerprint).not.toBe(base);
    expect(post("PostToolUse", { command: CURL_INPUT }, { session_id: "other" }).toolCallFingerprint).not.toBe(base);
    expect(post("Stop", {})).not.toHaveProperty("toolCallFingerprint");
    expect(post("PostToolUse", { command: CURL_INPUT }, {}, { ...env, OPENRIG_RUNTIME: "claude-code" }))
      .not.toHaveProperty("toolCallFingerprint");
    expect(post("PostToolUse", { command: CURL_INPUT }, { turn_id: undefined })).not.toHaveProperty("toolCallFingerprint");
  });
});
