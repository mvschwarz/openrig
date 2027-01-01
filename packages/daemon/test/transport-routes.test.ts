import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { resumeMetadataSchema } from "../src/db/migrations/006_resume_metadata.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { discoverySchema } from "../src/db/migrations/012_discovery.js";
import { discoveryFkFix } from "../src/db/migrations/013_discovery_fk_fix.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { externalCliAttachmentSchema } from "../src/db/migrations/019_external_cli_attachment.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { setSelfHostId, getSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { transportRoutes } from "../src/routes/transport.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { ActivityGrantStore } from "../src/domain/activity-grants.js";
import { RunnerChannel } from "../src/domain/runner-channel.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number) => Promise<string | null>;
  getPaneCommand: (paneId: string) => Promise<string | null>;
}>): TmuxAdapter {
  return {
    hasSession: overrides?.hasSession ?? (async () => true),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (async () => true))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    sendText: overrides?.sendText ?? (async () => ({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? (async () => ({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (async () => "idle\n❯ "),
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [],
    startPipePane: async () => ({ ok: true as const }),
    stopPipePane: async () => ({ ok: true as const }),
    getPanePid: async () => null,
    getPaneCommand: overrides?.getPaneCommand ?? (async () => null),
  } as unknown as TmuxAdapter;
}

function createApp(deps: { sessionTransport: SessionTransport; outboxHandler?: OutboxHandler; db?: Database.Database }): Hono {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sessionTransport" as never, deps.sessionTransport);
    if (deps.db) c.set("db" as never, deps.db);
    if (deps.outboxHandler) c.set("outboxHandler" as never, deps.outboxHandler);
    await next();
  });
  app.route("/api/transport", transportRoutes());
  return app;
}

describe("transport routes", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
  });

  afterEach(() => {
    db.close();
  });

  it.each(["claude-code", "codex", "cursor", "hermes", "openclaw", "openclaw-gateway", "pi-tui", "terminal", "stub", "agy"])(
    "%s stays typed by default and cannot acquire native operations without an actual capable run", async runtime => {
      // The curated transport fixture excludes native outbox migrations; exercise the production schema here.
      db.close(); db = createAllMigrationsTestDb();
      rigRepo = new RigRepository(db); sessionRegistry = new SessionRegistry(db);
      const rig = rigRepo.createRig("matrix"), node = rigRepo.addNode(rig.id, "worker", { runtime });
      sessionRegistry.registerSession(node.id, "worker@matrix");
      const grants = new ActivityGrantStore(db), outbox = new OutboxHandler(db), channel = new RunnerChannel(grants, outbox);
      const effects: string[] = [];
      const tmux = mockTmux({ sendText: async (_target, text) => { effects.push(text); return { ok: true }; },
        sendKeys: async () => { effects.push("keys"); return { ok: true }; } });
      tmux.deliveryGuard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
      const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, runnerChannel: channel });
      expect(db.prepare("SELECT input_route FROM nodes WHERE id=?").get(node.id)).toEqual({ input_route: "typed" });
      expect(grants.activeForNode(node.id)).toBeNull();
      for (const kind of ["input", "wake", "cancel"] as const) expect(channel.capable(node.id, kind)).toBe(false);
      for (const kind of ["input", "wake"] as const) expect(() => channel.admit(node.id, { outboxId: kind, senderSession: "sender", destinationSession: "worker@matrix",
        body: "never offered", kind, inputRoute: "native", payload: kind === "wake" ? { question: "never offered" } : { text: "never offered" } })).toThrow(/capable/);
      expect(outbox.runnerReceipts(node.id, "invented-run")).toEqual([]);
      expect(() => channel.cancel(node.id, { requestId: "cancel-refusal", sender: "sender", destination: "worker@matrix",
        target: { runId: "absent-hosted-run", nativeTurnId: "absent-invocation" } }))
        .toThrow(expect.objectContaining({ code: "runner_unavailable", status: 409 }));
      expect(outbox.runnerReceipt("cancel-refusal")).toBeNull();
      db.prepare("UPDATE nodes SET input_route='native' WHERE id=?").run(node.id);
      const result = await transport.send("worker@matrix", "never typed", { deliveryId: "native-refusal", actorSession: "sender" });
      expect(result.ok).toBe(false);
      expect(outbox.runnerReceipt("native-refusal")).toBeNull();
      expect(effects).toEqual([]);
      // This unavailable-run test creates no host-pane/PID grant or fake native consumer for a raw TUI.
      expect(db.prepare("SELECT COUNT(*) AS n FROM activity_grants WHERE node_id=?").get(node.id)).toEqual({ n: 0 });
    });

  function seedRig() {
    const rig = rigRepo.createRig("my-rig");
    const node1 = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const sess1 = sessionRegistry.registerSession(node1.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(sess1.id, "running");
    sessionRegistry.updateBinding(node1.id, { tmuxSession: "dev-impl@my-rig" });

    const node2 = rigRepo.addNode(rig.id, "dev.qa", { role: "worker", runtime: "codex" });
    const sess2 = sessionRegistry.registerSession(node2.id, "dev-qa@my-rig");
    sessionRegistry.updateStatus(sess2.id, "running");
    sessionRegistry.updateBinding(node2.id, { tmuxSession: "dev-qa@my-rig" });
    return { rig, node1, node2 };
  }

  function seedExternalCliRig() {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, "orch1.lead", { role: "orchestrator", runtime: "claude-code" });
    const session = sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");
    sessionRegistry.updateBinding(node.id, {
      attachmentType: "external_cli",
      externalSessionName: "orch1-lead@rigged-buildout",
    });
    return { rig, node, session };
  }

  it("POST /send with valid session returns 200 with SendResult", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.sessionName).toBe("dev-impl@my-rig");
  });

  // ── A3 (P22) — auto-record dispatched sends into the sender-side outbox, so a DERIVED send cannot
  //    accept-and-drop at the audit layer (the specimen-5 window: no outbox row, attribution survived
  //    only via provider JSONL). Strictly DOWNSTREAM of the certified header-derivation (uses the
  //    already-derived actor, never re-derives). ──
  function outboxRows(): Array<Record<string, unknown>> {
    return db.prepare("SELECT * FROM outbox_entries ORDER BY rowid").all() as Array<Record<string, unknown>>;
  }
  function sendApp(withDb = false) {
    // createFullTestDb excludes 027 (outbox is not on the shared core edge — P24); migrate it inline,
    // plus the 067 identity_provenance column (outbox part), so the auto-record can stamp the era.
    migrate(db, [outboxEntriesSchema]);
    const hasProv = (db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>)
      .some((c) => c.name === "identity_provenance");
    if (!hasProv) db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux() });
    return createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db), ...(withDb ? { db } : {}) });
  }
  /** An active network binding for dev-impl@my-rig on `network`: this machine is on that network. */
  function onNetwork(network: string) {
    const node = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, state, created_at, updated_at, network_id)
      VALUES ('netb-19', ?, 'dev-impl@my-rig', 'https://hub.example/mcp', 'dev-impl@my-rig@host-self-19', 'active', ?, ?, ?)`).run(node, at, at, network);
  }

  it("A3 — a DERIVED send auto-records exactly ONE outbox row (sender=derived actor, provenance=transport:v1)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1); // exactly one, not zero, not two
    expect(rows[0]!["sender_session"]).toBe("orch@my-rig"); // the DERIVED actor, never a body claim
    expect(rows[0]!["destination_session"]).toBe("dev-impl@my-rig");
    expect(rows[0]!["body"]).toBe("hello");
    expect(rows[0]!["identity_provenance"]).toBe("transport:v1"); // era-stamp from the run, not hardcoded-lying
  });

  // #1813: a single send that landed left its audit row pending for ever, while broadcast marks each recipient's row. The
  // case is review-r2's.
  it("A3 — a DERIVED send that landed marks its outbox row delivered, as broadcast's rows are", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["delivery_state"]).toBe("delivered");
    expect(rows[0]!["delivered_at"]).toEqual(expect.any(String));
  });

  it("an urgent send names who marked it, from the sender's identity, never the body; a send to the sender's own seat says so", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "the build is red", urgent: true, actorSession: "someone-else@my-rig" }),
    });
    expect(await res.json()).toMatchObject({ ok: true, urgent: { by: "orch@my-rig" } });
    const self = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "dev-impl@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "note to self" }),
    });
    const selfBody = await self.json() as Record<string, unknown>;
    expect(selfBody).toMatchObject({ fromDestinationSeat: true });
    expect(selfBody.urgent).toBeUndefined();
  });

  it("A3 — a cross-host send records the ORIGIN triple (the derived header), never the relay's seat", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@origin-host" }, // 3-part origin (A2/A4 carry)
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "coordinate" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["sender_session"]).toBe("orch@rig-a@origin-host"); // ORIGIN triple, not the relay
  });

  it("#131 — a send stamped with THIS daemon's own host id records the bare local sender", async () => {
    seedRig();
    const prior = getSelfHostId();
    setSelfHostId("host-self-131");
    try {
      const res = await sendApp().request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig@host-self-131" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "loaded probe fell back" }),
      });
      expect(res.status).toBe(200);
      expect(outboxRows()[0]!["sender_session"]).toBe("orch@my-rig");
    } finally { setSelfHostId(prior); }
  });

  // A seat at this machine's own location is this machine's. A sender that hasn't learned this
  // machine's id sends the address whole (rig send --host). Red before: "No local rig my-rig@host-self-19", recorded, not
  // delivered. Another location keeps today's outcome.
  it("#19 — a send to a seat at THIS daemon's own location, with or without its network, is delivered here; another location or network isn't", async () => {
    seedRig();
    const prior = getSelfHostId();
    setSelfHostId("host-self-19");
    try {
      const app = sendApp(true);
      onNetwork("net-19");
      const send = (session: string) => app.request("/api/transport/send", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
        body: JSON.stringify({ session, text: "from a machine that hasn't learned this one's id" }) });
      expect((await send("dev-impl@my-rig@host-self-19")).status).toBe(200);
      // With this machine's network after it, the same seat.
      expect((await send("dev-impl@my-rig@host-self-19@net-19")).status).toBe(200);
      expect(outboxRows()).toEqual([expect.objectContaining({ destination_session: "dev-impl@my-rig", delivery_state: "delivered" }),
        expect.objectContaining({ destination_session: "dev-impl@my-rig", delivery_state: "delivered" })]);
      // Another location, or a network this machine isn't on, keeps today's outcome.
      for (const session of ["dev-impl@my-rig@host-other", "dev-impl@my-rig@host-self-19@net-other", "dev-impl@my-rig@host-other@net-19"]) {
        const elsewhere = await (await send(session)).json() as { sent?: boolean };
        expect(elsewhere.sent).not.toBe(true);
      }
      expect(outboxRows().filter((r) => r["delivery_state"] === "delivered")).toHaveLength(2);
    } finally { setSelfHostId(prior); }
  });

  it("#19 — a capture of a seat at THIS daemon's own location, with or without its network, reads it here; another location or network isn't found", async () => {
    seedRig();
    const prior = getSelfHostId();
    setSelfHostId("host-self-19");
    try {
      const transport = new SessionTransport({ db, rigRepo, sessionRegistry,
        tmuxAdapter: mockTmux({ hasSession: async (name: string) => name === "dev-impl@my-rig" }) });
      const app = createApp({ sessionTransport: transport, db });
      onNetwork("net-19");
      const capture = (session: string) => app.request("/api/transport/capture", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session }) });
      // Red before: 404, "Session 'dev-impl@my-rig@host-self-19' not found".
      expect((await capture("dev-impl@my-rig@host-self-19")).status).toBe(200);
      expect((await capture("dev-impl@my-rig@host-self-19@net-19")).status).toBe(200);
      expect((await capture("dev-impl@my-rig@host-other")).status).toBe(404);
      expect((await capture("dev-impl@my-rig@host-self-19@net-other")).status).toBe(404);
    } finally { setSelfHostId(prior); }
  });

  // A broadcast's named seats are read as a send reads its seat, and as that seat's status reads it (a relay's typing_off check
  // asks the status). Red before: the four-part form found no seat, and the three-part form reached the other seat below,
  // whose attached tmux session keeps that name.
  it("#19 — a broadcast naming a seat at THIS daemon's own location reaches it here, even when another seat's tmux session keeps that name", async () => {
    const { rig } = seedRig();
    const other = rigRepo.addNode(rig.id, "aux.worker", { role: "worker", runtime: "terminal" });
    sessionRegistry.registerClaimedSession(other.id, "dev-impl@my-rig@host-self-19");
    sessionRegistry.updateBinding(other.id, { attachmentType: "tmux", tmuxSession: "dev-impl@my-rig@host-self-19", tmuxPane: "%9" });
    const prior = getSelfHostId();
    setSelfHostId("host-self-19");
    try {
      const app = sendApp(true);
      onNetwork("net-19");
      const broadcast = (sessions: string[]) => app.request("/api/transport/broadcast", { method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
        body: JSON.stringify({ sessions, text: "named at this location" }) });
      expect((await broadcast(["dev-impl@my-rig@host-self-19"])).status).toBe(200);
      expect((await broadcast(["dev-qa@my-rig@host-self-19@net-19"])).status).toBe(200);
      expect(outboxRows().map((r) => [r["destination_session"], r["delivery_state"]]))
        .toEqual([["dev-impl@my-rig", "delivered"], ["dev-qa@my-rig", "delivered"]]);
      // Another location keeps today's outcome: no seat is found and nothing is sent.
      expect(await (await broadcast(["dev-impl@my-rig@host-other"])).json()).toMatchObject({ sent: 0 });
      expect(outboxRows()).toHaveLength(2);
    } finally { setSelfHostId(prior); }
  });

  // Was: "a REFUSED send writes NO outbox row". The refusal class is RULED DELETED
  // (PM (A), 2026-08-11) — a disagreeing body claim is superseded, not refused — so
  // the send now DELIVERS and the row records the wire identity. What this pin is
  // for is unchanged: the body claim must never reach the ledger.
  it("A3 — a send whose body actor differs is DELIVERED, and the outbox row carries the HEADER identity", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["sender_session"]).toBe("orch@my-rig");
    expect(rows[0]!["sender_session"]).not.toContain("mallory");
  });

  // 5.1 RELEASE BLOCKER (L5 leg A3, reproduced at route level): 51-09 appended the
  // origin host to the transport identity, so the header carries a TRIPLE while the
  // body still carries the PAIR. Those values do NOT disagree — the triple is the
  // same actor with its origin added — but a literal string comparison read it as a
  // mismatch and 409'd the first real cross-host send at the SAME SHA.
  it("L5 A3 — header TRIPLE + body PAIR delivers, and records the WIRE identity (not the body claim)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch-main@rig-a@host-a16b0df1" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "cross-host probe", actorSession: "orch-main@rig-a" }),
    });
    expect(res.status).toBe(200); // was 409 identity_mismatch — the release blocker
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    // provenance unchanged: the WIRE decides the actor and the body never does. If the
    // body PAIR leaked into the recorded sender, deleting the guard would be wrong.
    expect(rows[0]!["sender_session"]).toBe("orch-main@rig-a@host-a16b0df1");
    expect(rows[0]!["sender_session"]).not.toBe("orch-main@rig-a");
  });

  it("L5 A3 — a body claim naming a DIFFERENT actor is SUPERSEDED, never trusted, and never refuses", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!["sender_session"]).toBe("orch@my-rig"); // wire wins
    expect(rows[0]!["sender_session"]).not.toContain("mallory"); // body DISCARDED, not recorded
  });

  it("A3 — a header-LESS send (no derived actor) auto-records NO row (nothing to attribute; no fabricated sender)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // no X-OpenRig-Session
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi" }),
    });
    expect(res.status).toBe(200); // delivers (non-interactive send tolerates a null actor)
    expect(outboxRows()).toHaveLength(0); // but no derived sender ⇒ no auto-record, never a null-sender row
  });

  // ── A3b (P22 follow-on, planner-ruled IN scope) — the /broadcast fan-out auto-records N rows, ONE per
  //    RESOLVED recipient (the schema's typed+indexed destination_session + per-row delivery_state is a
  //    per-recipient design; a TargetSpec would poison the typed column). Same downstream-of-derivation
  //    shape as /send. ──
  it("broadcast records an unconfirmed submission after paste as indeterminate", async () => {
    seedRig();
    migrate(db, [outboxEntriesSchema]);
    db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux({
      sendKeys: async () => ({ ok: false as const, code: "session_not_found", message: "Enter result lost" }),
    }) });
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "team update" }),
    });
    const body = await res.json();
    expect(body.results[0]).toMatchObject({ ok: false, inputPhase: "written" });
    expect(outboxRows().map(row => row["delivery_state"])).toEqual(["indeterminate"]);
  });
  it("broadcast distinguishes a lost text-write result from another recipient's successful send", async () => {
    seedRig();
    migrate(db, [outboxEntriesSchema]);
    db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux({
      sendText: async target => target.includes("dev-qa")
        ? { ok: false as const, code: "session_not_found", message: "paste result lost" }
        : { ok: true as const },
    }) });
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    const body = await res.json();
    expect(body.results.find((result: { sessionName: string }) => result.sessionName === "dev-qa@my-rig"))
      .toMatchObject({ ok: false, inputPhase: "attempted" });
    expect(Object.fromEntries(outboxRows().map(row => [row["destination_session"], row["delivery_state"]])))
      .toEqual({ "dev-impl@my-rig": "delivered", "dev-qa@my-rig": "indeterminate" });
  });
  it("A3b — a broadcast auto-records N rows, one per RESOLVED recipient (sender=derived, provenance=transport:v1, destination=each session, never the TargetSpec)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(2); // one per resolved recipient, NOT one broadcast row
    expect(rows.map((r) => r["destination_session"]).sort()).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    for (const r of rows) {
      expect(r["sender_session"]).toBe("orch@my-rig"); // the DERIVED actor, per row
      expect(r["identity_provenance"]).toBe("transport:v1");
      expect(String(r["destination_session"])).not.toContain("rig:"); // a resolved session, never the TargetSpec
      expect(r["delivery_state"]).toBe("delivered"); // all landed (mockTmux) ⇒ per-row state
    }
  });

  it("A3b — a PARTIAL fan-out records per-row delivery_state (delivered vs failed) — the truth one row could not express", async () => {
    seedRig();
    const transport = new SessionTransport({
      db, rigRepo, sessionRegistry,
      // dev-qa's pane is missing ⇒ its send fails; dev-impl lands. A partial fan-out.
      tmuxAdapter: mockTmux({ hasSession: async (name: string) => name !== "dev-qa@my-rig" }),
    });
    migrate(db, [outboxEntriesSchema]);
    if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).some((c) => c.name === "identity_provenance")) {
      db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    }
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    expect(res.status).toBe(200);
    const byDest = Object.fromEntries(outboxRows().map((r) => [r["destination_session"], r["delivery_state"]]));
    expect(byDest["dev-impl@my-rig"]).toBe("delivered");
    expect(byDest["dev-qa@my-rig"]).toBe("failed"); // per-recipient truth, not a lossy aggregate
  });

  // Same conversion on the fan-out path (the second deleted guard, transport.ts:223).
  it("A3b — a broadcast whose body actor differs is DELIVERED, and every row carries the HEADER identity", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row["sender_session"]).toBe("orch@my-rig");
      expect(row["sender_session"]).not.toContain("mallory");
    }
  });

  it("a header-LESS broadcast carries the delivered-unsigned notice only when something was sent", async () => {
    seedRig();
    const post = (body: Record<string, unknown>) => sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // no X-OpenRig-Session
      body: JSON.stringify(body),
    });
    const missed = (await (await post({ rig: "no-such-rig", text: "hi" })).json()) as { sent: number; warning?: string };
    expect(missed.sent).toBe(0);
    expect(missed.warning).toBeUndefined();
    const sent = (await (await post({ rig: "my-rig", text: "hi" })).json()) as { sent: number; warning?: string };
    expect(sent.sent).toBeGreaterThan(0);
    expect(sent.warning).toContain("Delivered without sender identity");
  });

  it.each([
    [{ total: 2, sent: 0, retained: 2, failed: 0, results: [] }, "Held for delivery without sender identity"],
    [{ total: 2, sent: 1, retained: 1, failed: 0, results: [] }, "Delivered without sender identity"],
  ])("a header-LESS broadcast still advises signing when recipients retain the text (%#)", async (result, notice) => {
    const app = createApp({ sessionTransport: { broadcast: async () => result } as unknown as SessionTransport });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // no X-OpenRig-Session
      body: JSON.stringify({ rig: "my-rig", text: "hi" }),
    });
    const body = (await res.json()) as { warning?: string };
    expect(body.warning).toContain(notice);
    expect(body.warning).toContain("Follow up and sign it");
  });

  it("A3b — a header-LESS broadcast auto-records NO rows (no derived sender to attribute)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "hi" }),
    });
    expect(res.status).toBe(200);
    expect(outboxRows()).toHaveLength(0);
  });

  // OPR.99.0.6.3 — the additive outcome field auto-surfaces through the
  // c.json(result) passthrough; failure HTTP mapping unchanged.
  it("POST /send with verify surfaces the outcome field in the JSON response (passthrough)", async () => {
    seedRig();
    // Pre-existing pane content means the post-capture cannot re-confirm:
    // the redraw-race middle outcome.
    const tmux = {
      ...mockTmux(),
      capturePaneContent: async () => "idle\nhello\n❯ ",
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", verify: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.verified).toBe(false);
    expect(body.outcome).toBe("rendered-unconfirmed");
  });

  it("POST /send verify failure stays HTTP-error-distinct from the middle outcome (discriminator)", async () => {
    seedRig();
    const tmux = {
      ...mockTmux(),
      sendKeys: async () => ({ ok: false as const, code: "session_not_found", message: "session died" }),
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", verify: true }),
    });
    // submit_failed maps to 502 (unchanged); the middle outcome above is 200.
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("submit_failed");
    expect(body.outcome).toBe("failed");
  });

  it.each(["different body", "different long tail", "wrapped full", "wrapped wrong tail", "suffix same line", "suffix next line", "agent reply", "plain assistant output", "thinking before framed composer", "quoted reply", "unsent input", "submitted transcript"])(
    "POST /send verifies submitted message identity: %s",
    async (mode) => {
      seedRig();
      const text = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\nPlease check this task.";
      const message = ["different long tail", "wrapped full", "wrapped wrong tail"].includes(mode) ? text.replace("Please check this task.",
        "A shared opening longer than forty characters belongs to both messages. Requested tail.") : text;
      const rendered = "❯ " + message.split("\n").join("\n  ");
      const wrapped = rendered.replace("belongs to both", "belongs to\n  both");
      const expectedVerified = ["submitted transcript", "wrapped full", "agent reply", "plain assistant output", "thinking before framed composer"].includes(mode);
      let submitted = false;
      const tmux = mockTmux({
        sendKeys: async () => { submitted = true; return { ok: true }; },
        capturePaneContent: async () => !submitted ? "idle\n❯ "
          : mode === "unsent input"
            ? "────────────────────\n" + rendered + "\n────────────────────\n? for shortcuts"
            : mode === "thinking before framed composer"
              ? rendered + "\n\n✻ Thinking… (esc to interrupt)\n\n────────────────────\n❯ \n────────────────────\n? for shortcuts"
            : (mode === "different body" ? rendered.replace("this task", "a different task")
              : mode === "different long tail" ? rendered.replace("Requested tail.", "Other tail.")
              : mode === "wrapped wrong tail" ? wrapped.replace("Requested tail.", "Other tail.")
              : mode === "wrapped full" ? wrapped
              : mode === "suffix same line" ? rendered + " Extra body."
              : mode === "suffix next line" ? rendered + "\n  Extra body."
              : mode === "agent reply" ? rendered + "\n⏺ Agent reply"
              : mode === "plain assistant output" ? rendered.replace(/^❯/, "›") + "\nAssistant output without a role glyph"
              : mode === "quoted reply" ? rendered + "\n  ⏺ extra quoted body" : rendered) + "\n❯ ",
      });
      const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, sleep: async () => undefined });
      const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: message, verify: true }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, verified: expectedVerified,
        outcome: expectedVerified ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it("POST /send to a mid-work pane returns 200 and DELIVERS with a non-blocking advisory (OPR.0.4.3.28 fast-follow — mid_work downgraded)", async () => {
    seedRig();
    const tmux = {
      ...mockTmux(),
      capturePaneContent: async () => "Working on task...\n⠋ Processing\nesc to interrupt",
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.warning).toContain("mid-task");
  });

  // OPR.0.4.1.10 — prompt/permission guard surfaces through the route as 409 target_needs_input.
  it("POST /send to an interactive prompt returns 409 target_needs_input (default, no override)", async () => {
    seedRig();
    const tmux = { ...mockTmux(), capturePaneContent: async () => "❯ 1. Authorize\n  2. Hold" } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "stand down" }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("target_needs_input");
  });

  // #5108: a plain send refused at an approval prompt, with nothing typed, is kept as one queue row to the same seat.
  describe("a refused plain send is kept as a queue row", () => {
    const promptTmux = (sendText: TmuxAdapter["sendText"]) =>
      ({ ...mockTmux({ sendText }), capturePaneContent: async () => "❯ 1. Authorize\n  2. Hold" } as unknown as TmuxAdapter);
    // The approval-prompt refusal the transport gives an ordinary send: nothing typed.
    const promptRefusal = (extra: Record<string, unknown> = {}) => ({ ok: false, sessionName: "dev-impl@my-rig", reason: "target_needs_input",
      sent: false, inputPhase: "not_reached", activity: { state: "needs_input", reason: "permission_prompt" },
      error: "Refused: 'dev-impl@my-rig' is at an interactive prompt (permission_prompt). No text was sent.", ...extra });
    let seeded = false;
    beforeEach(() => { seeded = false; });
    function keptApp(opts: { result?: Record<string, unknown>; create?: (input: Record<string, unknown>) => Promise<unknown>; queue?: boolean;
      wakeNotRetained?: boolean } = {}) {
      if (!seeded) { seedRig(); seeded = true; }
      const created: Array<Record<string, unknown>> = [];
      const typed: string[] = [];
      const queueRepo = { create: opts.create ?? (async (input: Record<string, unknown>) => { created.push(input); return { qitemId: "qitem-kept-1" }; }),
        wakeNotRetained: () => opts.wakeNotRetained === true };
      const sessionTransport = new SessionTransport({ db, rigRepo, sessionRegistry,
        tmuxAdapter: promptTmux(async (_target, text) => { typed.push(text); return { ok: true as const }; }) });
      if (opts.result) vi.spyOn(sessionTransport, "send").mockResolvedValue(opts.result as never);
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("sessionTransport" as never, sessionTransport);
        if (opts.queue !== false) c.set("queueRepo" as never, queueRepo);
        await next();
      });
      app.route("/api/transport", transportRoutes());
      const send = (extra: Record<string, unknown> = {}, sender: string | null = "orch@my-rig") => app.request("/api/transport/send", {
        method: "POST", headers: { "Content-Type": "application/json", ...(sender ? { "X-OpenRig-Session": sender } : {}) },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "one-way notice", ...extra }) });
      return { created, typed, send };
    }
    // The same request's answer where nothing can be kept: the refusal that must come back unchanged.
    async function refusalWithoutQueue(result: Record<string, unknown> | undefined, extra: Record<string, unknown>, sender: string | null) {
      const res = await keptApp({ result, queue: false }).send(extra, sender);
      return { status: res.status, body: await res.json() };
    }

    it("keeps the message once, for the same seat and source, and says so; nothing is typed or answers the prompt", async () => {
      const { created, typed, send } = keptApp();
      const res = await send();
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, outcome: "queued", sent: false, verified: false, qitemId: "qitem-kept-1", reason: "target_needs_input" });
      expect(body.warning).toMatch(/^Refused: 'dev-impl@my-rig' is at an interactive prompt \(/);
      expect(body.warning).toContain("Nothing answered the prompt. The message is kept as queue row qitem-kept-1, which the queue delivers at the seat's next turn.");
      expect(body.wakeNotRetained).toBeUndefined();
      expect(created).toHaveLength(1);
      expect(created[0]).toMatchObject({ sourceSession: "orch@my-rig", destinationSession: "dev-impl@my-rig", body: expect.stringContaining("one-way notice") });
      expect(typed).toEqual([]);
    });

    const EXPECTED = { nodeId: "node-1", sessionName: "dev-impl@my-rig", runtime: "claude-code", nativeId: "conv-1" };
    it.each<[string, Record<string, unknown> | undefined, Record<string, unknown>, string | null]>([
      ["a send with no known sender", undefined, {}, null],
      ["a wait for idle", undefined, { waitForIdleMs: 50 }, "orch@my-rig"],
      ["a draft under transport.draft_delivery refuse", promptRefusal({ activity: { state: "needs_input", reason: "prompt_draft" } }), {}, "orch@my-rig"],
      ["an expected agent", promptRefusal(), { expectedIdentity: EXPECTED }, "orch@my-rig"],
      ["an expected activity", promptRefusal(), { expectedIdentity: EXPECTED, expectedActivity: { eventSeq: 1, occupantGeneration: "g-1" } }, "orch@my-rig"],
      ["deliver now or not at all", promptRefusal(), { expectedIdentity: EXPECTED, deliverNowOrNotAtAll: true }, "orch@my-rig"],
      ["deliver now or not at all, alone", promptRefusal(), { deliverNowOrNotAtAll: true }, "orch@my-rig"],
      ["force", promptRefusal(), { force: true }, "orch@my-rig"],
      ["--dangerously-interact", promptRefusal(), { dangerouslyInteract: true, reason: "operator drives the prompt" }, "orch@my-rig"],
      ["--type-without-checking", promptRefusal(), { dangerouslyInteract: true, typeWithoutChecking: true, reason: "operator drives the prompt" }, "orch@my-rig"],
      ["Enter alone", promptRefusal(), { submitOnly: true, expectedStagedText: "staged" }, "orch@my-rig"],
      ["a delivery id", promptRefusal(), { deliveryId: "delivery-1" }, "orch@my-rig"],
      ["--raw keystrokes", promptRefusal(), { raw: true }, "orch@my-rig"],
    ])("keeps the refusal, and keeps nothing, for %s", async (_name, result, extra, sender) => {
      const { created, send } = keptApp({ result });
      const res = await send(extra, sender);
      const body = await res.json();
      const original = await refusalWithoutQueue(result, extra, sender);
      expect(res.status).toBe(original.status);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(body.reason).toBe(original.body.reason);
      expect(body.outcome).not.toBe("queued");
      expect(created).toEqual([]);
    });

    // Anything that may already have been typed, or already has its own record, is never sent again another way.
    it.each<[string, Record<string, unknown>]>([
      ["input was attempted", promptRefusal({ inputPhase: "attempted", sent: undefined })],
      ["input was written", promptRefusal({ inputPhase: "written", sent: true })],
      ["the send already has outbox rows", promptRefusal({ outboxIds: ["outbox-1"] })],
      ["OpenRig's own earlier message is still staged, not a prompt", promptRefusal({ activity: undefined })],
    ])("keeps nothing when %s, so it can't arrive twice", async (_name, result) => {
      const { created, send } = keptApp({ result });
      const res = await send();
      expect(res.status).toBe(409);
      expect((await res.json()).outcome).not.toBe("queued");
      expect(created).toEqual([]);
    });

    it("keeps an urgent send as an urgent queue row", async () => {
      const { created, send } = keptApp();
      expect((await send({ urgent: true })).status).toBe(200);
      expect(created[0]).toMatchObject({ priority: "urgent" });
    });

    it("says the row was saved but the seat wasn't told when its wake couldn't be kept, not that it comes at the next turn", async () => {
      const { created, send } = keptApp({ result: promptRefusal(), wakeNotRetained: true });
      const res = await send();
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(created).toHaveLength(1);
      expect(body).toMatchObject({ outcome: "queued", qitemId: "qitem-kept-1", wakeNotRetained: true });
      expect(body.warning).toContain("Refused: 'dev-impl@my-rig' is at an interactive prompt (permission_prompt). No text was sent.");
      expect(body.warning).toContain("kept as queue row qitem-kept-1, but the seat wasn't told");
      expect(body.warning).not.toContain("next turn");
    });

    it("returns the original refusal, never 'kept', when the queue row can't be written", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { send } = keptApp({ create: async () => { throw new Error("queue storage unavailable"); } });
      const res = await send();
      const body = await res.json();
      expect(res.status).toBe(409);
      expect(body).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
      expect(body.outcome).not.toBe("queued");
      expect(body.qitemId).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("queue storage unavailable"));
      warn.mockRestore();
    });
  });

  it("POST /send to a Claude seat whose recorded pane is gone returns 409 and names the repair, not a 500", async () => {
    const { node1 } = seedRig();
    sessionRegistry.updateBinding(node1.id, { tmuxSession: "dev-impl@my-rig", tmuxPane: "%1" });
    const sendText = vi.fn(async () => ({ ok: true as const }));
    // The seat was resumed by hand in its session, so the session's only pane is a new one.
    const tmux = { ...mockTmux({ sendText }), listPanes: async () => [{ id: "%7" }] } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "status?" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, sent: false, reason: "target_runtime_conflict" });
    expect(body.error).toContain("The session does not have the expected bound pane. No text was sent.");
    expect(body.error).toContain("rig reconcile-session dev-impl@my-rig");
    expect(sendText).not.toHaveBeenCalled();
  });

  // OPR.0.4.1.10 — the route rejects contradictory / unauditable override requests before transport.
  it("POST /send rejects --dangerously-interact + --wait-for-idle with 400", async () => {
    seedRig();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux() });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", dangerouslyInteract: true, reason: "y", waitForIdleMs: 1000 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe("invalid_dangerously_interact");
  });

  it("POST /send rejects --dangerously-interact without a reason with 400", async () => {
    seedRig();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux() });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", dangerouslyInteract: true }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe("dangerously_interact_requires_reason");
  });

  it("POST /send with waitForIdleMs waits for idle and returns activity evidence", async () => {
    seedRig();
    let captureCount = 0;
    const sendTextSpy = vi.fn(async () => ({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: async () => {
        captureCount++;
        return captureCount === 1
          ? "Working on task...\n⠋ Processing\nesc to interrupt"
          : "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig";
      },
      sendText: sendTextSpy,
    });
    const transport = new SessionTransport({
      db,
      rigRepo,
      sessionRegistry,
      tmuxAdapter: tmux,
      sleep: async () => undefined,
      waitForIdlePollMs: 1,
    });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", waitForIdleMs: 50 }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.sent).toBe(true);
    expect(body.attempts).toBe(2);
    expect(body.activity.state).toBe("idle");
    // The route passes the caller's cancellation check, run by the adapter just before the paste.
    expect(sendTextSpy).toHaveBeenCalledWith("dev-impl@my-rig", "hello", expect.any(Function));
  });

  it("POST /send rejects force with waitForIdleMs before sending", async () => {
    seedRig();
    const sendTextSpy = vi.fn(async () => ({ ok: true as const }));
    const transport = new SessionTransport({
      db,
      rigRepo,
      sessionRegistry,
      tmuxAdapter: mockTmux({ sendText: sendTextSpy }),
    });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", force: true, waitForIdleMs: 50 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.reason).toBe("invalid_wait_for_idle");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it.each([0, 5])("POST /send maps wait timeout to 409 without sending text (capture cost %ims)", async (captureCostMs) => {
    seedRig();
    // Test expiry after a completed busy observation, independently of runner speed.
    // Match the one-millisecond domain tests: advance the deadline and race timer only at the poll.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sendTextSpy = vi.fn(async () => ({ ok: true as const }));
      const tmux = mockTmux({
        capturePaneContent: async () => {
          const end = performance.now() + captureCostMs;
          while (performance.now() < end) { /* controlled classification CPU cost */ }
          return "Working on task...\n⠋ Processing\nesc to interrupt";
        },
        sendText: sendTextSpy,
      });
      const sleep = vi.fn(async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); });
      const transport = new SessionTransport({
        db,
        rigRepo,
        sessionRegistry,
        tmuxAdapter: tmux,
        sleep,
        waitForIdlePollMs: 1,
        monotonicNow: () => Date.now(),
      });
      const app = createApp({ sessionTransport: transport });

      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", waitForIdleMs: 1 }),
      });
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.reason).toBe("wait_for_idle_timeout");
      expect(body.sent).toBe(false);
      expect(body.activity?.state).toBe("running");
      expect(body.waitedMs).toBe(1);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(1);
      expect(sendTextSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("POST /send with ambiguous session returns 409", async () => {
    // Create two rigs, both with same canonical session name
    const rig1 = rigRepo.createRig("rig-a");
    const node1 = rigRepo.addNode(rig1.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, "dev-impl@shared");

    const rig2 = rigRepo.createRig("rig-b");
    const node2 = rigRepo.addNode(rig2.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, "dev-impl@shared");

    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@shared", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("ambiguous");
  });

  it("POST /send to external_cli target returns 409 with honest transport guidance", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "orch1-lead@rigged-buildout", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("transport_unavailable");
    expect(body.error).toContain("external CLI");
  });

  it("POST /capture with rig targeting returns multi-session results", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toBeDefined();
    expect(body.results.length).toBe(2);
    expect(body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it("POST /capture with rig targeting includes external_cli targets as explicit failures", async () => {
    seedRig();
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "rigged-buildout" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toHaveLength(1);
    expect(body.results[0]!.ok).toBe(false);
    expect(body.results[0]!.reason).toBe("transport_unavailable");
  });

  it("POST /capture for external_cli target returns 409 with honest transport guidance", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "orch1-lead@rigged-buildout" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("transport_unavailable");
    expect(body.error).toContain("external CLI");
  });

  it("POST /broadcast without rig/pod broadcasts globally to all running sessions", async () => {
    seedRig(); // creates my-rig with dev-impl@my-rig and dev-qa@my-rig
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "global message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.sent).toBe(2);
  });

  it("POST /broadcast with partial failure returns honest per-target outcomes", async () => {
    seedRig();
    let callCount = 0;
    const tmux = {
      ...mockTmux(),
      hasSession: async () => true,
      sendText: async () => {
        callCount++;
        // Second send fails
        if (callCount > 1) return { ok: false as const, code: "err", message: "failed" };
        return { ok: true as const };
      },
      capturePaneContent: async () => "idle\n❯ ",
    } as unknown as TmuxAdapter;
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "broadcast message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);
  });

  // OPR.0.4.3.30 — `rig send` fan-out via /broadcast: explicit list target + per-recipient envelope.
  // CONTRACT CHANGE (ruling 03c35295, review-visible): a `sessions` multi-send now renders the FULL
  // recipient list on EVERY recipient's To line — the anti-storm behavior (each recipient sees WHO
  // ELSE got it, so it never re-forwards to peers who already have it). This SUPERSEDES the prior
  // per-recipient-isolated To (B1); the wrap is still per-recipient (own From + reply hint), only the
  // To projection changed from <that seat> to <full list>.
  it("POST /broadcast with a sessions list renders the FULL recipient list on every To (anti-storm, B1)", async () => {
    seedRig(); // dev-impl@my-rig + dev-qa@my-rig
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: async (_target: string, text: string) => { delivered.push(text); return { ok: true as const }; } });
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "hello team",
        force: true,
        envelopeSender: "orch@my-rig",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.sent).toBe(2);
    expect(delivered).toHaveLength(2);
    // Both recipients get the SAME full-list To (WHO got it) — the anti-storm teeth.
    for (const text of delivered) {
      expect(text).toContain("To: dev-impl@my-rig, dev-qa@my-rig");
      expect(text).toContain("From: orch@my-rig"); // still per-recipient wrapped (own From + reply)
      expect(text).toContain("---\nhello team\n---");
    }
  });

  it("POST /broadcast WITHOUT envelopeSender delivers raw text to all (rig broadcast unchanged)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: async (_target: string, text: string) => { delivered.push(text); return { ok: true as const }; } });
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "raw msg", force: true }),
    });
    expect(res.status).toBe(200);
    expect(delivered).toHaveLength(2);
    expect(delivered.every((t) => t === "raw msg")).toBe(true);
    expect(delivered.some((t) => t.includes("To:"))).toBe(false);
  });

  it("POST /broadcast with an unknown seat in the list rejects honestly, naming the seat", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "ghost@my-rig"], text: "x", force: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(0);
    expect(body.results[0].error).toContain("ghost@my-rig");
  });

  it("POST /broadcast list: one recipient failing does NOT abort the others (independence)", async () => {
    seedRig();
    let n = 0;
    const tmux = mockTmux({
      sendText: async () => { n++; return n > 1 ? { ok: false as const, code: "e", message: "boom" } : { ok: true as const }; },
    });
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "x", force: true, envelopeSender: "orch@my-rig" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);
  });

  it("POST /broadcast list keeps per-recipient send guard semantics for unknown telemetry and picker refusal", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({
      capturePaneContent: async (target: string) => {
        if (target === "dev-impl@my-rig") {
          return "OpenRig pane capture failed before activity could be classified";
        }
        return [
          "Would you like to run the following command?",
          "❯ 1. Yes, continue",
          "  2. No, cancel",
          "Enter to select · Esc to cancel",
        ].join("\n");
      },
      sendText: async (target: string, text: string) => {
        delivered.push(`${target}:${text}`);
        return { ok: true as const };
      },
    });
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "union seam",
        envelopeSender: "orch@my-rig",
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);

    const impl = body.results.find((r: { sessionName: string }) => r.sessionName === "dev-impl@my-rig");
    const qa = body.results.find((r: { sessionName: string }) => r.sessionName === "dev-qa@my-rig");
    expect(impl).toMatchObject({ ok: true, sessionName: "dev-impl@my-rig" });
    expect(impl.warning).toContain("producer-link:");
    expect(impl.warning).toContain("sent anyway (telemetry is advisory)");
    expect(qa).toMatchObject({ ok: false, sessionName: "dev-qa@my-rig", reason: "target_needs_input" });
    expect(qa.error).toContain("--dangerously-interact --reason");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("dev-impl@my-rig:");
    expect(delivered[0]).toContain("To: dev-impl@my-rig");
  });

  it("POST /broadcast plumbs danger/reason/actorSession to EACH recipient send (per-seat, not per-batch)", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const sendSpy = vi.spyOn(transport, "send");
    const app = createApp({ sessionTransport: transport });

    await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "unblock please",
        dangerouslyInteract: true,
        reason: "drive the stuck prompt",
        actorSession: "orch@my-rig",
      }),
    });
    expect(sendSpy).toHaveBeenCalledTimes(2);
    for (const call of sendSpy.mock.calls) {
      expect(call[2]).toMatchObject({
        dangerouslyInteract: true,
        reason: "drive the stuck prompt",
        actorSession: "orch@my-rig",
      });
    }
  });

  // Raw JSON, so a number too large for a double (1e999, read as Infinity) reaches the route as sent.
  it.each([
    ['"waitForIdleMs": -5'],
    ['"waitForIdleMs": 0'],
    ['"waitForIdleMs": "soon"'],
    ['"waitForIdleMs": null'],
    ['"waitForIdleMs": 1e999'],
    ['"waitForIdleMs": 1000, "force": true'],
  ])("POST /broadcast answers {%s} the way /send does, once, before any seat is sent to", async (wait) => {
    seedRig();
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux({ sendText }) });
    const broadcastSpy = vi.spyOn(transport, "broadcast");
    const sendSpy = vi.spyOn(transport, "send");
    const app = createApp({ sessionTransport: transport });
    const post = (path: string, target: string) => app.request(`/api/transport/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, body: `{${target}, "text": "hello", ${wait}}` });

    const single = await post("send", '"session": "dev-impl@my-rig"');
    const fanOut = await post("broadcast", '"sessions": ["dev-impl@my-rig", "dev-qa@my-rig"]');

    expect(single.status).toBe(400);
    expect(fanOut.status).toBe(400);
    const answer = await fanOut.json();
    expect(answer).toMatchObject({ ok: false, reason: "invalid_wait_for_idle" });
    expect(answer).toEqual(await single.json());
    expect(broadcastSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    ["no reason", {}],
    ["a blank reason", { reason: "   " }],
    ["a reason that is not text", { reason: 42 }],
  ])("POST /broadcast with dangerouslyInteract and %s still sends, and records and reports that no reason was given", async (_label, given) => {
    seedRig();
    const eventBus = new EventBus(db);
    const agentActivityStore = new AgentActivityStore({ db, eventBus });
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop" });
    const typed: string[] = [];
    const tmux = mockTmux({ sendText: async (_target, text) => { typed.push(text); return { ok: true }; } });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, eventBus, agentActivityStore }) });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "hello", dangerouslyInteract: true, ...given }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { sent: number; results: Array<{ sessionName: string; warning?: string }> };
    expect(body.sent).toBe(2);
    expect(typed).toEqual(["hello", "hello"]);
    for (const result of body.results) expect(result.warning).toContain("No reason was given for --dangerously-interact.");
    const audit = (db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as Array<{ payload: string }>)
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(audit).toHaveLength(2);
    for (const row of audit) expect(row).toMatchObject({ actorSession: "orch@my-rig", noReasonGiven: true });
  });

  it("POST /broadcast with dangerouslyInteract and a reason records the reason and reports no missing one", async () => {
    seedRig();
    const eventBus = new EventBus(db);
    const agentActivityStore = new AgentActivityStore({ db, eventBus });
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop" });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux(), eventBus, agentActivityStore }) });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hello", dangerouslyInteract: true, reason: "drive the stuck prompt" }),
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { sent: number; results: Array<{ warning?: string }> };
    expect(body.sent).toBe(1);
    expect(body.results[0]!.warning ?? "").not.toContain("No reason was given");
    const audit = (db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as Array<{ payload: string }>)
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ overrideReason: "drive the stuck prompt" });
    expect(audit[0]).not.toHaveProperty("noReasonGiven");
  });

  it("POST /broadcast includes external_cli targets as explicit transport_unavailable failures", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "rigged-buildout", text: "broadcast message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(1);
    expect(body.sent).toBe(0);
    expect(body.failed).toBe(1);
    expect(body.results[0]!.reason).toBe("transport_unavailable");
  });

  // ── P21 I4: the rendered From: + the override audit actor derive from the transport, never the body ──
  it("P21 I4: the From: line derives from the transport header, IGNORING a forged body.envelopeSender (specimen-5 kill)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: async (_t: string, text: string) => { delivered.push(text); return { ok: true as const }; } });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux }) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // the REAL sender
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "pm-lead@my-rig" }), // FORGED From:
    });
    expect(res.status).toBe(200);
    for (const text of delivered) {
      expect(text).toContain("From: orch@my-rig"); // the transport identity, NOT the forged pm-lead claim
      expect(text).not.toContain("From: pm-lead@my-rig"); // the false From: the incident acted upon never renders
    }
  });

  it("P21 I4 → S2: an enveloped send with NO authenticated identity DELIVERS as unknown (still never renders an unverified From:)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({
      sendText: async (_t: string, text: string) => { delivered.push(text); return { ok: true as const }; },
    });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux }) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "anyone@my-rig" }),
    });
    // S2 (OPR.0.5.4.3, founder descope): delivery replaces the refusal; the
    // specimen-5 invariant is UNCHANGED — the body claim never renders.
    expect(res.status).toBe(200);
    expect(delivered.some((t) => t.includes("From: <unknown sender>"))).toBe(true);
    expect(delivered.every((t) => !t.includes("anyone@my-rig"))).toBe(true);
  });

  it("P21 I4 → S2: --dangerously-interact with NO identity delivers and audits its actual idle state", async () => {
    seedRig();
    const eventBus = new EventBus(db);
    const agentActivityStore = new AgentActivityStore({ db, eventBus });
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop" });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux(), eventBus, agentActivityStore }) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "drive it", dangerouslyInteract: true, reason: "why" }),
    });
    // Unknown-sender delivery stays accepted. Explicit interaction now audits
    // every readiness state without inventing an actor or a positive prompt.
    expect(res.status).toBe(200);
    const rows = db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as Array<{ payload: string }>;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.payload)).toMatchObject({ actorSession: null,
      overrideReason: "why", detectedState: "idle", evidenceSource: "runtime_hook" });
  });

  it("an urgent prompt answer types exactly its own bytes: the urgent label stays in the result, never in the keys", async () => {
    seedRig();
    const eventBus = new EventBus(db);
    const agentActivityStore = new AgentActivityStore({ db, eventBus });
    agentActivityStore.recordHookEvent({ runtime: "claude-code", sessionName: "dev-impl@my-rig", hookEvent: "Stop" });
    const typed: string[] = [];
    const tmux = mockTmux({ sendText: async (_target, text) => { typed.push(text); return { ok: true }; } });
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, eventBus, agentActivityStore }) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "1", dangerouslyInteract: true, reason: "pick option 1", urgent: true }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ urgent: { by: "orch@my-rig" } });
    expect(typed).toEqual(["1"]);
  });

  it("P21 I4: a body actorSession that DIFFERS from the header is SUPERSEDED (no identity_mismatch refusal)", async () => {
    seedRig();
    const app = createApp({ sessionTransport: new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: mockTmux() }) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    // the refusal is gone from this path entirely — not merely a different status
    expect(JSON.stringify(await res.json())).not.toContain("identity_mismatch");
  });

  // ── S2 (OPR.0.5.4.3) — unknown-sender honesty: the three attribution refusals
  // become deliver-with-honesty (enveloped renders From: unknown; the override
  // audit records a null actor; raw sends stay byte-verbatim), and the sender-
  // facing response carries the sign-it notice.
  describe("S2 — unknown-sender honesty (OPR.0.5.4.3)", () => {
    const HOSTILE_CLAIM = "pm-lead@evil-rig";
    const PICKER_PROMPT = [
      "Authorize the 0.4.0 release?",
      "",
      "❯ 1. Authorize publish → @latest (Recommended)",
      "  2. Roll back",
      "  3. Hold",
    ].join("\n");

    function spyTransportApp(opts?: { paneContent?: string }) {
      const sentTexts: Array<{ target: string; text: string }> = [];
      const eventBus = new EventBus(db);
      const agentActivityStore = new AgentActivityStore({ db, eventBus });
      const tmux = mockTmux({
        sendText: async (target: string, text: string) => {
          sentTexts.push({ target, text });
          return { ok: true as const };
        },
        capturePaneContent: async () => opts?.paneContent ?? "idle\n❯ ",
        getPaneCommand: async () => "claude",
      });
      const transport = new SessionTransport({
        db, rigRepo, sessionRegistry, tmuxAdapter: tmux, eventBus, agentActivityStore,
      });
      return { app: createApp({ sessionTransport: transport }), sentTexts };
    }

    const overrideAuditRows = () =>
      (db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as Array<{ payload: string }>)
        .map((r) => JSON.parse(r.payload) as Record<string, unknown>);

    it("PROOF-1: enveloped broadcast with no header DELIVERS, From: is the unknown marker, hostile body claim never renders, notice in payload", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "hello team", envelopeSender: HOSTILE_CLAIM }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const data = (await res.json()) as Record<string, unknown>;
      expect(data["sent"]).toBe(2);
      expect(sentTexts).toHaveLength(2);
      for (const s of sentTexts) {
        expect(s.text).toContain("From: <unknown sender>");
        expect(s.text).not.toContain(HOSTILE_CLAIM); // specimen-5 pin: the body claim never renders
      }
      expect(String(data["warning"])).toMatch(/no way of knowing who sent|no idea who sent/i);
      expect(String(data["warning"])).toMatch(/sign/i);
    });

    it("PROOF-2: send --dangerously-interact with no header proceeds on a STAGED needs_input prompt; the audit row carries actorSession NULL", async () => {
      seedRig();
      const { app } = spyTransportApp({ paneContent: PICKER_PROMPT });
      // Positive staged-prompt evidence BEFORE the override: the default guard
      // itself detects the pending picker and refuses.
      const guard = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi" }),
      });
      expect(guard.status).toBe(409);
      expect(((await guard.json()) as Record<string, unknown>)["reason"]).toBe("target_needs_input");

      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "1", dangerouslyInteract: true, reason: "S2 proof: drive the staged test prompt" }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const rows = overrideAuditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!["actorSession"]).toBeNull();
      expect(String(((await res.json()) as Record<string, unknown>)["warning"] ?? "")).toMatch(/sign/i);
    });

    it("PROOF-2b: broadcast --dangerously-interact with no header proceeds; per-seat audit actorSession NULL", async () => {
      seedRig();
      const { app } = spyTransportApp({ paneContent: PICKER_PROMPT });
      const res = await app.request("/api/transport/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "1", dangerouslyInteract: true, reason: "S2 proof: drive the staged test prompt" }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const rows = overrideAuditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!["actorSession"]).toBeNull();
    });

    it("PROOF-4a: a plain unattributed send delivers BYTE-VERBATIM (no recipient-side marker) plus the response notice", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "exact bytes ✓ --- é" }),
      });
      expect(res.status).toBe(200);
      expect(sentTexts[0]!.text).toBe("exact bytes ✓ --- é"); // raw sends are keystrokes, never mail
      const data = (await res.json()) as Record<string, unknown>;
      expect(String(data["warning"] ?? "")).toMatch(/sign/i); // RED at pre-fix bytes: no notice
      expect(String(data["warning"] ?? "")).toMatch(/no way of knowing who sent|no idea who sent/i);
    });

    it("PROOF-4b: an attributed send delivers verbatim with a runtime advisory but no unknown-sender notice", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
      });
      expect(res.status).toBe(200);
      expect(sentTexts[0]!.text).toBe("hello");
      const data = (await res.json()) as Record<string, unknown>;
      // Sender attribution does not establish the target's native identity.
      expect(data["warning"]).toContain("runtime: Claude runtime observation or older launch binding is unavailable; delivery proceeds without verified native identity.");
      expect(String(data["warning"])).not.toMatch(/no way of knowing who sent|no idea who sent/i);
      expect(String(data["warning"])).not.toMatch(/sign/i);
    });
  });
});
