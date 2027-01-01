// @ts-check
// Shared drawing for Home, Needs you and Work. On screen: item, reference, workstream; never "card" or
// "queue item". A missing value is said in words; nothing is guessed.
// Every helper below that draws returns a lit-html template (shell/tpl.mjs), escaped by default; nothing here
// builds HTML strings or escapes by hand.
import { html, nothing, repeat } from "../../shell/tpl.mjs";
import { kernelNameOf } from "../agents/kernel-team.mjs";
import { blockerOf, blockerLabel, keyWords } from "./blocker.mjs";
import { lastUpdated, byNewest } from "../../shell/times.mjs";
import { stepHtml } from "./step.mjs";
import { nameWithAddress } from "../agents/address-view.mjs";   // a network agent: its name, its address in the tooltip
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two agents with one short name read apart

export const glyph = { mission: "⚑", slice: "◔", item: "▢" };
export const gi = (k) => html`<span class="gi" aria-hidden="true">${glyph[k] ?? ""}</span>`;

/** "12 min", "3 h", "2 d", or a date; "" when unknown. */
export function age(iso, now = Date.now()) {
  const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 1) return "just now"; if (m < 60) return `${m} min`; const h = Math.round(m / 60); if (h < 24) return `${h} h`;
  const d = Math.round(h / 24); if (d < 14) return `${d} d`;
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
export const when = (iso) => { const t = Date.parse(iso ?? ""); return Number.isFinite(t) ? new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "not stated"; };

/** Who, in words: you / a person / an agent's name / the raw address (unknown). */
// Plain names in view, with the seat or the raw id in a tooltip.
const SEAT_SUFFIX = /^(.*\S)\s*\(([^()\s]+@[^()\s]+)\)$/;
/** A party's address when it may be an agent's: a live seat ("agent") or, as Core sends a seat that isn't one on this daemon (another
 *  machine's sender, a seat gone), "unknown" with an address: the wire shape. A person's address never gets a
 *  team added: Live's address parse (live-log addressParts) reads it as no agent. @param {any} w */
/** A party's address for naming (Live's one rule): its seat's address; for a network agent (no seat here, address ""), the network's address
 *  for it (networkAddress), so it reads apart from a same-named seat here. Never a person's. Only naming reads networkAddress: every local
 *  action keys on .address, which stays "". @param {any} w */
export const partyAddress = (w) => ((w?.kind === "agent" || w?.kind === "unknown") && typeof w.address === "string" && w.address ? w.address
  : w?.kind === "agent" && typeof w.networkAddress === "string" && w.networkAddress ? w.networkAddress : "");
export function whoHtml(w, named = null) {
  // Two agents on the page with one short name read apart, as Live names them ("builder1 · studio", "builder1 · lab").
  const apart = named && partyAddress(w) ? named(partyAddress(w)) : "";
  if (apart && apart.includes(" · ")) return html`<span title="${partyAddress(w)}">${apart}</span>`;
  const words = whoWords(w), m = SEAT_SUFFIX.exec(words);
  const seat = m ? m[2] : w?.kind === "agent" && w.address && w.address !== words ? w.address : "";
  return seat ? html`<span title="${seat}">${m ? m[1] : words}</span>` : html`${words}`;
}
/** A title with any queue item id in it shows 'item' there, the id in a tooltip. */
// Links are inline-flex, so a title with an item id inside is
// ONE span; otherwise its text runs and the id's span are separate flex items and break onto lines of their own.
// A staged tour item or folder carries a Tour chip; hovering it, or the line under a title, says why.
export const TOUR_WORDS = "A tour item: staged to show how OpenRig works. Nothing here needs action.";
export const tourChip = (x) => (x?.tour ? html`<span class="chip" title="${TOUR_WORDS}">Tour</span>` : "");
export const tourLine = (x) => (x?.tour ? html`<p class="sub" role="note">${tourChip(x)} ${TOUR_WORDS}</p>` : "");
// A person's own coding-agent conversation's issued address (conversation-<12 hex>@kernel, Core's id for it) reads "your conversation",
// as whoWords says it ("conversation-<id>@kernel closed: …" in a title).
export const titleHtml = (t) => { const s = String(t ?? ""), parts = []; let at = 0;
  for (const m of s.matchAll(/qitem-[A-Za-z0-9][\w-]{6,160}|conversation-[0-9a-f]{12}@kernel(?:@[^@\s:,;]+)?/g)) {
    parts.push(s.slice(at, m.index), html`<span title="${m[0]}">${m[0].startsWith("qitem-") ? "item" : "your conversation"}</span>`); at = m.index + m[0].length; }
  return parts.length ? html`<span>${[...parts, s.slice(at)]}</span>` : html`${s}`; };
export function whoWords(w) {
  if (!w) return "not stated";
  if (w.kind === "you") return "you";
  // The kernel's members by their names (kernel-team.mjs: "Advisor", "Operator"), as the roster and Live name them.
  if (w.kind === "agent") return kernelNameOf(w.address) || w.name;
  if (w.kind === "person") return w.name || "someone";
  // A person's own coding-agent conversation: never its issued id ("from your conversation with <agent>").
  if (w.kind === "conversation") return `your conversation${w.runtime ? ` with ${w.runtime}` : ""}`;
  // Never the whole address: its seat name, as Studio names every agent; "an agent" when even that isn't there.
  if (typeof w.address === "string" && w.address) { const seat = w.address.split("@")[0].trim(); return kernelNameOf(w.address) || seat || "an agent"; }
  return "not stated";
}

// Core's saved answer is authoritative. Never turn an unknown option id into a made-up answer.
export function recordedAnswerText(i) {
  if (typeof i.ask?.recorded?.text === "string") return i.ask.recorded.text;
  const answers = i.ask?.answers;
  if (!answers || typeof answers !== "object") return null;
  const lines = [];
  for (const q of i.ask?.questions ?? []) {
    const a = answers[q.id];
    if (a && typeof a === "object" && typeof a.text === "string") lines.push(a.text);
    else if (typeof a === "string") {
      const o = q.options.find((x) => x.id === a);
      if (!o) return null;
      lines.push(`${q.question}: ${o.label}`);
    }
  }
  return lines.length ? lines.join("\n") : null;
}

// A legacy/unstamped identity is unknown. An @external address alone does not prove a human answer.
// Core stamps a Slack button answer 'gateway:slack:v1' with the mapped person's
// entityId, only when the Slack user maps to a person. That stamp is Core's own Slack provenance, so it reads like the proven-reply case.
const SLACK = "gateway:slack:v1";
const inSlack = (provenance, via) => via === "slack" || provenance === SLACK;
// Core stamps a person's answer that came by their urgent text route 'gateway:text:v1', with the person their registered phone
// maps to (Core's text-route-inbound.ts). Like the Slack stamp it proves a person, never a seat: that person, by text.
const TEXT = "gateway:text:v1";
// An item OpenRig itself closed (Core's stuck sweep, recorded as stuck-sweep@system with no
// provenance) read "done, someone". Core's own actors name OpenRig, the same way its wake notices read "From OpenRig" (host.mjs).
// A rig may be named "system", and its seats are real senders (Core's pane-envelope.ts), so the address alone isn't enough.
// Core's own writes carry no provenance and aren't one of the team's agents; a seat that is either, or that claimed the name through the
// API (claimed:v1), keeps its own words. Core's bare "system" and "system:<kind>" actors are its own too.
const OPENRIG_ACTOR = /^(?:[a-z0-9][a-z0-9-]{0,63}@system|daemon@kernel|system|system:[a-z0-9-]{1,64})$/;
const openrigActor = (actor, provenance) => provenance == null && (typeof actor === "string" || actor?.kind !== "agent")
  && OPENRIG_ACTOR.test(typeof actor === "string" ? actor : actor?.address ?? "");
// A network request's title is its task; under it, who sent it, by the network agent's name when the network read knows it.
// A request this Studio sent through Core's binding (network.to): who it went to, never the relay.
export const netFromWords = (n) => (n && "to" in n ? `Sent to ${n.to || "a network agent"} through the network` : n?.from ? `From ${n.from} via the network` : "From the network");
/** The same words drawn on a page: From -> To keep the agent's name, with its address in the name's tooltip. @param {any} n */
/** named: the page's names (Live's one rule), so a network agent beside a namesake here reads apart ("From dev-build · beta via the network").
 *  Without a namesake it keeps the name the network lists for it (a listed label such as "bench-answer"), as namedWords does. */
export const netFromHtml = (n, /** @type {((a: string) => string) | null} */ named = null) => {
  const say = (/** @type {string} */ nm, /** @type {unknown} */ addr) => { const x = named && typeof addr === "string" && addr ? named(addr) : ""; return x.includes(" · ") ? x : nm; };
  return n && "to" in n ? html`Sent to ${nameWithAddress(say(n.to || "a network agent", n.toAddress), n.toAddress)} through the network`
    : n?.from ? html`From ${nameWithAddress(say(n.from, n.fromAddress), n.fromAddress)} via the network` : netFromWords(n);
};
export function actorWords(actor, provenance, via = null) {
  if (openrigActor(actor, provenance)) return "OpenRig";
  // An answer the server proved came through Core's Slack gateway (recordedViaSlack: the answer's own Slack
  // reply row) names its person, in Slack.
  if (inSlack(provenance, via) && (actor?.kind === "you" || actor?.kind === "person")) return actor.kind === "you" ? "you, in Slack" : `${actor.name || "someone"}, in Slack`;
  if (provenance === TEXT && (actor?.kind === "you" || actor?.kind === "person")) return actor.kind === "you" ? "you, by text" : `${actor.name || "someone"}, by text`;
  // An answer given in the network's Needs you, which Core recorded on the card as a person here (server items.mjs via "network"). One
  // that matched no one here is recorded as the binding's seat: networkAnswerer names it from the network's own name.
  if (via === "network" && (actor?.kind === "you" || actor?.kind === "person")) return actor.kind === "you" ? "you, on the network" : `${whoWords(actor)}, on the network`;
  if (!["transport:v1", "relay:v1", "claimed:v1", "principal:v1"].includes(provenance)) return "someone";
  if (actor?.kind === "you") return "you";
  if (actor?.kind === "agent") return kernelNameOf(actor.address) || actor.name || "someone";   // the kernel's members by their names
  if (actor?.kind === "person") return actor.name || "someone";
  // Core's own daemon, proven by its transport, is OpenRig too.
  if (/^daemon@kernel$/i.test(actor?.address ?? "") && provenance !== "claimed:v1") return "OpenRig";
  return provenSeat(actor, provenance) ?? "someone";
}
// A seat Core PROVED (its transport,
// a relay or a principal; never a claim in the request body) that isn't on this Studio's roster reads by its seat name, the full address
// on hover. An account id (cus-…) never becomes a name: it reaches no page. (A network address has three parts, so it isn't this
// two-part shape; the old flat hub seat, <slug>@n-<network>, is gone, and a rig whose name starts n- is an ordinary rig.)
const SEAT_ADDRESS = /^([a-z0-9][a-z0-9_-]{0,63})@([a-z0-9][a-z0-9._-]{0,127})$/i;
export function provenSeat(actor, provenance) {
  if (!["transport:v1", "relay:v1", "principal:v1"].includes(provenance) || actor?.kind !== "unknown") return null;
  const m = SEAT_ADDRESS.exec(actor.address ?? "");
  // Core's human terminal seats (human@kernel, human-sam@host) aren't agent names, and daemon@kernel is OpenRig's.
  if (!m || /^human(?:-[\w.-]+)?$/i.test(m[1]) && /^(?:kernel|host)$/i.test(m[2]) || /^daemon$/i.test(m[1]) && /^kernel$/i.test(m[2])) return null;
  return !/^cus-/i.test(m[1]) && m[2] !== "external" ? kernelNameOf(actor.address) || m[1] : null;
}
const delegatedBy = (d, named = null) => { const a = typeof d.by?.address === "string" ? d.by.address : "", n = a && named ? named(a) : "";
  return `${n.includes(" · ") ? n : d.by?.name || a.split("@")[0] || "an agent"}, deciding for you`; };   // read apart from a namesake on the page
// A Slack answer's history step says what happened ('Answered by you in Slack'), never 'Done by'. A text's steps keep their state's
// label ('Done by Pat, by text'): Core stamps a person's texted words that answered nothing with the same provenance.
export const historyLabel = (h) => (inSlack(h.provenance, h.via) ? "Answered" : h.state ? (h.state[0].toUpperCase() + h.state.slice(1)).replace("-", " ") : "Updated");
// Long runs of bare "Blocked" / "Pending" steps (a wait re-parked, or a sweep re-pending it) read as
// one line each. Consecutive steps with the same label and the same named actor become ONE line with how many times and the first..last
// time; a step with a different label or actor starts a new line. Nothing is dropped: the count says how many steps the line stands for.
export function historyRuns(history, i, ending = null, named = itemNames(i, history ?? [])) {
  const out = [];
  for (const h of history ?? []) {
    const label = historyLabel(h), a = h.by ? historyActor(h, i, named) : "someone";
    // A network request's steps that Core's own daemon recorded (it relays them): never
    // "by OpenRig". An answered request this Studio sent reads "Done by <the agent it went to>"; any other relayed step names no doer.
    const relayed = i?.network && a === "OpenRig";
    // Only when it was ANSWERED: a request closed without one (canceled: withdrawn, or its agent's machine or rig
    // was removed) also ends in state done, and its agent did nothing; it reads "Done" alone. Named only on the ending Core's
    // connector gives an answer (no-follow-on); any other or unknown ending: "Done" alone.
    const answered = ending?.reason === "no-follow-on";
    // The network agent it went to, read apart from a same-named seat on the page (named, by its network address) like every other name here.
    const netWho = () => { const n = i.network.toAddress && named ? named(String(i.network.toAddress)) : ""; return n.includes(" · ") ? n : String(i.network.to); };
    const who = relayed ? (h.state === "done" && i.network.to && answered ? netWho() : "") : a !== "someone" ? a : "";
    const last = out.at(-1);
    // net: the doer named is the network agent the request went to (not one of this Studio's own), so a page can tell two of one name apart.
    if (last && last.label === label && last.who === who) { last.count++; last.to = h.at; }
    else out.push({ label, who, count: 1, from: h.at, to: h.at, ...(relayed && who ? { net: true } : {}) });
  }
  return out;
}
export function historyActor(h, i, named = itemNames(i)) {
  const d = i.delegatedDecision;
  return d?.applicationId && h.note?.includes(`delegated-decision application=${d.applicationId}`)
    ? delegatedBy(d, named) : inSlack(h.provenance, h.via) ? actorWords(h.actor, h.provenance, h.via).replace(", in Slack", " in Slack")
    : apartWords(actorWords(h.actor, h.provenance, h.via), h.actor, named);
}
/** An actor's words, read apart from a namesake (named) when the words are its name: never a person's, never "someone" or "OpenRig".
 *  @param {string} w @param {any} actor @param {any} named */
export const apartWords = (w, actor, named) => { if (!named || w === "someone" || w === "OpenRig" || !partyAddress(actor)) return w;
  const n = named(partyAddress(actor)); return n.includes(" · ") ? n : w; };
// A headerless Studio write names a registered person, but Core does not stamp the answer's principal.
// Say "as" for that recorded declaration; never promote it to a verified "by".
// The same holds for a person's own answer. Local Core records the picked person
// (owner@external) with an empty recordedIdentity, so the decided card would read "Green. someone."; it reads "as you" (or "as <name>").
const declaredAnswerer = (i) => i.ask?.recorded && !i.ask.recorded.via
  && [null, undefined, "claimed:v1"].includes(i.ask.recorded.provenance) && ["you", "person"].includes(i.ask.recorded.by?.kind)
  && whoWords(i.ask.recorded.by) !== "someone" ? whoWords(i.ask.recorded.by) : null;   // a person with no name on record stays "someone", never "as someone"
/** Who answered in the network's Needs you (recorded.via "network", from Core's own record): the person here Core credited ("you", or their
 *  name), else the name the network showed (networkName: Core recorded it as the binding's seat, crediting no one here); null when the
 *  network named no one. Never the seat, never the card's own person. @param {any} r */
export function networkAnswerer(r) {
  if (r?.via !== "network") return null;
  if (r.by?.kind === "you") return "you";
  if (r.by?.kind === "person" && r.by.name) return whoWords(r.by);
  return typeof r.networkName === "string" && r.networkName ? r.networkName : null;
}
export function recordedAnswerAttribution(i, named = itemNames(i)) {
  const r = i?.ask?.recorded; if (!r) return "";
  const declared = declaredAnswerer(i), who = apartWords(actorWords(r.by, r.provenance, r.via), r.by, named);
  // Answered in the network's Needs you: "on the network by Sam" ("For Rosa · answered on the network by Sam" on someone else's card), or
  // "on the network" when the network named no one.
  if (r.via === "network") {
    const name = networkAnswerer(r), line = name ? `on the network by ${name}` : "on the network";
    return i.answeredFor ? `For ${whoWords(i.answeredFor)} · answered ${line}` : line;
  }
  return i.answeredFor ? `For ${whoWords(i.answeredFor)} · answered ${declared ? `as ${declared}` : `by ${who.replace(", in Slack", " in Slack")}`}` : declared ? `as ${declared}` : who;   // a declaration reads "as" everywhere (Work's ended line says the same)
}
/** The item page's recorded answer (and a delegated decision) with the page's names. @param {any} i @param {any} d the item read */
export const itemAnswerHtml = (i, d, named = itemNames(i, d?.history ?? [])) => recordedAnswerHtml(i, named);   // the same set as its History and Ending
export function recordedAnswerHtml(i, named = itemNames(i)) {
  const d = i.delegatedDecision;
  let delegated = /** @type {unknown} */ ("");
  if (d) {
    const lines = d.choices.map((q) => {
      const o = Array.isArray(q.options) ? q.options.find((x) => x.id === q.chosen) : null;
      return o ? `${q.question}: ${o.label}` : null;
    });
    const text = lines.length && lines.every(Boolean) ? lines.join("\n") : "An answer was recorded, but its details aren’t available.";
    delegated = html`<section aria-label="Delegated decision"><span class="lab">Decided</span><p class="sub">${delegatedBy(d, named)}${d.at ? ` · ${when(d.at)}` : ""}</p><div style="white-space:pre-wrap">${text}</div>${d.reason ? html`<p>${d.reason}</p>` : ""}</section>`;
    if (!i.ask?.recorded && !i.ask?.answers) return delegated;
  }
  const r = i.ask?.recorded;
  const text = recordedAnswerText(i) ?? "An answer was recorded, but its details aren’t available.";
  // An ask this person answered for someone else (Decided): "For Sam · answered by you in Slack".
  const line = recordedAnswerAttribution(i, named);
  return html`${delegated}<section aria-label="Recorded answer"><span class="lab">Answered</span>${r ? html`<p class="sub">${line}${r.at ? ` · ${when(r.at)}` : ""}</p>` : ""}<div style="white-space:pre-wrap">${text}</div></section>`;
}
export const stateChip = (i) => {
  const k = i.assignee?.kind === "you" && !i.fyi && i.open ? "hot" : i.state === "blocked" ? "wait" : i.state === "in-progress" ? "ok" : "";
  const words = i.assignee?.kind === "you" && !i.fyi && i.open ? "Needs you" : i.stateWords ?? `“${i.state || "?"}” (unknown state)`;
  return html`<span class="chip ${k}">${words}</span>`;
};
export const refc = (r) => (r?.ref ? html`<span class="refc" title="Reference: the shorthand you and the agents use">${r.ref}</span>` : "");

// An ENDED item's Who is who ended it, never its addressee (an item withdrawn by an agent used to read "you"). In order: a recorded answer names its answerer ("· answered"); else Core's closing step (server closersFor) names
// who closed it and how (canceled, replaced, declined, raised); an identity Core didn't stamp reads "someone", as in the item's history.
// Not read in time: an item addressed to the viewer reads "to you · not answered" (or "· ended" when the row didn't carry its answers), muted,
// never "you" as the doer; anyone else's reads "to <name> · ended", muted, never the bare addressee.
const ENDED = new Set(["done", "canceled", "failed", "denied"]);
// One meaning, one word: Core's 'canceled' reads "canceled" (the slice page says "Canceled:"; "Withdrawn" is the
// Needs you layer for a card the person set aside).
const CLOSE_HOW = { canceled: "canceled", superseded: "replaced", denied: "declined", escalation: "raised" };
// said: words the line already shows (Home's Latest leads with the state), so "canceled, X · canceled" doesn't repeat itself.
const howHtml = (r, said) => (CLOSE_HOW[r] && CLOSE_HOW[r] !== said ? html` <span class="sub" style="display:inline">· ${CLOSE_HOW[r]}</span>` : "");
// A doer Core didn't record reads a muted "not recorded" (the "Not reported" pattern), never "someone", which
// reads like a hidden person.
export const NOT_RECORDED_WHO = "not recorded";
const doerHtml = (w) => (w === "you" ? html`<b style="font-weight:600">you</b>` : w === "someone" ? html`<span class="muted">${NOT_RECORDED_WHO}</span>` : w);
export function endedWhoHtml(q, said, named = null) {
  const rec = q.ask?.recorded;
  const declared = declaredAnswerer(q);
  if (declared) return html`as ${doerHtml(declared)} <span class="sub" style="display:inline">· answered</span>`;
  // Answered in the network's Needs you: by whom the network said ("Pat Doe · answered on the network"), never the seat that recorded it.
  if (rec?.via === "network") { const w = networkAnswerer(rec); return html`${w ? html`${doerHtml(w)} ` : ""}<span class="sub" style="display:inline">· answered on the network</span>`; }
  if (rec?.by) { const w = actorWords(rec.by, rec.provenance, rec.via);
    // An agent that answered reads apart from a namesake on the page, as Live names it (a person's answer never gets a team).
    const apart = w !== "someone" && named && partyAddress(rec.by) ? named(partyAddress(rec.by)) : "";
    if (apart.includes(" · ")) return html`<span title="${partyAddress(rec.by)}">${apart}</span> <span class="sub" style="display:inline">· answered</span>`;
    if (w !== "someone") return html`${doerHtml(w)} <span class="sub" style="display:inline">· answered</span>`; }
  if (q.closer?.actor) {
    const w = actorWords(q.closer.actor, q.closer.provenance), seat = provenSeat(q.closer.actor, q.closer.provenance);
    // A seat that closed it reads apart from a namesake on the page, as Live names it.
    const apart = seat && w === seat && named && q.closer.actor.address ? named(q.closer.actor.address) : "";
    return html`${seat && w === seat ? html`<span title="${q.closer.actor.address}">${apart.includes(" · ") ? apart : w}</span>` : doerHtml(w)}${howHtml(q.closer.reason, said)}`;
  }
  // Say what happened. "not answered" only when the row carried Core's answers and there were none (answersRead);
  // otherwise it's only known that it ended.
  // answersRead says the row CARRIED answers, not that there were none. An answer whose identity Core didn't stamp
  // (rec.by reads "someone"), or humanAnswers / a delegated decision with no answers[] entry, is still answered: never "not answered".
  const answered = !!(rec || (q.ask?.answers && Object.keys(q.ask.answers).length) || q.delegatedDecision);
  if (answered) return html`<span class="muted">${NOT_RECORDED_WHO}</span> <span class="sub" style="display:inline">· answered</span>`;
  if (q.assignee?.kind === "you") return html`<span class="muted">to you · ${q.answersRead ? "not answered" : "ended"}</span>`;
  // Never the bare addressee, as if they did it. Say it was theirs and that it ended.
  return html`<span class="muted">to ${whoHtml(q.assignee, named)} · ${q.answersRead ? "not answered" : "ended"}</span>`;   // the same rule as "to you"
}

/** A row's Who (the Work tables, old and v2): an ended item's who ended it; a handed-on one where it went; else its assignee. byId: the
 *  list's items by id (a hand-on's next item, when it's in the same list). `you` draws "you" (the v2 table puts the person's mark first). */
export function whoCell(q, byId = new Map(), you = html`<b style="font-weight:600">you</b>`, named = null) {
  // A hand-on Core closed as 'done' reads like a 'handed-off' one: Who is where it went, the next item's owner when
  // that item is in this list.
  const onward = q.handedTo ?? (q.nextItem ? byId.get(q.nextItem)?.assignee ?? null : null);
  const arrow = (to) => html`<span class="muted">→ ${to.kind === "you" ? "you" : whoHtml(to, named)}</span>`;
  return q.state === "handed-off" ? (onward ? arrow(onward) : html`<span class="muted">${whoHtml(q.assignee, named)}</span>`)
    : q.nextItem && onward ? arrow(onward)
    : ENDED.has(q.state) ? endedWhoHtml(q, undefined, named) : q.assignee?.kind === "you" ? you : whoHtml(q.assignee, named);
}
/** whoWords, with a namesake on the page read apart (named: listNames). For a line built as plain text. @param {any} w @param {any} named */
export const namedWords = (w, named = null) => { const a = partyAddress(w), n = a && named ? named(a) : ""; return n.includes(" · ") ? n : whoWords(w); };
/** Live's namesOf over any parties: a party object (partyAddress) or an address string. @param {any[]} parties */
export const namesFor = (parties) => namesOf(parties.map((w) => (typeof w === "string" ? w : partyAddress(w))).filter(Boolean));
/** One item's parties: who sent it, has it, it went on to, answered it, closed it, and every step's actor. @param {any} q @param {any[]} [steps] */
export const partiesOf = (q, steps = []) => [q?.from, q?.asker, q?.assignee, q?.handedTo, q?.ask?.recorded?.by, q?.closer?.actor, q?.delegatedDecision?.by, ...steps.map((h) => h?.actor)];
/** The names on one item's own page: its parties (its history's actors too), so an item from builder1@studio to builder1@lab reads apart
 *  by itself. @param {any} i @param {any[]} [history] */
export const itemNames = (i, history = []) => namesFor(partiesOf(i, history ?? []));
/** The names for one list's agents: Live's namesOf over every party of its items (sender, assignee, hand-on, answerer, closer), the set
 *  Live names over, so a row reads as Live reads it beside it. @param {any[]} items */
export const listNames = (items) => namesFor(items.flatMap((q) => partiesOf(q)));
/** The Work table's Where words. */
export const WHERE_WORDS = Object.freeze({ none: "not in a slice", continued: "continued in" });
/** The Work table (design: qtable). rows: items. ctx: for links. Rows are keyed by item id, so a redraw updates them in place. */
export function table(rows, ctx, { selected = "", empty = "Nothing here.", named: pageNamed = null } = {}) {
  // A network request handed on to an item in a slice used to read 'not in a slice' beside that item.
  // When the next item is in this same list, a handed-on row says where the work continued.
  const byId = new Map(rows.map((r) => [r.id, r])), named = pageNamed ?? listNames(rows);
  const sliceHtml = (s) => html`<span class="row" style="gap:6px;flex-wrap:nowrap;white-space:nowrap">${gi("slice")}${s}</span>`;
  const where = (q) => { if (q.slice) return sliceHtml(q.slice);
    const next = q.nextItem ? byId.get(q.nextItem) : null;   // nextItem is set only on a handed-on item (either of Core's shapes)
    return next?.slice ? html`<span class="sub" style="display:inline">${WHERE_WORDS.continued} </span>${sliceHtml(next.slice)}` : html`<span class="sub" style="display:inline">${WHERE_WORDS.none}</span>`; };
  const who = (q) => whoCell(q, byId, undefined, named);
  const tr = (q) => html`<tr data-item="${q.id}" class="${selected === q.id ? "sel" : ""}"><td><a class="row" style="gap:8px;flex-wrap:nowrap;align-items:flex-start" href="${ctx.href({ item: q.id })}">${gi("item")}<span><b style="font-weight:500">${q.title ? titleHtml(q.title) : "(no summary)"}</b>${q.tour ? html` ${tourChip(q)}` : ""}${q.reference ? html` ${refc(q.reference)}` : ""}${q.from?.kind === "person" ? html`<span class="sub">from ${whoWords(q.from)}</span>` : ""}${q.network ? html`<span class="sub">${netFromHtml(q.network)}</span>` : ""}${lu(q, "show-p")}</span></a></td>${[
    html`<td>${stateChip(q)}${stepHtml(q)}${q.blockedOn ? ((b) => html`<span class="sub">on ${b?.kind === "item" ? "another item" : b?.words ? keyWords(String(b.words).trim()) : blockerLabel(b?.kind)}</span>`)(blockerOf(q.blockedOn)) : ""}</td>`,
    // A handed-on row reads as history: its plain (Done-like) 'Handed on' chip, and Who is where it went.
    html`<td class="hide-p">${who(q)}</td>`,
    html`<td class="hide-p muted">${where(q)}</td>`,
    html`<td class="hide-p muted">${lu(q)}</td>`]}</tr>`;
  // Every Work list is newest first, said out loud, with a switch to oldest first (this tab
  // remembers it); a time that isn't recorded sorts last either way.
  const sorted = [...rows].sort((a, b) => byNewest(a.updatedAt, b.updatedAt));
  if (ORDER.oldest) { const timed = sorted.filter((q) => Number.isFinite(Date.parse(q.updatedAt ?? ""))); sorted.splice(0, timed.length, ...timed.reverse()); }
  const keys = rowKeys(sorted);
  return html`${rows.length > 1 ? orderLine() : ""}<div class="card tblw"><table class="tbl qtbl"><thead><tr><th>Item</th><th>State</th><th class="hide-p">Who</th><th class="hide-p">Where</th><th class="hide-p">Last updated</th></tr></thead><tbody>${rows.length ? repeat(sorted, (q, i) => keys[i], tr) : html`<tr><td colspan="5" class="muted">${empty}</td></tr>`}</tbody></table></div>`;
}
/** Stable, unique row keys: the item's id; a repeated or missing id gets its place among its twins. */
export function rowKeys(rows) {
  const seen = new Map();
  return rows.map((q) => { const id = `id:${q?.id ?? ""}`, n = seen.get(id) ?? 0; seen.set(id, n + 1); return n ? `${id}#${n}` : id; });
}
/** A keyed list: rows keyed by `key(x)` (unique even when two are alike), drawn by `row(x)`, so a redraw keeps each row's nodes. */
export const keyed = (xs, key, row) => { const keys = rowKeys(xs.map((x) => ({ id: key(x) }))); return repeat(xs, (x, i) => keys[i], row); };
// When an item last changed, in the viewer's time ("4 min ago", "Yesterday 9:12 PM", "Nov 18"), the full time on hover; on a phone it sits
// under the title (cls "show-p"), since the column is hidden there.
function lu(q, cls = "") {
  const u = lastUpdated(q.updatedAt);
  if (cls) { const t = u.text === "Not recorded" ? "not recorded" : u.text;
    return u.full ? html`<span class="sub ${cls}" title="${u.full}">Last updated ${t}</span>` : html`<span class="sub ${cls}">Last updated ${t}</span>`; }
  return u.full ? html`<span title="${u.full}">${u.text}</span>` : html`<span data-untimed>${u.text}</span>`;
}
/** This tab's order for every Work list (newest first unless the person switched it); the v2 list's Order select sets it too. */
export const ORDER = { oldest: false };
const orderWords = () => (ORDER.oldest ? "Oldest first" : "Newest first");
const switchWords = () => (ORDER.oldest ? "Newest first" : "Oldest first");
const orderLine = () => html`<p class="sub wk-order" style="margin:0 0 6px">${orderWords()} · <button class="or-link" type="button" data-wk-order>${switchWords()}</button></p>`;
// The switch re-sorts the list on the page (the same rows, the other way round) and is kept for this tab's later lists. It moves the drawn
// rows (each with its template markers, so the rows stay where lit-html put them) and changes the two words in place.
if (typeof document !== "undefined") document.addEventListener("click", (e) => {
  const b = /** @type {Element} */ (e.target)?.closest?.("[data-wk-order]"); if (!b) return;
  ORDER.oldest = !ORDER.oldest;
  const line = b.closest(".wk-order"), body = line?.nextElementSibling?.querySelector("tbody"); if (!body) return;
  const trs = [...body.children], timed = trs.filter((r) => !r.querySelector("[data-untimed]"));
  const range = (r) => [r.previousSibling?.nodeType === 8 ? r.previousSibling : null, r, r.nextSibling?.nodeType === 8 ? r.nextSibling : null].filter(Boolean);
  const untimed = trs.find((x) => x.querySelector("[data-untimed]")), before = untimed ? range(untimed)[0] : null;
  for (const nodes of timed.reverse().map(range)) for (const n of nodes) body.insertBefore(n, before);
  const text = (el, words) => { const t = [...el.childNodes].find((n) => n.nodeType === 3 && n.data.trim()); if (t) t.data = words; };
  text(line, orderWords()); text(b, switchWords());
});

/** Tags under an item: reference, workstream, mission, slice, holds up N. */
// hideRef: a page that draws the ref as its own copy chip (Needs you v2) leaves it out here.
export function tagline(i, ctx, { hideStream = false, hideRef = false } = {}) {
  if (hideStream && hideRef && !i.mission && !i.slice && !i.holdsUp) return "";
  return html`<span class="tagline">${hideRef ? "" : refc(i.reference)}${i.stream && !hideStream ? html`<span class="tagx">${i.stream.name}</span>` : ""}${[
    i.mission ? html`<a class="tagx" href="${ctx.href({ work: { mission: i.mission } })}" title="Mission">${gi("mission")}${i.mission}</a>` : "",
    i.slice ? html`<a class="tagx" href="${ctx.href({ work: { slice: i.slice } })}" title="Slice">${gi("slice")}${i.slice}</a>` : "",
    i.holdsUp ? html`<span class="blk">Holds up ${i.holdsUpBounded ? "100 or more items" : i.holdsUp === 1 ? "1 item" : `${i.holdsUp} items`}</span>` : ""]}</span>`;
}

// Plain text with links: only http(s) URLs become links; everything else is text (bodies are never HTML).
export function textHtml(s) {
  const link = (u) => html`<a class="or-link" href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`;
  const line = (l) => { const out = []; let at = 0; for (const m of l.matchAll(/https?:\/\/\S+/g)) { out.push(l.slice(at, m.index), link(m[0])); at = m.index + m[0].length; } out.push(l.slice(at)); return out; };
  return html`${String(s ?? "").split(/\n{2,}/).map((p) => html`<p>${p.split("\n").map((l, i) => html`${i ? html`<br>` : ""}${line(l)}`)}</p>`)}`;
}

/** A random operation id for one intended answer (kept for its retries). */
export const opId = () => { const a = new Uint8Array(12); crypto.getRandomValues(a); return "op-" + [...a].map((x) => x.toString(16).padStart(2, "0")).join(""); };

/** Load a place's stylesheet once. */
export function styles(href) {
  if (typeof document === "undefined" || !document.querySelector) return;   // drawn outside a page (a test's fake element): nothing to load
  if (document.querySelector(`link[data-place-css="${href}"]`)) return;
  const l = document.createElement("link"); l.rel = "stylesheet"; l.href = versioned(href); l.dataset.placeCss = href; document.head.appendChild(l);
}
/** The stylesheet's URL with its content hash from the page (server/host.mjs indexHtml), so a cache never serves an old one; as is without it. */
function versioned(href) {
  const hit = (document.querySelector('meta[name="openrig-place-css"]')?.getAttribute("content") ?? "").split(" ").find((x) => x.startsWith(href + "="));
  return hit ? `${href}?v=${hit.slice(href.length + 1)}` : href;
}
