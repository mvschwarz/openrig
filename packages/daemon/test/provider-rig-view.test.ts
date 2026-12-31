import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { providerRoutes } from "../src/routes/provider.js";
import { ProviderServiceImpl } from "../src/domain/provider/provider-service-impl.js";
import { scopeReadModelToRig } from "../src/domain/provider/provider-read-model.js";
import type { FourBlockReadModel, ProviderSignal } from "../src/domain/provider/provider-types.js";

// #2771: an opt-in view of provider signals and status for one rig. It narrows what the caller sees; it isn't a
// security boundary, and without ?rig= both routes answer as before.

const ASOF = "2026-11-21T08:00:00.000Z";
let dir: string;
let db: Database.Database;
let app: Hono;
let signals: ProviderSignal[];

function seat(id: string, rigId: string, rigName: string, runtime: string, session = `${id}@${rigName}`) {
  db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES (?, ?)").run(rigId, rigName);
  db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(`pod-${rigId}`, rigId, "dev", "Dev");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, pod_id) VALUES (?, ?, ?, ?, ?, ?)").run(`${rigId}-${id}`, rigId, `dev.${id}`, runtime, "/w", `pod-${rigId}`);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, ?, ?)").run(`s-${rigId}-${id}`, `${rigId}-${id}`, session, "running", "ready");
}

const claudeSignal = (seatSession: string, usedPercent: number): ProviderSignal => ({
  provider: "claude", seatSession, sourceClass: "provider_statusline", authority: "account_cross_device", window: "five_hour",
  usedPercent, asOf: ASOF, automationUse: "allow_switch_decision",
});
const codexSignal = (accountRef: string): ProviderSignal => ({
  provider: "codex", accountRef, sourceClass: "provider_event", authority: "reactive_error", asOf: ASOF, automationUse: "allow_switch_decision",
});

async function get(url: string) {
  const res = await app.request(`/api/provider/${url}`);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-rig-view-"));
  fs.mkdirSync(path.join(dir, "auth-profiles"));
  for (const profile of ["shared", "beta-only"]) fs.writeFileSync(path.join(dir, "auth-profiles", `${profile}.json`), "{}");
  const registry = [["cx@alpha", "alpha", "shared"], ["cx@beta", "beta", "shared"], ["cx2@beta", "beta", "beta-only"]]
    .map(([s, rig, profile]) => [s, rig, "codex", "/w", profile, ASOF].join("\t"));
  fs.writeFileSync(path.join(dir, "auth-seat-registry.tsv"), `${registry.join("\n")}\n`);
  db = createFullTestDb();
  seat("lead", "rig-a", "alpha", "claude-code");
  seat("cx", "rig-a", "alpha", "codex");
  seat("lead", "rig-b", "beta", "claude-code");
  seat("cx", "rig-b", "beta", "codex");
  seat("cx2", "rig-b", "beta", "codex");
  signals = [claudeSignal("lead@alpha", 11), claudeSignal("lead@beta", 77), codexSignal("shared"), codexSignal("beta-only")];
  const service = new ProviderServiceImpl({
    db, listRigs: () => db.prepare("SELECT id FROM rigs ORDER BY id").all() as Array<{ id: string }>,
    env: { HOME: dir, CODEX_HOME: dir }, now: () => ASOF, collectClaudeSignals: () => signals,
  });
  app = new Hono();
  app.use("*", async (c, next) => { c.set("providerService" as never, service); await next(); });
  app.route("/api/provider", providerRoutes());
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("provider signals and status for one rig (?rig=)", () => {
  it("status holds only the rig's seats, their accounts and signals, by rig name or id", async () => {
    const { status, body } = await get("status?rig=alpha");
    expect(status).toBe(200);
    expect(body.scope).toMatchObject({ rigId: "rig-a", rigName: "alpha" });
    expect(body.bindings.map((b: { seatSession: string }) => b.seatSession).sort()).toEqual(["cx@alpha", "lead@alpha"]);
    // The shared account's "bound on 2 seats" summary counts across rigs, so it isn't in the rig view.
    expect(body.bindings.flatMap((b: { anomalies: unknown[] }) => b.anomalies)).toEqual([]);
    expect(body.accounts.map((a: { accountId: string }) => a.accountId)).toEqual(["shared"]);
    expect(body.signals).toEqual([claudeSignal("lead@alpha", 11), codexSignal("shared")]);
    expect(body).not.toHaveProperty("hostUsage");
    expect(JSON.stringify(body)).not.toMatch(/@beta|beta-only|rig-b/);
    expect((await get("status?rig=rig-a")).body).toEqual(body);
  });

  it("signals holds the same rig's signals, with the other filters still applied", async () => {
    const { body } = await get("signals?rig=alpha");
    expect(body.signals).toEqual([claudeSignal("lead@alpha", 11), codexSignal("shared")]);
    expect(body.scope).toMatchObject({ rigId: "rig-a", rigName: "alpha" });
    expect((await get("signals?rig=alpha&provider=codex")).body.signals).toEqual([codexSignal("shared")]);
  });

  it("without ?rig= both routes answer as before", async () => {
    const whole = (await get("status")).body;
    expect(whole).not.toHaveProperty("scope");
    expect(whole).toHaveProperty("hostUsage");
    expect(whole.bindings).toHaveLength(5);
    expect((await get("signals")).body).toEqual({ signals: whole.signals });
  });

  it("refuses a rig it can't pick, and never answers with the whole host instead", async () => {
    seat("one", "rig-g1", "gamma", "claude-code", "one@gamma");
    seat("two", "rig-g2", "gamma", "claude-code", "two@gamma");
    for (const route of ["status", "signals"]) {
      expect(await get(`${route}?rig=nope`)).toMatchObject({ status: 404, body: { error: "unknown_rig" } });
      expect(await get(`${route}?rig=gamma`)).toMatchObject({ status: 409, body: { error: "rig_ambiguous" } });
      expect(await get(`${route}?rig=`)).toMatchObject({ status: 400 });
    }
  });

  it("selects by rig id, and leaves a reading unattributed when two rigs share its session name", async () => {
    seat("one", "rig-g1", "gamma", "claude-code", "same@gamma");
    seat("two", "rig-g2", "gamma", "claude-code", "same@gamma");
    signals = [claudeSignal("same@gamma", 50)];
    const { body } = await get("status?rig=rig-g1");
    expect(body.bindings).toHaveLength(1);
    expect(body.signals).toEqual([]);
  });

  it("doesn't give a Codex seat the registry row of another rig's seat with its session name", async () => {
    seat("one", "rig-g1", "gamma", "codex", "cx@gamma");
    seat("two", "rig-g2", "delta", "codex", "cx@gamma");
    fs.appendFileSync(path.join(dir, "auth-seat-registry.tsv"), `${["cx@gamma", "delta", "codex", "/w", "beta-only", ASOF].join("\t")}\n`);
    const { body } = await get("status?rig=gamma");
    expect(body.bindings).toEqual([expect.objectContaining({
      accountId: null, boundAt: null, bindingSource: null, configured: expect.objectContaining({ source: "unknown" }),
    })]);
    expect(body.accounts).toEqual([]);
    expect(JSON.stringify(body)).not.toMatch(/beta-only|delta|rig-g2/);
  });

  it("keeps other rigs and their seat counts out of the registry notes, observations and stored results", () => {
    const observed = { withheld: true as const, note: "observation withheld: 2 seats share session name same@alpha" };
    const unknown = { source: "unknown" as const, reason: "r" };
    const account = (seatSession: string, registryNotes: string[], extra = {}) => ({
      seatSession, rigName: "alpha", runtime: "codex", configured: unknown, registryNotes,
      allowance: { linked: false as const, reason: "r" }, ...extra,
    });
    const binding = (seatSession: string, detail?: string) => ({
      accountId: null, seatSession, rigName: "alpha", boundAt: null, bindingSource: null, anomalies: [],
      ...(detail ? { assignment: { provider: "codex" as const, state: "not_applied" as const, intended: null,
        applied: { kind: "unknown", label: "max", detail, at: ASOF } } } : {}),
    });
    const registry = { source: "registry" as const, profileRef: "beta-only", recordedAt: ASOF, profileSaved: true };
    const model: FourBlockReadModel = {
      accounts: [], signals: [], asOf: ASOF,
      bindings: [binding("a@alpha", "it reaches the seat in rig rig-old, not this one"), binding("same@alpha", "now names the seat in rig beta (rig-b); nothing was restarted"), binding("same@alpha")],
      seatAccounts: [
        account("a@alpha", ["registry row names rig beta; this seat is in rig alpha", "profile x is not saved on this host"]),
        account("same@alpha", ["2 seats share session name same@alpha; the seat-keyed registry row cannot tell them apart"], { configured: registry, observed }),
        account("same@alpha", []),
      ],
    };
    const view = scopeReadModelToRig(model, ["rig-a", "rig-a", "rig-b"], { id: "rig-a", name: "alpha" });
    expect(view.seatAccounts![0]!.registryNotes).toEqual(["registry row names a rig other than this seat's", "profile x is not saved on this host"]);
    expect(view.seatAccounts![1]).not.toHaveProperty("registryNotes");
    expect(view.seatAccounts![1]!.configured.source).toBe("unknown");
    expect(view.bindings.map((b) => b.assignment?.applied?.detail)).toEqual([expect.stringMatching(/withheld/), expect.stringMatching(/withheld/)]);
    expect(JSON.stringify(view)).not.toMatch(/beta|rig-b|rig-old|2 seats/);
  });

  it("reads a rig or session name with a dot or @ whole in a stored result", () => {
    const viewOf = (name: string, detail: string) => {
      const row = (seatSession: string, rigName: string) => ({
        accountId: null, seatSession, rigName, boundAt: null, bindingSource: null, anomalies: [],
        assignment: { provider: "codex" as const, state: "not_applied" as const, intended: null,
          applied: { kind: "unknown", label: "max", detail, at: ASOF } },
      });
      const model: FourBlockReadModel = { accounts: [], signals: [], asOf: ASOF, bindings: [row(`a@${name}`, name), row("a@alpha", "other")] };
      return scopeReadModelToRig(model, ["rig-a", "rig-x"], { id: "rig-a", name }).bindings[0]!.assignment!.applied!.detail;
    };
    const restart = (rig: string) => `now names the seat in rig ${rig}, not the one this restart was for; nothing was restarted.`;
    for (const name of ["alpha.v2", "alpha@eu"]) {
      expect(viewOf(name, restart(`${name} (rig-a)`))).toBe(restart(`${name} (rig-a)`));
      expect(viewOf(name, `switched by a@${name}.`)).toBe(`switched by a@${name}.`);
      expect(viewOf("beta", restart(`${name} (rig-x)`))).toMatch(/withheld/);
      // The selected rig's name is only the first part of the other rig's.
      expect(viewOf("alpha", restart(`${name} (rig-x)`))).toMatch(/withheld/);
    }
    expect(viewOf("beta", "switched by a@alpha.")).toMatch(/withheld/);
  });

  it("doesn't keep a requester name that a seat in another rig also uses", () => {
    const row = (seatSession: string, requestedBy: string) => ({
      accountId: null, seatSession, rigName: "gamma", boundAt: null, bindingSource: null, anomalies: [],
      assignment: { provider: "codex" as const, state: "not_applied" as const, applied: null,
        intended: { label: "max", reference: "ref", requestedBy, at: ASOF } },
    });
    const model: FourBlockReadModel = {
      accounts: [], signals: [], asOf: ASOF,
      bindings: [row("same@gamma", "same@gamma"), row("one@gamma", "one@gamma"), row("same@gamma", "same@gamma")],
    };
    const view = scopeReadModelToRig(model, ["rig-g1", "rig-g1", "rig-g2"], { id: "rig-g1", name: "gamma" });
    expect(view.bindings.map((b) => b.assignment!.intended!.requestedBy)).toEqual(["a seat that can't be tied to this rig", "one@gamma"]);
  });

  it("doesn't read another rig's seat name inside a longer dotted name", () => {
    const row = (seatSession: string, detail: string) => ({
      accountId: null, seatSession, rigName: "alpha", boundAt: null, bindingSource: null, anomalies: [],
      assignment: { provider: "codex" as const, state: "not_applied" as const, intended: null,
        applied: { kind: "unknown", label: "max", detail, at: ASOF } },
    });
    const model: FourBlockReadModel = {
      accounts: [], signals: [], asOf: ASOF,
      bindings: [row("dev.a@alpha", "switched by dev.a@alpha."), row("a@alpha", "ok")],
    };
    const view = scopeReadModelToRig(model, ["rig-a", "rig-b"], { id: "rig-a", name: "alpha" });
    expect(view.bindings[0]!.assignment!.applied!.detail).toBe("switched by dev.a@alpha.");
  });

  it("drops other seats' names from a seat's observation and stored assignment result", () => {
    const unknown = { state: "unknown" as const, reason: "r" };
    const row = (seatSession: string, detail: string) => ({
      accountId: null, seatSession, rigName: seatSession.split("@")[1]!, boundAt: null, bindingSource: null, anomalies: [], runtime: "claude-code",
      launched: unknown, verified: unknown,
      assignment: { provider: "claude" as const, state: "not_applied" as const,
        intended: { label: "max", reference: "ref", requestedBy: "ops@beta", at: ASOF },
        applied: { kind: "unknown", label: "max", detail, recovery: "rig seat restart x", at: ASOF } },
    });
    const model: FourBlockReadModel = {
      accounts: [], signals: [], asOf: ASOF, usage: [],
      bindings: [row("a@alpha", "switched by qa@alpha"), row("qa@alpha", "switched by a@beta"), row("a@beta", "ok")],
      seatAccounts: ["a@alpha", "qa@alpha", "a@beta"].map((seatSession) => ({
        seatSession, rigName: "x", runtime: "claude-code", configured: { source: "unknown" as const, reason: "r" },
        allowance: { linked: false as const, reason: "r" },
        observed: { windowsSampled: true, lastSampledAt: ASOF, differsFrom: ["a@beta"], note: "differs" },
      })),
    };
    const view = scopeReadModelToRig(model, ["rig-a", "rig-a", "rig-b"], { id: "rig-a", name: "alpha" });
    expect(view).not.toHaveProperty("usage");
    expect(view.seatAccounts!.map((s) => s.observed)).toEqual([
      { windowsSampled: true, lastSampledAt: ASOF }, { windowsSampled: true, lastSampledAt: ASOF },
    ]);
    expect(view.bindings[0]!.assignment!.applied).toMatchObject({ detail: "switched by qa@alpha", recovery: "rig seat restart x" });
    expect(view.bindings[1]!.assignment!.applied!.detail).toMatch(/withheld/);
    expect(view.bindings[1]!.assignment!.applied).not.toHaveProperty("recovery");
    expect(JSON.stringify(view)).not.toMatch(/@beta/);
  });
});
