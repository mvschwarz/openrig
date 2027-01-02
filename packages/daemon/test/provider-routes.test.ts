import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { providerRoutes } from "../src/routes/provider.js";
import type { ClaudeSeatRelaunch, ProviderService } from "../src/domain/provider/provider-service.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { readClaudeSeatTokenRef } from "../src/domain/claude-seat-token.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { FourBlockReadModel } from "../src/domain/provider/provider-types.js";

// Slice-04 (OPR.0.5.0.4) seam B — the daemon provider routes (packet 3ffa3c22 §3). Thin handlers
// over ONE service read model: filtered projections cannot diverge; edge validation -> 400; unsafe
// precheck stays a 200 verdict; switch outcomes are 200 payloads; unwired service -> loud 503.

const MODEL: FourBlockReadModel = {
  accounts: [
    { accountId: "cdx-a", label: "Codex A", provider: "codex", authState: "active", profileRef: "p-a", asOf: "2026-08-03T12:00:00.000Z" },
    { accountId: "cla-x", label: "Claude X", provider: "claude", authState: "active", profileRef: null, asOf: "2026-08-03T12:00:00.000Z" },
  ],
  bindings: [
    { accountId: "cdx-a", seatSession: "seat-1", rigName: "r1", boundAt: "2026-08-03T12:00:00.000Z", bindingSource: "adopt", anomalies: [] },
  ],
  signals: [
    { provider: "codex", accountRef: "cdx-a", sourceClass: "provider_structured_read", authority: "account_cross_device", window: "primary", usedPercent: 40, asOf: "2026-08-03T12:00:00.000Z", staleAfter: "2026-08-03T12:05:00.000Z", supportsNotification: true, automationUse: "allow_switch_decision" },
    { provider: "claude", accountRef: "cla-x", sourceClass: "provider_statusline", authority: "account_cross_device", window: "five_hour", usedPercent: 10, asOf: "2026-08-03T12:00:00.000Z", staleAfter: "2026-08-03T12:05:00.000Z", supportsNotification: false, automationUse: "allow_switch_decision" },
  ],
  asOf: "2026-08-03T12:00:00.000Z",
};

const stubService: ProviderService = {
  getReadModel: async () => MODEL,
  precheck: async ({ toAccount }) => (toAccount === "cdx-a" ? { safe: true } : { safe: false, reasons: ["target_needs_reauth"] }),
  switchAccount: async ({ toAccount }) =>
    toAccount === "cla-x"
      ? { outcome: "failed_safely", reasons: ["rebind_unsupported_for_runtime"] as [string, ...string[]] }
      : { outcome: "succeeded" },
};

function appWith(svc: ProviderService | null): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (svc) c.set("providerService" as never, svc);
    await next();
  });
  app.route("/api/provider", providerRoutes());
  return app;
}

describe("provider routes", () => {
  it("forwards API-key file references on both endpoints and refuses conflicting selectors", async () => {
    const precheck = vi.fn<ProviderService["precheck"]>(async () => ({ safe: true as const }));
    const switchAccount = vi.fn<ProviderService["switchAccount"]>(async () => ({ outcome: "succeeded" as const }));
    const app = appWith({ ...stubService, precheck, switchAccount });
    await app.request("/api/provider/precheck?seat=dev-a@rig&toAccount=api&apiKeyFile=%2Fsynthetic%2Fkey");
    expect(precheck.mock.calls[0]?.[0]).toMatchObject({ apiKeyFile: "/synthetic/key" });
    const request = (body: object) => app.request("/api/provider/switch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await request({ seat: "dev-a@rig", toAccount: "api", apiKeyFile: "/synthetic/key" })).status).toBe(200);
    expect(switchAccount.mock.calls[0]?.[0]).toMatchObject({ apiKeyFile: "/synthetic/key" });
    expect((await request({ seat: "dev-a@rig", toAccount: "api", apiKeyFile: "/synthetic/key", tokenFile: null })).status).toBe(400);
    expect(switchAccount).toHaveBeenCalledTimes(1);
  });

  it("move reports are queue items now, not the removed event-log record: no setting gates them, and there's no /moves/:id", async () => {
    const app = appWith(stubService);
    // This app wires no queue, so the report routes say so rather than answering a disabled-feature 409.
    expect((await app.request("/api/provider/moves")).status).toBe(503);
    expect((await app.request("/api/provider/moves", { method: "POST", body: "{}" })).status).toBe(503);
    expect((await app.request("/api/provider/moves/m-1")).status).toBe(404);
  });

  it("GET /status returns the whole four-block model", async () => {
    const res = await appWith(stubService).request("/api/provider/status");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(MODEL);
  });

  it("accounts/bindings/signals are FILTERED projections of the one model (cannot diverge)", async () => {
    const app = appWith(stubService);
    const acc = await (await app.request("/api/provider/accounts?provider=codex")).json();
    expect(acc.accounts.map((a: { accountId: string }) => a.accountId)).toEqual(["cdx-a"]);
    const sig = await (await app.request("/api/provider/signals?provider=claude")).json();
    expect(sig.signals.map((s: { accountRef: string }) => s.accountRef)).toEqual(["cla-x"]);
    const bnd = await (await app.request("/api/provider/bindings?account=cdx-a")).json();
    expect(bnd.bindings).toHaveLength(1);
    expect(bnd.bindings[0].seatSession).toBe("seat-1");
  });

  it("bindings?provider= goes by the seat's runtime, so Claude seats are found; a row without one goes by its account", async () => {
    const unknown = { state: "unknown" as const, reason: "r" };
    const model: FourBlockReadModel = {
      ...MODEL,
      bindings: [
        { accountId: "cdx-a", seatSession: "cx@r", rigName: "r", boundAt: "t", bindingSource: "codex_auth_seat_registry", anomalies: [], runtime: "codex", launched: unknown, verified: unknown },
        { accountId: null, seatSession: "cl@r", rigName: "r", boundAt: null, bindingSource: null,
          anomalies: [], runtime: "claude-code",
          configured: { source: "claude_token", label: "team-a", note: "n" }, launched: unknown, verified: unknown },
        { accountId: null, seatSession: "cx2@r", rigName: "r", boundAt: null, bindingSource: null,
          anomalies: [], runtime: "codex", launched: unknown, verified: unknown },
        { accountId: "cdx-a", seatSession: "older@r", rigName: "r", boundAt: "t", bindingSource: "adopt", anomalies: [] },
      ],
    };
    const app = appWith({ ...stubService, getReadModel: async () => model });
    const seats = async (q: string) => ((await (await app.request(`/api/provider/bindings?${q}`)).json()).bindings as Array<{ seatSession: string }>).map((b) => b.seatSession);
    expect(await seats("provider=claude")).toEqual(["cl@r"]);
    expect(await seats("provider=codex")).toEqual(["cx@r", "cx2@r", "older@r"]);
  });

  it("rejects a malformed provider enum at the edge (400)", async () => {
    const res = await appWith(stubService).request("/api/provider/accounts?provider=bad");
    expect(res.status).toBe(400);
  });

  it("rejects an empty/whitespace account filter at the edge (400)", async () => {
    const res = await appWith(stubService).request("/api/provider/accounts?account=");
    expect(res.status).toBe(400);
  });

  it("a JSON null switch body is malformed (400), never an accidental 500", async () => {
    const res = await appWith(stubService).request("/api/provider/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "null",
    });
    expect(res.status).toBe(400);
  });

  it("precheck returns a 200 VERDICT even when unsafe (safe:false is not an error)", async () => {
    const res = await appWith(stubService).request("/api/provider/precheck?seat=s1&toAccount=cla-x");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.safe).toBe(false);
    expect(body.reasons).toContain("target_needs_reauth");
  });

  it("precheck requires seat and toAccount (400 when missing)", async () => {
    const res = await appWith(stubService).request("/api/provider/precheck?seat=s1");
    expect(res.status).toBe(400);
  });

  it("precheck and switch lend the service the seat's in-place restart, so both act on the home the seat runs on", async () => {
    const lent: unknown[] = [];
    const app = appWith({
      ...stubService,
      precheck: async (_input, seatRestart) => { lent.push(seatRestart); return { safe: true }; },
      switchAccount: async (_input, seatRestart) => { lent.push(seatRestart); return { outcome: "rebind_in_progress" }; },
    });
    expect((await app.request("/api/provider/precheck?seat=s1&toAccount=work")).status).toBe(200);
    expect((await app.request("/api/provider/switch", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seat: "s1", toAccount: "work" }),
    })).status).toBe(200);
    expect(lent).toHaveLength(2);
    for (const seatRestart of lent) expect(seatRestart).toMatchObject({ plan: expect.any(Function), run: expect.any(Function) });
  });

  it("precheck and switch also lend a Claude seat's relaunch, and pass its token file or the stored login through", async () => {
    const seen: Array<{ input: unknown; claudeSeat: unknown }> = [];
    const app = appWith({
      ...stubService,
      precheck: async (input, _seatRestart, claudeSeat) => { seen.push({ input, claudeSeat }); return { safe: true }; },
      switchAccount: async (input, _seatRestart, claudeSeat) => { seen.push({ input, claudeSeat }); return { outcome: "rebind_in_progress" }; },
    });
    expect((await app.request("/api/provider/precheck?seat=s1&toAccount=work&tokenFile=%2Ftokens%2Fwork")).status).toBe(200);
    expect((await app.request("/api/provider/precheck?seat=s1&toAccount=stored-login&storedLogin=1")).status).toBe(200);
    expect((await app.request("/api/provider/switch", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seat: "s1", toAccount: "work", tokenFile: "/tokens/work" }),
    })).status).toBe(200);
    expect(seen.map((s) => s.input)).toEqual([
      { seat: "s1", toAccount: "work", tokenFile: "/tokens/work" },
      { seat: "s1", toAccount: "stored-login", tokenFile: null },
      { seat: "s1", toAccount: "work", forceUnsafe: false, tokenFile: "/tokens/work", requestedBy: null },
    ]);
    for (const { claudeSeat } of seen) {
      expect(claudeSeat).toMatchObject({ seat: expect.any(Function), snapshot: expect.any(Function), exclusive: expect.any(Function), relaunchInPane: expect.any(Function) });
      expect(claudeSeat).not.toHaveProperty("stop");
    }
    const bad = await app.request("/api/provider/switch", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ seat: "s1", toAccount: "work", tokenFile: 7 }),
    });
    expect(bad.status).toBe(400);
  });

  it("a Claude seat's relaunch keeps its pane: restore launches only that seat from the snapshot in it, under the seat's lease, and its warnings come back", async () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db);
      const rig = repo.createRig("fixture-rig");
      const node = repo.addNode(rig.id, "dev.a", { runtime: "claude-code" });
      const session = registry.registerSession(node.id, "dev-a@fixture-rig");
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "dev-a@fixture-rig", tmuxPane: "%101" });
      let launched: { ok: boolean; launched?: Array<{ logicalId: string; status: string; error?: string }>; warnings?: string[]; code?: string; message?: string }
        = { ok: true, launched: [{ logicalId: "dev.a", status: "resumed" }], warnings: ["dev-a@fixture-rig: a launch warning"] };
      const launchSingleNode = vi.fn(async () => launched);
      const leased: string[][] = [];
      const tmux = { killSession: vi.fn(), deliveryGuard: { lifecycle: async (ids: string[], fn: () => Promise<unknown>) => { leased.push(ids); return fn(); } } };
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, tmuxAdapter: tmux, restoreOrchestrator: { launchSingleNode }, runtimeAdapters: {},
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=dev-a@fixture-rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      expect(lent.seat("dev-a@fixture-rig")).toMatchObject({ nodeId: node.id, logicalId: "dev.a", running: true, pane: "%101" });
      // Restores can mix ISO and SQLite timestamp spellings; ULIDs retain creation order.
      registry.updateStatus(session.id, "superseded");
      const current = registry.registerSession(node.id, "dev-a@fixture-rig");
      registry.updateStatus(current.id, "running");
      db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-10-28T00:00:01Z", session.id);
      db.prepare("UPDATE sessions SET created_at = ? WHERE id = ?").run("2026-10-28 00:00:02", current.id);
      expect(lent.seat("dev-a@fixture-rig")).toMatchObject({ running: true });
      expect(await lent.exclusive(node.id, async () => "held")).toBe("held");
      expect(leased).toEqual([[node.id]]);
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toEqual({ ok: true, status: "resumed", warnings: ["dev-a@fixture-rig: a launch warning"] });
      expect(launchSingleNode).toHaveBeenCalledWith(rig.id, "dev.a", expect.objectContaining({ snapshotId: "snap-1", keepPane: true, keepClaudeLaunch: true }));
      expect(launchSingleNode).not.toHaveBeenCalledWith(rig.id, "dev.a", expect.objectContaining({ keepEffort: expect.anything() }));
      // The launch's selection is heard on every relaunch, with or without a kept effort.
      expect(launchSingleNode).toHaveBeenLastCalledWith(rig.id, "dev.a", expect.objectContaining({ onLaunchEffort: expect.any(Function) }));
      launchSingleNode.mockImplementationOnce((async (_rigId: string, _logicalId: string, o: { onLaunchEffort?: (e: { effort: string | null; source: string }) => void }) => {
        o.onLaunchEffort?.({ effort: "medium", source: "seat_choice" });
        return launched;
      }) as never);
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1", { effort: "high" }))
        .toMatchObject({ ok: true, status: "resumed", effort: { effort: "medium", source: "seat_choice" } });
      expect(launchSingleNode).toHaveBeenLastCalledWith(rig.id, "dev.a", expect.objectContaining({ snapshotId: "snap-1", keepPane: true, keepEffort: "high",
        onLaunchEffort: expect.any(Function) }));
      expect(tmux.killSession).not.toHaveBeenCalled();
      // A launch can fall back and then stop at a native prompt without reporting a resumed seat.
      for (const warnings of [["Claude Auto is unavailable; this launch uses its normal permission behavior."], []]) {
        launched = { ok: true, launched: [{ logicalId: "dev.a", status: "attention_required", error: "Permission prompt" }], warnings };
        expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1"))
          .toMatchObject({ ok: false, effect: "unknown", code: "attention_required", warnings });
      }
      // Restore's stops before it touches the seat leave it unchanged; anything else after the launch began is unknown.
      launched = { ok: true, launched: [{ logicalId: "dev.a", status: "awaiting-decision", error: "decide first" }] };
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toMatchObject({ ok: false, effect: "none", code: "awaiting-decision" });
      launched = { ok: true, launched: [{ logicalId: "dev.a", status: "awaiting-decision", launchStarted: true, error: "resume failed after cutover" }] };
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toMatchObject({ ok: false, effect: "unknown", code: "awaiting-decision" });
      launched = { ok: true, launched: [{ logicalId: "dev.a", status: "failed", error: "the pane couldn't be respawned" }] };
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toMatchObject({ ok: false, effect: "unknown", code: "failed" });
      // A launch that failed before its takeover stopped anything left the seat as this attempt found it, so the switch
      // puts its token reference back.
      launched = { ok: true, launched: [{ logicalId: "dev.a", status: "failed", nothingStopped: true, error: "Pane %7 isn't in tmux session, so nothing was stopped." }] };
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toMatchObject({ ok: false, effect: "none", code: "failed" });
      launched = { ok: false, code: "snapshot_not_found", message: "no such snapshot" };
      expect(await lent.relaunchInPane(rig.id, "dev.a", "snap-1")).toMatchObject({ ok: false, effect: "none", code: "snapshot_not_found" });
    } finally { db.close(); }
  });

  it("a never-launched Claude seat is found by its seat name with no session, and its first-launch reference is saved with a record only while it stays unlaunched", async () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
      const rig = repo.createRig("fixture-rig");
      const node = repo.addNode(rig.id, "dev.a", { runtime: "claude-code", cwd: "/work/a" });
      const codex = repo.addNode(rig.id, "dev.b", { runtime: "codex", cwd: "/work/b" });
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, eventBus,
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=dev-a@fixture-rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      expect(lent.seat("dev-a@fixture-rig")).toEqual({ nodeId: node.id, rigId: rig.id, rigName: "fixture-rig", logicalId: "dev.a", running: false, pane: null, pristine: true });
      expect(lent.seat("dev-b@fixture-rig")).toBeNull(); // a Codex seat keeps the Codex path
      expect(lent.seat("dev-z@fixture-rig")).toBeNull();
      const events: Array<{ type: string }> = [];
      eventBus.subscribe((event) => { events.push(event as { type: string }); });
      expect(lent.saveFirstLaunchTokenRef!(node.id, { label: "work", tokenFile: "/tokens/work" }, { requestedBy: "rig-admin@ops" })).toEqual({ ok: true });
      expect(readClaudeSeatTokenRef(db, node.id)).toEqual({ label: "work", tokenFile: "/tokens/work" });
      expect(events.filter((e) => e.type === "node.claude_token_ref_changed")).toEqual([expect.objectContaining({ rigId: rig.id, nodeId: node.id, logicalId: "dev.a",
        from: null, to: "work", tokenFile: "/tokens/work", credential: "subscription_token", operator: "rig-admin@ops", effect: "first_launch" })]);
      // A first launch began (the seat has a session): it's the launched seat now, and nothing is saved over its launch.
      registry.registerSession(node.id, "dev-a@fixture-rig");
      expect(lent.saveFirstLaunchTokenRef!(node.id, null, { requestedBy: null })).toMatchObject({ ok: false, code: "seat_launched" });
      expect(readClaudeSeatTokenRef(db, node.id)).toEqual({ label: "work", tokenFile: "/tokens/work" });
      expect(lent.seat("dev-a@fixture-rig")).not.toHaveProperty("pristine");
      expect(lent.saveFirstLaunchTokenRef!(codex.id, null, { requestedBy: null })).toMatchObject({ ok: false, code: "seat_changed" });
      expect(events.filter((e) => e.type === "node.claude_token_ref_changed")).toHaveLength(1);
    } finally { db.close(); }
  });

  it("prefers active rig seats (launched or pristine) over archived same-name generations, while keeping archived-only lookup", async () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db);
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo,
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=lead@alpha&toAccount=work&tokenFile=%2Ftokens%2Fwork");

      // Archived gen 1 had launched Claude (`lead@alpha`, `dup@alpha`, `switched@alpha`, `legacy@alpha`),
      // Codex (`worker@alpha`), and a distinct logical id `a-b.c` owning `a-b-c@alpha`.
      const archived = repo.createRig("alpha");
      const archivedClaude = repo.addNode(archived.id, "lead", { runtime: "claude-code", cwd: "/work/old" });
      const archivedCodex = repo.addNode(archived.id, "worker", { runtime: "codex", cwd: "/work/old" });
      const archivedSwitched = repo.addNode(archived.id, "switched", { runtime: "claude-code", cwd: "/work/old" });
      const archivedDup = repo.addNode(archived.id, "dup", { runtime: "claude-code", cwd: "/work/old" });
      const archivedOnly = repo.addNode(archived.id, "legacy", { runtime: "claude-code", cwd: "/work/old" });
      const archivedColliding = repo.addNode(archived.id, "a-b.c", { runtime: "claude-code", cwd: "/work/old" });
      registry.registerSession(archivedClaude.id, "lead@alpha");
      registry.registerSession(archivedCodex.id, "worker@alpha");
      registry.registerSession(archivedSwitched.id, "switched@alpha");
      registry.registerSession(archivedDup.id, "dup@alpha");
      registry.registerSession(archivedOnly.id, "legacy@alpha");
      registry.registerSession(archivedColliding.id, "a-b-c@alpha");
      repo.archiveRig(archived.id);

      // Active gen 2 replaces `alpha`: pristine Claude (`lead`, `worker`, `dup`), pristine Codex (`switched`),
      // distinct logical id `a.b-c` (colliding derived spelling `a-b-c@alpha`), and no `legacy`.
      const active = repo.createRig("alpha");
      const activeLead = repo.addNode(active.id, "lead", { runtime: "claude-code", cwd: "/work/new" });
      const activeWorker = repo.addNode(active.id, "worker", { runtime: "claude-code", cwd: "/work/new" });
      repo.addNode(active.id, "dup", { runtime: "claude-code", cwd: "/work/new" });
      repo.addNode(active.id, "switched", { runtime: "codex", cwd: "/work/new" });
      repo.addNode(active.id, "a.b-c", { runtime: "claude-code", cwd: "/work/new" });

      // Active pristine Claude seats win over both archived Claude and archived Codex sessions.
      expect(lent.seat("lead@alpha")).toEqual({
        nodeId: activeLead.id, rigId: active.id, rigName: "alpha", logicalId: "lead", running: false, pane: null, pristine: true,
      });
      expect(lent.seat("worker@alpha")).toEqual({
        nodeId: activeWorker.id, rigId: active.id, rigName: "alpha", logicalId: "worker", running: false, pane: null, pristine: true,
      });
      // Active pristine Codex seat must not fall through to an archived Claude session of the same name.
      expect(lent.seat("switched@alpha")).toBeNull();
      // A seat that exists only on an archived rig still resolves (zero refusal cost).
      expect(lent.seat("legacy@alpha")).toEqual({
        nodeId: archivedOnly.id, rigId: archived.id, rigName: "alpha", logicalId: "legacy", running: false, pane: null,
      });
      // Historical spelling owned by a different logical seat (`a-b.c`) stays reserved for that archived owner
      // rather than being stolen by active pristine `a.b-c`.
      expect(lent.seat("a-b-c@alpha")).toEqual({
        nodeId: archivedColliding.id, rigId: archived.id, rigName: "alpha", logicalId: "a-b.c", running: false, pane: null,
      });

      // Active launched session beats an archived session even when the archived session has a lexicographically larger id.
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-a', ?, 'lead@alpha', 'running')").run(activeLead.id);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-z', ?, 'lead@alpha', 'exited')").run(archivedClaude.id);
      expect(lent.seat("lead@alpha")).toEqual({
        nodeId: activeLead.id, rigId: active.id, rigName: "alpha", logicalId: "lead", running: true, pane: null,
      });

      // Ambiguous active pristine seats return null rather than falling back to the archived Claude session (`dup@alpha`).
      const activeDup = repo.createRig("alpha");
      repo.addNode(activeDup.id, "dup", { runtime: "claude-code", cwd: "/work/dup" });
      expect(lent.seat("dup@alpha")).toBeNull();
    } finally { db.close(); }
  });

  it("a stopped Claude seat's next launch is read from the snapshot `rig launch` selects, and no snapshot is taken", async () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db);
      const rig = repo.createRig("fixture-rig");
      const node = repo.addNode(rig.id, "dev.a", { runtime: "claude-code" });
      registry.updateStatus(registry.registerSession(node.id, "dev-a@fixture-rig").id, "exited");
      const capture = { captureSnapshot: vi.fn() };
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, snapshotRepo: new SnapshotRepository(db), snapshotCapture: capture,
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=dev-a@fixture-rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      expect(lent.seat("dev-a@fixture-rig")).toMatchObject({ running: false });
      expect(lent.nextLaunch(rig.id, node.id)).toMatchObject({ snapshotId: null, resumes: false, why: expect.stringContaining("has no usable snapshot") });
      const saved = (resumeToken: string | null) => JSON.stringify({
        rig: { id: rig.id, name: "fixture-rig", createdAt: "2026-10-29", updatedAt: "2026-10-29" },
        nodes: [{ id: node.id, logicalId: "dev.a", runtime: "claude-code" }], edges: [], checkpoints: {},
        sessions: [{ id: "saved", nodeId: node.id, sessionName: "dev-a@fixture-rig", status: "running", createdAt: "2026-10-29T10:00:00.000Z",
          lastSeenAt: null, resumeType: resumeToken ? "claude_id" : "none", resumeToken, restorePolicy: "resume_if_possible", origin: "launched",
          startupStatus: "ready", startupCompletedAt: "2026-10-29T10:00:00.000Z" }],
        activeSessionIdByNode: { [node.id]: "saved" }, activeOccupantsByNode: { [node.id]: { kind: "resolved", sessionId: "saved" } },
      });
      const insert = db.prepare("INSERT INTO snapshots(id, rig_id, kind, data, created_at) VALUES (?, ?, 'auto-pre-down', ?, ?)");
      insert.run("snap-a", rig.id, saved("conv-9"), "2026-10-29 10:00:00");
      expect(lent.nextLaunch(rig.id, node.id)).toEqual({ snapshotId: "snap-a", resumes: true, via: "snapshot", conversation: "conv-9" });
      // A later snapshot that saved the seat without its conversation is what the launch would use, so it doesn't resume.
      insert.run("snap-b", rig.id, saved(null), "2026-10-29 10:05:00");
      // This seat has no pod, so the reason says only --snapshot-id restores it.
      expect(lent.nextLaunch(rig.id, node.id)).toMatchObject({ snapshotId: "snap-b", resumes: false,
        why: "has no resume token for this seat, and this seat has no pod: only a launch with --snapshot-id restores it, which doesn't follow a newer conversation or use the periodic carry" });
      expect(capture.captureSnapshot).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("a seat with no pod whose newer session holds the snapshot's own conversation is forecast by that snapshot", async () => {
    const { SnapshotCapture } = await import("../src/domain/snapshot-capture.js");
    const { CheckpointStore } = await import("../src/domain/checkpoint-store.js");
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db), events = new EventBus(db), snapshots = new SnapshotRepository(db);
      const capture = new SnapshotCapture({ db, rigRepo: repo, sessionRegistry: registry, eventBus: events, snapshotRepo: snapshots, checkpointStore: new CheckpointStore(db) });
      const rig = repo.createRig("same-conversation-fixture"), node = repo.addNode(rig.id, "worker", { runtime: "claude-code" });
      const first = registry.registerSession(node.id, "worker@same-conversation-fixture");
      registry.updateResumeToken(first.id, "claude_id", "conv-shared"); registry.updateStatus(first.id, "running");
      const snapshot = capture.captureSnapshot(rig.id, "auto-periodic");
      expect(snapshot.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "resolved", sessionId: first.id });
      registry.updateStatus(first.id, "exited");
      await new Promise((resolve) => setTimeout(resolve, 2)); // a later session id
      // A normal resume of the same conversation records a newer session row with the same native id.
      const second = registry.registerSession(node.id, "worker@same-conversation-fixture");
      registry.updateResumeToken(second.id, "claude_id", "conv-shared"); registry.updateStatus(second.id, "exited");
      expect(second.id > first.id).toBe(true);
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, snapshotRepo: snapshots, sessionRegistry: registry,
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) c.set(key as never, value as never);
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=worker@same-conversation-fixture&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      // Only --snapshot-id restores a seat with no pod, and it resumes the snapshot's own occupant: conv-shared, through the snapshot.
      expect(lent.nextLaunch(rig.id, node.id)).toEqual({ snapshotId: snapshot.id, resumes: true, via: "snapshot", conversation: "conv-shared" });
    } finally { db.close(); }
  });

  it.each(["current-recorded-id", "current-missing-id"])("the provider forecast and ps follow %s after a real empty-worker snapshot", async mode => {
    const { SnapshotCapture } = await import("../src/domain/snapshot-capture.js");
    const { CheckpointStore } = await import("../src/domain/checkpoint-store.js");
    const { getNodeInventory } = await import("../src/domain/node-inventory.js");
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db), events = new EventBus(db), snapshots = new SnapshotRepository(db);
      const capture = new SnapshotCapture({ db, rigRepo: repo, sessionRegistry: registry, eventBus: events, snapshotRepo: snapshots, checkpointStore: new CheckpointStore(db) });
      const rig = repo.createRig("forecast-current-fixture"), node = repo.addNode(rig.id, "worker", { runtime: "claude-code" });
      const lead = repo.addNode(rig.id, "lead", { runtime: "claude-code" });
      // Pod seats: a plain launch takes restore's path, which follows the current conversation (a seat with no pod: below).
      db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES ('pod-f', ?, 'dev', 'Dev')").run(rig.id);
      db.prepare("UPDATE nodes SET pod_id = 'pod-f' WHERE rig_id = ?").run(rig.id);
      const sibling = registry.registerSession(lead.id, "lead@forecast-current-fixture");
      registry.updateResumeToken(sibling.id, "claude_id", "sibling-conversation"); registry.updateStatus(sibling.id, "running");
      const snapshot = capture.captureSnapshot(rig.id, "auto-periodic");
      expect(snapshot.data.activeOccupantsByNode?.[node.id]).toEqual({ kind: "absent" });
      const current = registry.registerSession(node.id, "worker@forecast-current-fixture", "fresh");
      registry.updateStatus(current.id, "running");
      registry.updateStartupStatus(current.id, "ready"); // it ran: its start reached ready
      if (mode === "current-recorded-id") registry.updateResumeToken(current.id, "claude_id", "current-conversation");
      registry.updateStatus(current.id, "detached");
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, snapshotRepo: snapshots, sessionRegistry: registry,
          providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) c.set(key as never, value as never);
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=worker@forecast-current-fixture&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      const count = snapshots.listSnapshots(rig.id).length, forecast = lent.nextLaunch(rig.id, node.id);
      const inventory = getNodeInventory(db, rig.id).find(n => n.nodeId === node.id);
      expect(snapshots.listSnapshots(rig.id)).toHaveLength(count);
      if (mode === "current-recorded-id") {
        // A plain launch follows it; the snapshot predates it, so naming the snapshot wouldn't.
        expect(forecast).toMatchObject({snapshotId:snapshot.id,resumes:true,via:"current-conversation",conversation:"current-conversation"});
        expect(inventory?.lifecycleState).toBe("recoverable");
      } else {
        expect(forecast).toMatchObject({snapshotId:snapshot.id,resumes:false,why:expect.stringContaining("stops for a decision")});
        // The fresh-start step names the seat and the --reason `rig seat launch` requires, so it runs as written.
        expect((forecast as { why: string }).why).toMatch(/rig seat launch '[^']+@[^']+' --fresh --reason "<why>"/);
        expect(inventory?.lifecycleState).toBe("detached");
      }
      // The same seat with no pod: only --snapshot-id restores it, and this snapshot recorded it absent, so no launch resumes
      // its conversation and the switch's existing check says so (as 0.7.29 did), instead of printing a plain launch.
      db.prepare("UPDATE nodes SET pod_id = NULL WHERE rig_id = ?").run(rig.id);
      expect(lent.nextLaunch(rig.id, node.id)).toMatchObject({ snapshotId: snapshot.id, resumes: false,
        why: expect.stringContaining("this seat has no pod: only a launch with --snapshot-id restores it") });
    } finally { db.close(); }
  });

  it("switch business outcomes are 200 payloads, not transport errors (failed_safely = 200)", async () => {
    const res = await appWith(stubService).request("/api/provider/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "s1", toAccount: "cla-x", forceUnsafe: false }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe("failed_safely");
    // BR-1: a failed_safely outcome MUST carry fail-visible reasons (type-enforced + asserted).
    expect(Array.isArray(body.reasons)).toBe(true);
    expect(body.reasons.length).toBeGreaterThan(0);
  });

  it("rejects whitespace-only seat/toAccount at the edge (precheck query AND switch body) -> 400", async () => {
    const app = appWith(stubService);
    const pre = await app.request("/api/provider/precheck?seat=%20%20&toAccount=cdx-a");
    expect(pre.status).toBe(400);
    const sw = await app.request("/api/provider/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "  ", toAccount: "cdx-a", forceUnsafe: false }),
    });
    expect(sw.status).toBe(400);
  });

  it("switch validates seat/toAccount/forceUnsafe at the edge (400 on malformed)", async () => {
    const res = await appWith(stubService).request("/api/provider/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seat: "s1", forceUnsafe: "yes" }),
    });
    expect(res.status).toBe(400);
  });

  it("an UNWIRED service returns a loud 503 provider_service_unavailable (never a fabricated stub)", async () => {
    const res = await appWith(null).request("/api/provider/status");
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("provider_service_unavailable");
  });
});

describe("provider account reference routes (#3625)", () => {
  // Synthetic file contents, not a credential; no answer may carry them.
  const CONTENT = "synthetic-content-never-echoed";

  function refsApp(): { app: Hono; dir: string; done: () => void } {
    const db = createFullTestDb();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-ref-routes-"));
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("rigRepo" as never, new RigRepository(db));
      await next();
    });
    app.route("/api/provider", providerRoutes());
    return { app, dir, done: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
  }
  const post = (app: Hono, body: unknown) => app.request("/api/provider/account-refs", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("adds, lists and removes; a label with '@' and '.' goes through the path", async () => {
    const { app, dir, done } = refsApp();
    try {
      const token = path.join(dir, "token");
      fs.writeFileSync(token, CONTENT, { mode: 0o600 });
      const home = path.join(dir, "codex");
      fs.mkdirSync(path.join(home, "auth-profiles"), { recursive: true });
      fs.writeFileSync(path.join(home, "auth-profiles", "work.json"), CONTENT, { mode: 0o600 });

      const added = await post(app, { provider: "claude", label: "ops@team.1", tokenFile: token });
      expect(added.status).toBe(201);
      expect(await added.json()).toMatchObject({ ok: true, account: { provider: "claude", label: "ops@team.1", kind: "claude_token_file", file: token } });
      expect((await post(app, { provider: "codex", label: "work", codexHome: home, login: "work" })).status).toBe(201);

      const all = await (await app.request("/api/provider/account-refs")).json();
      expect(all.accounts.map((a: { provider: string; label: string }) => `${a.provider}/${a.label}`)).toEqual(["claude/ops@team.1", "codex/work"]);
      const codex = await (await app.request("/api/provider/account-refs?provider=codex")).json();
      expect(codex.accounts).toHaveLength(1);
      expect(JSON.stringify(all)).not.toContain(CONTENT);

      const removed = await app.request(`/api/provider/account-refs/claude/${encodeURIComponent("ops@team.1")}`, { method: "DELETE" });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toMatchObject({ ok: true, account: { label: "ops@team.1" } });
      expect((await app.request(`/api/provider/account-refs/claude/${encodeURIComponent("ops@team.1")}`, { method: "DELETE" })).status).toBe(404);
    } finally { done(); }
  });

  it("refuses a malformed request (400), an unusable reference (400) and a duplicate label (409), storing nothing", async () => {
    const { app, dir, done } = refsApp();
    try {
      const open = path.join(dir, "open");
      fs.writeFileSync(open, CONTENT, { mode: 0o644 });
      fs.chmodSync(open, 0o644);
      const ok = path.join(dir, "ok");
      fs.writeFileSync(ok, CONTENT, { mode: 0o600 });

      const malformed = await post(app, { provider: "claude", label: "a", tokenFile: ok, apiKeyFile: ok });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ ok: false, code: "invalid_reference" });
      expect((await app.request("/api/provider/account-refs", { method: "POST", body: "[]", headers: { "content-type": "application/json" } })).status).toBe(400);
      expect((await app.request("/api/provider/account-refs", { method: "POST", body: "{", headers: { "content-type": "application/json" } })).status).toBe(400);

      const unusable = await post(app, { provider: "claude", label: "open", apiKeyFile: open });
      expect(unusable.status).toBe(400);
      const refusal = await unusable.json();
      expect(refusal).toMatchObject({ ok: false, code: "reference_unusable" });
      expect(refusal.message).toContain("must be private (0600 or 0400)");
      expect(JSON.stringify(refusal)).not.toContain(CONTENT);

      expect((await post(app, { provider: "claude", label: "a", tokenFile: ok })).status).toBe(201);
      const duplicate = await post(app, { provider: "claude", label: "a", tokenFile: ok });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toMatchObject({ ok: false, code: "duplicate_label" });

      expect((await (await app.request("/api/provider/account-refs")).json()).accounts).toHaveLength(1);
      expect((await app.request("/api/provider/account-refs?provider=pi")).status).toBe(400);
      expect((await app.request("/api/provider/account-refs/pi/a", { method: "DELETE" })).status).toBe(400);
    } finally { done(); }
  });

  // #4583: only the classic Claude launch reads the tmux session's identity before its token step. A relaunch whose binding
  // carries a permission mode (a seat's own choice, or the auto posture) takes the managed launch, which stages the step
  // from the seat's recorded binding, so the switch has nothing to forecast for it and reads nothing.
  it.each([
    ["classic: no permission choice, the floor posture", null, "floor", true],
    ["managed: the seat chose auto", "auto", "floor", false],
    ["managed: the seat chose acceptEdits", "acceptEdits", "floor", false],
    ["managed: no choice, the auto posture", null, "auto", false],
  ] as const)("the token-step read before a relaunch follows its launch path (%s)", async (_case, mode, posture, classic) => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db), registry = new SessionRegistry(db);
      const rig = repo.createRig("fixture-rig");
      const node = repo.addNode(rig.id, "dev.a", { runtime: "claude-code" });
      const session = registry.registerSession(node.id, "dev-a@fixture-rig");
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: "dev-a@fixture-rig", tmuxPane: "%101" });
      if (mode) new NativePermissionStore(db).write(node.id, { runtime: "claude-code", mode }, "fixture", "managed launch");
      // The session has no OpenRig identity, so the classic launch would leave the token step out.
      const getSessionEnv = vi.fn(async () => undefined);
      const resolveRestorePosture = vi.fn(() => posture);
      let lent!: ClaudeSeatRelaunch;
      const app = new Hono();
      app.use("*", async (c, next) => {
        for (const [key, value] of Object.entries({ rigRepo: repo, tmuxAdapter: { getSessionEnv }, restoreOrchestrator: { launchSingleNode: vi.fn(), resolveRestorePosture },
          runtimeAdapters: {}, providerService: { ...stubService, precheck: async (_i: unknown, _r: unknown, claudeSeat: ClaudeSeatRelaunch) => { lent = claudeSeat; return { safe: true }; } } })) {
          c.set(key as never, value as never);
        }
        await next();
      });
      app.route("/api/provider", providerRoutes());
      await app.request("/api/provider/precheck?seat=dev-a@fixture-rig&toAccount=work&tokenFile=%2Ftokens%2Fwork");
      const read = await lent.tokenStepProblem!("dev-a@fixture-rig", node.id);
      expect(resolveRestorePosture).toHaveBeenCalledWith(node.id, rig.id);
      if (classic) {
        expect(read).toEqual({ problem: expect.stringContaining("the tmux session has no OpenRig identity") });
        expect(getSessionEnv).toHaveBeenCalled();
      } else {
        expect(read).toBeNull();
        expect(getSessionEnv).not.toHaveBeenCalled();
      }
    } finally { db.close(); }
  });

  it("is 503 when the daemon wires no database", async () => {
    const res = await appWith(stubService).request("/api/provider/account-refs");
    expect(res.status).toBe(503);
  });
});
