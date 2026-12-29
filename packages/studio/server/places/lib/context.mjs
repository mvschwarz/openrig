// What the Home, Needs you and Work place servers share: the person, the agents, the Studio store, references and workstreams.
// The host calls each place server after its own guards with
// { path, viewer, daemon, json, readBody, cfg }; daemon(p) is a GET with the bearer added server-side and
// daemon.post(p, body) is the one write (/api/mission-control/action). Both return { status, body }.
import path from "node:path";
import { createStore } from "./store.mjs";
import { classify, toItem, referenceOf, itemKey, addressIdentity } from "./items.mjs";
import { heldWords } from "../../../web/kit/agent-state.mjs";
import { streamsOf, factsOf } from "./workstreams.mjs";
import { readStreams } from "./press-streams.mjs";

const stores = new Map();   // data folder → store (one writer lease per folder per process)
export function storeFor(cfg) {
  const dir = cfg?.dataDir ?? (cfg?.studioDir ? path.join(cfg.studioDir, "data", "studio-ui") : null);
  const key = dir ?? "";
  if (!stores.has(key)) stores.set(key, createStore(dir));
  return stores.get(key);
}
/** Tests only. */
export function _closeStores() { for (const s of stores.values()) s.close(); stores.clear(); }

// The daemon's agents (member@rig), cached briefly per daemon. null when they can't be read (assignees then read as unknown, never agents).
const agentCache = new Map();
export async function agentsOf(daemon, cfg, now = Date.now()) {
  const key = cfg?.daemon ?? "", hit = agentCache.get(key);
  // A good read is kept 30 s; a failed one 10 s, so a broken daemon isn't re-read across every rig on every request.
  if (hit && now - hit.at < (hit.set ? 30_000 : 10_000)) return hit.set;
  // A cold read is /api/rigs plus one /nodes read per rig, and it was waited on in series before any
  // page answered. Who is an agent changes rarely, so a good set up to 10 min old answers at once while ONE read refreshes it behind.
  if (hit?.set && now - hit.at < 600_000) {
    if (!agentInflight.has(key) && !(hit.failedAt && now - hit.failedAt < 10_000)) readAgents(daemon, key, now).catch(() => {});   // a failure waits 10 s
    return hit.set;
  }
  return readAgents(daemon, key, now);
}
const agentInflight = new Map();
/** The daemon's agent seats (member@rig of a node whose runtime isn't a terminal), from the same cached read as agentsOf; null when they
 *  can't be read. Work shipped counts finished work owned by these. */
export async function agentSeatsOf(daemon, cfg, now = Date.now()) {
  const set = await agentsOf(daemon, cfg, now);
  return set ? agentCache.get(cfg?.daemon ?? "")?.seats ?? null : null;
}
function readAgents(daemon, key, now) {
  if (agentInflight.has(key)) return agentInflight.get(key);
  const p = (async () => {
    // A failure keeps a good set (marked, so the next refresh waits 10 s); with none, it's remembered for 10 s as before.
    const fail = () => { const old = agentCache.get(key); agentCache.set(key, old?.set ? { ...old, failedAt: now } : { set: null, at: now }); return old?.set ?? null; };
    const rigs = await daemon("/api/rigs");
    if (rigs.status !== 200 || !Array.isArray(rigs.body)) return fail();
    const ids = rigs.body.slice(0, 200).filter((r) => r && typeof r.id === "string").map((r) => r.id), set = new Set(), cwd = new Map(), seats = new Set();
    let next = 0, bad = false;
    await Promise.all(Array.from({ length: Math.min(8, ids.length) }, async () => {   // eight at a time, never one by one
      while (!bad && next < ids.length) {
        const n = await daemon(`/api/rigs/${encodeURIComponent(ids[next++])}/nodes`);
        if (n.status !== 200 || !Array.isArray(n.body)) { bad = true; return; }
        for (const x of n.body) if (x && typeof x.canonicalSessionName === "string") {
          set.add(x.canonicalSessionName);
          // The agent seats: every node but a terminal (a person's or operator's shell), for Work shipped.
          if (typeof x.runtime === "string" && x.runtime && x.runtime !== "terminal") seats.add(x.canonicalSessionName);
          // Each seat's launch folder, from the same read (What it knows looks there for managed restore maps).
          if (typeof x.cwd === "string" && x.cwd.startsWith("/")) cwd.set(x.canonicalSessionName, x.cwd);
        }
      }
    }));
    if (bad) return fail();
    agentCache.set(key, { set, at: now, cwd, seats });
    return set;
  })().finally(() => agentInflight.delete(key));
  agentInflight.set(key, p);
  return p;
}
export function _resetAgents() { agentCache.clear(); agentInflight.clear(); }
/** Every seat's launch folder, from the same cached read (no read of its own): where a change's repository may be checked out. */
export async function seatCwdsOf(daemon, cfg) {
  await agentsOf(daemon, cfg).catch(() => null);
  return [...new Set(agentCache.get(cfg?.daemon ?? "")?.cwd?.values() ?? [])];
}
/** A seat's launch folder (Core's node cwd), from the shared, cached agents read: no read of its own. null when unknown. */
export async function seatCwdOf(daemon, cfg, session) {
  await agentsOf(daemon, cfg).catch(() => null);
  return agentCache.get(cfg?.daemon ?? "")?.cwd?.get(session) ?? null;
}

/** The person this request views as: the pick, else the host's configured person, else the one human Core lists, else null. Null is
 * a view nobody chose (the team's), never a refusal: everyone who reaches this Studio reads and acts. */
export const personOf = (viewer) => (!!viewer && typeof viewer.entityId === "string" && /^[A-Za-z0-9][\w.-]{0,120}$/.test(viewer.entityId) ? { entityId: viewer.entityId, name: viewer.name ?? null, ...(viewer.unattributed === true ? { unattributed: true } : {}) } : null);
/** The queue address of the person a view is for: <entityId>@external, or Core's terminal person (human@host) on a machine with no one
 *  registered (host.mjs: unregistered), where the team's asks go there (every read and check keys on this). */
export const personAddress = (/** @type {any} */ person) => (person?.unattributed ? "human@host" : person?.entityId ? `${person.entityId}@external` : null);

/**
 * Everything a request needs to turn rows into items. Reads the store's three records once per request; an unreadable record is
 * reported (`missing`) and its values are drawn as unknown.
 */
export async function requestContext({ viewer, daemon, cfg, netName = null, netId = null, netAddress = null }) {
  const person = personOf(viewer);
  const agents = await agentsOf(daemon, cfg);
  const store = storeFor(cfg);
  // The workstreams: this Studio's own, or the ones that came with a paired machine's Press (press-streams.mjs).
  const att = store.read("attention"), ws = readStreams(cfg, store), refs = store.read("references");
  const missing = [att, ws, refs].filter((r) => !r.ok).map((r) => r.why);
  const streams = ws.ok ? (Array.isArray(ws.data.streams) ? ws.data.streams : []).filter((s) => s && typeof s.id === "string") : [];
  const byStream = new Map(streams.map((s) => [s.id, s]));
  const mine = person && att.ok ? att.data.byPerson?.[person.entityId] ?? {} : {};
  const daemonId = typeof cfg?.daemonId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(cfg.daemonId) ? cfg.daemonId : null;
  // door: the request didn't come by this computer's local route, so the unattributed terminal person (Core's human@host) isn't the
  // viewer. The host marks a local request actorLocal and sets actorSession to the configured customer there, so a verified actor alone
  // doesn't make it so. A host that doesn't send actorLocal (older) counts only a verified or admitted person on the request.
  const door = !!viewer && (viewer.actorLocal === false || (viewer.actorLocal !== true && !!(viewer.actorEntityId || viewer.admittedEmail)));
  const who = { person, agents, personAddresses: [], people: Array.isArray(viewer?.people) ? viewer.people : [], door, netName: typeof netName === "function" ? netName : null, netId: typeof netId === "function" ? netId : null,
    netAddress: typeof netAddress === "function" ? netAddress : null };
  // Later lasts until the person brings it back, or until the Core item changes after it was set aside (then it needs a fresh look).
  // The VIEWED person's own record: Later and Withdrawn are each person's view of the team's items.
  const layerOf = (/** @type {string} */ id, /** @type {string | null | undefined} */ hostId, /** @type {string | null | undefined} */ tsUpdated) => {
    const r = att.ok ? mine[itemKey(id, hostId)] : null;   // another machine's row carries its hostId
    if (r?.layer === "withdrawn") return "withdrawn";
    if (r?.layer === "later") return Date.parse(tsUpdated ?? "") > Date.parse(r.at ?? "") ? "current" : "later";   // times, not strings (low 5)
    return "current";
  };
  const asItemAs = (/** @type {any} */ w) => (/** @type {any} */ row) => toItem(row, {
    who: w,
    refs: (id, tags) => referenceOf(id, tags, { daemonId, map: refs.ok ? refs.data : null }),
    layer: (id, row) => layerOf(id, row?.hostId, row?.tsUpdated),
  });
  const asItem = asItemAs(who);
  // A row's workstreams by the one rule (lib/workstreams.mjs): its own workstream:<id> tags first, then each registered workstream that
  // covers it, most specific first (a tag, its slice, mission, service, team, rig). The first is the row's workstream; the rest, alsoIn.
  const placed = (/** @type {any} */ it, /** @type {any} */ row) => { if (it) { const w = streamsOf(factsOf(row), streams); it.workstream = w.workstream; it.alsoIn = w.alsoIn; } return it; };
  // Who is acting (the verified person; with none, the viewed person, as needs.mjs actingAs), never the "Viewing as" pick when one is verified.
  const actor = viewer && "actorEntityId" in viewer ? (viewer.actorEntityId ? `${viewer.actorEntityId}@external` : viewer.actorSession || null) : personAddress(person);
  /** Whether an address is the acting person. @param {unknown} address */
  const actorIs = (address) => typeof address === "string" && !!address && typeof actor === "string" && !!actor
    && (address === actor || (!!addressIdentity(actor) && addressIdentity(actor) === addressIdentity(address)));
  /** A held reply its asker reads: not delivered yet, so they see only the wait, with nothing to press. Everyone
   *  else sees the words and acts, recorded as themselves. A copy; the item itself (a shared read's) is never changed. @param {any} it */
  const hideHeld = (it) => {
    const h = it?.heldReply;
    // A request row's held reply whose asker couldn't be read (that row unreadable, or past the lookups' limit): its asker may be anyone, so
    // only its owner's own card (routed to the viewer: "you", no "For") keeps the words; anyone else gets the wait (CodeRabbit on #5747).
    const unknownAsker = !!h && !h.asker && !!h.for, ownersCard = it?.assignee?.kind === "you" && !it?.for;
    if (!h || !(unknownAsker ? !ownersCard : !!h.asker && actorIs(h.asker))) return it;
    const owner = typeof it.assignee?.name === "string" && it.assignee.name ? it.assignee.name : typeof it.for?.name === "string" && it.for.name ? it.for.name : "its owner";
    return { ...it, body: heldWords.wait(owner, String(h.agent ?? "")), heldWait: true, readOnly: true,
      ...(it.ask ? { ask: { ...it.ask, questions: null, detail: null, proposal: null } } : {}) };
  };
  const rawItem = (/** @type {any} */ row) => placed(asItem(row), row);
  // This request's own reads hide a held reply from its asker (Work, History, a single item); the team's shared read (as) never does.
  const item = (/** @type {any} */ row) => hideHeld(rawItem(row));
  // The team's items, each read as the person it's for: "you" on a card is that person, as their own Needs you reads it. Kept per person
  // for this request. @type {Map<string, { who: any, item: (row: any) => any }>}
  const asPeople = new Map();
  // A card with no person of its own is read as nobody's (never as whoever's request read it: the team's list is shared).
  const as = (/** @type {any} */ p) => {
    if (p?.entityId && p.entityId === person?.entityId && !!p.unattributed === !!person?.unattributed) return { who, item: rawItem };
    const k = p?.entityId ? `${p.unattributed ? "~" : ""}${p.entityId}` : "\u0000nobody";
    if (!asPeople.has(k)) { const w = { ...who, person: p?.entityId ? p : null }, mk = asItemAs(w); asPeople.set(k, { who: w, item: (/** @type {any} */ row) => placed(mk(row), row) }); }
    return /** @type {{ who: any, item: (row: any) => any }} */ (asPeople.get(k));
  };
  const stream = (id) => (id ? byStream.get(id) ?? { id, name: id, code: null, coordinator: null, registered: false } : null);
  return {
    person, agents, store, daemonId, who, item, rawItem, as, layerOf, stream, streams, mine, actor, actorIs, hideHeld,
    layersKnown: att.ok, referencesKnown: refs.ok, workstreamsKnown: ws.ok, missing,
    // Everyone admitted acts; the view (the pick) is never needed to write. Who acted is the person the host resolved, or the admitted
    // email beside the item's own person (needs.mjs writerFor); it never comes from the page.
    canWrite: store.writable,
    readOnlyWhy: store.writable ? null : store.why,
  };
}

/**
 * The host's call shape: daemon is { get, post } and json is (code, obj). The place code uses daemon(p) with
 * daemon.post, and json(res, code, obj). Both shapes are accepted here (tests pass the second).
 */
export function normalize(x) {
  const d = x.daemon;
  const daemon = typeof d === "function" ? d : Object.assign((p) => d.get(p), { post: typeof d?.post === "function" ? (p, b) => d.post(p, b) : undefined });
  const json = x.json.length >= 3 ? x.json : (_res, code, obj) => { x.json(code, obj); return true; };
  return { ...x, daemon, json };
}

export { classify };
