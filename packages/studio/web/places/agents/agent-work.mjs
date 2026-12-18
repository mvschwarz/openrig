// @ts-check
// An agent's Work tab (Studio). The summary line, the "waiting at a prompt" notice when it is, the
// kit's segmented In flight | Needs you | Done and the kit's table. Only what Studio reads today: the items addressed to this agent (the
// host's /work read: id, title, state, last update) and Needs you's served read (which of them wait on you, with their refs, and this
// agent's own asks to you). A column with nothing to say isn't drawn: REF only when Needs you gave a row a reference; no WHO (every row is
// this agent's: the read is by its address); no steps (Core records none for an item). Nothing is invented.
import { html, render, nothing, mount } from "../../shell/tpl.mjs";
import { atPermission } from "./agent-page.mjs";
import { sinceWords } from "./locations.mjs";

export const WWORDS = Object.freeze({
  // "5 open items" ("0 items <agent> works on" read as a broken heading); with none, the empty line below says it.
  items: (/** @type {number} */ n, /** @type {string} */ _name) => (n ? `${n} open item${n === 1 ? "" : "s"}` : "Nothing open"),
  paused: (/** @type {number} */ n) => `${n} paused at its prompt`,
  waitingOnYou: (/** @type {number} */ n) => `${n} waiting on you`,
  notice: (/** @type {string} */ name, /** @type {number} */ n) => `${name} is waiting at a prompt in its terminal${n === 1 ? ", so one item is paused" : n > 1 ? `, so ${n} items are paused` : ""}.`,
  openTerminal: "Open its terminal →",
  segs: { flight: "In flight", needs: "Needs you", done: "Done" }, show: "Show",
  ref: "Ref", item: "Item", progress: "Progress", updated: "Updated",
  state: { "in-progress": "In progress", pending: "Waiting to start", blocked: "Waiting on something else", done: "Done" },
  pausedAt: "paused at a prompt", onYou: "Waiting on you",
  // A result handed back to the person's own coding-agent conversation.
  sentToConversation: "Sent to your conversation",
  none: {
    flight: (/** @type {string} */ name) => `Nothing in flight for ${name}.`,
    needs: (/** @type {string} */ name) => `Nothing from ${name} is waiting on you.`,
    done: (/** @type {string} */ name) => `Nothing ${name} worked on is done yet.`,
  },
  unread: (/** @type {string} */ why) => `The queue couldn't be read: ${why}`,
  needsUnread: "Needs you couldn't be read just now, so what waits on you isn't marked.",
});
/** @typedef {"flight" | "needs" | "done"} Seg */
export const SEGS = /** @type {const} */ (["flight", "needs", "done"]);
/** A Core state in words; an unknown one as Core names it, readable. @param {string} st */
const stateWords = (st) => WWORDS.state[/** @type {keyof typeof WWORDS.state} */ (st)] ?? (st ? st.charAt(0).toUpperCase() + st.slice(1).replace(/[-_]+/g, " ") : "");

/**
 * The tab's model, pure: each row with its segment, words and link, and the summary's counts.
 * @param {any} a @param {any} work the host's /work answer @param {any} needs Needs you's items answer (or null when it couldn't be read)
 */
export function workModel(a, work, needs) {
  const items = work && work.ok !== false && Array.isArray(work.items) ? work.items : [];
  const waiting = new Map();   // id -> the Needs you item (current layer only)
  for (const i of Array.isArray(needs?.items) ? needs.items : []) if (i && !i.machine && (!i.layer || i.layer === "current") && i.open !== false) waiting.set(String(i.id), i);
  const prompt = atPermission(a);
  const rows = items.map((/** @type {any} */ q) => {
    const n = waiting.get(String(q.id)), st = String(q.state ?? "");
    const seg = /** @type {Seg} */ (st === "done" ? "done" : n ? "needs" : "flight"), paused = prompt && st === "in-progress";
    return { id: String(q.id), title: String(q.summary || ""), seg, ref: String(n?.reference?.ref ?? ""), href: { item: q.id },
      progress: seg === "needs" ? WWORDS.onYou : `${stateWords(st)}${paused ? ` · ${WWORDS.pausedAt}` : ""}`, tone: seg === "needs" || paused ? "warn" : seg === "done" ? "" : "on",
      paused, updated: q.updated || null };
  });
  // This agent's own asks to you that aren't among its items (an ask isn't always addressed to it): real rows of Needs you.
  const have = new Set(rows.map((r) => r.id));
  for (const i of waiting.values()) if (i.from?.address === a.id && !have.has(String(i.id)))
    rows.push({ id: String(i.id), title: String(i.title ?? ""), seg: "needs", ref: String(i.reference?.ref ?? ""), href: { needs: { open: i.id } }, progress: WWORDS.onYou, tone: "warn", paused: false, updated: i.updatedAt ?? i.createdAt ?? null });
  const open = rows.filter((r) => r.seg !== "done");
  return { rows, unread: work?.ok === false ? String(work.why ?? "") : "", needsUnread: needs === null || needs?.ok === false,
    counts: { open: open.length, paused: rows.filter((r) => r.paused).length, needs: rows.filter((r) => r.seg === "needs").length }, prompt };
}

/** The tab's markup. @param {any} a @param {ReturnType<typeof workModel>} m @param {Seg} seg @param {any} ctx @param {(s: Seg) => void} onSeg */
export function workTpl(a, m, seg, ctx, onSeg) {
  const shown = m.rows.filter((r) => r.seg === seg);
  const refs = shown.some((r) => r.ref);
  const sum = [WWORDS.items(m.counts.open, a.name), m.counts.paused ? html`<span class="v2-state waiting">${WWORDS.paused(m.counts.paused)}</span>` : "", m.counts.needs ? WWORDS.waitingOnYou(m.counts.needs) : ""].filter(Boolean);
  const notice = m.prompt ? html`<div class="or-notice warn band v2a-notice" role="status" data-work-prompt><p><span class="or-dot waiting" aria-hidden="true"></span> ${WWORDS.notice(a.name, m.counts.paused)}</p>${
    a?.capabilities?.terminal ? html`<a class="v2a-go" href=${ctx.href({ agent: a.id, tab: "term" })}>${WWORDS.openTerminal}</a>` : nothing}</div>` : nothing;
  const seg3 = html`<div class="or-tabs segmented" role="group" aria-label=${WWORDS.show}>${SEGS.map((s) => html`<button type="button" data-wseg=${s} aria-pressed=${String(s === seg)} @click=${() => onSeg(s)}>${WWORDS.segs[s]}</button>`)}</div>`;
  const table = shown.length ? html`<div class="or-table-wrap"><table class="or-table stack"><thead><tr>${refs ? html`<th>${WWORDS.ref}</th>` : nothing}<th>${WWORDS.item}</th><th>${WWORDS.progress}</th><th>${WWORDS.updated}</th></tr></thead><tbody>${
    shown.map((r) => html`<tr data-work-item=${r.id}>${refs ? html`<td class="mono" data-label=${WWORDS.ref}>${r.ref}</td>` : nothing}<td data-label=${WWORDS.item}><a class="or-row-link" href=${ctx.href(r.href)}>${r.title || html`<span class="v2a-muted">${WWORDS.item}</span>`}</a></td><td data-label=${WWORDS.progress} class=${`v2a-prog ${r.tone}`}>${r.progress}</td><td class="muted nowrap" data-label=${WWORDS.updated}>${sinceWords(r.updated)}</td></tr>`)}</tbody></table></div>`
    : html`<p class="v2a-none">${m.unread ? WWORDS.unread(m.unread) : WWORDS.none[seg](a.name)}</p>`;
  return html`<div class="v2a-pane v2a-work"><div class="v2a-workhead"><p class="v2a-sum" data-work-summary>${sum.map((x, i) => html`${i ? " · " : ""}${x}`)}</p>${seg3}</div>${notice}${table}${
    m.needsUnread ? html`<p class="v2a-hint">${WWORDS.needsUnread}</p>` : nothing}</div>`;
}

/** The Work tab: one read of its items, Needs you's (the page's) read, and the segment kept in this tab. @param {HTMLElement} el */
export async function workTab(el, /** @type {any} */ a, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {Promise<any> | null} */ needs = null) {
  const [r, d] = await Promise.all([ctx.api(`/api/studio/agents/${encodeURIComponent(a.id)}/work`, { signal }), Promise.resolve(needs).catch(() => null)]);
  if (signal.aborted) return;
  let seg = /** @type {Seg} */ (SEGS.includes(ctx.store?.get?.("work-seg", "flight")) ? ctx.store.get("work-seg", "flight") : "flight");
  const root = mount(el);
  const draw = () => render(workTpl(a, workModel(a, r, d), seg, ctx, (s) => { seg = s; ctx.store?.set?.("work-seg", s); draw(); }), root);
  draw();
  globalThis.document?.addEventListener("agent-state", draw, { signal });   // Core's state moved (the header heard it): the notice follows
}
