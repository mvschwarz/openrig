// @ts-check
// Settings: a machine's OpenRig settings. Each setting's value, its default and where it comes from, grouped as Core groups them, with a
// search. Core's browser-safe view is the one source (server/places/settings.mjs): a credential, token, key or instruction body is never on
// this page, only that it's withheld and why. This computer's settings change here: each one Core says can be written gets Change, with
// the input its rules call for (Yes/No, its choices, a number in its range, text). After a save, the page shows the setting as Core reads
// it now. One that takes effect at a restart says so; nothing restarts by itself. One a profile that manages this machine sets is read only
// and says why. One that decides who can reach this computer asks first, naming the effect. A paired machine's stay read only.
import { html, render, nothing, mount, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";   // the kit's one waiting mark
import { icon } from "../../kit/icons.mjs";
import { pairedMachines } from "../../shell/paired.mjs";
import { hereName } from "../agents/machines.mjs";

export const SWORDS = Object.freeze({
  title: "Settings",
  lede: (/** @type {string} */ where) => `OpenRig's settings on ${where}: each one's value, its default, and where the value comes from.`,
  change: "Read only here. To change a setting, run", command: "rig config set <setting> <value>", on: (/** @type {string} */ where) => `on ${where}.`,
  locations: "Locations",
  reading: (/** @type {string} */ where) => `Reading the settings on ${where}…`,
  find: "Find a setting", none: "No setting matches.", nothing: "OpenRig reported no settings here.",
  setting: "Setting", value: "Value", from: "Comes from",
  dflt: (/** @type {string} */ v) => `Default: ${v}.`, restart: "Takes effect when OpenRig restarts.",
  withheld: "Withheld", unavailable: "Not available", empty: "Not set",
  files: "Where they're kept", notHere: "Not shown here",
  read: (/** @type {string} */ t) => `Read at ${t}.`,
  changeHere: "To change a setting, use its Change button, or run",
  edit: (/** @type {string} */ key) => `Change ${key}`, editWord: "Change", save: "Save", reset: "Reset to default", cancel: "Cancel", saving: "Saving…",
  saved: "Saved.", savedRestart: "Saved. It takes effect when OpenRig restarts; restart it when you're ready.",
  fromEnv: "Set by an environment variable, which wins over this page. Change it where OpenRig is started.",
  yes: "Yes", no: "No", range: (/** @type {number | undefined} */ min, /** @type {number | undefined} */ max) => min !== undefined && max !== undefined ? `From ${min} to ${max}.` : min !== undefined ? `At least ${min}.` : `At most ${max}.`,
  failed: "The change couldn't be sent. Try again.",
  savedUnread: "Saved. Reload to see it as OpenRig reads it now.",
  unconfirmed: "OpenRig didn't confirm the change. The setting is shown as OpenRig reads it now.",
  wholeNumber: "Enter a whole number.", chooseFirst: "Choose a value first.",
  managed: (/** @type {string | null} */ profile) => profile ? `Set by the ${profile} profile, so it can't be changed here.` : "Set by a profile that manages this machine, so it can't be changed here.",
  // A setting that decides who can reach this computer: what it decides, then what a wrong value does and how it's fixed.
  door: (/** @type {string} */ key) => `${key} ${key === "daemon.host" ? "decides which address OpenRig listens on" : "decides which pages and addresses can reach OpenRig on this computer"}. A wrong value can shut this Studio out after OpenRig restarts; then fix it with rig config.`,
  saveIt: "Save it",
});
/** The settings that decide who can reach OpenRig on this computer: a change asks first. */
export const DOOR_KEYS = new Set(["daemon.host", "daemon.allowed_hosts", "daemon.allowed_origins"]);

/** A settings source's state in words; the normal one (found) says nothing. @param {string} s */
export const stateWords = (s) => ({ present: "", missing: "not created yet, so the defaults apply", malformed: "can't be read as settings",
  unavailable: "couldn't be read" })[s] ?? "";
/** Where a value comes from, in words (Core's source names; anything else as it came). @param {string} s */
export const sourceWords = (s) => ({ env: "Environment variable", environment: "Environment variable", file: "Settings file", default: "Default",
  derived: "Default", unavailable: "Not available", unknown: "Not known" })[s] ?? (s ? s.charAt(0).toUpperCase() + s.slice(1) : "Not known");
/** A group's name ("slack" -> "Slack", "health_policy" -> "Health policy"). @param {string} id */
export const groupLabel = (id) => { const t = String(id || "other").replace(/[_-]+/g, " ").trim(); return ({ ui: "UI", tui: "TUI", ssh: "SSH" })[t.toLowerCase()] ?? t.charAt(0).toUpperCase() + t.slice(1); };
/** A value as words: a list joined, true/false as Yes/No, an empty one as Not set. @param {unknown} v */
export function valueWords(v) {
  if (v === null || v === undefined || v === "") return SWORDS.empty;
  if (Array.isArray(v)) return v.length ? v.join(", ") : SWORDS.empty;
  if (v === true) return "Yes"; if (v === false) return "No";
  return String(v);
}
/** The groups, each with only its settings that match the search (key, value or group), in Core's order; empty groups dropped.
 *  @param {any[]} groups @param {string} q */
export function matching(groups, q) {
  const t = String(q ?? "").trim().toLowerCase();
  return (Array.isArray(groups) ? groups : []).map((g) => ({ ...g, entries: (g.entries ?? []).filter((/** @type {any} */ e) => !t
    || `${e.key} ${valueWords(e.value)} ${groupLabel(g.id)}`.toLowerCase().includes(t)) })).filter((g) => g.entries.length);
}

/** The input for a new value, by Core's rules for the key. An unset Yes/No or choice starts on Not set: nothing is picked for the person.
 *  @param {any} e */
export const inputTpl = (e) => {
  const t = e.edit?.type, cur = e.value === undefined || e.value === null ? "" : String(e.value);
  const unset = html`<option value="" selected>${SWORDS.empty}</option>`;
  if (t === "boolean") {
    const on = cur === "true", off = cur === "false";
    return html`<select data-setting-input aria-label=${SWORDS.edit(e.key)}>${on || off ? nothing : unset}<option value="true" ?selected=${on}>${SWORDS.yes}</option><option value="false" ?selected=${off}>${SWORDS.no}</option></select>`;
  }
  if (t === "enum" && e.edit.choices?.length) return html`<select data-setting-input aria-label=${SWORDS.edit(e.key)}>${e.edit.choices.includes(cur) ? nothing : unset}${e.edit.choices.map((/** @type {string} */ c) => html`<option value=${c} ?selected=${c === cur}>${c}</option>`)}</select>`;
  if (t === "integer") return html`<input type="number" step="1" data-setting-input aria-label=${SWORDS.edit(e.key)} .value=${cur} min=${e.edit.range?.min ?? nothing} max=${e.edit.range?.max ?? nothing}>`;
  return html`<input type="text" data-setting-input aria-label=${SWORDS.edit(e.key)} .value=${Array.isArray(e.value) ? e.value.join(", ") : cur} autocomplete="off" spellcheck="false" style="width:100%">`;
};
/** One setting's row. ed: this page's edit state (which key is open, a save on its way, a change waiting on its confirm, the last answer's line).
 *  @param {any} e @param {{ open?: string | null, busy?: boolean, confirm?: { key: string, value: string } | null, said?: { key: string, text: string, bad?: boolean } | null, on?: (what: string, key: string, el?: any) => void, can?: boolean }} [ed] */
export const rowTpl = (e, ed = {}) => {
  const val = e.visibility === "withheld" ? html`<span class="muted">${SWORDS.withheld}</span>`
    : e.visibility === "unavailable" ? html`<span class="muted">${SWORDS.unavailable}</span>` : html`<span data-value>${valueWords(e.value)}</span>`;
  const differs = "defaultValue" in e && e.visibility === "shown" && valueWords(e.defaultValue) !== valueWords(e.value);
  const notes = [differs ? SWORDS.dflt(valueWords(e.defaultValue)) : "", e.visibility !== "shown" && e.reason ? e.reason : "", e.restart ? SWORDS.restart : "",
    e.fromEnv ? SWORDS.fromEnv : "", e.managed ? SWORDS.managed(e.managed.profile) : "", e.managed?.reason ?? ""].filter(Boolean);
  const open = ed.open === e.key, said = ed.said?.key === e.key ? ed.said : null, on = ed.on ?? (() => {});
  const editor = !ed.can || !e.edit ? nothing : open
    ? html`<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:6px" data-setting-editor>${inputTpl(e)}<button class="or-btn primary small" type="button" data-setting-save ?disabled=${ed.busy}
        @click=${(/** @type {any} */ ev) => on("save", e.key, ev.target.closest("tr"))}>${ed.busy ? SWORDS.saving : SWORDS.save}</button>${e.source === "file" ? html`<button class="or-btn small" type="button" data-setting-reset ?disabled=${ed.busy}
        @click=${() => on("reset", e.key)}>${SWORDS.reset}</button>` : nothing}<button class="or-btn ghost small" type="button" data-setting-cancel ?disabled=${ed.busy} @click=${() => on("cancel", e.key)}>${SWORDS.cancel}</button></div>
      ${e.edit.range ? html`<div class="sub">${SWORDS.range(e.edit.range.min, e.edit.range.max)}</div>` : nothing}
      ${ed.confirm?.key === e.key ? html`<div class="sub" role="alert" data-setting-confirm>${SWORDS.door(e.key)} <span class="row" style="gap:8px;display:inline-flex"><button class="or-btn danger small" type="button" data-setting-confirm-save ?disabled=${ed.busy}
        @click=${() => on("confirm", e.key)}>${SWORDS.saveIt}</button><button class="or-btn ghost small" type="button" ?disabled=${ed.busy} @click=${() => on("cancel", e.key)}>${SWORDS.cancel}</button></span></div>` : nothing}`
    : html`<button class="or-link" type="button" data-setting-edit style="margin-left:12px" aria-label=${SWORDS.edit(e.key)} @click=${() => on("open", e.key)}>${SWORDS.editWord}</button>`;
  const line = said ? html`<div class="sub" role=${said.bad ? "alert" : "status"} data-setting-said>${said.text}</div>` : nothing;
  return html`<tr data-setting=${e.key}><td class="mono" style="width:34%;word-break:break-all">${e.key}</td><td>${open ? nothing : val}${notes.length ? html`<div class="sub">${notes.join(" ")}</div>` : nothing}${editor}${line}</td><td class="muted" style="width:18%">${sourceWords(e.source)}</td></tr>`;
};

/** The page from an answer. @param {any} d @param {string} where @param {string} q @param {(q: string) => void} onFind
 *  @param {Parameters<typeof rowTpl>[1]} [ed] */
export function pageTpl(d, where, q, onFind, ed = {}) {
  const head = html`<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${SWORDS.title}</h1><p class="v2-sub">${SWORDS.lede(where)}</p></div></header>`;
  if (!d || d.ok !== true) return html`<div class="v2-page" data-settings>${head}<p class="v2a-note" role="status" data-settings-why>${d?.why ?? "The settings couldn't be read just now."}</p></div>`;
  const groups = matching(d.groups, q), any = (d.groups ?? []).some((/** @type {any} */ g) => g.entries?.length);
  const at = d.observedAt && Number.isFinite(Date.parse(d.observedAt)) ? new Date(d.observedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
  return html`<div class="v2-page" data-settings>${head}
    <p class="sub" data-settings-change>${ed.can ? SWORDS.changeHere : SWORDS.change} <code class="mono">${SWORDS.command}</code> ${SWORDS.on(where)}${at ? html` ${SWORDS.read(at)}` : nothing}</p>
    ${any ? html`<label class="or-search">${trusted(icon("search", { size: 14 }))}<input type="search" data-settings-find placeholder=${SWORDS.find} aria-label=${SWORDS.find} autocomplete="off" .value=${q}
      @input=${(/** @type {any} */ ev) => onFind(ev.target.value)}></label>` : nothing}
    ${!any ? html`<p class="muted">${SWORDS.nothing}</p>` : !groups.length ? html`<p class="muted" data-settings-none>${SWORDS.none}</p>`
      : groups.map((g) => html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-settings-group=${g.id}><h2 class="v2-sech">${groupLabel(g.id)}</h2><div class="card tblw"><table class="tbl">
        <thead><tr><th>${SWORDS.setting}</th><th>${SWORDS.value}</th><th>${SWORDS.from}</th></tr></thead><tbody>${g.entries.map((/** @type {any} */ e) => rowTpl(e, ed))}</tbody></table></div></section>`)}
    ${d.sources?.length ? html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-settings-sources><h2 class="v2-sech">${SWORDS.files}</h2><ul class="sub">${d.sources.map((/** @type {any} */ s) => html`<li>${groupLabel(s.id)}${s.path ? html`: <span class="mono">${s.path}</span>` : nothing}${stateWords(s.state) ? ` (${stateWords(s.state)})` : ""}</li>`)}</ul></section>` : nothing}
    ${d.exclusions?.length ? html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-settings-excluded><h2 class="v2-sech">${SWORDS.notHere}</h2><ul class="sub">${d.exclusions.map((/** @type {string} */ x) => html`<li>${x}</li>`)}</ul></section>` : nothing}
  </div>`;
}

export default /** @satisfies {import("../../types").Place} */ ({
  id: "settings", label: "Settings", glyph: "settings", order: 70, sideButton: "Settings",
  parse(segments) { return !segments.length ? {} : segments.length === 2 && segments[0] === "m" && segments[1] ? { machine: segments[1] } : null; },
  href(r = {}) { return r.machine ? `/m/${encodeURIComponent(r.machine)}` : ""; },

  async sidebar(el, route, ctx, signal) {
    const root = mount(el), here = hereName(ctx);
    const link = (/** @type {string} */ label, /** @type {string | undefined} */ machine) => html`<a class="tn" href=${ctx.href({ settings: machine ? { machine } : {} })}
      aria-current=${(route.machine ?? "") === (machine ?? "") ? "true" : nothing} data-settings-machine=${machine ?? ""}><span>${label}</span></a>`;
    // One heading for every machine, as Files' sidebar has it: this computer first, then each paired machine.
    const draw = (/** @type {any[] | null} */ ms) => render(html`<div class="tree"><h5 class="fl-h">${SWORDS.locations}</h5>${link(here, undefined)}${
      ms?.length ? ms.map((m) => link(String(m.name ?? m.id), String(m.id))) : nothing}</div>`, root);
    draw(null);
    const ms = await pairedMachines(ctx); if (signal.aborted) return;
    draw(ms);
  },

  async main(el, route, ctx, signal) {
    const root = mount(el);
    const ms = route.machine ? await pairedMachines(ctx) : null; if (signal.aborted) return;
    const where = route.machine ? String((ms ?? []).find((m) => m.id === route.machine)?.name ?? route.machine) : hereName(ctx);
    render(html`<div class="v2-page">${trusted(waiting(SWORDS.reading(where)))}</div>`, root);
    const d = await Promise.resolve(ctx.api(route.machine ? `/api/places/settings/m/${encodeURIComponent(route.machine)}` : "/api/places/settings/", { signal })).catch(() => null);
    if (signal.aborted) return;
    const name = d?.machine?.name ?? where;
    let q = "";
    // This computer's settings change here (the server says whether this Studio may: canChange); a paired machine's never do.
    /** @type {{ open: string | null, busy: boolean, confirm: { key: string, value: string } | null, said: { key: string, text: string, bad?: boolean } | null }} */
    const st = { open: null, busy: false, confirm: null, said: null };
    const can = !route.machine && d?.ok === true && d?.canChange === true;
    /** Put Core's read-back entry in place of the old one. @param {any} entry */
    const replace = (entry) => { for (const g of d?.groups ?? []) g.entries = g.entries.map((/** @type {any} */ x) => (x.key === entry.key ? entry : x)); };
    const send = async (/** @type {"set" | "reset"} */ what, /** @type {string} */ key, /** @type {string} */ value) => {
      st.busy = true; draw();
      const r = await Promise.resolve(ctx.api(`/api/places/settings/${what}`, { method: "POST", body: what === "set" ? { key, value } : { key } })).catch(() => null);
      st.busy = false;
      if (signal.aborted) return;
      if (r?.entry) replace(r.entry);
      // Settled: saved, or sent and not confirmed (Core then shows the setting as it reads it now, or couldn't be read again). Either way
      // the editor closes on what OpenRig reads; only a refusal (Core's words) keeps it open to try another value.
      const settled = r?.ok === true || (r?.ok === false && (!!r.entry || r.unread === true));
      // Not read back: read the whole page again, so the row never shows the old value beside "Saved".
      let unread = false;
      if (settled && !r.entry) {
        const again = await Promise.resolve(ctx.api("/api/places/settings/", { signal })).catch(() => null);
        if (signal.aborted) return;
        if (again?.ok === true) { d.groups = again.groups; d.observedAt = again.observedAt; } else unread = true;
      }
      st.said = r?.ok === true ? { key, text: unread ? SWORDS.savedUnread : r.restart ? SWORDS.savedRestart : SWORDS.saved }
        : { key, text: settled && !r.entry && !unread ? SWORDS.unconfirmed : String(r?.why || SWORDS.failed), bad: true };
      if (settled) st.open = null;
      draw();
    };
    /** @param {string} what @param {string} key @param {any} [row] */
    const on = (what, key, row) => {
      if (st.busy) return;
      if (what === "open") { st.open = key; st.said = null; st.confirm = null; draw(); root.querySelector(`[data-setting="${CSS.escape(key)}"] [data-setting-input]`)?.focus?.(); return; }
      else if (what === "cancel") { st.open = null; st.said = null; st.confirm = null; }
      else if (what === "reset") { st.confirm = null; return void send("reset", key, ""); }
      else if (what === "confirm" && st.confirm?.key === key) { const value = st.confirm.value; st.confirm = null; return void send("set", key, value); }
      else if (what === "save") {
        const el = row?.querySelector?.("[data-setting-input]");
        // A number field the browser emptied (it drops "abc"): said here, never sent to Core as an empty value.
        if (el?.type === "number" && (el.value === "" || el.validity?.badInput)) { st.said = { key, text: SWORDS.wholeNumber, bad: true }; draw(); return; }
        // A Yes/No or choice still on Not set: nothing to send.
        if (el?.tagName === "SELECT" && el.value === "") { st.said = { key, text: SWORDS.chooseFirst, bad: true }; draw(); return; }
        const value = String(el?.value ?? "");
        // Who can reach this computer: asked first, naming the effect; Save it sends exactly this value.
        if (DOOR_KEYS.has(key)) { st.confirm = { key, value }; st.said = null; draw(); return; }
        return void send("set", key, value);
      }
      draw();
    };
    const draw = () => { if (!signal.aborted) render(pageTpl(d, name, q, (v) => { q = v; draw(); }, { ...st, on, can }), root); };
    draw();
  },
});
