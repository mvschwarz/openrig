// #5203 — Codex credit and spend-control facts, kept as reported. `account/rateLimits/read` reports, per bucket
// (Codex 0.163.0's generated schema, RateLimitSnapshot): `credits` (optional, nullable; `hasCredits` and `unlimited`
// booleans, `balance` an optional string) and `spendControlReached` (optional, nullable boolean). They are kept on
// the same reading as the windows, tied to its account, limit and read time; a missing or null value stays null,
// never false; available/unavailable comes only from a reported hasCredits on a current reading. Nothing here infers
// that a request used credits or that a seat can run. Hermetic: scripted reads, synthetic ids and balances.
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { CodexUsageWindows, normalizeCodexUsage } from "../src/domain/provider/codex-usage-windows.js";
import { ProviderAccountReadingsStore } from "../src/domain/provider/provider-account-readings.js";
import type { UsageReadOutcome } from "../src/domain/provider/usage-windows.js";
import { isUsageRow } from "../src/domain/provider/usage-across-hosts.js";
import { ACCOUNT_ANSWER, rateLimitsAnswer } from "./helpers/fake-codex-usage.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

const T0 = "2026-10-12T20:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
type Answer = UsageReadOutcome<{ account: unknown; rateLimits: unknown }>;
type Opts = Parameters<typeof rateLimitsAnswer>[0];

const read = (observedAt: string, opts: Opts = {}, account: unknown = ACCOUNT_ANSWER): Answer =>
  ({ ok: true, observedAt, account, rateLimits: rateLimitsAnswer(opts) });

/** The normalized reported facts of the first (or named) bucket. */
function reported(opts: Opts, limitId?: string): unknown {
  const r = normalizeCodexUsage(ACCOUNT_ANSWER, rateLimitsAnswer(opts), T0);
  expect(r.ok).toBe(true);
  if (!r.ok) return undefined;
  const reading = limitId ? r.readings.find((x) => x.identity.limitId === limitId) : r.readings[0];
  return (reading as unknown as { codexReported?: unknown }).codexReported;
}

function windows(answers: Answer[], opts: { db?: Database.Database; start?: string } = {}) {
  let n = 0; let now = opts.start ?? T0;
  const w = new CodexUsageWindows({
    now: () => now,
    read: async () => answers[Math.min(n++, answers.length - 1)]!,
    ...(opts.db ? { store: new ProviderAccountReadingsStore(opts.db) } : {}),
  });
  return { w, setNow: (iso: string) => { now = iso; } };
}
const credits = (row: unknown) => (row as { codexCredits?: Record<string, unknown> }).codexCredits;
const storedRows = (d: Database.Database) => d.prepare("SELECT * FROM provider_account_readings ORDER BY id").all() as Array<Record<string, unknown>>;

describe("normalize: credits and spend control as reported (Codex 0.163.0 RateLimitSnapshot)", () => {
  it("N1: absent or null credits and spend control stay null, never false", () => {
    expect(reported({})).toEqual({ credits: null, spendControlReached: null });
    expect(reported({ credits: "omit", spendControlReached: "omit" })).toEqual({ credits: null, spendControlReached: null });
  });

  it("N2: present values are kept independently; balance is the original string, never parsed", () => {
    expect(reported({ credits: { hasCredits: true, unlimited: false, balance: "0012.3400" }, spendControlReached: false }))
      .toEqual({ credits: { hasCredits: true, unlimited: false, balance: "0012.3400" }, spendControlReached: false });
    expect(reported({ credits: { hasCredits: false, unlimited: true, balance: null }, spendControlReached: true }))
      .toEqual({ credits: { hasCredits: false, unlimited: true, balance: null }, spendControlReached: true });
    const big = "123456789012345678901234567890.000000001";
    expect(reported({ credits: { hasCredits: true, unlimited: false, balance: big } })).toMatchObject({ credits: { balance: big } });
    expect(reported({ credits: { hasCredits: true, unlimited: false, balance: "" } })).toMatchObject({ credits: { balance: "" } });
    // balance is optional in the schema: missing is null.
    expect(reported({ credits: { hasCredits: true, unlimited: false } })).toMatchObject({ credits: { balance: null } });
  });

  it("N3: a malformed value is unknown (null), never false or available, and the windows still read", () => {
    const r = normalizeCodexUsage(ACCOUNT_ANSWER, rateLimitsAnswer({
      credits: { hasCredits: "yes", unlimited: 1, balance: 12.5 }, spendControlReached: "false",
    }), T0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((r.readings[0] as unknown as { codexReported: unknown }).codexReported)
      .toEqual({ credits: { hasCredits: null, unlimited: null, balance: null }, spendControlReached: null });
    expect(r.readings[0]!.windows).toHaveLength(2);
    expect(reported({ credits: "lots" })).toEqual({ credits: null, spendControlReached: null });
  });

  it("N4: each bucket keeps its own facts; the single-bucket fallback carries them too", () => {
    const rateLimits = {
      accountId: "acct-1",
      rateLimits: null,
      rateLimitsByLimitId: {
        codex: { limitId: "codex", primary: null, secondary: null, credits: { hasCredits: true, unlimited: false, balance: "5" }, spendControlReached: false },
        other: { limitId: "other", primary: null, secondary: null, credits: null, spendControlReached: true },
      },
    };
    const r = normalizeCodexUsage(ACCOUNT_ANSWER, rateLimits, T0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const by = Object.fromEntries(r.readings.map((x) => [x.identity.limitId, (x as unknown as { codexReported: unknown }).codexReported]));
    expect(by).toEqual({
      codex: { credits: { hasCredits: true, unlimited: false, balance: "5" }, spendControlReached: false },
      other: { credits: null, spendControlReached: true },
    });
    expect(reported({ byLimitId: false, credits: { hasCredits: false, unlimited: false, balance: "0" } }))
      .toEqual({ credits: { hasCredits: false, unlimited: false, balance: "0" }, spendControlReached: null });
  });
});

describe("served rows: tied to the row's account, limit and read time; old readings never pass as current", () => {
  it("P1: on a fresh reading, available or unavailable comes only from a reported hasCredits", async () => {
    for (const [c, want] of [
      [{ hasCredits: true, unlimited: false, balance: "7.50" }, "available"],
      [{ hasCredits: false, unlimited: false, balance: "0" }, "unavailable"],
      [null, "unknown"],
      [{ hasCredits: "maybe", unlimited: true }, "unknown"],
    ] as const) {
      const { w } = windows([read(T0, { credits: c })]);
      await w.refresh();
      const [row] = w.project(at(1));
      expect(credits(row)).toMatchObject({ observedAt: T0, freshness: "fresh", creditAvailability: want });
    }
    const { w } = windows([read(T0, { credits: { hasCredits: false, unlimited: true, balance: "3" }, spendControlReached: true })]);
    await w.refresh();
    // unlimited and spend control are their own values; they don't turn hasCredits=false into available.
    expect(credits(w.project(at(1))[0])).toMatchObject({
      credits: { hasCredits: false, unlimited: true, balance: "3" }, spendControlReached: true, creditAvailability: "unavailable",
    });
  });

  it("P2: an aged reading, or one older than a failed refresh, is stale and its availability unknown", async () => {
    const yes = { hasCredits: true, unlimited: false, balance: "1" };
    const aged = windows([read(T0, { credits: yes })]);
    await aged.w.refresh();
    const c = credits(aged.w.project(at(16))[0]);
    expect(c).toMatchObject({ freshness: "stale", creditAvailability: "unknown", credits: yes });
    const failed = windows([read(T0, { credits: yes }), { ok: false, at: at(2), reason: "rpc_error", detail: "synthetic" }]);
    await failed.w.refresh(); failed.setNow(at(2)); await failed.w.refresh();
    expect(credits(failed.w.project(at(3))[0])).toMatchObject({ freshness: "stale", creditAvailability: "unknown" });
  });

  it("P3: a later read without credits replaces the earlier true; nothing carries over", async () => {
    const { w, setNow } = windows([read(T0, { credits: { hasCredits: true, unlimited: true, balance: "9" }, spendControlReached: true }), read(at(5), {})]);
    await w.refresh(); setNow(at(5)); await w.refresh();
    expect(credits(w.project(at(6))[0])).toMatchObject({
      credits: null, spendControlReached: null, observedAt: at(5), freshness: "fresh", creditAvailability: "unknown",
    });
  });

  it("P4: a bucket with credits and no usage windows still serves its facts", async () => {
    const { w } = windows([read(T0, { noWindows: true, credits: { hasCredits: true, unlimited: false, balance: "2" } })]);
    await w.refresh();
    const [row] = w.project(at(1));
    expect(row!.windows).toEqual([]);
    expect(credits(row)).toMatchObject({ creditAvailability: "available", freshness: "fresh" });
  });

  it("P5: credit facts change no window level, current availability or seat link", async () => {
    const base = windows([read(T0, {})]);
    const rich = windows([read(T0, { credits: { hasCredits: true, unlimited: true, balance: "100" }, spendControlReached: true })]);
    await base.w.refresh(); await rich.w.refresh();
    const strip = (row: unknown) => { const { codexCredits: _c, ...rest } = row as Record<string, unknown>; return rest; };
    expect(strip(rich.w.project(at(1))[0])).toEqual(strip(base.w.project(at(1))[0]));
    expect(rich.w.project(at(1))[0]).toMatchObject({ seats: "unknown", currentAvailability: "known" });
  });

  it("P6 (#5537): available credits don't make an unreadable percentage readable, and it doesn't change them", async () => {
    const { w } = windows([read(T0, { primaryUsed: 250, credits: { hasCredits: true, unlimited: false, balance: "5" } })]);
    await w.refresh();
    const [row] = w.project(at(1));
    expect(row!.windows.find((x) => x.window === "primary")).toMatchObject({ usedPercent: 250, remainingPercent: null, level: "unknown", levelReason: "reported 250, not a percentage from 0 to 100" });
    expect(credits(row)).toMatchObject({ freshness: "fresh", creditAvailability: "available" });
  });
});

describe("identity: the facts follow the row's own account, workspace or unresolved read, never another's", () => {
  const yes = { hasCredits: true, unlimited: false, balance: "8" };
  const no = { hasCredits: false, unlimited: false, balance: "0" };

  it("I1: after an account switch, each account's row keeps its own facts; the earlier one is no longer current", async () => {
    const { w, setNow } = windows([read(T0, { credits: yes }), read(at(5), { accountId: "acct-2", credits: no, spendControlReached: true })]);
    await w.refresh(); setNow(at(5)); await w.refresh();
    const rows = w.project(at(6));
    const by = Object.fromEntries(rows.map((r) => [(r.identity as { accountId: string }).accountId, credits(r)]));
    expect(by["acct-1"]).toMatchObject({ credits: yes, spendControlReached: null, observedAt: T0, freshness: "stale", creditAvailability: "unknown" });
    expect(by["acct-2"]).toMatchObject({ credits: no, spendControlReached: true, observedAt: at(5), freshness: "fresh", creditAvailability: "unavailable" });
  });

  it("I2: with no usage account id, the workspace fallback row carries its facts under the workspace identity", async () => {
    const routed = { ...ACCOUNT_ANSWER, workspaceRouting: { chatgptAccountId: "ws-1" } };
    const { w } = windows([read(T0, { accountId: null, credits: yes }, routed)]);
    await w.refresh();
    const [row] = w.project(at(1));
    expect(row!.identity).toMatchObject({ accountId: null, workspaceId: "ws-1", source: "account/read workspace routing" });
    expect(credits(row)).toMatchObject({ credits: yes, creditAvailability: "available" });
  });

  it("I3: unresolved reads each keep their own facts; an earlier one's true is never the latest one's", async () => {
    const { w, setNow } = windows([read(T0, { accountId: null, credits: yes }), read(at(5), { accountId: null })]);
    await w.refresh(); setNow(at(5)); await w.refresh();
    const rows = w.project(at(6));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => (r.identity as { source: string }).source === "unresolved")).toBe(true);
    const latest = rows.find((r) => r.latestFromSource)!;
    const earlier = rows.find((r) => !r.latestFromSource)!;
    expect(credits(latest)).toMatchObject({ credits: null, observedAt: at(5), creditAvailability: "unknown" });
    expect(credits(earlier)).toMatchObject({ credits: yes, observedAt: T0, freshness: "stale", creditAvailability: "unknown" });
  });
});

describe("across hosts: each host's row keeps its own facts; an older host without them stays valid", () => {
  it("H1: a served row validates with the facts, without them, and not with a malformed fact", async () => {
    const { w } = windows([read(T0, { credits: { hasCredits: true, unlimited: false, balance: "1" }, spendControlReached: false })]);
    await w.refresh();
    const row = JSON.parse(JSON.stringify(w.project(at(1))[0])) as Record<string, unknown>;
    expect(credits(row)).toBeDefined();
    expect(isUsageRow(row)).toBe(true);
    const { codexCredits: _c, ...older } = row;
    expect(isUsageRow(older)).toBe(true);
    const bad = JSON.parse(JSON.stringify(row)) as { codexCredits: { credits: Record<string, unknown> } };
    bad.codexCredits.credits.hasCredits = "yes";
    expect(isUsageRow(bad)).toBe(false);
  });
});

describe("stored readings: the facts survive a restart, change is not deduplicated away, old rows stay unknown", () => {
  it("S1: after a restart the facts come back with their identity, stale and with unknown availability", async () => {
    const d = cloneAllMigrationsTestDb();
    const first = windows([read(T0, { credits: { hasCredits: true, unlimited: false, balance: "4.20" }, spendControlReached: false })], { db: d });
    await first.w.refresh();
    const second = windows([], { db: d, start: at(1) });
    const [row] = second.w.project(at(1));
    expect(row!.identity).toMatchObject({ accountId: "acct-1", limitId: "codex" });
    expect(credits(row)).toMatchObject({
      credits: { hasCredits: true, unlimited: false, balance: "4.20" }, spendControlReached: false,
      observedAt: T0, freshness: "stale", creditAvailability: "unknown",
    });
  });

  it("S2: the same time and windows with changed credit facts is a new row; an identical one is not", () => {
    const d = cloneAllMigrationsTestDb();
    const store = new ProviderAccountReadingsStore(d);
    const ident = { accountId: "acct-1", workspaceId: null, limitId: "codex", email: null, planType: null, source: "account/rateLimits/read accountId" as const };
    const win = [{ window: "primary", durationMins: 300, usedPercent: 10, resetsAt: at(300) }];
    const reading = (hasCredits: boolean) => ({ identity: ident, windows: win, limitEvidence: null, observedAt: T0,
      codexReported: { credits: { hasCredits, unlimited: false, balance: "1" }, spendControlReached: null } });
    const key = "codex:account:acct-1:codex";
    // Retention keeps only the newest row per window, so a row count can't tell a written row from a deduplicated
    // one: a written duplicate would be pruned to one row too. The latest row's id can: a write makes a newer row.
    const latestId = () => (d.prepare("SELECT id FROM provider_account_readings WHERE identity_key = ? ORDER BY observed_at DESC, id DESC LIMIT 1").get(key) as { id: number }).id;
    store.record(key, reading(true) as never);
    const first = latestId();
    store.record(key, reading(true) as never);
    expect(latestId()).toBe(first);
    store.record(key, reading(false) as never);
    expect(latestId()).toBeGreaterThan(first);
    expect((store.latest(key) as unknown as { codexReported?: unknown } | null)?.codexReported)
      .toEqual({ credits: { hasCredits: false, unlimited: false, balance: "1" }, spendControlReached: null });
  });

  it("S3: a row stored before this change (no facts) reloads as not read, availability unknown", () => {
    const d = cloneAllMigrationsTestDb();
    d.prepare(`INSERT INTO provider_account_readings
        (provider, identity_key, account_id, workspace_id, limit_id, email, plan_type, identity_source, observed_at, limit_evidence, windows_json, metadata_json)
        VALUES ('codex', 'codex:account:acct-1:codex', 'acct-1', NULL, 'codex', NULL, NULL, 'account/rateLimits/read accountId', ?, NULL, '[]', NULL)`).run(T0);
    const { w } = windows([], { db: d, start: at(1) });
    const c = credits(w.project(at(1))[0]);
    expect(c).toMatchObject({ credits: null, spendControlReached: null, creditAvailability: "unknown" });
    expect(String(c!["availabilityReason"])).toMatch(/not read/);
  });

  it("S4: only the selected credit fields are stored; extra fields on them are in no column and no JSON", () => {
    const d = cloneAllMigrationsTestDb();
    new ProviderAccountReadingsStore(d).record("codex:account:acct-1:codex", {
      identity: { accountId: "acct-1", workspaceId: null, limitId: "codex", email: null, planType: null, source: "account/rateLimits/read accountId" },
      windows: [], limitEvidence: null, observedAt: T0,
      codexReported: { credits: { hasCredits: true, unlimited: false, balance: "1", paymentToken: "SYNTHETIC-SECRET-1" }, spendControlReached: null, raw: "SYNTHETIC-SECRET-2" },
    } as never);
    const stored = JSON.stringify(storedRows(d));
    expect(stored).not.toContain("SYNTHETIC-SECRET");
    expect(stored).toContain("hasCredits");
  });
});
