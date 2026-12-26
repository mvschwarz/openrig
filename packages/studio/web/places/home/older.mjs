// @ts-check
// Home's older pieces: the JSON editions written before the Press (project/briefings), still readable on their days (no
// migration). The front page and its mentions, moved here for the Press. A daily edition is drawn as that day's front page, the way the front page drew it; a workstream edition as a journal
// whose stories open the team posts they came from; a team file as a post, line by line with each line's links. Every mention opens where
// it lives, resolved live by the server (server/places/home.mjs); one that's gone says so.
import { html, nothing } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two with one short name read apart
import { kernelNameOf } from "../agents/kernel-team.mjs";

const shortDay = (/** @type {string} */ d) => { const t = Date.parse(`${d}T12:00:00Z`); return Number.isFinite(t) ? new Date(t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : d; };
const plural = (/** @type {number} */ n, /** @type {string} */ one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
// The kernel's members by their names ("Advisor", "Operator": kernel-team.mjs), anyone else by the pod-seat of its address.
const lname = (/** @type {any} */ a) => kernelNameOf(a) || String(a ?? "").split("@")[0];
/** The reader's local time of an ISO moment, with its day named when that local day isn't `day` (never a time that reads
 *  as the wrong evening). @param {string | null | undefined} iso @param {string | null} [day] */
export const clockOf = (iso, day = null) => { const t = Date.parse(iso ?? ""); if (!Number.isFinite(t)) return ""; const w = new Date(t);
  const same = !day || w.toLocaleDateString("en-CA") === day;
  return `${same ? "" : `${w.toLocaleDateString(undefined, { weekday: "short" })} `}${w.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`; };

// ---- mentions: [text](mention:N) markers into a list resolved by the server ----
const MENTION = /\[([^\]\n]{1,200})\]\(mention:(\d{1,3})\)/g;
/** @param {string} label @param {string} n @param {any[]} mentions @param {any} ctx */
function mention(label, n, mentions, ctx) {
  const m = (mentions ?? [])[Number(n) - 1], r = m?.resolved;
  if (!m) return label;
  if (m.kind === "item") {
    if (!r || r.unavailable) return html`${label} <span class="gone">(not available)</span>`;
    const href = r.home === "needs" ? ctx.href({ needs: { open: r.id, layer: r.layer } }) : ctx.href({ item: r.id });
    return r.reference ? html`<a class="refl or-link" href=${href}>${r.reference.ref}</a>` : html`<a class="lnkin" href=${href}>${label}</a>`;
  }
  if (m.kind === "slice") return html`<a class="lnkin" href=${ctx.href({ work: { slice: m.target } })}>${label}</a>`;
  if (m.kind === "mission") return html`<a class="lnkin" href=${ctx.href({ work: { mission: m.target } })}>${label}</a>`;
  if (m.kind === "url") return r?.href ? html`<a class="lnkin" href=${r.href} target="_blank" rel="noopener">${label}</a> <span class="sub" style="display:inline">${r.host ?? ""}</span>` : html`${label} <span class="gone">(not available)</span>`;
  if (m.kind === "decision") return r?.id && !r.unavailable ? html`<a class="lnkin" href=${ctx.href({ work: { decision: r.id } })}>${label}</a>${r.replaced ? html` <span class="gone">(replaced)</span>` : nothing}` : html`${label} <span class="gone">(not available)</span>`;
  if (m.kind === "change") { const code = html`<code class="sub" style="display:inline">${[r?.repo, String(r?.revision ?? "").slice(0, 8)].filter(Boolean).join(" ")}</code>`;
    // The change opens in Studio (Work › Change, read from a checkout here): in the drawer beside this page when the shell has one, else
    // its own page. A modified click (a new tab) keeps the page link. The forge's own page stays beside it.
    const open = (/** @type {MouseEvent} */ e) => { if (ctx.peek && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) { e.preventDefault(); ctx.peek({ kind: "change", ref: m.target }); } };
    return html`<a class="lnkin" href=${ctx.href({ work: { change: m.target } })} @click=${open}>${label}</a> ${code}${
      r?.href ? html` <a class="lnkin sub" style="display:inline" href=${r.href} target="_blank" rel="noopener">${/gitlab\.com/.test(r.href) ? "On GitLab" : "On GitHub"}</a>` : nothing}`; }
  if (r?.unchecked) return html`${label} <span class="gone">(not linked)</span>`;
  if (!r?.file) return html`${label} <span class="gone">(not available)</span>`;
  return html`<a class="lnkin" href=${ctx.href({ file: r.file })}>${label}</a>`;
}
/** The text with its mentions; with bold, **text** is bold too (each mention is held as one private-use character while bold is found).
 *  @param {any} text @param {any[]} mentions @param {any} ctx */
export function withMentions(text, mentions, ctx, bold = false) {
  /** @type {any[]} */ const parts = [];
  const held = String(text ?? "").replace(MENTION, (all, label, n) => String.fromCharCode(0xE000 + parts.push(mention(label, n, mentions, ctx)) - 1));
  const fill = (/** @type {string} */ t) => t.split(/([-])/).map((x, i) => (i % 2 ? parts[x.charCodeAt(0) - 0xE000] ?? x : x));
  return bold ? held.split(/\*\*([^*\n]{1,200})\*\*/).map((x, i) => (i % 2 ? html`<b>${fill(x)}</b>` : fill(x))) : fill(held);
}
/** A section's plain body: paragraphs, '- ' bullets, **bold**, mentions. @param {any} s @param {any} ctx */
function bodyOf(s, ctx) {
  /** @type {any[]} */ const out = []; /** @type {any[]} */ let ul = [];
  const flush = () => { if (ul.length) { out.push(html`<ul>${ul.map((x) => html`<li>${x}</li>`)}</ul>`); ul = []; } };
  for (const line of String(s.body ?? "").split("\n")) { const l = line.trim(); if (!l) { flush(); continue; }
    const h = withMentions(l.replace(/^- /, ""), s.mentions, ctx, true); if (l.startsWith("- ")) ul.push(h); else { flush(); out.push(html`<p>${h}</p>`); } }
  flush(); return out;
}
const dnr = (/** @type {any} */ s, /** @type {any} */ ctx) => [["done", "Done"], ["next", "Next"], ["atRisk", "At risk"]].filter(([k]) => s[k]).map(([k, w]) => html`<p><b>${w}:</b> ${withMentions(s[k], s.mentions, ctx)}</p>`);

/** A daily edition as that day's front page: the masthead, the lead story, a card per other story; each workstream opens its journal when
 *  that day has one. @param {any} e the edition @param {{ date: string, streams?: any[], journals?: Set<string> }} d @param {any} ctx */
export function olderFront(e, d, ctx) {
  const name = (/** @type {any} */ s) => (s.workstream ? (d.streams ?? []).find((x) => x.id === s.workstream)?.name ?? s.workstream : "Across workstreams");
  const jlink = (/** @type {any} */ s) => (s.workstream && d.journals?.has(s.workstream) ? `/home/${e.date}/journals/${s.workstream}` : null);
  const lead = e.sections.find((/** @type {any} */ s) => s.lead) ?? e.sections[0] ?? null, rest = e.sections.filter((/** @type {any} */ s) => s !== lead);
  const authors = [...new Set([e.author, ...e.sections.map((/** @type {any} */ s) => s.author)].filter(Boolean))].map(lname);
  const head = (/** @type {any} */ s) => (jlink(s) ? html`<a class="lnkin" href=${jlink(s)}>${withMentions(s.headline, s.mentions, ctx)}</a>` : withMentions(s.headline, s.mentions, ctx));
  return html`<div class="front">
    <div class="fmast"><h2 class="fhead">${e.title}</h2>${e.standfirst ? html`<p class="fstand">${e.standfirst}</p>` : nothing}<span class="sub">${e.fixture ? "A sample, not written by your lead" : `Written by ${authors.join(" and ")}${clockOf(e.writtenAt, e.date) ? ` · ${clockOf(e.writtenAt, e.date)}` : ""}`}</span></div>
    ${lead ? html`<article class="flead" id=${`sec-${lead.id}`}><div><span class="lab">${name(lead)} · Lead story</span><h3>${head(lead)}</h3>${dnr(lead, ctx)}${lead.body ? html`<div class="fbody">${bodyOf(lead, ctx)}</div>` : nothing}</div>${
      jlink(lead) ? html`<a class="lnk" href=${jlink(lead)}>Read the ${name(lead)} journal →</a>` : nothing}</article>` : nothing}
    ${rest.length ? html`<div class="fgrid">${rest.map((/** @type {any} */ s) => html`<article class="fcard" id=${`sec-${s.id}`}><span class="fk"><span class="dot ${s.atRisk ? "wait" : "ok"}"></span><span class="lab">${name(s)}</span></span>
      <h3>${head(s)}</h3>${s.done ? html`<p class="sub">${withMentions(s.done, s.mentions, ctx)}</p>` : s.body ? html`<div class="fbody">${bodyOf(s, ctx)}</div>` : nothing}${s.atRisk ? html`<span class="chip wait">at risk</span>` : nothing}</article>`)}</div>` : nothing}
  </div>`;
}

/** A welcome edition (Studio's tour sample, a lead's first page) as a post: its sections, plain. @param {any} e @param {any} ctx */
export function olderWelcome(e, ctx) {
  return html`<div class="front"><div class="fmast"><h2 class="fhead">${e.title}</h2><span class="sub">${e.fixture ? "A sample, not written by your lead" : e.from ? `From ${e.from}` : `Written by ${lname(e.author)}`}</span></div>
    ${e.sections.map((/** @type {any} */ s) => html`<section class="sec fstory"><h3>${withMentions(s.headline, s.mentions, ctx)}</h3>${s.body ? bodyOf(s, ctx) : nothing}${dnr(s, ctx)}</section>`)}</div>`;
}

/** A workstream edition as its journal: its stories, each opening the team post it came from (team-<team> that day).
 *  @param {any} e @param {Record<string, { label: string, link: string }>} teams @param {any} ctx */
export function olderJournal(e, teams, ctx) {
  const sameAsTitle = (/** @type {any} */ s) => String(s.headline ?? "").trim() === String(e.title ?? "").trim();
  return html`<div class="front">
    <div class="fmast"><h2 class="fhead">${e.title}</h2>${e.standfirst ? html`<p class="fstand">${e.standfirst}</p>` : nothing}
      <span class="sub">${e.fixture ? "A sample" : `Written by ${lname(e.author)}${clockOf(e.writtenAt, e.date) ? ` · ${clockOf(e.writtenAt, e.date)}` : ""}`}${(e.digests ?? []).length ? ` · from ${plural(e.digests.length, "team")}` : ""}</span></div>
    ${e.sections.map((/** @type {any} */ s) => { const t = s.digest ? teams?.[s.digest.team] : null;
      return html`<section class="sec fstory" id=${`sec-${s.id}`}>${sameAsTitle(s) ? nothing : html`<h3>${withMentions(s.headline, s.mentions, ctx)}</h3>`}${dnr(s, ctx)}${s.body ? html`<p>${withMentions(s.body, s.mentions, ctx)}</p>` : nothing}${
        t ? html`<a class="lnk" href=${t.link}>From the ${t.label} post →</a>` : nothing}</section>`; })}
  </div>`;
}

/** A line's links its words don't mark, shown after the line so the way down to the work is never lost. @param {any} l @param {any} ctx */
function unmarked(l, ctx) {
  const links = Array.isArray(l.links) ? l.links : [], used = new Set([...String(l.what ?? "").matchAll(MENTION)].map((x) => Number(x[2])));
  const rest = links.map((/** @type {any} */ x, /** @type {number} */ i) => ({ x, n: i + 1 })).filter(({ x, n }) => x && !used.has(n));
  if (!rest.length) return nothing;
  const word = (/** @type {any} */ x) => x.text ?? ({ change: "Change", url: "Link", decision: "Decision" })[/** @type {"change"} */ (x.kind)] ?? x.kind ?? "Link";
  return html`<span class="fdlines-links sub">${rest.map(({ x, n }, i) => html`${i ? " · " : ""}${withMentions(`[${String(word(x)).replace(/[\]\n]/g, " ").slice(0, 200)}](mention:${n})`, links, ctx)}`)}</span>`;
}
/** A team file as a post: who did what, when, each line with its links. @param {any} dg @param {any} ctx */
export function olderPost(dg, ctx) {
  const nm = namesOf([dg.by, ...(dg.lines ?? []).map((/** @type {any} */ l) => l.who)].filter((a) => typeof a === "string" && a));   // one post's names
  const agents = new Set((dg.lines ?? []).map((/** @type {any} */ l) => l.who).filter(Boolean)).size;
  return html`<div class="front"><div class="fmast"><h2 class="fhead">${dg.title || dg.label || String(dg.team ?? "").replace(/-/g, " ")}</h2>
    <span class="sub">By ${nm(dg.by)}${agents ? ` · ${plural(agents, "agent")}` : ""}${clockOf(dg.at, dg.date) ? ` · ${clockOf(dg.at, dg.date)}` : ""}</span></div>
    <ul class="fdlines">${(dg.lines ?? []).map((/** @type {any} */ l) => html`<li><span class="sub">${nm(l.who)}${clockOf(l.at, dg.date) ? ` · ${clockOf(l.at, dg.date)}` : ""}</span><p>${withMentions(l.what, l.links, ctx)}</p>${unmarked(l, ctx)}</li>`)}</ul>
    ${dg.newerInvalid ? html`<p class="warn">The newest version of this couldn't be read, so you're seeing the one before it.</p>` : nothing}</div>`;
}
export { shortDay };
