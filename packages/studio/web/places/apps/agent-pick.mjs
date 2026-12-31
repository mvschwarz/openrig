// @ts-check
// An app's agent (the app skills contract): the open app's header part "Agent: <name> · Change" / "Agent: none · Choose", and the pick step
// it opens in place. Picking moves the app's skill (if it ships one) to that agent; Core records it (POST /api/studio/apps/<id>/agent) and
// takes it from the agent before. Any admitted person may pick or change it. Talk to with no agent opens the same step; the pick then opens
// Talk to with that agent, in one click. Only Claude Code and Codex agents are offered: those are the runtimes whose seats take skills.
import { html, nothing, render } from "../../shell/tpl.mjs";
import { ADD_ROUTE } from "../agents/machines.mjs";

const KIND = { "claude-code": "Claude Code", codex: "Codex" };
/** A name's possessive: one ending in "s" takes only an apostrophe ("deliveries' skill"), any other "'s". */
export const poss = (/** @type {string} */ name) => (/s$/i.test(String(name)) ? `${name}'` : `${name}'s`);
const short = (/** @type {unknown} */ who) => String(who ?? "").split("@")[0];

export const PWORDS = {
  agent: "Agent:", none: "none", change: "Change", choose: "Choose",
  title: (/** @type {string} */ app) => `Which agent works with ${app}?`,
  disclose: (/** @type {string} */ app, /** @type {string} */ computer) => `${app} gives the agent you choose its skill: how to use ${app}, including scripts that run on ${computer || "this computer"}.`,
  talkFirst: "Choose one, and Talk to opens with it.",
  current: (/** @type {string} */ app) => `Works with ${app} now`,
  noAgents: "No Claude Code or Codex agent here yet.", addMachine: "Add a machine or app",
  picked: (/** @type {string} */ agent, /** @type {string} */ app) => `${agent} works with ${app} now.`,
  switched: (/** @type {string} */ agent, /** @type {string} */ app, /** @type {string} */ old) => `${agent} works with ${app} now. Removed ${poss(app)} skill from ${old}.`,
  unpicked: (/** @type {string} */ app, /** @type {string} */ old) => `Removed ${poss(app)} skill from ${old}.`,
  // Only where it's true: the agent took the skill on disk but isn't reading it yet (its running session didn't reload).
  nextStart: (/** @type {string} */ agent, /** @type {string} */ app) => `${agent} gets ${poss(app)} skill when it next starts.`,
  clash: (/** @type {string} */ agent, /** @type {string} */ app, /** @type {string} */ skill) => `${agent} didn't get ${poss(app)} ${skill} skill: it already has one called ${skill}.`,
  nextStartTalk: (/** @type {string} */ agent, /** @type {string} */ app) => `${agent} gets ${poss(app)} skill when it next starts, so it doesn't know ${app} yet.`,
  failed: "The app's agent couldn't be changed just now.", unread: "The agents here couldn't be read just now.",
  close: "Close", noAgent: "No agent",
  removes: (/** @type {string} */ app, /** @type {string} */ old) => `Removes ${poss(app)} skill from ${old}.`,
  // While Core moves the skill (it can take a while: the agent is told to read its skills again), said under the list.
  giving: (/** @type {string} */ agent, /** @type {string} */ app) => `Giving ${agent} ${poss(app)} skill…`,
  removing: (/** @type {string} */ app) => `Removing ${poss(app)} skill…`,
  // Only when the seat's skills folder couldn't be changed (the pick itself was recorded).
  diskNotGiven: (/** @type {string} */ agent, /** @type {string} */ app) => `${agent} works with ${app} now, but its skill couldn't be updated. Check its skills folder, then try again.`,
  // The header when Core's record of the app's agent couldn't be read just now (the name shown is the last one known, if any).
  unknown: "not known just now",
  diskNotTaken: (/** @type {string} */ app, /** @type {string} */ old) => `${poss(app)} skill couldn't be taken from ${old}: its skills folder couldn't be changed.`,
};

/** The agents a person may pick: Claude Code and Codex agents from Studio's roster, as { id, name, kind }. null when the roster isn't read. */
export function pickable(/** @type {any} */ roster) {
  if (!roster || !Array.isArray(roster.agents)) return null;
  return roster.agents.map((/** @type {any} */ a) => ({ id: String(a?.id ?? ""), name: String(a?.name || short(a?.id)), kind: KIND[/** @type {keyof KIND} */ (a?.about?.runtime || a?.app || "")] }))
    .filter((a) => a.id.includes("@") && a.kind);
}

/** The header part. */
export const agentPartTpl = (/** @type {{ by: string | null, agentUnread?: boolean }} */ a, /** @type {string} */ name = a.by ? short(a.by) : "") => html`<span class="ap-part ap-agent" data-app-agent>${PWORDS.agent} <span class="ap-agent-name" title=${a.by ? name : nothing}>${a.agentUnread === true ? PWORDS.unknown : a.by ? name : PWORDS.none}</span> · <button class="ap-agent-btn" type="button" data-app-agent-open>${a.by || a.agentUnread === true ? PWORDS.change : PWORDS.choose}</button></span>`;

/**
 * Draws the pick step into `slot` and handles a pick. `opts.talk`: opened from Talk to with no agent (the pick opens Talk to with it).
 * `done(seat, line)`: called after Core took the pick, with the new agent (or null) and what moved, so the page redraws (and, from Talk to,
 * opens the conversation with it).
 * @param {HTMLElement} slot @param {any} a the app @param {any} ctx @param {AbortSignal} signal
 * @param {{ talk?: boolean, computer?: string, done: (seat: string | null, line: string) => void }} opts
 */
/** The step that owns a slot now (openPick). */
const OWNER = Symbol("ap-pick-owner");

export async function openPick(slot, a, ctx, signal, opts) {
  const draw = (/** @type {unknown} */ body) => render(html`<section class="ap-pick" data-app-pick aria-labelledby="ap-pick-t"><h2 class="ap-pick-title" id="ap-pick-t">${PWORDS.title(a.name)}</h2>${
    opts.talk ? html`<p class="ap-pick-sub" data-app-pick-talk>${PWORDS.talkFirst}</p>` : nothing}${
    a.skills === true ? html`<p class="ap-pick-sub" data-app-pick-disclose>${PWORDS.disclose(a.name, opts.computer ?? "")}</p>` : nothing}${body}<button class="or-btn small ap-pick-close" type="button" data-app-pick-close>${PWORDS.close}</button></section>`, slot);
  // The keyboard goes with the step: into it when it opens (its title), back to what opened it when it closes (Close, Escape, a pick
  // that keeps the page). Escape anywhere in the step closes it.
  const opener = /** @type {HTMLElement | null} */ (slot.ownerDocument?.activeElement ?? null);
  // A menu item that opened it is hidden once its menu closes (a closed menu's items can still have an offsetParent): the keyboard goes
  // back to that menu's own button instead.
  const back = () => (opener?.isConnected && opener.offsetParent !== null && !opener.closest("details:not([open])") ? opener
    : /** @type {HTMLElement | null} */ (opener?.closest?.("details")?.querySelector("summary") ?? null));
  // A closed step stays closed: a roster read still on its way when the person closed it draws nothing.
  // The slot's current step is this one until it's closed or another opens in it: a late answer draws only into its own step.
  let closed = false;
  const me = Symbol("pick"), slotOf = /** @type {any} */ (slot);
  slotOf[OWNER] = me;
  const mine = () => !closed && slotOf[OWNER] === me;
  const close = () => { closed = true; render(nothing, slot); slot.removeEventListener("keydown", onKey); back()?.focus(); };
  const onKey = (/** @type {KeyboardEvent} */ e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
  slot.addEventListener("keydown", onKey);
  signal.addEventListener("abort", () => slot.removeEventListener("keydown", onKey), { once: true });
  draw(html`<p class="ap-pick-sub" aria-busy="true">…</p>`);
  const title = /** @type {HTMLElement | null} */ (slot.querySelector("#ap-pick-t"));
  if (title) { title.tabIndex = -1; title.focus(); }
  slot.querySelector("[data-app-pick-close]")?.addEventListener("click", close);
  const roster = await ctx.api("/api/studio/agents", { signal }).catch(() => null);
  if (signal.aborted || !mine()) return;
  const list = pickable(roster);
  // The agent marked as this app's now: only one Core's record was read for (an unread record names no row as current).
  const current = a.agentUnread === true ? null : a.by;
  const clearable = !!current || a.agentUnread === true;
  const pick = async (/** @type {string | null} */ seat) => {
    slot.querySelectorAll("button[data-app-pick-seat], button[data-app-pick-none]").forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = true; });
    const busy = slot.querySelector("[data-app-pick-busy]");
    if (busy && a.skills === true) {
      busy.textContent = seat ? PWORDS.giving(list?.find((x) => x.id === seat)?.name ?? short(seat), a.name) : PWORDS.removing(a.name);
      slot.querySelector(".ap-pick-list")?.setAttribute("aria-busy", "true");
    }
    const r = await ctx.api(`/api/studio/apps/${encodeURIComponent(a.id)}/agent`, { method: "POST", body: { seat } }).catch(() => null);
    if (signal.aborted) return;
    // A failure changed nothing, so it's said only in a step still open; a success refreshes the app even once the step is closed.
    if (!r?.ok) {
      if (!mine()) return;
      draw(html`<p class="ap-pick-sub" role="alert" data-app-pick-failed>${typeof r?.why === "string" && r.why ? r.why : PWORDS.failed}</p>`);
      slot.querySelector("[data-app-pick-close]")?.addEventListener("click", close);
      return;
    }
    const name = seat ? (list?.find((x) => x.id === seat)?.name ?? short(seat)) : "", old = r.removedFrom ? (list?.find((x) => x.id === r.removedFrom)?.name ?? short(r.removedFrom)) : "";
    const givenOk = r.givenDisk !== false, removedOk = r.removedDisk !== false;
    const later = !!seat && givenOk && a.skills === true && r.givenLive === false ? (opts.talk ? PWORDS.nextStartTalk(name, a.name) : PWORDS.nextStart(name, a.name)) : "";
    // A skill it didn't get, said: one named like a skill it already has.
    const notGiven = seat && Array.isArray(r.notGiven) ? r.notGiven : [];
    const skipped = notGiven.filter((/** @type {any} */ x) => x.kind === "clash").map((/** @type {any} */ x) => PWORDS.clash(name, a.name, String(x.skill)));
    const notTaken = old && a.skills === true && !removedOk ? PWORDS.diskNotTaken(a.name, old) : "";
    const line = [!seat ? (old && a.skills === true && removedOk ? PWORDS.unpicked(a.name, old) : "")
      : a.skills === true && !givenOk ? PWORDS.diskNotGiven(name, a.name)
      : old && a.skills === true && removedOk ? PWORDS.switched(name, a.name, old) : PWORDS.picked(name, a.name), notTaken, later, ...skipped].filter(Boolean).join(" ");
    close();
    opts.done(seat, line);
  };
  // A roster that can't be read says so, and No agent is still offered when it would be: clearing needs no roster.
  draw(list === null ? html`<p class="ap-pick-sub" role="alert">${PWORDS.unread}</p>${clearable ? html`<ul class="ap-pick-list" role="list"><li><button class="ap-pick-row" type="button" data-app-pick-none><span class="ap-pick-name">${PWORDS.noAgent}</span></button></li></ul>` : nothing}<p class="ap-pick-sub" role="status" data-app-pick-busy></p>`
    : html`${!list.length ? html`<p class="ap-pick-sub" data-app-pick-none>${PWORDS.noAgents} <a class="or-link" href=${ctx.href({ agent: ADD_ROUTE })}>${PWORDS.addMachine}</a></p>` : nothing}${
      // No agent is offered whenever the app has one, listed or not (an agent that's gone or offline can still be cleared), and when Core's
      // record couldn't be read, so an agent nobody can name just now can still be cleared; its hint then names no one.
      list.length || clearable ? html`<ul class="ap-pick-list" role="list">${list.map((x) => html`<li><button class="ap-pick-row" type="button" data-app-pick-seat=${x.id} aria-current=${x.id === current ? "true" : nothing}><span class="ap-pick-name">${x.name}</span><span class="ap-pick-kind">${x.kind}</span>${x.id === current ? html`<span class="ap-pick-now">${PWORDS.current(a.name)}</span>` : nothing}</button></li>`)}${
      clearable ? html`<li><button class="ap-pick-row" type="button" data-app-pick-none><span class="ap-pick-name">${PWORDS.noAgent}</span>${a.skills === true && current
        ? html`<span class="ap-pick-kind">${PWORDS.removes(a.name, list.find((x) => x.id === current)?.name ?? short(current))}</span>` : nothing}</button></li>` : nothing}</ul>` : nothing}<p class="ap-pick-sub" role="status" data-app-pick-busy></p>`);
  // Only the No agent button clears: the empty roster's line (data-app-pick-none too) holds a link that only goes elsewhere.
  slot.querySelector("button[data-app-pick-none]")?.addEventListener("click", () => pick(null));
  slot.querySelector("[data-app-pick-close]")?.addEventListener("click", close);
  slot.querySelectorAll("button[data-app-pick-seat]").forEach((b) => b.addEventListener("click", () => {
    const seat = /** @type {HTMLElement} */ (b).dataset.appPickSeat ?? "";
    if (seat === current && opts.talk) { close(); opts.done(seat, ""); return; }
    pick(seat);
  }));
}
