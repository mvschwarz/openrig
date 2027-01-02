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
import { noteMirrored } from "./lib/mirrored.mjs";
import { kernelMember } from "../../web/places/agents/kernel-team.mjs";

// On by default: the network takes `person:owner` and writes the mail from the asker= / count= fields. A Studio can turn it off
// with needsNotify: false in its config.
export const NOTIFY_ON = true;
export const NOTIFY_EVERY_MS = 120_000, NOTIFY_FIRST_MS = 30_000, SETTLE_MS = 5 * 60_000, RETRY_MS = 60 * 60_000, MAX_ATTEMPTS = 3;
/** A queue row that is no longer open (a card answered or closed here). */
const CLOSED_STATES = new Set(["done", "failed", "canceled", "cancelled"]);
/** A person's address as Core classifies it (session-name.ts isHumanSeatSessionRef): a bare human seat (human@host, human-<name>@kernel)
 *  or <x>@external. A registered alias in another shape isn't known here; Core's own refusal of its relay is then said, as any refusal is. */
const PERSON_ADDRESS = /^human(?:-[A-Za-z0-9._-]+)?@(?:kernel|host)$|^[A-Za-z0-9._:-]+@external$/;
/** Whether Core's relayed-answer route can take an answer for this card (queue-repository.ts writeRelayedAnswer): "yes"; "later" while
 *  it's only not open right now (not pending, or parked), so it's looked at again; or "never" for an ask whose answer can't come back:
 *  not addressed to this machine's person (their @external address or a bare human seat), from a person, host pairing, a permission
 *  request, a prompt alert, an update or a delegated decision.
 *  @param {any} row @param {string} person @returns {"yes" | "later" | "never"} */
export const relayable = (row, person) => {
  if (!row) return "later";
  const to = String(row.destinationSession ?? ""), from = String(row.sourceSession ?? "");
  if (!(to === `${person}@external` || /^human(?:-[A-Za-z0-9._-]+)?@(?:kernel|host)$/.test(to)) || !from || PERSON_ADDRESS.test(from) || from === "host-pair@kernel"
    || row.humanIntent === "update" || row.delegatedDecision
    || (Array.isArray(row.tags) && row.tags.some((t) => t === "runner-permission" || t === "wake-prompt-refusal"))) return "never";
  return row.state === "pending" && !row.blockedOn ? "yes" : "later";
};
const CARDS_MAX = 500, CHECKS_MAX = 20;   // Core reads per pass for mails not yet settled
export const LOST_MS = 10 * 60_000;   // a request Core still hasn't written after this never will
const ID = /^qitem-[A-Za-z0-9-]{8,80}$/, PERSON = /^([A-Za-z0-9][\w.-]{0,120})@external$/;
/** What the network needs to write the mail, as fields, never a sentence it would parse.
 *  One question: "asker=<name, up to 60>", then on the next line the person's own Needs-you question (its summary, never the conversation
 *  around it), which the mail quotes cut at 120. "asker=" when the asker is unknown; no second line
 *  when there's no question text. Several: "count=<n>" (n >= 2), then each distinct asker's name on its own line, in the order they asked, at
 *  most 10, and no questions. The network writes the mail's words. The network module keeps these lines. */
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
// The interruption budget held this notice for the daily email. It is final, without claiming that mail was sent.
export const HELD = /^The owner has had today's notices,/;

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
// A kernel seat by its name as people meet it ("Advisor", never "advisor-lead": the network's copy once read "advisor-lead asks:"),
// any other agent by its seat.
const nameOf = (/** @type {unknown} */ asker) => {
  if (typeof asker !== "string" || !asker) return "";
  const [seat, rig] = asker.split("@"), k = kernelMember(rig, seat.replace("-", "."));
  return k ? k.name : seat;
};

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
    .map((/** @type {any} */ x) => ({ id: x.id.slice(6), asker: x.asker, question: typeof x.summary === "string" ? x.summary : "" }));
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
    else if (row.state === "done" && HELD.test(said)) cards[id] = { ...c, outcome: { state: "held", at: row.tsUpdated ?? iso, final: true } };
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
    const link = due.length === 1 && !due[0].prompt ? `${base}/needs?open=${encodeURIComponent(due[0].id)}` : `${base}/needs`;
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
      && !openIds.has(x.id.slice(6))).map((/** @type {any} */ x) => ({ id: x.id.slice(6), asker: x.asker, question: typeof x.summary === "string" ? x.summary : "" }));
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
    const link = theirDue.length === 1 ? `${base}/needs?open=${encodeURIComponent(theirDue[0].id)}` : `${base}/needs`;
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
// ---- The box's questions on the network's Needs you ----
// A question an agent here asks this machine's person (a box Needs-you card) is also filed to the network, so it waits in the network's
// Needs you on the web and the phone. Two ways to file it, by what this machine's Core takes:
// - "ask" (Core's askPerson with mirrorOf, in a newer Core): Studio names the card and nothing else. Core makes the copy from the card itself (its
//   summary, its questions as the network's buttons, and who asks), and only for an open ordinary ask to a person. When the
//   copy is answered on the network, Core records that answer on the card itself, as whoever the network says answered (the person here
//   whose registered id the network names; else the binding's seat, with the network's name beside it), then closes the copy. Studio never relays
//   it. Once the card closes HERE instead, Studio asks Core to close the network copy from its own record (answeredElsewhere: answered
//   here, or withdrawn), so the network's Needs you never keeps a question that's settled.
// - "seat" (an older Core): a plain request to the owner's person seat, its text carrying the asker, the question and its numbered choices;
//   one answer back, which Studio records on the card as the owner's (Core's relayed answer, channel "network-request"; a Core with
//   askPerson marks its own network answers with its `network` record), so a card with several
//   questions stays here; a copy can't be closed from here.
// Once per card (records in "mirror"); MIRROR_SETTLE_MS first, so a question answered here at once never goes. Later and Withdrawn cards
// stay here.
export const MIRROR_SETTLE_MS = 60_000, MIRROR_RETRY_MS = 30 * 60_000, MIRROR_MAX_ATTEMPTS = 3, RELAY_MAX_TRIES = 3;
/** How long a close the network didn't answer (out of reach, no answer) keeps being tried, every MIRROR_RETRY_MS after the first few: a hub
 *  outage longer than a few passes never leaves the network's copy open for good (a copy once stayed open after 3 quick tries). */
export const CLOSE_GIVE_UP_MS = 24 * 60 * 60_000;
/** The request id for one card's network copy: the card and the attempt alone (and the card's own time), so a re-send after lost records is
 *  Core's "already sent", never a second copy. */
export const mirrorIdOf = (/** @type {string} */ card, /** @type {number} */ attempt) => {
  const h = crypto.createHash("sha256").update(`openrig studio needs mirror v1\n${card}\n${attempt}`).digest("hex");
  const at = /^qitem-(\d{14})-/.exec(card)?.[1] ?? String(parseInt(h.slice(16, 28), 16)).padStart(14, "0").slice(-14);
  return `qitem-${at}-${h.slice(0, 16)}`;
};
/** Core's human questions on a row (an array, or its JSON text), each { id, question, options: [{ id, label }] }; [] when none. */
export const questionsOf = (/** @type {any} */ row) => {
  let q = row?.humanQuestions; if (typeof q === "string") { try { q = JSON.parse(q); } catch { q = null; } }
  return Array.isArray(q) ? q.filter((x) => x && typeof x.id === "string" && typeof x.question === "string").map((x) => ({ id: x.id, question: x.question,
    options: Array.isArray(x.options) ? x.options.filter((o) => o && typeof o.id === "string" && typeof o.label === "string").map((o) => ({ id: o.id, label: o.label })) : [] })) : [];
};
/** The network copy's text, the "seat" way: who asks, the question (a structured one's own words and choices; a plain one's summary, never
 *  the row's body, which can carry paths and the conversation around it), then where else it can be answered. One question at most. */
export function mirrorBody(/** @type {{ asker: string, summary: string, questions: any[], machine?: string }} */ { asker, summary, questions, machine = "" }) {
  const lines = [`${asker || "An agent"} asks:`, ""], q = questions[0];
  if (q) { lines.push(q.question); if (q.options.length) lines.push(...q.options.map((o, i) => `${i + 1}. ${o.label}`), "Answer with one of these, or in your own words."); }
  else lines.push(summary);
  lines.push("", machine ? `You can also answer it in Needs you on ${machine}.` : "You can also answer it in this computer's Needs you.");
  return lines.join("\n");
}
/** What a copy asked, as a short fingerprint: the card's summary and its questions' words and choices. Kept with the copy when it goes, and
 *  compared before its answer is applied: a pending card can be updated to ask something else under the same id, and an answer given to the
 *  old question must never land on the new one. @param {unknown} summary @param {any[]} questions */
export const subjectOf = (summary, questions) => crypto.createHash("sha256").update(JSON.stringify([String(summary ?? "").trim(),
  (Array.isArray(questions) ? questions : []).map((q) => [String(q?.question ?? ""), (Array.isArray(q?.options) ? q.options : []).map((o) => String(o?.label ?? ""))])])).digest("base64url").slice(0, 16);

/** The person's answer as Core's relayed answer (the "seat" way): the card's one question, and its option when the words are exactly one of
 *  its choices (or its number). @param {string} text @param {any[]} questions */
export function relayOf(text, questions) {
  const words = String(text ?? "").trim(); const q = questions[0];
  if (!q) return { text: words };
  const n = /^\d{1,2}$/.test(words) ? Number(words) : 0;
  // A label that matches exactly wins; only then a number is a position (options "4", "2", "1": "1" is the option labelled 1).
  const hit = q.options.find((o) => o.label.trim().toLowerCase() === words.toLowerCase()) ?? (n ? q.options[n - 1] : undefined);
  return { text: hit ? hit.label : words, questionId: q.id, ...(hit ? { optionId: hit.id } : {}) };
}
/** What a box card already holds for the answer the network sent, as relayOf made it: "same" (that answer is on the card already: a retry),
 *  "other" (a different answer is committed there), or null (nothing committed yet). Core never replaces a committed answer with a relay
 *  (it refuses one to an answered question), so this only says how to settle a refused relay. @param {any} row @param {{ text: string, questionId?: string, optionId?: string }} relay */
export function committedVs(row, relay) {
  if (!row || typeof row !== "object") return null;
  const norm = (/** @type {unknown} */ x) => String(x ?? "").trim().toLowerCase();
  const qid = relay.questionId ?? null, direct = row.humanAnswers && typeof row.humanAnswers === "object" ? row.humanAnswers : {};
  const relays = [...(Array.isArray(row.relayedAnswers?.relays) ? row.relayedAnswers.relays : []), ...(Array.isArray(row.answers) ? row.answers : [])];
  /** @type {{ optionId?: string, text?: string } | null} */ let held = null;
  if (qid && typeof direct[qid] === "string") held = { optionId: direct[qid] };
  else if (qid && typeof direct[qid]?.text === "string") held = { text: direct[qid].text };
  else { const r = relays.find((x) => x && (x.questionId ?? null) === qid && (typeof x.optionId === "string" || typeof x.text === "string")); if (r) held = { optionId: r.optionId, text: r.text }; }
  if (!held && row.state === "done" && typeof row.resolution === "string" && row.resolution.trim()) held = { text: row.resolution };
  if (!held) return null;
  const same = relay.optionId && held.optionId ? held.optionId === relay.optionId : norm(held.text) === norm(relay.text);
  return same ? "same" : "other";
}
/** Core's outbound row closed as the person's ANSWER (not a cancel, a refusal or a close without words): Core closes a request the way the
 *  hub item ended (network-requests.ts: canceled/denied keep their reason; "Closed without a stated result." when it said nothing). */
export const answerOfRow = (/** @type {any} */ row) => {
  if (row?.state !== "done" || ["canceled", "denied"].includes(row.closureReason)) return "";
  // Only the hub's own close is an answer given on the network: Core writes "Answered: …" as its summary and closes it as its own sender
  // (network-requests.ts). A row a seat closed here with words (the standard close, tidying a queue) is never the person's answer.
  if (!String(row.summary ?? "").startsWith("Answered: ")) return "";
  const by = row.closingTransition?.actorSession;
  if (by !== undefined && by !== "daemon@kernel") return "";
  const words = typeof row.resolution === "string" ? row.resolution.trim() : "";
  return words === "Closed without a stated result." ? "" : words;
};
/** The mirror's recorded copies, noted for the box's Work at start whatever the notify loop does. @param {any} cfg */
export const loadMirrored = (cfg) => { if (!cfg?.dataDir) return; try { noteMirroredFrom(storeFor(cfg)); } catch { /* no records yet */ } };
/** Every request the mirror has recorded, so the box's Work knows its network copies (mirrored.mjs). @param {any} store */
export const noteMirroredFrom = (store) => {
  const r = store?.read?.("mirror"); if (!r?.ok) return;
  for (const c of Object.values(r.data.cards ?? {})) for (const req of [c?.sent?.req, ...(c?.reqs ?? [])]) noteMirrored(req);
  // The ids kept beside the cards, so a copy whose card was trimmed past the cap is still bookkeeping after a restart.
  for (const req of Array.isArray(r.data.reqs) ? r.data.reqs : []) noteMirrored(req);
};
/** The request a box card was copied to the network by, the "seat" way (an older Core: a plain request to the owner's person seat), from
 *  this Studio's own mirror record; null for a card copied any other way, or never. History reads that request's answer (answerOfRow) when the
 *  card closed with none recorded on it. @param {any} cfg @param {string} card */
export function seatCopyOf(cfg, card) { return seatCopies(cfg).get(card) ?? null; }
/** Every card's "seat"-way copy request, from one read of this Studio's mirror record (card -> request). @param {any} cfg */
export function seatCopies(cfg) {
  const r = storeFor(cfg).read("mirror"), out = new Map();
  if (r.ok) for (const [card, c] of Object.entries(r.data.cards ?? {})) if (c?.sent?.how === "seat" && typeof c.sent.req === "string") out.set(card, c.sent.req);
  return out;
}
/** The box cards this Studio copied the "ask" way (its own record), by card id: where Core records a network answer on the card itself
 *  (a relay, with no answer row of the person's own), so History finds them here. @param {any} cfg */
export function askCopies(cfg) {
  const r = storeFor(cfg).read("mirror");
  return r.ok ? Object.entries(r.data.cards ?? {}).filter(([, c]) => c?.sent?.how === "ask").map(([id]) => id) : [];
}
// Things said once a process (an older Core is the same every pass).
const saidOnce = new Set();
export const _resetMirrorSaid = () => saidOnce.clear();
// Core refusing the card itself as a copy (its questions; the card isn't an open ordinary ask to a person; its words differ from
// the card's; another live copy Core didn't name): it stays here, never tried again.
const KEEP_CODES = new Set(["invalid_human_questions", "invalid_mirror", "mirror_not_found", "mirror_not_person_ask", "mirror_closed", "invalid_request_route",
  "mirror_words_differ", "mirror_taken"]);
// A card still open in Core while it's left this person's open list (mirror_still_open) isn't a failure: asked again every pass a few
// times, then every MIRROR_RETRY_MS, until it closes.
const OPEN_STATES = new Set(["pending", "in-progress", "blocked"]);
/**
 * One mirror pass. deps: { cfg, get (Core reads), post (Core's gated writes: the "seat" way's relayed answer), net (askOwnPerson,
 * answeredElsewhere, ownerPersonSeat, askPerson, boundSeat), now, store }. Returns { skipped } or { person, mirrored: [ids], relayed: [ids],
 * network: [ids], closed: [ids] }: relayed, an answer this Studio recorded (the "seat" way); network, a card whose copy Core closed after
 * the card closed (its answer from the network, which Core records itself, or closed here); closed, a copy closed from here.
 */
export async function mirrorPass({ cfg, get, post, net, now = Date.now, store = storeFor(cfg), mirror = false }) {
  // Opt-in: only where the host turns it on (mirrorOn: the config's needsMirror: true). Elsewhere the person's Needs you here is where they
  // already steer the team, and a copy on the network would duplicate every card.
  if (mirror !== true) return { skipped: "off" };
  if (typeof net?.askPerson !== "function" || typeof net?.ownerPersonSeat !== "function") return { skipped: "no network" };
  if (typeof post !== "function") return { skipped: "no writes" };
  if (!store?.writable) return { skipped: "no records" };
  const who = await get("/api/attention?kind=action").catch(() => null);
  const m = PERSON.exec(String(who?.body?.perspective?.actingAs?.person ?? ""));
  if (!m) return { skipped: "no person" };
  const person = m[1];
  const a = await get(`/api/attention?${new URLSearchParams({ view: person, kind: "action" })}`).catch(() => null);
  if (a?.status !== 200 || !Array.isArray(a.body?.items)) return { skipped: "unread" };
  const open = new Map(a.body.items.filter((/** @type {any} */ x) => x?.kind === "action" && typeof x.id === "string" && x.id.startsWith("queue:") && ID.test(x.id.slice(6)))
    .map((/** @type {any} */ x) => [x.id.slice(6), { asker: nameOf(x.asker), summary: typeof x.summary === "string" ? x.summary : "" }]));
  const att = store.read("attention"), layers = att.ok ? att.data?.byPerson?.[person] ?? {} : null;
  if (!layers) return { skipped: "unread" };
  const rec = store.read("mirror"); if (!rec.ok) return { skipped: "unread" };
  noteMirroredFrom(store);
  const cards = { ...(rec.data.cards ?? {}) }, t = now(), iso = new Date(t).toISOString();
  const mirrored = /** @type {string[]} */ ([]), relayed = /** @type {string[]} */ ([]), network = /** @type {string[]} */ ([]), closed = /** @type {string[]} */ ([]);
  const log = /** @type {string[]} */ ([]);
  const once = (/** @type {string} */ key, /** @type {string} */ line) => { if (!saidOnce.has(key)) { saidOnce.add(key); log.push(line); } };
  for (const id of open.keys()) cards[id] ??= { person, seen: iso };
  // A copy that failed: one more failure toward the card's budget (failed), and its request id's place in the sequence kept (seq), so the
  // next copy takes a new id. A changed question (below) isn't a failure: it keeps its budget and only moves the sequence on.
  const again = (/** @type {any} */ c) => ({ ...c, sent: null, failed: (c.failed ?? 0) + 1, seq: c.sent?.attempt ?? c.seq, retryAt: iso });
  const closedHow = (/** @type {any} */ row) => (typeof row?.closureReason === "string" && /^[a-z_-]{1,40}$/.test(row.closureReason) ? { closed: row.closureReason } : {});
  let checked = 0, actor = /** @type {string | null | undefined} */ (undefined), people = /** @type {any} */ (undefined);
  // Least recently checked first (never checked before all), so a copy behind CHECKS_MAX newer ones is still read within a few passes.
  const checkedIds = new Set();
  const byCheck = Object.entries(cards).sort((x, y) => String(x[1]?.checkedAt ?? "").localeCompare(String(y[1]?.checkedAt ?? "")));
  for (const [id, c] of byCheck) {
    if (!c?.sent || c.done || checked >= CHECKS_MAX) continue;
    if (c.sent.how === "ask") {
      // The "ask" way: Core brings the network's answer back onto the card itself, so Studio only follows the copy, and closes it when the
      // card closes here. A card still open in Core but off the list is asked about less often after a few tries (closeAfter).
      if (!open.has(id) && c.closeAfter && t < Date.parse(c.closeAfter)) continue;
      const r = await get(`/api/queue/${encodeURIComponent(c.sent.req)}`).catch(() => null); checked++; checkedIds.add(id);
      const row = r?.status === 200 && r.body?.qitemId === c.sent.req ? r.body : null;
      if (open.has(id)) {
        // Open again here: a close tried earlier is over, so a later close starts its own window.
        if (c.closeTries !== undefined || c.closeSince !== undefined) { const { closeTries: _t, closeSince: _s, ...rest } = c; cards[id] = rest; }
        if (!row) { if (r?.status === 404 && t - Date.parse(c.sent.at) >= LOST_MS) cards[id] = again(cards[id] ?? c); continue; }   // never reached Core: again later
        if (row.state === "failed") { cards[id] = again(cards[id] ?? c); continue; }   // the network couldn't take it: again later, as a new attempt (the cleared close window kept)
        if (row.state !== "done") continue;
        // Core closed the copy while the card looked open here. Core records the network's answer on the card before it closes the copy,
        // so the card is read again: this pass's list may be from before that.
        const cr = await get(`/api/queue/${encodeURIComponent(id)}`).catch(() => null), card = cr?.status === 200 && cr.body?.qitemId === id ? cr.body : null;
        if (!card) continue;   // unread: next pass
        if (!OPEN_STATES.has(card.state)) { cards[id] = { ...c, done: { at: iso, network: true, ...closedHow(row) } }; network.push(id); continue; }
        if (["canceled", "denied"].includes(row.closureReason)) { cards[id] = { ...c, done: { at: iso, network: true, ...closedHow(row) } }; continue; }   // withdrawn there: no answer, the card stays
        // Answered on the network, but Core couldn't record it on this card (a card a person asked, or words that fit no one question):
        // it stays open here, and the answer is in the network's Work. Never relayed from here.
        cards[id] = { ...c, done: { at: iso, network: true, unplaced: true, ...closedHow(row) } };
        log.push("studio-ui: a question answered in the network's Needs you stays open here: this machine's OpenRig couldn't record that answer on it (it's in the network's Work)");
        continue;
      }
      // The card closed. If Core already closed its copy (the network's answer, which Core recorded on the card, or a close from here whose
      // record was lost), there's nothing to do.
      if (row?.state === "done") { cards[id] = { ...c, done: { at: iso, network: true, ...closedHow(row) } }; network.push(id); continue; }
      if (typeof net.answeredElsewhere !== "function") { cards[id] = { ...c, done: { at: iso, here: true } }; continue; }
      const e = await Promise.resolve(net.answeredElsewhere(c.sent.req, c.sent.binding ?? null)).catch(() => ({ unknown: true }));
      if (e?.ok) { cards[id] = { ...c, done: { at: iso, here: true, closed: e.outcome ?? "closed" } }; closed.push(id); continue; }
      if (e?.unsupported) {
        once("elsewhere-unsupported", `studio-ui: a question answered here stays open in the network's Needs you: this machine's OpenRig can't close it there (${String(e.why ?? "").slice(0, 120)})`);
        cards[id] = { ...c, done: { at: iso, here: true, closed: "unsupported" } }; continue;
      }
      // Still open here, or its network copy still open there: asked again, never given up on, and a fresh close window once it can close
      // (an earlier failed try's counters would otherwise end the window at once).
      if (e?.code === "mirror_still_open" || e?.pending === "network-open") {
        const stillOpen = (c.stillOpen ?? 0) + 1, { closeTries: _t, closeSince: _s, ...rest } = c;
        cards[id] = { ...rest, stillOpen, ...(stillOpen >= RELAY_MAX_TRIES ? { closeAfter: new Date(t + MIRROR_RETRY_MS).toISOString() } : {}) }; continue;
      }
      // The hub out of reach, or no answer: again next pass, a few times. Any other refusal is said once.
      const later = e?.unknown || !e?.refused, tries = (c.closeTries ?? 0) + 1, since = c.closeSince ?? iso;
      if (later && tries < RELAY_MAX_TRIES) { cards[id] = { ...c, closeTries: tries, closeSince: since }; continue; }
      // Past the first few: every MIRROR_RETRY_MS, for up to CLOSE_GIVE_UP_MS from the first try (a real refusal stops at once, below).
      if (later && t - Date.parse(since) < CLOSE_GIVE_UP_MS) { cards[id] = { ...c, closeTries: tries, closeSince: since, closeAfter: new Date(t + MIRROR_RETRY_MS).toISOString() }; continue; }
      cards[id] = { ...c, closeTries: tries, done: { at: iso, here: true, closed: later ? "gave up" : "refused", ...(e?.code ? { code: e.code } : {}) } };
      log.push(`studio-ui: a question answered here couldn't be closed in the network's Needs you (${String(e?.why ?? e?.code ?? "no answer").slice(0, 160)}${later ? "; given up" : ""})`);
      continue;
    }
    // The "seat" way (an older Core): Core's row for the copy, closed with the person's words, recorded on the box card while it's still open.
    // Off the open list: retired only once the card itself reads closed (answered or closed here: nothing to bring back). A card that only
    // dropped off the list (a short or partial read) keeps its copy followed.
    if (!open.has(id)) {
      const own = await get(`/api/queue/${encodeURIComponent(id)}`).catch(() => null); checked++; checkedIds.add(id);
      if (own?.status !== 200 || own.body?.qitemId !== id) continue;
      if (CLOSED_STATES.has(own.body.state)) { cards[id] = { ...c, done: { at: iso, here: true } }; continue; }
    }
    const r = await get(`/api/queue/${encodeURIComponent(c.sent.req)}`).catch(() => null); checked++; checkedIds.add(id);
    const row = r?.status === 200 && r.body?.qitemId === c.sent.req ? r.body : null;
    if (!row) { if (r?.status === 404 && t - Date.parse(c.sent.at) >= LOST_MS) cards[id] = again(c); continue; }   // never reached Core: again later
    if (row.state === "failed") { cards[id] = again(c); continue; }   // the network couldn't take it: again later, as a new attempt
    if (row.state !== "done") continue;
    const words = answerOfRow(row);
    if (!words) { cards[id] = { ...c, done: { at: iso, closed: row.closureReason ?? "closed" } }; continue; }   // canceled, refused, or no answer
    if (actor === undefined) actor = await Promise.resolve(net.boundSeat?.()).catch(() => null) ?? null;
    if (!actor) { log.push("studio-ui: an answer given on the network waits: this machine's network binding isn't readable"); continue; }
    // Core's row says only which seat it was addressed to, not who answered. With one person on the network that's this machine's person;
    // with more, anyone of them could have, so it's never credited to this person: the answer stays in the network's Work, the card here.
    if (people === undefined) people = await Promise.resolve(net.ownerPersonSeat()).catch(() => null) ?? null;
    if (!people || typeof people.persons !== "number") continue;   // unread: next pass
    if (people.persons !== 1) {
      cards[id] = { ...c, done: { at: iso, kept: "several people", network: true } };
      once("relay-several-people", "studio-ui: an answer given on the network stays there: more than one person can answer on this network, so it can't be credited here; the question stays open here (the answer is in the network's Work)");
      continue;
    }
    const card = await get(`/api/queue/${encodeURIComponent(id)}`).catch(() => null);
    if (card?.status !== 200 || card.body?.qitemId !== id) continue;   // the card unread: next pass, never a relay without its questions
    // What the copy asked must still be what the card asks: a pending card updated to a new question since keeps its id and state, and the
    // answer given on the network answered the old one. So it isn't applied; the new question goes to the network again, as a new copy, in
    // this pass. A copy recorded before this check has no subject: relayed as before. A card whose question can't be read now waits.
    let seen = /** @type {{ summary: string, humanQuestions: any[] } | null} */ (null);
    if (c.sent.subject) {
      // The card's own summary as Core stores it; a blank one is listed under the body's first line, which the copy was hashed from, so the
      // list's is the same subject then.
      const stored = typeof card.body?.summary === "string" ? card.body.summary : "";
      const summaryNow = stored.trim() ? stored : open.get(id)?.summary;
      if (typeof summaryNow !== "string") continue;
      if (subjectOf(summaryNow, questionsOf(card.body)) !== c.sent.subject) {
        cards[id] = { ...c, sent: null, seq: c.sent.attempt ?? c.seq, relayTries: 0, retryAt: null, resent: { at: iso, why: "changed" } };
        once(`changed-${id}`, "studio-ui: a question changed after it went to the network's Needs you, so the answer given there wasn't applied here; the new question goes to the network again");
        continue;
      }
      // What this pass saw, for Core to compare inside its write: a card reworded between this check and the write is refused there.
      // Core compares what it stores, so the summary it's sent is the stored one ("" for a blank one), never the list's stand-in.
      seen = { summary: stored, humanQuestions: questionsOf(card.body) };
    }
    const relay = relayOf(words, questionsOf(card.body));
    const w = await post(`/api/queue/${encodeURIComponent(id)}/relayed-answer`, { attributedTo: `${person}@external`, channel: "network-request", ...relay,
      ...(typeof row.tsUpdated === "string" && Number.isFinite(Date.parse(row.tsUpdated)) ? { answeredAt: row.tsUpdated } : {}), actor,
      ...(seen ? { expect: seen } : {}) }).catch(() => null);
    // Reworded between the check above and Core's write: nothing was written, and the answer stays on the network. The new question goes again
    // at the next pass, from a fresh read (this pass's list is from before the change).
    if (w?.status === 409 && w.body?.error === "subject_changed") {
      cards[id] = { ...c, sent: null, seq: c.sent.attempt ?? c.seq, relayTries: 0, retryAt: null, resent: { at: iso, why: "changed at write" } };
      once(`changed-${id}`, "studio-ui: a question changed after it went to the network's Needs you, so the answer given there wasn't applied here; the new question goes to the network again");
      continue;
    }
    // The question moved on (handed to another seat) before the answer came back: Core keeps it in the moved card's history only, with no
    // reply to the asker. That isn't a delivered answer: said once, and the answer stays in the network's Work.
    if ((w?.status === 200 || w?.status === 201) && w.body?.historyOnly === true) {
      cards[id] = { ...c, done: { at: iso, historyOnly: true } };
      once("history-only", "studio-ui: an answer given on the network was kept only in its question's history: the question had moved to another seat (the answer is in the network's Work)");
      continue;
    }
    if (w?.status === 200 || w?.status === 201) { cards[id] = { ...c, done: { at: iso, relayed: true } }; relayed.push(id); continue; }
    // Refused because the card was answered here meanwhile (Core never replaces a committed answer): settled by what the card holds, never
    // tried again. The same answer is a retry that already landed; a different one stands, and the network's words stay with its copy.
    if (w && w.status >= 400 && w.status < 500) {
      const now = await get(`/api/queue/${encodeURIComponent(id)}`).catch(() => null), held = committedVs(now?.status === 200 ? now.body : null, relay);
      if (held === "same") { cards[id] = { ...c, done: { at: iso, relayed: true, already: true } }; continue; }
      if (held === "other") {
        cards[id] = { ...c, done: { at: iso, kept: true } };
        log.push("studio-ui: an answer given on the network came after a different one given here: the answer here stands, and the network's words stay with its copy in Work");
        continue;
      }
    }
    // A write outage here (a 5xx, or no answer: daemonPost turns a failed fetch into 503) isn't a refusal: the answer waits on the network and
    // is tried again next pass, without spending a try, so a passing fault never drops it.
    if (!w || w.status >= 500) { once(`relay-outage-${id}`, "studio-ui: an answer given on the network waits: this machine's Core couldn't take it just now (tried again next pass)"); continue; }
    const tries = (c.relayTries ?? 0) + 1;
    cards[id] = tries >= RELAY_MAX_TRIES ? { ...c, relayTries: tries, done: { at: iso, relayFailed: w?.status ?? 0 } } : { ...c, relayTries: tries };
    log.push(`studio-ui: an answer given on the network couldn't be recorded here (${w?.status ?? "no answer"}${tries >= RELAY_MAX_TRIES ? "; given up: it's in the network's Work" : "; tried again next pass"})`);
  }
  // New questions: each card once it has settled, never a Later or Withdrawn one.
  const due = /** @type {string[]} */ ([]);
  for (const id of open.keys()) { const c = cards[id];
    if (c.sent || c.done || ["later", "withdrawn"].includes(layers[id]?.layer)) continue;
    if (c.resent?.why === "changed at write" && c.resent.at === iso) continue;   // its new words are read at the next pass
    if ((c.failed ?? 0) >= MIRROR_MAX_ATTEMPTS) continue;
    if (c.retryAt && t - Date.parse(c.retryAt) < MIRROR_RETRY_MS) continue;
    if (t - Date.parse(c.seen) >= MIRROR_SETTLE_MS) due.push(id); }
  // Looked at in turn (never looked at first, then the longest since), so cards that can't be read or are parked never keep the rest from
  // being copied: the same rotation as the copies' checks.
  due.sort((x, y) => String(cards[x]?.lookedAt ?? "").localeCompare(String(cards[y]?.lookedAt ?? "")));
  if (due.length) {
    let noAsk = typeof net.askOwnPerson !== "function", owner = /** @type {any} */ (null), noSeat = false;
    const machine = typeof cfg?.workspace === "string" ? cfg.workspace.slice(0, 80) : "";
    for (const id of due.slice(0, 10)) {
      const card = await get(`/api/queue/${encodeURIComponent(id)}`).catch(() => null), row = card?.status === 200 ? card.body : null;
      if (!row) { cards[id] = { ...cards[id], lookedAt: iso }; continue; }
      // Answered or closed since the list was read: nothing to file.
      if (CLOSED_STATES.has(row.state)) continue;
      // Only a card whose network answer Core can take back (relayable). One that's only parked or not open right now is looked at again
      // next pass, nothing recorded; one whose answer can never come back stays here, said once.
      const can = relayable(row, person);
      if (can === "later") { cards[id] = { ...cards[id], lookedAt: iso }; continue; }
      if (can === "never") {
        cards[id] = { ...cards[id], done: { at: iso, kept: "not relayable" } };
        once("not-relayable", "studio-ui: a question stays in this computer's Needs you only: its answer couldn't come back from the network (it isn't an ordinary question from an agent to this machine's person)");
        continue;
      }
      // The next request id after every one this card used (seq), whatever its failures (failed, the budget) count.
      const qs = questionsOf(row), o = open.get(id), attempt = Math.max(cards[id].failed ?? 0, cards[id].seq ?? 0) + 1, req = mirrorIdOf(id, attempt);
      // Recorded BEFORE Core is asked: a crash between the two leaves it "sent"; the check above finds Core's row, or past LOST_MS none.
      const record = async (/** @type {any} */ sent) => {
        // A new copy starts its own relay tries (an old copy's refusals never count against its answer).
        cards[id] = { ...cards[id], sent, relayTries: 0, reqs: [...new Set([...(cards[id].reqs ?? []), req])] }; noteMirrored(req);
        const w = await store.update("mirror", (d) => ({ data: keptMirror(d, { ...(d.cards ?? {}), [id]: cards[id] }, new Set(open.keys())), result: null }));
        return w?.ok !== false;
      };
      let r = /** @type {any} */ (null);
      if (!noAsk) {
        if (!await record({ req, at: iso, attempt, how: "ask" })) return { skipped: "unwritable" };
        // The card's id and nothing else: Core builds the copy's words from the card.
        r = await Promise.resolve(net.askOwnPerson({ requestId: req, mirrorOf: id })).catch(() => ({ unknown: true }));
        // Filed: which binding took it, so its close goes there (recorded after, as the record above must come before Core is asked).
        // Filed, or maybe filed (an uncertain answer): which binding it went to, so its close goes there first.
        if ((r?.ok || r?.unknown) && typeof r.binding === "string" && cards[id]?.sent?.req === req) await record({ ...cards[id].sent, binding: r.binding });
        // Another live copy of this card is already on the network (an earlier attempt Core still counts, or one an agent here made; either
        // carries the card's own words): this card follows THAT one, so closing the card here closes it.
        if (r?.code === "mirror_taken" && r.taken) {
          // Another live copy, adopted: which binding holds it isn't known (it can be another one), so none is kept; its close looks for it.
          const { binding: _b, ...was } = cards[id].sent ?? {};
          cards[id] = { ...cards[id], sent: { ...was, req: r.taken, adopted: true }, reqs: [...new Set([...(cards[id].reqs ?? []), r.taken])] };
          noteMirrored(r.taken); r = { ok: true, id: r.taken };
        }
        // No request was made at all (this team has no active network binding: none yet, or one that ended): nothing is spent, as the
        // seat way's "no person seat", and the card goes once the team is on the network again. A notYet is handled below.
        if (r?.ok === false && !r.refused && !r.unknown && !r.unsupported && !r.notYet) {
          cards[id] = { ...cards[id], sent: null };
          if (!noSeat) log.push(`studio-ui: the box's questions weren't put on the network's Needs you: ${String(r.why ?? "no network binding").slice(0, 160)}`);
          noSeat = true; continue;
        }
        if (r?.unsupported) {
          once("ask-unsupported", `studio-ui: the box's questions go to the network as plain requests: this machine's OpenRig can't ask the person there with buttons (${String(r.why ?? "an older version").slice(0, 120)})`);
          noAsk = true; r = null; cards[id] = { ...cards[id], sent: null };
        }
      }
      if (r === null) {
        // The older way: one answer back, so several questions on one card stay here.
        if (qs.length > 1) { cards[id] = { ...cards[id], done: { at: iso, kept: "several questions" } }; log.push("studio-ui: a question with several parts stays in this computer's Needs you only"); continue; }
        owner ??= await net.ownerPersonSeat().catch(() => ({ seat: null, why: "unread" }));
        // Not on its network yet (a new machine's first questions come before its team joins): no attempt spent, said once, sent at the first
        // pass after the join.
        if (!owner?.seat && owner?.notYet) {
          cards[id] = { ...cards[id], sent: null, waiting: iso };
          once("not-yet", `studio-ui: the box's questions go on the network's Needs you once this machine's team is on its network (${String(owner.why ?? "").slice(0, 120)})`);
          continue;
        }
        if (!owner?.seat) { if (!noSeat) log.push(`studio-ui: the box's questions weren't put on the network's Needs you: ${owner?.why ?? "no person seat"}`); noSeat = true; continue; }
        // This way's answer comes back saying only which seat it was addressed to; with more than one person on the network, it couldn't say who
        // answered. So it goes only where this machine's person is the network's one person (a newer Core asks the person itself and knows).
        if (owner.persons !== 1) {
          cards[id] = { ...cards[id], done: { at: iso, kept: "several people" } };
          once("several-people", "studio-ui: a question stays in this computer's Needs you only: more than one person is on this network, and this machine's OpenRig can't say who answered there");
          continue;
        }
        if (!await record({ req, at: iso, to: owner.seat, attempt, how: "seat", subject: subjectOf(o.summary, qs) })) return { skipped: "unwritable" };
        r = await net.askPerson({ requestId: req, seat: owner.seat, summary: o.summary || `${o.asker || "An agent"} has a question`, body: mirrorBody({ asker: o.asker, summary: o.summary, questions: qs, machine }) })
          .catch(() => ({ unknown: true }));
      }
      // This machine's team isn't on its network yet (a new box joins a few minutes into its setup, and its first questions come before
      // that), or it just joined and is waiting for the network's ids: no attempt is spent and nothing waits MIRROR_RETRY_MS, so the card
      // goes at the first pass after the join. Said once.
      if (r?.ok === false && r.notYet) {
        cards[id] = { ...cards[id], sent: null, waiting: iso };
        once("not-yet", `studio-ui: the box's questions go on the network's Needs you once this machine's team is on its network (${String(r.why ?? "").slice(0, 120)})`);
        continue;
      }
      if (r?.ok === false && !r.unknown && KEEP_CODES.has(r.code)) {
        cards[id] = { ...cards[id], sent: null, done: { at: iso, kept: r.code } };
        once(`kept-${r.code}`, `studio-ui: a question stays in this computer's Needs you only: ${String(r.why ?? r.code).slice(0, 200)}`);
      } else if (r?.ok === false && !r.unknown) { cards[id] = again(cards[id]); log.push(`studio-ui: a question couldn't be put on the network's Needs you: ${String(r.why ?? "refused").slice(0, 200)}`); }
      else mirrored.push(id);
    }
  }
  for (const id of checkedIds) if (cards[id]) cards[id] = { ...cards[id], checkedAt: iso };
  await store.update("mirror", (d) => ({ data: keptMirror(d, { ...(d.cards ?? {}), ...cards }, new Set(open.keys())), result: null }));
  for (const l of log) console.error(l);
  return { person, mirrored, relayed, network, closed };
}
/** The mirror's record with its cards trimmed, every request id any card ever held kept first in `reqs`, beside them. Every write that trims
 *  goes through here, so no trim and no count of later copies ever drops a copy's id, and a restart still knows each copy as bookkeeping
 *  in the box's Work (noteMirroredFrom). The ids are short strings, one per copy filed, the same set this process already holds in memory.
 *  @param {any} d @param {Record<string, any>} all @param {Set<string>} open */
const keptMirror = (d, all, open) => {
  const ids = [...(Array.isArray(d?.reqs) ? d.reqs : []), ...Object.values(all).flatMap((c) => [c?.sent?.req, ...(c?.reqs ?? [])])]
    .filter((x) => typeof x === "string" && x);
  return { ...d, cards: trimMirror(all, open), reqs: [...new Set(ids)] };
};
// Copies still out (sent, not settled) and open cards not yet sent (their first-seen time is their settle clock) are always kept; the cap
// bounds only the rest: settled records and cards no longer open.
export const _trimMirror = (/** @type {Record<string, any>} */ c, /** @type {Set<string>} */ o) => trimMirror(c, o);
const trimMirror = (/** @type {Record<string, any>} */ cards, /** @type {Set<string>} */ open = new Set()) => {
  const live = (/** @type {[string, any]} */ [id, c]) => (c?.sent && !c.done) || (open.has(id) && !c?.done && !c?.sent);
  const keep = Object.entries(cards).filter(live);
  const rest = Object.entries(cards).filter((e) => !live(e))
    .sort((x, y) => Number(open.has(y[0])) - Number(open.has(x[0])) || String(y[1]?.seen ?? "").localeCompare(String(x[1]?.seen ?? "")));
  return Object.fromEntries([...keep, ...rest.slice(0, Math.max(0, CARDS_MAX - keep.length))]);
};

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

/** What each card shows about its mail, from this Studio's record (one read): Map id -> { state: "sending" | "emailed" | "couldnt" | "held", at }. */
export function mailsOf(cfg, person) {
  const r = storeFor(cfg).read("notify"), out = new Map();
  if (!r.ok || !person) return out;
  for (const [id, c] of Object.entries(r.data.cards ?? {})) if (c?.sent && c.person === person) out.set(id, c.outcome ? { state: c.outcome.state, at: c.outcome.at } : { state: "sending", at: c.sent.at });
  return out;
}

/** Start the passes once the host is up: the first after NOTIFY_FIRST_MS, then every NOTIFY_EVERY_MS, one at a time. Returns stop(). */
export function startNotify(deps, { every = NOTIFY_EVERY_MS, first = NOTIFY_FIRST_MS, log = (/** @type {string} */ l) => console.error(l), on = NOTIFY_ON } = {}) {
  if (!on) return () => {};
  try { noteMirroredFrom(deps.store ?? storeFor(deps.cfg)); } catch { /* no records yet */ }   // the box's Work knows its network copies from the start
  let busy = false, stopped = false, timer = null;
  const tick = async () => {
    if (busy || stopped) return; busy = true;
    try { const r = await notifyPass(deps); if (r?.sent?.length) log(r.refused ? `studio-ui: the owner email wasn't sent: ${r.refused}` : `studio-ui: asked the network to email the owner about ${r.sent.length} question${r.sent.length === 1 ? "" : "s"}`); }
    catch (e) { log(`studio-ui: the Needs you mail pass failed (${e?.message ?? e})`); }
    // The box's questions on the network's Needs you, and the answers given there brought back (its own pass, after the mail's).
    try { const r = await mirrorPass(deps); if (r?.mirrored?.length || r?.relayed?.length) log(`studio-ui: Needs you on the network: ${r.mirrored?.length ?? 0} question(s) put there, ${r.relayed?.length ?? 0} answer(s) brought back`); }
    catch (e) { log(`studio-ui: the Needs you network pass failed (${e?.message ?? e})`); }
    finally { busy = false; }
  };
  const start = setTimeout(() => { tick(); timer = setInterval(tick, every); timer.unref?.(); }, first); start.unref?.();
  return () => { stopped = true; clearTimeout(start); if (timer) clearInterval(timer); };
}
