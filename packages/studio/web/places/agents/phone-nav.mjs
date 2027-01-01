// @ts-check
// An agent's page on a phone, where there's no sidebar: one row at the top of its header with "‹ Agents", back to the list the agent sits in,
// and a native select (the phone's own picker) to switch to another agent of that list without going back first. The list is the tree's own
// model (views.mjs followModel: the sidebar's reads, one set per page), never a list of its own. The computer has the sidebar for both, so the
// row is the phone's only (studio.css).
import { html, render, nothing, trusted } from "../../shell/tpl.mjs";
import { icon } from "../../kit/icons.mjs";
import { agentsLink, scopeKey, rowsIn, parseScope, rigsOf } from "./locations.mjs";
import { followModel } from "./views.mjs";
import { PWORDS } from "./agent-page.mjs";

/** @typedef {{ label: string, items: { id: string, name: string }[] }} Group */
const byName = (/** @type {{ name: string }} */ x, /** @type {{ name: string }} */ y) => x.name.localeCompare(y.name, undefined, { sensitivity: "base", numeric: true });

/**
 * The switcher's options: the agents of the agent's location, by rig and then by name (as the tree lists them), grouped by rig when the location has more
 * than one. The location is where the tree puts this agent once it has it, else `loc` (the page's own). The agent open now is always among
 * them, first when the tree doesn't list it yet (its reads still landing).
 * @param {{ locations: any[], rows: any[] }} model @param {string} loc @param {{ id: string, name: string }} current @returns {Group[]}
 */
export function switchOptions(model, loc, current) {
  const row = model.rows.find((r) => r.id === current.id);
  const rows = rowsIn(/** @type {any} */ (model), parseScope(scopeKey.loc(row?.loc ?? loc)));
  const rigs = rigsOf(rows), named = rigs.length > 1;
  /** @type {Group[]} */ const groups = rigs.map((g) => ({ label: named ? g.rig : "", items: [...g.rows].sort(byName).map((r) => ({ id: r.id, name: r.name })) }));
  if (!rows.some((r) => r.id === current.id)) groups.unshift({ label: "", items: [{ id: current.id, name: current.name }] });
  return groups;
}

/**
 * The row: "‹ Agents" (to `back`) and, when the list has another agent, the switcher. The select is the control (labelled "Switch agent", the
 * current agent selected); the words beside it are its face.
 * @param {{ back: string, groups: Group[], current: string, onPick: (id: string) => void }} o
 */
export function phoneNavTpl({ back, groups, current, onPick }) {
  const opt = (/** @type {{ id: string, name: string }} */ x) => html`<option value=${x.id} ?selected=${x.id === current}>${x.name}</option>`;
  const many = groups.reduce((n, g) => n + g.items.length, 0) > 1;
  return html`<a class="v2a-up" href=${back} data-phone-up><span aria-hidden="true">‹</span>${PWORDS.agents}</a>${many ? html`<label class="v2a-switch"><span class="v2a-switchface" aria-hidden="true">${PWORDS.switchAgent}${trusted(icon("down", { size: 14 }))}</span><select data-phone-switch aria-label=${PWORDS.switchAgent} @change=${(/** @type {any} */ e) => { const id = String(e.target.value ?? ""); if (id && id !== current) onPick(id); }}>${
    groups.map((g) => (g.label ? html`<optgroup label=${g.label}>${g.items.map(opt)}</optgroup>` : g.items.map(opt)))}</select></label>` : nothing}`;
}

/** Open another agent through Studio's router (ctx.go: no reload), on the tab open now; Conversation is an agent's address without one, and a
 *  tab the other agent doesn't have opens its first. @param {any} ctx @param {string} id @param {string} [tab] */
export const switchTo = (ctx, id, tab = "") => ctx.go(ctx.href({ agent: id, ...(tab && tab !== "conv" ? { tab } : {}) }));

/**
 * The row into its slot (an agent page's [data-phone-nav]), again as the tree's reads land; choosing an agent opens it (switchTo).
 * -> at(loc): the agent's location found later (a network agent's machine, once the switcher's list answers), for the link and the list.
 * @param {Element | null} slot @param {{ ctx: any, signal: AbortSignal, current: { id: string, name: string }, loc: string, tab?: string }} o
 */
export function phoneNav(slot, { ctx, signal, current, loc, tab = "" }) {
  let at = loc, model = /** @type {any} */ (null);
  const draw = () => {
    if (!slot || signal.aborted || !model) return;
    render(phoneNavTpl({ back: agentsLink({ scope: scopeKey.loc(at) }), groups: switchOptions(model, at, current), current: current.id,
      onPick: (id) => switchTo(ctx, id, tab) }), slot);
  };
  if (slot) followModel(ctx, signal, (m) => { model = m; draw(); });
  return { at: (/** @type {string} */ l) => { at = l; draw(); } };
}
