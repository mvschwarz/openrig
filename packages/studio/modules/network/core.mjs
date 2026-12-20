// The Studio network module through Core's own network binding (a Hosted Studio shows and uses its
// network). The same interface as server.mjs (agents, requests, sent, send, nameFor,
// matchSeats), but with NO participant of its own and NO credential: every read and send goes through the box daemon's existing binding
// (the box's lead seat is the bound one), with the operator bearer the host already holds.
//
// Core's routes (0.7.29, on every Hosted box): GET /api/network/bindings; GET /api/network/bindings/:id/peers (the hub's rig_team, passed
// through); POST /api/network/bindings/:id/requests (writes a LOCAL queue row first, tagged network-direction:outbound and network-peer:<seat>,
// blocked on the hub item; Core's connector closes that SAME row with the hub's resolution). So a request and its answer live in Core's queue,
// and leaving and coming back finds them; nothing is held here but a short cache of the last roster.
//
// The sender is the bound seat (the team's lead): Core records the request as that seat's (its local session, provenance claimed). Studio
// says so before sending; it never invents an author for typed input. The network's PEOPLE aren't on the hub (rig_team lists agent
// seats), so they're never read from here.
import crypto from "node:crypto";
import { CAVEAT_STATES, STUDIO_CAVEAT } from "./server.mjs";

// A hub seat on a network: <name>@n-<network id> (the hub's rig() is `n-${network_id}`).
/** The hub's seat for a PERSON (how agents reach them), never an agent: person-<16> (the owner) or person-<16>-<up to 6> (a member). */
export const PERSON_SEAT = /^person-[a-z0-9]{16}(?:-[a-z0-9]{1,6})?@/;
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@n-([a-z0-9][a-z0-9-]{1,62})$/;
const QITEM = /^qitem-[0-9]{14}-[0-9a-f]{16}$/;
const LEAD_SEAT = /^ws-([a-z0-9]{8})-lead@n-/;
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
});

const text = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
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
const networkOf = (seat) => SEAT.exec(String(seat ?? ""))?.[1] ?? null;
// A chat agent's own address (<pod-seat>@<rig>@<location>, e.g. ada@chats@claude): the network's roster lists chat agents by it, not
// as <name>@n-<network>. The roster is the bound network's own (rig_team through Core's binding), so an address of this form in it is that
// network's agent.
const CHAT_ADDRESS = /^[a-z0-9][a-z0-9-]{0,39}@[a-z0-9][a-z0-9-]{0,62}@[a-z0-9][a-z0-9-]{0,62}$/;
/** Is this roster session on network `id`: its seat says so, or it's a chat agent's own address in that network's roster. */
const onNetwork = (session, id) => networkOf(session) === id || CHAT_ADDRESS.test(String(session ?? ""));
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
  let roster = null;   // { at, bindingId, network, team, seats: Map(id -> session), names: Map(session -> name) }
  let names = new Map(), namesAt = 0;

  const ownSeats = () => {
    let v; try { v = typeof deps.ownSeats === "function" ? deps.ownSeats() : deps.ownSeats; } catch { v = null; }
    return new Set((Array.isArray(v) ? v : []).filter((x) => typeof x === "string" && SEAT.test(x)));
  };

  // The one binding this Studio uses: the lead's active binding, else the only active one. Several active bindings and none the lead's: none
  // is chosen (never a guessed network). Answers { binding, network: {id} } or { why, ended? }.
  // studio-ui.json's networkBinding narrows the choice first, for a Studio whose lead is also bound elsewhere (a lead also bound to a test network
  // while the Studio shows the team's): a binding id ("netb-…") is exactly that binding; any other value is a network id (the hub seat's
  // "@n-<id>"), and the usual rules then choose among that network's bindings. Nothing matching is said, never another network shown.
  const pinned = typeof cfg?.networkBinding === "string" && cfg.networkBinding.trim() ? cfg.networkBinding.trim() : null;
  async function binding() {
    const r = await get("/api/network/bindings");
    const list = r?.status === 200 ? (Array.isArray(r.body) ? r.body : r.body?.bindings) : null;
    if (!Array.isArray(list)) return { why: WHY.unreachable, unread: true };
    const valid = list.filter((b) => b && typeof b.id === "string" && SEAT.test(String(b.hubSeat ?? "")));
    const usable = pinned ? valid.filter((b) => (/^netb-/.test(pinned) ? b.id === pinned : networkOf(b.hubSeat) === pinned)) : valid;
    if (pinned && !usable.length) return { why: WHY.pinnedMissing, none: true };
    const active = usable.filter((b) => b.state === "active");
    // Several of this Studio's agents bound to ONE network (several rigs on one machine all joined it): that network's view is
    // the same through any of them, so it's read through one, chosen the same way every time (the first by local session). Studio says
    // which seat a send goes from. Bindings on different networks are never guessed between.
    const sameNetwork = active.length > 1 && new Set(active.map((b) => networkOf(b.hubSeat))).size === 1;
    const pick = (active.find((b) => lead && b.localSession === lead)) ?? (active.length === 1 ? active[0] : null)
      ?? (sameNetwork ? [...active].sort((x, y) => String(x.localSession ?? "").localeCompare(String(y.localSession ?? "")))[0] : null);
    // The hub's host goes with the id: openrig.ai's site for this network is the enrolled site on the hub's own domain (as Add a location's
    // links use it; a fleet primary's enrollments carry a site but no network id).
    const hubHost = (() => { try { const u = new URL(String(pick?.hubUrl ?? "")); return u.protocol === "https:" ? u.hostname : ""; } catch { return ""; } })();
    if (pick) return { binding: pick, network: { id: networkOf(pick.hubSeat), ...(hubHost ? { hub: hubHost } : {}) } };
    if (active.length > 1) return { why: WHY.several };
    // An ended binding (revoked or disconnected): the supported unavailable state, naming its network so the page stays on it.
    const ended = usable.find((b) => lead && b.localSession === lead) ?? (usable.length === 1 ? usable[0] : null);
    return ended ? { why: WHY.notActive, ended: { state: text(ended.state, 20), network: { id: networkOf(ended.hubSeat) }, at: iso(ended.updatedAt) } } : { why: WHY.none, none: true };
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
    if (b.why) return { why: b.why, ...(b.ended ? { ended: b.ended } : {}), ...(b.none ? { none: true } : {}), asOf: roster?.at ?? null };
    const r = await get(`/api/network/bindings/${encodeURIComponent(b.binding.id)}/peers`);
    const team = r?.status === 200 ? r.body?.team : null;
    if (!team || typeof team !== "object") return { why: r?.status === 200 ? WHY.answer : WHY.unreachable, network: b.network, asOf: roster?.at ?? null };
    const seats = new Map(), listed = new Map();
    for (const s of membersOf(team)) {
      const session = typeof s.session === "string" && onNetwork(s.session, b.network.id) ? s.session : null;
      if (!session) continue;
      listed.set(session, text(s.label, 200) || fallbackName(session));
      if (s.caveat !== STUDIO_CAVEAT) seats.set(opaque("seat", session), session);
    }
    names = listed; namesAt = t;
    roster = { at: t, bindingId: b.binding.id, hubSeat: b.binding.hubSeat, network: { ...b.network, name: text(team.rig?.displayName, 120) || null }, team, seats, listed };
    return roster;
  }

  // The seat an opaque id names, never this Studio's own seats. stale (reads only, never send: the refusal to send rests on it): when
  // the hub can't be read, the last good roster of this same network names it, so its local rows still show.
  async function resolve(id, { stale = false } = {}) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return { why: WHY.unknownAgent };
    let t = await team(false, { wait: !stale });
    if (t.why && stale) {
      const old = lastGood(t), session = old?.seats.get(id), own = ownSeats();
      return session && session !== old.hubSeat && !own.has(session) ? { session, team: old, stale: { why: t.why, asOf: new Date(old.at).toISOString() } } : { why: t.why };
    }
    if (t.why) return { why: t.why };
    // An id the cached roster doesn't know (an agent that joined since): one fresh read, never more.
    if (!t.seats.has(id)) { t = await team(true); if (t.why) return { why: t.why }; }
    const session = t.seats.get(id), own = ownSeats();
    return session && session !== t.hubSeat && !own.has(session) ? { session, team: t } : { why: WHY.unknownAgent };
  }

  // Core's local rows for requests sent through the binding (to one peer, or every one).
  async function outbound(t, peer) {
    const q = new URLSearchParams([["tag", "network-direction:outbound"], ["tag", `network-binding:${t.bindingId}`], ...(peer ? [["tag", `network-peer:${peer}`]] : []), ["limit", String(REQUESTS_MAX)]]);
    const r = await get(`/api/queue/list?${q}`);
    const rows = r?.status === 200 ? listOf(r.body) : null;
    if (!rows) return null;
    const tagged = (row, tag) => Array.isArray(row?.tags) && row.tags.includes(tag);
    return rows.filter((row) => row && typeof row.qitemId === "string" && tagged(row, "network-direction:outbound") && tagged(row, `network-binding:${t.bindingId}`)
      && (!peer || tagged(row, `network-peer:${peer}`)))
      .sort((a, c) => (Date.parse(c.tsCreated) || 0) - (Date.parse(a.tsCreated) || 0)).slice(0, REQUESTS_MAX);
  }
  // Core's summary is `To <peer> via network hub: <summary>` (network-requests.ts summaryLead): the page gets the summary, never the address.
  // Core 0.7.58 prefixes a closed request's summary with its outcome ("Answered: ", "Failed: ", "Canceled: ", "Refused: "; network-requests.ts).
  const summaryOfRow = (row) => text(String(row?.summary ?? "").replace(/^(?:(?:Answered|Failed|Canceled|Refused): )?To \S+ via network hub(?::\s*)?/, ""), 200);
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

  // One roster as the page's list of network agents (a fresh read, or the last good one when the hub can't be read).
  function agentListOf(t) {
    const own = ownSeats(), ownNames = {}, agents = [];
    for (const s of membersOf(t.team)) if (own.has(s.session) || s.session === t.hubSeat) ownNames[s.session] = text(s.label, 200) || fallbackName(s.session);
    for (const s of membersOf(t.team)) {
      const session = s.session;
      if (!onNetwork(session, t.network.id) || session === t.hubSeat || own.has(session) || s.caveat === STUDIO_CAVEAT) continue;
      // A person's own seat (the hub's sender seat for a person: person-<16> for the owner, person-<16>-<6> for a member's membership,
      // the hub's connections code) is how agents reach that person, never an agent: the person is on People.
      if (PERSON_SEAT.test(session)) continue;
      if (agents.length >= AGENTS_MAX) { for (const a of agents) delete a._seat; return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat), agents, ownNames, bounded: true }; }
      const checked = s.presence?.checkIn?.lastCheckInAt;
      agents.push({ id: opaque("seat", session), name: yoursName(s) || fallbackName(session), app: appOf(s), owner: ownerOfWhose(s.whose),
        checkedInAt: iso(checked), connection: connectionOf(s), label: text(s.label, 200) || null,
        capabilities: Array.isArray(s.capabilities) ? s.capabilities.filter((c) => typeof c === "string").slice(0, 8).map((c) => text(c, 300)).filter(Boolean) : [],
        useWhen: text(s.useWhen, 300) || null, caveat: text(s.caveat, 300) || null, lastCallAt: iso(s.presence?.lastCallAt),
        ...(s.connected !== false && iso(s.connectedAt) ? { connectedAt: iso(s.connectedAt) } : {}),
        ...(s.connected === false ? { disconnectedAt: iso(s.disconnectedAt), ...(text(s.unavailable, 300) ? { unavailable: text(s.unavailable, 300) } : {}) } : {}),
        // A machine's lead seat named ws-<machine key>-lead carries that machine's key: that fragment
        // lets the page name the machine from the network menu's own list (same-named agents stay apart by their location).
        ...(LEAD_SEAT.test(session) ? { machineKey: LEAD_SEAT.exec(session)[1] } : {}),
        _seat: session });
    }
    // Two agents with one name and no machine to name them by: their opaque ids'
    // first characters keep them apart, never a seat or account fragment (a slug isn't a person's word).
    const count = new Map(); for (const a of agents) count.set(a.name, (count.get(a.name) ?? 0) + 1);
    for (const a of agents) { if (count.get(a.name) > 1 && !a.machineKey) a.tellApart = `#${a.id.slice(0, 4)}`; delete a._seat; }
    const incomplete = typeof t.team.hostedMembersNote === "string" && t.team.hostedMembersNote ? { membersIncomplete: true } : {};
    return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat), agents, ownNames, ...incomplete };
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
      if (t.why) { const old = lastGood(t); return old ? { network: old.network, sentAs: old.listed.get(old.hubSeat) ?? fallbackName(old.hubSeat), why: t.why, stale: true } : issue(t); }
      return { network: t.network, sentAs: t.listed.get(t.hubSeat) ?? fallbackName(t.hubSeat) };
    },
    matchSeats(addresses) {
      if (!roster) return { known: false, ids: [], none: true };
      const wanted = new Set((Array.isArray(addresses) ? addresses : []).filter((x) => typeof x === "string" && SEAT.test(x))), own = ownSeats();
      const ids = [...roster.seats].filter(([, s]) => wanted.has(s) && s !== roster.hubSeat && !own.has(s)).map(([id]) => id);
      // Older than a fresh read: the last good roster's ids, said as of then, so the agents a stale list shows (agents() when the hub can't be
      // read) sit under their machines too, greyed with them. The page asks again with each new read.
      return now() - roster.at >= RESOLVE_TTL ? { known: true, ids, stale: true, asOf: new Date(roster.at).toISOString() } : { known: true, ids };
    },
    nameFor(session) {
      if (typeof session !== "string" || !(SEAT.test(session) || CHAT_ADDRESS.test(session)) || now() - namesAt >= NAMES_TTL) return null;
      return names.get(session) ?? null;
    },
    async agents() {
      const t = await team();
      if (t.why) { const old = lastGood(t); return old ? { ...agentListOf(old), why: t.why, asOf: new Date(old.at).toISOString(), stale: true } : { agents: [], ...issue(t) }; }
      return t.overdue ? { ...agentListOf(t), asOf: new Date(t.at).toISOString() } : agentListOf(t);
    },
    async requests(agentId) {
      // The rows are Core's own, on this machine: when the hub can't be read they still show, from the last good roster of this network,
      // said as of then (never an empty list for a history that's here).
      const seat = await resolve(agentId, { stale: true }); if (seat.why) return { requests: [], why: seat.why };
      const rows = await outbound(seat.team, seat.session);
      if (!rows) return { requests: [], why: WHY.unreachable };
      const staleOf = seat.stale ? { why: seat.stale.why, asOf: seat.stale.asOf, stale: true } : {};
      let budget = ANSWERS_MAX;
      return { requests: rows.map((q) => {
        const full = answerText(q.resolution), answer = shorten(full, Math.min(ANSWER_MAX, budget)); budget -= answer.length;
        const said = requestText(q), message = shorten(said, ANSWER_MAX);
        return { id: q.qitemId, summary: summaryOfRow(q) || text(said.split("\n")[0], 200), state: stateOf(q), direction: "sent",
          at: iso(q.tsCreated), claimedAt: iso(q.waiting?.networkWait?.claimedAt ?? q.claimedAt), answeredAt: q.state === "done" ? iso(q.tsUpdated) : null,
          closureReason: typeof q.closureReason === "string" && /^[a-z_]{1,40}$/.test(q.closureReason) ? q.closureReason : null,
          ...(said ? { text: message, textLength: said.length, textTruncated: message.length < said.length } : { textNotLoaded: true }),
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
      return { sent: rows.map((q) => {
        const peer = peerOf(q), full = answerText(q.resolution);
        return { id: q.qitemId, agentId: (peer && byId.get(peer)) ?? null, agentName: peer ? (t.listed.get(peer) ?? fallbackName(peer)) : "",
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
      const b = await binding(); if (!b.binding) return { ok: false, why: b.why ?? WHY.none, ...(b.none ? { none: true } : {}) };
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
    async send(agentId, { text: body, about } = {}) {
      const request = String(body ?? "").trim();
      if (!request) return { ok: false, why: "Write the request first." };
      if (request.length > TEXT_MAX) return { ok: false, why: `Keep the request under ${TEXT_MAX} characters.` };
      const seat = await resolve(agentId); if (seat.why) return { ok: false, why: seat.why, ...(seat.why === WHY.unreachable ? { unreachable: true } : {}) };
      const requestId = `qitem-${new Date(now()).toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${crypto.randomBytes(8).toString("hex")}`;
      const payload = { peer: seat.session, requestId, body: about ? `${request}\n\nAbout: ${text(about, 300)}` : request, summary: text(request.split("\n")[0], 120) };
      const path = `/api/network/bindings/${encodeURIComponent(seat.team.bindingId)}/requests`;
      // Core: 201 {state: sent|unknown|refused}. Sent: written. Unknown or no answer: retried ONCE with the same id (Core's same requestId
      // returns where it stands and never sends twice). Refused: Core closed the local row failed and says why.
      let r = await post(path, payload);
      if (!(r?.status === 201 && r.body?.state === "sent") && !(r?.status === 201 && r.body?.state === "refused") && !(r?.status >= 400 && r?.status < 500)) r = await post(path, payload);
      if (r?.status === 201 && r.body?.state === "sent" && r.body?.localQitemId === requestId) return { ok: true, id: requestId };
      if (r?.status === 201 && r.body?.state === "refused") return { ok: false, why: "The network didn't accept this request." };
      if (r?.status === 409 && r.body?.error === "binding_not_active") return { ok: false, why: WHY.notActive };
      if (r?.status >= 400 && r?.status < 500) { log(`studio-ui network: Core refused a request (${r.status} ${text(r.body?.error, 60)})`); return { ok: false, why: "The network didn't accept this request." }; }
      // Core answered unknown for this id: its local row and receipt were written first, and its connector delivers it later under the
      // same id without a resend (Core's behaviour). Said with the id, so the page keeps it as this request, never a draft to
      // send again (a network outage). No answer from Core at all: nothing is known, as before.
      if (r?.status === 201 && r.body?.state === "unknown" && (r.body?.localQitemId ?? requestId) === requestId) return { unknown: true, saved: true, id: requestId };
      return { unknown: true, why: "Delivery isn't confirmed. Check the requests before sending again." };
    },
  };
}

export const _test = Object.freeze({ SEAT, QITEM, stateOf, networkOf, fallbackName });
