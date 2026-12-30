// The Studio network module: a person's own Studio
// lists one network's agents, sends them requests and reads the answers, as a DEDICATED Studio participant (app=studio), by calling the
// hub's served network MCP directly. Server-side only: the browser never names a binding, a participant or a path, and the key never
// leaves this process (never logged, returned or put in an error). No inbound connector, no `rig network connect`, no dependency.
//
// What the hub gives (read from Core's cli/mcp-server.ts): rig_team's seats carry session,
// logicalId, runtime, kind, sessionStatus and activity, plus their roster entry's label and caveat and presence.checkIn.lastCheckInAt;
// rig.displayName names the team. Since Core 0.7.19 it also gives hostedMembers: roster
// entries marked hosted that aren't nodes, such as a lead bound from another host, with the same entry fields and a session.
// Seats and hosted members are listed alike. A roster entry's participant.app, where the service that gave it access recorded one, is
// the member's app, passed through as recorded; otherwise app is null. There's no structured owner, so that's null, never guessed (README).
import fs from "node:fs";
import crypto from "node:crypto";
import { NETWORK_ADDRESS } from "../../web/places/agents/address.mjs";
import { kernelNameOf } from "../../web/places/agents/kernel-team.mjs";
import { kernelNetName } from "../../web/places/agents/names.mjs";

/** The hub hosts a binding may name. The network-bound address is /n/<handle>/mcp; the shared one is /mcp. */
export const ALLOWED_HOSTS = Object.freeze(["network-mcp.openrig.ai"]);
const PATH = /^\/(?:n\/[A-Za-z0-9_-]{4,64}\/)?mcp$/;
const RIG = /^[a-z0-9][a-z0-9-]{1,62}$/;
// This participant's own seat: a Studio keeps the hub's flat internal seat, <slug>@<the network's rig>.
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[a-z0-9][a-z0-9-]{1,62}$/;
/** An agent's address on a network: pod-seat@rig@location, three parts compared byte-exact, or with the network's id as a fourth part
 *  (group 1), only to leave that network; or pod-seat@rig alone, for an agent whose computer the network doesn't know yet. The ONE
 *  roster rule, kept with the page's address helpers (web/places/agents/address.mjs): this module, core.mjs and the host's request check
 *  all read members by it, so a member one of them lists is never left out by another. The old flat seat (<slug>@n-<network>) isn't one.
 *  Shown as given (each agent's `address`), never parsed: an agent is keyed, and its work matched, by its connection. */
export { NETWORK_ADDRESS };
/** Is this roster address an agent on network `id`: two or three parts, or four whose fourth is `id`. */
export const onNetworkAddress = (v, id) => {
  const m = NETWORK_ADDRESS.exec(typeof v === "string" ? v : "");
  return !!m && (m[1] === undefined || (id != null && m[1] === id));
};
/** A member's join-issued connection: the key that stays the same when its address changes (a rename, a location fix). Opaque: kept
 *  exactly as the hub gave it (today "con" and 26 base32 characters) and never checked against one producer's format, only bounded
 *  (printable, no spaces). null when there's none. */
export const memberConnection = (v) => (typeof v === "string" && /^[!-~]{1,256}$/.test(v) ? v : null);
/** The words beside an agent's name on a row that names it by address alone: the row was recorded before rows carried the agent's
 *  connection, so the address may belong to another agent since. */
export const ADDRESS_ONLY = "matched by address only";
/** A recipient whose connection the row records but the network's list doesn't hold now: its own last known name, never whoever
 *  holds its old address since. */
export const unlistedName = (name) => (name ? `${name} (not on the network's list now)` : "An agent not on the network's list now");
const KNOWN_MAX = 1000;   // connections whose names are remembered for rows sent to them
const KEY = /^[A-Za-z0-9._-]{20,512}$/;
const DNS = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// The executor's fixed caveat texts: the ONLY source of a
// recorded connection state. No caveat means connected or not known; the hub doesn't say which, so it's null.
export const CAVEAT_STATES = Object.freeze({
  "Not connected now: requests wait until its person reconnects it.": "disconnected",
  "Its person is no longer on the team: it won't answer new requests.": "removed",
  "Its person was removed from the team: it won't answer new requests.": "removed",
});
// A person's own Studio, not an agent: the executor's fixed caveat for an app=studio seat. Such a seat
// is left out of the agents and can't be sent to (a member's Studio used to be listed as an agent).
export const STUDIO_CAVEAT = "A person's own Studio: it isn't an agent and doesn't pick up requests.";
// A notice the hub itself made (its stuck sweep: Core queue-stuck-sweep STUCK_SWEEP_FINDING_TAG and recovery-for:<row>). Core gives it the
// ORIGINAL row's source, so on the owner's own request it would read as the owner's message ("You sent").
// It's the hub's, not a participant's: never shown as sent or received.
const hubNotice = (q) => Array.isArray(q?.tags) && q.tags.some((t) => t === "stuck-sweep-finding" || (typeof t === "string" && t.startsWith("recovery-for:")));
// The network's members as rig_team gives them: its node seats, then its hosted members. One entry per session,
// the seat's first, so a member can't be listed twice.
const membersOf = (team) => {
  const out = [], seen = new Set();
  for (const s of [...(Array.isArray(team?.seats) ? team.seats : []), ...(Array.isArray(team?.hostedMembers) ? team.hostedMembers : [])]) {
    if (typeof s?.session !== "string" || seen.has(s.session)) continue;
    seen.add(s.session); out.push(s);
  }
  return out;
};
// A roster entry's participant field as Core gives it (a letter, then up to 31 lowercase letters, digits or hyphens); null when not recorded.
const PARTICIPANT_TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const participantField = (s, field) => typeof s?.participant?.[field] === "string" && PARTICIPANT_TOKEN.test(s.participant[field]) ? s.participant[field] : null;
// The name for a member with no usable label: the hub session minus its account prefix (cus-<id>-), never the session
// or a cus- id, which the page must never see (host leadNetworkOf). Anything still carrying one, or nothing left, is "Unnamed agent".
const fallbackName = (session) => {
  const local = String(session).split("@")[0], rest = local.replace(/^cus-[a-z0-9]+-/i, "");
  return rest && !/cus-|cus_|@/i.test(rest) ? rest : "Unnamed agent";
};
const AGENTS_MAX = 200, REQUESTS_MAX = 100, TEXT_MAX = 4000;
// Answers have a separate read bound from the person's send limit. Preserve paragraphs, expose any shortening,
// and bound the entire list as well as each answer (UTF-16 characters, as with the send limit).
const ANSWER_MAX = 65_536, ANSWERS_MAX = 262_144;
const DETAILS_MAX = 12, DETAIL_CONCURRENCY = 4, DETAIL_TTL = 30_000;
const answerText = (value) => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim() : "";
const shortenAnswer = (value, limit) => {
  let out = value.slice(0, limit);
  // Do not leave half of a Unicode surrogate pair at a hard limit.
  const last = out.charCodeAt(out.length - 1);
  if (out.length < value.length && last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
};
/** One deadline per method: a call never waits longer than this in all, whatever the per-request timeout. */
const METHOD_BUDGET_MS = 20_000;

export const WHY = Object.freeze({
  setup: "This Studio's network connection isn't set up correctly.",
  notAccepted: "This Studio connection isn't accepted any more: it was removed or revoked, or the network was closed.",
  // The network-bound address no longer resolves (the real front's 404 for a closed network), or it was mistyped.
  gone: "This network's address isn't answering: the network may have been closed, or its address changed.",
  wrongNetwork: "This Studio is set up for a different network.",
  unreachable: "The network isn't reachable right now.",
  unknownAgent: "That agent isn't on this network's list now.",
  answer: "The network answered in a way Studio can't read.",
});

/** The binding as the host's server config gives it, checked; a reason when it can't be used (never naming the key). */
export function checkBinding(b, allowHosts = ALLOWED_HOSTS) {
  if (!b || typeof b !== "object") return "no binding";
  let u; try { u = new URL(String(b.endpoint)); } catch { return "endpoint is not a URL"; }
  // An isolated test setup serves its front on loopback (no TLS, its own port): allowed ONLY when the server config says testLoopback: true,
  // and only for 127.0.0.1 or [::1] over http with the same path rules. Every other endpoint is https on an allowed host.
  const loopback = b.testLoopback === true && u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  // A test hub on another machine: its https front, named EXACTLY by the server config's testHost. Only that one host
  // is added; https, no port, the same path rules. Never set on a real host; the module logs a warning when it's set.
  if (b.testHost !== undefined && !(typeof b.testHost === "string" && DNS.test(b.testHost))) return "testHost must be one exact host name";
  const hosts = typeof b.testHost === "string" ? [...allowHosts, b.testHost] : allowHosts;
  if (u.username || u.password || u.search || u.hash || !PATH.test(u.pathname)) return "endpoint is not an allowed network address";
  if (!loopback && (u.protocol !== "https:" || !hosts.includes(u.hostname) || u.port)) return "endpoint is not an allowed network address";
  if (typeof b.keyFile !== "string" || !b.keyFile.startsWith("/")) return "keyFile must be an absolute path";
  if (typeof b.expectNetwork !== "string" || !RIG.test(b.expectNetwork)) return "expectNetwork must name the network's rig";
  // This participant's own seat, left out of the list: required, so it is never guessed from the hub's answer shape.
  if (!(typeof b.seat === "string" && SEAT.test(b.seat) && b.seat.endsWith(`@${b.expectNetwork}`))) return "seat must be this participant's seat on that network";
  return null;
}

/** Core's closure reason on a list row (e.g. handed_off_to), a lower-case token; null when absent. The target stays hidden (the hub's rule). */
const reasonOf = (q) => (typeof q?.closureReason === "string" && /^[a-z_]{1,40}$/.test(q.closureReason) ? q.closureReason : null);
/** The participant key from a 0600 file this process's user owns; null when it can't be trusted. */
export function readKey(file, { uid = typeof process.getuid === "function" ? process.getuid() : null } = {}) {
  let fd = null;
  try {
    // Opened without following a link, then checked on the open file itself: no swap between the check and the read.
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o077) !== 0 || (uid != null && st.uid !== uid) || st.size > 1024) return null;
    const lines = fs.readFileSync(fd, "utf8").split("\n").filter((l) => l !== "");
    return lines.length === 1 && KEY.test(lines[0].trim()) ? lines[0].trim() : null;
  } catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** An opaque, stable, URL-safe id for a hub value: HMAC with the participant key, so it names no seat, customer or handle. */
const opaque = (key, kind, value) => crypto.createHmac("sha256", key).update(`openrig studio network ${kind} v1:${value}`).digest("base64url").slice(0, 22);
const text = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
/** A member's name: the roster's label, else its fallback. A kernel member is named as the Core network module names one (kernelNetName,
 *  names.mjs): a real label without whose it is, else "<Name> · <its machine>" or its location, and this Studio's own (own) by its kernel
 *  name alone. Studio shows a kernel agent's name whole, so it's built here, never parsed later (#5330). */
const memberName = (/** @type {any} */ s, /** @type {string} */ session, own = false) => {
  const l = text(s?.label, 200);
  return (kernelNameOf(session) ? kernelNetName({ ...s, session }, l, own) : null) || l || fallbackName(session);
};
// A recorded time, passed only when it parses; anything else is null ("Not known"), never a guess.
const iso = (v) => (typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null);
// A row's summary: the first non-empty candidate, cut at SUMMARY_MAX without splitting a surrogate pair, and summaryTruncated: true only
// when something was really cut (a cut summary used to read 'one printe' with no mark). null when no candidate has text.
const SUMMARY_MAX = 200, SUMMARY_KEEP = 2_000;   // KEEP: what the detail cache holds, so a cut is still known after a cache hit
const summaryOf = (...candidates) => {
  for (const v of candidates) {
    const full = text(v, SUMMARY_KEEP); if (!full) continue;
    const cut = shortenAnswer(full, SUMMARY_MAX);
    return cut.length < full.length ? { summary: cut, summaryTruncated: true } : { summary: cut };
  }
  return null;
};

export default function createNetwork(cfg, deps = {}) {
  const b = deps.binding ?? cfg?.network?.binding ?? null;
  // A member address this network's roster can hold: the one roster rule (NETWORK_ADDRESS), as core.mjs reads it. A flat seat (a
  // Studio, another network's seat) isn't an agent here.
  const onThisNetwork = (v) => onNetworkAddress(v, b?.expectNetwork ?? null);
  // This workspace's OWN seats on the network (its network bindings' hub seats, which the host reads from the box daemon's
  // GET /api/network/bindings): left out of the network list and not addressable through it, because Studio shows them as local
  // agents. Given by the host per call, so a new or dropped binding takes effect without a restart. Only seats on this network count.
  const seatSet = (/** @type {unknown} */ v) => new Set((Array.isArray(v) ? v : []).filter(onThisNetwork));
  const ownSeats = () => {
    let v; try { v = typeof deps.ownSeats === "function" ? deps.ownSeats() : deps.ownSeats; } catch { v = null; }
    return seatSet(v);
  };
  // The same bindings' connections (the host's ownConnections: Core's connectionId, what a binding's work is matched by). The hub may list
  // this workspace's seat under an address the binding doesn't hold (its location named since, an older address form): its connection
  // still says it's this workspace's own, so it's never listed twice.
  const connectionSet = (/** @type {unknown} */ v) => new Set((Array.isArray(v) ? v : []).map((x) => memberConnection(x)).filter(Boolean));
  const ownConnections = () => {
    let v; try { v = typeof deps.ownConnections === "function" ? deps.ownConnections() : deps.ownConnections; } catch { v = null; }
    return connectionSet(v);
  };
  /** A listed member is this workspace's own: by its address, or by its connection. */
  const ownMember = (own, conns, session, connection) => own.has(session) || (!!memberConnection(connection) && conns.has(memberConnection(connection)));
  // A member's opaque id: from its connection when the hub gives one, so the same agent keeps its id (and its conversation) across a
  // rename; from its address otherwise. Its address is what the page shows (`address`).
  const memberId = (key, s) => {
    const connection = memberConnection(s?.connection);
    return connection ? opaque(key, "connection", connection) : opaque(key, "seat", s.session);
  };
  const fetchImpl = deps.fetchImpl ?? fetch, timeoutMs = deps.timeoutMs ?? 15_000, budgetMs = deps.budgetMs ?? METHOD_BUDGET_MS;
  const keyOf = () => readKey(b.keyFile, deps);
  const log = deps.log ?? ((line) => console.error(line));
  const bad = checkBinding(b, deps.allowHosts ?? ALLOWED_HOSTS);
  if (bad) log(`studio-ui network: binding refused (${bad})`);
  else if (b.testLoopback === true) log("studio-ui network: TEST loopback endpoint (testLoopback: true); never set this on a real host");
  else if (typeof b.testHost === "string") log(`studio-ui network: TEST hub host ${b.testHost} (testHost); never set this on a real host`);
  const detailCache = new Map(); let detailKey = null;
  let seats = new Map(), seatsAt = 0;   // opaque id -> { session, connection }, from the last rig_team
  let published = new Map(), publishedAt = 0, publishedKey = "";   // opaque id -> { session, connection }, from the last rig_team
  let names = new Map(), namesKey = "";   // seat session -> its listed name, from the last rig_team (for titles; never sent to the page)
  // connection -> the name it was last listed with, from every rig_team read (bounded, this participant's only): a row sent to an agent
  // that has left the list since keeps that agent's own name, never the name of whoever holds its old address now.
  const knownNames = new Map(); let knownKey = "";
  const remember = (key, list) => {
    const k = crypto.createHash("sha256").update(key).digest("hex");
    if (k !== knownKey) { knownNames.clear(); knownKey = k; }
    const own = ownSeats(), conns = ownConnections();
    for (const s of list) {
      const connection = memberConnection(s?.connection), session = onThisNetwork(s?.session) ? s.session : null;
      if (!connection || !session) continue;
      knownNames.delete(connection); knownNames.set(connection, memberName(s, session, ownMember(own, conns, session, s.connection)));
    }
    while (knownNames.size > KNOWN_MAX) knownNames.delete(knownNames.keys().next().value);
  };
  const knownName = (key, connection) => (crypto.createHash("sha256").update(key).digest("hex") === knownKey ? knownNames.get(connection) ?? null : null);

  // One MCP call: initialize, then the tool. Answers {data} | {refused: 'not_accepted'|'unreachable'|'answer'|<tool code>, ...}.
  async function tool(key, name, args, until) {
    let session = null, next = 1;
    const post = async (body, notify = false) => {
      const left = Math.min(timeoutMs, until - Date.now());
      if (left <= 0) return { refused: "unreachable" };
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), left);
      try {
        const res = await fetchImpl(b.endpoint, { method: "POST", signal: ctl.signal, redirect: "error", headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`,
          "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) }, body: JSON.stringify(body) });
        if (res.status === 401 || res.status === 403) return { refused: "not_accepted" };
        if (res.status === 404 || res.status === 410) return { refused: "gone" };   // never "unreachable": it isn't a passing fault
        if (notify) return res.status < 300 ? { ok: true } : { refused: "unreachable" };
        if (res.status !== 200) return { refused: "unreachable" };
        session = res.headers.get("mcp-session-id") ?? session;
        const raw = await res.text();
        let msg = null;
        if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
          for (const line of raw.split("\n")) {
            if (!line.startsWith("data:")) continue;
            try { const m = JSON.parse(line.slice(5)); if (m && m.id === body.id) msg = m; } catch { /* another event */ }
          }
        } else { try { msg = JSON.parse(raw); } catch { msg = null; } }
        return msg && typeof msg === "object" ? { msg } : { refused: "answer" };
      } catch { return { refused: "unreachable" }; } finally { clearTimeout(t); }
    };
    const init = await post({ jsonrpc: "2.0", id: next++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {},
      clientInfo: { name: "openrig-studio-network", version: "1" } } });
    if (init.refused) return init;
    if (init.msg.error) return { refused: "answer" };
    const ack = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, true);
    if (ack.refused) return ack;
    const out = await post({ jsonrpc: "2.0", id: next++, method: "tools/call", params: { name, arguments: args } });
    if (out.refused) return out;
    if (out.msg.error) return { refused: "answer" };
    const r = out.msg.result ?? {};
    let data = r.structuredContent;
    if (data === undefined) { try { data = JSON.parse(r.content?.find((c) => c.type === "text")?.text ?? "null"); } catch { data = null; } }
    // The hub's error result: structuredContent {ok: false, code, message, ...extra} (cli/mcp-server.ts:41); a fair-use refusal adds retryAfterSeconds.
    if (r.isError) return { refused: typeof r.structuredContent?.code === "string" && /^[a-z0-9_]{1,40}$/.test(r.structuredContent.code) ? r.structuredContent.code : "refused", detail: r.structuredContent ?? null };
    return { data };
  }

  const words = (r) => WHY[{ not_accepted: "notAccepted", gone: "gone", unreachable: "unreachable", answer: "answer" }[r.refused]] ?? "The network refused this.";

  async function team(key, until) {
    // Named, so the hub answers for exactly that network or refuses it (the hub scopes the read to that rig, else out_of_scope).
    const r = await tool(key, "rig_team", { rigId: b.expectNetwork }, until);
    if (r.refused === "out_of_scope" || r.refused === "scoped_rig_unresolved") return { why: WHY.wrongNetwork };
    if (r.refused) return { why: words(r) };
    const d = r.data ?? {};
    if (!d.rig || d.rig.name !== b.expectNetwork) return { why: WHY.wrongNetwork };
    return { team: d };
  }

  return {
    // Join only addresses already recorded by Core to this module's current public IDs. No hub read and no raw session leaves here.
    matchSeats(addresses) {
      if (bad) return { known: false, ids: [], why: WHY.setup };
      const key = keyOf();
      if (!key || !publishedAt || Date.now() - publishedAt >= 60_000 || crypto.createHash("sha256").update(key).digest("hex") !== publishedKey)
        return { known: false, ids: [], why: "Network agent relationships couldn't be read right now." };
      const wanted = new Set((Array.isArray(addresses) ? addresses : []).filter(onThisNetwork));
      const own = ownSeats(), conns = ownConnections();
      return { known: true, ids: [...published].filter(([, m]) => wanted.has(m.session) && m.session !== b.seat && !ownMember(own, conns, m.session, m.connection)).map(([id]) => id) };
    },
    // The current id of the agent holding a connection a Core row records (network-requester-connection / network-peer-connection), from
    // the last network read, or null: that agent wherever its address is now, never whoever holds the row's address since.
    idFor(connection) {
      const c = memberConnection(connection), key = c && !bad ? keyOf() : null;
      if (!key || !publishedAt || Date.now() - publishedAt >= 60_000 || crypto.createHash("sha256").update(key).digest("hex") !== publishedKey) return null;
      const own = ownSeats(), conns = ownConnections(), hit = [...published].find(([, m]) => m.connection === c && m.session !== b.seat && !ownMember(own, conns, m.session, m.connection));
      return hit ? hit[0] : null;
    },
    // The address of the agent holding a connection a Core row records, from the last network read, or null: where that agent is now,
    // never whoever holds the row's address since. What a page shows beside the agent's name.
    addressFor(connection) {
      const c = memberConnection(connection), key = c && !bad ? keyOf() : null;
      if (!key || !publishedAt || Date.now() - publishedAt >= 60_000 || crypto.createHash("sha256").update(key).digest("hex") !== publishedKey) return null;
      const own = ownSeats(), conns = ownConnections(), hit = [...published].find(([, m]) => m.connection === c && m.session !== b.seat && !ownMember(own, conns, m.session, m.connection));
      return hit ? hit[1].session : null;
    },
    // The listed name for a hub seat a Core row names ('From <seat> via network hub: ...'), from the last network read, or null. The page
    // gets the name only; a later read that learns it names it then (never frozen as unknown). With the row's connection: that agent's own
    // name, wherever its address is now (its last known one when it has left the list), never the name of whoever holds the address since.
    nameFor(session, connection) {
      if (bad) return null;
      const c = memberConnection(connection);
      if (!c && (typeof session !== "string" || !onThisNetwork(session))) return null;
      const key = keyOf();
      if (!key) return null;
      if (c) return knownName(key, c);
      if (crypto.createHash("sha256").update(key).digest("hex") !== namesKey) return null;
      return names.get(session) ?? null;
    },
    // A request's own snapshot of this workspace's seats (scope: the bindings it read, as core.mjs takes it) wins over the shared getters,
    // which another request may refresh while this one waits on the hub.
    async agents(/** @type {{ ownSeats?: unknown, ownConnections?: unknown } | null} */ scope = null) {
      if (bad) return { agents: [], why: WHY.setup };
      const key = keyOf(); if (!key) return { agents: [], why: WHY.setup };
      const t = await team(key, Date.now() + budgetMs); if (t.why) return { agents: [], why: t.why };
      const list = membersOf(t.team);
      const own = scope ? seatSet(scope.ownSeats) : ownSeats(), conns = scope ? connectionSet(scope.ownConnections) : ownConnections();
      // ownNames (About 'On a network: <network>, as <listed name>'): each folded own seat's listed name, the
      // same text an agent's name would be. Names only, keyed by the hubSeats the host passed in, so nothing new reaches it. Its own pass
      // over the whole roster, so the AGENTS_MAX cut below never drops one.
      const ownNames = {}, ownConnectionNames = {}, listedNames = new Map();
      let ownDefault = /** @type {{ seat: string, connection: string | null } | null} */ (null);
      for (const s of list) {
        const session = onThisNetwork(s?.session) ? s.session : null;
        if (session && !listedNames.has(session)) listedNames.set(session, memberName(s, session, ownMember(own, conns, session, s.connection)));
      }
      names = listedNames; namesKey = crypto.createHash("sha256").update(key).digest("hex"); remember(key, list);
      for (const s of list) {
        const session = onThisNetwork(s?.session) ? s.session : null;
        if (session && ownMember(own, conns, session, s.connection) && !Object.hasOwn(ownNames, session)) {
          ownNames[session] = memberName(s, session, true);
          // This Studio's own seat that's the network's default Advisor (as core.mjs names it): its local row is marked.
          if (s.defaultAdvisor === true && !ownDefault) ownDefault = { seat: session, connection: memberConnection(s.connection) || null };
          // By its binding's connection too, for a seat listed under an address its binding doesn't hold (About finds it by either).
          const c = memberConnection(s.connection); if (c && conns.has(c)) ownConnectionNames[c] = ownNames[session];
        }
      }
      // The list once per own-seat view: the answer by this request's snapshot, and what's published for later lookups (matchSeats, idFor,
      // addressFor) by the shared values as they stand now the hub has answered, as before. One request's snapshot never decides the
      // mappings another request reads.
      const listFor = (/** @type {Set<string>} */ ownSet, /** @type {Set<string>} */ connSet) => {
        const next = new Map(), agents = [];
        for (const s of list) {
          const session = onThisNetwork(s?.session) ? s.session : null;
          if (!session) continue;
          if (session === b.seat) continue;   // this participant's own seat
          if (ownMember(ownSet, connSet, session, s.connection)) continue;   // this workspace's own agent (its binding, by address or connection): Studio shows it as local
          if (s.caveat === STUDIO_CAVEAT) continue;   // another person's Studio: not an agent
          if (agents.length >= AGENTS_MAX) return { next, agents, bounded: true };
          const id = memberId(key, s); next.set(id, { session, connection: memberConnection(s.connection) });
          const checked = s.presence?.checkIn?.lastCheckInAt;
          agents.push({ id, address: session, ...((m) => (m && !/@/.test(m) ? { place: m } : {}))(text(s?.runsOn?.machine, 80)), name: memberName(s, session), app: participantField(s, "app"), owner: null,
            // The network's default Advisor, as core.mjs carries it (rig_team's defaultAdvisor: true only).
            ...(s.defaultAdvisor === true ? { defaultAdvisor: true } : {}),
            checkedInAt: typeof checked === "string" && !Number.isNaN(Date.parse(checked)) ? checked : null,
            connection: CAVEAT_STATES[s.caveat] ?? null,
            // The roster's own words for the seat, verbatim: never parsed into an app, owner or pickup mode.
            label: text(s.label, 200) || null,
            capabilities: Array.isArray(s.capabilities) ? s.capabilities.filter((c) => typeof c === "string").slice(0, 8).map((c) => text(c, 300)).filter(Boolean) : [],
            useWhen: text(s.useWhen, 300) || null,
            caveat: text(s.caveat, 300) || null,
            // The seat's last MCP call on the hub (presence, not pickup); null when the hub shows none.
            lastCallAt: iso(s.presence?.lastCallAt) });
        }
        return { next, agents, bounded: false };
      };
      const answer = listFor(own, conns), shared = scope ? listFor(ownSeats(), ownConnections()) : answer;
      seats = shared.next; seatsAt = Date.now();
      published = new Map(shared.next); publishedAt = seatsAt; publishedKey = crypto.createHash("sha256").update(key).digest("hex");
      // Core's hostedMembersNote (a roster it couldn't read): the list may be missing hosted members, so say so.
      const incomplete = typeof t.team.hostedMembersNote === "string" && t.team.hostedMembersNote ? { membersIncomplete: true } : {};
      return { network: { name: text(t.team.rig.displayName, 120) || null }, agents: answer.agents, ownNames, ownConnectionNames, ...(ownDefault ? { ownDefault } : {}), ...(answer.bounded ? { bounded: true } : {}), ...incomplete };
    },

    async requests(agentId) {
      if (bad) return { requests: [], why: WHY.setup };
      const key = keyOf(); if (!key) return { requests: [], why: WHY.setup };
      const until = Date.now() + budgetMs;
      const seat = await resolve(key, agentId, until); if (seat.why) return { requests: [], why: seat.why };
      const r = await tool(key, "rig_queue_list", { mine: true, all: true, limit: REQUESTS_MAX }, until);
      if (r.refused) return { requests: [], why: words(r) };
      const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.items) ? r.data.items : Array.isArray(r.data?.qitems) ? r.data.qitems : null;
      if (!rows) return { requests: [], why: WHY.answer };
      // rig_queue_list is compact on the real hub: body is elided. Read only the selected conversation's newest visible
      // paired items, with one shared method deadline, bounded parallelism and a short bounded cache. No other-party detail is read.
      // The other side is this agent by the connection the row records (so the conversation keeps its rows across a rename, and a later
      // holder of its old address never gets them), by its address only when the row records none (it's from before rows carried
      // connections), which the row then says (addressOnly) when this agent has a connection to match by. This participant's own side is
      // its own flat seat, which doesn't change.
      const peer = (session, connection) => { const c = memberConnection(connection); return c ? c === seat.connection : session === seat.session; };
      const direction = (q) => q?.sourceSession === b.seat && peer(q.destinationSession, q.destinationConnection) ? "sent"
        : q?.destinationSession === b.seat && peer(q.sourceSession, q.sourceConnection) ? "received" : null;
      const byAddress = (q) => !!seat.connection && !memberConnection(direction(q) === "sent" ? q.destinationConnection : q.sourceConnection);
      const paired = rows.slice(0, REQUESTS_MAX).filter((q) => direction(q) && typeof q.qitemId === "string" && !hubNotice(q))
        .sort((a, c) => (Date.parse(c.tsUpdated ?? c.tsCreated) || 0) - (Date.parse(a.tsUpdated ?? a.tsCreated) || 0));
      const selected = paired.slice(0, DETAILS_MAX);
      const details = await readDetails(key, selected, until, (item) => !!direction(item));
      // Every paired exchange stays in the conversation (≤ REQUESTS_MAX, as before): only the newest DETAILS_MAX are
      // READ. An older row whose list entry already carries a body uses it (no read). The rest say textNotLoaded: never attempted,
      // so the page doesn't show them as a failed read (textUnavailable = a read was tried and failed).
      const hydrate = new Set(selected.map((q) => q.qitemId));
      for (const q of paired) if (!details.has(q.qitemId) && !hydrate.has(q.qitemId) && typeof q.body === "string") {
        const body = answerText(q.body); details.set(q.qitemId, { body: shortenAnswer(body, ANSWER_MAX), bodyLength: body.length, summary: text(q.summary, SUMMARY_KEEP) });
      }
      const out = []; let answerBudget = ANSWERS_MAX, messageBudget = ANSWERS_MAX;
      for (const q of paired) {
        const dir = direction(q), detail = details.get(q.qitemId);
        const fullText = detail ? answerText(detail.body) : "", textLength = detail?.bodyLength ?? fullText.length;
        const message = shortenAnswer(fullText, Math.min(ANSWER_MAX, messageBudget)); messageBudget -= message.length;
        // The list carries the resolution: no per-item show, new identity or broader read.
        const fullAnswer = answerText(q.resolution);
        const answer = shortenAnswer(fullAnswer, Math.min(ANSWER_MAX, answerBudget));
        answerBudget -= answer.length;
        // q.displayText last: the hub's compact display text, so an older unread row isn't blank; no extra show call.
        out.push({ id: opaque(key, "item", q.qitemId), ...(summaryOf(detail?.summary, q.summary, fullText.split("\n")[0], q.displayText) ?? { summary: "" }),
          ...(detail ? { text: message, textLength, textTruncated: message.length < textLength } : details.tried.has(q.qitemId) ? { textUnavailable: true } : { textNotLoaded: true }),
          state: text(q.state, 40), direction: dir, at: typeof q.tsCreated === "string" ? q.tsCreated : null, claimedAt: iso(q.claimedAt), closureReason: reasonOf(q),
          ...(byAddress(q) ? { addressOnly: true } : {}),
          ...(fullAnswer ? { answer, answerLength: fullAnswer.length, answerTruncated: answer.length < fullAnswer.length } : {}) });
      }
      // 'bounded' means only that the hub LIST was cut (it answered a full REQUESTS_MAX page, so there may be more). Older rows
      // that weren't read already say so one by one (textNotLoaded); they aren't missing from the conversation.
      return { requests: out, ...(rows.length >= REQUESTS_MAX ? { bounded: true } : {}) };
    },

    // Work's 'Sent to network agents': every request this participant sent to an agent on
    // this network, newest sent first. ONE rig_team (for names and ids), ONE rig_queue_list, and detail reads for the 12 newest only (below);
    // no bodies are returned. A recipient no longer listed keeps its row, with
    // agentId null and its session's name. Own seats and people's Studios are left out, as in agents(). agentApp is agents()'s app value,
    // null while the hub gives none.
    async sent() {
      if (bad) return { sent: [], why: WHY.setup };
      const key = keyOf(); if (!key) return { sent: [], why: WHY.setup };
      const until = Date.now() + budgetMs;
      const t = await team(key, until); if (t.why) return { sent: [], why: t.why };
      // Recipients by connection (a renamed agent keeps its row's name and id) and, for a row that records none, by address.
      const own = ownSeats(), conns = ownConnections(), listed = new Map(), listedConnections = new Map(), studios = new Set(), studioConnections = new Set();
      const members = membersOf(t.team); remember(key, members);
      for (const s of members) {
        const session = onThisNetwork(s?.session) ? s.session : null;
        if (!session) continue;
        const connection = memberConnection(s.connection);
        if (s.caveat === STUDIO_CAVEAT) { studios.add(session); if (connection) studioConnections.add(connection); continue; }
        const who = { agentId: memberId(key, s), agentAddress: session, agentName: memberName(s, session, ownMember(own, conns, session, s.connection)), agentApp: participantField(s, "app"), connection };
        listed.set(session, who); if (connection) listedConnections.set(connection, who);
      }
      // A row that records its recipient's connection is that agent's: listed, or not on the list now (its last known name, no link). It
      // never falls back to whoever holds the row's address since. Only a row with no connection is matched by its address, and when that
      // finds an agent the network keys by connection, its name says it was matched by address only.
      // This workspace's own seat, found by either lookup (its connection is the binding's): the row keeps its name but gets no link,
      // since resolve() refuses that id and the link would open on "This network agent isn't available here."
      const linked = (who, shown) => ownMember(own, conns, who.agentAddress, who.connection)
        ? { agentId: null, agentName: shown.agentName, agentApp: null, ...(shown.addressOnly ? { addressOnly: true } : {}) } : shown;
      const recipientOf = (q) => {
        const c = memberConnection(q.destinationConnection);
        if (c) { const who = listedConnections.get(c); return who ? linked(who, { ...who }) : { agentId: null, agentName: unlistedName(knownName(key, c)), agentApp: null }; }
        const who = listed.get(q.destinationSession);
        if (!who) return null;
        return linked(who, who.connection ? { ...who, agentName: `${who.agentName} (${ADDRESS_ONLY})`, addressOnly: true } : { ...who });
      };
      const r = await tool(key, "rig_queue_list", { mine: true, all: true, limit: REQUESTS_MAX }, until);
      if (r.refused) return { sent: [], why: words(r) };
      const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.items) ? r.data.items : Array.isArray(r.data?.qitems) ? r.data.qitems : null;
      if (!rows) return { sent: [], why: WHY.answer };
      // A row to an agent: at an address the roster rule takes, or at an old flat seat from before the address change that records the
      // agent's connection, which is what it's matched by (its recipient by connection, below).
      const mine = rows.slice(0, REQUESTS_MAX).filter((q) => q?.sourceSession === b.seat && typeof q.qitemId === "string" && !hubNotice(q)
        && (onThisNetwork(q.destinationSession) || (!!memberConnection(q.destinationConnection) && typeof q.destinationSession === "string" && q.destinationSession.includes("@")))
        // A request to one of this workspace's own seats at the address its binding holds is left out, as in agents(). One sent to the seat
        // under an address the binding doesn't hold stays: it's listed without a link (linked(), above).
        && q.destinationSession !== b.seat && !own.has(q.destinationSession)
        && !(memberConnection(q.destinationConnection) ? studioConnections.has(q.destinationConnection) : studios.has(q.destinationSession)))
        .sort((a, c) => (Date.parse(c.tsCreated) || 0) - (Date.parse(a.tsCreated) || 0));
      // The 12 newest sent rows get a summary from the same bounded detail read requests() uses (one
      // shared deadline, DETAIL_CONCURRENCY, the shared cache, the id/session checks, only items this seat sent). A summary the list
      // already carries is used as is. The rest: summary null and textNotLoaded (never attempted); a read that failed: textUnavailable.
      const selected = mine.slice(0, DETAILS_MAX);
      const details = await readDetails(key, selected.filter((q) => !text(q.summary, 200)), until, (item) => item.sourceSession === b.seat);
      let answerBudget = ANSWERS_MAX;
      const sent = mine.map((q) => {
        const { connection: _c, ...who } = recipientOf(q) ?? { agentId: null, agentName: fallbackName(q.destinationSession), agentApp: null };
        const fullAnswer = answerText(q.resolution), answer = shortenAnswer(fullAnswer, Math.min(ANSWER_MAX, answerBudget));
        answerBudget -= answer.length;
        const detail = details.get(q.qitemId);
        // q.displayText last: the hub's compact display text, so an older unread sent row isn't blank; no extra read.
        const s = summaryOf(q.summary, detail?.summary, detail ? answerText(detail.body).split("\n")[0] : "", q.displayText);
        return { id: opaque(key, "item", q.qitemId), ...who, summary: s?.summary ?? null, ...(s?.summaryTruncated ? { summaryTruncated: true } : {}),
          ...(s || detail ? {} : details.tried.has(q.qitemId) ? { textUnavailable: true } : { textNotLoaded: true }),
          state: text(q.state, 40) || null, at: iso(q.tsCreated), claimedAt: iso(q.claimedAt), closureReason: reasonOf(q),
          ...(fullAnswer ? { answer, answerLength: fullAnswer.length, answerTruncated: answer.length < fullAnswer.length } : {}) };
      });
      return { sent, ...(rows.length >= REQUESTS_MAX ? { bounded: true } : {}) };
    },

    // The one send: to the agent an opaque id names (its page's composer).
    async send(agentId, { text: body, about } = {}) {
      if (bad) return { ok: false, why: WHY.setup };
      const key = keyOf(); if (!key) return { ok: false, why: WHY.setup };
      const request = String(body ?? "").trim(); if (!request) return { ok: false, why: "Write the request first." };
      if (request.length > TEXT_MAX) return { ok: false, why: `Keep the request under ${TEXT_MAX} characters.` };
      const until = Date.now() + budgetMs;
      const seat = await resolve(key, agentId, until); if (seat.why) return { ok: false, why: seat.why };
      const qitemId = `qitem-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${crypto.randomBytes(8).toString("hex")}`;
      // Sent to the agent's connection when the hub gave one: exactly that agent, never whoever holds its address later.
      const args = { destination: seat.connection ?? seat.session, body: about ? `${request}\n\nAbout: ${text(about, 300)}` : request,
        summary: text(request.split("\n")[0], 120), qitemId };
      // Three outcomes, never more than the hub said:
      // - written: the answer names THIS qitemId;
      // - not written: the hub says outcome "not_written" (fair use) and no earlier attempt is in doubt, or a refusal before any write;
      // - unknown: a lost or unreadable answer, the hub's own outcome "unknown", or a fair-use refusal whose earlier attempt is in doubt.
      // An unknown is retried ONCE with the same qitemId (the hub's queue absorbs a repeat of the same id, so it never sends twice).
      const UNKNOWN = { unknown: true, why: "Delivery isn't confirmed. Check the requests before sending again." };
      const outcome = (r) => {
        if (!r.refused) return [r.data?.qitemId, r.data?.item?.qitemId].includes(qitemId) ? "written" : "unknown";
        if (r.refused === "unreachable" || r.refused === "answer" || r.detail?.outcome === "unknown" || r.detail?.earlierAttempt === "unknown") return "unknown";
        return "refused";
      };
      let r = await tool(key, "rig_queue_create", args, until);
      if (outcome(r) === "unknown") r = await tool(key, "rig_queue_create", args, until);
      const o = outcome(r);
      if (o === "written") return { ok: true, id: opaque(key, "item", qitemId) };
      if (o === "unknown") return UNKNOWN;
      if (r.refused === "not_accepted") return { ok: false, why: WHY.notAccepted };
      if (r.refused === "gone") return { ok: false, why: WHY.gone };
      if (r.refused === "fair_use_retry_later" && r.detail?.outcome === "not_written") {
        const after = Number(r.detail?.retryAfterSeconds);
        return { ok: false, why: `The network has reached its fair-use limit for new requests just now${Number.isFinite(after) && after > 0 ? `; try again in ${Math.ceil(after)} seconds` : ""}. Nothing was sent.` };
      }
      return { ok: false, why: "The network didn't accept this request." };
    },
  };

  // Bounded detail reads (shared by requests() and sent()): items whose list entry has a body use it; the rest are read
  // with rig_queue_show, DETAIL_CONCURRENCY at a time under the caller's one deadline. A detail counts only if it names the same item and
  // both sessions, and valid(item) holds (it's this conversation's, or this seat sent it); refusals and mismatches are unreadable, never
  // retried. Cache only bounded display text, never the full detail/provenance/credential-bearing response.
  // details.tried holds the items a read was actually sent for, so one the deadline skipped says textNotLoaded, never textUnavailable
  // (unavailable means a read was tried and failed).
  async function readDetails(key, items, until, valid) {
    const details = new Map(); details.tried = new Set();
    if (detailKey !== key) { detailCache.clear(); detailKey = key; }
    const read = async (q) => {
      if (typeof q.body === "string") { const body = answerText(q.body); details.set(q.qitemId, { body: shortenAnswer(body, ANSWER_MAX), bodyLength: body.length, summary: text(q.summary, SUMMARY_KEEP) }); return; }
      const cacheKey = JSON.stringify([q.qitemId, q.sourceSession, q.destinationSession, q.tsUpdated ?? ""]);
      const cached = detailCache.get(cacheKey);
      if (cached && Date.now() - cached.at < DETAIL_TTL) { details.set(q.qitemId, cached.item); return; }
      if (Date.now() >= until) return;
      details.tried.add(q.qitemId);
      const d = await tool(key, "rig_queue_show", { qitemId: q.qitemId }, until), item = d.data?.item;
      if (d.refused || !item || item.qitemId !== q.qitemId || item.sourceSession !== q.sourceSession || item.destinationSession !== q.destinationSession || !valid(item) || typeof item.body !== "string") return;
      const value = { body: shortenAnswer(answerText(item.body), ANSWER_MAX), bodyLength: answerText(item.body).length,
        summary: text(item.summary, SUMMARY_KEEP) };
      details.set(q.qitemId, value); detailCache.set(cacheKey, { at: Date.now(), item: value });
      while (detailCache.size > REQUESTS_MAX) detailCache.delete(detailCache.keys().next().value);
    };
    for (let i = 0; i < items.length && Date.now() < until; i += DETAIL_CONCURRENCY) await Promise.all(items.slice(i, i + DETAIL_CONCURRENCY).map(read));
    return details;
  }

  // The seat an opaque id names: from the last list when fresh, else a new rig_team (which also re-checks the network).
  async function resolve(key, id, until) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) return { why: WHY.unknownAgent };
    if (!(seats.has(id) && Date.now() - seatsAt < 60_000)) {
      const t = await team(key, until); if (t.why) return { why: t.why };
      const next = new Map(), members = membersOf(t.team); remember(key, members);
      for (const s of members) {
        if (onThisNetwork(s?.session) && s.caveat !== STUDIO_CAVEAT) next.set(memberId(key, s), { session: s.session, connection: memberConnection(s.connection) });
      }
      seats = next; seatsAt = Date.now();
    }
    const m = seats.get(id);
    return m && m.session !== b.seat && !ownMember(ownSeats(), ownConnections(), m.session, m.connection) ? { session: m.session, connection: m.connection } : { why: WHY.unknownAgent };
  }
}
