// Slice-04 S-A (OPR.0.5.0.4, founder re-center A2) — HOST-LEVEL USAGE ROLLUP.
// Aggregates the seat-sourced C3 (Claude statusline) rows + C4 (Codex reactive)
// signals into ONE honest state row per (host, provider):
//   ok | nearing | limited (until resets_at when known) | explicit_unknown.
// THREE BINDING HONESTY CONDITIONS (PM):
//   (i)  host==account is a DEPLOYMENT INVARIANT, provenance-labeled as such —
//        rollup keys are (host, provider) ONLY; no account id is ever emitted;
//   (ii) conflicting seat windows on one host = FIRST-CLASS ANOMALY + explicit-
//        unknown host state, never a silent merge;
//   (iii) usage-limit granularity rides ONLY what the C3 rows already carry.

import { describe, it, expect } from "vitest";
import {
  rollupHostUsage,
  NEARING_THRESHOLD_PERCENT,
  CONFLICTING_RESETS_EPSILON_MS,
  type HostUsageRow,
} from "../src/domain/provider/host-usage-rollup.js";
import { collectFourBlockReadModel } from "../src/domain/provider/provider-collect.js";
import type { ProviderSignal } from "../src/domain/provider/provider-types.js";

const NOW = "2026-08-05T00:00:00.000Z";
const RESETS = "2026-08-05T03:00:00.000Z";

function claudeRow(seat: string, usedPercent: number | undefined, over: Partial<ProviderSignal> = {}): ProviderSignal {
  return {
    provider: "claude",
    seatSession: seat,
    sourceClass: usedPercent === undefined ? "unknown" : "provider_statusline",
    authority: usedPercent === undefined ? "unknown" : "account_cross_device",
    ...(usedPercent === undefined ? { unknownReason: "statusline_cache_absent" } : { usedPercent, window: "five_hour" as const, resetsAt: RESETS }),
    asOf: NOW,
    automationUse: usedPercent === undefined ? "do_not_automate" : "allow_switch_decision",
    ...over,
  };
}

function codexEventRow(over: Partial<ProviderSignal> = {}): ProviderSignal {
  return {
    provider: "codex",
    accountRef: "acct-profile-a", // input MAY carry it; the rollup must never emit it
    sourceClass: "provider_event",
    authority: "reactive_error",
    asOf: NOW,
    staleAfter: "2026-08-05T00:05:00.000Z",
    automationUse: "allow_switch_decision", // at_limit exhaustion
    ...over,
  };
}

function rowFor(rows: HostUsageRow[], provider: string): HostUsageRow {
  const r = rows.find((x) => x.provider === provider);
  expect(r, `expected a ${provider} rollup row`).toBeDefined();
  return r!;
}

describe("S-A host-level usage rollup (pure)", () => {
  it("claude OK: agreeing seat windows aggregate to ONE (host,provider) row with C3-carried granularity + the deployment-invariant provenance label", () => {
    const rows = rollupHostUsage({
      signals: [claudeRow("dev-a@r", 30), claudeRow("dev-b@r", 33)],
      codexProfilesPresent: false,
      now: NOW,
    });
    expect(rows).toHaveLength(1);
    const r = rowFor(rows, "claude");
    expect(r.host).toBe("local");
    expect(r.state).toBe("ok");
    expect(r.windows.length).toBeGreaterThan(0);
    expect(r.windows.every((w) => w.window === "five_hour")).toBe(true);
    expect(r.evidenceSeats.sort()).toEqual(["dev-a@r", "dev-b@r"]);
    expect(r.provenance.basis).toBe("one_account_per_host_deployment_invariant");
    expect(r.provenance.note).toMatch(/deployment invariant/i);
    expect(r.provenance.note).toMatch(/not.*account classification/i);
    expect(r.anomalies).toEqual([]);
    expect(r.asOf).toBe(NOW);
  });

  it("claude NEARING at the threshold; LIMITED at 100 with resets_at carried from the exhausted window", () => {
    const nearing = rollupHostUsage({
      signals: [claudeRow("a@r", NEARING_THRESHOLD_PERCENT)],
      codexProfilesPresent: false,
      now: NOW,
    });
    expect(rowFor(nearing, "claude").state).toBe("nearing");

    const limited = rollupHostUsage({
      signals: [claudeRow("a@r", 100)],
      codexProfilesPresent: false,
      now: NOW,
    });
    const lr = rowFor(limited, "claude");
    expect(lr.state).toBe("limited");
    expect(lr.resetsAt).toBe(RESETS);
  });

  it("(ii) CONFLICTING seat windows = first-class anomaly + explicit_unknown — NEVER a silent merge", () => {
    const otherReset = "2026-08-05T06:30:00.000Z"; // a different account's schedule
    const rows = rollupHostUsage({
      signals: [
        claudeRow("a@r", 30),
        claudeRow("b@r", 90, { resetsAt: otherReset }),
      ],
      codexProfilesPresent: false,
      now: NOW,
    });
    const r = rowFor(rows, "claude");
    expect(r.state).toBe("explicit_unknown");
    expect(r.unknownReason).toMatch(/conflict/i);
    expect(r.anomalies).toHaveLength(1);
    const a = r.anomalies[0]!;
    expect(a.kind).toBe("conflicting_seat_windows");
    expect(a.window).toBe("five_hour");
    expect(a.seats.sort()).toEqual(["a@r", "b@r"]);
    expect(a.evidence).toContain(RESETS);
    expect(a.evidence).toContain(otherReset);
    // the conflicting facts stay VISIBLE (no merged/averaged number is fabricated)
    expect(r.windows).toHaveLength(2);
  });

  it("(ii) tolerance: resets_at sampling skew INSIDE the epsilon does not conflict", () => {
    // ABSOLUTE anchor (ruled epsilon = 120s): 119s spread. Deliberately NOT computed from the
    // imported constant — an eps-relative fixture tracks constant drift and can never catch it.
    const skewed = new Date(Date.parse(RESETS) + 119_000).toISOString();
    const rows = rollupHostUsage({
      signals: [claudeRow("a@r", 30), claudeRow("b@r", 31, { resetsAt: skewed })],
      codexProfilesPresent: false,
      now: NOW,
    });
    const r = rowFor(rows, "claude");
    expect(r.state).toBe("ok");
    expect(r.anomalies).toEqual([]);
  });

  it("(ii) the ruled epsilon VALUE is pinned (drift in either direction is a deliberate re-rule, not an accident)", () => {
    expect(CONFLICTING_RESETS_EPSILON_MS).toBe(120_000);
  });

  it("(ii) boundary, just-OUTSIDE: eps+1s divergence IS a conflict — first-class anomaly + explicit_unknown (guard 6b2e84d3: the epsilon is falsifiable from above)", () => {
    // ABSOLUTE anchor: 121s spread — one second OUTSIDE the ruled 120s epsilon. Under any
    // upward constant drift (the guard's 30x probe) this stops conflicting and FAILS here.
    const skewed = new Date(Date.parse(RESETS) + 121_000).toISOString();
    const rows = rollupHostUsage({
      signals: [claudeRow("a@r", 30), claudeRow("b@r", 31, { resetsAt: skewed })],
      codexProfilesPresent: false,
      now: NOW,
    });
    const r = rowFor(rows, "claude");
    expect(r.state).toBe("explicit_unknown");
    expect(r.anomalies).toHaveLength(1);
    expect(r.anomalies[0]!.kind).toBe("conflicting_seat_windows");
    expect(r.anomalies[0]!.seats.sort()).toEqual(["a@r", "b@r"]);
  });

  it("claude all-unknown seat rows → explicit_unknown carrying the unknownReason (never ok-by-absence)", () => {
    const rows = rollupHostUsage({
      signals: [claudeRow("a@r", undefined), claudeRow("b@r", undefined)],
      codexProfilesPresent: false,
      now: NOW,
    });
    const r = rowFor(rows, "claude");
    expect(r.state).toBe("explicit_unknown");
    expect(r.unknownReason).toBeTruthy();
  });

  describe("#5537: only current, readable readings decide the claude row", () => {
    const YESTERDAY = "2026-08-04T00:00:00.000Z";
    const PASSED = "2026-08-04T23:59:00.000Z";
    const claude = (...signals: ProviderSignal[]) => rowFor(rollupHostUsage({ signals, codexProfilesPresent: false, now: NOW }), "claude");
    const atLimit = codexEventRow({ provider: "claude", accountRef: undefined, seatSession: "a@r" });

    it.each([-5, 250, NaN, Infinity])("a used percentage of %s is unknown and names the value; the provider's own limit event still counts", (used) => {
      const r = claude(claudeRow("a@r", used));
      expect(r.state).toBe("explicit_unknown");
      expect(r.unknownReason).toBe(`unreadable_reading: a@r's five_hour window reported ${used}, not a percentage from 0 to 100`);
      expect(r.windows).toEqual([expect.objectContaining({ usedPercent: used, asOf: NOW, seatSession: "a@r" })]);
      expect(claude(claudeRow("a@r", used), atLimit).state).toBe("limited");
    });

    it("0 and 100 are readings: 0 is ok, 100 is limited", () => {
      expect(claude(claudeRow("a@r", 0)).state).toBe("ok");
      expect(claude(claudeRow("a@r", 100))).toMatchObject({ state: "limited", resetsAt: RESETS });
    });

    it("an unreadable reading beside a current one leaves the current one to decide", () => {
      expect(claude(claudeRow("a@r", 250), claudeRow("b@r", 85)).state).toBe("nearing");
    });

    it("a reset time that can't be read is unknown below 100%; at 100% the row is limited with no lift time", () => {
      for (const used of [40, 99]) {
        const r = claude(claudeRow("a@r", used, { resetsAt: "soon" }));
        expect(r.state).toBe("explicit_unknown");
        expect(r.unknownReason).toBe(`unreadable_reading: a@r's five_hour window reported a reset time that can't be read: "soon"`);
      }
      const limited = claude(claudeRow("a@r", 100, { resetsAt: "soon" }));
      expect(limited.state).toBe("limited");
      expect(limited).not.toHaveProperty("resetsAt");
      expect(claude(claudeRow("a@r", 10, { resetsAt: undefined })).state).toBe("ok");
    });

    it("a 100% whose reset can't be read decides only while it is current: an old one is unknown", () => {
      const r = claude(claudeRow("a@r", 100, { resetsAt: "soon", asOf: YESTERDAY }));
      expect(r.state).toBe("explicit_unknown");
      expect(r.unknownReason).toBe(`stale_reading: a@r's five_hour window was last read at ${YESTERDAY}`);
    });

    it("an old 10% is unknown, not ok, and stays visible with its time", () => {
      const r = claude(claudeRow("a@r", 10, { asOf: YESTERDAY }));
      expect(r.state).toBe("explicit_unknown");
      expect(r.unknownReason).toBe(`stale_reading: a@r's five_hour window was last read at ${YESTERDAY}`);
      expect(r.windows).toEqual([expect.objectContaining({ usedPercent: 10, asOf: YESTERDAY })]);
    });

    it("a reading is current until its own staleAfter; without one, for 15 minutes", () => {
      const ago = (minutes: number) => new Date(Date.parse(NOW) - minutes * 60_000).toISOString();
      expect(claude(claudeRow("a@r", 10, { asOf: ago(15) })).state).toBe("ok");
      expect(claude(claudeRow("a@r", 10, { asOf: ago(16) })).state).toBe("explicit_unknown");
      expect(claude(claudeRow("a@r", 10, { asOf: ago(60), staleAfter: ago(-1) })).state).toBe("ok");
      expect(claude(claudeRow("a@r", 10, { asOf: ago(2), staleAfter: ago(1) })).state).toBe("explicit_unknown");
    });

    it("a reading whose reset has passed is unknown, also at 100%", () => {
      for (const used of [10, 100]) {
        const r = claude(claudeRow("a@r", used, { resetsAt: PASSED }));
        expect(r.state).toBe("explicit_unknown");
        expect(r.unknownReason).toBe(`stale_reading: a@r's five_hour window reset at ${PASSED} and was last read at ${NOW}`);
      }
    });

    it("an old 100% stays limited until its reset, unless a current reading of the same window says otherwise", () => {
      const old = claudeRow("a@r", 100, { asOf: YESTERDAY });
      expect(claude(old)).toMatchObject({ state: "limited", resetsAt: RESETS });
      expect(claude(old, claudeRow("b@r", 20)).state).toBe("ok");
      expect(claude({ ...old, resetsAt: PASSED }).state).toBe("explicit_unknown");
      expect(claude({ ...old, resetsAt: undefined }).state).toBe("explicit_unknown");
    });

    it("an old weekly 100% holds the row beside a current five-hour 20%", () => {
      const weeklyReset = "2026-08-07T00:00:00.000Z";
      const old = claudeRow("a@r", 100, { window: "weekly", resetsAt: weeklyReset, asOf: YESTERDAY });
      expect(claude(old, claudeRow("a@r", 20))).toMatchObject({ state: "limited", resetsAt: weeklyReset });
    });

    const weekly = (used: number, over: Partial<ProviderSignal> = {}) => claudeRow("a@r", used, { window: "weekly", ...over });

    it("a limited row gives no lift time while another window may be exhausted with a reset nobody knows", () => {
      const five = claudeRow("a@r", 100);
      for (const other of [
        weekly(100, { resetsAt: "unknown" }),
        weekly(100, { resetsAt: "unknown", asOf: YESTERDAY }),
        weekly(100, { resetsAt: undefined, asOf: YESTERDAY }),
        weekly(250),
      ]) {
        const r = claude(five, other);
        expect(r.state).toBe("limited");
        expect(r).not.toHaveProperty("resetsAt");
      }
    });

    it("another window keeps the lift time when it isn't at its limit, has reset, or has a current reading", () => {
      const five = claudeRow("a@r", 100);
      for (const others of [
        [weekly(30, { resetsAt: "unknown" })],
        [weekly(100, { resetsAt: PASSED })],
        [weekly(250, { resetsAt: PASSED })],
        [weekly(250), { ...weekly(20), seatSession: "b@r" }],
      ]) {
        expect(claude(five, ...others)).toMatchObject({ state: "limited", resetsAt: RESETS });
      }
    });

    it("a weekly 100% whose reset can't be read limits the row beside a lower window", () => {
      const r = claude(claudeRow("a@r", 20), weekly(100, { resetsAt: "unknown" }));
      expect(r.state).toBe("limited");
      expect(r).not.toHaveProperty("resetsAt");
    });

    it("the row isn't ok while a window it was given has no usable reading; nearing and limited still hold", () => {
      const cases: Array<[ProviderSignal, string]> = [
        [weekly(250), "unreadable_reading: a@r's weekly window reported 250, not a percentage from 0 to 100"],
        [weekly(30, { resetsAt: "unknown" }), `unreadable_reading: a@r's weekly window reported a reset time that can't be read: "unknown"`],
        [weekly(30, { asOf: YESTERDAY }), `stale_reading: a@r's weekly window was last read at ${YESTERDAY}`],
        [weekly(30, { resetsAt: PASSED }), `stale_reading: a@r's weekly window reset at ${PASSED} and was last read at ${NOW}`],
        [weekly(100, { resetsAt: undefined, asOf: YESTERDAY }), `stale_reading: a@r's weekly window was last read at ${YESTERDAY}`],
      ];
      for (const [other, unknownReason] of cases) {
        expect(claude(claudeRow("a@r", 20), other)).toMatchObject({ state: "explicit_unknown", unknownReason });
        expect(claude(claudeRow("a@r", 85), other).state).toBe("nearing");
        expect(claude(claudeRow("a@r", 20), other, atLimit).state).toBe("limited");
        // Another seat's current reading of that window decides it.
        expect(claude(claudeRow("a@r", 20), other, { ...weekly(20), seatSession: "b@r" }).state).toBe("ok");
      }
    });

    it("of two windows without a usable reading, the unreadable one is named before the old one", () => {
      const old = claudeRow("a@r", 30, { window: "monthly", asOf: YESTERDAY });
      expect(claude(claudeRow("a@r", 20), old, weekly(250)).unknownReason).toBe("unreadable_reading: a@r's weekly window reported 250, not a percentage from 0 to 100");
    });

    it("missing, stale, unreadable and conflicting each give their own reason", () => {
      const reasons = [
        claude(claudeRow("a@r", undefined)),
        claude(claudeRow("a@r", 10, { asOf: YESTERDAY })),
        claude(claudeRow("a@r", 250)),
        claude(claudeRow("a@r", 10), claudeRow("b@r", 10, { resetsAt: "2026-08-05T04:00:00.000Z" })),
      ].map((r) => { expect(r.state).toBe("explicit_unknown"); return r.unknownReason!; });
      expect(reasons[0]).toBe("statusline_cache_absent");
      expect(reasons[1]).toMatch(/^stale_reading: /);
      expect(reasons[2]).toMatch(/^unreadable_reading: /);
      expect(reasons[3]).toMatch(/conflict/i);
    });

    it("an old reading with another reset is no conflict beside a current one", () => {
      const r = claude(claudeRow("a@r", 30), claudeRow("b@r", 90, { asOf: YESTERDAY, resetsAt: "2026-08-05T06:30:00.000Z" }));
      expect(r.state).toBe("ok");
      expect(r.anomalies).toEqual([]);
      expect(r.windows).toHaveLength(2);
    });
  });

  it("codex: a FRESH at-limit event → limited (exhaustion evidence; resets_at absent is honest)", () => {
    const rows = rollupHostUsage({
      signals: [codexEventRow()],
      codexProfilesPresent: true,
      now: NOW,
    });
    const r = rowFor(rows, "codex");
    expect(r.state).toBe("limited");
    expect(r.resetsAt).toBeUndefined();
  });

  it("codex: an advisory-only event (stream/stop error) is NOT usage evidence → explicit_unknown, not limited and not ok", () => {
    const rows = rollupHostUsage({
      signals: [codexEventRow({ automationUse: "advisory_only" })],
      codexProfilesPresent: true,
      now: NOW,
    });
    expect(rowFor(rows, "codex").state).toBe("explicit_unknown");
  });

  it("codex: a STALE at-limit event never drives limited (BR-2 class; inclusive expiry)", () => {
    const rows = rollupHostUsage({
      signals: [codexEventRow({ staleAfter: NOW })], // now >= staleAfter → stale
      codexProfilesPresent: true,
      now: NOW,
    });
    expect(rowFor(rows, "codex").state).toBe("explicit_unknown");
  });

  it("codex present (profiles on disk) with ZERO signals → an explicit_unknown row naming the missing meter — the blindside is surfaced, not omitted", () => {
    const rows = rollupHostUsage({ signals: [], codexProfilesPresent: true, now: NOW });
    const r = rowFor(rows, "codex");
    expect(r.state).toBe("explicit_unknown");
    expect(r.unknownReason).toMatch(/meter|no usage/i);
  });

  it("(i) NO account identity ever appears in any rollup row — even when input signals carry accountRef", () => {
    const rows = rollupHostUsage({
      signals: [codexEventRow(), claudeRow("a@r", 42, { accountRef: "acct-claude-forged" })],
      codexProfilesPresent: true,
      now: NOW,
    });
    const json = JSON.stringify(rows);
    expect(json).not.toContain("accountRef");
    expect(json).not.toContain("accountId");
    expect(json).not.toContain("acct-profile-a");
    expect(json).not.toContain("acct-claude-forged");
  });

  it("providers with no deployment presence emit NO row (no claude seats, no codex profiles)", () => {
    expect(rollupHostUsage({ signals: [], codexProfilesPresent: false, now: NOW })).toEqual([]);
  });
});

describe("S-A composition — hostUsage rides the read model (additive block)", () => {
  it("collectFourBlockReadModel emits hostUsage aggregated from the SAME signals it collected", () => {
    const model = collectFourBlockReadModel({
      readCodexAuth: () => ({ profiles: ["p1"], seats: [] }),
      listSeats: () => [],
      collectSignals: () => [codexEventRow()],
      now: () => NOW,
    });
    expect(model.hostUsage).toBeDefined();
    const codex = model.hostUsage!.find((r) => r.provider === "codex");
    expect(codex?.state).toBe("limited");
    expect(JSON.stringify(model.hostUsage)).not.toContain("accountRef");
  });
});
