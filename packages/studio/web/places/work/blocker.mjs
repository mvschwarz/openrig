// @ts-check
// Typed holds are dependencies, not queue addresses. Keep legacy untyped item ids working too.
const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;
export function blockerOf(value) {
  if (typeof value !== "string" || !value) return null;
  const typed = /^([a-z][a-z0-9-]*):(.*)$/is.exec(value);
  if (typed && !value.startsWith("qitem-")) return { kind: typed[1].toLowerCase(), words: typed[2] };
  if (ID.test(value)) return { kind: "item", id: value };
  return { kind: "dependency", words: value };
}
/** The person paused it themselves (a lead holds an item on external:owner-hold when its owner says "stop that for now"): a hold, not a
 *  wait on anyone, so it never reads as waiting on them. @param {unknown} value */
export const isOwnerHold = (value) => { const b = blockerOf(value); return b?.kind === "external" && String(b.words ?? "").trim().toLowerCase() === "owner-hold"; };
export const blockerLabel = (kind) => kind === "gate" ? "a gate" : kind === "external" ? "an external dependency" : "a dependency";
/** A recorded key as words ("team-digest-start-time" -> "team digest start time"); anything with a space is already words. @param {string} w */
export const keyWords = (w) => (/^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$/.test(w) ? w.replace(/[-_.]+/g, " ") : w);
/**
 * What an item waits on, in plain words ("Waiting on an external dependency: team-digest-start-time" said neither
 * whether the person must act nor when it moves). Something outside the team needs nothing from the person and moves when it's ready.
 * @param {{ kind: string, words?: string }} b a blockerOf result that isn't an item
 */
export function waitWords(b) {
  const what = b.words ? keyWords(String(b.words).trim()) : "";
  if (b.kind === "external") return `Waiting on ${what || "something outside the team"}. Nothing is needed from you; it moves on when that's ready.`;
  if (b.kind === "gate") return `Waiting at a gate${what ? `: ${what}` : ""}.`;
  return `Waiting on ${what || "a dependency"}.`;
}
/**
 * What a row waits on, in two parts, the same on every Work page ("studio ui 361 on fleet" is a walker's label, agent text
 * on a person's page): `head` is the kind of wait in a person's words, `note` keeps the recorded label to show small or on hover. Another item
 * is "another item" (`item` its id, for a link); a seat is its name; a one-word label or a wait written as words reads as written; any other
 * label is "something outside the team", "a gate" or "a dependency", with the label as the note.
 * @param {unknown} value @param {((a: string) => string) | null} [named] @returns {{ head: string, note: string, item?: string } | null}
 */
export function waitParts(value, named = null) {
  const b = blockerOf(value);
  if (!b) return null;
  if (b.kind === "item") return { head: "another item", note: "", item: b.id };
  if (isOwnerHold(value)) return { head: "paused by its owner", note: "" };
  const raw = String(b.words ?? "").trim(), seat = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(raw);
  // A seat's name is a name, as Work shows it everywhere; read apart from a namesake on the page (named: Live's namesOf), as Live names it.
  const apart = seat && named ? named(raw) : "", w = seat ? (apart.includes(" · ") ? apart : raw.split("@")[0]) : keyWords(raw);
  if (seat || (w && (w === raw || (b.kind === "dependency" && /\s/.test(raw))))) return { head: w, note: "" };
  return { head: b.kind === "gate" ? "a gate" : b.kind === "external" ? "something outside the team" : "a dependency", note: w };
}
