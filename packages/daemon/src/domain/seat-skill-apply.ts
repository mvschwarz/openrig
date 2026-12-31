import fs from "node:fs";
import nodePath from "node:path";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { OutboxHandler, type OutboxEntry } from "./outbox-handler.js";
import {
  inspectSkillDirectory, reconcileSkillLoadout, resolveSkillLoadout,
  type CatalogSkill, type ReconcileSkillLoadoutResult, type SkillRuntime,
} from "./skill-catalog.js";
import type { SkillRejection } from "./skill-discovery.js";
import { readFootprintAnswer, type FootprintAnswer } from "./footprint-choice.js";
import type { SettingsStore } from "./user-settings/settings-store.js";
import { followSeatSkills, removeSeatSkillCopies, scanSeatSkills, seatCatalogSkillFiles, seatSkillLocation, seatSkillPaths, seatSkillStates, writeSeatSkillCatalog, type SeatSkillPaths, type SeatSkillSelection, type SeatSkillStateRow, type SeatSkillStates, resolveSeatSkillRouter, writeSeatSkillRouter, type SeatSkillRouter } from "./seat-skill-storage.js";
import { seatLaunchAdditionsReport, type SeatLaunchAdditionsReport } from "./seat-launch-additions.js";

// OPR.0.7.0.13 (B) — the seat mode of `rig skill loadout`: inspect a seat's stored selection, or apply it and tell the
// running seat. Disk state and delivery state are kept apart. A delivery is recorded against the catalog's digest AND
// the receiving occupant (its generation), so a predecessor's delivery never counts for a fresh successor, and only the
// transport's own evidence is reported: rendering is not the agent having read anything. An attempt that didn't come back
// `delivered` is never resent blindly; the next invocation reports it for a targeted readback instead, and only an
// explicit resend after a finished, undelivered attempt sends it again.
//
// Each attempt is an outbox row, reserved and claimed (pending, then sending) in one transaction BEFORE the send and
// finalized after it, with the outbox's own compare-and-set. So two overlapping calls can't both send, and an attempt
// interrupted mid-send stays `sending` until the daemon's next start recovers it as indeterminate, never resent. The
// row's id is the transport's delivery id, so a typing guard's retention lands on the same row.

type Db = { prepare(sql: string): { get(...params: unknown[]): unknown; all?(...params: unknown[]): unknown[] } };

export interface SeatRef {
  nodeId: string;
  rigId: string;
  logicalId: string;
  runtime: "claude-code" | "codex" | "omp-tui";
  sessionName: string;
  cwd: string;
}

export interface SeatSkill { id: string; trigger: string; path: string }

export interface SeatDeliveryRecord {
  occupant: string;
  digest: string;
  deliveryId: string;
  /** The attempt's state in the outbox: `unconfirmed` is the outbox's indeterminate (rendered but not confirmed, an
   *  unknown result, or an attempt recovered after an interruption); `in-flight` is reserved or sending right now, or
   *  interrupted and not yet recovered. */
  outcome: "delivered" | "unconfirmed" | "failed" | "retained" | "in-flight";
  at: string;
}

export interface SeatSkillInspection {
  seat: SeatRef;
  storage: string | null;
  skills: SeatSkill[];
  /** Each SKILL.md in the seat's storage that OpenRig couldn't index, with the parser's own reason, as the files are now.
   *  The files are unchanged, and the seat's harness may still load them itself. */
  rejected: SkillRejection[];
  catalogDigest: string | null;
  occupant: string | null;
  /** The latest delivery attempt to the current occupant, if any. */
  delivery: SeatDeliveryRecord | null;
  /** The last attempt to the current occupant that was confirmed delivered, kept apart from a newer unresolved one. */
  confirmed: SeatDeliveryRecord | null;
  /** OPR.0.7.0.13 (router): the seat's one generated router skill, or null when the seat has no storage. `written` says
   *  only that the router file matches what OpenRig last wrote there, not that it covers today's selection: `--apply`
   *  rewrites it best-effort and swallows a write error, so a failed rewrite leaves the earlier router reported. The
   *  bootstrap line is reported apart from it. */
  router: SeatSkillRouter | null;
  /** OPR.0.7.0.13 (router): the person's saved answer on the one-line bootstrap (slice 20's `readFootprintAnswer`), or
   *  `unknown` when the setting couldn't be read. Whether a launch could write the line is that launch's own result;
   *  this read writes nothing and infers nothing. Null when the caller didn't read the setting. */
  bootstrapLine: FootprintAnswer | { state: "unknown" } | null;
  /** OPR.0.7.0.9: what a Claude seat's launch passes of its own additions, and any copy missing or refused; null when
   *  it has none (or isn't a Claude seat). */
  launchAdditions: SeatLaunchAdditionsReport | null;
  /** Discussion #5420: each skill's declared, resolved, projected and loaded states, when the caller read today's spec (or
   *  tried to). Absent from a caller that didn't. */
  comparison?: SeatSkillComparison;
}

/** One skill in its four states (discussion #5420): declared, resolved and projected (`seatSkillStates`), and loaded. */
export interface SeatSkillCompared extends SeatSkillStateRow {
  /** What the running agent loaded. No file says that, so it is `unknown` whatever the seat's storage holds, also when
   *  whether the seat runs can't be told; `not_running` only when its session is recorded as ended (`seatRunning`). */
  loaded: "unknown" | "not_running";
}

/** Whether a seat's agent runs, as its newest session's recorded status says (`seatRunning`). */
export type SeatRunning = "running" | "stopped" | "unknown";

/**
 * Whether a seat's agent runs, by its newest session's recorded status, newest by insertion order (the registry's own rule,
 * whatever the clock did): `stopped` once that session is recorded exited or superseded, or when no session was ever recorded
 * for the seat, `running` while it reads running or idle, and `unknown` for any other status (detached is written for a seat whose process OpenRig doesn't own too) or a
 * status that can't be read. Its occupant's generation says nothing here: a tenure outlives its session.
 */
export function seatRunning(db: Db, nodeId: string): SeatRunning {
  try {
    const row = db.prepare("SELECT status FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(nodeId) as { status: string | null } | undefined;
    if (!row) return "stopped"; // no session was ever recorded for it
    return row.status === "running" || row.status === "idle" ? "running" : row.status === "exited" || row.status === "superseded" ? "stopped" : "unknown";
  } catch { return "unknown"; }
}

export interface SeatSkillComparison extends Omit<SeatSkillStates, "skills"> {
  skills: SeatSkillCompared[];
  /** Why `loaded` reads as it does for this seat's runtime. */
  loadedNote: string;
}

/** The seat's skills compared with what its spec declares today (or `unavailable`, why it couldn't be read). A Codex seat's
 *  skill in the list last confirmed delivered to this occupant says so, as the transport saw it; that still isn't loaded. */
function compareSeatSkills(seat: SeatRef, paths: SeatSkillPaths, today: SeatSkillSelection | { unavailable: string }, running: SeatRunning,
  listed: { at: string; folders: ReadonlySet<string> } | null): SeatSkillComparison {
  const states = seatSkillStates(paths, today);
  const stopped = running === "stopped";
  const loadedNote = stopped ? "the seat has no running agent, so nothing is loaded"
    : seat.runtime === "claude-code" ? "Claude Code reads this seat's skills from its own plugin folder; OpenRig can't see which ones it loaded"
      : seat.runtime === "codex" ? "a Codex agent reads its skills from the list it's sent; OpenRig sees only the transport's delivery, not what the agent read"
        : "OMP reads its skills when it starts; OpenRig can't see which ones it loaded";
  return { ...states, loadedNote, skills: states.skills.map((row): SeatSkillCompared => ({ ...row, loaded: stopped ? "not_running" : "unknown",
    ...(listed && row.folder && listed.folders.has(row.folder) ? { notes: [...row.notes, `in the skill list confirmed delivered to this agent at ${listed.at}`] } : {}) })) };
}

/** The bootstrap line's saved answer for the seat report (see SeatSkillInspection.bootstrapLine). */
export function bootstrapLineChoice(settings: Pick<SettingsStore, "resolveOne">): NonNullable<SeatSkillInspection["bootstrapLine"]> {
  try { return readFootprintAnswer(settings); } catch { return { state: "unknown" }; }
}

/** The seat a session name names (its latest session), or why not. */
/** A known seat on a runtime without seat skills carries `unsupportedRuntime`: a read reports it, a write refuses it. */
export function resolveSeat(db: Db, sessionName: string): { ok: true; seat: SeatRef } | { ok: false; error: string; unsupportedRuntime?: string } {
  const row = db.prepare(`SELECT n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId, n.runtime AS runtime, n.cwd AS cwd
    FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.session_name = ? ORDER BY s.id DESC LIMIT 1`).get(sessionName) as
    { nodeId: string; rigId: string; logicalId: string; runtime: string | null; cwd: string | null } | undefined;
  if (!row) return { ok: false, error: `no OpenRig seat has the session ${sessionName}` };
  if (row.runtime !== "claude-code" && row.runtime !== "codex" && row.runtime !== "omp-tui") {
    const runtime = row.runtime ?? "unknown";
    return { ok: false, error: `${sessionName} is a ${runtime} seat; seat skills are kept for Claude Code, Codex and OMP seats`, unsupportedRuntime: runtime };
  }
  return { ok: true, seat: { nodeId: row.nodeId, rigId: row.rigId, logicalId: row.logicalId, runtime: row.runtime, sessionName, cwd: row.cwd ?? "." } };
}

const pathsOf = (seat: SeatRef) => seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime: seat.runtime });

/** Every attempt's outbox id starts with this. */
export const SEAT_SKILL_ATTEMPT_PREFIX = "seat-skill-list:";
const attemptPrefix = (seat: SeatRef, occupant: string) => `${SEAT_SKILL_ATTEMPT_PREFIX}${seat.nodeId}:${occupant}:`;

function recordOf(entry: OutboxEntry, occupant: string): SeatDeliveryRecord {
  const digest = /:([0-9a-f]{64}):\d+$/.exec(entry.outboxId)?.[1] ?? "";
  const outcome: SeatDeliveryRecord["outcome"] = entry.deliveryState === "delivered" ? "delivered"
    : entry.deliveryState === "failed" ? "failed"
      : entry.deliveryState === "retained" || entry.deliveryState === "retired" ? "retained"
        : entry.deliveryState === "indeterminate" ? "unconfirmed" : "in-flight";
  return { occupant, digest, deliveryId: entry.outboxId, outcome, at: entry.deliveredAt ?? entry.tsDispatched };
}

/** This occupant's attempts, oldest first. */
function attemptsFor(db: Database.Database, seat: SeatRef, occupant: string): SeatDeliveryRecord[] {
  const prefix = attemptPrefix(seat, occupant);
  // A range on the key reads only this occupant's rows through its unique index; substr() on the key scanned the whole
  // outbox. The prefix ends in ":", so every id that starts with it sorts below the same prefix ending in ";".
  const rows = db.prepare(`SELECT outbox_id FROM outbox_entries WHERE outbox_id >= ? AND outbox_id < ? ORDER BY ts_dispatched ASC, rowid ASC`)
    .all(prefix, `${prefix.slice(0, -1)};`) as Array<{ outbox_id: string }>;
  const outbox = new OutboxHandler(db);
  return rows.map((row) => outbox.getById(row.outbox_id)).filter((e): e is OutboxEntry => e !== null).map((e) => recordOf(e, occupant));
}

/** At a daemon start: attempts a previous process left mid-send become indeterminate, without sending. */
export function recoverSeatSkillAttempts(db: Database.Database): number {
  return new OutboxHandler(db).reconcileAbandonedSending(SEAT_SKILL_ATTEMPT_PREFIX);
}

/** What a seat has on disk, and what its current occupant was last sent. Reads only. `occupant` is the generation its
 *  deliveries are recorded against; `running` (`seatRunning`) says whether its agent runs, for the comparison's loaded. */
export function inspectSeatSkills(seat: SeatRef, occupant: string | null, db?: Database.Database,
  bootstrapLine: SeatSkillInspection["bootstrapLine"] = null, today?: SeatSkillSelection | { unavailable: string },
  running: SeatRunning = "unknown"): SeatSkillInspection {
  const paths = pathsOf(seat);
  const exists = fs.existsSync(paths.root);
  const catalogText = (() => { try { return fs.readFileSync(paths.catalogPath); } catch { return null; } })();
  const digest = catalogText ? createHash("sha256").update(catalogText).digest("hex") : null;
  // The same scan the catalog is built from, so the two agree on what was indexed and why the rest wasn't.
  const scan = exists ? scanSeatSkills(paths) : { skills: [], rejected: [] };
  const attempts = occupant && db ? attemptsFor(db, seat, occupant) : [];
  const confirmed = attempts.filter((a) => a.outcome === "delivered").at(-1) ?? null;
  // The skills that delivery listed are those the saved catalog names (its digest is the one delivered), never today's scan:
  // a skill added to the storage since isn't in the list the agent was sent.
  const listed = seat.runtime === "codex" && confirmed && catalogText && confirmed.digest === digest
    ? { at: confirmed.at, folders: new Set(seatCatalogSkillFiles(catalogText.toString("utf8")).map((file) => nodePath.dirname(nodePath.resolve(file)))) } : null;
  return {
    seat,
    storage: exists ? paths.root : null,
    skills: scan.skills.map((skill) => ({ id: skill.id, trigger: skill.description, path: skill.file })),
    rejected: scan.rejected,
    router: exists ? resolveSeatSkillRouter(paths) : null,
    bootstrapLine,
    launchAdditions: seat.runtime === "claude-code" ? seatLaunchAdditionsReport(paths) : null,
    catalogDigest: digest,
    occupant,
    delivery: attempts.at(-1) ?? null,
    confirmed,
    ...(today ? { comparison: compareSeatSkills(seat, paths, today, running, listed) } : {}),
  };
}

export interface SeatSkillApplyResult {
  inspection: SeatSkillInspection;
  /** The on-disk reconciliation of the seat's selection: today's, as its spec declares it, when the caller resolved it
   *  (`declared` then says what became of its agent-spec skills); else the stored one, `none` when the seat has no stored
   *  selection and `unreadable` (never ok) when its record exists but can't be read or parsed. */
  disk: { ok: boolean; selection: "reconciled" | "none" | "unreadable"; receipts: ReconcileSkillLoadoutResult["receipts"]; removed: string[]; errors: string[];
    declared?: { added: string[]; refreshed: string[]; kept: string[]; noLongerDeclared: NoLongerDeclaredOutcome } };
  /** What the running seat was told, by the transport's own evidence. */
  delivery:
    | { state: "sent"; record: SeatDeliveryRecord; transportOutcome: string; detail?: string }
    | { state: "already-delivered"; record: SeatDeliveryRecord }
    | { state: "earlier-attempt-unconfirmed"; record: SeatDeliveryRecord }
    | { state: "attempt-in-flight"; record: SeatDeliveryRecord }
    | { state: "not-sent"; reason: string };
}

export interface SeatSkillSender {
  send(sessionName: string, text: string, opts: { deliveryId: string; verify: boolean; waitForIdleMs?: number }): Promise<{ ok: boolean; outcome?: "delivered" | "rendered-unconfirmed" | "failed" | "retained" | "bridged" | "unknown"; error?: string; reason?: string }>;
}

/**
 * Reconcile the seat's stored selection into its own storage, then, for a Codex seat whose catalog the current occupant
 * hasn't been sent, send it once through the existing transport and record exactly what the transport reported.
 */
export async function applySeatSkills(input: {
  db: Database.Database;
  seat: SeatRef;
  occupant: string | null;
  catalogRoot: string;
  sender?: SeatSkillSender;
  waitForIdleMs?: number;
  /** Send this list again after a finished attempt that wasn't delivered (failed or unconfirmed), once a person has
   *  checked the pane. Never while an attempt is in flight, retained by the typing guard, or already delivered. */
  resend?: boolean;
  /** Who is sending, as the transport records it (a guard's retention must match the reserved row). */
  actorSession?: string;
  bootstrapLine?: SeatSkillInspection["bootstrapLine"];
  /** The seat's skills as its spec declares them today (discussion #5420; `seatSkillSelection`, the launch's resolution). With
   *  it the apply takes today's declared skills; without it, the stored selection, as before. */
  today?: SeatSkillSelection;
  /** Why today's spec couldn't be read, when the caller tried: the inspection then compares with declared unknown. */
  todayUnavailable?: string;
  /** Whether the seat's agent runs (`seatRunning`), for the inspection's loaded; unknown when the caller didn't read it. */
  running?: SeatRunning;
}): Promise<SeatSkillApplyResult> {
  const { seat, db } = input;
  const paths = pathsOf(seat);
  const disk = input.today ? reconcileDeclaredSelection(seat, paths, input.today) : reconcileStoredSelection(seat, paths, input.catalogRoot);
  // The seat's generated router follows what is now in its storage, for either runtime. A router that isn't written
  // is reported (kept or refused) in the inspection; it never stops the apply.
  if (disk.ok && fs.existsSync(paths.root)) {
    try { writeSeatSkillRouter(paths); } catch { /* reported by the inspection: the router isn't there as written */ }
  }
  const compareWith = input.today ?? (input.todayUnavailable !== undefined ? { unavailable: input.todayUnavailable } : undefined);
  const result = (delivery: SeatSkillApplyResult["delivery"]): SeatSkillApplyResult => ({ inspection: inspectSeatSkills(seat, input.occupant, db, input.bootstrapLine ?? null, compareWith, input.running), disk, delivery });
  if (seat.runtime !== "codex") return result({ state: "not-sent", reason: seat.runtime === "omp-tui" ? "native skills are read at launch; reload or relaunch OMP to discover newly installed skills" : "a Claude seat reads its skills from its own plugin; nothing is sent to the running session" });
  // An unreadable selection never reaches the catalog or the seat.
  if (!disk.ok) return result({ state: "not-sent", reason: disk.selection === "unreadable"
    ? "the seat's stored selection couldn't be read, so nothing was reconciled or sent" : "the seat's selection was not reconciled, so its list was not sent" });
  let catalog: ReturnType<typeof writeSeatSkillCatalog>;
  try { catalog = writeSeatSkillCatalog(paths); } catch (error) {
    return result({ state: "not-sent", reason: `the seat's catalog couldn't be written (${(error as Error).message}), so nothing was sent` });
  }
  if (catalog.kept) return result({ state: "not-sent", reason: catalog.reason === "linked"
    ? `${catalog.path} is not inside this seat's storage (a link on the way); nothing was written or sent`
    : `${catalog.path} differs from what OpenRig last wrote; kept as it is and not sent` });
  const occupant = input.occupant;
  if (!occupant) return result({ state: "not-sent", reason: "the seat has no running occupant to send to" });
  if (!input.sender) return result({ state: "not-sent", reason: "no transport is available on this daemon" });

  const text = fs.readFileSync(catalog.path, "utf8");
  const outbox = new OutboxHandler(db);
  // Reserve and claim this attempt in one transaction, after reading the earlier ones: two overlapping calls can't
  // both get here, and the row exists before anything is sent.
  const reserved = db.transaction((): { send: string } | { state: SeatSkillApplyResult["delivery"] } => {
    const attempts = attemptsFor(db, seat, occupant).filter((a) => a.digest === catalog.digest);
    const delivered = attempts.find((a) => a.outcome === "delivered");
    if (delivered) return { state: { state: "already-delivered", record: delivered } };
    const last = attempts.at(-1);
    if (last?.outcome === "in-flight") return { state: { state: "attempt-in-flight", record: last } };
    if (last && !(input.resend && (last.outcome === "failed" || last.outcome === "unconfirmed"))) {
      return { state: { state: "earlier-attempt-unconfirmed", record: last } };
    }
    const id = `${attemptPrefix(seat, occupant)}${catalog.digest}:${attempts.length + 1}`;
    outbox.record({ outboxId: id, senderSession: input.actorSession ?? "unknown", destinationSession: seat.sessionName, body: text, tags: ["seat-skill-list"] });
    if (!outbox.claimForDelivery(id)) throw new Error(`seat skill attempt ${id} could not be claimed`);
    return { send: id };
  })();
  if ("state" in reserved) return result(reserved.state);

  const deliveryId = reserved.send;
  let sent: Awaited<ReturnType<SeatSkillSender["send"]>>;
  try {
    sent = await input.sender.send(seat.sessionName, text, { deliveryId, verify: true, ...(input.waitForIdleMs ? { waitForIdleMs: input.waitForIdleMs } : {}) });
  } catch (error) {
    sent = { ok: false, outcome: "unknown", error: (error as Error).message };
  }
  const transportOutcome = sent.outcome ?? (sent.ok ? "unknown" : "failed");
  // Only a confirmed delivery or a definite failure is final as such; rendering without confirmation, or not knowing,
  // is indeterminate. A guard's retention has already moved the row to retained, which this leaves as it is. A send
  // queued for the seat's hook bridge is the bridge's row to settle (#3270), so it's read, not finalized.
  const finalized = transportOutcome === "bridged" ? outbox.getById(deliveryId)! : outbox.finalizeDelivery(deliveryId, transportOutcome === "delivered" ? "delivered"
    : transportOutcome === "failed" ? "failed" : transportOutcome === "retained" ? "retained" : "indeterminate");
  return result({ state: "sent", record: recordOf(finalized, occupant), transportOutcome, ...(sent.error || sent.reason ? { detail: sent.error ?? sent.reason } : {}) });
}

/** What an apply did with the skills the seat's spec no longer declares (`noLongerDeclaredRemoval`). */
export interface NoLongerDeclaredOutcome {
  /** OpenRig's own copies, unchanged since it wrote them: removed (also listed in the apply's `removed`). */
  removed: string[];
  /** Copies kept (edited, never OpenRig's, unreadable), each with why. */
  kept: Array<{ id: string; why: string }>;
}

/**
 * Discussion #5420: what an explicit apply does with the skills the seat's spec no longer declares, decided here and
 * nowhere else. OpenRig's own unchanged copies are removed, each checked again as it goes (`removeSeatSkillCopies`); an
 * edited copy, or one OpenRig never wrote, is kept and named. A launch never takes this step: a fresh launch keeps each of
 * these copies (`seatSkillsToKeep`). The managed loadout's skills aren't among them: its own reconcile, at a launch as at an
 * apply, removes OpenRig's unchanged copy of a loadout skill no longer selected, as it always has.
 */
function noLongerDeclaredRemoval(paths: SeatSkillPaths, found: SeatSkillStates["noLongerDeclared"]): NoLongerDeclaredOutcome {
  const gone = removeSeatSkillCopies(paths, found.openrigs);
  return { removed: gone.removed, kept: [...found.kept, ...gone.kept] };
}

/**
 * Discussion #5420: the seat's skills as its spec declares them today: its managed loadout reconciled into its storage as a
 * launch reconciles it, and its agent-spec skills brought up to their sources by OpenRig's record of writing them (a copy
 * someone edited is kept and named; none is set to follow its source). A skill no longer declared is
 * `noLongerDeclaredRemoval`'s, from the storage as the apply left it: removed while OpenRig's and unchanged, as a
 * deselected loadout skill is.
 */
function reconcileDeclaredSelection(seat: SeatRef, paths: SeatSkillPaths, today: SeatSkillSelection): SeatSkillApplyResult["disk"] {
  let owner = seat.sessionName;
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8")) as { topologySelections?: Record<string, unknown> };
    owner = Object.keys(manifest.topologySelections ?? {})[0] ?? owner;
  } catch { /* no stored selection yet: the seat's own name owns it */ }
  const projection = today.loadout
    ? reconcileSkillLoadout({ loadout: today.loadout, runtime: seat.runtime as SkillRuntime, cwd: seat.cwd, apply: true, topologyOwner: owner,
      location: seatSkillLocation(paths, seat.runtime) })
    : { ok: true, receipts: [] as ReconcileSkillLoadoutResult["receipts"], removed: [] as string[], errors: [] as Array<{ code: string; message: string }> };
  const followed = followSeatSkills(paths, { selected: today.selected, following: today.declared ?? [], packaged: [] }, { declaredOnly: true });
  // Only after a reconcile that went through: a failed one leaves the storage as it was, so nothing is removed.
  const noLongerDeclared: NoLongerDeclaredOutcome = projection.ok ? noLongerDeclaredRemoval(paths, seatSkillStates(paths, today).noLongerDeclared) : { removed: [], kept: [] };
  return { ok: projection.ok, selection: "reconciled", receipts: projection.receipts, removed: [...projection.removed, ...noLongerDeclared.removed],
    errors: projection.errors.map((e) => `${e.code}: ${e.message}`),
    declared: { added: followed.added, refreshed: followed.refreshed, kept: followed.warnings, noLongerDeclared } };
}

/** The seat's stored selection, from its own record: the catalog skills it selected (re-resolved against the catalog as it
 *  is now) and its plugin skills (re-inspected at their recorded sources), reconciled into its storage. */
function reconcileStoredSelection(seat: SeatRef, paths: SeatSkillPaths, catalogRoot: string): SeatSkillApplyResult["disk"] {
  let manifest: { topologySelections?: Record<string, string[]>; projectSelection?: string[]; skills?: Array<Record<string, unknown>> };
  let raw: string;
  try { raw = fs.readFileSync(paths.manifestPath, "utf8"); } catch (err) {
    // No record at all: the seat has no stored selection, which is its own outcome. Any other read failure is not.
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { ok: true, selection: "none", receipts: [], removed: [], errors: [] }
      : { ok: false, selection: "unreadable", receipts: [], removed: [], errors: [`${paths.manifestPath}: ${(err as Error).message}`] };
  }
  try {
    manifest = JSON.parse(raw);
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("not a selection record");
  } catch (err) {
    return { ok: false, selection: "unreadable", receipts: [], removed: [], errors: [`${paths.manifestPath}: ${(err as Error).message}`] };
  }
  const owners = Object.keys(manifest.topologySelections ?? {});
  const owner = owners[0] ?? seat.sessionName;
  const selected = new Set(Object.values(manifest.topologySelections ?? {}).flat());
  const pluginEntries: CatalogSkill[] = [];
  for (const skill of manifest.skills ?? []) {
    const pluginId = /^plugin:([^@]+)/.exec(String(skill["revision"] ?? ""))?.[1];
    if (!pluginId || typeof skill["sourceDir"] !== "string") continue;
    try {
      pluginEntries.push({ id: String(skill["id"]), sourceDir: skill["sourceDir"], sourceRoot: String(skill["sourceRoot"]), revision: String(skill["revision"]),
        ...inspectSkillDirectory(skill["sourceDir"]), selectedBy: ["topology"], pluginId });
      selected.delete(String(skill["id"]));
    } catch {}
  }
  const resolved = resolveSkillLoadout({ catalogRoot, topologySkills: [...selected], projectSkills: manifest.projectSelection ?? [] });
  if (!resolved.ok) return { ok: false, selection: "reconciled", receipts: [], removed: [], errors: resolved.errors.map((e) => `${e.code}: ${e.message}`) };
  const projection = reconcileSkillLoadout({
    loadout: { ...resolved.loadout, entries: [...resolved.loadout.entries, ...pluginEntries] },
    runtime: seat.runtime as SkillRuntime, cwd: seat.cwd, apply: true, topologyOwner: owner, location: seatSkillLocation(paths, seat.runtime),
  });
  return { ok: projection.ok, selection: "reconciled", receipts: projection.receipts, removed: projection.removed, errors: projection.errors.map((e) => `${e.code}: ${e.message}`) };
}
