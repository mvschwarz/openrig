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
  operatorOnly: "Who can open this Studio is set on its computer (rig config set studio.environment_file), never from Studio.",
  bad: "That isn't a setting and a value.",
  unconfirmed: "OpenRig didn't confirm the change. The setting is shown as OpenRig reads it now.",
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
  };
}
/** Whether this page may change a setting: Core accepts a write for its key, Core shows its value, and no environment variable sets it.
 *  @param {any} e */
/** Settings that choose who can open this Studio (its door): set only on the computer itself (rig config set), never from Studio, so an
 *  admitted viewer can't change or reset the admission the next start enforces. */
export const OPERATOR_ONLY = new Set(["studio.environment_file"]);
export const editable = (e) => !!e && e.writeRoute === true && e.visibility === "shown" && e.source !== "env" && e.source !== "unavailable" && !OPERATOR_ONLY.has(e.key);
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

// What I bring you: a person's Needs you notes (Core's gateway/notes/<id>/notes.md), what OpenRig learned to bring them from what they did
// with their cards. Anyone here reads anyone's (Core's participants view carries them), and anyone acting as a person may change or undo
// anyone's, as themselves (<actor>@external), through the host's notes calls (daemon.notes: fixed paths and body keys): Core records whose
// change it was and tells the person, with Undo.
//   GET /notes            mine (the chosen person's), and everyone whose notes can be read
//   GET /notes/<id>       someone's
//   POST /notes/save      { person, text, expect }  a change, from the revision I read
//   POST /notes/undo      { person, of }            undo the current change
export const NOTES_WORDS = Object.freeze({
  unread: "The notes couldn't be read just now.",
  noPerson: "That person isn't here.",
  noActor: "This Studio doesn't know who you are, so it can't record a change as yours.",
  noWrites: "Changing notes is turned off on this Studio.",
  bad: "That isn't a person and their notes.",
  stale: "Your notes changed since you opened them (an update came in). Your words are kept below: read the new version, then save again.",
  tooLong: "That's longer than notes can be. Shorten it a little.",
  undoStale: "That change isn't the newest any more, so it wasn't undone. Read the notes again.",
  nothingToUndo: "There's nothing to undo.",
  failed: "That wasn't saved. Try again in a moment.",
  // Sent, and no answer came back: it may have gone through.
  unconfirmedSave: "Studio couldn't tell whether that was saved. Check the notes below before saving again.",
  unconfirmedUndo: "Studio couldn't tell whether that was undone. Check the notes below before trying again.",
});
const PERSON = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
/** Who's acting, as a person id: a signed-in person, or on this computer's own route the person it acts as; never a visitor. Anyone acting
 *  as a person may change anyone's notes, as themselves: Core records it as theirs and tells the person, with Undo. @param {any} v */
export const notesActor = (v) => !v ? null : "actorEntityId" in v ? (v.actorEntityId || ownSession(v.actorSession))
  : (typeof v.entityId === "string" && v.entityId ? v.entityId : null);
/** On this computer's own route the host acts as its configured customer seat (actorSession, <id>@external): that person. Core's
 *  unattributed person (human@host) or an agent's seat is nobody's notes. @param {unknown} s */
const ownSession = (s) => typeof s === "string" && /^[a-z0-9][a-z0-9._-]{0,63}@external$/i.test(s) ? s.slice(0, -"@external".length) : null;

/** @param {any} daemon @param {any} viewer @param {string | null} id @param {any} cfg @returns {Promise<[number, any]>} */
async function notesRead(daemon, viewer, id, cfg) {
  const pr = await daemon.get("/api/gateway/participants").catch(() => null);
  if (pr?.status !== 200 || !Array.isArray(pr.body?.participants)) return [503, { ok: false, why: NOTES_WORDS.unread }];
  const people = pr.body.participants.filter((/** @type {any} */ x) => x?.kind === "person" && typeof x.id === "string")
    .map((/** @type {any} */ x) => ({ id: x.id, name: String(x.displayName || x.id), hasNotes: !!x.notes?.text }));
  const meId = typeof viewer?.entityId === "string" ? viewer.entityId : null;
  const me = people.find((/** @type {any} */ x) => x.id === meId) ?? null;
  const who = id ? people.find((/** @type {any} */ x) => x.id === id) : me;
  if (id && !who) return [404, { ok: false, why: NOTES_WORDS.noPerson }];
  // The list to choose from leaves out routing-only people (the config's hiddenPeople), as every list of people here does; their notes
  // still open by address (hiding is display only).
  const hidden = new Set(Array.isArray(viewer?.hiddenPeople) ? viewer.hiddenPeople : []);
  const base = { ok: true, me: me ? { id: me.id, name: me.name } : null, people: people.filter((/** @type {any} */ x) => !hidden.has(x.id)) };
  if (!who) return [200, { ...base, person: null, notes: null, canEdit: false }];
  const nr = await daemon.get(`/api/gateway/human/${encodeURIComponent(who.id)}/notes`).catch(() => null);
  if (nr?.status !== 200 || !nr.body?.ok) return [503, { ok: false, why: NOTES_WORDS.unread }];
  const n = nr.body;
  // Edit and Undo only where a change can be made: a Studio with writes off would offer both and refuse each.
  return [200, { ...base, person: { id: who.id, name: who.name }, canEdit: cfg?.writes === true && !!notesActor(viewer),
    // Why there's no Edit: writes off on this Studio, said as that (not "doesn't know who you are").
    ...(cfg?.writes !== true ? { writesOff: true } : {}),
    notes: { text: String(n.text ?? ""), revision: String(n.revision ?? ""), bytes: Number(n.bytes ?? 0), last: n.last ?? null,
      history: (Array.isArray(n.history) ? n.history : []).map((/** @type {any} */ h) => ({ revision: h.revision, at: h.at, by: h.by, kind: h.kind, reason: h.reason ?? "", text: String(h.text ?? "") })) } }];
}

/** @param {"save" | "undo"} what @param {any} daemon @param {any} viewer @param {any} cfg @param {() => Promise<string>} readBody @returns {Promise<[number, any]>} */
async function notesChange(what, daemon, viewer, cfg, readBody) {
  if (cfg?.writes !== true) return [403, { ok: false, why: NOTES_WORDS.noWrites }];
  let b; try { b = JSON.parse(await readBody() || "null"); } catch { b = null; }
  const person = typeof b?.person === "string" && PERSON.test(b.person) ? b.person : null;
  if (person && what === "save" && typeof b.text === "string" && b.text.length > 6144) return [413, { ok: false, why: NOTES_WORDS.tooLong }];
  if (!person || (what === "save" ? !(typeof b.text === "string" && b.text.length <= 6144 && typeof b.expect === "string" && b.expect.length <= 64) : !(typeof b.of === "string" && /^[0-9a-f]{1,64}$/.test(b.of))))
    return [400, { ok: false, why: NOTES_WORDS.bad }];
  const actor = notesActor(viewer);
  if (!actor) return [403, { ok: false, why: NOTES_WORDS.noActor }];
  // As the one acting, never as the person whose notes they are: Core records whose change it was, and tells the person if it isn't theirs.
  const session = `${actor}@external`;
  const r = await (what === "save" ? daemon.notes.put(person, { text: b.text, expect: b.expect }, session) : daemon.notes.undo(person, b.of, session)).catch(() => ({ status: 0, body: null }));
  const code = r?.body?.error;
  if (r?.status === 200 && r.body?.ok) return [200, { ok: true, changed: r.body.changed !== false, revision: r.body.revision, previous: r.body.previous ?? "", told: r.body.told ?? null }];
  if (r?.status === 409) return [409, { ok: false, ...(what === "save" ? { stale: true } : {}), why: what === "save" ? NOTES_WORDS.stale : code === "nothing_to_undo" ? NOTES_WORDS.nothingToUndo : NOTES_WORDS.undoStale }];
  if (r?.status === 413) return [413, { ok: false, why: NOTES_WORDS.tooLong }];
  // No answer from Core (status 0): the change may have been made, so never "it wasn't saved".
  if (!r?.status) return [502, { ok: false, unconfirmed: true, why: what === "save" ? NOTES_WORDS.unconfirmedSave : NOTES_WORDS.unconfirmedUndo }];
  return [r?.status >= 400 && r.status < 500 ? r.status : 502, { ok: false, why: NOTES_WORDS.failed }];
}

/** @param {{ machines?: any }} [o] */
export function createSettings({ machines = machinesDefault } = {}) {
  return async function handle(/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ { path: p, daemon, json, cfg, readBody, viewer }) {
    const at = String(p ?? "/");
    if ((at === "/notes/save" || at === "/notes/undo") && req.method === "POST") return json(...(await notesChange(at === "/notes/save" ? "save" : "undo", daemon, viewer, cfg, readBody))), true;
    const nm = /^\/notes(?:\/([^/]{1,64}))?\/?$/.exec(at);
    if (nm && req.method === "GET") {
      let id = null; try { id = nm[1] ? decodeURIComponent(nm[1]) : null; } catch { return json(404, { ok: false, why: NOTES_WORDS.noPerson }), true; }
      if (id && !PERSON.test(id)) return json(404, { ok: false, why: NOTES_WORDS.noPerson }), true;
      return json(...(await notesRead(daemon, viewer, id, cfg))), true;
    }
    if ((at === "/set" || at === "/reset") && req.method === "POST") return json(...(await change(at === "/set", daemon, cfg, readBody))), true;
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

const KEY = /^[a-z][a-z0-9_.-]{0,159}$/;
/** One setting as Core's browser view has it now, or null. @param {any} daemon @param {string} key */
async function entryNow(daemon, key) {
  const r = await daemon.get(BROWSER_VIEW).catch(() => null);
  const raw = r?.status === 200 && Array.isArray(r.body?.entries) ? r.body.entries.find((/** @type {any} */ x) => x?.key === key) : null;
  return raw ? { raw, entry: entryOf(raw) } : null;
}
/** Set (or reset) one setting on this computer: checked against Core's own view first, read again after. -> [status, body]
 *  @param {boolean} set @param {any} daemon @param {any} cfg @param {() => Promise<string>} readBody */
async function change(set, daemon, cfg, readBody) {
  if (cfg?.writes !== true) return [403, { ok: false, why: SETTINGS_WORDS.noWrites }];
  let b; try { b = JSON.parse(await readBody() || "null"); } catch { b = null; }
  const key = typeof b?.key === "string" && KEY.test(b.key) && b.key !== "init-workspace" ? b.key : null;
  const value = set ? (typeof b?.value === "string" && b.value.length <= 4000 ? b.value : null) : "";
  if (!key || value === null) return [400, { ok: false, why: SETTINGS_WORDS.bad }];
  const before = await entryNow(daemon, key);
  if (OPERATOR_ONLY.has(key)) return [403, { ok: false, why: SETTINGS_WORDS.operatorOnly }];
  if (!before || !editable(before.raw)) return [403, { ok: false, why: SETTINGS_WORDS.notHere }];
  const path = `/api/config/${key}`;
  const r = await (set ? daemon.post(path, { value }) : daemon.del(path)).catch(() => ({ status: 0, body: null }));
  // Core's refusal (an invalid value, an unknown key), in Core's words; never its list of every valid key.
  if (r.status === 400) return [400, { ok: false, why: typeof r.body?.error === "string" && r.body.error ? r.body.error.slice(0, 500) : SETTINGS_WORDS.bad }];
  const after = await entryNow(daemon, key);
  const ok = r.status === 200 && r.body?.ok !== false;
  // Saved, but the read again failed: said (unread), so the page reads the settings again rather than show the old value beside "Saved".
  return [200, { ok, ...(ok ? {} : { why: SETTINGS_WORDS.unconfirmed }), ...(after?.entry ? { entry: after.entry } : ok ? { unread: true } : {}), ...(after?.entry?.restart ? { restart: true } : {}) }];
}

export default createSettings();
