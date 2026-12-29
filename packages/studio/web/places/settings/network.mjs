// @ts-check
// The network's own Settings in a Studio whose machine is on an OpenRig network: how fast agents pick up work, the network's name and what
// it's for, the Advisor, and the morning front page, in that order. Every value is the network's (GET and PUT /api/studio/network/settings,
// server/places/lib/network-settings.mjs), so openrig.ai's Settings shows the same ones, and the words are the network's own, as it sent
// them: Studio adds a sentence only where the network sends none (STUDIO_NET_WORDS). The Advisor is changed on the network's own Settings;
// a Studio links there. A Studio with no network shows none of this. A network agent's page shows the step it inherits, or its own, with
// "Change for this agent" (pickupLineTpl).
import { html, nothing } from "../../shell/tpl.mjs";

/** Studio's own words, only where the network sends none. */
export const STUDIO_NET_WORDS = Object.freeze({
  /** The network's settings couldn't be read (the account out of reach, or an answer Studio couldn't read). */
  unread: "The network's settings can't be read right now.",
  /** A name another network of the person's already has, when the network sent no words of its own. */
  nameTaken: "You already have a network called that. Pick another name.",
  /** This Studio doesn't make changes (the host's writes are off). */
  readOnly: "Changing settings is turned off on this Studio.",
});

/** The settings page's own Cancel (index.mjs SWORDS.cancel). */
const CANCEL = "Cancel";

/** The reasons a read gave nothing for which the page says so; any other (no network, not enrolled, an account that doesn't offer them)
 *  shows nothing at all. */
const SAY_UNREAD = new Set(["unavailable", "unexpected"]);

/** A template the network sent, with its values in place: "<type> setting: <step>". @param {unknown} t @param {Record<string, string>} values */
export const fill = (t, values) => String(t ?? "").replace(/<([a-z]+)>/g, (m, k) => (k in values ? values[k] : m));

/** HH:MM minus hours, on a 24-hour clock. @param {string} hhmm @param {number} hours */
export function earlier(hhmm, hours) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm ?? ""));
  if (!m) return "";
  return `${String((((Number(m[1]) - hours) % 24) + 24) % 24).padStart(2, "0")}:${m[2]}`;
}
/** HH:MM in the person's own clock format ("5:00 AM", or "05:00" where 24-hour is theirs). @param {string} hhmm @param {string} [locale] */
export function clockWords(hhmm, locale = undefined) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm ?? ""));
  if (!m) return "";
  try { return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone: "UTC" }).format(new Date(Date.UTC(2000, 0, 1, Number(m[1]), Number(m[2])))); }
  catch { return hhmm; }
}
/** The time zones to choose from, the chosen one first when the list doesn't have it. @param {string} tz */
export function zonesWith(tz) {
  /** @type {string[]} */ let zones = [];
  try { zones = /** @type {any} */ (Intl).supportedValuesOf?.("timeZone") ?? []; } catch { zones = []; }
  return tz && !zones.includes(tz) ? [tz, ...zones] : zones.length ? zones : ["UTC"];
}
/** The person's own time zone, for a front page with none chosen yet. */
const ownZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

/** A step's words in a choice: the requests step says that messages wait. @param {any} n @param {string} s */
const stepChoice = (n, s) => `${n.words?.step?.[s] ?? s}${s === "requests" && n.words?.requestsHint ? ` (${n.words.requestsHint})` : ""}`;
/** A select of the steps. @param {any} n @param {string} value @param {Record<string, any>} attrs */
const stepSelect = (n, value, { name, label, disabled = false }) => html`<select class="or-select" name=${name} aria-label=${label} ?disabled=${disabled}>${
  (n.steps ?? []).map((/** @type {string} */ s) => html`<option value=${s} ?selected=${s === value}>${stepChoice(n, s)}</option>`)}</select>`;

/**
 * The change one section's form makes, as the host takes it, or null. values: the form's fields by name.
 * @param {"pickup" | "about" | "edition"} section @param {Record<string, string>} values @param {any} n the read
 */
export function changeOf(section, values, n) {
  if (section === "pickup") {
    const speeds = Object.fromEntries((n?.rows ?? []).map((/** @type {any} */ r) => [r.typeId, values[`step:${r.typeId}`] ?? r.step]).filter(([, s]) => (n?.steps ?? []).includes(s)));
    return Object.keys(speeds).length ? { speeds } : null;
  }
  if (section === "about") return { about: { name: String(values.name ?? ""), description: String(values.description ?? "") } };
  if (section === "edition") return /^\d{2}:\d{2}$/.test(values.time ?? "") && values.tz ? { edition: { time: values.time, tz: values.tz } } : null;
  return null;
}

/**
 * The page's side of the network's settings: the read, and a save that reads them again after, so the page always shows the network's
 * values (after a clash too: someone else changed it at the same moment). -> { load(), save(section, change), state }.
 * @param {{ api: (url: string, init?: any) => any }} ctx @param {AbortSignal} [signal]
 */
export function networkSettings(ctx, signal) {
  const url = "/api/studio/network/settings";
  const state = { /** @type {any} */ n: null, /** @type {string | null} */ busy: null, /** @type {{ section: string, text: string, bad?: boolean } | null} */ said: null };
  const load = async () => { state.n = await Promise.resolve().then(() => ctx.api(url, { signal })).catch(() => null); return state.n; };
  /** @param {string} section @param {any} change */
  const save = async (section, change) => {
    const w = state.n?.settings?.words ?? {};
    if (!change) { state.said = { section, text: String(w.failed ?? ""), bad: true }; return state; }
    state.busy = section; state.said = null;
    const r = await Promise.resolve().then(() => ctx.api(url, { method: "PUT", body: change })).catch(() => null);
    state.busy = null;
    // Read again either way: a save shows the value as the network has it now, and a clash shows the one someone else saved.
    await load();
    const text = r?.ok === true ? String(w.saved ?? "") : String(r?.message || (r?.reason === "name_taken" ? STUDIO_NET_WORDS.nameTaken : w.failed ?? ""));
    state.said = { section, text, ...(r?.ok === true ? {} : { bad: true }) };
    return state;
  };
  return { state, load, save };
}

/** One section's answer line. @param {any} said @param {string} section */
const saidTpl = (said, section) => (said?.section === section && said.text
  ? html`<p class="sub" role=${said.bad ? "alert" : "status"} data-network-said=${section}>${said.text}</p>` : nothing);
/** A section's Save. @param {any} w @param {any} st @param {string} section */
const saveTpl = (w, st, section) => html`<button class="or-btn primary small" type="submit" ?disabled=${!!st.busy} data-network-save=${section}>${st.busy === section ? w.saving : w.save}</button>`;

/**
 * The network's sections, in order, from a read; nothing for a Studio with no network.
 * @param {any} n the host's read @param {{ busy?: string | null, said?: any, editionTime?: string }} [st]
 * @param {(section: "pickup" | "about" | "edition", form: any) => void} [onSave] @param {(time: string) => void} [onTime]
 */
export function networkSectionsTpl(n, st = {}, onSave = () => {}, onTime = () => {}) {
  if (!n || n.available !== true) return n && SAY_UNREAD.has(n.why) ? html`<p class="v2a-note" role="status" data-network-settings-unread>${STUDIO_NET_WORDS.unread}</p>` : nothing;
  const s = n.settings ?? {}, w = s.words ?? {}, can = n.canChange === true, pw = n.words ?? {};
  const submit = (/** @type {"pickup" | "about" | "edition"} */ section) => (/** @type {any} */ ev) => { ev.preventDefault(); if (can && !st.busy) onSave(section, ev.target); };
  const sec = (/** @type {string} */ id, /** @type {unknown} */ body) => html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-network-section=${id}>${body}</section>`;
  const pickup = (n.rows ?? []).length ? sec("pickup", html`<h3 class="v2-sech">${pw.title}</h3><p class="sub">${pw.line}</p>
    <form class="or-form card" style="padding:var(--or-space-4)" @submit=${submit("pickup")}>${(n.rows ?? []).map((/** @type {any} */ r) => html`<div class="or-field" data-network-pickup=${r.typeId}><label>${r.type}</label>${
      stepSelect(n, r.step, { name: `step:${r.typeId}`, label: r.type, disabled: !can })}</div>`)}${can ? saveTpl(w, st, "pickup") : nothing}${saidTpl(st.said, "pickup")}</form>`) : nothing;
  const about = s.about ? sec("about", html`<h3 class="v2-sech">${w.about?.heading}</h3>
    <form class="or-form card" style="padding:var(--or-space-4)" @submit=${submit("about")}>
      <div class="or-field"><label for="net-settings-name">${w.about?.nameLabel}</label><input class="or-input" id="net-settings-name" name="name" maxlength="80" autocomplete="off" required .value=${s.about.name} ?disabled=${!can}><span class="sub">${w.about?.nameHint}</span></div>
      <div class="or-field"><label for="net-settings-about">${w.about?.label}</label><input class="or-input" id="net-settings-about" name="description" maxlength="80" autocomplete="off" placeholder=${w.about?.placeholder ?? nothing} .value=${s.about.description} ?disabled=${!can}><span class="sub">${w.about?.hint}</span></div>
      ${can ? saveTpl(w, st, "about") : nothing}${saidTpl(st.said, "about")}</form>`) : nothing;
  // The Advisor is changed on the network's own Settings; a Studio names it (when the network says who) and links there.
  const advisor = sec("advisor", html`<h3 class="v2-sech">${w.advisor?.heading}</h3><p class="sub">${w.advisor?.line}</p>${
    s.advisor?.name && w.advisor?.current ? html`<p data-network-advisor>${fill(w.advisor.current, { name: s.advisor.name })}</p>` : nothing}${
    n.settingsHref && w.advisor?.change ? html`<a class="or-arrow" href=${n.settingsHref} data-network-advisor-change>${w.advisor.change}</a>` : nothing}`);
  const zone = s.edition?.tz || ownZone(), time = st.editionTime || s.edition?.time || "07:00", f = w.frontPage ?? {};
  const edition = sec("front-page", html`<h3 class="v2-sech">${f.heading}</h3><p class="sub">${f.line}</p>
    <form class="or-form card" style="padding:var(--or-space-4)" @submit=${submit("edition")}>
      ${s.edition ? nothing : html`<p class="sub" data-network-edition-none>${f.noneChosen}</p>`}
      <div class="or-field"><label for="net-settings-time">${f.timeLabel}</label><input class="or-input" id="net-settings-time" name="time" type="time" step="300" required .value=${time} ?disabled=${!can}
        @input=${(/** @type {any} */ ev) => onTime(String(ev.target.value ?? ""))}></div>
      <div class="or-field"><label for="net-settings-zone">${f.zoneLabel}</label><select class="or-select" id="net-settings-zone" name="tz" ?disabled=${!can}>${
        zonesWith(zone).map((z) => html`<option value=${z} ?selected=${z === zone}>${z}</option>`)}</select></div>
      <p class="sub" data-network-edition-due>${fill(f.due, { post: clockWords(earlier(time, 2)), journal: clockWords(earlier(time, 1)) })}</p>
      <p class="sub" data-network-edition-running>${s.arrives?.at ? fill(f.running, { time: clockWords(s.arrives.at) }) : f.notYet}</p>
      ${can ? saveTpl(w, st, "edition") : nothing}${saidTpl(st.said, "edition")}</form>`);
  return html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-network-settings><h2 class="v2-sech">${n.network?.name || w.title}</h2>${
    w.lede ? html`<p class="sub">${w.lede}</p>` : nothing}${can ? nothing : html`<p class="sub" data-network-read-only>${STUDIO_NET_WORDS.readOnly}</p>`}${pickup}${about}${advisor}${edition}</section>`;
}

/** A form's fields by name. @param {any} form @returns {Record<string, string>} */
export function formValues(form) {
  /** @type {Record<string, string>} */ const out = {};
  for (const el of form?.elements ?? []) if (el?.name) out[el.name] = String(el.value ?? "");
  return out;
}

/** One network agent's step from a read, or null: its own, or the one it inherits. @param {any} n @param {string} id */
export const agentPickupOf = (n, id) => (n?.available === true ? (n.agents ?? []).find((/** @type {any} */ a) => a?.id === id) ?? null : null);

/**
 * A network agent's step, on its page: "<type> setting: <step> · Change for this agent", or "Just this agent: <step> · Use the <type>
 * setting"; the choice opens in place.
 * @param {any} n the read @param {any} p the agent's step (agentPickupOf)
 * @param {{ open?: boolean, busy?: boolean, said?: any, on?: (what: "open" | "cancel" | "save" | "type", el?: any) => void }} [st]
 */
export function pickupLineTpl(n, p, st = {}) {
  const w = n?.words ?? {}, sw = n?.settings?.words ?? {}, on = st.on ?? (() => {}), can = n?.canChange === true;
  const step = w.stepInLine?.[p.step] ?? p.step, own = p.from === "agent";
  const line = own ? fill(w.own, { step }) : fill(w.inherited, { type: p.type, step });
  const action = !can ? nothing : own
    ? html` · <button class="or-link" type="button" data-agent-pickup-use-type ?disabled=${st.busy} @click=${() => on("type")}>${fill(w.useType, { type: p.type })}</button>`
    : st.open ? nothing : html` · <button class="or-link" type="button" data-agent-pickup-change @click=${() => on("open")}>${w.change}</button>`;
  const form = can && st.open ? html`<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:6px" data-agent-pickup-form>${stepSelect(n, p.step, { name: "step", label: String(w.change ?? "") })}<button class="or-btn primary small" type="button" ?disabled=${st.busy}
    @click=${(/** @type {any} */ ev) => on("save", ev.target.closest("[data-agent-pickup-form]"))}>${st.busy ? sw.saving : sw.save}</button><button class="or-btn ghost small" type="button" ?disabled=${st.busy} @click=${() => on("cancel")}>${CANCEL}</button></div>` : nothing;
  return html`<span data-agent-pickup-line=${own ? "own" : "type"}>${line}${action}</span>${form}${st.said?.text ? html`<p class="sub" role=${st.said.bad ? "alert" : "status"}>${st.said.text}</p>` : nothing}`;
}
