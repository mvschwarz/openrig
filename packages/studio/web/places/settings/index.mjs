// @ts-check
// Settings: a machine's OpenRig settings. Each setting's value, its default and where it comes from, grouped as Core groups them, with a
// search. Core's browser-safe view is the one source (server/places/settings.mjs): a credential, token, key or instruction body is never on
// this page, only that it's withheld and why. This computer's settings change here: each one Core says can be written gets Change, with
// the input its rules call for (Yes/No, its choices, a number in its range, text). After a save, the page shows the setting as Core reads
// it now. One that takes effect at a restart says so; nothing restarts by itself. One a profile that manages this machine sets says so, with
// the profile's own reason (what a change here means is the profile's to say). One that decides who can reach this computer says, beside its Save, when it takes effect and how to put it back.
// A change OpenRig neither confirms nor can read back keeps the person's value in the editor to check and save again. A paired machine's stay
// read only.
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
  savedUnread: "Saved. Reload to see it as OpenRig reads it now.", unreadValue: "Not read since the change",
  unconfirmed: "OpenRig didn't confirm the change. The setting is shown as OpenRig reads it now.",
  wholeNumber: "Enter a whole number.", chooseFirst: "Choose a value first.",
  managed: (/** @type {string | null} */ profile) => profile ? `The ${profile} profile sets this.` : "A profile that manages this machine sets this.",
  // A setting that decides who can reach this computer, beside its Save: what it decides, when it takes effect, and how to put it back.
  door: (/** @type {string} */ key) => `This decides ${key === "daemon.host" ? "which address OpenRig listens on" : "which pages and addresses can reach OpenRig on this computer"}. It takes effect when OpenRig next starts; if this Studio can't reach OpenRig after that, run rig config reset ${key} on this computer to put it back.`,
  // Not confirmed, and OpenRig doesn't read the value now: the person's value stays in the editor (nothing is sent again by itself).
  keptUnknown: "OpenRig didn't confirm the change, and the setting couldn't be read again. Your value is still here: save it again, or Cancel.",
  keptUnconfirmed: "OpenRig didn't confirm the change, and it doesn't read your value now. Your value is still here: save it again, or Cancel.",
  // Typed after Save, while that save was on its way: the newer text stays in the editor, never sent by itself.
  newerUnsent: "What you typed since isn't saved: save it, or Cancel.",
});
/** The settings that decide who can reach OpenRig on this computer: their editor says when a change takes effect and how to undo it. */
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
/** A value as the text an input holds ("" for none, a list joined), to compare with what the person typed. @param {unknown} v */
const asText = (v) => (v === null || v === undefined ? "" : Array.isArray(v) ? v.join(", ") : String(v));
/** The groups, each with only its settings that match the search (key, value or group), in Core's order; empty groups dropped.
 *  @param {any[]} groups @param {string} q */
export function matching(groups, q) {
  const t = String(q ?? "").trim().toLowerCase();
  return (Array.isArray(groups) ? groups : []).map((g) => ({ ...g, entries: (g.entries ?? []).filter((/** @type {any} */ e) => !t
    || `${e.key} ${valueWords(e.value)} ${groupLabel(g.id)}`.toLowerCase().includes(t)) })).filter((g) => g.entries.length);
}

/** The input for a new value, by Core's rules for the key. An unset Yes/No or choice starts on Not set: nothing is picked for the person.
 *  draft: a value the person tried that OpenRig didn't confirm, shown in place of the current one. @param {any} e @param {string} [draft] */
export const inputTpl = (e, draft) => {
  const t = e.edit?.type, cur = typeof draft === "string" ? draft : e.value === undefined || e.value === null ? "" : Array.isArray(e.value) ? e.value.join(", ") : String(e.value);
  const unset = html`<option value="" selected data-setting-unset>${SWORDS.empty}</option>`;   // the placeholder, never a value
  if (t === "boolean") {
    const on = cur === "true", off = cur === "false";
    return html`<select data-setting-input aria-label=${SWORDS.edit(e.key)}>${on || off ? nothing : unset}<option value="true" ?selected=${on}>${SWORDS.yes}</option><option value="false" ?selected=${off}>${SWORDS.no}</option></select>`;
  }
  if (t === "enum" && e.edit.choices?.length) return html`<select data-setting-input aria-label=${SWORDS.edit(e.key)}>${e.edit.choices.includes(cur) ? nothing : unset}${e.edit.choices.map((/** @type {string} */ c) => html`<option value=${c} ?selected=${c === cur}>${c === "" ? SWORDS.empty : c}</option>`)}</select>`;
  if (t === "integer") return html`<input type="number" step="1" data-setting-input aria-label=${SWORDS.edit(e.key)} .value=${cur} min=${e.edit.range?.min ?? nothing} max=${e.edit.range?.max ?? nothing}>`;
  return html`<input type="text" data-setting-input aria-label=${SWORDS.edit(e.key)} .value=${cur} autocomplete="off" spellcheck="false" style="width:100%">`;
};
/** One setting's row. ed: this page's edit state (which key is open, a save on its way, a value OpenRig didn't confirm, the last answer's line).
 *  @param {any} e @param {{ open?: string | null, busy?: boolean, draft?: { key: string, value: string } | null, said?: { key: string, text: string, bad?: boolean } | null, on?: (what: string, key: string, el?: any) => void, can?: boolean }} [ed] */
export const rowTpl = (e, ed = {}) => {
  // Saved, but neither the answer nor a fresh read gave the value back: the old value would read as the new one beside "Saved".
  const val = e.unread ? html`<span class="muted" data-value-unread>${SWORDS.unreadValue}</span>`
    : e.visibility === "withheld" ? html`<span class="muted">${SWORDS.withheld}</span>`
    : e.visibility === "unavailable" ? html`<span class="muted">${SWORDS.unavailable}</span>` : html`<span data-value>${valueWords(e.value)}</span>`;
  const differs = !e.unread && "defaultValue" in e && e.visibility === "shown" && valueWords(e.defaultValue) !== valueWords(e.value);
  const notes = [differs ? SWORDS.dflt(valueWords(e.defaultValue)) : "", e.visibility !== "shown" && e.reason ? e.reason : "", e.restart ? SWORDS.restart : "",
    e.fromEnv ? SWORDS.fromEnv : "", e.managed ? SWORDS.managed(e.managed.profile) : "", e.managed?.reason ?? ""].filter(Boolean);
  const open = ed.open === e.key, said = ed.said?.key === e.key ? ed.said : null, on = ed.on ?? (() => {});
  const editor = !ed.can || !e.edit ? nothing : open
    ? html`<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:6px" data-setting-editor>${inputTpl(e, ed.draft?.key === e.key ? ed.draft.value : undefined)}<button class="or-btn primary small" type="button" data-setting-save ?disabled=${ed.busy}
        @click=${(/** @type {any} */ ev) => on("save", e.key, ev.target.closest("tr"))}>${ed.busy ? SWORDS.saving : SWORDS.save}</button>${e.source === "file" ? html`<button class="or-btn small" type="button" data-setting-reset ?disabled=${ed.busy}
        @click=${() => on("reset", e.key)}>${SWORDS.reset}</button>` : nothing}<button class="or-btn ghost small" type="button" data-setting-cancel ?disabled=${ed.busy} @click=${() => on("cancel", e.key)}>${SWORDS.cancel}</button></div>
      ${e.edit.range ? html`<div class="sub">${SWORDS.range(e.edit.range.min, e.edit.range.max)}</div>` : nothing}
      ${DOOR_KEYS.has(e.key) ? html`<div class="sub" data-setting-door>${SWORDS.door(e.key)}</div>` : nothing}`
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
    /** @type {{ open: string | null, busy: boolean, draft: { key: string, value: string } | null, said: { key: string, text: string, bad?: boolean } | null }} */
    const st = { open: null, busy: false, draft: null, said: null };
    const can = !route.machine && d?.ok === true && d?.canChange === true;
    /** Put Core's read-back entry in place of the old one. @param {any} entry */
    const replace = (entry) => { for (const g of d?.groups ?? []) g.entries = g.entries.map((/** @type {any} */ x) => (x.key === entry.key ? entry : x)); };
    /** shown: what the editor held when Save or Reset was pressed (for a save, the value sent). */
    const send = async (/** @type {"set" | "reset"} */ what, /** @type {string} */ key, /** @type {string} */ value, /** @type {string} */ shown = value) => {
      st.busy = true; draw();
      const r = await Promise.resolve(ctx.api(`/api/places/settings/${what}`, { method: "POST", body: what === "set" ? { key, value } : { key } })).catch(() => null);
      st.busy = false;
      if (signal.aborted) return;
      if (r?.entry) replace(r.entry);
      // Sent: saved, or not confirmed (Core's answer never came back). A refusal in Core's words is neither.
      const sent = r?.ok === true || (r?.ok === false && (!!r.entry || r.unread === true));
      // Not read back: read the whole page again, so the row never shows the old value beside "Saved".
      let now = r?.entry ?? null;
      if (sent && !now) {
        const again = await Promise.resolve(ctx.api("/api/places/settings/", { signal })).catch(() => null);
        if (signal.aborted) return;
        if (again?.ok === true) {
          d.groups = again.groups; d.observedAt = again.observedAt;
          now = (again.groups ?? []).flatMap((/** @type {any} */ g) => g.entries ?? []).find((/** @type {any} */ x) => x.key === key) ?? null;
        }
      }
      // What the editor holds now: the person may have typed on while this save was on its way. A newer text than the one sent is theirs
      // and unsaved, whatever this answer says about the one sent: it stays in the editor, said so, and is never sent by itself.
      const field = root.querySelector(`[data-setting="${CSS.escape(key)}"] [data-setting-input]`);
      const typed = field && typeof field.value === "string" ? field.value : shown;
      const newer = st.open === key && !!field && typed !== shown;
      const keep = (/** @type {string} */ text) => { st.said = { key, text, bad: true }; st.open = key; st.draft = { key, value: typed }; };
      if (r?.ok === true) {
        // Saved, and nothing read it back: the row says the value isn't read, never the pre-save one (CodeRabbit on #5651).
        if (!now) for (const g of d?.groups ?? []) g.entries = g.entries.map((/** @type {any} */ x) => (x.key === key ? { ...x, unread: true } : x));
        const saved = !now ? SWORDS.savedUnread : r.restart ? SWORDS.savedRestart : SWORDS.saved;
        if (newer) keep(`${saved} ${SWORDS.newerUnsent}`);
        else { st.said = { key, text: saved }; st.open = null; st.draft = null; }
      } else if (sent && now && (what === "reset" ? now.source !== "file" : asText(now.value) === value)) {
        // Not confirmed, but OpenRig reads the sent value now (after a reset: the override is gone from the file): closed on that, unless
        // newer text waits. A reset whose override is still in the file keeps the editor and its Reset (CodeRabbit on #5651).
        if (newer) keep(`${SWORDS.unconfirmed} ${SWORDS.newerUnsent}`);
        else { st.said = { key, text: SWORDS.unconfirmed, bad: true }; st.open = null; st.draft = null; }
      } else {
        // Not confirmed and not read as the sent value, or refused: the editor keeps what it holds (the sent value, or newer text typed
        // since) to check and save again, nothing sent by itself, until a confirmed save or Cancel.
        const said = !sent ? String(r?.why || SWORDS.failed) : now ? SWORDS.keptUnconfirmed : SWORDS.keptUnknown;
        if (what === "set" || newer) keep(newer && what === "set" ? `${said} ${SWORDS.newerUnsent}` : said);
        else { st.said = { key, text: said, bad: true }; st.open = key; st.draft = null; }
      }
      draw();
      // Keyboard: Save was disabled while sending, so focus fell to the page. The editor closed: back to the row's Change. Still open
      // (refused, or kept to save again): on its value. Only when focus is on the page or still in this row: never pulled from elsewhere.
      const active = document.activeElement, rowEl = root.querySelector(`[data-setting="${CSS.escape(key)}"]`);
      if (!active || active === document.body || (rowEl && rowEl.contains(active))) {
        if (st.open !== key) backTo(key); else rowEl?.querySelector("[data-setting-input]")?.focus?.();
      }
    };
    /** Focus a row's Change after its editor closes. @param {string} key */
    const backTo = (key) => root.querySelector(`[data-setting="${CSS.escape(key)}"] [data-setting-edit]`)?.focus?.();
    /** @param {string} what @param {string} key @param {any} [row] */
    const on = (what, key, row) => {
      if (st.busy) return;
      if (what === "open") { st.open = key; st.said = null; st.draft = null; draw(); root.querySelector(`[data-setting="${CSS.escape(key)}"] [data-setting-input]`)?.focus?.(); return; }
      else if (what === "cancel") { st.open = null; st.said = null; st.draft = null; draw(); backTo(key); return; }
      else if (what === "reset") {
        const el = root.querySelector(`[data-setting="${CSS.escape(key)}"] [data-setting-input]`);
        return void send("reset", key, "", typeof el?.value === "string" ? el.value : "");
      }
      else if (what === "save") {
        const el = row?.querySelector?.("[data-setting-input]");
        // A number field the browser emptied (it drops "abc"): said here, never sent to Core as an empty value.
        if (el?.type === "number" && (el.value === "" || el.validity?.badInput)) { st.said = { key, text: SWORDS.wholeNumber, bad: true }; draw(); return; }
        // A Yes/No or choice still on the Not set placeholder: nothing to send. An empty choice Core lists is a value (CodeRabbit on #5651).
        if (el?.tagName === "SELECT" && el.selectedOptions?.[0]?.hasAttribute("data-setting-unset")) { st.said = { key, text: SWORDS.chooseFirst, bad: true }; draw(); return; }
        return void send("set", key, String(el?.value ?? ""));
      }
      draw();
    };
    const draw = () => { if (!signal.aborted) render(pageTpl(d, name, q, (v) => { q = v; draw(); }, { ...st, on, can }), root); };
    draw();
  },
});
