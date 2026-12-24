import { describe, it, expect } from "vitest";
import {
  makeParkedOwnerConsumerPolicy, makeRigAnchor, openPromptRefusals, currentParkedOwnerNoInputFailure,
  RESERVE_PREFIX, CLOSE_PREFIX, REFUSED_PREFIX, FAILED_PREFIX, DELIVERED_PREFIX, HELD_PREFIX, PARKED_OWNER_POLICY_NAME,
  type ParkedOwnerConsumerDeps, type ParkedSeatDiagnosisView, type RowTransitionView,
} from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";

// A row a seat holds for weeks collects a reserve per reminder, and its keys stay open until the seat reads not-parked.
// Reading such a row must stay linear in its history, with the same answers as the per-key scans it replaced.

const RIG = "scale-rig";
const SEAT = `dev-impl@${RIG}`;
const QUOTA = "; code retained_quota_full; input not_reached;";
const TERMINAL = "; code terminal_seat; input not_reached;";

/** The per-key scans these reads replaced, kept here as the reference their answers must equal. */
function keyOf(note: string): string | null {
  for (const prefix of [RESERVE_PREFIX, CLOSE_PREFIX, REFUSED_PREFIX, FAILED_PREFIX, DELIVERED_PREFIX]) {
    if (!note.startsWith(prefix)) continue;
    const m = note.slice(prefix.length).trim().match(/^([^;()]+?)(?:;|\s*\(|$)/);
    return m ? m[1]!.trim() : null;
  }
  return null;
}
function referenceOpenKeys(transitions: RowTransitionView[]): string[] {
  const closed = new Set<string>();
  const open: string[] = [];
  for (let i = transitions.length - 1; i >= 0; i--) {
    const note = transitions[i]!.transitionNote ?? "";
    const key = keyOf(note);
    if (!key) continue;
    if (note.startsWith(CLOSE_PREFIX)) closed.add(key);
    else if (note.startsWith(RESERVE_PREFIX) && !closed.has(key) && !open.includes(key)) open.push(key);
  }
  return open;
}
function referenceRefusals(transitions: RowTransitionView[]) {
  return referenceOpenKeys(transitions).flatMap(key => {
    const refusal = transitions.find(t => t.transitionNote?.startsWith(REFUSED_PREFIX) && keyOf(t.transitionNote) === key);
    if (!refusal) return [];
    const reserve = transitions.find(t => t.transitionNote?.startsWith(RESERVE_PREFIX) && keyOf(t.transitionNote) === key);
    const ids = reserve?.transitionNote?.split("; obligations ")[1]?.split(",") ?? [];
    return [{ key, ids, refusedAt: refusal.ts, note: refusal.transitionNote ?? "" }];
  });
}

function referenceNoInputFailure(transitions: RowTransitionView[]) {
  const reserve = [...transitions].reverse().find(t => t.transitionNote?.startsWith(RESERVE_PREFIX));
  const key = reserve?.transitionNote && keyOf(reserve.transitionNote);
  if (!key || !referenceOpenKeys(transitions).includes(key)) return null;
  for (const t of [...transitions].reverse()) {
    if (t.transitionNote?.startsWith(HELD_PREFIX)) return null;
    if (t.transitionNote?.startsWith(`${FAILED_PREFIX} ${key}${QUOTA}`)) return { code: "retained_quota_full", ts: t.ts, transitionId: t.transitionId };
    if (t.transitionNote?.startsWith(`${FAILED_PREFIX} ${key}${TERMINAL}`)) return { code: "terminal_seat", ts: t.ts, transitionId: t.transitionId };
  }
  return null;
}

/** Deterministic pseudo-random numbers, so a failing history can be reproduced from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function randomHistory(seed: number, length: number): RowTransitionView[] {
  const next = rng(seed);
  const keys = Array.from({ length: 6 }, (_, i) => `${SEAT}|hash${i % 3}#k${seed}-${i}`);
  const pick = () => keys[Math.floor(next() * keys.length)]!;
  const out: RowTransitionView[] = [];
  for (let i = 0; i < length; i++) {
    const key = pick();
    const r = next();
    const note = r < 0.25 ? `${RESERVE_PREFIX} ${key}; generation g${Math.floor(next() * 2)}; retention-state AA; obligations q1,q${i}`
      : r < 0.38 ? `${CLOSE_PREFIX} ${key} (no longer observed parked)`
      : r < 0.52 ? `${REFUSED_PREFIX} ${key}; Refused: at an interactive prompt ${i}`
      : r < 0.62 ? `${FAILED_PREFIX} ${key}${[QUOTA, TERMINAL, "; detail:"][Math.floor(next() * 3)]} reason ${i}`
      : r < 0.7 ? `${DELIVERED_PREFIX} ${key}`
      : r < 0.75 ? `${HELD_PREFIX} ${SEAT}|hash0`
      : r < 0.8 ? null
      : `seat note ${i}`;
    out.push({ ts: new Date(Date.UTC(2026, 11, 1) + i * 1000).toISOString(), transitionNote: note, actorSession: SEAT, state: "in-progress", transitionId: i + 1 });
  }
  return out;
}

/** One row as a long-held seat leaves it: `keys` reserves never closed, each delivered, every `refusedEvery`th refused. */
function accumulatedRow(keys: number, refusedEvery: number, ids: string[]): RowTransitionView[] {
  const out: RowTransitionView[] = [];
  const push = (note: string) => out.push({
    ts: new Date(Date.UTC(2026, 10, 1) + out.length * 1000).toISOString(), transitionNote: note,
    actorSession: "watchdog@system", state: "in-progress", transitionId: out.length + 1,
  });
  for (let i = 0; i < keys; i++) {
    const key = `${SEAT}|0123456789abcdef#00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    push(`${RESERVE_PREFIX} ${key}; generation gen-old; retention-state AA; obligations ${ids.join(",")}`);
    push(`${DELIVERED_PREFIX} ${key}`);
    if (refusedEvery > 0 && i % refusedEvery === 0) push(`${REFUSED_PREFIX} ${key}; Refused: '${SEAT}' is at an interactive prompt`);
    push("park wake fired: watchdog; delivery=ok; awaiting owner consumption");
  }
  return out;
}

function job(): PolicyJob {
  return {
    jobId: "job-scale", policy: PARKED_OWNER_POLICY_NAME, target: { session: makeRigAnchor(RIG) }, intervalSeconds: 120,
    activeWakeIntervalSeconds: null, scanIntervalSeconds: null, context: {}, lastEvaluationAt: null, lastFireAt: null,
    registeredBySession: "daemon@kernel", registeredAt: "2026-12-01T00:00:00.000Z",
  } as PolicyJob;
}

function deps(seat: ParkedSeatDiagnosisView, rows: Map<string, RowTransitionView[]>, appended: string[]): ParkedOwnerConsumerDeps {
  return {
    diagnoseRig: () => ({ seats: [seat] }),
    history: { listForJob: () => [], countForJob: () => 0 },
    rows: {
      listTransitions: (q) => [...(rows.get(q) ?? [])],
      appendNote: (_q, note) => { appended.push(note); return { ok: true }; },
      recordNudgeResult: () => undefined,
      listOpenIds: () => seat.obligations.items.map(r => r.qitemId),
    },
    occupantGeneration: () => "gen-new",
  };
}

describe("parked-owner rows with a long reserve history", () => {
  it("reads open refusals and the no-input failure exactly as the per-key scans did", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const history = randomHistory(seed, 1 + (seed % 60));
      expect(openPromptRefusals(history), `seed ${seed}`).toEqual(referenceRefusals(history));
      expect(currentParkedOwnerNoInputFailure(history), `seed ${seed}`).toEqual(referenceNoInputFailure(history));
    }
  });

  it("reads 7,000 open keys on one row in linear time", () => {
    const row = accumulatedRow(7_000, 3, ["q1"]);
    const started = performance.now();
    const refusals = openPromptRefusals(row);
    const elapsed = performance.now() - started;
    expect(refusals).toHaveLength(Math.ceil(7_000 / 3));
    // The per-key scans took about 30 s here; one pass takes tens of milliseconds.
    expect(elapsed).toBeLessThan(2_000);
  });

  it("evaluates a parked seat whose primary row holds 7,000 open keys without holding the loop", async () => {
    const ids = ["qitem-a", "qitem-b"];
    const rows = new Map([[ids[0]!, accumulatedRow(7_000, 0, ids)], [ids[1]!, []]]);
    const seat: ParkedSeatDiagnosisView = {
      sessionName: SEAT, parked: true, activity: { value: "idle-at-prompt", needsInput: { count: 0, reason: null } },
      obligations: { items: ids.map(qitemId => ({ qitemId, state: "in-progress", summary: null })), held: [] },
    };
    const appended: string[] = [];
    const started = performance.now();
    const evaluation = await makeParkedOwnerConsumerPolicy(deps(seat, rows, appended)).evaluate(job());
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(evaluation.action).toBe("send");
    expect(appended.filter(n => n.startsWith(RESERVE_PREFIX))).toHaveLength(1);
  });

  it("closes every open key once when the seat reads not parked", async () => {
    const ids = ["qitem-a"];
    const rows = new Map([[ids[0]!, accumulatedRow(3_000, 0, ids)]]);
    const seat: ParkedSeatDiagnosisView = {
      sessionName: SEAT, parked: false, activity: { value: "working", needsInput: { count: 0, reason: null } },
      obligations: { items: ids.map(qitemId => ({ qitemId, state: "in-progress", summary: null })), held: [] },
    };
    const appended: string[] = [];
    const evaluation = await makeParkedOwnerConsumerPolicy(deps(seat, rows, appended)).evaluate(job());
    expect(evaluation.action).toBe("skip");
    expect(appended).toHaveLength(3_000);
    expect(new Set(appended).size).toBe(3_000);
    expect(appended.every(n => n.startsWith(CLOSE_PREFIX))).toBe(true);
  });
});
