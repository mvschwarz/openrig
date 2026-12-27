// Slice-04 (OPR.0.5.0.4) — the four-block ASSEMBLY (packet 3ffa3c22 §1, proof item 4).
// A PURE assembler over already-collected inputs (no CLI/auth I/O — collection is a separate
// seam). It emits real bound rows + explicit unbound rows (no registry placement, no anomaly),
// computes same_account_on_n_seats ONLY from repeated real account IDs, attaches anomalies
// deterministically, preserves signals unchanged, and invents no IDs/boundAt/asOf.

import type {
  BindingAnomaly,
  BindingSeatAccount,
  FourBlockReadModel,
  ProviderAccount,
  ProviderBinding,
  ProviderSignal,
  SameAccountOnNSeatsAnomaly,
  SeatAccountConfiguration,
  SeatAssignment,
  SeatConfiguredAccount,
} from "./provider-types.js";

const RIG_VIEW_NOTE =
  "one rig's view, not a security boundary. Left out: host usage, usage allowances and cross-seat summaries, which span rigs; "
  + "and readings that can't be tied to this rig's seats. A Codex account signal or account row is included by these seats' "
  + "configured account, which other rigs may use too.";
const WITHHELD_DETAIL = "withheld from the rig view: the stored text names a seat outside this rig";

/**
 * A collected seat↔account fact — a discriminated bound/unbound union over the honest field
 * set (no anomalies; the assembler computes those). Mirrors ProviderBinding so the collector
 * never has to fabricate account/binding data for an unbound seat.
 */
export type RawSeatBinding =
  | { accountId: string; seatSession: string; rigName: string; boundAt: string; bindingSource: string }
  | { accountId: null; seatSession: string; rigName: string; boundAt: null; bindingSource: null };

export interface AssembleInput {
  accounts: ProviderAccount[];
  rawBindings: RawSeatBinding[];
  signals: ProviderSignal[];
  /** The read model's asOf — a real caller-provided timestamp; anomalies borrow it (not invented). */
  asOf: string;
}

export function assembleFourBlock(input: AssembleInput): FourBlockReadModel {
  const { accounts, rawBindings, signals, asOf } = input;

  // Group DISTINCT seat sessions by REAL account id (unbound/null-account seats never
  // contribute). A Set so duplicate raw rows for the same account+seat cannot inflate the count.
  const seatsByAccount = new Map<string, Set<string>>();
  for (const rb of rawBindings) {
    if (rb.accountId === null) continue;
    const set = seatsByAccount.get(rb.accountId) ?? new Set<string>();
    set.add(rb.seatSession);
    seatsByAccount.set(rb.accountId, set);
  }

  // A same_account_on_n_seats anomaly per account genuinely shared across >= 2 DISTINCT seats.
  const sharedAnomalyByAccount = new Map<string, SameAccountOnNSeatsAnomaly>();
  for (const [accountId, seats] of seatsByAccount) {
    if (seats.size < 2) continue;
    const sortedSeats = [...seats].sort(); // deterministic
    sharedAnomalyByAccount.set(accountId, {
      kind: "same_account_on_n_seats",
      count: sortedSeats.length,
      seats: sortedSeats,
      evidence: `account ${accountId} bound on ${sortedSeats.length} seats: ${sortedSeats.join(", ")}`,
      asOf,
    });
  }

  const bindings: ProviderBinding[] = rawBindings.map((rb) => {
    if (rb.accountId === null) {
      // No applicable registry placement says nothing about the account the seat uses, so it isn't an anomaly:
      // the null placement fields already state the measured fact.
      return {
        accountId: null,
        seatSession: rb.seatSession,
        rigName: rb.rigName,
        boundAt: null,
        bindingSource: null,
        anomalies: [],
      };
    }
    const shared = sharedAnomalyByAccount.get(rb.accountId);
    const anomalies: BindingAnomaly[] = shared ? [shared] : [];
    return {
      accountId: rb.accountId,
      seatSession: rb.seatSession,
      rigName: rb.rigName,
      boundAt: rb.boundAt,
      bindingSource: rb.bindingSource,
      anomalies,
    };
  });

  return {
    accounts,
    bindings,
    signals, // preserved unchanged
    asOf,
  };
}

/**
 * #2771: the model as one rig's view. Pure. `rigIds[i]` is the rig of `bindings[i]` (and of `seatAccounts[i]`), so seats
 * are selected by rig id: two rigs can share a name, and so their session names. Signals carry no rig id, so a session
 * name another rig's seat also has attributes nothing to this one.
 */
export function scopeReadModelToRig(model: FourBlockReadModel, rigIds: string[], rig: { id: string; name: string }): FourBlockReadModel {
  const inRig = (_row: unknown, i: number) => rigIds[i] === rig.id;
  const outside = new Set(model.bindings.filter((b, i) => !inRig(b, i)).map((b) => b.seatSession));
  const mine = model.bindings.filter(inRig);
  const attributable = mine.filter((b) => !outside.has(b.seatSession));
  const sessions = new Set(attributable.map((b) => b.seatSession));
  const accountIds = new Set(attributable.flatMap((b) => (b.accountId === null ? [] : [b.accountId])));
  const foreign = [...outside].filter((s) => !mine.some((b) => b.seatSession === s));
  // A "." continues a name only when more of the name follows it; otherwise it ends a sentence.
  const namesForeignSeat = (text: string) =>
    foreign.some((s) => new RegExp(`(?<![\\w@-]\\.?)${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\.?[\\w@-])`).test(text));
  // Stored switch and restart results say "in rig <id>" or "in rig <name> (<id>)", also for seats since removed.
  // A name may hold "." or "@"; both wordings follow it with " (" or ",".
  const namesForeignRig = (text: string) =>
    [...text.matchAll(/\bin rig ([\w.@-]+)(?: \(([\w-]+)\))?/g)].some(([, named, id]) =>
      (named !== rig.id && named !== rig.name) || (id !== undefined && id !== "archived" && id !== rig.id));
  const scopeAssignment = (a: SeatAssignment): SeatAssignment => {
    const intended = a.intended?.requestedBy && !mine.some((b) => b.seatSession === a.intended!.requestedBy)
      ? { ...a.intended, requestedBy: "a seat not currently listed in this rig" } : a.intended;
    let applied = a.applied;
    const stored = `${applied?.detail}\n${applied?.recovery ?? ""}`;
    if (applied && (namesForeignSeat(stored) || namesForeignRig(stored))) {
      const { recovery: _withheld, ...rest } = applied;
      applied = { ...rest, detail: WITHHELD_DETAIL };
    }
    return { ...a, intended, applied };
  };
  // The Codex seat registry is keyed by session name alone, so a row for a shared name may be the other rig's seat's.
  const otherRigsRow = (session: string, configured?: SeatAccountConfiguration) =>
    outside.has(session) && configured?.source === "registry";
  const UNATTRIBUTED = { source: "unknown" as const, reason: "the registry row for this session name can't be tied to this rig's seat" };
  // An assignment compared against such a row (state, override) derives from it, so it goes with the row.
  const assignmentOf = (row: { assignment?: SeatAssignment }, unattributed: boolean) =>
    !row.assignment || (unattributed && row.assignment.intended) ? {} : { assignment: scopeAssignment(row.assignment) };
  const bindingOf = ({ assignment, ...b }: ProviderBinding & BindingSeatAccount): ProviderBinding & BindingSeatAccount => {
    const unattributed = otherRigsRow(b.seatSession, b.configured);
    const seen = {
      ...b,
      ...(unattributed ? { configured: UNATTRIBUTED } : {}),
      ...assignmentOf({ assignment }, unattributed),
    };
    return outside.has(b.seatSession)
      ? { ...seen, accountId: null, boundAt: null, bindingSource: null, anomalies: [] }
      : { ...seen, anomalies: b.anomalies.filter((an) => an.kind !== "same_account_on_n_seats") } as ProviderBinding & BindingSeatAccount;
  };
  const seatAccountOf = ({ assignment, registryNotes, observed, ...row }: SeatConfiguredAccount): SeatConfiguredAccount => {
    const shared = outside.has(row.seatSession);
    const unattributed = otherRigsRow(row.seatSession, row.configured);
    // A shared name's notes come from that registry row or count the seats that share it, in whichever rig.
    const notes = shared ? [] : (registryNotes ?? []).map((n) =>
      n.startsWith("registry row names rig ") ? "registry row names a rig other than this seat's" : n);
    const { differsFrom: _otherSeats, note, ...seen } = observed ?? {};
    return {
      ...row,
      ...(unattributed ? { configured: UNATTRIBUTED } : {}),
      ...(notes.length ? { registryNotes: notes } : {}),
      // differsFrom names other seats; a withheld note counts them.
      ...(!observed ? {} : {
        observed: observed.withheld && shared ? { ...seen, note: "observation withheld: this session name can't be tied to one seat" }
          : observed.differsFrom ? seen : observed,
      }),
      ...assignmentOf({ assignment }, unattributed),
    };
  };

  // hostUsage and usage are left off by construction: both aggregate across rigs.
  return {
    accounts: model.accounts.filter((a) => accountIds.has(a.accountId)),
    bindings: mine.map(bindingOf),
    signals: model.signals.filter((s) => s.seatSession !== undefined
      ? sessions.has(s.seatSession)
      : s.accountRef !== undefined && accountIds.has(s.accountRef)),
    asOf: model.asOf,
    ...(model.seatAccounts ? {
      seatAccounts: model.seatAccounts.filter(inRig).map(seatAccountOf),
    } : {}),
    scope: { rigId: rig.id, rigName: rig.name, note: RIG_VIEW_NOTE },
  };
}
