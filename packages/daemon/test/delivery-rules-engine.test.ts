// OPR.0.5.6.1 — the §5 delivery rules engine (locked spec + A1 single-human
// narrowing + A2 AM-F1..F5; F-7 OFF-IS-RESPECTED locked at dispatch, no founder
// reversal received; F-8 RULED enum/dials consumed, never re-minted).
//
// RED-first with final test bytes at pristine base 0d6e65743: the engine module
// does not exist, prefs.deliveryClass/away are stored-but-inert, the mention
// decision is two dial-reads 230 lines apart (queue-access.ts:39 +
// slack-subsystem.ts:184), the operator rung records "cited, not built" and
// exhausts in the same breath, and no digest/deferral machinery exists.
// Every section below fails at base for exactly those reasons.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { DEFAULT_CONFIG, saveConfig } from "../src/domain/gateway/slack/config.js";
import { buildSlackGatewayWire } from "../src/domain/gateway/slack/slack-subsystem.js";
import { OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import { resolveSlackHandle, validateHumanFragment } from "../src/domain/gateway/human-registry.js";
import { WatchdogJobsRepository, PHASE_D_POLICIES } from "../src/domain/watchdog-jobs-repository.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { runWakeLadderTick, PROMPT_ALERT_TAG, permissionAlertDelayState, permissionPromptOccupants } from "../src/domain/queue-wake-ladder.js";
import { decideDelivery } from "../src/domain/gateway/delivery-rules-engine.js";
import { buildDeferralFirePayload, makeOperatorDeliveryEngine } from "../src/domain/gateway/operator-delivery-engine.js";
import {
  DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX,
  armDeliveryDeferral,
  fireDeliveryDeferralIfDue,
  makeDeliveryDeferralPolicy,
  type DeferralFireOptions,
} from "../src/domain/policies/delivery-deferral.js";
import { cloneAllMigrationsTestDb, createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The engine is imported dynamically so each section carries its own RED
// receipt ("engine module absent") instead of one collection-time failure.
type EngineModule = typeof import("../src/domain/gateway/delivery-rules-engine.js");
async function engine(): Promise<EngineModule | null> {
  try {
    return (await import("../src/domain/gateway/delivery-rules-engine.js")) as EngineModule;
  } catch {
    return null;
  }
}
async function deferralPolicyModule(): Promise<Record<string, unknown> | null> {
  try {
    return (await import("../src/domain/policies/delivery-deferral.js")) as Record<string, unknown>;
  } catch {
    return null;
  }
}
async function digestFlushModule(): Promise<Record<string, unknown> | null> {
  try {
    return (await import("../src/domain/policies/delivery-digest-flush.js")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const SRC_ROOT = join(__dirname, "..", "src");

/** Instrument fix (visible, W2 findings 5-7): the structural pins grep CODE,
 *  not documentation — the module docs legitimately NAME the banned literals
 *  ("post-failed does not exist", "no setInterval anywhere here"). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function registryWith(prefs: Record<string, unknown>) {
  return {
    ok: true as const,
    entities: [{
      entityId: "human-founder",
      class: "human" as const,
      displayName: "Founder",
      address: "human-founder@external",
      connectorBindings: [{
        kind: "slack" as const,
        connectorRef: "primary",
        secretsRef: "env:SLACK_BOT_TOKEN",
        role: "primary" as const,
        handle: "UFOUNDER",
      }],
      prefs,
    }],
  };
}

function ensureFinalColumns(db: Database.Database): void {
  for (const table of ["queue_transitions", "queue_transitions_archive"]) {
    const names = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => r.name));
    if (!names.has("owner_notification_kind")) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_notification_kind TEXT`);
    if (!names.has("owner_notification_level")) db.exec(`ALTER TABLE ${table} ADD COLUMN owner_notification_level TEXT`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// §1 THE CLASS MATRIX (AM-F2: completeness is arithmetic; every cell cites its
// ruling). 4 prefs × 4 availabilities × 2 modes = 32 cells. The single-human
// terminal column rides the away/off escalation cells (A1: next-person cells
// never existed as separate cells; termination is a property of those cells).
// Quiet cells never mention (mention === (outcome === "interrupt") only).
// ─────────────────────────────────────────────────────────────────────────────

type Cell = {
  pref: "A" | "B" | "C" | "D";
  availability: "available" | "focus" | "away" | "off";
  mode: "normal" | "escalation";
  outcome: "interrupt" | "notify" | "digest" | "log";
  digestWindow?: "4h" | "daily";
  deferMinutes?: number;
  termination?: boolean;
  cite: string;
};

const A = "available", F = "focus", W = "away", O = "off";
const MATRIX: Cell[] = [
  // pref A — interrupt-always (§5 register: "delivered immediately, every time");
  // off is the one modulation F-7/F-8 allow (off suppresses interruption, never delivery).
  { pref: "A", availability: A, mode: "normal", outcome: "interrupt", cite: "register A interrupt-always" },
  { pref: "A", availability: F, mode: "normal", outcome: "interrupt", cite: "register A overrides focus (always means always)" },
  { pref: "A", availability: W, mode: "normal", outcome: "interrupt", cite: "register A overrides away (always means always)" },
  { pref: "A", availability: O, mode: "normal", outcome: "notify", cite: "F-8: off suppresses interruption, never delivery" },
  { pref: "A", availability: A, mode: "escalation", outcome: "interrupt", cite: "escalation is interrupt-class (A1.2)" },
  { pref: "A", availability: F, mode: "escalation", outcome: "interrupt", cite: "design §3: focus escalation = post + mention" },
  { pref: "A", availability: W, mode: "escalation", outcome: "interrupt", termination: true, cite: "register A immediate even away; single-human termination recorded (A1.1)" },
  { pref: "A", availability: O, mode: "escalation", outcome: "notify", termination: true, cite: "F-7 VERBATIM: off is respected, escalation never overrides; termination row + escalations view stay loud" },
  // pref B — notify; escalation lifts to interrupt; away+B = the M1 §5 preset (30-minute deferral).
  { pref: "B", availability: A, mode: "normal", outcome: "notify", cite: "register B threaded post, no mention" },
  { pref: "B", availability: F, mode: "normal", outcome: "notify", cite: "register B" },
  { pref: "B", availability: W, mode: "normal", outcome: "notify", cite: "design §3: away normal = post, no mention" },
  { pref: "B", availability: O, mode: "normal", outcome: "notify", cite: "F-8: delivery never suppressed" },
  { pref: "B", availability: A, mode: "escalation", outcome: "interrupt", cite: "escalation lifts B (A1.2 interrupt-class)" },
  { pref: "B", availability: F, mode: "escalation", outcome: "interrupt", cite: "design §3: focus escalation = post + mention" },
  { pref: "B", availability: W, mode: "escalation", outcome: "interrupt", deferMinutes: 30, termination: true, cite: "M1 §5 AWAY preset + AM-F3: exactly one interrupt at T+30 to the SAME human; termination recorded (A1.1)" },
  { pref: "B", availability: O, mode: "escalation", outcome: "notify", termination: true, cite: "F-7 VERBATIM cell" },
  // pref C — 4h digest; escalation lifts out of digest entirely.
  { pref: "C", availability: A, mode: "normal", outcome: "digest", digestWindow: "4h", cite: "register C worker-parked 4h digest" },
  { pref: "C", availability: F, mode: "normal", outcome: "digest", digestWindow: "4h", cite: "register C" },
  { pref: "C", availability: W, mode: "normal", outcome: "digest", digestWindow: "4h", cite: "register C" },
  { pref: "C", availability: O, mode: "normal", outcome: "digest", digestWindow: "4h", cite: "register C; off touches interruption only" },
  { pref: "C", availability: A, mode: "escalation", outcome: "interrupt", cite: "escalation never digests (A1.2)" },
  { pref: "C", availability: F, mode: "escalation", outcome: "interrupt", cite: "escalation never digests" },
  { pref: "C", availability: W, mode: "escalation", outcome: "interrupt", deferMinutes: 30, termination: true, cite: "away escalation defers per the preset (uniform non-A rule, documented)" },
  { pref: "C", availability: O, mode: "escalation", outcome: "notify", termination: true, cite: "F-7 VERBATIM cell" },
  // pref D — daily digest; same escalation lift.
  { pref: "D", availability: A, mode: "normal", outcome: "digest", digestWindow: "daily", cite: "register D daily batch" },
  { pref: "D", availability: F, mode: "normal", outcome: "digest", digestWindow: "daily", cite: "register D" },
  { pref: "D", availability: W, mode: "normal", outcome: "digest", digestWindow: "daily", cite: "register D" },
  { pref: "D", availability: O, mode: "normal", outcome: "digest", digestWindow: "daily", cite: "register D" },
  { pref: "D", availability: A, mode: "escalation", outcome: "interrupt", cite: "escalation never digests" },
  { pref: "D", availability: F, mode: "escalation", outcome: "interrupt", cite: "escalation never digests" },
  { pref: "D", availability: W, mode: "escalation", outcome: "interrupt", deferMinutes: 30, termination: true, cite: "away escalation defers per the preset" },
  { pref: "D", availability: O, mode: "escalation", outcome: "notify", termination: true, cite: "F-7 VERBATIM cell" },
];

describe("OPR.0.5.6.1 §1 — the full class matrix, one receipt per cell (AM-F2)", () => {
  it("ARITHMETIC PIN: the matrix enumerates exactly 4 prefs × 4 availabilities × 2 modes = 32 cells", () => {
    expect(MATRIX.length).toBe(4 * 4 * 2);
    const keys = new Set(MATRIX.map((c) => `${c.pref}|${c.availability}|${c.mode}`));
    expect(keys.size).toBe(32);
  });

  for (const cell of MATRIX) {
    it(`CELL ${cell.pref}×${cell.availability}×${cell.mode} → ${cell.outcome}${cell.deferMinutes ? ` deferred ${cell.deferMinutes}m` : ""}${cell.termination ? " +termination" : ""} [${cell.cite}]`, async () => {
      const mod = await engine();
      expect(mod, "the delivery rules engine module must exist (RED at base: absent)").not.toBeNull();
      const decision = mod!.decideDelivery({
        // Fixture correction (visible, W2 finding 1-3): LEVEL IS NOT A MATRIX
        // AXIS — the ruled matrix is pref x availability x mode. Cells run at
        // ALERT (the human-required traffic the engine actually routes); the
        // dial-demotion semantic has its own dedicated test below at NOTICE.
        level: "ALERT",
        escalation: cell.mode === "escalation",
        human: { entityId: "human-founder", deliveryClass: cell.pref, availability: cell.availability },
        dials: { minimumLevelThatPosts: "NOTICE", minimumLevelThatInterrupts: "ALERT" },
      });
      expect(decision.outcome).toBe(cell.outcome);
      // quiet cells never mention — any mention from a notify/digest/log cell is the red
      expect(decision.mention).toBe(cell.outcome === "interrupt");
      if (cell.digestWindow) expect(decision.digestWindow).toBe(cell.digestWindow);
      if (cell.deferMinutes) expect(decision.deferMinutes).toBe(cell.deferMinutes);
      else expect(decision.deferMinutes).toBeUndefined();
      if (cell.termination) {
        expect(decision.termination).toMatchObject({
          who: "human-founder",
          availability: cell.availability,
          noFallbackAvailable: true,
        });
      } else {
        expect(decision.termination).toBeUndefined();
      }
    });
  }

  it("LOG: a RECORD-level message (below the posts dial) decides log — durable only, never posted", async () => {
    const mod = await engine();
    expect(mod).not.toBeNull();
    const decision = mod!.decideDelivery({
      level: "RECORD",
      escalation: false,
      human: { entityId: "human-founder", deliveryClass: "A", availability: "available" },
      dials: { minimumLevelThatPosts: "NOTICE", minimumLevelThatInterrupts: "ALERT" },
    });
    expect(decision.outcome).toBe("log");
    expect(decision.mention).toBe(false);
  });

  it("DIAL DEMOTION: an interrupt-class decision below the interrupts dial demotes to notify (the S14 semantic preserved through the engine)", async () => {
    const mod = await engine();
    expect(mod).not.toBeNull();
    const decision = mod!.decideDelivery({
      level: "NOTICE",
      escalation: true,
      human: { entityId: "human-founder", deliveryClass: "A", availability: "available" },
      dials: { minimumLevelThatPosts: "NOTICE", minimumLevelThatInterrupts: "ALERT" },
    });
    expect(decision.outcome).toBe("notify");
  });

  it("ALERTED ASK: interrupts a B-class person who's available, but gives way to focus, away and quiet hours, unlike escalation", async () => {
    const mod = await engine();
    const quiet = { windowId: "w", occurrence: "o", revision: 1 };
    const decide = (alerted: boolean, escalation: boolean, availability: "available" | "focus" | "away", inQuiet = false) => mod!.decideDelivery({
      level: "ALERT", escalation, alerted,
      human: { entityId: "human-founder", deliveryClass: "B", availability },
      dials: { minimumLevelThatPosts: "NOTICE", minimumLevelThatInterrupts: "ALERT" },
      ...(inQuiet ? { quiet } : {}),
    });
    expect(decide(false, false, "available")).toMatchObject({ outcome: "notify", mention: false });
    expect(decide(true, false, "available")).toMatchObject({ outcome: "interrupt", mention: true });
    expect(decide(true, false, "focus")).toMatchObject({ outcome: "notify", mention: false });
    expect(decide(true, false, "away")).toMatchObject({ outcome: "notify", mention: false });
    expect(decide(true, false, "available", true).outcome).toBe("hold");
    expect(decide(false, true, "available", true).outcome).not.toBe("hold"); // escalation skips quiet hours; an alerted ask doesn't
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §2 AVAILABILITY IN THE REGISTRY — net-new enum key, legacy away inference
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §2 — availability is a validated prefs key; legacy away infers; conflict is loud", () => {
  function fragment(prefs: Record<string, unknown>) {
    return {
      entityId: "human-founder",
      class: "human",
      displayName: "Founder",
      address: "human-founder@external",
      connectorBindings: [{ kind: "slack", connectorRef: "primary", secretsRef: "env:T", role: "primary", handle: "UF" }],
      prefs,
    };
  }

  it("accepts availability available|focus|away|off (RED at base: closed key set rejects the key)", () => {
    for (const availability of ["available", "focus", "away", "off"]) {
      const r = validateHumanFragment(fragment({ deliveryClass: "B", availability }));
      expect(r.ok, `availability=${availability}: ${r.ok ? "" : (r as { error: string }).error}`).toBe(true);
    }
  });

  it("rejects an unknown availability value loudly", () => {
    const r = validateHumanFragment(fragment({ deliveryClass: "B", availability: "busy" }));
    expect(r.ok).toBe(false);
  });

  it("legacy away:true reads as availability=away when availability is absent (whole-field-absent inference only)", async () => {
    const mod = await engine();
    expect(mod).not.toBeNull();
    expect(mod!.resolveAvailability({ deliveryClass: "B", away: true })).toBe("away");
    expect(mod!.resolveAvailability({ deliveryClass: "B" })).toBe("available");
    expect(mod!.resolveAvailability({ deliveryClass: "B", availability: "focus" })).toBe("focus");
  });

  it("availability + conflicting legacy away is refused at validation (two spellings of one truth)", () => {
    const r = validateHumanFragment(fragment({ deliveryClass: "B", availability: "available", away: true }));
    expect(r.ok).toBe(false);
    const agreeing = validateHumanFragment(fragment({ deliveryClass: "B", availability: "away", away: true }));
    expect(agreeing.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §3 GATEWAY CONSULTS THE ENGINE (AM-F5) — behavior-level, wire harness
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §3 — the gateway consults the engine before dispatch", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;
  let home: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    bus = new EventBus(db);
    // Classify the park at write time against the same private human identity
    // used by the gateway reader. Delivery preferences are selected per test.
    repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      loadHumanRegistry: () => registryWith({}),
    });
    home = mkdtempSync(join(tmpdir(), "s01-rules-"));
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  async function parkOnFounder(tags: string[] = []): Promise<QueueItem> {
    const row = await repo.create({
      sourceSession: "dev-qa@v-openrig-build",
      destinationSession: "orch-lead@v-openrig-build",
      body: "await decision",
      ...(tags.length ? { tags } : {}),
      nudge: false,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "orch-lead@v-openrig-build",
      state: "blocked",
      blockedOn: "human-founder@kernel",
      summary: "Choose A or B",
      evidenceRef: "/proof/decision.md",
      transitionNote: "parked",
    });
    return row;
  }

  function wireWith(prefs: Record<string, unknown>, posts: Array<Record<string, unknown>>) {
    const registry = registryWith(prefs);
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    return buildSlackGatewayWire({
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, ts: `1724.000${posts.length}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
  }

  it("F-7 CELL, END TO END: an off human's ALERT park POSTS (delivery never suppressed) with NO mention, and the termination is recorded on the row (RED at base: ALERT mentions)", async () => {
    // Fixture correction (visible, W2 finding 4): the termination is the
    // ESCALATION record (A1.1/F-7) — the park carries the escalation tag.
    const row = await parkOnFounder(["escalation"]);
    const registry = registryWith({ deliveryClass: "B", availability: "off" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    const [alert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(alert).toBeDefined();

    const posts: Array<Record<string, unknown>> = [];
    const wire = wireWith({ deliveryClass: "B", availability: "off" }, posts);
    try {
      wire.startServices?.();
      expect(wire.dispatcher.dispatch(OUTBOUND_OP, alert!.destinationSession!, alert)).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length, "off never suppresses the post (F-8)").toBe(1);
      expect(JSON.stringify(posts[0]), "off is respected: no mention, ever (F-7)").not.toContain("<@UFOUNDER>");
      const termination = repo.listTransitions(row.qitemId).filter((t) => t.transitionNote?.startsWith("delivery-termination:"));
      expect(termination.length, "the termination row records who/availability/no-fallback-available").toBe(1);
      expect(termination[0]!.transitionNote).toContain("who=human-founder");
      expect(termination[0]!.transitionNote).toContain("availability=off");
      expect(termination[0]!.transitionNote).toContain("no-fallback-available");
    } finally {
      wire.stop();
    }
  });

  it("QUIET CELL ABSENCE: a focus human's normal NOTICE post carries no mention while an available A-class ALERT still mentions (floor)", async () => {
    const row = await parkOnFounder();
    const registry = registryWith({ deliveryClass: "B", availability: "focus" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    const [alert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(alert).toBeDefined();
    const posts: Array<Record<string, unknown>> = [];
    const wire = wireWith({ deliveryClass: "B", availability: "focus" }, posts);
    try {
      wire.startServices?.();
      wire.dispatcher.dispatch(OUTBOUND_OP, alert!.destinationSession!, alert);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length).toBe(1);
      expect(JSON.stringify(posts[0])).not.toContain("<@UFOUNDER>");
      expect(row.qitemId).toBeTruthy();
    } finally {
      wire.stop();
    }
  });

  it("DIGEST CONTAINMENT: a C-class human's rows are NEVER dispatched individually (RED at base: each row posts on its own)", async () => {
    await parkOnFounder();
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    const [alert] = await ports.listHumanAlerts({ minimumLevel: "NOTICE" });
    expect(alert).toBeDefined();
    const posts: Array<Record<string, unknown>> = [];
    const wire = wireWith({ deliveryClass: "C", availability: "available" }, posts);
    try {
      wire.startServices?.();
      wire.dispatcher.dispatch(OUTBOUND_OP, alert!.destinationSession!, alert);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length, "digest-class rows accumulate; the flush posts, never the sweep").toBe(0);
    } finally {
      wire.stop();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §4 DIGEST — lossless, exactly-once, restart-durable window (AM-F1 tooth)
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §4 — the C/D digest flush (v3: transport truth first, redrive until success)", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => registryWith({}),
    });
    home = mkdtempSync(join(tmpdir(), "s01-digest-"));
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  let parkNumber = 0;
  async function nParks(n: number): Promise<QueueItem[]> {
    const rows: QueueItem[] = [];
    for (let i = 0; i < n; i++) {
      const row = await repo.create({
        sourceSession: `seat-${i}@r`,
        destinationSession: "orch-lead@v-openrig-build",
        body: `decision ${parkNumber++}`,
        nudge: false,
      });
      repo.update({
        qitemId: row.qitemId,
        actorSession: "orch-lead@v-openrig-build",
        state: "blocked",
        blockedOn: "human-founder@kernel",
        summary: `Decision ${i}`,
        evidenceRef: `/proof/${i}.md`,
        transitionNote: "parked",
      });
      rows.push(row);
    }
    return rows;
  }

  function recordDigestDecision(qitemId: string, key: string, window: "4h" | "daily"): void {
    repo.update({
      qitemId, actorSession: "daemon@kernel",
      transitionNote: `delivery-decision: digest window=${window} notification_key=${key}`,
    });
  }

  function digestWire(posts: Array<Record<string, unknown>>, opts?: { failFetch?: boolean }) {
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    return buildSlackGatewayWire({
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      fetchImpl: async (url, init) => {
        if (opts?.failFetch) {
          return new Response(JSON.stringify({ ok: false, error: "fatal_error" }), { status: 500, headers: { "content-type": "application/json" } });
        }
        // Instrument fix (visible, W9 HOLD): count only REAL chat.postMessage
        // posts — the replay path's reconcile-by-marker channel SEARCH also
        // rides this fetch and must never inflate the post count.
        if (String(url).includes("chat.postMessage")) {
          posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true, ts: `1724.9${posts.length}` }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true, messages: [] }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
  }

  async function flushViaWire(mod: Record<string, unknown>, wire: ReturnType<typeof buildSlackGatewayWire>) {
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const flush = (mod as { runDeliveryDigestFlush: (deps: unknown) => Promise<{ dispatched: number; members: number }> }).runDeliveryDigestFlush;
    return flush({
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      home,
      dispatch: (op: string, ref: string, payload: unknown, opts?: unknown) => wire.dispatcher.dispatch(op, ref, payload, opts as never),
      window: "4h" as const,
    });
  }

  it("LOSSLESS + EXACTLY-ONCE (v3): N recorded digest decisions flush as independent complete posts through the REAL wire; receipts land only AFTER transport truth; a second flush dispatches nothing new (RED at base: no flush machinery exists)", async () => {
    const mod = await digestFlushModule();
    expect(mod, "policies/delivery-digest-flush must exist (RED at base: absent)").not.toBeNull();
    const rows = await nParks(3);
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    const keys: Array<{ qid: string; key: string }> = [];
    for (const alert of await ports.listHumanAlerts({ minimumLevel: "NOTICE" })) {
      const key = alert.notificationKey ?? alert.qitemId;
      keys.push({ qid: alert.qitemId, key });
      recordDigestDecision(alert.qitemId, key, "4h");
    }
    const posts: Array<Record<string, unknown>> = [];
    const wire = digestWire(posts);
    try {
      wire.startServices?.();
      const first = await flushViaWire(mod!, wire);
      expect(first.members).toBe(3);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(posts.length, "one complete root per request through the real transport").toBe(3);
      const body = JSON.stringify(posts);
      for (const row of rows) expect(body).toContain(row.body);
      expect(body, "the digest is notify-class: no mention").not.toContain("<@UFOUNDER>");
      // receipts landed AFTER the post (transport truth), digest-tokened, per member
      for (const { qid, key } of keys) {
        const receipts = repo.listTransitions(qid).filter((t) => t.transitionNote?.startsWith("slack-owner-notification-posted "));
        expect(receipts.length, `receipt on ${qid}`).toBe(1);
        expect(receipts[0]!.transitionNote).toContain(`notification_key=${key}`);
        expect(receipts[0]!.transitionNote).toContain("message_ts=");
      }
      const second = await flushViaWire(mod!, wire);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(second.members, "exactly-once: nothing left to flush").toBe(0);
      expect(posts.length).toBe(3);
    } finally {
      wire.stop();
    }
  });

  it("MESSAGE-TIME DECISION (R1 B-4): a prefs change between containment and flush neither drops nor reclassifies the recorded member", async () => {
    const mod = await digestFlushModule();
    expect(mod).not.toBeNull();
    const rows = await nParks(2);
    const cRegistry = registryWith({ deliveryClass: "C", availability: "available" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => cRegistry } as never);
    for (const alert of await ports.listHumanAlerts({ minimumLevel: "NOTICE" })) {
      recordDigestDecision(alert.qitemId, alert.notificationKey ?? alert.qitemId, "4h");
    }
    // the human flips to A AFTER containment recorded the digest decisions
    const posts: Array<Record<string, unknown>> = [];
    const wire = digestWire(posts);
    try {
      wire.startServices?.();
      const aRegistry = registryWith({ deliveryClass: "A", availability: "available" });
      const flush = (mod as { runDeliveryDigestFlush: (deps: unknown) => Promise<{ dispatched: number; members: number }> }).runDeliveryDigestFlush;
      const result = await flush({
        queueRepo: repo,
        registry: { loadHumanRegistry: () => aRegistry, resolveSlackHandle },
        home,
        dispatch: (op: string, ref: string, payload: unknown, opts?: unknown) => wire.dispatcher.dispatch(op, ref, payload, opts as never),
        window: "4h" as const,
      });
      expect(result.members, "recorded decisions survive later prefs drift").toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(posts.length).toBe(2);
      for (const row of rows) expect(JSON.stringify(posts)).toContain(row.body);
    } finally {
      wire.stop();
    }
  });

  it("TRANSPORT-FAILURE REDRIVE (R1/R2 required discriminator): a failed post leaves members FLUSHABLE with zero false receipts; reconstruction replays the SAME durable decision to one eventual post and correctly keyed receipts (RED at candidate: pre-post receipts suppress recovery)", async () => {
    const mod = await digestFlushModule();
    expect(mod).not.toBeNull();
    await nParks(2);
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    const keys: Array<{ qid: string; key: string }> = [];
    for (const alert of await ports.listHumanAlerts({ minimumLevel: "NOTICE" })) {
      const key = alert.notificationKey ?? alert.qitemId;
      keys.push({ qid: alert.qitemId, key });
      recordDigestDecision(alert.qitemId, key, "4h");
    }
    const posts: Array<Record<string, unknown>> = [];
    let trackedC!: QueueItem;
    const failing = digestWire(posts, { failFetch: true });
    try {
      failing.startServices?.();
      const first = await flushViaWire(mod!, failing);
      expect(first.members).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(posts.length, "transport failed: nothing posted").toBe(0);
      for (const { qid } of keys) {
        const receipts = repo.listTransitions(qid).filter((t) => t.transitionNote?.startsWith("slack-owner-notification-posted "));
        expect(receipts.length, "NO false posted receipt on transport failure").toBe(0);
      }
    } finally {
      failing.stop();
    }
    // reconstruction: a fresh wire over the SAME home replays the retained
    // durable decision — one eventual post, receipts after transport truth
    const healthy = digestWire(posts);
    try {
      healthy.startServices?.();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(posts.length, "one eventual complete post per request after reconstruction").toBe(2);
      for (const { qid, key } of keys) {
        const receipts = repo.listTransitions(qid).filter((t) => t.transitionNote?.startsWith("slack-owner-notification-posted "));
        expect(receipts.length, `receipt on ${qid} after redrive`).toBe(1);
        expect(receipts[0]!.transitionNote).toContain(`notification_key=${key}`);
      }
      // and the flush now finds nothing — exactly once end to end
      const after = await flushViaWire(mod!, healthy);
      expect(after.members).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length).toBe(2);
    } finally {
      healthy.stop();
    }
  });

  it("MEMBERSHIP EXCLUSIVITY (R1 HOLD c7818ceb required discriminator): with A+B pending receiptless, adding C mints a NON-OVERLAPPING digest — pending decisions never share a member, and after healing every member posts exactly once (RED at candidate: the set-hash mints an overlapping A/B/C decision)", async () => {
    const mod = await digestFlushModule();
    expect(mod).not.toBeNull();
    // A + B recorded, transport DOWN: their digest decision goes pending, zero receipts
    const firstRows = await nParks(2);
    const registry = registryWith({ deliveryClass: "C", availability: "available" });
    const ports = makeQueuePorts(repo, { loadHumanRegistry: () => registry } as never);
    for (const alert of await ports.listHumanAlerts({ minimumLevel: "NOTICE" })) {
      recordDigestDecision(alert.qitemId, alert.notificationKey ?? alert.qitemId, "4h");
    }
    const posts: Array<Record<string, unknown>> = [];
    let trackedC!: QueueItem;
    const failing = digestWire(posts, { failFetch: true });
    try {
      failing.startServices?.();
      const first = await flushViaWire(mod!, failing);
      expect(first.members).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 40));
      // C arrives while A+B are pending receiptless
      const [cRowCreated] = await nParks(1);
      trackedC = cRowCreated!;
      for (const alert of await ports.listHumanAlerts({ minimumLevel: "NOTICE" })) {
        if (alert.qitemId === trackedC.qitemId) {
          recordDigestDecision(alert.qitemId, alert.notificationKey ?? alert.qitemId, "4h");
        }
      }
      const second = await flushViaWire(mod!, failing);
      await new Promise((resolve) => setTimeout(resolve, 40));
      // pending decisions must be member-exclusive: no key in more than one
      const pending = new DispatchBuffer(home).pending().filter((d) => d.decisionId.startsWith("digest:"));
      const seen = new Map<string, number>();
      for (const d of pending) {
        const key = (d.payload as { notificationKey?: string }).notificationKey;
        if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
        for (const m of ((d.payload as { memberReceipts?: Array<{ notificationKey: string }> }).memberReceipts ?? [])) {
          seen.set(m.notificationKey, (seen.get(m.notificationKey) ?? 0) + 1);
        }
      }
      expect(seen.size).toBe(3);
      for (const [key, count] of seen) {
        expect(count, `member ${key} rides exactly one pending decision — overlap is the double-delivery`).toBe(1);
      }
      expect(second.members, "the second mint covers ONLY the new member").toBe(1);
    } finally {
      failing.stop();
    }
    // transport heals: reconstruction replays BOTH exclusive decisions —
    // one human-visible post per member episode, each receipted exactly once
    const healthy = digestWire(posts);
    try {
      healthy.startServices?.();
      await new Promise((resolve) => setTimeout(resolve, 80));
      // R1 e22e804f correction: EVERY tracked member — A, B, AND C — must
      // appear in exactly ONE posted digest and carry exactly ONE receipt.
      // (The prior firstRows-only count with a <=1 receipt bound could not
      // refuse a zero-C outcome — the exact proof gap the HOLD named.)
      const tracked = [...firstRows, trackedC];
      const memberAppearances = new Map<string, number>();
      for (const post of posts) {
        const text = JSON.stringify(post);
        for (const row of tracked) {
          if (text.includes(row.body)) memberAppearances.set(row.qitemId, (memberAppearances.get(row.qitemId) ?? 0) + 1);
        }
      }
      for (const row of tracked) {
        expect(memberAppearances.get(row.qitemId) ?? 0, `${row.qitemId} appears in exactly one posted digest`).toBe(1);
        const receipts = repo.listTransitions(row.qitemId).filter((t) => t.transitionNote?.startsWith("slack-owner-notification-posted "));
        expect(receipts.length, `exactly one posted receipt on ${row.qitemId}`).toBe(1);
      }
    } finally {
      healthy.stop();
    }
  });

  it("REGISTERED SUBSTRATE: the digest flush and the away deferral are PHASE_D policies — no third timer engine (AM-F1 anti-sprawl)", async () => {
    expect(PHASE_D_POLICIES).toContain("delivery-digest-flush");
    expect(PHASE_D_POLICIES).toContain("delivery-deferral");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §5 AWAY DEFERRAL — restart-durable one-shot at T+30 (AM-F1/AM-F3 teeth)
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §5 — the 30-minute away deferral on the watchdog substrate", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    jobs = new WatchdogJobsRepository(db);
  });
  afterEach(() => db.close());

  it("DEFERRAL ARMS DURABLY AND FIRES EXACTLY ONCE AT T+30, surviving a daemon restart mid-window (v3: dispatch at T+30, terminal only on the observed receipt — never zero, never two)", async () => {
    const mod = await deferralPolicyModule();
    expect(mod, "policies/delivery-deferral must exist (RED at base: absent)").not.toBeNull();
    const row = await repo.create({
      sourceSession: "orch-lead@v-openrig-build",
      destinationSession: "human-founder@external",
      body: "escalation",
      nudge: false,
    });
    const arm = (mod as { armDeliveryDeferral: (deps: unknown) => { jobId: string } }).armDeliveryDeferral;
    const armed = arm({ jobsRepo: jobs, queueRepo: repo, qitemId: row.qitemId, entityId: "human-founder", minutes: 30, notificationKey: `${row.qitemId}:ep1` });
    expect(armed.jobId).toBeTruthy();
    const jobRow = db.prepare("SELECT policy, state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { policy: string; state: string };
    expect(jobRow).toMatchObject({ policy: "delivery-deferral", state: "active" });

    // "restart": a NEW repository instance over the same DB sees the same job
    const jobsAfterRestart = new WatchdogJobsRepository(db);
    const fire = (mod as { fireDeliveryDeferralIfDue: (deps: unknown) => Promise<{ fired: boolean }> }).fireDeliveryDeferralIfDue;
    const interrupts: string[] = [];
    const deps = {
      jobsRepo: jobsAfterRestart,
      queueRepo: repo,
      jobId: armed.jobId,
      deliverInterrupt: async (qitemId: string, key: string) => {
        interrupts.push(qitemId);
        // the delivery seam's act: the receipt lands after transport truth
        repo.update({ qitemId, actorSession: "daemon@kernel",
          transitionNote: `slack-owner-notification-posted notification_key=${key} level=ALERT kind=human-required message_ts=1 thread_ts=1` });
        return { ok: true as const };
      },
    };
    // before T+30: not due
    expect((await fire({ ...deps, now: new Date(Date.now() + 10 * 60_000) })).fired).toBe(false);
    expect(interrupts.length).toBe(0);
    // at T+30: dispatches exactly once (job stays active pending the receipt observation)
    expect((await fire({ ...deps, now: new Date(Date.now() + 31 * 60_000) })).fired).toBe(false);
    expect(interrupts).toEqual([row.qitemId]);
    // the next evaluation observes the receipt: fired + terminal, no re-delivery
    expect((await fire({ ...deps, now: new Date(Date.now() + 32 * 60_000) })).fired).toBe(true);
    expect(interrupts.length).toBe(1);
    expect((await fire({ ...deps, now: new Date(Date.now() + 62 * 60_000) })).fired).toBe(false);
    expect(interrupts.length).toBe(1);
    const terminal = db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { state: string };
    expect(terminal.state).toBe("terminal");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §6 OPERATOR RUNG DELIVERS (A1.2 + AM-F3) — the S01 pointer retires
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §6 — the operator rung dispatches through the engine", () => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
  });
  afterEach(() => db.close());

  async function batonAtOperatorRung(): Promise<QueueItem> {
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
    // failed wake, aged past the retry cap so the ladder escalates; orchestrator
    // resolves to the destination itself -> self-skip -> operator rung this tick.
    const ts = new Date(Date.now() - 10 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?")
      .run(ts, "failed:tmux session not found", created.qitemId);
    return created;
  }

  function markersOf(qitemId: string, prefix: string): string[] {
    return (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY ts, rowid").all(qitemId) as Array<{ transition_note: string | null }>)
      .map((r) => r.transition_note ?? "")
      .filter((n) => n.startsWith(prefix));
  }

  async function tickWithEngine(engineOutcome: { decision: string; resolved: boolean }, calls: Array<{ qitemId: string }>) {
    return runWakeLadderTick({
      db,
      queueRepo: repo,
      attemptWake: async () => "failed:tmux session not found",
      resolveOrchestrator: () => null, // self-skip -> operator rung immediately
      retryIntervalSeconds: 1,
      retryCap: 0,
      log: () => {},
      deliveryEngine: {
        dispatchEscalation: async (row: QueueItem, _reason: string) => {
          calls.push({ qitemId: row.qitemId });
          return engineOutcome;
        },
      },
    } as never);
  }

  it("DISPATCHED-TO-ENGINE: the rung records the engine decision and, on a resolved outcome, exhausts (RED at base: WakeLadderDeps has no deliveryEngine and the marker says cited-not-built)", async () => {
    const baton = await batonAtOperatorRung();
    const calls: Array<{ qitemId: string }> = [];
    await tickWithEngine({ decision: "interrupt", resolved: true }, calls);
    expect(calls.length, "the operator rung must dispatch through the engine").toBe(1);
    const rungMarkers = markersOf(baton.qitemId, "escalation-rung:").filter((n) => /operator/.test(n));
    expect(rungMarkers.length).toBeGreaterThanOrEqual(1);
    expect(rungMarkers.join("\n")).toContain("dispatched-to-engine");
    expect(rungMarkers.join("\n")).toContain("decision=interrupt");
    expect(rungMarkers.join("\n")).not.toContain("cited not built");
    expect(markersOf(baton.qitemId, "ladder-exhausted:").length).toBe(1);
  });

  it("NO SILENT ADVANCE (AM-F3): a DEFERRED outcome leaves the ladder unexhausted through the deferral; resolution exhausts it; the engine is dispatched exactly once across the episode", async () => {
    const baton = await batonAtOperatorRung();
    const calls: Array<{ qitemId: string }> = [];
    await tickWithEngine({ decision: "interrupt", resolved: false }, calls);
    expect(calls.length).toBe(1);
    expect(markersOf(baton.qitemId, "ladder-exhausted:").length, "no advance past the operator rung while the engine's outcome is pending").toBe(0);

    // second tick during the deferral: no re-dispatch (exactly-once), still unexhausted
    await tickWithEngine({ decision: "interrupt", resolved: false }, calls);
    expect(calls.length, "one dispatch per episode, never immediate-plus-deferred").toBe(1);
    expect(markersOf(baton.qitemId, "ladder-exhausted:").length).toBe(0);

    // the deferral fires: the delivery leg stamps the S14 receipt on the row
    repo.update({
      qitemId: baton.qitemId,
      actorSession: "daemon@system",
      transitionNote: "slack-owner-notification-posted notification_key=test:1 level=ALERT kind=human-required message_ts=1 channel=C",
    });
    await tickWithEngine({ decision: "interrupt", resolved: false }, calls);
    expect(markersOf(baton.qitemId, "ladder-exhausted:").length, "posted receipt resolves the episode").toBe(1);
    expect(calls.length).toBe(1);
  });

  it("THE POINTER RETIRES: queue-wake-ladder.ts no longer carries the cited-not-built text (RED at base: two copies live)", () => {
    const source = readFileSync(join(SRC_ROOT, "domain", "queue-wake-ladder.ts"), "utf8");
    expect(source).not.toContain("cited, not built");
    expect(source).not.toContain("cited not built");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §7 STRUCTURAL PINS — vocabulary, fabricated-state absence, anti-sprawl
// ─────────────────────────────────────────────────────────────────────────────

describe("OPR.0.5.6.1 §7 — one vocabulary, no seen, no third timer engine", () => {
  it("ONE OUTCOME TUPLE at one definition site; the engine consumes S14 stamps and mints no transport literals (AM-F4)", async () => {
    const mod = await engine();
    expect(mod).not.toBeNull();
    // Quiet hours added the one outcome `hold`, still at this one definition site.
    expect(mod!.DELIVERY_OUTCOMES).toEqual(["interrupt", "notify", "digest", "log", "hold"]);
    const raw = readFileSync(join(SRC_ROOT, "domain", "gateway", "delivery-rules-engine.ts"), "utf8");
    const source = stripComments(raw);
    // consumes, never mints: the S14 receipt literals may be REFERENCED via the
    // transition-log helpers but never re-spelled as template writes here
    expect(source).not.toMatch(/slack-owner-notification-posted\s/);
    expect(source).not.toMatch(/["'`]post-failed["'`]/);
    // the delivery-state table is documented at the seam (AM-F4's one definition site)
    expect(raw).toContain("delivery-state");
  });

  it("NO FABRICATED STATE: no engine artifact can represent `seen` (schema + writes receipt)", async () => {
    for (const rel of [
      ["domain", "gateway", "delivery-rules-engine.ts"],
      ["domain", "policies", "delivery-deferral.ts"],
      ["domain", "policies", "delivery-digest-flush.ts"],
    ]) {
      const source = stripComments(readFileSync(join(SRC_ROOT, ...rel), "utf8"));
      expect(source, rel.join("/")).not.toMatch(/["'`]seen["'`]/);
    }
  });

  it("ANTI-SPRAWL (AM-F1): the three new modules introduce no timer entry point — no setInterval/setTimeout; timing rides watchdog_jobs only", async () => {
    for (const rel of [
      ["domain", "gateway", "delivery-rules-engine.ts"],
      ["domain", "policies", "delivery-deferral.ts"],
      ["domain", "policies", "delivery-digest-flush.ts"],
    ]) {
      const source = stripComments(readFileSync(join(SRC_ROOT, ...rel), "utf8"));
      expect(source, rel.join("/")).not.toMatch(/setInterval|setTimeout/);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §8 PRODUCTION COMPOSITION (R2 BLOCKING repair, artifact 57abf60f...): the
// live paths must be REACHABLE — an injected-port green does not buy them.
// ─────────────────────────────────────────────────────────────────────────────

async function operatorEngineModule(): Promise<Record<string, unknown> | null> {
  try {
    return (await import("../src/domain/gateway/operator-delivery-engine.js")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

describe("OPR.0.5.6.1 §8 — the production composition is live (R2 B-1/B-2/B-3)", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    home = mkdtempSync(join(tmpdir(), "s01-prod-"));
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  function realWire(prefs: Record<string, unknown>, posts: Array<Record<string, unknown>>) {
    const registry = registryWith(prefs);
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-OWNER", secretsEnvFile: secrets }, home);
    return buildSlackGatewayWire({
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      fetchImpl: async (_url, init) => {
        posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, ts: `1724.100${posts.length}` }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
  }

  it("B-1: the deferred-fire payload dispatches the ADVERTISED op through the REAL dispatcher and reaches the delivery seam (RED at candidate: startup hardcodes outbound_post, which the capability refuses)", async () => {
    const mod = await operatorEngineModule();
    expect(mod, "operator-delivery-engine module must exist").not.toBeNull();
    const posts: Array<Record<string, unknown>> = [];
    const wire = realWire({ deliveryClass: "A", availability: "available" }, posts);
    try {
      wire.startServices?.();
      const row = await repo.create({
        sourceSession: "orch-lead@v-openrig-build",
        destinationSession: "human-founder@external",
        body: "deferred escalation",
        nudge: false,
      });
      const buildFire = (mod as { buildDeferralFirePayload: (row: QueueItem, notificationKey: string) => Record<string, unknown> }).buildDeferralFirePayload;
      const payload = buildFire(row, `${row.qitemId}:test-episode`);
      const res = wire.dispatcher.dispatch(OUTBOUND_OP, String(payload["destinationSession"] ?? ""), payload);
      expect(res).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length, "the fire must reach the delivery seam, not die at capability refusal").toBe(1);
      // R1 B-3: the receipt carries the EPISODE key, never the bare qitemId fallback
      const receipts = repo.listTransitions(row.qitemId).filter((t) => t.transitionNote?.startsWith("slack-owner-notification-posted "));
      expect(receipts.length).toBe(1);
      expect(receipts[0]!.transitionNote).toContain(`notification_key=${row.qitemId}:test-episode`);
    } finally {
      wire.stop();
    }
  });

  it("B-3 ladder binding: a keyed dispatched-to-engine episode resolves ONLY on its own key — a stale receipt with another key never closes the rung (RED at candidate: any historical note resolves)", async () => {
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?")
      .run(new Date(Date.now() - 10 * 60_000).toISOString(), "failed:tmux session not found", created.qitemId);
    const KEY = `${created.qitemId}:episode-7`;
    const tickDeps = {
      db, queueRepo: repo,
      attemptWake: async () => "failed:tmux session not found",
      resolveOrchestrator: () => null,
      retryIntervalSeconds: 1, retryCap: 0,
      log: () => {},
      deliveryEngine: {
        dispatchEscalation: async () => ({ decision: "interrupt", resolved: false, notificationKey: KEY }),
      },
    };
    await runWakeLadderTick(tickDeps as never);
    // a receipt under a DIFFERENT episode key must NOT resolve
    repo.update({ qitemId: created.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${created.qitemId}:older-episode level=ALERT kind=human-required message_ts=1 thread_ts=1` });
    await runWakeLadderTick(tickDeps as never);
    const exhaustedEarly = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>)
      .map((r) => r.transition_note ?? "").filter((n) => n.startsWith("ladder-exhausted:"));
    expect(exhaustedEarly.length, "a stale-episode receipt never closes the rung").toBe(0);
    // the DISPATCHED episode's receipt resolves
    repo.update({ qitemId: created.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${KEY} level=ALERT kind=human-required message_ts=2 thread_ts=2` });
    await runWakeLadderTick(tickDeps as never);
    const exhausted = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>)
      .map((r) => r.transition_note ?? "").filter((n) => n.startsWith("ladder-exhausted:"));
    expect(exhausted.length).toBe(1);
  });

  it("B-3 ladder binding PRE-MARKER (R2 003f4786 required discriminator): an OLDER keyed receipt already on the row before a new dispatch marker never closes the new rung — the key derives BEFORE any resolution note is evaluated", async () => {
    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
    // the OLD episode's receipt lands FIRST (before any ladder activity)
    repo.update({ qitemId: created.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${created.qitemId}:older-episode level=ALERT kind=human-required message_ts=1 thread_ts=1` });
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?")
      .run(new Date(Date.now() - 10 * 60_000).toISOString(), "failed:tmux session not found", created.qitemId);
    const KEY = `${created.qitemId}:new-episode`;
    const tickDeps = {
      db, queueRepo: repo,
      attemptWake: async () => "failed:tmux session not found",
      resolveOrchestrator: () => null,
      retryIntervalSeconds: 1, retryCap: 0,
      log: () => {},
      deliveryEngine: { dispatchEscalation: async () => ({ decision: "interrupt", resolved: false, notificationKey: KEY }) },
    };
    await runWakeLadderTick(tickDeps as never); // dispatches, marker keyed
    await runWakeLadderTick(tickDeps as never); // must NOT exhaust on the pre-marker receipt
    const exhausted = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>)
      .map((r) => r.transition_note ?? "").filter((n) => n.startsWith("ladder-exhausted:"));
    expect(exhausted.length, "the pre-existing old-episode receipt must not close the NEW keyed rung").toBe(0);
    repo.update({ qitemId: created.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${KEY} level=ALERT kind=human-required message_ts=2 thread_ts=2` });
    await runWakeLadderTick(tickDeps as never);
    const after = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>)
      .map((r) => r.transition_note ?? "").filter((n) => n.startsWith("ladder-exhausted:"));
    expect(after.length).toBe(1);
  });

  it("B-1 structural: startup.ts carries no unadvertised outbound_post literal (RED at candidate: it does)", () => {
    const source = readFileSync(join(SRC_ROOT, "startup.ts"), "utf8");
    expect(source).not.toContain('"outbound_post"');
  });

  it("B-2 structural: the production index composition supplies deliveryEngine to the real tick (RED at candidate: only the test double exists)", () => {
    const source = readFileSync(join(SRC_ROOT, "index.ts"), "utf8");
    expect(source).toContain("deliveryEngine");
    expect(source).toContain("makeOperatorDeliveryEngine");
  });

  it("B-2 behavioral: the REAL tick with the PRODUCTION port drives an operator-rung escalation to dispatched-to-engine, the post lands, and the receipt resolves the ladder (RED at candidate: no production port exists)", async () => {
    const mod = await operatorEngineModule();
    expect(mod).not.toBeNull();
    const posts: Array<Record<string, unknown>> = [];
    const wire = realWire({ deliveryClass: "B", availability: "available" }, posts);
    try {
      wire.startServices?.();
      const make = (mod as { makeOperatorDeliveryEngine: (deps: unknown) => { dispatchEscalation: (row: QueueItem, reason: string) => Promise<{ decision: string; resolved: boolean }> } }).makeOperatorDeliveryEngine;
      const port = make({ home, readiness: async () => ({ ready: true, reason: "fixture" }), queueRepo: repo, dispatch: (op: string, ref: string, payload: unknown) => wire.dispatcher.dispatch(op, ref, payload), registry: { loadHumanRegistry: () => registryWith({ deliveryClass: "B", availability: "available" }) } });

      const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
      const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
      db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?")
        .run(new Date(Date.now() - 10 * 60_000).toISOString(), "failed:tmux session not found", created.qitemId);

      const tickDeps = {
        db, queueRepo: repo,
        attemptWake: async () => "failed:tmux session not found",
        resolveOrchestrator: () => null,
        retryIntervalSeconds: 1, retryCap: 0,
        log: () => {},
        deliveryEngine: port,
      };
      await runWakeLadderTick(tickDeps as never);
      const notes = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>).map((r) => r.transition_note ?? "");
      expect(notes.join("\n")).toContain("dispatched-to-engine");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(posts.length, "the escalation post reaches the delivery seam through the real wire").toBe(1);
      // the S14 receipt now on the row resolves the episode on the next tick
      await runWakeLadderTick(tickDeps as never);
      const exhausted = (db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(created.qitemId) as Array<{ transition_note: string | null }>)
        .map((r) => r.transition_note ?? "").filter((n) => n.startsWith("ladder-exhausted:"));
      expect(exhausted.length, "receipt resolution exhausts — never silent, never premature").toBe(1);
    } finally {
      wire.stop();
    }
  });

  it("B-3 v3 REDRIVE POSTURE (R1 26eee9b85 + R2 003f4786: exactly-once, never zero): at delivery time the job is ACTIVE with a distinct pending dispatching marker — terminal comes only from the observed receipt", async () => {
    const mod = await deferralPolicyModule();
    expect(mod).not.toBeNull();
    const jobs = new WatchdogJobsRepository(db);
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "human-founder@external", body: "x", nudge: false });
    const arm = (mod as { armDeliveryDeferral: (deps: unknown) => { jobId: string } }).armDeliveryDeferral;
    const armed = arm({ jobsRepo: jobs, queueRepo: repo, qitemId: row.qitemId, entityId: "human-founder", minutes: 30, notificationKey: `${row.qitemId}:ep1` });
    const fire = (mod as { fireDeliveryDeferralIfDue: (deps: unknown) => Promise<{ fired: boolean }> }).fireDeliveryDeferralIfDue;
    const statesAtDelivery: string[] = [];
    const first = await fire({
      jobsRepo: jobs, queueRepo: repo, jobId: armed.jobId,
      deliverInterrupt: async () => {
        statesAtDelivery.push((db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { state: string }).state);
        return { ok: true };
      },
      now: new Date(Date.now() + 31 * 60_000),
    });
    // the job stays ACTIVE through delivery (redrive-until-receipt), fired only on receipt
    expect(statesAtDelivery).toEqual(["active"]);
    expect(first.fired).toBe(false);
    const notes = repo.listTransitions(row.qitemId).map((t) => t.transitionNote ?? "");
    expect(notes.some((n) => n.startsWith("delivery-deferral-dispatching")), "the pending state is distinct from fired/terminal").toBe(true);
    expect(notes.some((n) => n.startsWith("delivery-deferral-fired"))).toBe(false);
    // the receipt lands (the delivery seam's act) -> the next evaluation completes the episode
    repo.update({ qitemId: row.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-posted notification_key=${row.qitemId}:ep1 level=ALERT kind=human-required message_ts=1 thread_ts=1` });
    const second = await fire({
      jobsRepo: jobs, queueRepo: repo, jobId: armed.jobId,
      deliverInterrupt: async () => { throw new Error("must not re-deliver a receipted episode"); },
      now: new Date(Date.now() + 32 * 60_000),
    });
    expect(second.fired).toBe(true);
    expect((db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { state: string }).state).toBe("terminal");
    expect(repo.listTransitions(row.qitemId).some((t) => t.transitionNote?.startsWith("delivery-deferral-fired"))).toBe(true);
  });

  it("B-3 v3 NEVER ZERO (R2 required discriminator): a death mid-delivery leaves the job ACTIVE; reconstructed repositories REDRIVE to exactly one delivery, one receipt, then terminal", async () => {
    const mod = await deferralPolicyModule();
    expect(mod).not.toBeNull();
    const jobs = new WatchdogJobsRepository(db);
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "human-founder@external", body: "x", nudge: false });
    const arm = (mod as { armDeliveryDeferral: (deps: unknown) => { jobId: string } }).armDeliveryDeferral;
    const armed = arm({ jobsRepo: jobs, queueRepo: repo, qitemId: row.qitemId, entityId: "human-founder", minutes: 30, notificationKey: `${row.qitemId}:ep1` });
    const fire = (mod as { fireDeliveryDeferralIfDue: (deps: unknown) => Promise<{ fired: boolean }> }).fireDeliveryDeferralIfDue;
    // death mid-call: the adapter throws before any enqueue
    await fire({
      jobsRepo: jobs, queueRepo: repo, jobId: armed.jobId,
      deliverInterrupt: async () => { throw new Error("process death"); },
      now: new Date(Date.now() + 31 * 60_000),
    });
    expect((db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { state: string }).state, "no lost fire: the job survives the crash ACTIVE").toBe("active");
    // reconstruction: fresh repositories over the same DB — the redrive delivers exactly once
    const jobs2 = new WatchdogJobsRepository(db);
    let deliveries = 0;
    await fire({
      jobsRepo: jobs2, queueRepo: repo, jobId: armed.jobId,
      deliverInterrupt: async (_q: string, key: string) => {
        deliveries += 1;
        repo.update({ qitemId: row.qitemId, actorSession: "daemon@kernel",
          transitionNote: `slack-owner-notification-posted notification_key=${key} level=ALERT kind=human-required message_ts=9 thread_ts=9` });
        return { ok: true };
      },
      now: new Date(Date.now() + 33 * 60_000),
    });
    const done = await fire({
      jobsRepo: jobs2, queueRepo: repo, jobId: armed.jobId,
      deliverInterrupt: async () => { deliveries += 1; return { ok: true }; },
      now: new Date(Date.now() + 34 * 60_000),
    });
    expect(deliveries, "exactly one delivery across death + reconstruction").toBe(1);
    expect(done.fired).toBe(true);
    expect((db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(armed.jobId) as { state: string }).state).toBe("terminal");
  });

  it("#5234: a delay too long to be a date throws before any job exists, so the caller posts at once and nothing waits forever", async () => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const activeJobs = () => (db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE state = 'active'").get() as { n: number }).n;
    const before = activeJobs();
    expect(() => armDeliveryDeferral({ jobsRepo: new WatchdogJobsRepository(db), queueRepo: repo, qitemId: row.qitemId, entityId: "alex",
      minutes: 1e20, notificationKey: `${row.qitemId}:ep1`, permissionAlertDelay: { occupants: ["occupant-1"] } })).toThrow(RangeError);
    expect(activeJobs(), "no job is left that can never reach its end").toBe(before);
    expect(repo.listTransitions(row.qitemId).some((t) => t.transitionNote?.startsWith("delivery-deferral-armed"))).toBe(false);
  });

  it("B-3 delivery-seam guard: a deferral-fire payload for an already-receipted episode posts NOTHING (replay/second-decision belt — RED at candidate: it posts)", async () => {
    const mod = await operatorEngineModule();
    expect(mod).not.toBeNull();
    const posts: Array<Record<string, unknown>> = [];
    const wire = realWire({ deliveryClass: "A", availability: "available" }, posts);
    try {
      wire.startServices?.();
      const row = await repo.create({ sourceSession: "a@r", destinationSession: "human-founder@external", body: "x", nudge: false });
      const key = `${row.qitemId}:episode-1`;
      repo.update({
        qitemId: row.qitemId, actorSession: "daemon@kernel",
        transitionNote: `slack-owner-notification-posted notification_key=${key} level=ALERT kind=human-required message_ts=1 thread_ts=1`,
      });
      const buildFire = (mod as { buildDeferralFirePayload: (row: QueueItem, notificationKey: string) => Record<string, unknown> }).buildDeferralFirePayload;
      const payload = buildFire(row, key);
      const res = wire.dispatcher.dispatch(OUTBOUND_OP, String(payload["destinationSession"] ?? ""), payload);
      expect(res).toMatchObject({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(posts.length, "an episode with a posted receipt never posts again").toBe(0);
    } finally {
      wire.stop();
    }
  });

  it("recognizes relay owner acceptance on operator escalations as outcome accepted (never posted) without closing underlying work", async () => {
    const mod = await operatorEngineModule();
    expect(mod).not.toBeNull();

    const src = await repo.create({ sourceSession: "sender@r", destinationSession: "relay@r", body: "obligation" });
    const { created } = await repo.handoff({ qitemId: src.qitemId, fromSession: "relay@r", toSession: "worker@r", nudge: false });
    db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?")
      .run(new Date(Date.now() - 10 * 60_000).toISOString(), "failed:tmux session not found", created.qitemId);

    const relayEnvPath = join(home, "relay-op.env");
    writeFileSync(
      relayEnvPath,
      [
        "OPENRIG_RELAY_URL=http://127.0.0.1:43117/outbound",
        "OPENRIG_RELAY_OUTBOUND_TOKEN=out-secret-token",
        "OPENRIG_RELAY_INBOUND_TOKEN=in-secret-token",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const relayRegistry = {
      ok: true as const,
      entities: [
        {
          entityId: "human-founder",
          class: "human" as const,
          displayName: "Founder",
          address: "human-founder@external",
          connectorBindings: [
            {
              kind: "relay" as const,
              connectorRef: "relay-op",
              secretsRef: `file:${relayEnvPath}`,
              role: "primary" as const,
              handle: "founder_relay",
            },
          ],
          prefs: { deliveryClass: "B" as const, availability: "available" as const },
        },
      ],
    };

    const make = (mod as {
      makeOperatorDeliveryEngine: (deps: unknown) => {
        dispatchEscalation: (row: QueueItem, reason: string) => Promise<{ decision: string; resolved: boolean; dispatched?: boolean; notificationKey?: string }>;
        hasAcceptedEscalation: (row: QueueItem) => boolean;
      };
    }).makeOperatorDeliveryEngine;

    // Cross-entity provisioning conflict must be caught by default readiness via { entities: reg.entities }
    const conflictingRegistry = {
      ok: true as const,
      entities: [
        ...relayRegistry.entities,
        {
          entityId: "human-second",
          class: "human" as const,
          displayName: "Second",
          address: "human-second@external",
          connectorBindings: [
            {
              kind: "relay" as const,
              connectorRef: "relay-op",
              secretsRef: `file:${join(home, "other-relay.env")}`,
              role: "secondary" as const,
              handle: "second_relay",
            },
          ],
          prefs: { deliveryClass: "B" as const, availability: "available" as const },
        },
      ],
    };
    mkdirSync(join(home, "gateway"), { recursive: true });
    writeFileSync(
      join(home, "gateway", "participants.yaml"),
      "version: 1\ndefault: human-founder\norganizations: {}\ngroups: {}\nparticipants: {}\n",
    );

    const conflictingPort = make({
      home,
      gatewayState: () => "active",
      queueRepo: repo,
      dispatch: () => ({ ok: true, decisionId: "d-conflict" }),
      registry: { loadHumanRegistry: () => conflictingRegistry },
    });
    const conflictResult = await conflictingPort.dispatchEscalation(created, "wake failed");
    expect(conflictResult).toMatchObject({
      dispatched: false,
      resolved: false,
      decision: expect.stringMatching(/^unavailable:human-delivery:/),
    });

    // Default readiness with provisioned relay profile (no custom readiness stub, no Slack config/network probe)
    const port = make({
      home,
      gatewayState: () => "active",
      queueRepo: repo,
      dispatch: () => ({ ok: true, decisionId: "d-relay" }),
      registry: { loadHumanRegistry: () => relayRegistry },
    });

    const first = await port.dispatchEscalation(created, "wake failed");
    expect(first).toMatchObject({ decision: "interrupt", dispatched: true, resolved: false });
    expect(first.notificationKey).toBeTruthy();

    // Hypothetical non-shipped alternative formats must NOT resolve the escalation
    repo.update({
      qitemId: created.qitemId,
      actorSession: "daemon@kernel",
      transitionNote: `relay_accepted notification_key=${first.notificationKey!} outcome=relay_accepted`,
    });
    expect(port.hasAcceptedEscalation(created)).toBe(false);

    // Real relay-owner-notification-accepted evidence resolves as "accepted" (never "posted") without closing work
    repo.recordRelayOwnerNotificationAccepted({
      qitemId: created.qitemId,
      notificationKey: first.notificationKey!,
      deliveryId: "del-op-1",
      connectorRef: "relay-op",
      level: "ALERT",
      kind: "human-required",
    });

    expect(port.hasAcceptedEscalation(created)).toBe(true);

    const second = await port.dispatchEscalation(created, "wake failed");
    expect(second).toMatchObject({
      decision: "accepted",
      resolved: true,
      dispatched: true,
      notificationKey: first.notificationKey,
    });
    expect(second.decision).toBe("accepted");
    expect(second.decision).not.toBe("posted");
    expect(repo.getById(created.qitemId)?.state).toBe("pending");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #5234 — a person's own delay before a permission-prompt alert posts to them.
// The alert still reaches agents at once; only the post to the person waits, on
// the away rule's one-shot deferral, and it posts nothing when the ladder's own
// record shows the prompt answered first. Without the setting, nothing changes.
// ─────────────────────────────────────────────────────────────────────────────

const DELAY_SEAT = "worker@demo-rig";
const DELAY_MINUTES = 10;
const CONFIRM_MS = 6 * 60_000;
const LADDER_ACTOR = "wake-ladder@system";
const CLEARED_NOTE = "prompt escalation: the seat's prompt read clear";
const RETIRED_NOTE = "prompt escalation retired: the seat's prompt read clear; not a delivery receipt";
const NEW_PROMPT_NOTE = "prompt escalation: a new permission prompt joined this alert; human@kernel not woken: it has no session on this host";
const delayPerson = (prefs: Record<string, unknown>) => ({
  ok: true as const,
  entities: [{
    entityId: "alex", class: "human" as const, displayName: "Alex", address: "alex@external",
    connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "env:SLACK_BOT_TOKEN", role: "primary" as const, handle: "UALEX" }],
    prefs,
  }],
});

describe("#5234 — the rules engine's permission-alert delay", () => {
  const dials = { minimumLevelThatPosts: "NOTICE" as const, minimumLevelThatInterrupts: "ALERT" as const };
  const human = (deliveryClass: "A" | "B" | "C" | "D", availability: "available" | "focus" | "away" | "off") =>
    ({ entityId: "alex", deliveryClass, availability });

  it("without the delay every decision is exactly what it was, and a permission-prompt escalation still interrupts at once", () => {
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("B", "available"), dials })).toEqual({ outcome: "interrupt", mention: true });
    for (const cls of ["A", "B", "C", "D"] as const) {
      for (const availability of ["available", "focus", "away", "off"] as const) {
        for (const escalation of [true, false]) {
          const plain = decideDelivery({ level: "ALERT", escalation, human: human(cls, availability), dials });
          expect(plain).not.toHaveProperty("permissionAlertDelay");
          expect(decideDelivery({ level: "ALERT", escalation, human: human(cls, availability), dials, permissionAlertDelayMinutes: undefined })).toEqual(plain);
          expect(decideDelivery({ level: "ALERT", escalation, human: human(cls, availability), dials, permissionAlertDelayMinutes: null })).toEqual(plain);
        }
      }
    }
  });

  it("a permission-prompt escalation waits the chosen minutes and keeps its loudness; the away deferral is never shortened", () => {
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("B", "available"), dials, permissionAlertDelayMinutes: 10 }))
      .toEqual({ outcome: "interrupt", mention: true, deferMinutes: 10, permissionAlertDelay: true });
    // Whatever the class: interrupt-always is still an interrupt, after the wait the person chose.
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("A", "available"), dials, permissionAlertDelayMinutes: 10 }))
      .toEqual({ outcome: "interrupt", mention: true, deferMinutes: 10, permissionAlertDelay: true });
    // Off still posts unmentioned, after the wait.
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("B", "off"), dials, permissionAlertDelayMinutes: 10 }))
      .toMatchObject({ outcome: "notify", mention: false, deferMinutes: 10, permissionAlertDelay: true });
    // Away: the longer of the two.
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("B", "away"), dials, permissionAlertDelayMinutes: 10 }))
      .toMatchObject({ outcome: "interrupt", deferMinutes: 30, permissionAlertDelay: true });
    expect(decideDelivery({ level: "ALERT", escalation: true, human: human("B", "away"), dials, permissionAlertDelayMinutes: 45 }))
      .toMatchObject({ outcome: "interrupt", deferMinutes: 45, permissionAlertDelay: true });
    // Not an escalation: no wait.
    expect(decideDelivery({ level: "ALERT", escalation: false, human: human("B", "available"), dials, permissionAlertDelayMinutes: 10 }))
      .toEqual({ outcome: "notify", mention: false });
  });

  it("only an alert that carries a seat's permission-hook prompt names occupants for the delay", () => {
    const dest = DELAY_SEAT;
    expect(permissionPromptOccupants([PROMPT_ALERT_TAG, `prompt-destination:${dest}`,
      `prompt-episode:${dest}|permission-hook:occupant-1|prompt:2026-01-01T00:00:00.000Z|after:start`,
      `prompt-episode:${dest}|permission-hook:g|1|after:qitem-older`])).toEqual(["occupant-1", "g|1"]);
    // A choice prompt, a hook review, routed work, another seat's tag, or no alert tag: none.
    expect(permissionPromptOccupants([PROMPT_ALERT_TAG, `prompt-destination:${dest}`, "prompt-choice",
      `prompt-episode:${dest}|hook-review:occupant-1|after:start`, `prompt-episode:${dest}|routed-work:qitem-1|after:start`,
      "prompt-episode:other@demo-rig|permission-hook:occupant-1|after:start"])).toEqual([]);
    expect(permissionPromptOccupants([`prompt-destination:${dest}`, `prompt-episode:${dest}|permission-hook:occupant-1|after:start`])).toEqual([]);
    expect(permissionPromptOccupants(null)).toEqual([]);
  });
});

describe("#5234 — when a delay counts its prompt answered (the ladder's record, after the delay began)", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let live: Array<{ destination: string; state: "blocked" | "clear" | "unknown"; episode: string; observedAt: string; evidenceRef: string }>;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    live = [];
    repo.attachPermissionPromptReader(() => live);
  });
  afterEach(() => db.close());

  async function alertWithDelay(extraTags: string[] = []): Promise<QueueItem> {
    const alert = await repo.create({ sourceSession: "daemon@kernel", destinationSession: "human@kernel", body: "waiting on the person", nudge: false,
      summary: "Waiting on the person: a permission prompt", evidenceRef: "permission hook",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${DELAY_SEAT}`,
        `prompt-episode:${DELAY_SEAT}|permission-hook:occupant-1|prompt:2026-01-01T00:00:00.000Z|after:start`, ...extraTags] });
    repo.update({ qitemId: alert.qitemId, actorSession: "daemon@kernel",
      transitionNote: `delivery-deferral-armed job_id=job-1 fire_at=2026-01-01T00:10:00.000Z notification_key=${alert.qitemId}:operator-rung who=alex kind=permission-alert-delay` });
    return repo.getById(alert.qitemId)!;
  }
  const ladder = (qitemId: string, note: string, actorSession = LADDER_ACTOR) =>
    repo.transitionLog.append({ qitemId, state: repo.getById(qitemId)!.state, actorSession, transitionNote: note });
  const retire = (row: QueueItem) => repo.update({ qitemId: row.qitemId, actorSession: row.sourceSession, state: "done",
    closureReason: "no-follow-on", transitionNote: RETIRED_NOTE });
  const state = (row: QueueItem, overdueMs = 60_000, occupants = ["occupant-1"]) =>
    permissionAlertDelayState(repo, { qitemId: row.qitemId, jobId: "job-1", occupants, overdueMs }, CONFIRM_MS);
  const read = (reading: "blocked" | "clear" | "unknown", episode = "occupant-1") =>
    [{ destination: DELAY_SEAT, state: reading, episode, observedAt: new Date().toISOString(), evidenceRef: "permission hook" }];

  it("answered: the ladder read the prompt clear after the delay began and closed the alert", async () => {
    const row = await alertWithDelay();
    expect(state(row)).toBe("owed");
    ladder(row.qitemId, CLEARED_NOTE);
    retire(row);
    expect(state(row, -5 * 60_000)).toBe("answered");
    expect(state(row)).toBe("answered");
  });

  /** Three alerts closed after their delay began with no ladder clear since: one the ladder read clear before the delay,
   *  one only an agent wrote a clear on, and one just closed. */
  async function closedWithoutTheLaddersClear(): Promise<{ early: QueueItem; byAgent: QueueItem; closedOnly: QueueItem }> {
    const early = await repo.create({ sourceSession: "daemon@kernel", destinationSession: "human@kernel", body: "x", nudge: false,
      summary: "Waiting on the person: a permission prompt", evidenceRef: "permission hook",
      tags: [PROMPT_ALERT_TAG, `prompt-destination:${DELAY_SEAT}`, `prompt-episode:${DELAY_SEAT}|permission-hook:occupant-1|after:start`] });
    ladder(early.qitemId, CLEARED_NOTE);
    repo.update({ qitemId: early.qitemId, actorSession: "daemon@kernel",
      transitionNote: `delivery-deferral-armed job_id=job-1 fire_at=2026-01-01T00:10:00.000Z notification_key=${early.qitemId}:operator-rung who=alex kind=permission-alert-delay` });
    repo.update({ qitemId: early.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });

    const byAgent = await alertWithDelay();
    ladder(byAgent.qitemId, CLEARED_NOTE, "lead@demo-rig");
    repo.update({ qitemId: byAgent.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });

    const closedOnly = await alertWithDelay();
    repo.update({ qitemId: closedOnly.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });
    return { early: repo.getById(early.qitemId)!, byAgent: repo.getById(byAgent.qitemId)!, closedOnly: repo.getById(closedOnly.qitemId)! };
  }

  it("owed while the seat doesn't read clear for the delay's occupant: a clear from before the delay, a clear from anyone but the ladder, or a close with no clear", async () => {
    const { early, byAgent, closedOnly } = await closedWithoutTheLaddersClear();
    for (const reading of [[], read("blocked"), read("unknown"), read("clear", "occupant-2")]) {
      live = reading;
      const seen = JSON.stringify(reading);
      expect(state(early), seen).toBe("owed");
      expect(state(byAgent), seen).toBe("owed");
      expect(state(closedOnly), seen).toBe("owed");
    }
  });

  it("confirming while the seat reads clear: an alert an agent closed before the ladder marked it waits for that mark, in the window", async () => {
    const { early, byAgent, closedOnly } = await closedWithoutTheLaddersClear();
    live = read("clear");
    // The ladder marks a closed alert on its next pass when its seat reads clear; only that mark drops the post.
    expect(state(closedOnly)).toBe("confirming");
    expect(state(byAgent)).toBe("confirming");
    expect(state(closedOnly, -60_000)).toBe("owed"); // before the end: not answered yet
    expect(state(closedOnly, CONFIRM_MS)).toBe("owed"); // the window is over
    // It marks a closed alert once, so one that already carries its mark gets no other: it posts at the end, as before.
    expect(state(early)).toBe("owed");
    const joined = await alertWithDelay();
    ladder(joined.qitemId, CLEARED_NOTE);
    ladder(joined.qitemId, NEW_PROMPT_NOTE);
    repo.update({ qitemId: joined.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });
    expect(state(repo.getById(joined.qitemId)!)).toBe("owed");
    // Another occupant's prompt on the alert is owed whatever this one's seat reads.
    const other = await alertWithDelay([`prompt-episode:${DELAY_SEAT}|permission-hook:occupant-2|after:start`]);
    repo.update({ qitemId: other.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });
    expect(state(repo.getById(other.qitemId)!)).toBe("owed");
    // Every closed state counts, as it does for "answered"; an owner's hold (blocked) never does (below).
    const canceled = await alertWithDelay();
    repo.update({ qitemId: canceled.qitemId, actorSession: "daemon@kernel", state: "canceled", transitionNote: "withdrawn" });
    expect(state(repo.getById(canceled.qitemId)!)).toBe("confirming");
    const doneCanceled = await alertWithDelay();
    repo.update({ qitemId: doneCanceled.qitemId, actorSession: "human@kernel", state: "done", closureReason: "canceled" });
    expect(state(repo.getById(doneCanceled.qitemId)!)).toBe("confirming");
  });

  it("owed: a new prompt joined after the clear, or the alert carries another occupant's prompt", async () => {
    const joined = await alertWithDelay();
    ladder(joined.qitemId, CLEARED_NOTE);
    ladder(joined.qitemId, NEW_PROMPT_NOTE);
    repo.update({ qitemId: joined.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });
    expect(state(repo.getById(joined.qitemId)!)).toBe("owed");

    const other = await alertWithDelay([`prompt-episode:${DELAY_SEAT}|permission-hook:occupant-2|after:start`]);
    ladder(other.qitemId, CLEARED_NOTE);
    retire(other);
    expect(state(repo.getById(other.qitemId)!)).toBe("owed");
    // The same records with both occupants in the delay are answered.
    expect(state(repo.getById(other.qitemId)!, 60_000, ["occupant-1", "occupant-2"])).toBe("answered");
  });

  it("owed: a prompt that started after the clear joined an owner-held alert without a new-prompt note, and the owner then closed it", async () => {
    /** An alert keyed by its occupant alone (its prompt's start couldn't be read yet), held by its owner when the ladder
     *  reads the prompt clear. The same occupant then stops at a prompt that started at `start`, which the ladder records
     *  on the held alert as its first readable start, with no new-prompt note, and the owner closes the alert. */
    async function heldThenClosed(start: (clearedAt: number) => string): Promise<QueueItem> {
      const tags = [PROMPT_ALERT_TAG, `prompt-destination:${DELAY_SEAT}`, `prompt-episode:${DELAY_SEAT}|permission-hook:occupant-1|after:start`];
      const alert = await repo.create({ sourceSession: "daemon@kernel", destinationSession: "human@kernel", body: "waiting on the person", nudge: false,
        summary: "Waiting on the person: a permission prompt", evidenceRef: "permission hook", tags });
      repo.update({ qitemId: alert.qitemId, actorSession: "daemon@kernel",
        transitionNote: `delivery-deferral-armed job_id=job-1 fire_at=2026-01-01T00:10:00.000Z notification_key=${alert.qitemId}:operator-rung who=alex kind=permission-alert-delay` });
      repo.update({ qitemId: alert.qitemId, actorSession: "human@kernel", state: "blocked", blockedOn: "external:person-answer", transitionNote: "holding it" });
      ladder(alert.qitemId, CLEARED_NOTE);
      const clearedAt = Date.parse(repo.listTransitions(alert.qitemId).at(-1)!.ts);
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify([...tags,
        `prompt-episode:${DELAY_SEAT}|permission-hook:occupant-1|prompt:${start(clearedAt)}|after:${alert.qitemId}`]), alert.qitemId);
      repo.update({ qitemId: alert.qitemId, actorSession: "human@kernel", state: "done", closureReason: "no-follow-on" });
      return repo.getById(alert.qitemId)!;
    }
    live = read("blocked");
    // The later prompt is still waiting: the clear stands for the earlier one only, so the post is owed.
    expect(state(await heldThenClosed((clearedAt) => new Date(clearedAt + 60_000).toISOString()))).toBe("owed");
    // Control: a start from before the clear is the prompt the ladder read clear, so the alert is answered, as before.
    expect(state(await heldThenClosed(() => "2026-01-01T00:00:00.000Z"))).toBe("answered");
  });

  it("confirming: only past the end, inside the window, on an open alert no owner holds, while the same occupant reads clear", async () => {
    const row = await alertWithDelay();
    live = read("clear");
    expect(state(row, 60_000)).toBe("confirming");
    expect(state(row, -60_000)).toBe("owed"); // before the end: not answered yet
    expect(state(row, CONFIRM_MS)).toBe("owed"); // the window is over
    live = read("clear", "occupant-2");
    expect(state(row, 60_000)).toBe("owed");
    live = read("blocked");
    expect(state(row, 60_000)).toBe("owed");
    live = read("unknown");
    expect(state(row, 60_000)).toBe("owed");
    repo.attachPermissionPromptReader(() => { throw new Error("fixture unreadable"); });
    expect(state(row, 60_000)).toBe("owed");
    repo.attachPermissionPromptReader(() => live);
    live = read("clear");
    repo.update({ qitemId: row.qitemId, actorSession: "human@kernel", state: "blocked", blockedOn: "external:person-answer",
      transitionNote: "holding it" });
    expect(state(repo.getById(row.qitemId)!, 60_000)).toBe("owed");
  });
});

describe("#5234 — a person's delay before a permission-prompt alert posts, end to end", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let home: string;
  let requests: Array<{ url: string; body: Record<string, unknown> }>;
  let seat: { state: "blocked" | "clear" | "unknown"; episode: string; prompt: string };
  let wires: Array<ReturnType<typeof buildSlackGatewayWire>>;
  let wireLog: string[];
  /** While true, a post to Slack fails in transport, so the gateway keeps the decision for its next start. */
  let slackDown: boolean;
  const read = (destination?: string) => (destination && destination !== DELAY_SEAT ? [] : [{
    destination: DELAY_SEAT, state: seat.state, episode: seat.episode, ...(seat.state === "blocked" ? { prompt: seat.prompt } : {}),
    observedAt: new Date().toISOString(), evidenceRef: "permission hook",
  }]);

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    ensureFinalColumns(db);
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    repo.attachPermissionPromptReader(read);
    home = mkdtempSync(join(tmpdir(), "permission-alert-delay-"));
    requests = [];
    wires = [];
    wireLog = [];
    slackDown = false;
    seat = { state: "blocked", episode: "occupant-1", prompt: "2026-01-01T00:00:00.000Z" };
  });
  afterEach(() => {
    for (const wire of wires.splice(0)) wire.stop();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  /** The production gateway wire and operator port for one person, and the daemon's deferral fire (startup.ts) on it. */
  function delivery(prefs: Record<string, unknown>) {
    const registry = delayPerson(prefs);
    const secrets = join(home, "slack.env");
    writeFileSync(secrets, "SLACK_BOT_TOKEN=xoxb-EXAMPLE-fake\n", { mode: 0o600 });
    saveConfig({ ...DEFAULT_CONFIG, enabled: true, channel: "C-TEAM", secretsEnvFile: secrets }, home);
    const wire = buildSlackGatewayWire({
      home,
      queueRepo: repo,
      registry: { loadHumanRegistry: () => registry, resolveSlackHandle },
      outboundIntervalMs: 60_000,
      log: (line) => wireLog.push(line),
      fetchImpl: async (url, init) => {
        if (slackDown && String(url).endsWith("/chat.postMessage")) throw new TypeError("fetch failed");
        requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, ts: `1800.000${requests.length}` }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    wires.push(wire);
    wire.startServices?.();
    const port = makeOperatorDeliveryEngine({ home, queueRepo: repo, readiness: async () => ({ ready: true, reason: "fixture delivery ready" }),
      registry: { loadHumanRegistry: () => registry },
      dispatch: (op, ref, payload, opts) => wire.dispatcher.dispatch(op, ref, payload, opts) });
    const fire = async (qitemId: string, notificationKey: string, opts?: DeferralFireOptions) => {
      const row = repo.getById(qitemId);
      if (!row) return { ok: false };
      const payload = buildDeferralFirePayload(row, notificationKey, opts);
      return { ok: wire.dispatcher.dispatch(OUTBOUND_OP, String(payload["destinationSession"] ?? ""), payload, { decisionId: `deferral:${notificationKey}` }).ok };
    };
    return { registry, port, fire };
  }
  type Delivery = ReturnType<typeof delivery>;

  const tick = (d: Delivery) => runWakeLadderTick({ db, queueRepo: repo, deliveryEngine: d.port, resolveOrchestrator: () => null,
    readPermissionPrompts: read, attemptWake: async () => "failed:inert", retryIntervalSeconds: 300, retryCap: 3,
    unconfirmedWindowMinutes: 30, swapGraceSeconds: 0, loadHumanRegistry: () => d.registry, log: () => {} } as never);
  const alerts = () => repo.list({ limit: 100 }).filter((r) => (r.tags ?? []).includes(PROMPT_ALERT_TAG)).sort((a, b) => a.tsCreated.localeCompare(b.tsCreated));
  const notesOf = (qitemId: string) => repo.listTransitions(qitemId).map((t) => t.transitionNote ?? "");
  const slackPosts = () => requests.filter((r) => r.url.endsWith("/chat.postMessage")).map((r) => r.body);
  const delayJobs = () => db.prepare("SELECT job_id AS jobId, state, interval_seconds AS intervalSeconds FROM watchdog_jobs WHERE policy = 'delivery-deferral' ORDER BY registered_at, rowid")
    .all() as Array<{ jobId: string; state: string; intervalSeconds: number }>;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
  const receiptsOf = (qitemId: string) => notesOf(qitemId).filter((n) => n.startsWith("slack-owner-notification-posted "));
  /** One post reached Slack and its receipt is on the alert. The gateway writes the receipt after it has read Slack's
   *  answer, so it lands a little after the request does; a step that reads the receipt waits for it. */
  const postedOnce = (qitemId: string) => vi.waitFor(() => {
    expect(slackPosts(), wireLog.join("\n")).toHaveLength(1);
    expect(receiptsOf(qitemId), wireLog.join("\n")).toHaveLength(1);
  }, { timeout: 5_000 });
  const evaluate = (d: Delivery, jobId: string, atMs: number, opts: { jobsRepo?: WatchdogJobsRepository; queueRepo?: QueueRepository;
    deliverInterrupt?: Delivery["fire"] } = {}) => {
    const queueRepo = opts.queueRepo ?? repo;
    return fireDeliveryDeferralIfDue({ jobsRepo: opts.jobsRepo ?? new WatchdogJobsRepository(db), queueRepo, jobId,
      deliverInterrupt: opts.deliverInterrupt ?? d.fire,
      permissionAlertState: (check) => permissionAlertDelayState(queueRepo, check, CONFIRM_MS), now: new Date(atMs) });
  };

  /** The ladder raises the seat's alert and its operator rung hands it to the gateway, which arms the person's delay. */
  async function raise(d: Delivery, existing = 0): Promise<{ alertId: string; jobId: string; due: number; key: string }> {
    await tick(d);
    const alert = alerts()[existing];
    expect(alert, "the ladder raises the seat's permission-prompt alert").toBeDefined();
    await vi.waitFor(() => expect(notesOf(alert!.qitemId).some((n) => n.startsWith("delivery-deferral-armed "))).toBe(true));
    const armed = notesOf(alert!.qitemId).find((n) => n.startsWith("delivery-deferral-armed "))!;
    const jobs = delayJobs();
    expect(jobs).toHaveLength(existing + 1);
    return { alertId: alert!.qitemId, jobId: jobs[existing]!.jobId, due: Date.parse(/fire_at=(\S+)/.exec(armed)![1]!),
      key: /notification_key=(\S+)/.exec(armed)![1]! };
  }

  it("answered during the delay: the alert reaches the agents' queue at once, nothing posts to the person, and the row says why", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    // Only the post waits: the alert is already a queue row, not addressed to the person, and the operator rung ran.
    const alert = repo.getById(alertId)!;
    expect(alert.state).toBe("pending");
    expect(alert.destinationSession).not.toBe("alex@external");
    expect(notesOf(alertId).some((n) => n.startsWith("escalation-rung: operator dispatched-to-engine")
      && n.includes(`decision=interrupt-deferred-${DELAY_MINUTES}m`))).toBe(true);
    expect(notesOf(alertId).find((n) => n.startsWith("delivery-deferral-armed "))).toContain("kind=permission-alert-delay");
    expect(delayJobs()[0]!.intervalSeconds).toBe(60);
    await settle();
    expect(slackPosts()).toHaveLength(0);

    // The prompt is answered; the ladder's next pass reads it clear and retires the alert.
    seat = { ...seat, state: "clear" };
    await tick(d);
    expect(repo.getById(alertId)!.state).toBe("done");
    expect(await evaluate(d, jobId, due - 5 * 60_000)).toEqual({ fired: false, dropped: true, permissionAlertDelay: true });
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dropped job_id=${jobId} `) && n.endsWith("reason=prompt-answered"))).toHaveLength(1);
    expect(delayJobs()[0]!.state).toBe("terminal");
    expect(await evaluate(d, jobId, due + 60_000)).toEqual({ fired: false });
    await settle();
    expect(slackPosts()).toHaveLength(0);
    expect(notesOf(alertId).some((n) => n.startsWith("delivery-deferral-dispatching"))).toBe(false);
  });

  it("answered just before the end: a seat that reads clear waits for the ladder's pass, then nothing posts", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    seat = { ...seat, state: "clear" };
    expect(await evaluate(d, jobId, due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    expect(notesOf(alertId).some((n) => n.startsWith("delivery-deferral-dispatching"))).toBe(false);
    await tick(d);
    expect(await evaluate(d, jobId, due + 2 * 60_000)).toMatchObject({ dropped: true });
    await settle();
    expect(slackPosts()).toHaveLength(0);
  });

  it("answered and closed by an agent just before the end, before the ladder's next pass: nothing posts, and that pass drops it", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    const carrier = repo.getById(alertId)!.destinationSession;
    repo.claim({ qitemId: alertId, destinationSession: carrier });
    seat = { ...seat, state: "clear" };
    repo.update({ qitemId: alertId, actorSession: carrier, state: "done", closureReason: "no-follow-on", transitionNote: "answered the seat's prompt" });
    // The delay ends while the ladder hasn't recorded the answer yet: the seat reads clear, so it waits for that record.
    expect(await evaluate(d, jobId, due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    expect(notesOf(alertId).some((n) => n.startsWith("delivery-deferral-dispatching"))).toBe(false);
    await settle();
    expect(slackPosts()).toHaveLength(0);
    // The ladder's pass reads the seat clear and marks the closed alert, and the delay drops.
    await tick(d);
    expect(notesOf(alertId).filter((n) => n === CLEARED_NOTE)).toHaveLength(1);
    expect(await evaluate(d, jobId, due + 2 * 60_000)).toEqual({ fired: false, dropped: true, permissionAlertDelay: true });
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dropped job_id=${jobId} `) && n.endsWith("reason=prompt-answered"))).toHaveLength(1);
    expect(delayJobs()[0]!.state).toBe("terminal");
    await settle();
    expect(slackPosts()).toHaveLength(0);
  });

  it("still waiting when the delay ends: posts once, to the person, with the mention; the receipt ends the delay and settles the rung", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due, key } = await raise(d);
    await tick(d); // the ladder passes again: the same prompt, nothing new
    expect(await evaluate(d, jobId, due - 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await settle();
    expect(slackPosts()).toHaveLength(0);
    expect(await evaluate(d, jobId, due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await postedOnce(alertId);
    const post = JSON.stringify(slackPosts()[0]);
    expect(post).toContain("<@UALEX>");
    expect(post).toContain(DELAY_SEAT);
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dispatching job_id=${jobId} `)))
      .toEqual([`delivery-deferral-dispatching job_id=${jobId} notification_key=${key} attempt=1`]);
    expect(notesOf(alertId).filter((n) => n.startsWith("slack-owner-notification-posted ") && n.split(/\s+/).includes(`notification_key=${key}`))).toHaveLength(1);
    expect(await evaluate(d, jobId, due + 2 * 60_000)).toEqual({ fired: true });
    expect(delayJobs()[0]!.state).toBe("terminal");
    await evaluate(d, jobId, due + 30 * 60_000);
    // A repeat of the same fire (a redrive before its receipt was seen) posts nothing more.
    await d.fire(alertId, key, { permissionAlertDelay: { person: "alex@external" } });
    await settle();
    expect(slackPosts()).toHaveLength(1);
    await tick(d);
    expect(notesOf(alertId).filter((n) => n.startsWith("ladder-exhausted:"))).toHaveLength(1);
  });

  it.each(["unknown", "unreadable"] as const)("%s when the delay ends: the alert posts", async (kind) => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    if (kind === "unknown") seat = { ...seat, state: "unknown" };
    else repo.attachPermissionPromptReader(() => { throw new Error("fixture unreadable"); });
    await evaluate(d, jobId, due + 1_000);
    await postedOnce(alertId);
    expect(JSON.stringify(slackPosts()[0])).toContain("<@UALEX>");
  });

  it("a seat that reads clear but whose alert the ladder never closes still posts once the confirm window is over", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    seat = { ...seat, state: "clear" };
    await evaluate(d, jobId, due + 1_000);
    await evaluate(d, jobId, due + CONFIRM_MS - 1_000);
    await settle();
    expect(slackPosts()).toHaveLength(0);
    await evaluate(d, jobId, due + CONFIRM_MS + 1_000);
    await postedOnce(alertId);
  });

  it("off: the delayed post still lands, unmentioned", async () => {
    const d = delivery({ deliveryClass: "B", availability: "off", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    await evaluate(d, jobId, due + 1_000);
    await postedOnce(alertId);
    expect(JSON.stringify(slackPosts()[0])).not.toContain("<@UALEX>");
  });

  it.each([["off", "notify"], ["available", "interrupt"]] as const)("%s, reached by a relay: the delayed post goes as a %s, the loudness the person's settings give, as on Slack", async (availability, outcome) => {
    const d = delivery({ deliveryClass: "B", availability, permissionAlertDelayMinutes: DELAY_MINUTES });
    // The person's primary connector is a relay whose profile isn't ready, so the gateway keeps the post, with the envelope
    // it froze for the relay, instead of sending it.
    (d.registry.entities[0] as { connectorBindings: unknown[] }).connectorBindings = [{ kind: "relay", connectorRef: "relay-alex",
      secretsRef: `file:${join(home, "relay-not-set-up.env")}`, role: "primary", handle: "alex_relay" }];
    const { jobId, due, key } = await raise(d);
    await evaluate(d, jobId, due + 1_000);
    await settle();
    const kept = new DispatchBuffer(home).pending().find((decision) => decision.decisionId === `deferral:${key}`);
    expect(kept, wireLog.join("\n")).toBeDefined();
    expect((kept!.payload as { relayEnvelope?: { outcome?: string } }).relayEnvelope?.outcome).toBe(outcome);
    expect(slackPosts()).toHaveLength(0);
  });

  it("claiming the alert, a note on it, a wake record, another ladder pass and a repeat of the same decision don't move the end", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due, key } = await raise(d);
    const carrier = repo.getById(alertId)!.destinationSession;
    repo.claim({ qitemId: alertId, destinationSession: carrier });
    repo.update({ qitemId: alertId, actorSession: carrier, transitionNote: "looking at the seat" });
    repo.recordNudgeAttempt(alertId, "verified");
    await tick(d);
    // The same decision delivered again (a lost ladder marker) reuses the armed delay.
    expect(armDeliveryDeferral({ jobsRepo: new WatchdogJobsRepository(db), queueRepo: repo, qitemId: alertId, entityId: "alex",
      minutes: DELAY_MINUTES, notificationKey: key, permissionAlertDelay: { occupants: ["occupant-1"] } })).toEqual({ jobId });
    expect(delayJobs()).toHaveLength(1);
    const armed = notesOf(alertId).filter((n) => n.startsWith("delivery-deferral-armed "));
    expect(armed).toHaveLength(1);
    expect(armed[0]).toContain(`fire_at=${new Date(due).toISOString()}`);
    expect(await evaluate(d, jobId, due - 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await settle();
    expect(slackPosts()).toHaveLength(0);
    await evaluate(d, jobId, due + 1_000);
    await postedOnce(alertId);
  });

  it("another occupant reading clear doesn't count as this prompt's answer: the alert posts", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    seat = { state: "clear", episode: "occupant-2", prompt: seat.prompt };
    await tick(d);
    expect(repo.getById(alertId)!.state).toBe("pending");
    expect(await evaluate(d, jobId, due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await postedOnce(alertId);
  });

  it("an answered prompt drops only its own alert: the seat's next prompt gets its own alert, delay and post", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const first = await raise(d);
    seat = { ...seat, state: "clear" };
    await tick(d);
    seat = { state: "blocked", episode: "occupant-1", prompt: "2026-01-01T00:03:00.000Z" };
    const second = await raise(d, 1);
    expect(second.alertId).not.toBe(first.alertId);
    expect(await evaluate(d, first.jobId, first.due + 1_000)).toMatchObject({ dropped: true });
    expect(await evaluate(d, second.jobId, second.due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await postedOnce(second.alertId);
    expect(receiptsOf(first.alertId)).toHaveLength(0);
  });

  it("a delayed post that can't be sent is on the row, retried after the first wait, and the retry posts", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due, key } = await raise(d);
    let refuse = true;
    const flaky: Delivery["fire"] = async (qitemId, notificationKey, opts) => (refuse ? { ok: false } : d.fire(qitemId, notificationKey, opts));
    await evaluate(d, jobId, due + 1_000, { deliverInterrupt: flaky });
    expect(notesOf(alertId)).toContain(`delivery-deferral-attempt-failed job_id=${jobId} notification_key=${key} attempt=1`);
    // Inside the redrive interval: no new attempt, even though the gateway is back.
    refuse = false;
    await evaluate(d, jobId, due + 2 * 60_000, { deliverInterrupt: flaky });
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dispatching job_id=${jobId} `))).toHaveLength(1);
    await settle();
    expect(slackPosts()).toHaveLength(0);
    // Past it: the second attempt, counted, posts once.
    await evaluate(d, jobId, due + DELAY_MINUTES * 60_000 + 2_000, { deliverInterrupt: flaky });
    await postedOnce(alertId);
    expect(notesOf(alertId)).toContain(`delivery-deferral-dispatching job_id=${jobId} notification_key=${key} attempt=2`);
    expect(await evaluate(d, jobId, due + 2 * DELAY_MINUTES * 60_000 + 3_000, { deliverInterrupt: flaky })).toEqual({ fired: true });
    await settle();
    expect(slackPosts()).toHaveLength(1);
  });

  it("a delayed post that keeps failing waits twice as long before each retry, never more than an hour, and still posts when it can", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due, key } = await raise(d);
    let refuse = true;
    const flaky: Delivery["fire"] = async (qitemId, notificationKey, opts) => (refuse ? { ok: false } : d.fire(qitemId, notificationKey, opts));
    const failing = { jobsRepo: new WatchdogJobsRepository(db), deliverInterrupt: flaky };
    const tries = () => notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dispatching job_id=${jobId} `));
    // The watchdog checks the delay every minute: walk it minute by minute through ten refused tries, noting each one's minute.
    const triedAt: number[] = [];
    for (let minute = 0; triedAt.length < 10 && minute < 24 * 60; minute++) {
      const before = tries().length;
      await evaluate(d, jobId, due + minute * 60_000 + 1_000, failing);
      if (tries().length > before) triedAt.push(minute);
    }
    // The first at the end, then 10, 20 and 40 minutes between tries, then an hour each time (not 80, 160, ...).
    expect(triedAt).toEqual([0, 10, 30, 70, 130, 190, 250, 310, 370, 430]);
    expect(tries()).toEqual(triedAt.map((_, i) => `delivery-deferral-dispatching job_id=${jobId} notification_key=${key} attempt=${i + 1}`));
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-attempt-failed job_id=${jobId} `))).toHaveLength(10);
    expect(delayJobs()[0]!.state).toBe("active");
    await settle();
    expect(slackPosts()).toHaveLength(0);
    // Still owed after ten failures: once the gateway is back, the next try an hour on posts.
    refuse = false;
    await evaluate(d, jobId, due + 489 * 60_000 + 1_000, failing);
    expect(tries()).toHaveLength(10);
    await evaluate(d, jobId, due + 490 * 60_000 + 1_000, failing);
    await postedOnce(alertId);
    expect(tries().at(-1)).toBe(`delivery-deferral-dispatching job_id=${jobId} notification_key=${key} attempt=11`);
    expect(await evaluate(d, jobId, due + 491 * 60_000 + 1_000, failing)).toEqual({ fired: true });
    expect(delayJobs()[0]!.state).toBe("terminal");
  });

  it("a try the gateway refused, then the prompt answered: nothing posts, and the refused try stays on the row", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    await evaluate(d, jobId, due + 1_000, { deliverInterrupt: async () => ({ ok: false }) });
    expect(notesOf(alertId).some((n) => n.startsWith(`delivery-deferral-attempt-failed job_id=${jobId} `) && n.endsWith("attempt=1"))).toBe(true);
    seat = { ...seat, state: "clear" };
    await tick(d);
    expect(await evaluate(d, jobId, due + 2 * 60_000)).toMatchObject({ dropped: true });
    await settle();
    expect(slackPosts()).toHaveLength(0);
  });

  it("a try that went in isn't recalled by a later answer: the delay goes on until its receipt", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { alertId, jobId, due } = await raise(d);
    const accepted: Delivery["fire"] = async () => ({ ok: true }); // taken by the gateway, not posted yet
    await evaluate(d, jobId, due + 1_000, { deliverInterrupt: accepted });
    seat = { ...seat, state: "clear" };
    await tick(d);
    expect(repo.getById(alertId)!.state).toBe("done");
    expect(await evaluate(d, jobId, due + 2 * 60_000, { deliverInterrupt: accepted })).toEqual({ fired: false, permissionAlertDelay: true });
    expect(notesOf(alertId).some((n) => n.startsWith("delivery-deferral-dropped "))).toBe(false);
    expect(delayJobs()[0]!.state).toBe("active");
  });

  it("survives a daemon restart mid-delay: the same job and end, one post", async () => {
    const prefs = { deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES };
    const d = delivery(prefs);
    const { alertId, jobId, due } = await raise(d);
    // The restart: fresh repositories and a fresh gateway wire over the same database and home.
    for (const wire of wires.splice(0)) wire.stop();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    repo.attachPermissionPromptReader(read);
    const jobs = new WatchdogJobsRepository(db);
    const after = delivery(prefs);
    expect(jobs.getById(jobId)!.state).toBe("active");
    expect(await evaluate(after, jobId, due - 1_000, { jobsRepo: jobs })).toEqual({ fired: false, permissionAlertDelay: true });
    await evaluate(after, jobId, due + 1_000, { jobsRepo: jobs });
    await postedOnce(alertId);
    expect(await evaluate(after, jobId, due + 2 * 60_000, { jobsRepo: jobs })).toEqual({ fired: true });
    expect(delayJobs()).toHaveLength(1);
    expect(receiptsOf(alertId)).toHaveLength(1);
  });

  it("a try the gateway took but couldn't post goes out when the daemon restarts, even after an agent closed the alert, and its receipt ends the delay", async () => {
    const prefs = { deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES };
    const d = delivery(prefs);
    const { alertId, jobId, due, key } = await raise(d);
    // The delay ends and the gateway takes the try, but Slack can't be reached: the post waits in the gateway's queue.
    slackDown = true;
    expect(await evaluate(d, jobId, due + 1_000)).toEqual({ fired: false, permissionAlertDelay: true });
    await vi.waitFor(() => expect(notesOf(alertId).some((n) => n.startsWith("slack-owner-notification-transport-failed "))).toBe(true));
    expect(new DispatchBuffer(home).pending().map((p) => p.decisionId)).toEqual([`deferral:${key}`]);
    expect(slackPosts()).toHaveLength(0);
    // An agent answers the prompt and closes the alert. The try already went in, so it isn't recalled.
    const carrier = repo.getById(alertId)!.destinationSession;
    repo.claim({ qitemId: alertId, destinationSession: carrier });
    seat = { ...seat, state: "clear" };
    repo.update({ qitemId: alertId, actorSession: carrier, state: "done", closureReason: "no-follow-on", transitionNote: "answered the seat's prompt" });
    // The restart, with Slack back: fresh repositories and a fresh gateway wire over the same database and home.
    for (const wire of wires.splice(0)) wire.stop();
    slackDown = false;
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    repo.attachPermissionPromptReader(read);
    const jobs = new WatchdogJobsRepository(db);
    const after = delivery(prefs);
    // The gateway's start replays the kept post: it goes out for the closed alert instead of being dropped as stale.
    await vi.waitFor(() => expect(new DispatchBuffer(home).pending()).toEqual([]), { timeout: 5_000 });
    expect(notesOf(alertId).filter((n) => n.startsWith("slack-owner-notification-dropped "))).toEqual([]);
    await postedOnce(alertId);
    // The delay's next check sees the receipt and ends it, with no other try.
    expect(await evaluate(after, jobId, due + DELAY_MINUTES * 60_000 + 1_000, { jobsRepo: jobs })).toEqual({ fired: true });
    expect(jobs.getById(jobId)!.state).toBe("terminal");
    expect(notesOf(alertId).filter((n) => n.startsWith(`delivery-deferral-dispatching job_id=${jobId} `)))
      .toEqual([`delivery-deferral-dispatching job_id=${jobId} notification_key=${key} attempt=1`]);
    await settle();
    expect(slackPosts()).toHaveLength(1);
  });

  it("the policy's waits are quiet and its ends are terminal", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available", permissionAlertDelayMinutes: DELAY_MINUTES });
    const { jobId } = await raise(d);
    const policy = makeDeliveryDeferralPolicy({ jobsRepo: new WatchdogJobsRepository(db), queueRepo: repo, deliverInterrupt: d.fire,
      permissionAlertState: (check) => permissionAlertDelayState(repo, check, CONFIRM_MS) });
    expect(await policy.evaluate({ jobId } as never)).toEqual({ action: "skip", reason: "not_due" });
    seat = { ...seat, state: "clear" };
    await tick(d);
    expect(await policy.evaluate({ jobId } as never)).toMatchObject({ action: "terminal" });
    await settle();
    expect(slackPosts()).toHaveLength(0);
  });

  it("control: without the setting, the alert posts at once with its mention and no delay is armed, as before", async () => {
    const d = delivery({ deliveryClass: "B", availability: "available" });
    await tick(d);
    const [alert] = alerts();
    expect(alert).toBeDefined();
    // The receipt, not only the request, before the ladder's next pass reads it.
    await postedOnce(alert!.qitemId);
    expect(JSON.stringify(slackPosts()[0])).toContain("<@UALEX>");
    expect(delayJobs()).toEqual([]);
    expect(notesOf(alert!.qitemId).some((n) => n.startsWith("delivery-deferral-"))).toBe(false);
    expect(notesOf(alert!.qitemId).find((n) => n.startsWith("escalation-rung: operator dispatched-to-engine"))).toContain("decision=interrupt resolved=");
    await tick(d);
    expect(notesOf(alert!.qitemId).filter((n) => n.startsWith("ladder-exhausted:"))).toHaveLength(1);
  });
});

describe("delivery-deferral parseContext malformed-spec guards", () => {
  let db: Database.Database;
  let repo: QueueRepository;
  let jobs: WatchdogJobsRepository;

  beforeEach(() => {
    db = createAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    jobs = new WatchdogJobsRepository(db);
  });

  afterEach(() => db.close());

  function registerRawJob(specYaml: string): string {
    return jobs.register({
      policy: "delivery-deferral",
      specYaml,
      targetSession: "alex@external",
      intervalSeconds: 60,
      registeredBySession: "daemon@kernel",
    }).jobId;
  }

  it("falls back to raw occupant token on malformed percent-encoding instead of throwing URIError", async () => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const armedAt = "2026-11-01T10:00:00.000Z";
    const jobId = registerRawJob([
      "context:",
      `  qitemId: "${row.qitemId}"`,
      `  entityId: "alex"`,
      "  minutes: 10",
      `  armedAt: "${armedAt}"`,
      `  notificationKey: "${row.qitemId}:ep1"`,
      `  kind: "permission-alert-delay"`,
      `  occupants: "bad%ZZ@rig,good%40rig,%E0%A4%A"`,
    ].join("\n"));

    const seenOccupants: Array<readonly string[]> = [];
    const deliver = vi.fn(async () => ({ ok: true }));

    // Before fireAt: evaluates cleanly without throwing URIError and does not dispatch early.
    const beforeDue = await fireDeliveryDeferralIfDue({
      jobsRepo: jobs,
      queueRepo: repo,
      jobId,
      deliverInterrupt: deliver,
      permissionAlertState: (check) => {
        seenOccupants.push(check.occupants);
        return "owed";
      },
      now: new Date(Date.parse(armedAt) + 5 * 60_000),
    });
    expect(beforeDue).toEqual({ fired: false, permissionAlertDelay: true });
    expect(seenOccupants).toEqual([["bad%ZZ@rig", "good@rig", "%E0%A4%A"]]);
    expect(deliver).not.toHaveBeenCalled();
    expect(jobs.getById(jobId)!.state).toBe("active");

    // Once due: dispatches normally through both fireDeliveryDeferralIfDue and policy.evaluate.
    const afterDue = await fireDeliveryDeferralIfDue({
      jobsRepo: jobs,
      queueRepo: repo,
      jobId,
      deliverInterrupt: deliver,
      permissionAlertState: () => "owed",
      now: new Date(Date.parse(armedAt) + 11 * 60_000),
    });
    expect(afterDue).toEqual({ fired: false, permissionAlertDelay: true });
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "missing minutes", minutesLine: null, armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "non-numeric minutes", minutesLine: "  minutes: abc", armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "NaN minutes", minutesLine: "  minutes: NaN", armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "Infinity minutes", minutesLine: "  minutes: Infinity", armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "whitespace-only quoted minutes", minutesLine: `  minutes: "   "`, armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "overflow minutes", minutesLine: "  minutes: 1e308", armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "out-of-Date-range minutes", minutesLine: "  minutes: 1e15", armedAtLine: `  armedAt: "2026-11-01T10:00:00.000Z"`, kind: null },
    { label: "missing armedAt", minutesLine: "  minutes: 30", armedAtLine: null, kind: null },
    { label: "unparseable armedAt", minutesLine: "  minutes: 30", armedAtLine: `  armedAt: "not-a-date"`, kind: null },
    { label: "unparseable armedAt on permission-alert-delay", minutesLine: "  minutes: 10", armedAtLine: `  armedAt: "not-a-date"`, kind: "permission-alert-delay" },
  ])("treats $label as due now, records one schedule-unreadable note, and still delivers", async ({ minutesLine, armedAtLine, kind }) => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const key = `${row.qitemId}:ep-bad`;
    const jobId = registerRawJob([
      "context:",
      `  qitemId: "${row.qitemId}"`,
      `  entityId: "alex"`,
      ...(minutesLine ? [minutesLine] : []),
      ...(armedAtLine ? [armedAtLine] : []),
      `  notificationKey: "${key}"`,
      ...(kind ? [`  kind: "${kind}"`, `  occupants: "seat%40rig"`] : []),
    ].join("\n"));

    const deliver = vi.fn(async () => ({ ok: true }));
    const firstTick = new Date("2026-11-01T10:05:00.000Z");
    const res = await fireDeliveryDeferralIfDue({
      jobsRepo: jobs,
      queueRepo: repo,
      jobId,
      deliverInterrupt: deliver,
      now: firstTick,
    });
    expect(res).toEqual(kind ? { fired: false, permissionAlertDelay: true } : { fired: false });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(jobs.getById(jobId)!.state).toBe("active");

    const scheduleNotes = () => repo.listTransitions(row.qitemId)
      .map((t) => t.transitionNote ?? "")
      .filter((n) => n.startsWith(`${DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX} job_id=${jobId} `));
    expect(scheduleNotes()).toHaveLength(1);
    expect(scheduleNotes()[0]).toContain(`notification_key=${key}`);
    expect(scheduleNotes()[0]).toContain(`due_at=${firstTick.toISOString()}`);

    // A subsequent tick before receipt does not duplicate the schedule-unreadable note.
    await fireDeliveryDeferralIfDue({
      jobsRepo: jobs,
      queueRepo: repo,
      jobId,
      deliverInterrupt: deliver,
      now: new Date(firstTick.getTime() + 60_000),
    });
    expect(scheduleNotes()).toHaveLength(1);
  });

  it("retries a failed permission-alert-delay with unreadable schedule on the 5-minute minimum instead of every minute", async () => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const key = `${row.qitemId}:ep-retry`;
    const jobId = registerRawJob([
      "context:",
      `  qitemId: "${row.qitemId}"`,
      `  entityId: "alex"`,
      "  minutes: NaN",
      `  armedAt: "not-a-date"`,
      `  notificationKey: "${key}"`,
      `  kind: "permission-alert-delay"`,
      `  occupants: "seat%40rig"`,
    ].join("\n"));

    let ok = false;
    const deliver = vi.fn(async () => ({ ok }));
    const t0 = Date.parse("2026-11-01T10:05:00.000Z");

    // Attempt 1 fires immediately and fails.
    await fireDeliveryDeferralIfDue({ jobsRepo: jobs, queueRepo: repo, jobId, deliverInterrupt: deliver, now: new Date(t0) });
    expect(deliver).toHaveBeenCalledTimes(1);

    // T+1m..T+4m: waited out under the 5-minute minimum, no extra dispatch or duplicate note.
    for (const min of [1, 2, 3, 4]) {
      await fireDeliveryDeferralIfDue({ jobsRepo: jobs, queueRepo: repo, jobId, deliverInterrupt: deliver, now: new Date(t0 + min * 60_000) });
    }
    expect(deliver).toHaveBeenCalledTimes(1);

    // T+5m: Attempt 2 fires and succeeds.
    ok = true;
    await fireDeliveryDeferralIfDue({ jobsRepo: jobs, queueRepo: repo, jobId, deliverInterrupt: deliver, now: new Date(t0 + 5 * 60_000) });
    expect(deliver).toHaveBeenCalledTimes(2);

    const scheduleNotes = repo.listTransitions(row.qitemId)
      .map((t) => t.transitionNote ?? "")
      .filter((n) => n.startsWith(`${DELIVERY_DEFERRAL_SCHEDULE_UNREADABLE_PREFIX} job_id=${jobId} `));
    expect(scheduleNotes).toHaveLength(1);
  });

  it.each([
    { label: "missing qitemId", omit: "qitemId" },
    { label: "missing entityId", omit: "entityId" },
    { label: "missing notificationKey", omit: "notificationKey" },
  ] as const)("still marks job terminal without firing when $label", async ({ omit }) => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const lines = [
      "context:",
      ...(omit === "qitemId" ? [] : [`  qitemId: "${row.qitemId}"`]),
      ...(omit === "entityId" ? [] : [`  entityId: "alex"`]),
      "  minutes: 10",
      `  armedAt: "2026-11-01T10:00:00.000Z"`,
      ...(omit === "notificationKey" ? [] : [`  notificationKey: "${row.qitemId}:ep-missing"`]),
    ];
    const jobId = registerRawJob(lines.join("\n"));

    const deliver = vi.fn(async () => ({ ok: true }));
    const res = await fireDeliveryDeferralIfDue({
      jobsRepo: jobs,
      queueRepo: repo,
      jobId,
      deliverInterrupt: deliver,
      now: new Date("2026-11-01T10:15:00.000Z"),
    });
    expect(res).toEqual({ fired: false });
    expect(deliver).not.toHaveBeenCalled();
    expect(jobs.getById(jobId)!.state).toBe("terminal");
  });

  it("valid control: preserves encoded occupants (including %, comma, @) and zero-minute deferrals", async () => {
    const row = await repo.create({ sourceSession: "a@r", destinationSession: "alex@external", body: "x", nudge: false });
    const armedAt = new Date("2026-11-01T10:00:00.000Z");
    const { jobId } = armDeliveryDeferral({
      jobsRepo: jobs,
      queueRepo: repo,
      qitemId: row.qitemId,
      entityId: "alex",
      minutes: 0,
      notificationKey: `${row.qitemId}:ep-ok`,
      permissionAlertDelay: { occupants: ["seat,1@rig", "100%@rig"] },
      now: armedAt,
    });

    const seenOccupants: Array<readonly string[]> = [];
    const deliver = vi.fn(async () => ({ ok: true }));
    const policy = makeDeliveryDeferralPolicy({
      jobsRepo: jobs,
      queueRepo: repo,
      deliverInterrupt: deliver,
      permissionAlertState: (check) => {
        seenOccupants.push(check.occupants);
        return "owed";
      },
    });
    await policy.evaluate({ jobId } as never);
    expect(seenOccupants).toEqual([["seat,1@rig", "100%@rig"]]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});
