// The Studio network module through Core's own network binding (a Hosted Studio shows and uses its
// network). The same interface as server.mjs (agents, requests, sent, send, nameFor, idFor,
// matchSeats), but with NO participant of its own and NO credential: every read and send goes through the box daemon's existing binding
// (the box's lead seat is the bound one), with the operator bearer the host already holds.
//
// Core's routes (0.7.29, on every Hosted box): GET /api/network/bindings; GET /api/network/bindings/:id/peers (the hub's rig_team, passed
// through); POST /api/network/bindings/:id/requests (writes a LOCAL queue row first, tagged network-direction:outbound, network-peer:<address>
// and, since 0.8.2, network-peer-connection:<its connection>, blocked on the hub item; Core's connector closes that SAME row with the hub's
// resolution). So a request and its answer live in Core's queue, and leaving and coming back finds them; nothing is held here but a short
// cache of the last roster.
//
// The sender is the bound seat (the team's lead): Core records the request as that seat's (its local session, provenance claimed). Studio
// says so before sending; it never invents an author for typed input. The network's PEOPLE aren't on the hub (rig_team lists agent
// seats), so they're never read from here.
import crypto from "node:crypto";
import { CAVEAT_STATES, STUDIO_CAVEAT, NETWORK_ADDRESS, onNetworkAddress, memberConnection, hubAgentId, ADDRESS_ONLY, unlistedName, hubKeyOf } from "./server.mjs";
import { KERNEL_TEAM, kernelNameOf } from "../../web/places/agents/kernel-team.mjs";   // the kernel's members by their names (Advisor, Operator)
import { kernelNetName } from "../../web/places/agents/names.mjs";   // a kernel member's name, the same on both network modules
import { GROUPS, placeOf, groupOf } from "../../web/kit/topology.mjs";   // the five groups a network agent can sit in (the kit's groupOf), and where an app's agents run

// An agent's address on a network: <pod-seat>@<rig>@<location>, three parts, compared byte-exact (a computer seat's is its Core session
// name and its machine's id, e.g. advisor-lead@kernel@host-1a2b3c4d; a chat's is the hub's, e.g. ada@chats@claude). The same address with
// the network's id as a fourth part (…@<network id>) is only for leaving that network. A binding's network is its own networkId, never
// read from its seat. An agent is KEYED by its join-issued connection (memberConnection), which a rename or a reused address never moves:
// its opaque id, page state, work and messages follow it. The address is the one name a person sees (each agent's `address`), and the
// page's links name it; the page resolves one to its id through this listing.
/** The hub's seat for a PERSON (how agents reach them), never an agent: person-<16> (the owner) or person-<16>-<up to 6> (a member). */
export const PERSON_SEAT = /^person-[a-z0-9]{16}(?:-[a-z0-9]{1,6})?@/;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9_-]{1,128}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** An agent's address in the three-part form, the four-part one whose fourth part (group 1) is a network id, or the two-part
 *  pod-seat@rig of an agent the network places on no computer yet: the one roster rule, shared with server.mjs and the host's
 *  request check. */
export const ADDRESS = NETWORK_ADDRESS;
const NETWORK_ID = /^[a-z0-9][a-z0-9-]{1,62}$/;
const QITEM = /^qitem-[0-9]{14}-[0-9a-f]{16}$/;
/** A queue item on this machine (a box card a request copies: askOwnPerson's mirrorOf), as Needs you reads ids. */
const CARD = /^qitem-[A-Za-z0-9-]{8,80}$/;
/** Core's refusals of a question to the person itself (its questions, or the card it copies), never "this Core can't". */
const ASK_REFUSALS = new Set(["invalid_human_questions", "invalid_mirror", "mirror_not_found", "mirror_not_person_ask", "mirror_closed", "mirror_taken", "invalid_request_route",
  "mirror_words_differ"]);
/** The live copy Core's mirror_taken names ("<card> is already copied to the network by request <qitem id>. …"): that id, strictly, or null. */
const takenBy = (/** @type {unknown} */ message, /** @type {string} */ card) => {
  const m = /\bby request (qitem-\d{14}-[0-9a-f]{16})(?![0-9A-Za-z-])/.exec(String(message ?? "").slice(0, 1000));
  return m && m[1] !== card ? m[1] : null;
};
const AGENTS_MAX = 200, REQUESTS_MAX = 100, TEXT_MAX = 4000, ANSWER_MAX = 65_536, ANSWERS_MAX = 262_144;
const ROSTER_TTL = 15_000, RESOLVE_TTL = 60_000, NAMES_TTL = 10 * 60_000;
// A failed hub read is kept this long (a network outage): Core opens a fresh hub connection per /peers call with a 30 s deadline
// and no cache (Core's behaviour), so without it every caller (info, the page's 60 s read, each network GET and send) held one.
const FAILED_TTL = 5_000;

/** The hub's reserved destination for a notice to this network's owner (the first version). */
export const OWNER_NOTICE = "person:owner";
export const WHY = Object.freeze({
  none: "This Studio's team isn't on a network.",
  notActive: "This Studio's network connection isn't active: it was disconnected or revoked. Reconnect the team's agent to its network.",
  unreachable: "The network isn't reachable right now.",
  unknownAgent: "That agent isn't on this network's list now.",
  answer: "The network answered in a way Studio can't read.",
  several: "This team's agents are on more than one network, so Studio doesn't show one network's agents here.",
  pinnedMissing: "The network connection this Studio is set to show isn't on this machine.",
  held: "This agent is held on the network: its name doesn't fit the network's naming rule (pod-seat, one dash, lowercase letters and digits), so it takes no network work until it's renamed in its rig.",
  // A binding that hasn't learned the hub's ids for its agent yet (its connection and network): nothing to rename.
  waiting: "This agent is still waiting for the network's ids for it (its connection and network), so it takes no network work yet. OpenRig keeps checking.",
  // A pinned network with no binding of its own here, while another binding hasn't learned its network yet: it may or may not be this one.
  unverified: "This machine is still setting up a network connection, and it isn't confirmed yet whether it's this network. OpenRig keeps checking.",
});

const text = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
// A refused request's words. Core answers a hub refusal (network-requests.ts) as "The hub refused it: <words> (<code>)[; id mappings]. <id>
// is closed failed with that reason." or, for a resend, "The hub refused this request earlier: <words>. <id> is closed failed."; any other
// sentence is this machine's own stop, kept as Core wrote it, without item ids.
const QID_WORD = /\s*\bqitem-[A-Za-z0-9-]{8,80}\b/g;
export const hubReason = (/** @type {unknown} */ message) => {
  const t = String(message ?? "").trim();
  const m = /^The hub refused it: ([\s\S]{1,700}?)\. qitem-[A-Za-z0-9-]{8,80} is closed failed with that reason\.?$/.exec(t)
    ?? /^The hub refused this request earlier: ([\s\S]{1,700}?)\. qitem-[A-Za-z0-9-]{8,80} is closed failed\.?$/.exec(t);
  if (!m) return { why: "", code: "", hub: false, core: text(t.replace(QID_WORD, "").replace(/\s+([.,;:])/g, "$1"), 300) };
  // "<words> (<code>)" then anything (mappings, a restore note); with no code, the words end at the first "; " (a mapping names ids).
  const c = /^([\s\S]*?) \(([a-z][a-z_]{0,59})\)(?:[;.][\s\S]*)?$/.exec(m[1]);
  const words = text(c ? c[1] : m[1].split("; ")[0], 300).replace(/[.\s]+$/, "");
  return { why: words ? `${words}.` : "", code: c ? c[2] : "", hub: true, core: "" };
};
const iso = (v) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);
const answerText = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim() : "");
const shorten = (value, limit) => {
  let out = value.slice(0, Math.max(0, limit));
  const last = out.charCodeAt(out.length - 1);
  if (out.length < value.length && last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
};
// A member with no usable label: its seat name without an account prefix, never a cus- id (server.mjs fallbackName).
const fallbackName = (session) => {
  const rest = String(session).split("@")[0].replace(/^cus-[a-z0-9]+-/i, "");
  return rest && !/cus-|cus_|@/i.test(rest) ? rest : "Unnamed agent";
};
// A kernel's member on the network: kernelNetName (names.mjs), one rule for this module and the hub module (server.mjs).
/** The network a binding is on: Core's networkId for it (the hub's answer), or null until the hub has said it. */
const networkOf = (b) => (typeof b?.networkId === "string" && NETWORK_ID.test(b.networkId) ? b.networkId : null);
/** Is this roster session on network `id`. The roster is the bound network's own (rig_team through Core's binding), so a three-part address
 *  in it is that network's agent; a four-part one is on the network its fourth part names. The one rule server.mjs reads its roster by. */
const onNetwork = (session, id) => onNetworkAddress(session, id);
const listOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : Array.isArray(body?.qitems) ? body.qitems : null);
const membersOf = (team) => {
  const out = [], seen = new Set();
  for (const s of [...(Array.isArray(team?.seats) ? team.seats : []), ...(Array.isArray(team?.hostedMembers) ? team.hostedMembers : [])]) {
    if (typeof s?.session !== "string" || seen.has(s.session)) continue;
    seen.add(s.session); out.push(s);
  }
  return out;
};
const PARTICIPANT = /^[a-z][a-z0-9-]{0,31}$/;
// Cursor and VS Code connect as desktop apps the network stores with no recorded app (''); the only sign of which is the connection's
// name, which starts from "cursor" or "vscode" (the network's rule today, a weak signal until it stores them as themselves).
const DESKTOP_APP = /^(cursor|vscode)(?:-\d+)?@/;
const appOf = (s) => (typeof s?.participant?.app === "string" && PARTICIPANT.test(s.participant.app) ? s.participant.app
  : s?.participant?.app === "" ? DESKTOP_APP.exec(String(s?.session ?? ""))?.[1] ?? null : null);
// Whether the roster says it can take work now: the hub's connected:false on a disconnected entry, else the executor's caveat words.
const connectionOf = (s) => (s?.connected === false ? "disconnected" : CAVEAT_STATES[s?.caveat] ?? null);
// A request's state as Studio shows it, from Core's local row: blocked on the hub item is the hub's own state when Core recorded it
// (the connector's remote wait), else waiting ("pending"); done and failed are the row's.
const stateOf = (q) => {
  if (q?.state === "done") return "done";
  if (q?.state === "failed" || q?.state === "canceled") return q.state;
  const hub = q?.waiting?.networkWait?.state ?? q?.networkWait?.state;
  return typeof hub === "string" && /^[a-z-]{1,20}$/.test(hub) ? hub : "pending";
};

/** The agent's name as the reader's tree says it. The roster's label is the network's ("The owner's Claude Code"); for the reader's OWN agent
 *  (whose: yours) that possessive is redundant, so it reads as the network's tree and page do ("Claude Code").
 *  Only the hub's own possessive prefixes go; any other label is kept as is. @param {any} s */
export function yoursName(s) {
  const label = text(s?.label, 200);
  if (!label || s?.whose?.role !== "yours") return label;
  const m = /^(?:The (?:network )?owner's) (.+)$/.exec(label);
  return m ? m[1] : label;
}
/** The hub's whose for this reader, as the page's owner: yours, shared, or another person by name and opaque id. Missing or
 *  malformed: null, and the page reads the label as before. @param {any} w */
export function ownerOfWhose(w) {
  if (!w || typeof w !== "object") return null;
  if (w.role === "yours") return { label: "You", role: "yours" };
  if (w.role === "shared") return { label: "OpenRig", role: "shared" };
  const label = text(w.label, 80);
  return w.role === "member" && label ? { label, role: "member", ...(typeof w.id === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(w.id) ? { id: w.id } : {}) } : null;
}
/**
 * deps: { get(path) -> {status, body}, post(path, body) -> {status, body} (the host's narrow network-request write), lead (the lead's local
 * session, preferred when several bindings), ownSeats() (this workspace's agents' hub seats), secret (keys the opaque ids), now(), log(line) }.
 */
export default function createCoreNetwork(cfg, deps = {}) {
  const get = deps.get, post = deps.post, now = deps.now ?? Date.now, log = deps.log ?? ((l) => console.error(l));
  const lead = deps.lead ?? cfg?.lead ?? null;
  const secret = deps.secret ?? crypto.randomBytes(32);
  const opaque = (kind, value) => crypto.createHmac("sha256", secret).update(`openrig studio network ${kind} v1:${value}`).digest("base64url").slice(0, 22);
  // A member's opaque id: from its join-issued connection when the hub gives one, so a rename keeps its id (and its conversation) and a
  // later holder of its old address gets an id of its own; from its address only for a member with no connection.
  // The hub's own id for it (rig_team's agentId, the id openrig.ai's Studio keys the same agent by) comes first, so both Studios key it alike.
  const legacyMemberId = (session, connection) => connection ? opaque("connection", connection) : opaque("seat", session);
  const memberId = (session, connection, agentId = null) => hubAgentId(agentId) ?? legacyMemberId(session, connection);
  // { at, bindingId, network, team, seats: Map(id -> session), listed: Map(session -> name), connections: Map(id -> connection),
  //   byConnection: Map(connection -> id) }
  let roster = null;
  let names = new Map(), namesAt = 0;
  // connection -> the name it was last listed with, from every good read (bounded): a row sent to an agent that has left the list since
  // keeps that agent's own name, never the name of whoever holds its old address now.
  const knownNames = new Map(), KNOWN_MAX = 1000;

  const ownSeats = () => {
    let v; try { v = typeof deps.ownSeats === "function" ? deps.ownSeats() : deps.ownSeats; } catch { v = null; }
    return new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && SEAT.test(x)));
  };
  // This workspace's own agents by the connection the hub issued each binding (Core's connectionId: what its work is matched by). An
  // address is display and can move (a location named after the binding was made, an older address form), so a seat the hub lists under
  // another address is still this machine's own, and listed once, as a local agent.
  const ownConnections = () => {
    let v; try { v = typeof deps.ownConnections === "function" ? deps.ownConnections() : deps.ownConnections; } catch { v = null; }
    return new Set((Array.isArray(v) ? v : []).map((x) => memberConnection(x)).filter(Boolean));
  };
  /** Whether a listed seat is this workspace's own: its address, or its connection. @param {Set<string>} own @param {Set<string>} conns */
  const ownSeat = (own, conns, session, connection) => own.has(session) || (!!memberConnection(connection) && conns.has(memberConnection(connection)));

  // The one binding this Studio uses: the lead's active binding, else the only active one. Several active bindings and none the lead's: none
  // is chosen (never a guessed network). Answers { binding, network: {id} } or { why, ended? }.
  // studio-ui.json's networkBinding narrows the choice first, for a Studio whose lead is also bound elsewhere (a lead also bound to a test network
  // while the Studio shows the team's): a binding id ("netb-…") is exactly that binding; any other value is a network id (the binding's
  // networkId), and the usual rules then choose among that network's bindings. Nothing matching is said, never another network shown.
  const pinned = typeof cfg?.networkBinding === "string" && cfg.networkBinding.trim() ? cfg.networkBinding.trim() : null;
  /** Not on the network yet, as a new machine is for its first minutes: its team hasn't joined (no binding), or joined and is still waiting
   *  for the network's ids for its agent. A send then isn't refused by anyone; it goes once the join finishes (needs-notify.mjs's mirror). */
  const notYet = (/** @type {any} */ b) => !b?.binding && (b?.none === true || b?.waiting === true);
  async function binding() {
    const r = await get("/api/network/bindings");
    const list = r?.status === 200 ? (Array.isArray(r.body) ? r.body : r.body?.bindings) : null;
    if (!Array.isArray(list)) return { why: WHY.unreachable, unread: true };
    const valid = list.filter((b) => b && typeof b.id === "string");
    // A pinned network: its own bindings, as confirmed. Only when it has none here, an active binding still waiting for its ids (no
    // network yet) stands in, so it reads as waiting, never as "not on this machine"; it never displaces the pin's own (an ended one
    // included), and another network's known binding is never shown.
    const own = pinned ? valid.filter((b) => (/^netb-/.test(pinned) ? b.id === pinned : networkOf(b) === pinned)) : valid;
    const usable = pinned && !own.length && !/^netb-/.test(pinned) ? valid.filter((b) => networkOf(b) === null && b.state === "active") : own;
    if (pinned && !usable.length) return { why: WHY.pinnedMissing, none: true };
    // Standing in for a pin with none of its own: the waiting state, said as unverified, with none of that binding's own diagnostics (its
    // held reason or last error, which can name a local file) until it's confirmed as the pinned network's.
    // Still not on the network yet, as any binding waiting for its ids is (notYet): a send waits for the join, never the no-seat path.
    if (pinned && !own.length) return { why: WHY.unverified, held: true, unverified: true, waiting: true };
    // An active binding that isn't a network to show is shown as it is, and never reads as no network:
    // - held: Core marks it (`held`: its seat's name breaks the network's naming rule), in Core's words;
    // - waiting: it hasn't learned the hub's ids for its agent yet (its connection and network), whatever its seat looks like (a seat
    //   from before the address change gets them at its first identities answer or team read). Core's words for its last pass, else
    //   Studio's. It's never told to rename;
    // - held all the same: a seat from before the address change that does have its ids (a read from before Core said held), in its last
    //   error, else Studio's words.
    const keptOf = (b) => {
      if (b.state !== "active") return null;
      if (typeof b.held === "string" && b.held.trim()) return { why: text(b.held, 600), held: true };
      if (!networkOf(b) || !memberConnection(b.connectionId)) return { why: text(b.lastError, 600) || WHY.waiting, held: false };
      return SEAT.test(String(b.hubSeat ?? "")) ? null : { why: text(b.lastError, 600) || WHY.held, held: true };
    };
    const heldWords = (b) => keptOf(b)?.why ?? null;
    const kept = usable.filter((b) => keptOf(b));
    const active = usable.filter((b) => b.state === "active" && !keptOf(b));
    // Several of this Studio's agents bound to ONE network (several rigs on one machine all joined it): that network's view is
    // the same through any of them, so it's read through one, chosen the same way every time (the first by local session). Studio says
    // which seat a send goes from. Bindings on different networks are never guessed between, and neither is one whose network the hub
    // hasn't said yet.
    const nets = active.map(networkOf);
    const sameNetwork = active.length > 1 && nets.every(Boolean) && new Set(nets).size === 1;
    const pick = (active.find((b) => lead && b.localSession === lead)) ?? (active.length === 1 ? active[0] : null)
      ?? (sameNetwork ? [...active].sort((x, y) => String(x.localSession ?? "").localeCompare(String(y.localSession ?? "")))[0] : null);
    // The hub's host goes with the id: openrig.ai's site for this network is the enrolled site on the hub's own domain (as Add a location's
    // links use it; a fleet primary's enrollments carry a site but no network id).
    const hubHost = (() => { try { const u = new URL(String(pick?.hubUrl ?? "")); return u.protocol === "https:" ? u.hostname : ""; } catch { return ""; } })();
    if (pick) return { binding: pick, network: { id: networkOf(pick), ...(hubHost ? { hub: hubHost } : {}) } };
    if (active.length > 1) return { why: WHY.several };
    const held = (kept.find((b) => lead && b.localSession === lead)) ?? (kept.length === 1 ? kept[0] : null);
    // waiting: joined, but not yet given the network's ids for its agent (whatever words its last pass left), as a new machine is for its
    // first minutes (notYet).
    if (held) return { why: heldWords(held), held: true, ...(keptOf(held)?.held === false ? { waiting: true } : {}) };
    if (kept.length > 1) return { why: kept.some((b) => keptOf(b).held) ? WHY.held : WHY.waiting, held: true, ...(kept.every((b) => keptOf(b)?.held === false) ? { waiting: true } : {}) };
    // An ended binding (revoked or disconnected): the supported unavailable state, naming its network so the page stays on it.
    // The newest one that knows its network, never the oldest by list order (a revoked pre-0.8.2 binding beside a newer one).
    const newest = (list) => [...list].sort((x, y) => (networkOf(y) ? 1 : 0) - (networkOf(x) ? 1 : 0) || String(y.updatedAt ?? "").localeCompare(String(x.updatedAt ?? "")))[0] ?? null;
    const leads = usable.filter((b) => lead && b.localSession === lead);
    const ended = leads.length ? newest(leads) : (usable.length === 1 ? usable[0] : null);
    return ended ? { why: WHY.notActive, ended: { state: text(ended.state, 20), network: { id: networkOf(ended) }, at: iso(ended.updatedAt) } } : { why: WHY.none, none: true };
  }

  // The roster through the binding: rig_team as Core passes it. Cached ROSTER_TTL; a failed read answers why, with the last good read's time.
  // One read in flight at a time: callers meanwhile share it, a forced read too. A failed read (the hub, not
  // Core's bindings) is kept FAILED_TTL, so a hanging hub costs one wait, not one per caller.
  let flight = /** @type {Promise<any> | null} */ (null), failed = /** @type {null | { at: number, value: any }} */ (null);
  const QUICK_MS = Number.isFinite(deps.quickMs) ? deps.quickMs : 1000;
  let hubDown = false;   // the latest hub read failed (presence() says so without a read of its own); before any good read too
  let flightStartedAt = 0; // Wall time: each reader shares the same real-time quick wait.
  const startRead = () => {
    if (!flight) {
      flightStartedAt = Date.now();
      flight = readTeam().then((v) => { failed = v?.why === WHY.unreachable || v?.why === WHY.answer ? { at: now(), value: v } : null; hubDown = !!failed; return v; })
        .finally(() => { flight = null; flightStartedAt = 0; });
    }
    return flight;
  };
  // Answering from what's known while the hub is slow (Sent and requests used to wait up to 15 s
  // on a hanging hub). Once there's a good roster for the SAME binding (Core's own, read locally), a read answers from it at once and a fresh
  // read runs behind; it's said stale only when the last hub read failed (lastGood's rule, so an ended or changed binding shows nothing old).
  // Only a Studio with no roster yet, a forced read (an id the roster doesn't know), or a send (`wait`: a send never goes to an agent from a
  // roster the hub hasn't just confirmed) waits for the hub. A roster past ROSTER_TTL answered this way is marked `overdue`, so a
  // read says what time it's from.
  async function team(force = false, { wait = false } = {}) {
    const t = now();
    if (!force && roster && t - roster.at < ROSTER_TTL) return roster;
    if (!force && failed && t - failed.at < FAILED_TTL) return failed.value;
    if (!force && !wait && roster) {
      const b = await binding();
      if (!b.why && b.binding.id === roster.bindingId) {
        // A quick answer (a refusal, or a hub that answers) is taken as it is; only a slow hub gets what's known, after QUICK_MS.
        const slow = Symbol("slow"), read = startRead();
        const remaining = Math.max(0, QUICK_MS - (Date.now() - flightStartedAt));
        let h;
        const got = remaining ? await Promise.race([read, new Promise((r) => { h = setTimeout(() => r(slow), remaining); })]).finally(() => clearTimeout(h)) : slow;
        if (got !== slow) return got;
        return hubDown ? { why: WHY.unreachable, network: roster.network, asOf: roster.at } : { ...roster, overdue: true };
      }
    }
    return startRead();
  }
  async function readTeam() {
    const t = now();
    const b = await binding();
    // Core's bindings couldn't be read: after a good read it's the network that can't be reached (the last view kept, as of then); with none
    // yet, nothing claims a network (the same "not set up" a Core without a binding gives).
    if (b.unread) return roster ? { why: WHY.unreachable, network: roster.network, asOf: roster.at } : { why: WHY.none, none: true };
    if (b.why) return { why: b.why, ...(b.ended ? { ended: b.ended } : {}), ...(b.none ? { none: true } : {}), ...(b.waiting ? { waiting: true } : {}), asOf: roster?.at ?? null };
    const r = await get(`/api/network/bindings/${encodeURIComponent(b.binding.id)}/peers`);
    const team = r?.status === 200 ? r.body?.team : null;
    if (!team || typeof team !== "object") return { why: r?.status === 200 ? WHY.answer : WHY.unreachable, network: b.network, asOf: roster?.at ?? null };
    const seats = new Map(), listed = new Map(), connections = new Map(), byConnection = new Map(), own = ownSeats(), conns = ownConnections();
    for (const s of membersOf(team)) {
      const session = typeof s.session === "string" && onNetwork(s.session, b.network.id) ? s.session : null;
      if (!session) continue;
      // This workspace's own by its address or its binding's connection (ownSeat, as the list uses), so one listed under a new address
      // keeps its plain kernel name, never another computer's "<Name> · <place>".
      const name = kernelNetName(s, text(s.label, 200), session === b.binding.hubSeat || ownSeat(own, conns, session, s.connection)) || text(s.label, 200) || fallbackName(session);
      listed.set(session, name);
      // The member's join-issued connection, from the hub's team read (0.8.2): the key its id, work and messages are kept under,
      // which a rename or a reused address never moves. Opaque: kept exactly as the hub gave it, never parsed.
      const connection = memberConnection(s.connection);
      if (connection) { knownNames.delete(connection); knownNames.set(connection, name); }
      if (s.caveat !== STUDIO_CAVEAT) {
        const id = memberId(session, connection, s.agentId);
        seats.set(id, session);
        if (connection) { connections.set(id, connection); byConnection.set(connection, id); }
      }
    }
    while (knownNames.size > KNOWN_MAX) knownNames.delete(knownNames.keys().next().value);
    names = listed; namesAt = t;
    roster = { at: t, bindingId: b.binding.id, hubSeat: b.binding.hubSeat, network: { ...b.network, name: text(team.rig?.displayName, 120) || null }, team, seats, listed, connections, byConnection };
    return roster;
  }

  // The seat an opaque id names, never this Studio's own seats. stale (reads only, never send: the refusal to send rests on it): when
  // the hub can't be read, the last good roster of this same network names it, so its local rows still show.
  async function resolve(id, { stale = false } = {}) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return { why: WHY.unknownAgent };
    let t = await team(false, { wait: !stale });
    if (t.why && stale) {
      const old = lastGood(t), session = old?.seats.get(id), own = ownSeats();
      return session && session !== old.hubSeat && !ownSeat(own, ownConnections(), session, old.connections?.get(id)) ? { session, connection: old.connections?.get(id) ?? null, team: old, stale: { why: t.why, asOf: new Date(old.at).toISOString() } } : { why: t.why };
    }
    if (t.why) return { why: t.why };
    // An id the cached roster doesn't know (an agent that joined since): one fresh read, never more.
    if (!t.seats.has(id)) { t = await team(true); if (t.why) return { why: t.why }; }
    const session = t.seats.get(id), own = ownSeats();
    return session && session !== t.hubSeat && !ownSeat(own, ownConnections(), session, t.connections?.get(id)) ? { session, connection: t.connections?.get(id) ?? null, team: t } : { why: WHY.unknownAgent };
  }

  // Core's local rows for requests sent through the binding: to one agent, or every one. Core tags each new request with its recipient's
  // pinned connection (network-peer-connection:<connection>) beside its address (network-peer:<address>). One agent's rows are those
  // tagged with its connection, wherever its address was; a row with no connection tag (recorded before Core tagged one) is matched by
  // its address alone, and says so (addressOnly) when the agent has a connection to match by.
  const PEER_CONNECTION = "network-peer-connection:";
  const peerConnectionOf = (row) => memberConnection(Array.isArray(row?.tags) ? row.tags.find((x) => typeof x === "string" && x.startsWith(PEER_CONNECTION))?.slice(PEER_CONNECTION.length) : null);
  async function outbound(t, peer) {
    const tagged = (row, tag) => Array.isArray(row?.tags) && row.tags.includes(tag);
    const read = async (tag) => {
      const q = new URLSearchParams([["tag", "network-direction:outbound"], ["tag", `network-binding:${t.bindingId}`], ...(tag ? [["tag", tag]] : []), ["limit", String(REQUESTS_MAX)]]);
      const r = await get(`/api/queue/list?${q}`);
      const rows = r?.status === 200 ? listOf(r.body) : null;
      return rows && rows.filter((row) => row && typeof row.qitemId === "string" && tagged(row, "network-direction:outbound") && tagged(row, `network-binding:${t.bindingId}`)
        && (!tag || tagged(row, tag)));
    };
    let rows;
    if (!peer) rows = await read(null);
    else {
      const byConnection = peer.connection ? await read(`${PEER_CONNECTION}${peer.connection}`) : [];
      const byAddress = await read(`network-peer:${peer.session}`);
      if (!byConnection || !byAddress) return null;
      const seen = new Set(byConnection.map((row) => row.qitemId));
      rows = [...byConnection, ...byAddress.filter((row) => !peerConnectionOf(row) && !seen.has(row.qitemId))
        .map((row) => (peer.connection ? { ...row, addressOnly: true } : row))];
    }
    return rows && rows.sort((a, c) => (Date.parse(c.tsCreated) || 0) - (Date.parse(a.tsCreated) || 0)).slice(0, REQUESTS_MAX);
  }
  // Core's summary is `To <peer> via network hub: <summary>` (network-requests.ts summaryLead): the page gets the summary, never the address.
  // Core 0.7.58 prefixes a closed request's summary with its outcome ("Answered: ", "Failed: ", "Canceled: ", "Refused: "; network-requests.ts).
  // A question to the bound seat's own person (askPerson) reads "To your person via network hub: …".
  const summaryOfRow = (row) => text(String(row?.summary ?? "").replace(/^(?:(?:Answered|Failed|Canceled|Refused|Withdrawn): )?To (?:your person|\S+) via network hub(?::\s*)?/, ""), 200);
  const peerOf = (row) => (Array.isArray(row?.tags) ? row.tags.find((x) => typeof x === "string" && x.startsWith("network-peer:"))?.slice(13) : null) ?? null;
  // The request text: Core's row body is a header line, the request, then a footer; the summary is the request's first line.
  const requestText = (row) => {
    const body = answerText(row?.body);
    if (!body) return "";
    const lines = body.split("\n"); let start = 0, end = lines.length;
    if (/^To .* through the network hub/.test(lines[0] ?? "")) start = 1;
    const foot = lines.lastIndexOf("---"); if (foot > start) end = foot;
    return lines.slice(start, end).join("\n").trim();
  };
  const issue = (t) => ({ why: t.why, ...(t.ended ? { ended: t.ended } : {}), ...(t.none ? { notSetUp: true } : {}), ...(t.asOf ? { asOf: new Date(t.asOf).toISOString() } : {}), ...(t.network ? { network: t.network } : {}) });
  // The hub couldn't be read, after a good read of this same network: the last good roster, said as of then (those agents
  // greyed, never an empty list under a note that promises one). Any other why (a binding ended, several, none)
  // isn't the same network any more, so nothing old is shown for it.
  const lastGood = (t) => (t.why && (t.why === WHY.unreachable || t.why === WHY.answer) && roster && t.network?.id === roster.network?.id ? roster : null);

  // The computer a seat runs on, as its person named it (the hub's runsOn.machine: "Mac mini"), for Agents to say where another computer's
  // agent is; none when the hub gives no name.
  const placeOfMember = (/** @type {any} */ s) => { const m = text(s?.runsOn?.machine, 80); return m && !/@/.test(m) ? { place: m } : {}; };
  // One roster as the page's list of network agents (a fresh read, or the last good one when the hub can't be read).
  function agentListOf(t) {
    const own = ownSeats(), conns = ownConnections(), ownNames = {}, ownConnectionNames = {}, agents = [];
    for (const s of membersOf(t.team)) if (ownSeat(own, conns, s.session, s.connection) || s.session === t.hubSeat) {
      // A kernel member by its kernel name alone, as the server module names its own (memberName): About reads the same on both.
      ownNames[s.session] = kernelNetName(s, text(s.label, 200), true) || text(s.label, 200) || fallbackName(s.session);
      // The same name by its binding's connection, for a seat listed under an address its binding doesn't hold (About finds it by either).
      const c = memberConnection(s.connection); if (c && conns.has(c)) ownConnectionNames[c] = ownNames[s.session];
    }
    for (const s of membersOf(t.team)) {
      const session = s.session;
      if (!onNetwork(session, t.network.id) || session === t.hubSeat || ownSeat(own, conns, session, s.connection) || s.caveat === STUDIO_CAVEAT) continue;
      // A person's own seat (the hub's sender seat for a person: person-<16> for the owner, person-<16>-<6> for a member's membership,
      // the hub's connections code) is how agents reach that person, never an agent: the person is on People.
      if (PERSON_SEAT.test(session)) continue;
      if (agents.length >= AGENTS_MAX) { for (const a of agents) delete a._seat; return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat), sentAsAddress: t.hubSeat, agents, ownNames, ownConnectionNames, bounded: true }; }
      const checked = s.presence?.checkIn?.lastCheckInAt;
      const id = memberId(session, memberConnection(s.connection), s.agentId), legacyId = legacyMemberId(session, memberConnection(s.connection));
      agents.push({ id, ...(id !== legacyId ? { legacyId } : {}), address: session, ...placeOfMember(s), name: kernelNetName(s, yoursName(s)) || yoursName(s) || fallbackName(session), app: appOf(s), owner: ownerOfWhose(s.whose),
        checkedInAt: iso(checked), connection: connectionOf(s), label: text(s.label, 200) || null,
        capabilities: Array.isArray(s.capabilities) ? s.capabilities.filter((c) => typeof c === "string").slice(0, 8).map((c) => text(c, 300)).filter(Boolean) : [],
        useWhen: text(s.useWhen, 300) || null, caveat: text(s.caveat, 300) || null, lastCallAt: iso(s.presence?.lastCallAt),
        // Its group, when the hub names one of the kit's five: a coding project's session sits with the coding agents (groupOf).
        ...(GROUPS.includes(s.group) ? { group: s.group } : {}),
        ...(s.connected !== false && iso(s.connectedAt) ? { connectedAt: iso(s.connectedAt) } : {}),
        ...(s.connected === false ? { disconnectedAt: iso(s.disconnectedAt), ...(text(s.unavailable, 300) ? { unavailable: text(s.unavailable, 300) } : {}) } : {}),
        // A chat's own link, when the hub keeps one: only an https (or the Claude app's claude:) address is ever a link on a page.
        ...(typeof s.chatUrl === "string" && /^(?:https:|claude:)\/\//i.test(s.chatUrl) && s.chatUrl.length <= 2000 ? { chatUrl: s.chatUrl } : {}),
        _seat: session });
    }
    // Two agents with one name are told apart by their addresses, which every page shows with them. The machine an agent runs on is the
    // page's to say (matchSeats places it).
    for (const a of agents) delete a._seat;
    const incomplete = typeof t.team.hostedMembersNote === "string" && t.team.hostedMembersNote ? { membersIncomplete: true } : {};
    return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat), sentAsAddress: t.hubSeat, agents, ownNames, ownConnectionNames, ...incomplete };
  }

  return {
    // Whether this Studio has a network, from Core's local binding only: no hub read (info used to answer "no network"
    // for the whole visit when the hub was slower than its 1.5 s wait). The name only from a good read of this same network.
    async presence() {
      const b = await binding();
      if (b.unread) return roster ? { network: roster.network, why: WHY.unreachable, stale: true } : { why: WHY.none, none: true };
      if (b.why) return issue({ why: b.why, ...(b.ended ? { ended: b.ended } : {}), ...(b.none ? { none: true } : {}) });
      const same = roster?.network?.id === b.network.id;
      // The latest hub read failed: still this network, said can't be reached, as of the last good read of it when there was one. A Studio
      // started during an outage has none: can't be reached, with no time (it used to read green).
      return { network: same ? { ...roster.network, ...(b.network.hub ? { hub: b.network.hub } : {}) } : b.network, ...(hubDown ? { why: WHY.unreachable, stale: true, ...(same ? { asOf: new Date(roster.at).toISOString() } : {}) } : {}) };
    },
    // The networks this Studio uses: one (the binding's). For the page's wrong-network check.
    async network() {
      const t = await team();
      // The hub couldn't be read, after a good read of this same network: still that network, by its name (as agents() serves its list);
      // a binding that ended or changed names nothing old (the menu says Not connected only with no live connection).
      if (t.why) { const old = lastGood(t); return old ? { network: old.network, sentAs: old.listed.get(old.hubSeat) ?? fallbackName(old.hubSeat), sentAsAddress: old.hubSeat, why: t.why, stale: true } : issue(t); }
      return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat), sentAsAddress: t.hubSeat };
    },
    matchSeats(addresses) {
      if (!roster) return { known: false, ids: [], none: true };
      const wanted = new Set((Array.isArray(addresses) ? addresses : []).filter((x) => typeof x === "string" && ADDRESS.test(x))), own = ownSeats();
      const conns = ownConnections(), ids = [...roster.seats].filter(([id, s]) => wanted.has(s) && s !== roster.hubSeat && !ownSeat(own, conns, s, roster.connections?.get(id))).map(([id]) => id);
      // Older than a fresh read: the last good roster's ids, said as of then, so the agents a stale list shows (agents() when the hub can't be
      // read) sit under their machines too, greyed with them. The page asks again with each new read.
      return now() - roster.at >= RESOLVE_TTL ? { known: true, ids, stale: true, asOf: new Date(roster.at).toISOString() } : { known: true, ids };
    },
    // The listed name for the agent a Core row names. With the row's connection (network-requester-connection / network-peer-connection):
    // that agent's own name wherever its address is now (its last known one when it has left the list), never the name of whoever holds
    // the row's address since. Without one (a row from before Core tagged it): by its address, as before.
    nameFor(session, connection) {
      const c = memberConnection(connection);
      if (c) return knownNames.get(c) ?? null;
      if (typeof session !== "string" || !ADDRESS.test(session) || now() - namesAt >= NAMES_TTL) return null;
      return names.get(session) ?? null;
    },
    // The id of the agent holding a connection a Core row records, from the last good roster (as matchSeats places agents), or null: that
    // agent wherever its address is now, never this Studio's own seats.
    idFor(connection) {
      const c = memberConnection(connection), id = c && roster ? roster.byConnection?.get(c) : null, session = id ? roster.seats.get(id) : null;
      return session && session !== roster.hubSeat && !ownSeat(ownSeats(), ownConnections(), session, c) ? id : null;
    },
    // The address of the agent holding a connection a Core row records, from the last good roster, or null: where that agent is now,
    // never whoever holds the row's address since, never this Studio's own seats. What a page shows beside the agent's name.
    addressFor(connection) {
      const c = memberConnection(connection), id = c && roster ? roster.byConnection?.get(c) : null, session = id ? roster.seats.get(id) : null;
      return session && session !== roster.hubSeat && !ownSeat(ownSeats(), ownConnections(), session, c) ? session : null;
    },
    // The connection of the agent an opaque id names, from the hub's current team read: { connection, network } or { why }. An agent this
    // machine never exchanged with has one too. Never this Studio's own seats, never a guess from a name. Its network comes from the same
    // read, so the two never come from different rosters (a binding that changed between two reads).
    async connectionOf(id) {
      const r = await resolve(id);
      if (r.why) return { why: r.why };
      const connection = r.team.connections?.get(id);
      return connection ? { connection, network: r.team.network } : { why: WHY.answer };
    },
    async agents() {
      const t = await team();
      if (t.why) { const old = lastGood(t); return old ? { ...agentListOf(old), why: t.why, asOf: new Date(old.at).toISOString(), stale: true } : { agents: [], ...issue(t) }; }
      return t.overdue ? { ...agentListOf(t), asOf: new Date(t.at).toISOString() } : agentListOf(t);
    },
    /** The network's chat agents still connected (this roster's, by their recorded app), each with whether it has filed a report there:
     *  Core's one read of the network's report items (GET /api/network/bindings/:id/reports). A report and a chat that both name a
     *  connection match only on it: a chat that took over an address never inherits a report another connection filed under it. A report
     *  or chat with no connection (filed before connections were recorded) matches by address. The network keeps a report's tag while it's
     *  open and for 30 days after it closes, so false means no report in the last 30 days, never "never reported". null when the roster
     *  can't be read, is overdue (the hub slow past its refresh: the last good roster, not today's, so Work never keeps it as a fresh
     *  read), or is partial (membersIncomplete or bounded); reported is null for every chat when the reports can't be, and for an
     *  unmatched chat when the reports read was bounded. */
    async chats() {
      const t = await team();
      if (t.why || t.overdue) return null;
      // By its group (the kit's groupOf): a coding project's session comes through its chat app's door, yet it's a coding agent, never a chat
      // asked to report (CodeRabbit on #5331).
      // A roster that's partial (a hosted member read failed, or the list stopped at its limit) lists only some chats: not said from it, as
      // an overdue one isn't, so Work never counts a subset as the whole (CodeRabbit on #5331).
      const all = agentListOf(t);
      if (all.membersIncomplete || all.bounded) return null;
      const list = all.agents.filter((a) => groupOf(a) === "chat" && !a.disconnectedAt);
      if (!list.length) return [];
      const r = await Promise.resolve(get(`/api/network/bindings/${encodeURIComponent(t.bindingId)}/reports`)).catch(() => null);
      const known = r?.status === 200 && r.body?.offered === true && Array.isArray(r.body.reporters) ? r.body.reporters : null;
      const filed = (/** @type {any} */ a) => { const conn = t.connections?.get(a.id) || null;
        return (known ?? []).some((x) => (x?.connection && conn ? x.connection === conn : !!x?.address && x.address === a.address)); };
      return list.map((a) => ({ address: a.address, name: a.name, app: a.app, chatUrl: a.chatUrl ?? null,
        reported: known ? filed(a) || (r.body.complete === false ? null : false) : null }));
    },
    async requests(agentId) {
      // The rows are Core's own, on this machine: when the hub can't be read they still show, from the last good roster of this network,
      // said as of then (never an empty list for a history that's here).
      const seat = await resolve(agentId, { stale: true }); if (seat.why) return { requests: [], why: seat.why };
      const rows = await outbound(seat.team, { session: seat.session, connection: seat.connection });
      if (!rows) return { requests: [], why: WHY.unreachable };
      const staleOf = seat.stale ? { why: seat.stale.why, asOf: seat.stale.asOf, stale: true } : {};
      let budget = ANSWERS_MAX;
      return { requests: rows.map((q) => {
        const full = answerText(q.resolution), answer = shorten(full, Math.min(ANSWER_MAX, budget)); budget -= answer.length;
        const said = requestText(q), message = shorten(said, ANSWER_MAX);
        // hubKey: the request's key as the hub's ref ends (from the hub item Core recorded it under), so the agent's history can match it.
        const hubItem = Array.isArray(q.tags) ? q.tags.find((x) => typeof x === "string" && x.startsWith("network-hub-item:"))?.slice(17) : null;
        return { id: q.qitemId, ...(hubItem ? { hubKey: hubKeyOf(hubItem) } : {}), summary: summaryOfRow(q) || text(said.split("\n")[0], 200), state: stateOf(q), direction: "sent",
          at: iso(q.tsCreated), claimedAt: iso(q.waiting?.networkWait?.claimedAt ?? q.claimedAt), answeredAt: q.state === "done" ? iso(q.tsUpdated) : null,
          closureReason: typeof q.closureReason === "string" && /^[a-z_]{1,40}$/.test(q.closureReason) ? q.closureReason : null,
          ...(said ? { text: message, textLength: said.length, textTruncated: message.length < said.length } : { textNotLoaded: true }),
          ...(q.addressOnly === true ? { addressOnly: true } : {}),
          ...(full ? { answer, answerLength: full.length, answerTruncated: answer.length < full.length } : {}) };
      }), ...(rows.length >= REQUESTS_MAX ? { bounded: true } : {}), ...staleOf };
    },
    async sent() {
      // As requests(): the hub out of reach after a good read of this network still shows this machine's own rows, as of then.
      const now0 = await team(), old = now0.why ? lastGood(now0) : null;
      if (now0.why && !old) return { sent: [], ...issue(now0) };
      const t = old ?? now0, staleOf = old ? { why: now0.why, asOf: new Date(old.at).toISOString(), stale: true } : {};
      const rows = await outbound(t, null);
      if (!rows) return { sent: [], why: WHY.unreachable };
      const byId = new Map([...t.seats].map(([id, s]) => [s, id]));
      // Each row's recipient by the connection Core pinned for it: listed, or not on the list now (its last known name, no link), never
      // whoever holds its old address since. Only a row with no connection tag is matched by its address, and when that finds an agent
      // the network keys by connection, its name says it was matched by address only.
      const recipientOf = (q, peer) => {
        const c = peerConnectionOf(q);
        if (c) { const id = t.byConnection?.get(c), session = id ? t.seats.get(id) : null; return session ? { agentId: id, agentAddress: session, agentName: t.listed.get(session) ?? fallbackName(session) } : { agentId: null, agentName: unlistedName(knownNames.get(c)) }; }
        if (!peer) return { agentId: null, agentName: "" };
        const id = byId.get(peer) ?? null, name = t.listed.get(peer) ?? fallbackName(peer);
        return id && t.connections?.has(id) ? { agentId: id, agentAddress: peer, agentName: `${name} (${ADDRESS_ONLY})`, addressOnly: true } : { agentId: id, ...(id ? { agentAddress: peer } : {}), agentName: name };
      };
      // A recipient that is this machine's own seat (by its address or its connection) or the bound seat keeps its name but gets no link:
      // resolve() refuses its id, so the link would open on "This network agent isn't available here."
      const own = ownSeats(), conns = ownConnections();
      const linked = (r) => {
        const session = r.agentId ? t.seats.get(r.agentId) : null;
        return session && (session === t.hubSeat || ownSeat(own, conns, session, t.connections?.get(r.agentId))) ? { agentId: null, agentName: r.agentName, ...(r.addressOnly ? { addressOnly: true } : {}) } : r;
      };
      return { sent: rows.map((q) => {
        const peer = peerOf(q), full = answerText(q.resolution);
        return { id: q.qitemId, ...linked(recipientOf(q, peer)),
          agentApp: null, summary: summaryOfRow(q) || text(requestText(q).split("\n")[0], 200) || null, state: stateOf(q), at: iso(q.tsCreated),
          claimedAt: iso(q.waiting?.networkWait?.claimedAt ?? q.claimedAt), answeredAt: q.state === "done" ? iso(q.tsUpdated) : null,
          closureReason: typeof q.closureReason === "string" && /^[a-z_]{1,40}$/.test(q.closureReason) ? q.closureReason : null,
          ...(full ? { answer: "", answerLength: full.length } : {}) };
      }), ...(rows.length >= REQUESTS_MAX ? { bounded: true } : {}), ...staleOf };
    },
    /** Tell this network's owner by mail that a question waits on them here: one request through Core's existing request route to the
     *  hub's reserved destination `person:owner`, which tells the owner (any
     *  other name for a person's seat is refused). The body is the card's https link alone, never the question; the summary says who is
     *  waiting (the notice's subject). The same requestId again is Core's "already sent", never a second notice. */
    async notifyOwner({ requestId, summary, link, to = "" } = {}) {
      if (!QITEM.test(String(requestId ?? ""))) return { ok: false, why: "That request id isn't one Core takes." };
      if (!/^https:\/\/[^\s<>"]{1,2000}$/.test(String(link ?? ""))) return { ok: false, why: "This Studio has no https address to link to." };
      // The owner notice's fields keep their newlines: one asker and question, or a prompt's kind and stop time; several items have
      // at most 11 lines. Clean every field, and never let arbitrary terminal text become a prompt's third line.
      const raw = String(summary ?? "");
      const parts = raw.split("\n"), prompt = parts[1] === "kind=prompt";
      const line = /^asker=/.test(raw) ? parts.slice(0, prompt ? 3 : 2).map((l, i) => {
        if (i < 2) return text(l, i ? 300 : 66);
        const field = text(l, 40), since = /^since=(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)$/.exec(field)?.[1];
        return since && Number.isFinite(Date.parse(since)) ? field : "";
      }).filter(Boolean).join("\n")
        // A several-item line is "<name>\t<question>" or "<name>\tprompt": its TAB is the field separator, so each part is cleaned on its own
        // and the tab kept (text() turns control characters to spaces, and the hub then read every whole line as a name).
        : /^count=/.test(raw) ? raw.split("\n").slice(0, 11).map((l, i) => (i ? l.split("\t").slice(0, 2).map((x, k) => text(x, k ? 120 : 60)).filter(Boolean).join("\t") : text(l, 66))).filter(Boolean).join("\n") : text(summary, 120);
      if (!line) return { ok: false, why: "Say who is waiting first." };
      const b = await binding(); if (!b.binding) return { ok: false, why: b.why ?? WHY.none, ...(b.none ? { none: true } : {}), ...(notYet(b) ? { notYet: true } : {}) };
      const path = `/api/network/bindings/${encodeURIComponent(b.binding.id)}/requests`;
      // to: a named person (the hub's person:<x>, matched on the team's person seat by its shown name); none is person:owner, as before.
      const named = text(to, 120);
      const r = await post(path, { peer: named ? `person:${named}` : OWNER_NOTICE, requestId, body: link, summary: line });
      if (r?.status === 201 && r.body?.state === "sent") return { ok: true, id: requestId };
      // Core puts the hub's code in its message ("The hub refused it: … (<code>). …"): a person the hub can't match, or matches twice, is
      // known by it, so the caller can send to the owner instead (nothing was written either way).
      if (r?.status === 201 && r.body?.state === "refused") {
        const code = /\((destination_not_found|destination_ambiguous)\)/.exec(String(r.body?.message ?? ""))?.[1];
        return { ok: false, refused: true, why: text(r.body?.message, 200) || "The network didn't accept it.", ...(code ? { code } : {}) };
      }
      if (r?.status === 409 && r.body?.error === "binding_not_active") return { ok: false, why: WHY.notActive };
      if (r?.status >= 400 && r?.status < 500) return { ok: false, refused: true, why: `Core refused it (${r.status} ${text(r.body?.error, 60)}).` };
      return { unknown: true, id: requestId };   // Core wrote the row first and delivers it under this id; or no answer: the next pass asks again
    },
    /** The network's person seat of this machine's owner: the one person seat (PERSON_SEAT) the hub reads as the bound seat's own person
     *  (whose role "yours", or a person seat whose whose is the owner's). None, or more than one, is null: never guessed. persons: how many
     *  person seats the network lists (anyone of them can answer in the network's Needs you). */
    async ownerPersonSeat() {
      // A fresh read, never a kept or overdue roster: who's on the network decides whether an answer can be credited.
      const t = await team(true);
      // Not on the network yet (no binding, or joined and still waiting for its ids): notYet, as askPerson says it.
      if (t.why || !t.team) return { seat: null, why: t.why ?? WHY.none, ...(t.none || t.waiting ? { notYet: true } : {}) };
      const persons = membersOf(t.team).filter((m) => PERSON_SEAT.test(m.session));
      const own = persons.filter((m) => m?.whose?.role === "yours");
      const mine = own.length ? own : persons.filter((m) => m?.whose?.id === "owner");
      return mine.length === 1 ? { seat: mine[0].session, persons: persons.length } : { seat: null, persons: persons.length, why: mine.length ? "More than one person seat reads as the owner's." : "The network lists no person seat for this machine's owner." };
    },
    /** This machine's bound seat (the binding's local session): who a relayed answer is recorded by. null when there's no binding. */
    async boundSeat() { const b = await binding(); return b.binding && typeof b.binding.localSession === "string" ? b.binding.localSession : null; },
    /** One request to a person's own network seat (a person-<16>@… address from the team read): it waits in their Needs you on the network
     *  (web and phone), and its answer comes back on Core's own row (the same requestId). The same requestId again is Core's "already sent". */
    async askPerson({ requestId, seat, summary, body } = {}) {
      if (!QITEM.test(String(requestId ?? ""))) return { ok: false, why: "That request id isn't one Core takes." };
      if (!PERSON_SEAT.test(String(seat ?? ""))) return { ok: false, why: "That isn't a person's network seat." };
      const words = String(body ?? "").trim().slice(0, 3800), line = text(summary, 120);
      if (!words || !line) return { ok: false, why: "Say what's being asked first." };
      const b = await binding(); if (!b.binding) return { ok: false, why: b.why ?? WHY.none, ...(b.none ? { none: true } : {}), ...(notYet(b) ? { notYet: true } : {}) };
      const r = await post(`/api/network/bindings/${encodeURIComponent(b.binding.id)}/requests`, { peer: seat, requestId, body: words, summary: line });
      if (r?.status === 201 && r.body?.state === "sent") return { ok: true, id: requestId };
      if (r?.status === 201 && r.body?.state === "refused") return { ok: false, refused: true, why: text(r.body?.message, 200) || "The network didn't accept it." };
      if (r?.status === 409 && r.body?.error === "binding_not_active") return { ok: false, why: WHY.notActive };
      if (r?.status >= 400 && r?.status < 500) return { ok: false, refused: true, why: `Core refused it (${r.status} ${text(r.body?.error, 60)}).` };
      return { unknown: true, id: requestId };
    },
    /** A box card's copy on the network, as a question to this machine's own person (Core's askPerson with mirrorOf): the card's id and
     *  nothing else. Core builds the copy from the card itself (its summary, its questions as the network's buttons, who asks) and refuses a
     *  card that isn't an open ordinary ask to a person. The same requestId again is Core's "already sent". mirror_taken: another
     *  live copy of the card, named (taken) when Core's message names it. { unsupported: true } when this machine's Core or its hub can't
     *  (an older one: the caller uses askPerson instead). */
    async askOwnPerson({ requestId, mirrorOf } = {}) {
      if (!QITEM.test(String(requestId ?? ""))) return { ok: false, why: "That request id isn't one Core takes." };
      if (!CARD.test(String(mirrorOf ?? ""))) return { ok: false, why: "That isn't a card on this machine." };
      const b = await binding(); if (!b.binding) return { ok: false, why: b.why ?? WHY.none, ...(b.none ? { none: true } : {}), ...(notYet(b) ? { notYet: true } : {}) };
      const r = await post(`/api/network/bindings/${encodeURIComponent(b.binding.id)}/requests`, { askPerson: true, requestId, mirrorOf });
      // The binding that filed it, said back so the copy is closed through it later (the preferred one may change meanwhile).
      if (r?.status === 201 && r.body?.state === "sent") return { ok: true, id: requestId, binding: b.binding.id };
      if (r?.status === 201 && r.body?.state === "refused") {
        const h = hubReason(r.body?.message);
        return { ok: false, refused: true, why: (h.hub ? h.why : h.core) || "The network didn't accept it.", ...(h.code ? { code: h.code } : {}) };
      }
      if (r?.status === 409 && r.body?.error === "binding_not_active") return { ok: false, why: WHY.notActive };
      const code = typeof r?.body?.error === "string" && /^[a-z_]{1,60}$/.test(r.body.error) ? r.body.error : "";
      if (r?.status >= 400 && r?.status < 500) {
        // The contract's own refusals of this ask (the card it copies), said with their code; mirror_taken with the live copy it names.
        if (code === "mirror_taken") return { ok: false, refused: true, why: `Core refused it (${r.status} ${code}).`, code, taken: takenBy(r.body?.message, String(mirrorOf)) };
        if (ASK_REFUSALS.has(code)) return { ok: false, refused: true, why: `Core refused it (${r.status} ${code}).`, code };
        // This hub can't (ask_person_unsupported), or an older Core that reads no askPerson: it wants a peer ("invalid_peer": "Name the
        // peer …"), or names the field it doesn't take. Nothing was recorded either way.
        if (code === "ask_person_unsupported" || code === "invalid_peer" || /askPerson|ask[- ]person|peer (?:is )?required|name the peer/i.test(String(r.body?.message ?? "")))
          return { unsupported: true, why: `Core can't ask the person on the network (${r.status}${code ? ` ${code}` : ""}).` };
        return { ok: false, refused: true, why: `Core refused it (${r.status} ${text(code, 60)}).`, ...(code ? { code } : {}) };
      }
      return { unknown: true, id: requestId, binding: b.binding.id };   // written and delivered later under this id (Core's unknown), or no answer: the next pass reads
    },
    /** A box card a request copies (askOwnPerson's mirrorOf) closed on this machine: Core closes its network copy from its own record
     *  (answered here, by whom, or withdrawn), with an empty body: it takes no words from here. { ok, outcome, already } once done;
     *  { ok: false, code: "mirror_still_open" } while the card is still open; { unsupported } on a Core without the route. */
    async answeredElsewhere(requestId, filedOn = null) {
      if (!QITEM.test(String(requestId ?? ""))) return { ok: false, why: "That request id isn't one Core takes." };
      // Through the binding that filed the copy first, when it's known; Core looks the request up on the binding named, so one it doesn't
      // find there (request_not_found: its receipt was carried to a successor; binding_not_found: that binding is gone) is looked for on
      // the preferred binding, then on each other one listed, before it's called refused. A copy with no binding recorded (filed
      // uncertain before this, or adopted from another copy) starts at the preferred one, and with none preferred (several networks,
      // none this Studio's lead) it's still looked for on every listed one: the request id is enough, no network is chosen for new work.
      // Not found anywhere is a refusal only when the whole list was read; with the list unread it may live on a binding not tried, so
      // it's asked again. An ended binding answers binding_not_active, asked again like an unreachable hub.
      const b = await binding();
      const named = typeof filedOn === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(filedOn) ? filedOn : null;
      const listed = await Promise.resolve(get("/api/network/bindings")).catch(() => null);
      const list = listed?.status === 200 ? (Array.isArray(listed.body) ? listed.body : listed.body?.bindings) : null;
      const others = (Array.isArray(list) ? list : []).map((x) => x?.id).filter((id) => typeof id === "string");
      const tries = [...new Set([named, b.binding?.id, ...others].filter((id) => typeof id === "string" && id))];
      if (!tries.length) return { ok: false, why: b.why ?? WHY.none, ...(b.none ? { none: true } : {}), ...(notYet(b) ? { notYet: true } : {}) };
      let r = null, code = "";
      for (const id of tries) {
        r = await post(`/api/network/bindings/${encodeURIComponent(id)}/requests/${encodeURIComponent(requestId)}/answered-elsewhere`, {});
        code = typeof r?.body?.error === "string" && /^[a-z_]{1,60}$/.test(r.body.error) ? r.body.error : "";
        if (!(r?.status === 404 && (code === "request_not_found" || code === "binding_not_found"))) break;
      }
      if (r?.status === 404 && (code === "request_not_found" || code === "binding_not_found") && !Array.isArray(list)) return { unknown: true, id: requestId };
      if (r?.status === 200) {
        // Not finished: the copy is still open on the network, or its close isn't confirmed. Core keeps the card's answer as it is, and
        // the next pass asks again (network-open: until it closes; unconfirmed: as a hub that didn't answer).
        if (r.body?.outcome === "network-open") return { ok: false, pending: "network-open", why: "The question is still open on the network." };
        if (r.body?.outcome === "network-unconfirmed") return { unknown: true, pending: "network-unconfirmed", id: requestId };
        const outcome = ["answered-here", "withdrawn-here", "closed-on-network", "not-on-network"].includes(r.body?.outcome) ? r.body.outcome : "closed";
        return { ok: true, id: requestId, outcome, already: r.body?.already === true };
      }
      if (r?.status === 409 && code === "mirror_still_open") return { ok: false, why: "The card is still open here.", code };
      if (r?.status === 409 && code === "binding_not_active") return { ok: false, why: WHY.notActive };
      // An older Core has no such route (404 with no code of its own, or 405); a newer one's 404 names what it didn't find.
      if (r?.status === 405 || (r?.status === 404 && !code)) return { unsupported: true, why: `Core can't close the network copy (${r.status}).` };
      if (r?.status >= 400 && r?.status < 500) return { ok: false, refused: true, why: `Core refused it (${r.status} ${code}).`, ...(code ? { code } : {}) };
      return { unknown: true, id: requestId };   // 503 hub_unavailable, or no answer: the next pass asks again
    },
    // The one send: to the agent an opaque id names (its page's composer).
    async send(agentId, { text: body, about, picture } = {}) {
      const request = String(body ?? "").trim();
      if (!request) return { ok: false, why: "Write the request first." };
      if (request.length > TEXT_MAX) return { ok: false, why: `Keep the request under ${TEXT_MAX} characters.` };
      const seat = await resolve(agentId); if (seat.why) return { ok: false, why: seat.why, ...(seat.why === WHY.unreachable ? { unreachable: true } : {}) };
      const requestId = `qitem-${new Date(now()).toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${crypto.randomBytes(8).toString("hex")}`;
      // The address for Core's words, and the agent's connection when the hub gave one: Core then pins the request to the agent holding
      // that connection, whatever its address is now, and refuses (peer_not_found) when none does, so a rename or a reused address
      // between this roster read and the send never reaches another agent.
      const payload = { peer: seat.session, ...(seat.connection ? { peerConnection: seat.connection } : {}), requestId,
        body: about ? `${request}\n\nAbout: ${text(about, 300)}` : request, summary: text(request.split("\n")[0], 120),
        // One picture with it, as a hub attachment (Core keeps the bytes, so the one retry below sends the same picture).
        ...(picture && typeof picture.data === "string" ? { attachments: [{ name: text(picture.name, 120) || "picture.png", ...(picture.mimeType ? { mimeType: String(picture.mimeType) } : {}), data: picture.data }] } : {}) };
      const path = `/api/network/bindings/${encodeURIComponent(seat.team.bindingId)}/requests`;
      // Core: 201 {state: sent|unknown|refused}. Sent: written. Unknown or no answer: retried ONCE with the same id (Core's same requestId
      // returns where it stands and never sends twice). Refused: Core closed the local row failed and says why.
      let r = await post(path, payload);
      if (!(r?.status === 201 && r.body?.state === "sent") && !(r?.status === 201 && r.body?.state === "refused") && !(r?.status >= 400 && r?.status < 500)) r = await post(path, payload);
      // Sent with a picture: what became of it is Core's reply's file, as the hub answered (went, not_sent, unknown). A reply without it
      // (an older Core) says nothing either way, so it's unknown, never went or refused. A picture Core itself can't send stops the whole
      // request (invalid_file, file_not_sent, below).
      if (r?.status === 201 && r.body?.state === "sent" && r.body?.localQitemId === requestId) {
        const outcome = payload.attachments ? r.body?.file?.outcome : null;
        return { ok: true, id: requestId, ...(outcome === "not_sent" ? { pictureNotSent: true, pictureWhy: "network" } : payload.attachments && outcome !== "went" ? { pictureUnknown: true } : {}) };
      }
      // The picture couldn't go (Core: invalid_file, file_not_sent): nothing was sent.
      if (r?.status >= 400 && r?.status < 500 && (r.body?.error === "invalid_file" || r.body?.error === "file_not_sent")) return { ok: false, why: "The picture couldn't go to the network, so nothing was sent." };
      if (r?.status === 201 && r.body?.state === "refused") return { ok: false, why: "The network didn't accept this request." };
      if (r?.status === 409 && r.body?.error === "binding_not_active") return { ok: false, why: WHY.notActive };
      // The agent chosen by its connection isn't on the network now (it left since this roster read): nothing was recorded.
      if (r?.status === 404 && r.body?.error === "peer_not_found") return { ok: false, why: WHY.unknownAgent };
      if (r?.status >= 400 && r?.status < 500) { log(`studio-ui network: Core refused a request (${r.status} ${text(r.body?.error, 60)})`); return { ok: false, why: "The network didn't accept this request." }; }
      // Core answered unknown for this id: its local row and receipt were written first, and its connector delivers it later under the
      // same id without a resend (Core's behaviour). Said with the id, so the page keeps it as this request, never a draft to
      // send again (a network outage). No answer from Core at all: nothing is known, as before.
      if (r?.status === 201 && r.body?.state === "unknown" && (r.body?.localQitemId ?? requestId) === requestId) return { unknown: true, saved: true, id: requestId };
      return { unknown: true, why: "Delivery isn't confirmed. Check the requests before sending again." };
    },
  };
}

export const _test = Object.freeze({ SEAT, ADDRESS, QITEM, stateOf, networkOf, onNetwork, fallbackName });
