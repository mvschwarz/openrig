// Needs you reaches the person: when a question waits on this machine's person, they're told by mail without having to open this
// Studio, with one link to the original card. Answering there is the existing path (Core closes the ask and the asking agent carries on).
// Without it, a question waits until someone happens to open this Studio.
//
// v1 tells the network's OWNER (every case we have is an owner's). This machine's person (Core's default, the one its agents park
// questions on) is taken as the owner. The Studio sends ONE request through Core's existing network request route to the network's reserved
// destination `person:owner`; the network mails the owner and closes the request with "Emailed the owner." or
// "Couldn't email the owner just now; …". The body is the card's https link alone; the summary carries the asker and, for one question,
// the person's own question text, never the conversation around it.
//
// Once per card: each card is recorded here (notify.json) when first seen and when its mail was asked for, so a restart, a retry or the
// next pass never mails again. A question is left SETTLE_MS first, so one the person answers while they're here is never mailed. Several
// new at once are one mail ("Your team has N questions for you", linking Needs you). A mail that couldn't go is asked again RETRY_MS later,
// at most MAX_ATTEMPTS times, and the card says so meanwhile. Later and Withdrawn cards are never mailed (the person has seen them).
import crypto from "node:crypto";
import { storeFor } from "./lib/context.mjs";
import { studioAddresses } from "../studio-reach.mjs";
import { startupOf } from "./machines.mjs";

// On by default: the network takes `person:owner` and writes the mail from the asker= / count= fields. A Studio can turn it off
// with needsNotify: false in its config.
export const NOTIFY_ON = true;
export const NOTIFY_EVERY_MS = 120_000, NOTIFY_FIRST_MS = 30_000, SETTLE_MS = 5 * 60_000, RETRY_MS = 60 * 60_000, MAX_ATTEMPTS = 3;
const CARDS_MAX = 500, CHECKS_MAX = 20;   // Core reads per pass for mails not yet settled
export const LOST_MS = 10 * 60_000;   // a request Core still hasn't written after this never will
const ID = /^qitem-[A-Za-z0-9-]{8,80}$/, PERSON = /^([A-Za-z0-9][\w.-]{0,120})@external$/;
/** What the network needs to write the mail, as fields, never a sentence it would parse.
 *  One question: "asker=<name, up to 60>", then on the next line the person's own Needs-you question (its summary, never the conversation
 *  around it), which the mail quotes cut at 120. "asker=" when the asker is unknown; no second line
 *  when there's no question text. Several: "count=<n>" (n >= 2), then each distinct asker's name on its own line, in the order they asked, at
 *  most 10, and no questions. The network writes the mail's words. The network module keeps these lines. */
/** A card's Needs you reference from Core's attention item (its row's own ref: tag), when it has one. */
const refField = (/** @type {any} */ x) => (typeof x?.ref === "string" && /^[A-Z]{2,4}-\d{4,}$/.test(x.ref) ? { ref: x.ref } : {});
/** One card's link: it opens that card, and names its reference so the mail can show it (the network reads ?ref= beside ?open=). */
export const cardLink = (/** @type {string} */ base, /** @type {{ id: string, ref?: string }} */ o) =>
  `${base}/needs?open=${encodeURIComponent(o.id)}${o.ref ? `&ref=${encodeURIComponent(o.ref)}` : ""}`;

export function ownerNoticeSummary(/** @type {{ askers?: unknown[], count?: number, question?: unknown, items?: { asker: unknown, question?: unknown, prompt?: boolean, since?: unknown }[] }} */ { askers = [], count = 1, question = "", items } = {}) {
  const clean = (/** @type {unknown} */ v, /** @type {number} */ max = 60) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
  // items (one per waiting card, a question or a seat at a terminal prompt) is the full form; askers/question remain for the old callers.
  const all = Array.isArray(items) ? items : askers.map((a, i) => ({ asker: a, question: !i && count < 2 ? question : "" }));
  const n = Array.isArray(items) ? items.length : count;
  if (!(Number.isInteger(n) && n >= 2)) {
    const one = all[0] ?? { asker: "" };
    if (one.prompt) { const at = typeof one.since === "string" && Number.isFinite(Date.parse(one.since)) ? new Date(one.since).toISOString() : ""; return `asker=${clean(one.asker)}\nkind=prompt${at ? `\nsince=${at}` : ""}`; }
    const q = clean(one.question, 300); return `asker=${clean(one.asker)}${q ? `\n${q}` : ""}`;
  }
  if (!Array.isArray(items)) return [`count=${n}`, ...[...new Set(all.map((x) => clean(x.asker)).filter(Boolean))].slice(0, 10)].join("\n");
  // Several (the hub's shape): one line per waiting item, "<name>", "<name>\t<question>" or "<name>\tprompt", at most 10.
  const lines = all.map((x) => { const nm = clean(x.asker); if (!nm) return ""; if (x.prompt) return `${nm}\tprompt`; const q = clean(x.question, 120); return q ? `${nm}\t${q}` : nm; }).filter(Boolean);
  return [`count=${n}`, ...[...new Set(lines)].slice(0, 10)].join("\n");
}

/** This machine's seats waiting at a prompt in their terminal, from Core's own records (its arbitrated activity, needs-input), never a
 *  sign-in hold (that's the sign-in card's): a seat stuck at a terminal prompt is waiting on the person. Each is
 *  { id: "prompt:<session>", asker: <its name>, prompt: true, since }. A read that fails is null: nothing is guessed either way.
 *  @param {(p: string) => Promise<any>} get */
const PROMPT_HOOKS = new Set(["PermissionPromptConfirmed", "PermissionRequest"]), NOT_PROMPT = new Set(["PermissionPromptCleared", "UserPromptSubmit"]);
export async function promptsOf(get) {
  const ps = await get("/api/ps").catch(() => null);
  if (ps?.status !== 200 || !Array.isArray(ps.body)) return null;
  const rigIds = [...new Set(ps.body.map((e) => (e && typeof e.rigId === "string" ? e.rigId : null)).filter(Boolean))].slice(0, 20);
  const out = [];
  for (const id of rigIds) {
    const r = await get(`/api/rigs/${encodeURIComponent(id)}/nodes`).catch(() => null);
    if (r?.status !== 200 || !Array.isArray(r.body)) return null;
    for (const n of r.body) {
      const session = typeof n?.canonicalSessionName === "string" ? n.canonicalSessionName : typeof n?.sessionName === "string" ? n.sessionName : "";
      if (!session || n?.activityState?.display !== "needs-input" || startupOf(n)) continue;
      // When it stopped, only from a field that says so. Core's lastSwap is an OCCUPANT swap ({ generation, at }, usually null), not the
      // prompt's start: a plain ISO string there is still used, anything else isn't. With none, the mail's time is when this
      // Studio first saw the seat at its prompt (the card's own record, within one pass).
      // Core's own record of the stop: agentActivity's needs-input sample, its eventAt the moment the prompt came up
      // (rawEvent PermissionPromptConfirmed, by the runtime hook). It stays the stop's time after the sample ages (stale_runtime_hook, by time
      // only), never across a generation mismatch (another occupant).
      const aa = n.agentActivity, at = typeof aa?.eventAt === "string" && Number.isFinite(Date.parse(aa.eventAt)) ? aa.eventAt : null;
      // Core's own prompt-hook rule: a confirmed prompt, a permission request, or a Notification whose
      // rawSubtype is permission_prompt or elicitation_dialog start one; a cleared prompt or a submitted user prompt never does.
      // A Notification counts by its rawSubtype (on a stale record the reason is always stale_runtime_hook), as Core's own rule does.
      const raw = String(aa?.rawEvent ?? ""), promptHook = PROMPT_HOOKS.has(raw) || (raw === "Notification" && ["permission_prompt", "elicitation_dialog"].includes(aa?.rawSubtype));
      const fromHook = at && !NOT_PROMPT.has(raw) && (aa.state === "needs_input" || (aa.stale === true && aa.reason === "stale_runtime_hook" && promptHook));
      const since = fromHook ? at : typeof n.activityState?.lastSwap === "string" && Number.isFinite(Date.parse(n.activityState.lastSwap)) ? n.activityState.lastSwap : null;
      // The occupant (2c): a restart that puts a new occupant at a prompt is a new stop, whatever the times say.
      const gen = [aa?.generation, n.activityState?.lastSwap?.generation].find((g) => (typeof g === "string" && g) || Number.isFinite(g));
      out.push({ id: `prompt:${session}`, asker: session.split("@")[0], prompt: true, since, ...(gen !== undefined ? { gen: String(gen) } : {}) });
    }
  }
  return out;
}
// The network's two answers, by their fixed openings.
export const EMAILED = /^Emailed the owner\./, COULDNT = /^Couldn't email the owner just now;/;

/** This Studio's own https address for the link, or null (no link, no mail). Never an origin Core marks public (`publicOrigins`: Tailscale
 *  Funnel's open-internet addresses, which are never reported to openrig.ai), never loopback. The addresses this Studio reports first (its
 *  tailnet https, in studioAddresses' order), then any other https origin it serves (a door's own address), in config order.
 *  @param {any} cfg */
export function linkBase(cfg) {
  const origins = Array.isArray(cfg?.origins) ? cfg.origins : [], pub = Array.isArray(cfg?.publicOrigins) ? cfg.publicOrigins : [];
  const open = new Set(pub.map((o) => { try { return new URL(String(o)).origin; } catch { return String(o); } }));
  const reported = studioAddresses(origins, pub).map((a) => a.url).filter((u) => u.startsWith("https://"));
  for (const o of [...reported, ...origins]) {
    let u; try { u = new URL(String(o)); } catch { continue; }
    if (u.protocol === "https:" && !open.has(u.origin) && !/^(?:localhost|127\.|\[::1\])/.test(u.hostname)) return u.origin;
  }
  return null;
}
const stamp = (/** @type {number} */ t) => new Date(t).toISOString().replace(/[-:T]/g, "").slice(0, 14);
/** The request id for one mail: the same cards, attempt and second give the same id, so a retry of THIS send (within the pass) is Core's
 *  "already sent", never a second mail. Across passes the card's record (sent) is what prevents a repeat. */
export const requestIdOf = (/** @type {string} */ person, /** @type {string[]} */ ids, /** @type {number} */ attempt, /** @type {number} */ t) =>
  `qitem-${stamp(t)}-${crypto.createHash("sha256").update(`openrig studio needs notify v1\n${person}\n${[...ids].sort().join(",")}\n${attempt}`).digest("hex").slice(0, 16)}`;
const nameOf = (/** @type {unknown} */ asker) => (typeof asker === "string" && asker ? asker.split("@")[0] : "");

/**
 * One pass. deps: { cfg, get(path) -> {status, body} (Core), net (the network module: notifyOwner), now(), store }.
 * Returns what it did, for tests and the log: { skipped } or { person, sent: [ids], checked }.
 */
export async function notifyPass({ cfg, get, net, now = Date.now, store = storeFor(cfg), prompts = null }) {
  if (typeof net?.notifyOwner !== "function") return { skipped: "no network" };
  const base = linkBase(cfg); if (!base) return { skipped: "no https address" };
  if (!store?.writable) return { skipped: "no records" };
  // This machine's person: who Core's queue acts for by default (the person its agents park questions on).
  const who = await get("/api/attention?kind=action").catch(() => null);
  const m = PERSON.exec(String(who?.body?.perspective?.actingAs?.person ?? ""));
  if (!m) return { skipped: "no person" };
  const person = m[1];
  const a = await get(`/api/attention?${new URLSearchParams({ view: person, kind: "action" })}`).catch(() => null);
  if (a?.status !== 200 || !Array.isArray(a.body?.items)) return { skipped: "unread" };
  const open = a.body.items.filter((/** @type {any} */ x) => x?.kind === "action" && typeof x.id === "string" && x.id.startsWith("queue:") && ID.test(x.id.slice(6)))
    .map((/** @type {any} */ x) => ({ id: x.id.slice(6), asker: x.asker, question: typeof x.summary === "string" ? x.summary : "", ...refField(x) }));
  // Seats at a terminal prompt wait on the same person (Core acts for them). A failed read adds none, and leaves their records as they were.
  const atPrompt = typeof prompts === "function" ? await Promise.resolve(prompts()).catch(() => null) : [];
  const promptIds = new Set((atPrompt ?? []).map((p) => p.id));
  for (const p of atPrompt ?? []) open.push({ id: p.id, asker: p.asker, question: "", prompt: true, since: p.since, gen: p.gen });
  const att = store.read("attention"), layers = att.ok ? att.data?.byPerson?.[person] ?? {} : null;
  if (!layers) return { skipped: "unread" };   // Later and Withdrawn can't be told apart: mail nothing rather than a set-aside card
  const t = now(), iso = new Date(t).toISOString();
  const rec = store.read("notify"); if (!rec.ok) return { skipped: "unread" };
  const cards = { ...(rec.data.cards ?? {}) };
  // A prompt card is one STOP, named by Core's since (activityState.lastSwap): the same since is the same stop, however the reads flicker
  // (one noisy read between passes must never mail the same stop twice); a new since is a new stop, a new card. With no
  // since known, the record goes only after two clear reads in a row.
  // A NEW stop needs both a new since AND a read in between that found the seat not at a prompt (c.away): Core may record a held prompt
  // again with a later time while it's still the same prompt (a Codex seat's pane re-verified), and one noisy
  // read alone must not re-mail either. The record keeps the first since it had, which is the time the mail names.
  if (atPrompt) for (const p of atPrompt) {
    const c = cards[p.id];
    // A new occupant (2c) is a new stop; so is a new since after the seat was away for two reads in a row (2e: a Codex clear-then-
    // reconfirm, or one noisy read, never re-mails the same prompt).
    if (c && ((p.gen && c.gen && p.gen !== c.gen) || ((c.awayReads ?? 0) >= 2 && p.since && c.since && p.since !== c.since))) cards[p.id] = { person, seen: iso, ...(p.since ? { since: p.since } : {}), ...(p.gen ? { gen: p.gen } : {}) };
    else if (c) { const { away, awayReads, ...rest } = c; cards[p.id] = { ...rest, clears: 0, ...(p.since && !c.since ? { since: p.since } : {}), ...(p.gen && !c.gen ? { gen: p.gen } : {}) }; }
  }
  // A mail this Studio's own write gate refused (a summary over its old 120 cap: "Core refused it (403 …)") was never the
  // network's answer: such a card gets one fresh try, once, then the usual rule.
  for (const [id, c] of Object.entries(cards)) if (c?.outcome?.state === "couldnt" && !c.gateRetried && /^Core refused it \(403\b/.test(String(c.outcome.why ?? "")))
    cards[id] = { person: c.person, seen: c.seen, gateRetried: true, ...(c.since ? { since: c.since } : {}) };
  for (const o of open) cards[o.id] ??= { person, seen: iso, ...(o.prompt && o.since ? { since: o.since } : {}), ...(o.prompt && o.gen ? { gen: o.gen } : {}) };
  const goneNow = /** @type {string[]} */ ([]);
  if (atPrompt) for (const [id, c] of Object.entries(cards)) {
    if (!id.startsWith("prompt:") || promptIds.has(id)) continue;
    if (c?.since) { cards[id] = { ...c, awayReads: (c.awayReads ?? 0) + 1 }; continue; }   // with a since, kept, counting reads away from the prompt
    const clears = (c?.clears ?? 0) + 1;
    if (clears >= 2) { delete cards[id]; goneNow.push(id); } else cards[id] = { ...c, clears };
  }
  // What became of the mails already asked for: the request's local row, closed by the hub's answer.
  // A request Core never wrote (an unknown answer that didn't land, or a crash after the record but before the send): once it's had
  // LOST_MS to appear, it counts as one that couldn't go, so the card is asked again later, never "sending" forever.
  let checked = 0;
  const rows = new Map();   // one read per request, shared by the cards a mail covered
  for (const [id, c] of Object.entries(cards)) {
    if (!c?.sent || c.outcome?.final) continue;
    if (!rows.has(c.sent.req)) {
      if (checked >= CHECKS_MAX) continue;
      const r = await get(`/api/queue/${encodeURIComponent(c.sent.req)}`).catch(() => null); checked++;
      rows.set(c.sent.req, r?.status === 200 && r.body?.qitemId === c.sent.req ? r.body : r?.status === 404 ? "missing" : null);
    }
    const row = rows.get(c.sent.req);
    if (row === "missing" && t - Date.parse(c.sent.at) >= LOST_MS) { cards[id] = { ...c, outcome: { state: "couldnt", at: iso, why: "never reached Core", final: (c.sent.attempt ?? 1) >= MAX_ATTEMPTS } }; continue; }
    if (!row || row === "missing") continue;
    const said = typeof row.resolution === "string" ? row.resolution : "";
    if (row.state === "done" && EMAILED.test(said)) cards[id] = { ...c, outcome: { state: "emailed", at: row.tsUpdated ?? iso, final: true } };
    else if (["done", "canceled", "failed", "denied"].includes(row.state) || COULDNT.test(said)) cards[id] = { ...c, outcome: { state: "couldnt", at: row.tsUpdated ?? iso, final: (c.sent.attempt ?? 1) >= MAX_ATTEMPTS } };
  }
  const openIds = new Set(open.map((o) => o.id));
  const due = open.filter((o) => {
    const c = cards[o.id];
    if (["later", "withdrawn"].includes(layers[o.id]?.layer)) return false;
    if (!c.sent) return t - Date.parse(c.seen) >= SETTLE_MS;
    return c.outcome?.state === "couldnt" && !c.outcome.final && t - Date.parse(c.sent.at) >= RETRY_MS;
  });
  let sent = [], refused = "";
  if (due.length) {
    const ids = due.map((o) => o.id), attemptOf = (/** @type {string} */ id) => (cards[id].sent?.attempt ?? 0) + 1;
    const req = requestIdOf(person, ids, Math.max(...ids.map(attemptOf)), t);
    const summary = ownerNoticeSummary({ items: due.map((o) => ({ asker: o.prompt ? o.asker : nameOf(o.asker), question: o.question, prompt: !!o.prompt, since: o.prompt ? cards[o.id]?.since || o.since || cards[o.id]?.seen : undefined })) });
    // One question opens its card; a prompt (a Studio card, not a queue item) and several open Needs you, where "Answer in its terminal →" is.
    const link = due.length === 1 && !due[0].prompt ? cardLink(base, due[0]) : `${base}/needs`;
    // Recorded BEFORE Core is asked: a crash between the two leaves the card "asked for"; the outcome check above finds Core's row, or,
    // past LOST_MS with none, counts it as couldn't and asks again later.
    for (const id of ids) cards[id] = { ...cards[id], sent: { req, at: iso, attempt: attemptOf(id) }, outcome: null };   // each card's own count
    const w = await store.update("notify", (d) => ({ data: { ...d, cards: trim({ ...(d.cards ?? {}), ...pick(cards, ids) }) }, result: null }));
    if (w?.ok === false) return { skipped: "unwritable" };
    const r = await net.notifyOwner({ requestId: req, summary, link }).catch(() => ({ unknown: true }));
    if (r && r.ok === false && !r.unknown) for (const id of ids) cards[id] = { ...cards[id], outcome: { state: "couldnt", at: iso, why: String(r.why ?? "").slice(0, 200), final: cards[id].sent.attempt >= MAX_ATTEMPTS } };
    if (r && r.ok === false && !r.unknown) refused = String(r.why ?? "refused").slice(0, 200);
    sent = ids;
  }
  // A question for ANOTHER admitted person (Core addresses it to <their id>@external: Needs you's "Waiting on <name>") is mailed to THAT
  // person, not the owner: the hub's person:<name>, matched on the team's person seat by the name Core's people list shows. A name the hub
  // can't match, or matches twice, is refused with nothing written; those cards then go to the owner (person:owner) under a fresh request id.
  // Each person's cards are one mail of their own; the rules above (settle, Later and Withdrawn, once per card, retries) are the same.
  const named = /** @type {{ person: string, sent: string[], to: string, refused?: string }[]} */ ([]);
  for (const h of await othersOf(get, person)) {
    const ra = await get(`/api/attention?${new URLSearchParams({ view: h.id, kind: "action" })}`).catch(() => null);
    if (ra?.status !== 200 || !Array.isArray(ra.body?.items)) continue;
    const theirLayers = att.data?.byPerson?.[h.id] ?? {};
    const theirs = ra.body.items.filter((/** @type {any} */ x) => x?.kind === "action" && typeof x.id === "string" && x.id.startsWith("queue:") && ID.test(x.id.slice(6))
      && !openIds.has(x.id.slice(6))).map((/** @type {any} */ x) => ({ id: x.id.slice(6), asker: x.asker, question: typeof x.summary === "string" ? x.summary : "", ...refField(x) }));
    for (const o of theirs) { cards[o.id] ??= { person: h.id, seen: iso }; openIds.add(o.id); }
    const theirDue = theirs.filter((o) => {
      const c = cards[o.id];
      if (["later", "withdrawn"].includes(theirLayers[o.id]?.layer)) return false;
      if (!c.sent) return t - Date.parse(c.seen) >= SETTLE_MS;
      return c.outcome?.state === "couldnt" && !c.outcome.final && t - Date.parse(c.sent.at) >= RETRY_MS;
    });
    if (!theirDue.length) continue;
    const ids = theirDue.map((o) => o.id), attemptOf = (/** @type {string} */ id) => (cards[id].sent?.attempt ?? 0) + 1, attempt = Math.max(...ids.map(attemptOf));
    const summary = ownerNoticeSummary({ items: theirDue.map((o) => ({ asker: nameOf(o.asker), question: o.question })) });
    const link = theirDue.length === 1 ? cardLink(base, theirDue[0]) : `${base}/needs`;
    const ask = async (/** @type {string} */ req, /** @type {string} */ to) => {
      for (const id of ids) cards[id] = { ...cards[id], sent: { req, at: iso, attempt: attemptOf(id), ...(to ? { to } : {}) }, outcome: null };
      const w = await store.update("notify", (d) => ({ data: { ...d, cards: trim({ ...(d.cards ?? {}), ...pick(cards, ids) }) }, result: null }));
      if (w?.ok === false) return null;
      return net.notifyOwner({ requestId: req, summary, link, ...(to ? { to } : {}) }).catch(() => ({ unknown: true }));
    };
    let to = h.name, r = await ask(requestIdOf(h.id, ids, attempt, t), to);   // no name: straight to the owner
    if (r === null) return { skipped: "unwritable" };
    // The hub has no such person, or two: nothing was written, so the owner is told instead (a fresh id: never the refused request's).
    if (to && r && r.ok === false && (r.code === "destination_not_found" || r.code === "destination_ambiguous")) {
      to = ""; r = await ask(requestIdOf(`${h.id} owner`, ids, attempt, t), "");
      if (r === null) return { skipped: "unwritable" };
    }
    if (r && r.ok === false && !r.unknown) for (const id of ids) cards[id] = { ...cards[id], outcome: { state: "couldnt", at: iso, why: String(r.why ?? "").slice(0, 200), final: cards[id].sent.attempt >= MAX_ATTEMPTS } };
    named.push({ person: h.id, sent: ids, to: to || "owner", ...(r && r.ok === false && !r.unknown ? { refused: String(r.why ?? "refused").slice(0, 200) } : {}) });
  }
  // Closed cards keep their record (a stale link still shows the outcome), newest CARDS_MAX.
  await store.update("notify", (d) => {
    const merged = { ...(d.cards ?? {}), ...cards };
    for (const id of goneNow) delete merged[id];
    return { data: { ...d, cards: trim(merged, openIds) }, result: null };
  });
  return { person, sent, checked, open: openIds.size, ...(refused ? { refused } : {}), ...(named.length ? { named } : {}) };
}
/** The other people Core lists (its people: `rig gateway human add`), each { id, name }, never this machine's own person. A failed read is
 *  none: nobody else is mailed, nothing is guessed. @param {(p: string) => Promise<any>} get @param {string} person */
export async function othersOf(get, person) {
  const g = await get("/api/gateway/connections").catch(() => null);
  if (g?.status !== 200 || !Array.isArray(g.body?.humans)) return [];
  return g.body.humans.filter((/** @type {any} */ h) => typeof h?.entityId === "string" && /^[A-Za-z0-9][\w.-]{0,120}$/.test(h.entityId) && h.entityId !== person)
    // A person with no name Core knows is still mailed, through the owner (to: none). So is one whose name is the hub's reserved word
    // "owner" (person:owner is the owner notice, not a person called Owner): said explicitly, never by accident.
    .map((/** @type {any} */ h) => {
      const name = String(h.displayName ?? h.name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120);
      return { id: h.entityId, name: /^owner$/i.test(name) ? "" : name };
    }).slice(0, 20);
}
const pick = (/** @type {Record<string, any>} */ o, /** @type {string[]} */ ks) => Object.fromEntries(ks.map((k) => [k, o[k]]));
/** The newest CARDS_MAX records, every open card's first (an open card dropped would be seen again as new, and mailed again). */
const trim = (/** @type {Record<string, any>} */ cards, /** @type {Set<string>} */ open = new Set()) => Object.fromEntries(Object.entries(cards)
  .sort((x, y) => Number(open.has(y[0])) - Number(open.has(x[0])) || String(y[1]?.seen ?? "").localeCompare(String(x[1]?.seen ?? ""))).slice(0, CARDS_MAX));

/** What each card shows about its mail, from this Studio's record (one read): Map id -> { state: "sending" | "emailed" | "couldnt", at }. */
export function mailsOf(cfg, person) {
  const r = storeFor(cfg).read("notify"), out = new Map();
  if (!r.ok || !person) return out;
  for (const [id, c] of Object.entries(r.data.cards ?? {})) if (c?.sent && c.person === person) out.set(id, c.outcome ? { state: c.outcome.state, at: c.outcome.at } : { state: "sending", at: c.sent.at });
  return out;
}

/** Start the passes once the host is up: the first after NOTIFY_FIRST_MS, then every NOTIFY_EVERY_MS, one at a time. Returns stop(). */
export function startNotify(deps, { every = NOTIFY_EVERY_MS, first = NOTIFY_FIRST_MS, log = (/** @type {string} */ l) => console.error(l), on = NOTIFY_ON } = {}) {
  if (!on) return () => {};
  let busy = false, stopped = false, timer = null;
  const tick = async () => {
    if (busy || stopped) return; busy = true;
    try { const r = await notifyPass(deps); if (r?.sent?.length) log(r.refused ? `studio-ui: the owner email wasn't sent: ${r.refused}` : `studio-ui: asked the network to email the owner about ${r.sent.length} question${r.sent.length === 1 ? "" : "s"}`); }
    catch (e) { log(`studio-ui: the Needs you mail pass failed (${e?.message ?? e})`); }
    finally { busy = false; }
  };
  const start = setTimeout(() => { tick(); timer = setInterval(tick, every); timer.unref?.(); }, first); start.unref?.();
  return () => { stopped = true; clearTimeout(start); if (timer) clearInterval(timer); };
}
