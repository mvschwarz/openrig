// The People place's server: What I bring you, each person's Needs you notes (the page: web/places/people/notes.mjs, /people/<id>/notes).
// People › What I bring you (moved from Settings): a person's Needs you notes (Core's gateway/notes/<id>/notes.md), what OpenRig learned to bring them from what they did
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

/** The place's handler: GET /notes[/<id>], POST /notes/save and /notes/undo; anything else isn't this place's. */
export async function handle(/** @type {any} */ req, /** @type {any} */ _res, /** @type {any} */ { path: p, daemon, json, cfg, readBody, viewer }) {
  const at = String(p ?? "/");
    if ((at === "/notes/save" || at === "/notes/undo") && req.method === "POST") return json(...(await notesChange(at === "/notes/save" ? "save" : "undo", daemon, viewer, cfg, readBody))), true;
    const nm = /^\/notes(?:\/([^/]{1,64}))?\/?$/.exec(at);
    if (nm && req.method === "GET") {
      let id = null; try { id = nm[1] ? decodeURIComponent(nm[1]) : null; } catch { return json(404, { ok: false, why: NOTES_WORDS.noPerson }), true; }
      if (id && !PERSON.test(id)) return json(404, { ok: false, why: NOTES_WORDS.noPerson }), true;
      return json(...(await notesRead(daemon, viewer, id, cfg))), true;
    }
    if (nm) return json(405, { ok: false, why: "Read only here." }), true;
    return false;
}

export default handle;
