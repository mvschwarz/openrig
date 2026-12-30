// @ts-check
// "Latest":
// the five items that changed most recently, newest first, "<time> · <title> · <what happened>, <who>", the full time on hover. It was
// under Home's briefing, and moved to Work's In flight page with the trust chart when Home became the Press. Nothing is guessed: an unreadable read says so, and a time that isn't recorded says that.
// Who did it comes from Work's whoHtml / endedWhoHtml (view.mjs), drawn as templates.
import { html, nothing, repeat } from "../../shell/tpl.mjs";
import { whoHtml, endedWhoHtml, titleHtml, listNames } from "./view.mjs";
import { lastUpdated } from "../../shell/times.mjs";
import { isOwnerHold } from "./blocker.mjs";
import { WKWORDS } from "./list.mjs";

const said = (/** @type {any} */ i) => String(i.stateWords ?? i.state).toLowerCase();
// A decision the viewer answered (the server's answeredByYou: their own answer row to it) reads "answered by you";
// "not recorded" is only for a closer Studio truly doesn't know.
export const ANSWERED_BY_YOU = "answered by you";
// An item its person put on hold reads as Work's row does (Latest used to say "blocked" beside "On hold at your request").
// named: the list's names (Work's listNames, Live's one rule), so two agents with one short name read apart here as on Work's rows.
const HAPPENED = (/** @type {any} */ i, /** @type {any} */ named = null) => i.open && i.state === "blocked" && isOwnerHold(i.blockedOn) ? WKWORDS.onHold.toLowerCase()
  : i.state === "handed-off" ? html`handed to ${i.handedTo ? whoHtml(i.handedTo, named) : "someone"}`
  : !i.open && i.answeredByYou === true ? ANSWERED_BY_YOU
  : !i.open ? html`${said(i)}, ${endedWhoHtml(i, said(i), named)}` : html`${said(i)}, ${whoHtml(i.assignee, named)}`;
const PARTIAL = "Some of the work couldn't be read just now, so this may be missing an item.";
/** @param {any} d /api/places/work/latest's answer (or null) @param {any} ctx
 *  @param {{ fleet?: boolean }} [o] fleet: other machines are paired, so an empty list here isn't the fleet's: no "Nothing has happened yet." */
export function latest(d, ctx, { fleet = false } = {}) {
  const items = d?.ok ? d.items ?? [] : null;
  const named = items ? listNames(items) : null;
  const top = items?.[0] ? lastUpdated(items[0].updatedAt) : null;
  const head = html`<span class="row" style="justify-content:space-between;align-items:baseline"><h3>Latest</h3>${top && top.full ? html`<span class="sub" style="display:inline" title=${top.full}>Last update ${top.text}</span>` : ""}</span>`;
  if (!items) return html`<section class="sec latest">${head}<p class="sub">${d?.why ?? "The latest updates couldn't be read just now."}</p></section>`;
  // An empty list from a partial read isn't "nothing happened"; it says the read was partial.
  if (!items.length && fleet && !d.partial) return nothing;
  if (!items.length) return html`<section class="sec latest">${head}<p class="sub">${d.partial ? PARTIAL : "Nothing has happened yet."}</p></section>`;
  const row = (/** @type {any} */ i) => { const u = lastUpdated(i.updatedAt);
    return html`<li><span class="lt" title=${u.full || nothing}>${u.text}</span> · <a class="lnkin" href=${ctx.href({ item: i.id })}>${i.title ? titleHtml(i.title) : "(no summary)"}</a> · <span class="sub" style="display:inline">${HAPPENED(i, named)}</span></li>`; };
  return html`<section class="sec latest">${head}<ul class="latest-rows">${repeat(items, (i, n) => i.id ?? n, row)}</ul>${d.partial ? html`<p class="sub">${PARTIAL}</p>` : ""}</section>`;
}
