// @ts-check
// Settings: a machine's OpenRig settings. Each setting's value, its default and where it comes from (environment, the settings
// file, or the default), grouped as Core groups them; this computer's are changed here too. Core's own browser-safe view (GET /api/config?view=browser, settingsBrowser) is the
// one source: it already withholds credentials, tokens, keys, instruction bodies and sensitive path parts, so nothing here ever sees a
// secret's value. Never the plain /api/config or /api/config/:key.
//   GET /            this machine's settings
//   POST /set   { key, value }  change one (Core's POST /api/config/:key); POST /reset { key }  back to its default (DELETE).
//                    Only a key Core's own view says can be written (writeRoute), shows (never a withheld or unavailable one, so never a
//                    secret) and isn't set by an environment variable (which would win over the file). Read again after the write: the
//                    answer is the setting as Core reads it now. Core's refusal comes back in Core's words. Nothing restarts here.
//   GET /m/<machine> a paired machine's: this version of OpenRig can't read another machine's settings, so nothing is asked and the
//                    page says where they show. (Its Core answers ?host= with THIS machine's settings, which would read as the other's.)
// -> { ok: true, machine: { id, name } | null, observedAt, sources, groups: [{ id, entries }], exclusions } | { ok: false, why }
// A machine home doesn't list is refused before anything is read. Each refusal says what's missing, never an empty page.
import machinesDefault from "./machines.mjs";

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const BROWSER_VIEW = "/api/config?view=browser";

export const SETTINGS_WORDS = Object.freeze({
  elsewhere: (/** @type {string} */ m) => `${m}'s settings show in ${m}'s own Studio. This version of OpenRig can't show them here yet.`,
  olderHere: "This machine's OpenRig is too old to show its settings here. Update OpenRig to see them.",
  unread: "The settings couldn't be read just now.",
  machine: "That machine isn't connected to your Studio.",
  noWrites: "Changing settings is turned off on this Studio.",
  notHere: "That setting can't be changed here.",
  bad: "That isn't a setting and a value.",
  unconfirmed: "OpenRig didn't confirm the change. The setting is shown as OpenRig reads it now.",
  unknown: "OpenRig didn't confirm the change, and the setting couldn't be read again. Reload to see whether it changed.",
});

const str = (/** @type {unknown} */ v) => (typeof v === "string" ? v : null);
/** A shown value as Core gave it: text, a number, true/false, or a list of text; anything else isn't shown. @param {unknown} v */
const shown = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null ? v
  : Array.isArray(v) && v.every((x) => typeof x === "string") ? [...v] : undefined);

/** One setting, only the fields the page shows. @param {any} e */
export function entryOf(e) {
  if (!e || typeof e !== "object" || typeof e.key !== "string" || !e.key) return null;
  // A value travels only when Core shows it: a withheld or unavailable entry carries none, even if an answer had one (defence in depth).
  const visible = e.visibility !== "withheld" && e.visibility !== "unavailable";
  const value = visible ? shown(e.value) : undefined, dflt = visible ? shown(e.defaultValue) : undefined;
  return {
    key: e.key, group: str(e.group) ?? "other",
    ...(value === undefined ? {} : { value }), ...(dflt === undefined || e.defaultKnown !== true ? {} : { defaultValue: dflt }),
    source: str(e.source) ?? "unknown", visibility: e.visibility === "withheld" || e.visibility === "unavailable" ? e.visibility : "shown",
    ...(str(e.reason) ? { reason: e.reason } : {}), ...(str(e.application) ? { application: e.application } : {}),
    ...(e.appliesAt === "daemon_restart" ? { restart: true } : {}),
    // How it may be changed, as Core describes the key (describeSettingKey): only these fields, only their known values.
    ...(editable(e) ? { edit: editOf(e) } : {}), ...(e.writeRoute === true && visible && e.source === "env" ? { fromEnv: true } : {}),
    // Set by a profile that manages this machine: its name and, in its own words, why and what a change here means (null when withheld). A note,
    // never a refusal.
    ...(e.managed && typeof e.managed === "object" ? { managed: { profile: str(e.managed.profile), reason: str(e.managed.reason) } } : {}),
  };
}
/** Whether this page may change a setting: Core accepts a write for its key, Core shows its value, and no environment variable sets it.
 *  (A profile that manages this machine may set one: the page says so with the profile's reason, and the change is still the person's to make.) @param {any} e */
export const editable = (e) => !!e && e.writeRoute === true && e.visibility === "shown" && e.source !== "env" && e.source !== "unavailable";
/** The rules a new value must meet, as Core gives them. @param {any} e */
function editOf(e) {
  const type = ["boolean", "integer", "string", "enum"].includes(e.type) ? e.type : "string";
  const choices = type === "enum" && Array.isArray(e.choices) ? e.choices.filter((/** @type {unknown} */ c) => typeof c === "string").slice(0, 50) : null;
  const num = (/** @type {unknown} */ v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const range = type === "integer" && e.range && typeof e.range === "object" ? { min: num(e.range.min), max: num(e.range.max) } : null;
  return { type, ...(choices?.length ? { choices } : {}), ...(range && (range.min !== undefined || range.max !== undefined) ? { range } : {}),
    ...(typeof e.format === "string" && e.format ? { format: e.format.slice(0, 200) } : {}) };
}

/** Core's answer as the page reads it: this machine's settings in Core's groups, in Core's order. @param {{ status?: number, body?: any } | null} r */
export function settingsAnswer(r) {
  if (!r || typeof r.status !== "number") return { ok: false, why: SETTINGS_WORDS.unread };
  if (r.status === 404) return { ok: false, why: SETTINGS_WORDS.olderHere };
  if (r.status !== 200 || !Array.isArray(r.body?.entries)) return { ok: false, why: SETTINGS_WORDS.unread };
  /** @type {Map<string, any[]>} */ const groups = new Map();
  for (const raw of r.body.entries) { const e = entryOf(raw); if (!e) continue; if (!groups.has(e.group)) groups.set(e.group, []); /** @type {any[]} */ (groups.get(e.group)).push(e); }
  const sources = (Array.isArray(r.body.sources) ? r.body.sources : []).filter((s) => s && typeof s.id === "string")
    .map((/** @type {any} */ s) => ({ id: s.id, state: str(s.state) ?? "unknown", ...(str(s.path) ? { path: s.path } : {}), ...(str(s.detail) ? { detail: s.detail } : {}) }));
  const exclusions = (Array.isArray(r.body.exclusions) ? r.body.exclusions : []).filter((x) => typeof x === "string");
  return { ok: true, observedAt: str(r.body.observedAt), sources, groups: [...groups].map(([id, entries]) => ({ id, entries })), exclusions };
}

/** @param {{ machines?: any }} [o] */
export function createSettings({ machines = machinesDefault } = {}) {
  return async function handle(/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ { path: p, daemon, json, cfg, readBody, viewer }) {
    const at = String(p ?? "/");
    // Who makes the change, for Core's record of it: the person this Studio acts as, else the e-mail a sign-in door verified, else nobody.
    const by = typeof viewer?.actorEntityId === "string" && viewer.actorEntityId ? { person: viewer.actorEntityId }
      : typeof viewer?.admittedEmail === "string" && viewer.admittedEmail ? { email: viewer.admittedEmail } : null;
    if ((at === "/set" || at === "/reset") && req.method === "POST") return json(...(await change(at === "/set", daemon, cfg, readBody, by))), true;
    const here = at === "/" || at === "";
    const pm = /^\/m\/([^/]{1,64})\/?$/.exec(at);
    if (!here && !pm) return false;
    if (req.method !== "GET") return json(405, { ok: false, why: "Settings are read only here." }), true;
    if (here) {
      const r = await daemon.get(BROWSER_VIEW).catch(() => null);
      return json(200, { ...settingsAnswer(r), machine: null, canChange: cfg?.writes === true }), true;
    }
    const id = /** @type {RegExpExecArray} */ (pm)[1];
    if (!HOST_ID.test(id)) return json(404, { ok: false, why: SETTINGS_WORDS.machine }), true;
    const get = (/** @type {string} */ x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list?.machines ?? []).find((/** @type {any} */ x) => x?.id === id);
    if (!mach) return json(404, { ok: false, why: SETTINGS_WORDS.machine }), true;
    const name = String(mach.name ?? mach.id);
    return json(200, { ok: false, why: SETTINGS_WORDS.elsewhere(name), machine: { id: mach.id, name } }), true;
  };
}

// A setting's name: Core's are lower case, and a machine's feed setting carries that machine's id as it was written (capitals too).
const KEY = /^[a-z][A-Za-z0-9_.-]{0,159}$/;
/** One setting as Core's browser view has it now; { unread: true } when the view couldn't be read; null when Core has no such setting.
 *  @param {any} daemon @param {string} key */
async function entryNow(daemon, key) {
  const r = await daemon.get(BROWSER_VIEW).catch(() => null);
  if (r?.status !== 200 || !Array.isArray(r.body?.entries)) return { unread: true };
  const raw = r.body.entries.find((/** @type {any} */ x) => x?.key === key);
  return raw ? { raw, entry: entryOf(raw) } : null;
}
/** Set (or reset) one setting on this computer: checked against Core's own view first, read again after. -> [status, body]
 *  @param {boolean} set @param {any} daemon @param {any} cfg @param {() => Promise<string>} readBody @param {{ person: string } | { email: string } | null} by */
async function change(set, daemon, cfg, readBody, by) {
  if (cfg?.writes !== true) return [403, { ok: false, why: SETTINGS_WORDS.noWrites }];
  let b; try { b = JSON.parse(await readBody() || "null"); } catch { b = null; }
  const key = typeof b?.key === "string" && KEY.test(b.key) && b.key !== "init-workspace" ? b.key : null;
  const value = set ? (typeof b?.value === "string" && b.value.length <= 4000 ? b.value : null) : "";
  if (!key || value === null) return [400, { ok: false, why: SETTINGS_WORDS.bad }];
  const before = await entryNow(daemon, key);
  // Core couldn't be read: said so, never "can't be changed here" (which would read as a rule), and nothing is written.
  if (before?.unread) return [503, { ok: false, why: SETTINGS_WORDS.unread }];
  if (!before?.raw || !editable(before.raw)) return [403, { ok: false, why: SETTINGS_WORDS.notHere }];
  const path = `/api/config/${key}`;
  const r = await (set ? daemon.post(path, { value }, by) : daemon.del(path, by)).catch(() => ({ status: 0, body: null }));
  // Core's refusal (an invalid value, an unknown key), in Core's words; never its list of every valid key.
  if (r.status === 400) return [400, { ok: false, why: typeof r.body?.error === "string" && r.body.error ? r.body.error.slice(0, 500) : SETTINGS_WORDS.bad }];
  const after = await entryNow(daemon, key), entry = after?.entry;
  const ok = r.status === 200 && r.body?.ok !== false;
  // Read again failed (unread): the page reads the settings again rather than show the old value beside "Saved". Not confirmed and not
  // read again: said as not known, never "shown as OpenRig reads it now".
  return [200, { ok, ...(ok ? {} : { why: entry ? SETTINGS_WORDS.unconfirmed : SETTINGS_WORDS.unknown }), ...(entry ? { entry } : { unread: true }),
    ...(entry?.restart ? { restart: true } : {}) }];
}

export default createSettings();
