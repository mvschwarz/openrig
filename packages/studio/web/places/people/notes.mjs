// @ts-check
// People › What I bring you: a person's Needs you notes, what OpenRig learned to bring them from what they did with their cards (the
// Operator's daily update), in plain words with the evidence for each line. Agents read them before asking the person anything; the
// person's own policy always wins. The person edits their own here, sees each change (who made it, when and why) and undoes the newest;
// anyone here reads anyone's. It sits beside each person's page in People (/people/<id>/notes; moved from Settings).
// Server: places/people.mjs (GET /notes[/<id>], POST /notes/save, /notes/undo).
import { html, render, nothing, mount, trusted } from "../../shell/tpl.mjs";
import { waiting } from "../../kit/waiting.mjs";

export const BRING_WORDS = Object.freeze({
  title: "What I bring you", notesLab: "Needs you", titleOf: (/** @type {string} */ name) => `What OpenRig brings ${name}`, side: "What I bring you", you: "You",
  lede: "What OpenRig learned from what you did with your cards: what to bring you, how, and what not to. Agents read this before asking you anything, and the daily update never changes what you write here yourself. Change anything, and undo the latest change. Anyone here can change it too; you're told each time and can undo it.",
  // Their own notes, viewed as them on a Studio that acts as someone else: readable, not changeable.
  ledeMineReadOnly: "What OpenRig learned from what you did with your cards: what to bring you, how, and what not to. Agents read this before asking you anything.",
  readOnly: "You can read your notes here but not change them: this Studio doesn't know who you are.",
  ledeOf: (/** @type {string} */ name) => `What OpenRig learned from what ${name} did with their cards. Agents read this before asking ${name} anything. Anyone here can change it: ${name} is told each time and can undo it, and the daily update never changes the lines ${name} wrote themselves.`,
  readOnlyOf: (/** @type {string} */ name) => `You can read ${name}'s notes here but not change them: this Studio doesn't know who you are.`,
  // The same, when it's that changing notes is turned off on this Studio.
  readOnlyWrites: "You can read your notes here but not change them: changing notes is turned off on this Studio.",
  readOnlyWritesOf: (/** @type {string} */ name) => `You can read ${name}'s notes here but not change them: changing notes is turned off on this Studio.`,
  reading: "Reading the notes…",
  empty: "Nothing yet. OpenRig learns from what you do with your cards: answering, setting aside, declining, or \"Fewer like this\" and \"More like this\". It writes down what it learns here, and tells you each time.",
  emptyOf: (/** @type {string} */ name) => `Nothing yet for ${name}.`,
  noPerson: "Choose who you are in the account menu to see your own notes.",
  last: (/** @type {string} */ when, /** @type {string} */ who, /** @type {string} */ kind) => `Last changed ${when} by ${who}${kind ? ` (${kind})` : ""}.`,
  kinds: /** @type {Record<string, string>} */ ({ person: "your own edit", edit: "an edit", distill: "an update from what you did", undo: "an undo" }),
  kindsOf: /** @type {Record<string, string>} */ ({ person: "their own edit", edit: "an edit", distill: "an update from what they did", undo: "an undo" }),
  undo: "Undo this change", undone: "Undone. Your notes are back as they were before it.",
  notTold: (/** @type {string} */ name) => `Saved, but ${name} couldn't be told just now. Tell them yourself.`,
  // A save whose answer was lost but whose words are now the notes: it went through, and whether they were told isn't known.
  toldUnknown: (/** @type {string} */ name) => `Saved, but Studio couldn't confirm ${name} was told. Tell them yourself if they should know.`,
  edit: "Edit", save: "Save", cancel: "Cancel", saving: "Saving…", saved: "Saved.",
  earlier: "Earlier versions", show: "Show", hide: "Hide",
  others: "Other people's notes", failed: "That didn't go through. Try again.",
  readBackFailed: "Studio couldn't read the notes again to show them: reload the page to see them.",
  // A save refused because the notes changed while you wrote: the newer version, and a choice before saving again.
  newer: "The notes now (changed since you started):", fromNewer: "Start again from these", keepMine: "Save my words over them",
});

const when = (/** @type {unknown} */ at) => { const t = typeof at === "string" ? Date.parse(at) : NaN; return Number.isFinite(t) ? new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "at some point"; };
// Who made a change: "you" (the one reading), a seat's name, or (a write with no sender, from outside any seat) someone outside a seat.
const whoWords = (/** @type {any} */ change, /** @type {string | null} */ viewerId, /** @type {any[]} */ people = []) => !change?.by ? "someone" : change.by === `${viewerId}@external` ? "you"
  : !/^[A-Za-z0-9][\w.-]*@/.test(String(change.by)) ? "someone outside a seat"
  // A person by their name (the page has everyone here); a seat by its name.
  : people.find((p) => `${p?.id}@external` === change.by)?.name ?? String(change.by).split("@")[0];

/** What the page says after a change: its usual words, unless the person it was for couldn't be told of it (Core's told: false). */
export const doneWords = (/** @type {any} */ r, /** @type {string} */ name, /** @type {string} */ done) => r?.told === false ? BRING_WORDS.notTold(name) : done;

// What's typed in the notes, with the version it started from, kept in this tab as it's written, so Studio's update Reload (or any
// reload) gives it back in Edit, from that version. Dropped on a save that went through, and on Cancel. Without storage, the page works
// as before.
export const NOTES_DRAFT_PREFIX = "openrig.notes.draft:";
const draftStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
const draftKey = (/** @type {string} */ id) => `${NOTES_DRAFT_PREFIX}${globalThis.location?.origin ?? ""}|${id}`;
/** @returns {{ text: string, base: string } | null} */
function readDraft(/** @type {string} */ id) {
  try { const v = JSON.parse(draftStore()?.getItem(draftKey(id)) ?? "null"); return v && typeof v.text === "string" && typeof v.base === "string" ? { text: v.text, base: v.base } : null; }
  catch { return null; }
}
const keepDraft = (/** @type {string} */ id, /** @type {string} */ text, /** @type {string} */ base) => { try { draftStore()?.setItem(draftKey(id), JSON.stringify({ text, base })); } catch { /* full or refused: the page still holds it */ } };
const dropDraft = (/** @type {string} */ id) => { try { draftStore()?.removeItem(draftKey(id)); } catch { /* nothing kept */ } };

/** The page. @param {any} d the server's answer @param {{ editing: boolean, busy: boolean, said: { text: string, bad?: boolean } | null, draft: string | null, base?: string, open: Set<string>, href: (id: string) => string }} st */
export function bringTpl(d, st) {
  if (!d?.ok) return html`<div class="v2-page"><p class="sub" role="alert">${d?.why ?? BRING_WORDS.failed}</p></div>`;
  const p = d.person, mine = !!p && d.me?.id === p.id, n = d.notes;
  const others = (d.people ?? []).filter((/** @type {any} */ x) => x.id !== p?.id);
  // The kind of change, in the reader's terms: on someone else's notes their own edit is theirs, not "your own".
  const kind = (/** @type {any} */ c) => (mine ? BRING_WORDS.kinds : BRING_WORDS.kindsOf)[c?.kind] ?? c?.kind ?? "";
  const history = [...(n?.history ?? [])].reverse();
  // Editing from a version that isn't the current one any more: the person sees the newer one and chooses, before any save.
  const newer = st.editing && st.base !== undefined && st.base !== (n?.revision ?? "");
  return html`<div class="v2-page" data-bring>
    <div class="v2-head"><h1 class="v2-title">${!p || mine ? BRING_WORDS.title : BRING_WORDS.titleOf(p.name)}</h1></div>
    ${!p ? html`<p class="sub">${BRING_WORDS.noPerson}</p>` : html`
    <p class="sub" style="max-width:68ch">${mine ? (d.canEdit ? BRING_WORDS.lede : BRING_WORDS.ledeMineReadOnly) : BRING_WORDS.ledeOf(p.name)}</p>
    ${!d.canEdit ? html`<p class="sub" style="max-width:68ch" data-bring-readonly>${d.writesOff ? (mine ? BRING_WORDS.readOnlyWrites : BRING_WORDS.readOnlyWritesOf(p.name)) : mine ? BRING_WORDS.readOnly : BRING_WORDS.readOnlyOf(p.name)}</p>` : nothing}
    ${n?.last ? html`<p class="sub" data-bring-last>${BRING_WORDS.last(when(n.last.at), whoWords(n.last, d.me?.id ?? null, d.people), kind(n.last))}${n.last.reason ? html` <q>${n.last.reason}</q>` : nothing}${
      d.canEdit && !st.editing ? html` <button class="btn ghost sm" type="button" data-bring-undo=${n.revision} ?disabled=${st.busy}>${BRING_WORDS.undo}</button>` : nothing}</p>` : nothing}
    ${st.said ? html`<p class="sub" role=${st.said.bad ? "alert" : "status"} data-bring-said>${st.said.text}</p>` : nothing}
    ${newer ? html`<div class="card" style="padding:var(--or-space-3);margin-bottom:var(--or-space-2)" data-bring-newer><p class="sub">${BRING_WORDS.newer}</p><div style="white-space:pre-wrap">${n?.text || "—"}</div>
      <div class="row" style="margin-top:var(--or-space-2)"><button class="btn sec sm" type="button" data-bring-from-newer ?disabled=${st.busy}>${BRING_WORDS.fromNewer}</button><button class="btn ghost sm" type="button" data-bring-keep-mine ?disabled=${st.busy}>${BRING_WORDS.keepMine}</button></div></div>` : nothing}
    ${st.editing ? html`<div class="card" style="padding:var(--or-space-3)"><textarea data-bring-text rows="14" maxlength="6144" style="width:100%;font:inherit" ?readonly=${st.busy} .value=${st.draft ?? n?.text ?? ""}></textarea>
      <div class="row" style="margin-top:var(--or-space-2)"><button class="btn pri sm" type="button" data-bring-save ?disabled=${st.busy || newer}>${st.busy ? BRING_WORDS.saving : BRING_WORDS.save}</button><button class="btn ghost sm" type="button" data-bring-cancel ?disabled=${st.busy}>${BRING_WORDS.cancel}</button></div></div>`
    : html`<div class="card" style="padding:var(--or-space-3);white-space:pre-wrap" data-bring-notes>${n?.text ? n.text : html`<span class="sub">${mine ? BRING_WORDS.empty : BRING_WORDS.emptyOf(p.name)}</span>`}</div>
      ${d.canEdit ? html`<div class="row" style="margin-top:var(--or-space-2)"><button class="btn sec sm" type="button" data-bring-edit>${BRING_WORDS.edit}</button></div>` : nothing}`}
    ${history.length ? html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-bring-history><h2 class="v2-sech">${BRING_WORDS.earlier}</h2><ul class="sub">${history.map((/** @type {any} */ h) => html`<li data-bring-version=${h.revision}>${when(h.at)}, ${whoWords(h, d.me?.id ?? null, d.people)}${kind(h) ? ` (${kind(h)})` : ""}${h.reason ? html`: <q>${h.reason}</q>` : nothing}
      <button class="lnk" type="button" data-bring-show=${h.revision}>${st.open.has(h.revision) ? BRING_WORDS.hide : BRING_WORDS.show}</button>${st.open.has(h.revision) ? html`<div class="card" style="padding:var(--or-space-2);white-space:pre-wrap">${h.text || "—"}</div>` : nothing}</li>`)}</ul></section>` : nothing}`}
    ${others.length ? html`<section class="v2-section" style="margin-top:var(--or-space-4)" data-bring-others><h2 class="v2-sech">${BRING_WORDS.others}</h2><ul class="sub">${others.map((/** @type {any} */ x) => html`<li><a class="lnk" href=${st.href(x.id)} data-bring-person=${x.id}>${x.name}</a>${x.hasNotes ? nothing : html` <span class="muted">(nothing yet)</span>`}</li>`)}</ul></section>` : nothing}
  </div>`;
}

/** Draw the page into el and run it. @param {HTMLElement} el @param {any} route @param {any} ctx @param {AbortSignal} signal */
export async function bringMain(el, route, ctx, signal) {
  const root = mount(el);
  render(html`<div class="v2-page">${trusted(waiting(BRING_WORDS.reading))}</div>`, root);
  // /people/you/notes is one's own (People's key for your card); someone's is /people/m:<id>/notes, as their card's key, so a person whose
  // id is "you" is m:you and never read as the viewer. A bare id (an older link) still opens that person.
  const id = route.who && route.who !== "you" ? (route.who.startsWith("m:") ? route.who.slice(2) : route.who) : "";
  const url = id ? `/api/places/people/notes/${encodeURIComponent(id)}` : "/api/places/people/notes";
  const load = () => Promise.resolve(ctx.api(url, { signal })).catch(() => null);
  let d = await load(); if (signal.aborted) return;
  /** The revision the draft started from (base): a save is made from it, never from a newer one the person hasn't seen. */
  /** @type {{ editing: boolean, busy: boolean, said: { text: string, bad?: boolean } | null, draft: string | null, base?: string, open: Set<string>, href: (id: string) => string }} */
  const st = { editing: false, busy: false, said: null, draft: null, base: undefined, open: new Set(), href: (id) => ctx.href({ people: { who: `m:${id}`, notes: true } }) };
  const draw = () => { if (!signal.aborted) render(bringTpl(d, st), root); };
  const who = String(d?.person?.id ?? "");
  // A change's read-back is of the person it changed, by address: another tab's "Viewing as" can't swap the person under the draft.
  const loadWho = () => (who ? Promise.resolve(ctx.api(`/api/places/people/notes/${encodeURIComponent(who)}`, { signal })).catch(() => null) : load());
  // A draft from before a reload: back in Edit with its words, from the version it started on (a newer one is shown first).
  const kept = d?.ok && d.canEdit && who ? readDraft(who) : null;
  if (kept) { st.editing = true; st.draft = kept.text; st.base = kept.base; }
  const closed = () => { st.editing = false; st.draft = null; st.base = undefined; if (who) dropDraft(who); };
  // Busy from the press until the notes are read back: the box is read-only and nothing else can be pressed, so no edit lands between
  // the save and what it reads back.
  const send = async (/** @type {string} */ path, /** @type {any} */ body, /** @type {string} */ done) => {
    st.busy = true; draw();
    const r = await Promise.resolve(ctx.api(path, { method: "POST", body })).catch(() => null);
    if (signal.aborted) return;
    const name = String(d?.person?.name ?? "");
    // A change that went through stays said even when its read-back fails: the page keeps what it showed and says both.
    if (r?.ok) {
      closed(); const after = await loadWho(); if (signal.aborted) return;
      if (after?.ok) { d = after; st.said = { text: doneWords(r, name, done) }; }
      else st.said = { text: `${doneWords(r, name, done)} ${BRING_WORDS.readBackFailed}` };
    }
    else {
      const again = await loadWho(); if (signal.aborted) return; if (again?.ok) d = again;
      // A save Core never answered whose exact words are now the notes (Core keeps the text as sent): it went through. On someone else's
      // notes, whether they were told isn't known (only Core's answer says), so the page says so.
      if (r?.unconfirmed && body?.text !== undefined && again?.ok && String(again.notes?.text ?? "") === String(body.text)) {
        closed(); st.said = { text: again.me?.id && again.me.id === again.person?.id ? done : BRING_WORDS.toldUnknown(name) };
      } else st.said = { text: String(r?.why || BRING_WORDS.failed), bad: true };
    }
    st.busy = false; draw();
  };
  root.addEventListener("input", (e) => {
    const t = /** @type {any} */ (e.target);
    if (!who || !st.editing || !t?.matches?.("[data-bring-text]")) return;
    st.draft = String(t.value ?? ""); keepDraft(who, st.draft, st.base ?? d?.notes?.revision ?? "");
  });
  root.addEventListener("click", (e) => {
    const t = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target)?.closest?.("button"));
    if (!t || st.busy || !d?.ok) return;
    const ds = t.dataset;
    if ("bringEdit" in ds) { st.editing = true; st.said = null; st.base = d.notes?.revision ?? ""; draw(); /** @type {HTMLTextAreaElement | null} */ (root.querySelector("[data-bring-text]"))?.focus(); }
    else if ("bringCancel" in ds) { closed(); st.said = null; draw(); }
    // The newer version, taken: as the draft's start (its words replace the draft), or as what the draft now replaces (the person's own
    // words kept, saved over them on purpose).
    else if ("bringFromNewer" in ds) { st.draft = d.notes?.text ?? ""; st.base = d.notes?.revision ?? ""; st.said = null; keepDraft(who, st.draft, st.base); draw(); }
    else if ("bringKeepMine" in ds) { st.draft = /** @type {HTMLTextAreaElement | null} */ (root.querySelector("[data-bring-text]"))?.value ?? st.draft; st.base = d.notes?.revision ?? ""; st.said = null; keepDraft(who, st.draft ?? "", st.base); draw(); }
    else if ("bringSave" in ds) {
      const text = /** @type {HTMLTextAreaElement | null} */ (root.querySelector("[data-bring-text]"))?.value ?? "";
      st.draft = text;   // kept if the save is refused (a newer version came in): the person's words stay in the box
      void send("/api/places/people/notes/save", { person: d.person.id, text, expect: st.base ?? d.notes?.revision ?? "" }, BRING_WORDS.saved);
    }
    else if (ds.bringUndo) void send("/api/places/people/notes/undo", { person: d.person.id, of: ds.bringUndo }, BRING_WORDS.undone);
    else if (ds.bringShow) { if (st.open.has(ds.bringShow)) st.open.delete(ds.bringShow); else st.open.add(ds.bringShow); draw(); }
  });
  draw();
}
