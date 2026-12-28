// @ts-check
// Your machines' work on a Studio with other machines paired: what each machine's teams have in flight, read through home's
// Core (server/places/fleetwork.mjs). It sits at the top of every Work list and overview (a mission's or slice's own page is that mission's
// alone), in the place of the line that says the other machines' work can't be read; that line stays only while no machine's work can be read from
// here (an older home Core); while the read is on the way, the kit's waiting mark says so. Grouped by machine, then mission, by
// name (the one tree's order); each item opens its seat's own page on that machine, on its Work tab, where it's answered and continued.
import { html, nothing } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two seats with one short name read apart

export const FWORDS = Object.freeze({
  title: "Your machines' work",
  // What wasn't read just now: "Showing n of m" counts the
  // machines whose lists are on the page; a kept one says it wasn't read and when its list is from; one with no list, that it wasn't read.
  partial: (/** @type {number} */ shown, /** @type {number} */ all, /** @type {string[]} */ names, /** @type {string[]} */ older = [], /** @type {{ name: string, at: string }[]} */ kept = []) =>
    [shown < all ? `Showing ${shown} of ${all} machine${all === 1 ? "" : "s"}.` : "",
      ...kept.map((k) => `Couldn't read ${k.name} just now; showing its list${k.at ? ` as of ${k.at}` : " from its last read"}.`),
      names.length ? `Couldn't read ${names.join(", ")}.` : "",
      older.length ? `${older.join(", ")} need${older.length === 1 ? "s" : ""} a newer OpenRig to show work here.` : ""].filter(Boolean).join(" "),
  asOf: (/** @type {string} */ t) => `as of ${t}`,
  more: "There may be more: only the first 200 are shown.",
  // Core's own records of how work moved, folded out of the work (the local view's "N bookkeeping entries").
  bookkeeping: (/** @type {number} */ n) => `Also ${n} behind-the-scenes update${n === 1 ? "" : "s"}, not shown.`,
  none: "Nothing in flight on your machines.",
  noMission: "Not in a mission",
  item: "Item", state: "State", seat: "For", mission: "Mission", machine: "Machine",
});

const byName = (/** @type {string} */ a, /** @type {string} */ b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
/** A time as the page writes it: the viewer's clock, as Needs you and the seat header write it ("3:20 AM", never "03:32").
 *  @param {number} ms */
const hm = (ms) => { const d = new Date(ms); return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }); };
/** The seat's own page on its machine, on its Work tab (the paired seat's id: m:<machine>:<seat>), opened on that row when one is given (the
 *  origin's row id, as Core lists it there): the same place Needs you's answered card opens. @param {string} machine @param {string} seat
 *  @param {string} [item] */
export const seatWorkHref = (machine, seat, item = "") => `/agents/${encodeURIComponent(`m:${machine}:${seat}`)}?tab=work${item ? `&item=${encodeURIComponent(item)}` : ""}`;

/** Whether the other machines' work could be read from here at all: some machine answered (fresh or kept). @param {any} d */
/** Whether an item's recipient is a seat (its page exists on that machine), not a person (<person>@external, an item addressed to you) or
 *  anything else: only a seat's row links to the seat's page. @param {unknown} to */
export const isSeat = (to) => typeof to === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}@[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(to) && !/@external$/i.test(to);

export const fleetReadable = (d) => !!d?.ok && Array.isArray(d.machines) && d.machines.some((/** @type {any} */ m) => m.state === "fresh" || m.state === "stale");

/** The section: In flight's work on the other machines (a card per machine and a table per mission read poorly).
 *  One table across every machine read, the machine a quiet column rather than a heading: what's blocked or waiting first, then
 *  what's moving, each by its latest change. @param {any} d the fleetwork answer @returns {any} */
export function fleetWorkSection(d) {
  if (!fleetReadable(d)) return nothing;
  const ms = [...d.machines].sort((a, b) => byName(a.name, b.name));
  // Every machine not read just now is named: one kept from an earlier read (stale) shows that list with its time, but it isn't read now.
  // Every machine not read now is named; one whose Core is too old for the read is said apart, with its reason.
  const unread = ms.filter((m) => m.state !== "fresh" && m.state !== "older" && m.state !== "stale").map((m) => m.name), older = ms.filter((m) => m.state === "older").map((m) => m.name);
  const kept = ms.filter((m) => m.state === "stale").map((m) => ({ name: m.name, at: m.readAt ? hm(m.readAt) : "" }));
  const shown = ms.filter((m) => m.state === "fresh" || m.state === "stale");
  const rows = shown.flatMap((m) => m.items.map((/** @type {any} */ it) => ({ m, it }))).sort(byAttention);
  // The Seat column's names over the rows it shows; the same address on two machines is one name, told apart by the Machine column.
  const seatName = namesOf(rows.map(({ it }) => it.to).filter((a) => typeof a === "string" && a));
  const notes = shown.flatMap((m) => [m.truncated ? `${m.name}: ${FWORDS.more}` : "", m.bookkeeping ? `${m.name}: ${FWORDS.bookkeeping(m.bookkeeping)}` : ""]).filter(Boolean);
  return html`<section class="wk-fleet" data-fleet-work-list>
    <h2 class="wk-h2">${FWORDS.title}</h2>
    ${unread.length || older.length || kept.length ? html`<p class="v2-none wk-note" role="note" data-fleet-partial>${FWORDS.partial(shown.length, ms.length, unread, older, kept)}</p>` : nothing}
    ${!rows.length && !unread.length && !older.length && !kept.length ? html`<p class="v2-none" data-fleet-none>${FWORDS.none}</p>` : nothing}
    ${rows.length ? html`<div class="or-card tblw wk-fleet-all"><table class="or-table qtbl wk-fleet-table"><thead><tr><th>${FWORDS.item}</th><th class="hide-p">${FWORDS.mission}</th><th>${FWORDS.state}</th><th class="hide-p">${FWORDS.seat}</th><th class="hide-p">${FWORDS.machine}</th></tr></thead><tbody>${
      rows.map(({ m, it }) => html`<tr data-fleet-item=${it.id} data-fleet-machine=${m.id}>
        <td>${isSeat(it.to) ? html`<a class="or-row-link wk-title" href=${seatWorkHref(m.id, it.to, it.id)}>${it.title}</a>` : html`<span class="wk-title">${it.title}</span>`}</td>
        <td class="hide-p muted">${it.mission ? html`${it.mission}${it.slice ? html` · ${it.slice}` : nothing}` : FWORDS.noMission}</td>
        <td class="wk-nw">${it.state ?? ""}</td><td class="hide-p wk-nw">${it.to ? seatName(String(it.to)) : ""}</td>
        <td class="hide-p muted wk-nw">${m.name}${m.state === "stale" && m.readAt ? html` · ${FWORDS.asOf(hm(m.readAt))}` : nothing}</td></tr>`)}</tbody></table></div>` : nothing}
    ${notes.map((n) => html`<p class="muted" data-fleet-bookkeeping>${n}</p>`)}
  </section>`;
}
/** The order a person reads it in: blocked, then waiting to be picked up, then in progress, then the rest; each by its latest change. */
const ATTN = /** @type {Record<string, number>} */ ({ blocked: 0, pending: 1, "in-progress": 2 });
const byAttention = (/** @type {any} */ a, /** @type {any} */ b) => (ATTN[a.it.state] ?? 3) - (ATTN[b.it.state] ?? 3)
  || (Date.parse(b.it.updatedAt) || 0) - (Date.parse(a.it.updatedAt) || 0) || byName(a.it.title ?? "", b.it.title ?? "");
