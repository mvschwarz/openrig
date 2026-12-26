import { ConfigStore } from "./config-store.js";
import { shellWord } from "./cross-host-executor.js";
import { queueRecoveryCommand, quoteQueueRecoveryValue } from "./queue-recovery-command.js";

/**
 * Slice 15 (OPR.0.7.0.15) P1 — the short receipt a queue WRITE prints when the
 * `output.compact` switch is on. A CLI-side projection of the daemon's response:
 * the daemon's route shapes (and the payload a cross-host write forwards) are
 * untouched, and `--full` prints today's whole response byte for byte.
 *
 * The receipt names the row, its state and owner, what needs action (blocker,
 * backstop, warnings, advisories) and the wake evidence the response actually
 * carries. It never echoes the body, and its footer names what it left out and
 * the read that returns it. Error responses never come here: they print in full.
 */

/** Whether compact defaults are on, by the config store's own resolution, the
 *  same one `rig config get output.compact` reports: `OPENRIG_OUTPUT_COMPACT`
 *  (`true`/`1` or `false`/`0`), else the config file, else off. An invalid env
 *  value is rejected with the store's warning and falls back to the file, as
 *  `config get` does. An unreadable config is off. */
export function compactOutputEnabled(store?: Pick<ConfigStore, "get">): boolean {
  try {
    return (store ?? new ConfigStore()).get("output.compact") === true;
  } catch {
    return false;
  }
}

export type WriteVerb = "create" | "claim" | "unclaim" | "update" | "block" | "handoff" | "handoff-and-complete";

export interface ReceiptContext {
  verb: WriteVerb;
  /** The CLI sent nudge:false (`--no-nudge`). */
  nudgeSuppressed?: boolean;
  /** This create starts blocked and does not request an immediate terminal wake. */
  parked?: boolean;
  /** The row came from read-back recovery (`GET /api/queue/:id`), not the create response itself. */
  recovered?: boolean;
  /** The caller named the row id (`create --id`), so the daemon may have returned an existing row. */
  idGiven?: boolean;
  /** A `--host` write whose new row lives on another daemon. */
  remoteHost?: string;
  /** The selected daemon's own host id could not be read, so `remoteHost` may name this daemon. */
  remoteHostUnconfirmed?: boolean;
}

type Row = Record<string, unknown>;

const PAST: Record<WriteVerb, string> = {
  create: "created",
  claim: "claimed",
  unclaim: "unclaimed",
  update: "updated",
  block: "parked",
  handoff: "handed off",
  "handoff-and-complete": "handed off and completed",
};
const STARTS_WAKE: ReadonlySet<WriteVerb> = new Set(["create", "handoff", "handoff-and-complete"]);
/** Kept at today's key, path and type (R3: 82% of write calls run `--json`, and
 *  agents' jq filters must keep working). ALWAYS keys stay even when null, so
 *  `.priority == "routine"` or `.lastNudgeResult == null` reads as it does today;
 *  the rest appear only when the row has a value. */
const ALWAYS = ["qitemId", "state", "destinationSession", "sourceSession", "tsCreated", "tsUpdated", "priority", "summary",
  "tags", "pickup", "lastNudgeResult", "lastNudgeAttempt"] as const;
const WHEN_SET = ["tier", "blockedOn", "closureReason", "closureTarget", "closureRequiredAt", "claimedAt", "handedOffTo",
  "handedOffFrom", "targetRepo", "expiresAt", "advisories", "handoffAdvisory", "createWarning", "parkWarning", "backstopArmed", "persisted", "delivery",
  "senderQitemId"] as const;
const SHOWN_WAITING = ["blocker", "nextBackstop"] as const;
const ROW_KEYS_CONSUMED_ELSEWHERE = new Set<string>(["body", "waiting"]);

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);

function showCommand(id: string, remoteHost?: string): string {
  return remoteHost
    ? `rig queue show ${quoteQueueRecoveryValue(id)} --host ${quoteQueueRecoveryValue(remoteHost)} --full --json`
    : queueRecoveryCommand(id);
}

/** A note written with `--host` gets its `note_without_wake` advice from that host's daemon, whose commands reach the
 *  owner from there. The writer runs its next command here, so both commands carry the same `--host`, and the advisory
 *  names the host. Wording this CLI doesn't recognize keeps its text and gains one sentence saying so. A
 *  closed receipt names this history's host and a plain closer's contact route, without assigning a foreign successor
 *  or an explicitly located closer to that host. Every other advisory, and a write with no `--host`, is unchanged. */
export function noteAdvisoriesForHost<T>(data: T, remoteHost: string | undefined): T {
  if (!remoteHost || !isRow(data) || !Array.isArray(data.advisories)) return data;
  const host = shellWord(remoteHost);
  const advisories = data.advisories.map((a) => {
    if (!isRow(a) || a.code !== "note_without_wake" || typeof a.message !== "string") return a;
    if (typeof a.closedState === "string") {
      const closer = typeof a.closedBy === "string" && a.closedBy.split("@").length === 2 && a.closedBy.split("@").every(Boolean)
        ? shellWord(a.closedBy) : null;
      const contact = closer
        ? ` To contact the recorded closer on that host, use rig send ${closer} "<message>" --host ${host}, or rig queue create --destination ${closer} --host ${host} --summary "<what they need>" --body-file <file>, after checking their current address.`
        : " The closer's host was not inferred; keep any recorded location when resolving their address.";
      return { ...a, host: remoteHost, message: `${a.message} This closed history is on host ${host}.${contact} A recorded successor is not assumed to be on this host.` };
    }
    if (typeof a.owner !== "string") return a;
    const send = `rig send ${a.owner} "<message>"`, create = `rig queue create --destination ${a.owner}`;
    const message = a.message.includes(send) && a.message.includes(create)
      ? a.message.replace(send, () => `${send} --host ${host}`).replace(create, () => `${create} --host ${host}`)
      : `${a.message} ${a.owner} is on host ${host}: add --host ${host} to reach them from here.`;
    return { ...a, host: remoteHost, message };
  });
  return { ...data, advisories } as T;
}

interface WakeEvidence {
  evidence: "suppressed" | "not-staged" | "existing-row" | "recorded" | "none-recorded";
  result?: string;
  at?: string;
  detail: string;
  /** The write may have returned an existing row (a same-body `--id` retry or a
   *  re-driven cross-host handoff), so a recorded result may be an earlier wake's. */
  maybeEarlier?: true;
}

/** A parked create is confirmed only when the create response itself (not a
 *  read-back GET or an older daemon that omits `parkWarning`) explicitly carries
 *  `parkWarning: null` on a `blocked` row whose supplied body was saved. */
function isParkConfirmed(row: Row, ctx: ReceiptContext): boolean {
  const createWarning = isRow(row.createWarning) ? row.createWarning : null;
  return Boolean(ctx.parked)
    && !ctx.recovered
    && row.state === "blocked"
    && row.parkWarning === null
    && createWarning?.code !== "qitem_body_not_saved";
}

/** Only what this response proves. "Scheduled" is never said: the response
 *  carries no flag showing a wake reached the outbox, and a null result is
 *  equally an outbox wake not yet delivered, a daemon with no transport, or an
 *  existing row returned by an idempotent create. */
function wakeEvidence(row: Row, ctx: ReceiptContext): WakeEvidence {
  const result = str(row.lastNudgeResult);
  const at = str(row.lastNudgeAttempt) ?? undefined;
  const warning = isRow(row.createWarning) ? row.createWarning : null;
  if (ctx.parked) {
    const confirmedPark = isParkConfirmed(row, ctx);
    return { evidence: "suppressed", detail: confirmedPark
      ? "parked create: no immediate terminal wake was requested; the returned row confirms the blocked state"
      : "park request: no immediate terminal wake was requested; the returned row did not confirm the park" };
  }
  if (ctx.nudgeSuppressed) return { evidence: "suppressed", detail: "--no-nudge: no wake was requested" };
  if (warning?.code === "qitem_body_not_saved") {
    return { evidence: "existing-row", ...(result ? { result } : {}), ...(at ? { at } : {}), detail: "an existing row was returned; this write started no new wake" };
  }
  const maybeExisting = ctx.idGiven
    ? "; if --id named an existing row, it was returned with no new wake"
    : ctx.remoteHost && (ctx.verb === "handoff" || ctx.verb === "handoff-and-complete")
      ? "; a re-driven cross-host handoff returns the existing successor with no new wake"
      : "";
  const earlier = maybeExisting ? { maybeEarlier: true as const } : {};
  if (result?.startsWith("failed:wake not retained")) {
    return { evidence: "not-staged", result, ...(at ? { at } : {}), ...earlier, detail: `the row saved but its wake was NOT staged${maybeExisting}` };
  }
  if (result) return { evidence: "recorded", result, ...(at ? { at } : {}), ...earlier, detail: `the daemon's recorded wake result${maybeExisting}` };
  return { evidence: "none-recorded", detail: `no wake result recorded yet (delivery, if staged, follows the write)${maybeExisting}` };
}

function waitingReceipt(row: Row): Row | null {
  if (!isRow(row.waiting)) return null;
  const out: Row = {};
  for (const k of SHOWN_WAITING) if (row.waiting[k] !== undefined) out[k] = row.waiting[k];
  return out;
}

/** The receipt for one row, plus the paths of the response it does not show. */
function rowReceipt(row: Row, ctx: ReceiptContext, wake: boolean): { receipt: Row; omitted: string[] } {
  const receipt: Row = {};
  for (const k of ALWAYS) if (k in row) receipt[k] = row[k];
  for (const k of WHEN_SET) {
    const v = row[k];
    if (v !== undefined && v !== null && v !== "") receipt[k] = v;
  }
  if (typeof row.body === "string") receipt.bodyBytes = Buffer.byteLength(row.body, "utf8");
  const waiting = waitingReceipt(row);
  if (waiting) receipt.waiting = waiting;
  // `wake` (a new key) labels what the response proves for a write that starts
  // one. Writes that start none keep the row's earlier wake fields as data only.
  if (wake) receipt.wake = wakeEvidence(row, ctx);
  const shown = new Set(Object.keys(receipt));
  const omitted: string[] = [];
  if (typeof row.body === "string") omitted.push("body");
  for (const k of Object.keys(row)) {
    if (ROW_KEYS_CONSUMED_ELSEWHERE.has(k) || shown.has(k)) continue;
    omitted.push(k);
  }
  if (isRow(row.waiting)) {
    for (const k of Object.keys(row.waiting)) if (!(SHOWN_WAITING as readonly string[]).includes(k)) omitted.push(`waiting.${k}`);
  }
  return { receipt, omitted };
}

export interface WriteReceipt {
  json: Row;
  text: string;
}

export const QUEUE_BLOCK_REMINDER_COMMAND =
  "rig queue block <qitemId> --on <blocker> --wake-after <duration> --continuation <text>";

function backstopLine(b: unknown, armed: unknown): string | null {
  if (!isRow(b)) return null;
  const parts = [`backstop: ${str(b.mechanism) ?? "unknown"}`];
  if (str(b.dueAt)) parts.push(`due ${b.dueAt}`);
  if (str(b.owner)) parts.push(`owner ${b.owner}`);
  if (isRow(b.recovery)) parts.push(`recovery ${String(b.recovery.qitemId)} (${String(b.recovery.state)})`);
  if (str(b.note)) parts.push(String(b.note));
  // A park on another host's item says whether the timer or watchdog it asked for is armed; other writes don't, and say nothing.
  if (typeof armed === "boolean") parts.push(armed ? "armed" : "NOT armed");
  return parts.join(" · ");
}

/** What the daemon last read of a blocker on another host's item. An unknown state is never shown as a state: the line
 *  says why it is unknown and what was last seen, if anything. */
function remoteBlockerLine(r: unknown): string | null {
  if (!isRow(r)) return null;
  const where = `remote: ${String(r.hostId)}/${String(r.qitemId)}`;
  if (r.status === "observed") return `${where} · state ${String(r.state)}${str(r.observedAt) ? ` (observed ${String(r.observedAt)})` : ""}`;
  const lastSeen = str(r.lastObservedState) ? `; last seen ${String(r.lastObservedState)}${str(r.observedAt) ? ` at ${String(r.observedAt)}` : ""}` : "";
  return `${where} · state unknown (${str(r.reason) ?? "no reason given"}${lastSeen})`;
}

function rowLines(heading: string, r: Row, parked = false, parkConfirmed = false): string[] {
  const lines = [`${heading} ${String(r.qitemId)} · ${String(r.state)} · owner ${String(r.destinationSession)}`];
  const facts = [`created ${String(r.tsCreated)}`, `updated ${String(r.tsUpdated)}`,
    typeof r.bodyBytes === "number" ? `body ${r.bodyBytes.toLocaleString("en-US")} bytes` : "body size not in the response",
    `from ${String(r.sourceSession)}`];
  if (r.priority && r.priority !== "routine") facts.push(`priority ${String(r.priority)}`);
  if (r.claimedAt) facts.push(`claimed ${String(r.claimedAt)}`);
  if (r.closureRequiredAt) facts.push(`close by ${String(r.closureRequiredAt)}`);
  if (r.tier) facts.push(`tier ${String(r.tier)}`);
  if (r.targetRepo) facts.push(`repo ${String(r.targetRepo)}`);
  lines.push(`  ${facts.join(" · ")}`);
  if (r.summary) lines.push(`  summary: ${String(r.summary)}`);
  // Tags can't be changed after create, so a wrong one is caught here, not on a later read.
  if (Array.isArray(r.tags) && r.tags.length > 0) lines.push(`  tags: ${r.tags.map(String).join(", ")}`);
  if (isRow(r.pickup)) lines.push(`  pickup: ${String(r.pickup.state)}${r.pickup.evidence ? ` (${String(r.pickup.evidence)})` : ""}`);
  const waiting = isRow(r.waiting) ? r.waiting : null;
  if (waiting && isRow(waiting.blocker)) {
    const b = waiting.blocker;
    lines.push(`  blocked on ${String(b.ref)}${b.owner || b.state ? ` (${[b.owner && `owner ${String(b.owner)}`, b.state && `state ${String(b.state)}`].filter(Boolean).join(", ")})` : ""}`);
    const remote = remoteBlockerLine(b.remote);
    if (remote) lines.push(`  ${remote}`);
  } else if (r.blockedOn) {
    lines.push(`  blocked on ${String(r.blockedOn)}`);
  }
  const backstop = waiting ? backstopLine(waiting.nextBackstop, r.backstopArmed) : null;
  if (backstop) lines.push(`  ${backstop}`);
  if (r.closureReason || r.closureTarget) lines.push(`  closure: ${String(r.closureReason ?? "none")}${r.closureTarget ? ` → ${String(r.closureTarget)}` : ""}`);
  if (r.handedOffTo) lines.push(`  handed off to ${String(r.handedOffTo)}`);
  if (r.handedOffFrom) lines.push(`  handed off from ${String(r.handedOffFrom)}`);
  if (r.expiresAt) {
    lines.push(`  expiry date (informational) ${String(r.expiresAt)}`);
    lines.push(`  For a reminder, use ${QUEUE_BLOCK_REMINDER_COMMAND}`);
  }
  if (isRow(r.parkWarning)) lines.push("  park: not confirmed");
  else if (parked) lines.push(parkConfirmed ? "  park: confirmed" : "  park: not confirmed");
  if (isRow(r.wake)) {
    const w = r.wake;
    const literal = w.result ? `${String(w.result)}${w.at ? ` at ${String(w.at)}` : ""}` : "";
    // An existing row's result belongs to an earlier wake, so it follows the label rather than leads it.
    lines.push(w.evidence === "existing-row"
      ? `  wake: ${String(w.detail)}${literal ? ` (the row's earlier wake result: ${literal})` : ""}`
      : w.maybeEarlier && literal
        ? `  wake: ${String(w.detail)} (the row's recorded result, possibly an earlier wake's: ${literal})`
        : `  wake: ${literal ? `${literal} — ` : ""}${String(w.detail)}`);
  }
  if (isRow(r.createWarning)) lines.push(`  WARNING: ${String(r.createWarning.message ?? JSON.stringify(r.createWarning))}`);
  if (isRow(r.parkWarning)) lines.push(`  WARNING: ${String(r.parkWarning.message ?? JSON.stringify(r.parkWarning))}`);
  if (isRow(r.handoffAdvisory)) lines.push(`  advisory: ${String(r.handoffAdvisory.message ?? JSON.stringify(r.handoffAdvisory))}`);
  if (Array.isArray(r.advisories)) {
    for (const a of r.advisories) lines.push(`  advisory: ${isRow(a) && typeof a.message === "string" ? a.message : JSON.stringify(a)}`);
  }
  if (r.persisted !== undefined) lines.push(`  persisted: ${String(r.persisted)}`);
  if (r.delivery !== undefined) lines.push(`  delivery: ${JSON.stringify(r.delivery)}`);
  return lines;
}

function hostNote(ctx: ReceiptContext, what: string): string {
  return ctx.remoteHostUnconfirmed
    ? `${ctx.remoteHost!} (this daemon's own host id could not be read; if it is not ${ctx.remoteHost!}, ${what} lives on that daemon)`
    : `${ctx.remoteHost!} (${what} lives on that daemon)`;
}

/** The read that returns a row in full. When `--host` locality is unconfirmed the
 *  row is here or on that host, so both reads are offered as alternatives: the
 *  local one as the runnable command, the on-host one beside it. */
function fullRead(id: string, ctx: ReceiptContext, onHost: boolean): { command: string; onHost?: string; phrase: string } {
  if (!onHost || !ctx.remoteHost) return { command: showCommand(id), phrase: showCommand(id) };
  if (!ctx.remoteHostUnconfirmed) return { command: showCommand(id, ctx.remoteHost), phrase: showCommand(id, ctx.remoteHost) };
  const local = showCommand(id), remote = showCommand(id, ctx.remoteHost);
  return { command: local, onHost: remote, phrase: `${local} if this daemon is host ${ctx.remoteHost}, otherwise ${remote}` };
}

function footer(omitted: string[], commands: string[], verb: WriteVerb): string {
  const bodies = omitted.filter((p) => p === "body" || p.endsWith(".body")).length;
  const others = omitted.length - bodies;
  const what = [bodies > 1 ? "bodies" : bodies === 1 ? "body" : "", others > 0 ? `${others} ${bodies ? "other " : ""}field${others === 1 ? "" : "s"}` : ""]
    .filter(Boolean).join(" and ") || "nothing";
  return `receipt: ${what} not shown (output.compact); full ${commands.length > 1 ? "rows" : "row"}: ${commands.join(" · ")}, or add --full to the ${verb}`;
}

/** Project a successful write response to its receipt. Returns null for a
 *  shape this projection does not recognize, so the caller prints the whole
 *  response rather than guess. */
export function buildWriteReceipt(body: unknown, ctx: ReceiptContext): WriteReceipt | null {
  if (!isRow(body)) return null;
  const wakes = STARTS_WAKE.has(ctx.verb);
  if (ctx.verb === "handoff" || ctx.verb === "handoff-and-complete") {
    if (!isRow(body.closed) || !isRow(body.created)) return null;
    const closed = rowReceipt(body.closed, ctx, false);
    const created = rowReceipt(body.created, ctx, wakes);
    const reads = [fullRead(String(body.closed.qitemId), ctx, false), fullRead(String(body.created.qitemId), ctx, true)];
    const commands = reads.map((r) => r.command);
    const extraTop = Object.keys(body).filter((k) => k !== "closed" && k !== "created" && k !== "advisories");
    const omitted = [...closed.omitted.map((p) => `closed.${p}`), ...created.omitted.map((p) => `created.${p}`), ...extraTop];
    const json: Row = {
      closed: closed.receipt,
      created: created.receipt,
      ...(Array.isArray(body.advisories) ? { advisories: body.advisories } : {}),
      ...(ctx.remoteHost ? { host: ctx.remoteHost, ...(ctx.remoteHostUnconfirmed ? { hostUnconfirmed: true } : {}) } : {}),
      receipt: { omitted, fullCommands: commands, ...(reads[1]!.onHost ? { createdFullCommandOnHost: reads[1]!.onHost } : {}) },
    };
    const text = [
      ...rowLines("closed", closed.receipt),
      ...rowLines("created", created.receipt),
      ...(ctx.remoteHost ? [`  host: ${hostNote(ctx, "the new row")}`] : []),
      ...(Array.isArray(body.advisories) ? body.advisories.map((a) => `advisory: ${isRow(a) && typeof a.message === "string" ? a.message : JSON.stringify(a)}`) : []),
      footer(omitted, reads.map((r) => r.phrase), ctx.verb),
    ].join("\n");
    return { json, text };
  }
  if (typeof body.qitemId !== "string") return null;
  const one = rowReceipt(body, ctx, wakes);
  const parkConfirmed = isParkConfirmed(body, ctx);
  const read = fullRead(body.qitemId, ctx, true);
  const json: Row = { ...one.receipt, ...(ctx.remoteHost ? { host: ctx.remoteHost, ...(ctx.remoteHostUnconfirmed ? { hostUnconfirmed: true } : {}) } : {}),
    receipt: { omitted: one.omitted, fullCommand: read.command, ...(read.onHost ? { fullCommandOnHost: read.onHost } : {}) } };
  const text = [
    ...rowLines(PAST[ctx.verb], one.receipt, ctx.parked, parkConfirmed),
    ...(ctx.remoteHost ? [`  host: ${hostNote(ctx, "the row")}`] : []),
    footer(one.omitted, [read.phrase], ctx.verb),
  ].join("\n");
  return { json, text };
}
