// @ts-check
// A network agent's own actions, on its page in the Studio a network serves: what its host lists in row.actions, drawn only then (the host
// lists one only where it works for this person; anyone admitted may act). The head opens its chat; About names it (Rename), says what it's
// for (Edit), keeps its chat's link (Add, Change), and holds its actions row: Disconnect, Remove and "This is an older chat", each confirming
// in place where it can't be undone. Every press posts /api/studio/network/<id>/<verb> and then reads the roster again: the page never says
// more than the host answered and the roster shows. Words are the kit's (network-words.mjs).
import { html, render, nothing } from "../../shell/tpl.mjs";
import { NWORDS } from "./network-words.mjs";

/** Whether the host lists this action for the agent. @param {any} a @param {string} verb */
export const canDo = (a, verb) => Array.isArray(a?.actions) && a.actions.includes(verb);
/** The chat's own address, in the forms its host stores (an https chat address, or a Codex thread's codex://threads/<id>), else "". Never
 *  another scheme in an href. @param {any} a */
export const chatUrlOf = (a) => (typeof a?.chatUrl === "string" && (/^https:\/\/[^\s]+$/.test(a.chatUrl) || /^codex:\/\/threads\/[0-9a-f-]{36}$/.test(a.chatUrl)) ? a.chatUrl : "");

/** What About shows for a row: its editable rows (name, purpose, chat) and its actions row's buttons, in order. A row for the name appears
 *  where it can be renamed, or where only what it's for can be set (named on its computer). @param {any} a */
export function shownOf(a) {
  const rows = [], buttons = [];
  if (canDo(a, "rename") || canDo(a, "describe")) rows.push(canDo(a, "rename") ? "name" : "name-on-computer");
  if (canDo(a, "describe") || (typeof a?.purpose === "string" && a.purpose)) rows.push("purpose");
  if (canDo(a, "chat-link")) rows.push("chat");
  for (const b of ["take-over", "disconnect", "remove"]) if (canDo(a, b) && (b !== "take-over" || (Array.isArray(a?.takeOver) && a.takeOver.length))) buttons.push(b);
  return { rows, buttons };
}

/** The head's link to the agent's own chat, while it's on the network. @param {any} a @param {string} name */
export const chatHeadTpl = (a, name) => (chatUrlOf(a) && a?.connection !== "removed"
  ? html`<a class="or-btn small" href=${chatUrlOf(a)} target="_blank" rel="noopener noreferrer" data-net-open-chat>${NWORDS.openChat}</a>` : nothing);

/** What a press answered, in the page's words. @param {string} verb @param {any} r @param {string} name */
export function doneWords(verb, r, name) {
  if (r?.ok !== true) return NWORDS.actionFailed(typeof r?.why === "string" ? r.why : "");
  if (verb === "disconnect" || verb === "remove") {
    const D = NWORDS.done, say = r.state === "disconnecting" ? D.disconnecting : r.state === "removed" ? D.removed : r.state === "removing" ? D.removing : D.disconnected;
    return say(name);
  }
  if (verb === "take-over") return NWORDS.done.takenOver(String(r.name || name));
  return r.pending ? NWORDS.done.savedPending : NWORDS.done.saved;
}

/** The agent's row from a roster read: undefined when the read says nothing about it (failed, refused, or stale: the hub couldn't be read and
 *  Studio answered its last good read), null when it was read and the agent isn't listed, else its row. @param {any} l @param {string} id */
export const rowFromList = (l, id) => (!l || l.ok === false || l.stale === true || l.why || !Array.isArray(l.agents) ? undefined
  : l.agents.find((/** @type {any} */ x) => x?.id === id) ?? null);

/** After a press, the roster read again: the fresh row; a row no longer listed (removed, or moved by a take-over) has nothing left to do
 *  here; a read that failed keeps the row's actions and says it couldn't check. @param {any} row @param {any} now the row, null, or undefined */
export const afterReread = (row, now) => (now === undefined ? { row, note: NWORDS.couldNotCheck } : now === null ? { row: { ...row, actions: [] }, note: "" } : { row: now, note: "" });

/** A press's words kept for the page it opened (take over goes to the old agent's page): shown once there. */
const carried = new Map();
/** Keep words for an agent's page that's about to open. @param {string} id @param {string} words */
export const carryNote = (id, words) => { if (id && words) carried.set(id, words); };
/** The words a press left for this agent's page, once. @param {string} id */
export const takeNote = (id) => { const w = carried.get(id) ?? ""; carried.delete(id); return w; };

/**
 * About's part for the agent's actions, drawn into host and redrawn as it changes. reread() reads the roster afresh and gives this agent's
 * row now (null when it isn't listed any more: removed, or moved by a take-over; undefined when the read failed). nameOf names it from a row,
 * so every word follows a rename.
 * @param {HTMLElement} host @param {any} a its roster row @param {any} ctx @param {AbortSignal} signal
 * @param {{ nameOf: (row: any) => string, network: string, reread: () => Promise<any> }} o
 */
export function drawNetActions(host, a, ctx, signal, { nameOf, network, reread }) {
  let row = a, editing = /** @type {"" | "rename" | "describe" | "chat"} */ (""), ask = /** @type {"" | "disconnect" | "remove" | "take-over"} */ (""),
    busy = false, said = takeNote(String(a?.id ?? "")), pick = String(a?.takeOver?.[0]?.id ?? "");
  const name = () => nameOf(row);
  const post = (/** @type {string} */ verb, /** @type {any} */ body = {}) => ctx.api(`/api/studio/network/${encodeURIComponent(row.id)}/${verb}`, { method: "POST", body }).catch(() => null);
  async function act(/** @type {string} */ verb, /** @type {any} */ body = {}) {
    busy = true; draw();
    const r = await post(verb, body); if (signal.aborted) return;
    busy = false; said = doneWords(verb, r, name());
    if (r?.ok === true) {
      editing = ""; ask = "";
      // The old agent moved into this chat: its own page is where it is now.
      if (verb === "take-over" && pick) { carryNote(pick, said); ctx.go?.(ctx.href({ agent: `net:${pick}`, tab: "about" })); return; }
    }
    // The roster afresh after every press, a refused one too (its answer may have been lost after it went through).
    const now = await reread().catch(() => undefined); if (signal.aborted) return;
    const next = afterReread(row, now);
    if (r?.ok === true || now) row = next.row;
    if (next.note) said = `${said} ${next.note}`;
    draw();
  }
  const field = (/** @type {string} */ k) => /** @type {HTMLInputElement | null} */ (host.querySelector(`[data-net-field=${k}]`))?.value ?? "";
  const editor = (/** @type {"rename" | "describe" | "chat"} */ k, /** @type {string} */ value, /** @type {string} */ hint, /** @type {() => void} */ save) => html`<form class="v2a-row" data-net-edit=${k} @submit=${(/** @type {Event} */ e) => { e.preventDefault(); save(); }}>
    <input class="or-input" type=${k === "chat" ? "url" : "text"} data-net-field=${k} .value=${value} placeholder=${hint} aria-label=${hint} ?disabled=${busy} maxlength=${k === "chat" ? 300 : 200}>
    <button class="or-btn small" type="submit" ?disabled=${busy}>${busy ? NWORDS.saving : NWORDS.save}</button>
    <button class="or-btn small" type="button" ?disabled=${busy} @click=${() => { editing = ""; draw(); }}>${NWORDS.cancel}</button></form>`;
  const small = (/** @type {string} */ words, /** @type {() => void} */ go, /** @type {string} */ attr) => html`<button class="or-btn small" type="button" data-net-act=${attr} ?disabled=${busy} @click=${go}>${words}</button>`;
  const open = (/** @type {typeof editing} */ k) => () => { editing = k; ask = ""; said = ""; draw(); };
  const rows = () => {
    const out = [];
    const renames = canDo(row, "rename"), describes = canDo(row, "describe");
    if (renames || describes) {
      out.push([NWORDS.nameRow, editing === "rename" ? editor("rename", name(), NWORDS.nameRow, () => act("rename", { title: field("rename") }))
        : html`${name()} ${renames ? small(NWORDS.rename, open("rename"), "rename") : html`<span class="muted">· ${NWORDS.namedOnComputer(typeof row.place === "string" ? row.place : "")}</span>`}`]);
    }
    const purpose = typeof row.purpose === "string" ? row.purpose : "";
    if (describes || purpose) {
      out.push([NWORDS.purposeRow, editing === "describe" ? editor("describe", purpose, NWORDS.purposeHint, () => act("rename", { purpose: field("describe") }))
        : html`${purpose ? purpose : html`<span class="muted">${NWORDS.purposeNone}</span>`} ${describes ? small(NWORDS.edit, open("describe"), "describe") : nothing}`]);
    }
    if (canDo(row, "chat-link")) {
      const url = chatUrlOf(row);
      out.push([NWORDS.chatRow, editing === "chat" ? editor("chat", url, NWORDS.chatHint, () => (() => { const value = field("chat").trim(); if (!chatUrlOf({ chatUrl: value })) { said = NWORDS.chatNotHttps; draw(); return; } act("chat-link", { chatUrl: value }); })())
        : html`${url ? html`<a class="or-link" href=${url} target="_blank" rel="noopener noreferrer">${NWORDS.openChat}</a> ` : nothing}${small(url ? NWORDS.changeChat : NWORDS.addChat, open("chat"), "chat")}`]);
    }
    return out;
  };
  const confirmTpl = () => {
    const btn = (/** @type {string} */ cls, /** @type {string} */ words, /** @type {() => void} */ go, go2 = false) => html`<button class=${`or-btn small${cls ? ` ${cls}` : ""}`} type="button" ?data-confirm-go=${go2} ?disabled=${busy} @click=${go}>${words}</button>`;
    const keep = btn("", NWORDS.keep, () => { ask = ""; draw(); });
    if (ask === "disconnect") return html`<div class="or-notice confirm v2a-confirm" role="alertdialog" aria-labelledby="nq" data-confirm="disconnect"><b id="nq">${NWORDS.disconnectTitle(name())}</b>
      <p>${NWORDS.disconnectBody(typeof row.place === "string" ? row.place : "", network)}</p><div class="v2a-row">${btn("danger", NWORDS.disconnect, () => act("disconnect"), true)}${keep}</div></div>`;
    if (ask === "remove") return html`<div class="or-notice confirm v2a-confirm" role="alertdialog" aria-labelledby="nq" data-confirm="remove"><b id="nq">${NWORDS.removeTitle(name(), network)}</b>
      <p>${NWORDS.removeBody}</p><div class="v2a-row">${btn("danger", NWORDS.remove(network), () => act("remove"), true)}${keep}</div></div>`;
    const choices = Array.isArray(row.takeOver) ? row.takeOver : [];
    const old = choices.find((/** @type {any} */ c) => c.id === pick) ?? choices[0];
    return html`<div class="or-notice confirm v2a-confirm" role="alertdialog" aria-labelledby="nq" data-confirm="take-over"><b id="nq">${NWORDS.takeOverTitle}</b>
      ${choices.length > 1 ? html`<p><select class="or-input" data-net-take aria-label=${NWORDS.takeOverTitle} @change=${(/** @type {any} */ e) => { pick = e.target.value; draw(); }}>${choices.map((/** @type {any} */ c) => html`<option value=${c.id} ?selected=${c.id === old?.id}>${c.name}</option>`)}</select></p>` : nothing}
      <p>${NWORDS.takeOverBody(String(old?.name ?? ""), name())}</p><div class="v2a-row">${btn("", NWORDS.takeOverGo(String(old?.name ?? "")), () => { pick = String(old?.id ?? ""); act("take-over", { takes: pick }); }, true)}${keep}</div></div>`;
  };
  const actionsTpl = () => {
    const ask1 = (/** @type {typeof ask} */ k) => () => { ask = k; editing = ""; said = ""; draw(); };
    const b = shownOf(row).buttons;
    if (!b.length) return nothing;
    if (ask) return confirmTpl();
    const line = b.includes("take-over") ? html`<p class="sub" data-net-take-line>${NWORDS.takeOverLine} <button class="or-link" type="button" data-net-act="take-over" ?disabled=${busy} @click=${ask1("take-over")}>${NWORDS.takeOver}</button></p>` : nothing;
    return html`${line}<div class="v2a-row" data-net-actions>${
      b.includes("disconnect") ? html`<button class="or-btn small danger" type="button" data-net-act="disconnect" ?disabled=${busy} @click=${ask1("disconnect")}>${NWORDS.disconnect}</button>` : nothing}${
      b.includes("remove") ? html`<button class="or-btn small danger" type="button" data-net-act="remove" ?disabled=${busy} @click=${ask1("remove")}>${NWORDS.remove(network)}</button>` : nothing}</div>`;
  };
  function draw() {
    if (signal.aborted) return;
    const r = rows();
    render(html`${r.length ? html`<div class="pad"><div class="card tblw"><table class="tbl"><tbody>${r.map(([k, v]) => html`<tr><td class="muted" style="width:176px;white-space:nowrap">${k}</td><td>${v}</td></tr>`)}</tbody></table></div></div>` : nothing}<div class="pad">${actionsTpl()}<p class="sub" role="status" data-net-said ?hidden=${!said}>${said}</p></div>`, host);
  }
  draw();
}
