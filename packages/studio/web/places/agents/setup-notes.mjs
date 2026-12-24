// @ts-check
// An agent that started without its setup notes: Core held its startup at a sign-in, the person signed in and it has answered since, but
// the startup it held back was never delivered, so the agent works without it. One line, one action: on the
// agent's card and its page. "Give it its notes" runs the host's notes action (Core's own continue: the held startup, delivered to the same
// conversation). Only on this machine, and only when Core says it can continue it; otherwise the line names Core's reason. Never
// "isn't signed in" once the sign-in is answered, and never no line.
import { html, render, nothing } from "../../shell/tpl.mjs";
import { NOTES_WORDS } from "./recovery.mjs";

/** The action, when this machine can take it. @param {{ id: string, name: string, notes?: { continuable: boolean, here: boolean, why?: string } }} r @param {any} ctx */
export const notesAction = (r, ctx) => (!r?.notes ? nothing : r.notes.here && r.notes.continuable && typeof ctx?.api === "function"
  ? html`<button class="or-link" type="button" data-give-notes=${r.id} @click=${(/** @type {Event} */ e) => giveNotes(e, r, ctx)}>${NOTES_WORDS.give}</button>`
  : r.notes.why ? html`<span class="sub" data-notes-why>${r.notes.why}</span>` : nothing);

/** The line with its action (the agent's page). */
export const notesTpl = (/** @type {any} */ r, /** @type {any} */ ctx) => (!r?.notes ? nothing
  : html`<p class="v2a-sub" role="status" data-setup-notes>${NOTES_WORDS.line(r.name)} ${notesAction(r, ctx)}</p>`);

/** Press: one call, then what happened in place of the action ("Done. …" or "That didn't go through…"). */
export async function giveNotes(/** @type {Event} */ e, /** @type {any} */ r, /** @type {any} */ ctx) {
  const b = /** @type {HTMLButtonElement} */ (e.currentTarget), at = b.parentElement;
  b.disabled = true;
  const x = await Promise.resolve(ctx.api(`/api/studio/agents/${encodeURIComponent(r.id)}/notes`, { method: "POST", body: {} })).catch(() => null);
  if (!at) return x;
  const span = document.createElement("span"); span.setAttribute("role", "status"); span.dataset.notesSaid = x?.ok ? "done" : "failed";
  render(html`${x?.ok ? NOTES_WORDS.done(r.name) : (typeof x?.why === "string" && x.why ? x.why : NOTES_WORDS.failed)}`, span);
  b.replaceWith(span);
  return x;
}
