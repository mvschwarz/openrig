// @ts-check
// Work › Missions and Services (words as designed). Read only.
// A service is a standing responsibility others rely on, read for health, never for completion: who owns it, how much is open, how old the
// oldest is, what needs you, what's stuck (Core's own pickup judgement) and the last thing that happened. There is deliberately no green:
// Studio can't tell that a service works, only that nothing is waiting. Missions keep today's views.
// Every part is a lit-html template (shell/tpl.mjs), escaped by default; table rows are keyed so a redraw updates
// them in place.
import { lastUpdated } from "../../shell/times.mjs";
import { html, nothing } from "../../shell/tpl.mjs";
import { pairedNow } from "../../shell/paired.mjs";   // other machines paired: an empty view here isn't the fleet's, so no empty-success line
// The service lists' "When": the same words as every Work list (see web/shell/times.mjs), the full time on hover.
const luCell = (iso) => { const u = lastUpdated(iso); return html`<span title="${u.full || nothing}">${u.text}</span>`; };
import { age, tourChip, tourLine, keyed, titleHtml, namedWords, listNames } from "./view.mjs";
import { whereWords } from "./plan.mjs";
const UNREAD_NOTE = { missions: "Some projects can't be read right now, so their missions aren't listed.", services: "Some projects can't be read right now, so their services aren't listed." };
/** The overview's line for projects that couldn't be read: each one named with the host's reason and where its copies are, when the host
 *  said; else the one general line. @param {boolean} failed @param {{ id: string, why: string, places: string[] }[]} unread
 *  @param {string} general */
const unreadTpl = (failed, unread, general) => (!failed ? "" : unread.length
  ? html`<div class="wk-unreadprojects" role="note">${unread.map((u) => html`<p class="sub"><b>${u.id}</b> couldn't be read: ${u.why}</p>${u.places.length ? html`<ul class="wk-unreadplaces">${u.places.map((pl) => html`<li>${pl}</li>`)}</ul>` : ""}`)}</div>`
  : html`<p class="sub" role="note">${general}</p>`);

const seat = (a) => String(a ?? "").split("@")[0];
/** A seat's name, read apart from a namesake on the page (named: Live's one rule). @param {unknown} a @param {any} [named] */
const seatName = (a, named = null) => { const n = a && typeof named === "function" ? named(String(a)) : ""; return n.includes(" · ") ? n : seat(a); };
const seatHtml = (a, named = null) => (a ? html`<span title="${a}">${seatName(a, named)}</span>` : html`<span class="muted">not recorded</span>`);
/** A recorded seat as a page party, for the page's one set of names. @param {unknown} a */
const asParty = (a) => ({ from: typeof a === "string" && a ? { kind: "unknown", address: a } : null });
const isDays = (t) => !!t && !/^(just now|\d+ (min|h))$/.test(t);
/** '14 min ago', '3 h ago', '2 d ago', 'Nov 16'. */
export const ago = (iso) => { const a = age(iso); return !a ? "" : a === "just now" || !/^\d/.test(a) ? a : `${a} ago`; };
const STATUS = { paused: html`<span class="chip wait">Paused</span>`, proposed: html`<span class="chip">Proposed</span>`, retired: html`<span class="chip">Retired</span>` };
export const statusChip = (s) => STATUS[s?.status] ?? "";
/** The hover says why, from Core's own judgement on the row. */
export function stuckWords(st) {
  if (!st) return "Something is stuck";
  const a = age(st.since);
  return st.kind === "stalled" ? (a ? `Stuck: claimed ${a} ago, no progress since` : "Stuck: claimed, no progress since")
    : st.kind === "unclaimed" ? (a ? `Stuck: nobody has picked it up in ${a}` : "Stuck: nobody has picked it up")
    : a ? `Stuck: blocked, no change in ${a}` : "Stuck: blocked, no change in over a day";
}
/** Orange: something in it needs you. Red: something is stuck (it wins). Nothing when nothing is waiting. */
export function flagDot(h) {
  if (!h || h.known === false) return "";
  if (h.stuck) return html`<span class="dot bad" title="${stuckWords(h.stuckFirst)}"></span>`;
  return h.needsYou ? html`<span class="dot hot" title="Needs you"></span>` : "";
}
const NK = html`<span class="muted">not known</span>`;
// When the open rows' backstops couldn't be read, "stuck" isn't known, so it's said once, never shown as none.
const STUCK_UNKNOWN = "Studio couldn't check whether open items are past their pickup deadline, so some stuck items may not be marked.";
const openCell = (h) => (h?.known === false ? NK : h?.open ? String(h.open) : html`<span class="muted">0</span>`);
const oldestCell = (h) => { if (h?.known === false) return NK; const a = h?.oldest ? age(h.oldest) : ""; return a ? html`<span class="${isDays(a) ? "old" : ""}">${a}</span>` : html`<span class="muted">—</span>`; };
// Items that name a service but no project can't be attributed, so they aren't counted; the counts
// Studio can read stay, with a plain line saying how many were left out, instead of "not known" for the whole service.
const noProjectWords = (n) => `${n} ${n === 1 ? "item" : "items"} without a project`;
const NP_WHY = "These items name this service but not its project, so Studio can't tell they belong here. They aren't counted until they're labelled with the project.";
const noProjectLine = (h) => (h?.known !== false && h?.noProject > 0 ? html`<span class="what" title="${NP_WHY}">${noProjectWords(h.noProject)}</span>` : "");
const noProjectNote = (h, where) => (h?.known !== false && h?.noProject > 0 ? html`<p class="sub" role="note">${`${noProjectWords(h.noProject)} ${h.noProject === 1 ? "isn't" : "aren't"} counted here: ${h.noProject === 1 ? "it names" : "they name"} this ${where} but not its project.`}</p>` : "");
const lastCell = (h) => (h?.known === false ? NK : h?.last ? html`${luCell(h.last.at)}<span class="what">${h.last.title ?? "(no summary)"}</span>` : html`<span class="muted">Nothing recorded yet</span>`);

/** The health rows of the Services overview and a project page: one per service. */
export function serviceRows(services, ctx, { intent = true } = {}) {
  const named = listNames(services.flatMap(({ m }) => [asParty(m.service?.owner), asParty(m.service?.standby)]));   // the table's owners, one set
  return keyed(services, ({ m, project }) => `${project ?? ""}/${m.id}`, ({ m, project }) => { const s = m.service ?? { known: false }, to = ctx.href({ work: { mission: m.id, project } });
    return html`<tr data-href="${to}"><td data-l="Service"><span class="nmcell"><a href="${to}">${m.title ?? m.id}</a>${flagDot(s)}${statusChip(s)}${tourChip(m)}</span>${intent && m.intent ? html`<span class="what">${m.intent}</span>` : ""}${noProjectLine(s)}</td>${[
      html`<td data-l="Owner">${seatHtml(s.owner, named)}${s.standby ? html`<span class="what">standby ${seatName(s.standby, named)}</span>` : ""}</td>`,
      html`<td class="num" data-l="Open">${openCell(s)}</td><td class="num" data-l="Oldest open">${oldestCell(s)}</td><td data-l="Last activity">${lastCell(s)}</td>`]}</tr>`; });
}
const HEAD = (first) => html`<thead><tr><th>${first}</th><th>Owner</th><th>Open</th><th>Oldest open</th><th>Last activity</th></tr></thead>`;
export const servicesTable = (rows, first = "Service") => html`<div class="card tblw"><table class="tbl wsvc">${HEAD(first)}<tbody>${rows}</tbody></table></div>`;
const summary = (cells) => html`<div class="wsum">${cells.map(([k, v, cls]) => html`<div><span class="sub">${k}</span><b class="${cls ?? ""}">${v}</b></div>`)}</div>`;

/** Every service, by project. `groups`: [{ project, title, services: [mission] }]. */
export function servicesOverview(groups, ctx, { failed = false, unread = /** @type {{ id: string, why: string, places: string[] }[]} */ ([]) } = {}) {
  const live = groups.map((g) => ({ ...g, services: g.services.filter((m) => m.service?.status !== "retired") })).filter((g) => g.services.length);
  const retired = groups.flatMap((g) => g.services.filter((m) => m.service?.status === "retired").map((m) => ({ m, project: g.project })));
  const all = live.flatMap((g) => g.services), known = all.every((m) => m.service?.known !== false);
  const total = (k) => all.reduce((n, m) => n + (m.service?.[k] ?? 0), 0);
  const you = total("needsYou"), stuck = all.filter((m) => m.service?.stuck).length, stuckKnown = all.every((m) => m.service?.stuckKnown !== false);
  const rows = keyed(live, (g) => g.project, (g) => html`<tr class="grp"><td colspan="5">${g.title}</td></tr>${serviceRows(g.services.map((m) => ({ m, project: g.project })), ctx)}`);
  return html`<div class="wl" style="max-width:1040px"><div><span class="lab">Work</span><h2 class="t" style="margin-top:4px">Services</h2><p class="intent">Standing responsibilities others rely on. Items finish; a service keeps going.</p></div>${[
    all.length ? html`${summary([["Services", String(all.length)], ["Open items", known ? String(total("open")) : "—"], ["Need you", known ? String(you) : "—", you ? "hot" : ""], ["Stuck", known && (stuckKnown || stuck) ? String(stuck) : "—", stuck ? "bad" : ""]])}${servicesTable(rows)}<p class="foot">Grouped by project. An orange dot means something in it needs you; red means something is stuck.</p>`
      : pairedNow(ctx) ? "" : html`<p class="sub">No services yet. A mission whose SPEC.md says <code>workshape: service</code> is listed here.</p>`,
    retired.length ? html`<details class="wk-more"><summary class="lnk">Retired (${retired.length})</summary>${servicesTable(serviceRows(retired, ctx))}</details>` : "",
    unreadTpl(failed, unread, UNREAD_NOTE.services),
    !known ? html`<p class="sub" role="note">Some services' work couldn't be read completely, so their numbers aren't shown.</p>` : "",
    known && !stuckKnown ? html`<p class="sub" role="note">${STUCK_UNKNOWN}</p>` : ""]}</div>`;
}

const DOCS = { "POLICY.md": ["Policy", "How items are routed and how fast"], "RUNBOOK.md": ["Runbook", "How to operate it"],
  "REGISTER.md": ["Register", "Changes made in a hurry, and how to undo each"], "NOTES.md": ["Notes", "The working record"], "SPEC.md": ["Spec", "What it’s for, who relies on it"] };
const AREA_DOC = { "SPEC.md": ["Spec", "What this area is for"] };
const dayWords = (iso) => { const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return ""; const d = new Date(t); return `${d.getDate()} ${d.toLocaleDateString("en-GB", { month: "short" })}`; };   // day first, "3 Dec"
/** A document card's plain click: read it in the drawer beside the page; anything else (a new tab, a window) follows its Files link. */
export const peekDoc = (/** @type {MouseEvent} */ e, /** @type {any} */ file, /** @type {any} */ ctx) => {
  if (typeof ctx?.peek !== "function" || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault(); ctx.peek({ file });
};
function docsHtml(docs, folder, ctx, labels = DOCS) {
  const cards = (docs ?? []).map((d) => { const [t, sub] = labels[d.name] ?? DOCS[d.name] ?? [d.name, ""];
    // A mission's or service's Notes or Spec opens beside the page, in the one drawer (its head links to Files), so reading it
    // never leaves the page. A modified click (new tab, window) still opens it in Files.
    return html`<a class="wdoc" href="${ctx.href({ file: d.file })}" data-doc-peek @click=${(/** @type {MouseEvent} */ e) => peekDoc(e, d.file, ctx)}><b>${t}</b><span class="sub">${sub}</span>${d.updated ? html`<span class="lab">Updated ${dayWords(d.updated)}</span>` : ""}</a>`; });
  const dir = folder ? html`<a class="wdoc" href="${ctx.href({ file: folder })}"><b>Its folder</b><span class="sub">Everything, as files</span></a>` : "";
  return cards.length || dir ? html`<h3 class="h3s">How it runs</h3><div class="wdocs">${cards}${dir}</div>` : "";
}
const stateChipOf = (i) => { const w = i.stateWords ?? i.state ?? ""; const k = i.kind === "you" || /needs you/i.test(w) ? "hot" : i.state === "done" ? "ok" : i.state === "blocked" ? "wait" : "";
  return w ? html`<span class="chip ${k}">${w}</span>` : ""; };
const itemLink = (i, ctx) => html`<a href="${ctx.href({ item: i.id })}"><b style="font-weight:500">${i.title ?? "(no summary)"}</b></a>`;

/** A time as the viewer reads a schedule: "Fri 9:00 AM" this week, "Tue 6 Jan 9:00 AM" further out. */
export function nextWords(iso, now = Date.now()) {
  const d = new Date(iso ?? ""); if (Number.isNaN(d.getTime())) return "";
  const far = d.getTime() - now > 6 * 86_400_000;
  return d.toLocaleString([], { weekday: "short", ...(far ? { day: "numeric", month: "short" } : {}), hour: "numeric", minute: "2-digit" });
}
export const SCHEDULE_WORDS = Object.freeze({
  head: "Schedule",
  duty: (every) => `${every} duty`.toUpperCase(),
  next: (when) => `next ${when}`,
  state: { "on-schedule": "On schedule", late: "Late", stopped: "Stopped", missing: "Reminder not found", unknown: "Its schedule couldn't be read", unnamed: "No reminder named on its line", paced: "Paced by its wake window" },
  pacedBy: (w) => `at most ${w}`,
  specUnread: "Its schedule couldn't be read: Studio couldn't read this service's SPEC.md.",
  handledUnknown: "What it handled in the last day couldn't be counted: the work couldn't be read completely.",
  more: (n) => `${n} more ${n === 1 ? "duty isn't" : "duties aren't"} shown here.`,
  elsewhere: (machine) => `This service's schedule shows in ${machine}'s Studio.`,
  lateSince: (when) => `due ${when}`,
  unread: "Its reminder couldn't be read just now.",
  handled: (h) => `${h.day} handled in the last day · ${h.forYou} for you`,
  none: "No standing duty here names its reminder yet. A duty on a schedule shows here once its SPEC.md line names its reminder's id.",
  noneShown: "None of the duties shown here names its reminder yet. A duty on a schedule shows its clock once its SPEC.md line names its reminder's id.",
});
/** The service's schedule: each standing duty's clock (its reminder's), then what it handled in the last day. Exported for the tests. */
export function scheduleHtml(s, now = Date.now()) {
  const duties = Array.isArray(s?.duties) ? s.duties : null;
  if (!duties && !s?.handled && !s?.scheduleUnread && !s?.handledUnknown && !s?.scheduleOn) return "";
  const chip = (/** @type {any} */ d) => d.state === "on-schedule" ? "ok" : d.state === "late" || d.state === "missing" ? "bad" : "";
  const row = (/** @type {any} */ d) => html`<div class="wduty" data-duty-state=${d.known ? d.state : "unknown"}><span class="sub">${SCHEDULE_WORDS.duty(d.every ?? "Standing")}</span>
    <b style="font-weight:500">${d.words}</b>${d.known === false ? html`<span class="sub">${SCHEDULE_WORDS.unread}</span>`
      : html`${d.next && d.state === "on-schedule" ? html` <span class="sub">${SCHEDULE_WORDS.next(nextWords(d.next, now))}</span>` : ""}${
        d.state === "late" ? html` <span class="sub">${SCHEDULE_WORDS.lateSince(nextWords(d.lateSince, now))}</span>` : ""}${
        d.state === "paced" && d.pacedBy ? html` <span class="sub">${SCHEDULE_WORDS.pacedBy(d.pacedBy)}</span>` : ""} <span class="chip ${chip(d)}">${SCHEDULE_WORDS.state[d.state] ?? d.state}</span>`}</div>`;
  // Every duty is listed (or counted past the first twelve), named or not; the setup note is added when none shown names a reminder.
  const named = duties?.some((d) => d.state !== "unnamed");
  return html`<h3 class="h3s">${SCHEDULE_WORDS.head}</h3>${s.scheduleOn ? html`<p class="sub">${SCHEDULE_WORDS.elsewhere(s.scheduleOn)}</p>`
      : s.scheduleUnread ? html`<p class="sub" role="note">${SCHEDULE_WORDS.specUnread}</p>`
      : duties ? html`${duties.length ? html`<div class="wduties">${duties.map(row)}</div>` : ""}${
        s.dutiesMore ? html`<p class="sub">${SCHEDULE_WORDS.more(s.dutiesMore)}</p>` : ""}${!named ? html`<p class="sub">${s.dutiesMore ? SCHEDULE_WORDS.noneShown : SCHEDULE_WORDS.none}</p>` : ""}` : ""}${
    s.handled ? html`<p class="sub" data-handled>${SCHEDULE_WORDS.handled(s.handled)}</p>` : s.handledUnknown ? html`<p class="sub" role="note">${SCHEDULE_WORDS.handledUnknown}</p>` : ""}`;
}

/** A service's health view. `plan`: the mission plan (its `service` and `slices`). */
export function servicePage(plan, ctx) {
  const m = plan.mission, s = m.service ?? { known: false }, project = m.project ?? null;
  const areas = (plan.slices ?? []).filter((x) => !x.proposed && x.area);
  // One set for the page (Live's one rule): its owner and standby, its areas' owners, its asks and its Lately rows, so an agent reads the same
  // in each.
  const attention = s.attention ?? [], lately0 = s.lately ?? [], named = listNames([asParty(s.owner), asParty(s.standby), ...areas.map((/** @type {any} */ x) => asParty(x.area?.owner)),
    ...attention, ...lately0.map((/** @type {any} */ x) => ({ from: x.who }))]);
  const facts = [html`<span>Owner <b>${seatHtml(s.owner, named)}</b></span>`, s.standby ? html`<span>Standby <b>${seatHtml(s.standby, named)}</b></span>` : "",
    s.reliedOnBy?.length ? html`<span>Relied on by <b>${s.reliedOnBy.join(", ")}</b></span>` : ""];
  const asks = keyed(attention, (a) => a.id, (a) => html`<a class="wask ${a.kind === "stuck" ? "stuck" : ""}" href="${ctx.href({ item: a.id })}"><span class="chip ${a.kind === "stuck" ? "bad" : "hot"}" title="${a.kind === "stuck" ? stuckWords(a.stuck) : nothing}">${a.kind === "stuck" ? "Stuck" : "Decide"}</span>${
    html`<span class="grow"><b style="font-weight:500">${a.title ?? "(no summary)"}</b><span class="sub">${[a.area, a.from ? `from ${namedWords(a.from, named)}` : null, a.createdAt ? age(a.createdAt) : null].filter(Boolean).join(" · ")}</span>${a.kind === "stuck" ? html`<span class="sub">${stuckWords(a.stuck)}</span>` : ""}</span><span class="lab">Open</span>`}</a>`);
  const areaTo = (x) => ctx.href({ work: { slice: x.id ?? x.key, mission: m.id, ...(project ? { project } : {}), ...(x.id ? {} : { folder: true }) } });
  const areaRow = (x) => { const a = x.area, to = areaTo(x);
    return html`<tr data-href="${to}"><td data-l="Area"><span class="nmcell"><a href="${to}">${x.title ?? x.key}</a>${flagDot(a)}</span>${noProjectLine(a)}</td><td data-l="Owner">${seatHtml(a.owner, named)}</td>${
      html`<td class="num" data-l="Open">${openCell(a)}</td><td class="num" data-l="Oldest open">${oldestCell(a)}</td><td data-l="Last activity">${lastCell(a)}</td>`}</tr>`; };
  // Items filed on the service itself, not in an area, get their own row so nothing goes missing; a service with no areas is all one row.
  const loose = s.loose ?? { count: 0 };
  // The row names its open items (the first three), so 'Not in an area: 1 open' says which one is open.
  const looseItems = (h) => (h.openItems ?? []).length ? html`<span class="sub" data-loose-items>${(h.openItems ?? []).map((i, n) => html`${n ? ", " : ""}<a href="${ctx.href({ item: i.id })}">${i.title ?? "(no summary)"}</a>`)}${(h.open ?? 0) > (h.openItems ?? []).length ? ` and ${(h.open ?? 0) - h.openItems.length} more` : ""}</span>` : "";
  const looseRow = (h) => html`<tr><td data-l="Area"><span class="nmcell"><span class="muted" style="font-weight:400">Not in an area</span>${flagDot(h)}</span>${looseItems(h)}</td><td data-l="Owner">${seatHtml(s.owner, named)}</td>${
    html`<td class="num" data-l="Open">${openCell(h)}</td><td class="num" data-l="Oldest open">${oldestCell(h)}</td><td data-l="Last activity">${lastCell(h)}</td>`}</tr>`;
  const rows = html`${keyed(areas, (x) => x.id ?? x.key, areaRow)}${!areas.length ? looseRow({ ...s, openItems: loose.openItems }) : loose.count ? looseRow({ ...loose, known: s.known }) : ""}`;
  const recent = s.lately ?? [];
  const lately = keyed(recent, (i) => i.id, (i) => html`<tr data-href="${ctx.href({ item: i.id })}"><td class="num" data-l="When">${luCell(i.at)}</td><td data-l="Where">${i.area ?? "The service"}<span class="what">${i.who ? namedWords(i.who, named) : ""}</span></td><td data-l="What">${itemLink(i, ctx)}</td><td data-l="State">${stateChipOf(i)}</td></tr>`);
  return html`<div><span class="lab">Service</span><h2 class="t" style="margin-top:4px">${m.title ?? m.id} ${statusChip(s)}</h2>${tourLine(m)}${m.intent ? html`<p class="intent">${m.intent}</p>` : ""}<div class="wfacts">${facts}</div></div>${[
    s.known === false ? html`<p class="sub" role="note">${plan.itemsWhy || "The work couldn't be read, so the numbers aren't shown."}</p>`
      : summary([["Open items", String(s.open ?? 0)], ["Oldest open", s.oldest ? age(s.oldest) : "—", isDays(age(s.oldest)) ? "old" : ""], ["Need you", String(s.needsYou ?? 0), s.needsYou ? "hot" : ""], ["Last activity", s.last ? luCell(s.last.at) : "—", "small"]]),
    s.known !== false && s.stuckKnown === false ? html`<p class="sub" role="note">${STUCK_UNKNOWN}</p>` : "", noProjectNote(s, "service"),
    scheduleHtml(s),
    attention.length ? html`<h3 class="h3s">Needs you</h3><div class="wasks">${asks}</div>${s.attentionMore ? html`<p class="sub">${`And ${s.attentionMore} more.`}</p>` : ""}` : "",
    html`<h3 class="h3s">Areas</h3>${servicesTable(rows, "Area")}`,
    html`<h3 class="h3s">Lately</h3>${recent.length ? html`<div class="card tblw"><table class="tbl wsvc"><thead><tr><th>When</th><th>Where</th><th>What</th><th>State</th></tr></thead><tbody>${lately}</tbody></table></div>`
      : html`<p class="sub">${s.known === false ? "The work couldn't be read." : "Nothing recorded in this service yet."}</p>`}`,
    docsHtml(s.docs, m.folder, ctx)]}<p class="foot">A service is never done: items finish, and the responsibility continues.</p>`;
}

/** An area, a part of a service with its own owner and runbook. `plan`: the slice plan (its `slice.area`, and the service mission). */
export function areaPage(plan, ctx) {
  const m = plan.mission, x = plan.slice, a = x.area ?? { known: false }, project = m.project ?? null;
  const items = a.items ?? [], open = items.filter((i) => i.open).sort((p, q) => Date.parse(p.createdAt ?? "") - Date.parse(q.createdAt ?? ""));
  const recent = [...items].filter((i) => i.updatedAt).sort((p, q) => Date.parse(q.updatedAt) - Date.parse(p.updatedAt)).slice(0, 8);
  const svc = ctx.href({ work: { mission: m.id, ...(project ? { project } : {}) } });
  const named = listNames([...items, asParty(a.owner)]);   // one set for the page (Live's one rule): its owner, open table and Lately read an agent the same
  const ageCell = (i) => { const t = age(i.createdAt); return t ? html`<span class="${isDays(t) ? "old" : ""}">${t}</span>` : html`<span class="muted">—</span>`; };
  const openRows = keyed(open, (i) => i.id, (i) => html`<tr data-href="${ctx.href({ item: i.id })}"><td data-l="Item">${itemLink(i, ctx)}${i.stuck ? html`<span class="what" style="color:var(--bad)">${stuckWords(i.stuck)}</span>` : ""}</td><td data-l="State">${stateChipOf({ ...i, kind: i.assignee?.kind === "you" && !i.fyi ? "you" : "" })}</td>${
    html`<td data-l="With">${namedWords(i.assignee, named)}</td><td class="num" data-l="Age">${ageCell(i)}</td>`}</tr>`);
  const lately = keyed(recent, (i) => i.id, (i) => html`<tr data-href="${ctx.href({ item: i.id })}"><td class="num" data-l="When">${luCell(i.updatedAt)}</td><td data-l="Who">${namedWords(i.assignee, named)}</td><td data-l="What">${itemLink(i, ctx)}</td><td data-l="State">${stateChipOf(i)}</td></tr>`);
  return html`<div><span class="lab">Area</span><h2 class="t" style="margin-top:4px">${x.title ?? x.key}</h2>${tourLine(x)}${x.intent ? html`<p class="intent">${x.intent}</p>` : ""}${
    html`<div class="wfacts"><span>Part of <b><a class="or-link" href="${svc}">${m.title ?? m.id}</a></b></span><span>Owner <b>${seatHtml(a.owner, named)}</b>${a.ownerFromService && a.owner ? html` <span class="muted">(the service’s)</span>` : ""}</span></div>`}</div>${[
    a.known === false ? html`<p class="sub" role="note">${x.itemsWhy || plan.itemsWhy || "The work couldn't be read, so the numbers aren't shown."}</p>` : "",
    a.known !== false && a.stuckKnown === false ? html`<p class="sub" role="note">${STUCK_UNKNOWN}</p>` : "", noProjectNote(a, "area"),
    // "Nothing open" only from a read that was complete; an unread area says only that it couldn't be read.
    html`<h3 class="h3s">Open</h3>${open.length ? html`<div class="card tblw"><table class="tbl wsvc"><thead><tr><th>Item</th><th>State</th><th>With</th><th>Age</th></tr></thead><tbody>${openRows}</tbody></table></div>` : a.known === false ? "" : html`<p class="sub">Nothing open.</p>`}`,
    html`<h3 class="h3s">Lately</h3>${recent.length ? html`<div class="card tblw"><table class="tbl wsvc"><thead><tr><th>When</th><th>Who</th><th>What</th><th>State</th></tr></thead><tbody>${lately}</tbody></table></div>` : a.known === false ? "" : html`<p class="sub">Nothing recorded in this area yet.</p>`}`,
    docsHtml(a.docs, x.folder, ctx, { ...DOCS, ...AREA_DOC })]}`;
}

/** Where a mission stands, for the overview's order: 0 something's stuck or needs you, 1 moving, 2 not started, 3 done (every slice proven,
 *  or shipped). */
export function missionRank(/** @type {any} */ m) {
  const h = m.health ?? {}, slices = (m.slices ?? []).filter((s) => !s.proposed);
  if (h.stuck || h.needsYou) return 0;
  const done = m.shape?.statusWords === "Shipped" || (slices.length > 0 && slices.every((s) => whereWords(s) === "Proven" || whereWords(s) === "Done"));
  return done ? 3 : h.open ? 1 : 2;
}
/** A mission's slices counted by where they are: "2 Building · 1 Planned · 1 Proven". */
export const sliceTally = (/** @type {any} */ m) => {
  // A slice the replay can't place at a past moment (missionAt's "unknown") is counted apart, as not placed (the note under the table says
  // why), never as no slices.
  const all = (m.slices ?? []).filter((/** @type {any} */ x) => !x.proposed), unplaced = all.filter((/** @type {any} */ x) => x.past === "unknown").length;
  const t = new Map(); for (const s of all.filter((/** @type {any} */ x) => x.past !== "unknown")) { const w = whereWords(s); t.set(w, (t.get(w) ?? 0) + 1); }
  return [...[...t].map(([w, n]) => `${n} ${w}`), ...(unplaced ? [`${unplaced} not placed`] : [])].join(" · ") || "No slices yet";
};
/** Work's opening view: every live mission, one row each, with its intent in one line, its slices by where they are, and what's stuck or
 *  needs you. Stuck and needs-you first, moving next, not started after, done last (folded). The card param is kept for callers.
 *  at: Live's replay on a past moment, the mission as it was then (live-work.mjs missionRowAt): its slices, no flags (nothing records what
 *  was stuck then) and its last move by the clock; each row keeps today's place, so nothing jumps while the night plays. */
export function missionsOverview(groups, ctx, card, { failed = false, unread = /** @type {{ id: string, why: string, places: string[] }[]} */ ([]), moving = /** @type {((m: any) => any) | null} */ (null), at = /** @type {((m: any) => any) | null} */ (null) } = {}) {
  const rows = groups.flatMap((g) => g.missions.filter((m) => !m.ended).map((m) => ({ m, project: g.project, projectTitle: g.title })))
    .sort((a, b) => missionRank(a.m) - missionRank(b.m) || String(a.m.title ?? a.m.id).localeCompare(String(b.m.title ?? b.m.id)));
  const live = rows.filter((r) => missionRank(r.m) < 3), done = rows.filter((r) => missionRank(r.m) === 3), many = groups.length > 1;
  const flags = (/** @type {any} */ m) => {
    const h = m.health ?? {}, noOne = (m.slices ?? []).filter((s) => s.run?.noOne && !s.proposed).length;
    return [h.stuck ? html`<span class="chip bad">${h.stuck} stuck</span>` : "", h.needsYou ? html`<span class="chip hot">${h.needsYou} need${h.needsYou === 1 ? "s" : ""} you</span>` : "",
      m.notInSlice ? html`<span class="chip">${m.notInSlice} not in a slice</span>` : "", noOne ? html`<span class="chip">${noOne} with no one on ${noOne === 1 ? "it" : "them"}</span>` : ""];
  };
  const row = (/** @type {any} */ r) => html`<tr data-mission=${r.m.id}><td><a class="lnk" href="${ctx.href({ work: { mission: r.m.id, project: r.project } })}"><b>${r.m.title ?? r.m.id}</b></a>${tourChip(r.m)}${
      many ? html`<span class="sub wk-mproj"><span class="wk-msep"> · </span>${r.projectTitle}</span>` : ""}${r.m.intent ? html`<span class="sub wk-mintent">${titleHtml(r.m.intent)}</span>` : ""}${
      r.m.ok === false ? html`<span class="sub" style="display:block">Can't be read (${r.m.why})</span>` : ""}</td>${at ? ((/** @type {any} */ p) => html`<td>${sliceTally(p)}</td><td><span class="muted">—</span></td>${moving ? html`<td class="lw-mv">${moving(r.m)}</td>` : ""}<td>${
      p.lastAt ? new Date(p.lastAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : html`<span class="muted">—</span>`}</td>`)(at({ ...r.m, project: r.m.project ?? r.project }))
      : html`<td>${sliceTally(r.m)}</td><td><span class="row" style="gap:6px;flex-wrap:wrap">${flags(r.m)}</span></td>${moving ? html`<td class="lw-mv">${moving(r.m)}</td>` : ""}<td>${ago(r.m.health?.last) || html`<span class="muted">—</span>`}</td>`}</tr>`;
  const table = (/** @type {any[]} */ xs) => html`<div class="card tblw wk-missionsw"><table class="tbl wk-missions"><thead><tr><th>Mission</th><th>Slices</th><th>Needs attention</th>${moving ? html`<th>Moving</th>` : ""}<th>Last moved</th></tr></thead><tbody>${keyed(xs, (r) => `${r.project}/${r.m.id}`, row)}</tbody></table></div>`;
  return html`<div class="wl" style="max-width:1040px"><div>${moving ? "" : html`<span class="lab">Work</span>`}<h2 class="t" style="margin-top:4px">Missions</h2><p class="intent">Bounded work: each one plans, builds, proves and finishes.</p></div>${[
    // Nothing to list: "No missions yet", except while other machines are paired (this machine's empty list isn't the fleet's).
    live.length ? table(live) : done.length ? html`<p class="sub">No live missions.</p>` : pairedNow(ctx) ? "" : html`<p class="sub">No missions yet.</p>`,
    // The stuck counts couldn't be checked in full (each mission's read carries the same words): said once, under the table. Not in the
    // replay, which shows no stuck counts.
    ((/** @type {string | undefined} */ why) => (why && !at ? html`<p class="sub" role="note">${why}</p>` : ""))(rows.find((r) => r.m.stuckWhy)?.m.stuckWhy),
    done.length ? html`<details class="wk-done"><summary class="h3s">Done (${done.length})</summary>${table(done)}</details>` : "",
    unreadTpl(failed, unread, UNREAD_NOTE.missions)]}</div>`;
}
