import type { Context } from "hono";
import { networkInterfaces } from "node:os";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import type Database from "better-sqlite3";
import { addressOfSeatNode } from "../domain/seat-address-identity.js";

/**
 * P21 sender-provenance chokepoint — the ONE shared route helper that generalizes P18's inline
 * `/inbox/drop` form (b2437104) across every caller-identity site. The acting seat's identity is
 * DERIVED from the transport header (X-OpenRig-Session) that the CLI's DaemonClient stamps from the seat's
 * environment (OPENRIG_SESSION_NAME), and the row records WHICH ERA that derivation came from. The header
 * isn't authentication: a process that can reach the daemon can set it. `transport:v1` records how the
 * name was established (from the header, not a body claim), which is what a trusted network needs.
 *
 * P18 DELIVER-AND-LABEL (founder ruling, over-engineering audit — the refusals are deleted). The two
 * refusals this helper used to raise both asserted "this sender is ILLEGITIMATE" when the only thing
 * actually known was "I cannot verify this sender at this boundary". Those are different claims and
 * the system was making the confident one:
 *   - 401 `unattributable_sender` (header absent) — DELETED. A missing header means the sender cannot be
 *     certified at this boundary; the honest response is to DELIVER and record the weaker era-stamp
 *     `claimed:v1`.
 *   - 409 `identity_mismatch` (body claim ≠ transport identity) — DELETED (PM, 2026-08-11, ruling (A):
 *     both refusals die, folded into this ONE sweep — the earlier one-atom-each split was retired as
 *     unnecessary ceremony). The wire identity is exactly why refusing was wrong: the wire decides
 *     the actor and the body never does, so a disagreeing body claim is NOISE TO BE SUPERSEDED, not a
 *     reason to refuse. Deliver under the wire identity, labelled transport:v1; the discrepancy is NOT
 *     persisted (no new field/schema). The byte-identical 409 in resolveActorWithDeferral (below) is
 *     retired the same way so the two sibling helpers agree on the supersede rule.
 *
 * With NEITHER a transport header NOR a body actor there is no actor to put on the ledger row at all, so
 * the caller is asked for the missing parameter (400 `actor_required`) — the same shape PM ruled a
 * deliberate keep at queue.ts:215. Requiring a present-but-absent parameter is honest help; it is not a
 * refusal of a named sender.
 *
 * The label half is NOT new machinery: `resolveRecordedProvenance` below already degrades down as its
 * default branch, and `resolveActorWithDeferral` already did deliver-and-label on founder-visible
 * surfaces. This extends that existing, correctly-degrading pattern to the sites that used to refuse.
 */
export const SENDER_IDENTITY_HEADER = "x-openrig-session";
export const ORIGIN_UNKNOWN_HEADER = "x-openrig-origin-unknown";

/**
 * #131 — ONE canonicalizer for the transport identity. Inside one instance a seat is bare `member@rig`
 * (local-bare-identity invariant), but the CLI host-qualifies its sender with THIS daemon's own
 * self-host id whenever its loopback locality probe is slow or fails (client.ts identityHeaders), so a
 * loaded daemon saw `member@rig@<selfHostId>` and every strict actor compare (claim, unclaim, handoff…)
 * refused the seat's own work. A trailing `@<selfHostId>` names this host, so it resolves to the local
 * canonical seat. A FOREIGN host qualifier is a genuine cross-host origin and is preserved verbatim; an
 * unqualified name, a pre-boot (null) self id, or a shape that is not member@rig@host is unchanged.
 * Case-sensitive, matching resolvesToLocalHost.
 *
 * Scope: as written, it canonicalizes the SENDER. The CLI cannot fix it at the source, because a slow or
 * failed locality probe is precisely the case where the CLI knows least; the daemon knows its own id.
 * Send, capture and transcript apply it to the seat they reach too, through localSeatAddress below.
 */
export function canonicalSenderSession(session: string, selfId: string | null = getSelfHostId()): string {
  if (!selfId) return session;
  const parts = session.split("@");
  if (parts.length !== 3 || parts.some(p => !p) || parts[2] !== selfId) return session;
  return `${parts[0]}@${parts[1]}`;
}

/** The seat an address names on this machine, for send, capture and transcript, and every seat a request names (requested-seat.ts).
 *  `x@rig@L` with L this machine's id is `x@rig`, and so is `x@rig@L@N` when N is also a network this machine is
 *  connected to, as an active binding records it. A sender that hasn't learned this machine's id sends the address
 *  whole with --host. Any other address is kept as typed, with today's outcome: another location, or a network this
 *  machine isn't on. */
export function localSeatAddress(session: string, db: Database.Database | undefined, selfId: string | null = getSelfHostId()): string {
  const parts = session.split("@");
  if (parts.length !== 4) return canonicalSenderSession(session, selfId);
  if (parts.some((p) => !p) || !db) return session;
  const located = parts.slice(0, 3).join("@");
  const local = canonicalSenderSession(located, selfId);
  if (local === located) return session;
  try {
    return db.prepare("SELECT 1 FROM network_bindings WHERE state = 'active' AND network_id = ?").get(parts[3]) ? local : session;
  } catch {
    return session; // a database from before the network has no bindings
  }
}

/** The trimmed, canonicalized transport identity (X-OpenRig-Session), or undefined when absent/blank. */
export function transportSenderSession(c: Context): string | undefined {
  const raw = c.req.header(SENDER_IDENTITY_HEADER)?.trim();
  return raw ? canonicalSenderSession(raw) : undefined;
}

/** Resolve a local call's pinned node when its effect happens, retaining legacy/deleted-node behavior.
 * Like the session header this is cooperative attribution, not a new authority or refusal. */
export function senderAtEffect(c: Context, db: Database.Database, session: string): () => string {
  const nodeId = fromLocalCaller(c) && c.req.header(ORIGIN_UNKNOWN_HEADER) !== "true" && session.split("@").length === 2
    ? c.req.header("x-openrig-caller-node")?.trim() : undefined;
  return () => {
    const address = nodeId ? addressOfSeatNode(db, nodeId) : null;
    if (nodeId) c.header("X-OpenRig-Caller-Session", address ?? session);
    return address ?? session;
  };
}

function transportProvenance(c: Context): Exclude<IdentityProvenance, "relay:v1"> {
  return c.req.header(ORIGIN_UNKNOWN_HEADER) === "true" ? "origin-unknown:v1" : "transport:v1";
}

export type SenderIdentity =
  // `provenance` is the NON-RELAY subset — this helper only ever derives locally: transport:v1 when the
  // header named the actor here, claimed:v1 when it did not. relay:v1 belongs to the cross-host forward and is
  // decided by resolveRecordedProvenance, never here.
  | { ok: true; session: string; provenance: Exclude<IdentityProvenance, "relay:v1"> }
  | { ok: false; response: Response };

export function requireSenderIdentity(
  c: Context,
  opts?: { verb?: string; bodyClaim?: string | null },
): SenderIdentity {
  const verb = opts?.verb ?? "this action";
  const session = transportSenderSession(c);
  const claim = opts?.bodyClaim?.trim();
  if (session) {
    // Transport path — the header named the actor at this hop. P18 SWEEP: the wire SUPERSEDES any body
    // claim (the 409 identity_mismatch refusal is retired). A disagreeing body actor is noise to be
    // superseded, not an attack to refuse — the wire decides the actor, the body never does. Deliver
    // under the transport seat identity, preserving any unknown-origin marker; the discrepancy is not
    // persisted (ruling (A) — no new field/schema). `claim` is intentionally ignored on this path.
    return { ok: true, session, provenance: transportProvenance(c) };
  }
  // No transport identity: deliver under the body-declared actor, labelled honestly as claimed-era.
  if (claim) return { ok: true, session: claim, provenance: "claimed:v1" };
  // Neither a derived identity nor a declared one — nothing to attribute the row to. Parameter
  // completeness, not distrust.
  return {
    ok: false,
    response: c.json({
      error: "actor_required",
      message:
        `Cannot record ${verb}: no transport identity (no X-OpenRig-Session header, which the CLI sets from the seat's OPENRIG_SESSION_NAME) and no ` +
        "actor named in the request body. The channel of record needs an actor to attribute the row to — " +
        "name one, or run from a managed seat so the identity is derived for you.",
    }, 400),
  };
}

/**
 * P21 — the CLOSED era-provenance union stamped on identity-carrying rows (PM-ratified pin). A shared
 * type so every producer (this helper, the forwarding re-stamp, the recorded-provenance decider) speaks
 * the same closed alphabet:
 *   - `transport:v1` — derived from the transport chokepoint (X-OpenRig-Session on a local request).
 *   - `origin-unknown:v1` — seat known, originating instance unavailable; carried unchanged across hops.
 *   - `relay:v1`     — a forwarding daemon re-stamped from its OWN authenticated context (cross-host).
 *   - `claimed:v1`   — a founder-visible-surface UI/MCP tap under a not-yet-plumbed principal (the named
 *                      deferral); honest "pre-verification" of a TODAY actor.
 * A fifth value, `principal:v1`, lives outside this union (RecordedProvenance below): only the four stores migration 140
 * gives an identity_principal column record it, for a direct transport:v1 request whose local MCP adapter named its caller.
 * NULL / absent is deliberately NOT a member — it is reserved for pre-sweep-legacy / unstamped rows, so a
 * legacy row stays distinguishable from a `claimed:v1` tap today (the era boundary). A forward must
 * PRESERVE `claimed:v1` (never upgrade it to transport:v1/relay:v1 — that would launder unverified→verified).
 */
export type IdentityProvenance = "transport:v1" | "relay:v1" | "claimed:v1" | "origin-unknown:v1";

export type ActorWithDeferral =
  // provenance is the NON-RELAY subset: this helper only ever produces transport:v1 (header present) or
  // claimed:v1 (the deferral); relay:v1 belongs to the cross-host forward, not a local route derivation.
  | { ok: true; session: string; provenance: Exclude<IdentityProvenance, "relay:v1"> }
  | { ok: false; response: Response };

/**
 * P21 §2 + rail-addendum d00c468d — the FOUNDER-VISIBLE-surface variant of requireSenderIdentity.
 * Header PRESENT ⇒ identical transport derivation (derive + wire-SUPERSEDES a disagreeing body claim +
 * `transport:v1`); the former 409-on-mismatch is RETIRED (P18 ruling A) — the wire decides the actor and
 * the body is superseded, not refused.
 * Header ABSENT ⇒ the body-supplied actor is recorded as the DECLARED claimed-era variant `claimed:v1`
 * (a TODAY tap under a not-yet-plumbed principal — honest "pre-verification", distinct from a legacy null
 * row). This is NEVER silent-accept — the claimed:v1 era-stamp IS the visible gap — and NEVER silent-break.
 * A body actor is still required (some actor must be on the record); its verification is the named gap
 * whose owner + plumbing-path are documented per increment. Use ONLY on surfaces PM-ruled founder-
 * visible-flow-breaking (d00c468d: ui review approve/resolve/refreeze + useFiles write); everything else
 * uses requireSenderIdentity. Post-P18 the two helpers SHARE the deliver-and-label semantics (both
 * supersede a mismatched body, both deliver header-absent under claimed:v1); this helper's remaining
 * distinction is its surface scope, not a different refusal behavior.
 */
export function resolveActorWithDeferral(
  c: Context,
  opts?: { verb?: string; bodyClaim?: string | null },
): ActorWithDeferral {
  const verb = opts?.verb ?? "this action";
  const session = transportSenderSession(c);
  const claim = opts?.bodyClaim?.trim();
  if (session) {
    // Transport path (CLI/DaemonClient stamped the header). P18 SWEEP: the wire SUPERSEDES any body
    // claim — the 409 identity_mismatch is retired here too, so the two sibling helpers agree that a
    // disagreeing body actor is noise to be superseded, never an attack to refuse. Deliver under the
    // transport seat identity, preserving any unknown-origin marker; the discrepancy is not persisted.
    return { ok: true, session, provenance: transportProvenance(c) };
  }
  // Header absent = the browser UI / MCP path → NAMED DEFERRAL (never-break): record the body actor as
  // the DECLARED claimed-era variant `claimed:v1` (not null). A claimed-era actor is still required.
  if (!claim) {
    return {
      ok: false,
      response: c.json({
        error: "actor_required",
        message:
          `Refusing ${verb}: no transport identity (no X-OpenRig-Session header, which the CLI sets from the seat's OPENRIG_SESSION_NAME) and no body ` +
          "actor to record. The channel of record needs at least a claimed-era actor.",
      }, 400),
    };
  }
  return { ok: true, session: claim, provenance: "claimed:v1" };
}

/**
 * The wire header a FORWARDING daemon stamps to carry the provenance it resolved for the actor it is
 * re-stamping, so the origin hop records how that actor was established instead of inferring
 * it from the mere presence of a re-stamped X-OpenRig-Session. SAME token alphabet as the store
 * (IdentityProvenance) — never an ad-hoc string. Its absence is meaningful (see resolveRecordedProvenance).
 */
export const IDENTITY_PROVENANCE_HEADER = "x-openrig-provenance";
/** Set by a forwarding daemon to mark "this arrived via a relay hop" (the actor was derived elsewhere). */
export const RELAY_HEADER = "x-openrig-relay";
/** The person a Studio names for a file save (`{"person":"<id>"}`, from its own verified sign-in). Forwarded unchanged
 *  across a hop and handed to the local Studio Files service, which authors the version by it. Core can't verify it, so
 *  wherever Core records it, it is a claim. */
export const BY_HEADER = "x-openrig-by";
/** #3269: set by a daemon that forwards a cross-host handoff's successor, to its own host id: it minted the successor's
 *  id, so the target records it as that item's sender whether or not the caller's identity was proven. */
export const MINTED_BY_HEADER = "x-openrig-minted-by";

/**
 * P21 §4 — the SOLE decider of the provenance RECORDED on a row (rail 2: exactly one place can ever say
 * `transport:v1`, and only when the header named the actor at THIS hop). `identity` is the local
 * derivation from resolveActorWithDeferral (transport:v1 = header present; claimed:v1 = the deferral).
 *
 * Direct request (no relay hop): record exactly what this hop saw — identity.provenance verbatim.
 *
 * Relayed request (a forwarding daemon re-stamped the header): NEVER `transport:v1` — the actor was, at
 * best, named by a header ONE HOP AWAY, so the strongest honest claim is `relay:v1`, and ONLY when the forwarder
 * explicitly carried a `transport:v1` marker. Rail 1 — DEGRADE DOWN AS THE DEFAULT BRANCH: any other
 * carried value, AND a MISSING marker (an old forwarder that predates this plumbing), records `claimed:v1`.
 * NB the honesty nuance: a missing marker and a forwarder-declared `claimed:v1` are INDISTINGUISHABLE here
 * and that is correct — both are "not verified at this boundary". `claimed:v1` on a relayed row therefore
 * means "unverified", NEVER proof the origin action was a UI tap. Uncertainty weakens the claim; it can
 * never strengthen it — a claimed-era actor can never be laundered into a transport-derived one across a hop.
 */
export function resolveRecordedProvenance(
  c: Context,
  identity: { provenance: Exclude<IdentityProvenance, "relay:v1"> },
): IdentityProvenance {
  const relayed = !!c.req.header(RELAY_HEADER)?.trim();
  if (c.req.header(ORIGIN_UNKNOWN_HEADER) === "true") return "origin-unknown:v1";
  if (!relayed) return identity.provenance; // transport:v1 (proven here) | claimed:v1 (the deferral)
  const carried = c.req.header(IDENTITY_PROVENANCE_HEADER)?.trim();
  return carried === "origin-unknown:v1" ? carried : carried === "transport:v1" ? "relay:v1" : "claimed:v1";
}

/**
 * The principal an MCP HTTP adapter's per-request client carries: the caller whose grant the adapter checked, a token-file
 * grant by its name or an external grant service's grant by its principal id with its grant id and version. Attribution
 * supplied by that trusted local adapter, not daemon authentication, and never a credential.
 */
export const IDENTITY_PRINCIPAL_HEADER = "x-openrig-principal";

/** `principal:v1` records an MCP caller on the four stores with an identity_principal column. Queue transitions also
 *  record `gateway:slack:v1` with the registered person mapped from a Socket Mode user. Neither is a wire identity:
 *  gateway attribution grants no permission, and a relay degrades this unfamiliar wire value to claimed:v1. */
export type RecordedProvenance = IdentityProvenance | "principal:v1" | "gateway:slack:v1";

const MAX_PRINCIPAL_HEADER_BYTES = 512;

/** The header's principal as stored (normalized JSON), or null when it's absent or isn't exactly the closed shape. */
export function parseIdentityPrincipal(raw: string | undefined): string | null {
  if (!raw || Buffer.byteLength(raw, "utf8") > MAX_PRINCIPAL_HEADER_BYTES) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { source, id, grant, version, label, ...rest } = value as Record<string, unknown>;
  const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;
  if (Object.keys(rest).length > 0 || !text(source, 200) || !text(id, 200)) return null;
  if (grant !== undefined && !text(grant, 200)) return null;
  if (version !== undefined && !(typeof version === "number" && Number.isFinite(version)) && !text(version, 64)) return null;
  if (label !== undefined && !text(label, 200)) return null;
  return JSON.stringify({ source, id, ...(grant !== undefined ? { grant } : {}), ...(version !== undefined ? { version } : {}),
    ...(label !== undefined ? { label } : {}) });
}

/** The shared roots a scoped MCP caller's grant may read, which the adapter sends beside its principal (JSON list of
 *  root names). It can only narrow what the Slack connector attaches from that caller's evidence, never widen it. */
export const FILE_ROOTS_HEADER = "x-openrig-file-roots";

/** The file authority an evidenceRef written by this request carries: the caller's roots when the adapter sent them, and
 *  none when they're unreadable or when the request came through the adapter (it named a principal) without them. A
 *  request with neither header is a local writer with no root grant: null, attached as before.
 *  The adapter sends an explicit JSON null for an owner grant, which may also name a principal. */
export function evidenceRefRootsFrom(c: Context): string[] | null {
  const raw = c.req.header(FILE_ROOTS_HEADER);
  if (raw !== undefined) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return parsed === null ? null : Array.isArray(parsed) ? parsed.filter((root): root is string => typeof root === "string") : [];
    } catch {
      return [];
    }
  }
  return c.req.header(IDENTITY_PRINCIPAL_HEADER) !== undefined ? [] : null;
}

/** The request's TCP peer address, IPv4-mapped addresses as IPv4; undefined without a socket (an in-process call). */
function peerAddress(c: Context): string | undefined {
  const address = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  if (!address) return undefined;
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

/** Whether the request's TCP peer is this machine. A request without a socket (an in-process call) isn't. */
function fromLoopbackPeer(c: Context): boolean {
  const v4 = peerAddress(c);
  return v4 === "::1" || (!!v4 && /^127\.\d+\.\d+\.\d+$/.test(v4));
}

/** Headers a proxy or forwarder adds. A loopback peer that carries one is relaying someone else's request, so it isn't a
 *  local client, whatever its address. A forwarder that adds none can't be told apart here. */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"];

/** Whether a browser or client on this computer sent the request: a loopback TCP peer carrying no forwarding header. */
export function fromThisComputer(c: Context): boolean {
  return fromLoopbackPeer(c) && !FORWARDING_HEADERS.some((name) => c.req.header(name) !== undefined);
}

/**
 * Whether the request came straight from a client on this machine with no grant of its own: the CLI, or the stdio MCP
 * server it runs. Its TCP peer is loopback or one of this machine's own addresses (a daemon bound to its tailnet address is
 * reached there), and it carries none of the headers a proxy, another host's daemon (X-OpenRig-Relay) or the MCP HTTP
 * adapter (its caller's principal or file roots) adds. A forwarder that adds none can't be told apart here.
 */
export function fromLocalClient(c: Context): boolean {
  if ([...FORWARDING_HEADERS, RELAY_HEADER, IDENTITY_PRINCIPAL_HEADER, FILE_ROOTS_HEADER].some((name) => c.req.header(name) !== undefined)) return false;
  if (fromLoopbackPeer(c)) return true;
  const address = peerAddress(c);
  if (!address) return false;
  try {
    return Object.values(networkInterfaces()).some((infos) => infos?.some((info) => info.address === address));
  } catch {
    return false;
  }
}

/**
 * #3269: whether a request comes from a caller on this machine: a local client (above), or the local MCP HTTP adapter (a
 * loopback peer that names a principal or file roots, with no forwarding or relay header), or a request made inside this
 * process (no network peer). A create from such a caller
 * whose sender isn't proven is this host's own; any other unproven sender is another host's, whose identity is unknown.
 */
export function fromLocalCaller(c: Context): boolean {
  if (fromLocalClient(c)) return true;
  if ([...FORWARDING_HEADERS, RELAY_HEADER].some((name) => c.req.header(name) !== undefined)) return false;
  // A request with no network peer at all was made inside this process.
  if (peerAddress(c) === undefined) return true;
  return fromLoopbackPeer(c) && (c.req.header(IDENTITY_PRINCIPAL_HEADER) !== undefined || c.req.header(FILE_ROOTS_HEADER) !== undefined);
}

/**
 * What one of those four stores records for a request: `principal:v1` with the principal only when the request is DIRECT
 * and ATTRIBUTED (resolveRecordedProvenance says transport:v1: the header named the seat at this hop, not relayed, not
 * origin-unknown, not claimed), its peer is loopback with no forwarding header, and its principal header is exactly the
 * closed shape. Otherwise exactly what resolveRecordedProvenance records today, and no principal. Nothing here can
 * strengthen a relayed, unknown-origin or claimed actor, and a remote or forwarded caller can't supply the principal.
 */
export function resolveRecordedIdentity(
  c: Context,
  identity: { provenance: Exclude<IdentityProvenance, "relay:v1"> },
): { identityProvenance: RecordedProvenance; identityPrincipal: string | null } {
  const provenance = resolveRecordedProvenance(c, identity);
  const local = fromThisComputer(c);
  const principal = provenance === "transport:v1" && local ? parseIdentityPrincipal(c.req.header(IDENTITY_PRINCIPAL_HEADER)) : null;
  return principal ? { identityProvenance: "principal:v1", identityPrincipal: principal } : { identityProvenance: provenance, identityPrincipal: null };
}
