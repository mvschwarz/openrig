// Remove a person this machine holds (People, "On this machine"): anyone here may, anyone this machine holds. Core removes them its own way
// (`rig gateway human remove`: their record is archived, never deleted, and it refuses while they still have open conversations or open
// rows, or while the queue can't be checked). This Studio has no sign-in, so it notes when, and whom the page was viewing as, never who
// acted. `rig gateway human add` adds them again. Removing someone from a network is the network's own, and stays with its owner.
import fs from "node:fs";
import path from "node:path";

export const REMOVE_WORDS = Object.freeze({
  remove: "Remove",
  confirm: (/** @type {string} */ name) => `Remove ${name} from this machine? Agents here can't reach them, and nothing they send gets through. Adding them back later means setting them up again with rig gateway human add.`,
  done: (/** @type {string} */ name) => `Removed ${name}.`,
  unrecorded: (/** @type {string} */ name) => `Removed ${name}, but this Studio couldn't add that to its history.`,
  busy: (/** @type {string} */ name) => `${name} still has questions or work open here, so they weren't removed. Close those first.`,
  unread: (/** @type {string} */ name) => `This machine's work couldn't be checked just now, so ${name} wasn't removed. Try again in a moment.`,
  // This Studio's settings named the person just removed: nobody here is them now, and the page asks who you are.
  // Who acts once the person the settings name is gone, said only as it is (the host works it out after the removal): someone else
  // the settings name, or nobody, and then each workflow falls back its own way (a view pick doesn't set who acts).
  actsAs: (/** @type {string} */ name, /** @type {string} */ who) => `This Studio was set to act as ${name}; what's sent from here now goes as ${who}.`,
  wasConfigured: (/** @type {string} */ name) => `This Studio was set to act as ${name}, and nobody acts in their place now. Until its settings name someone else, an answer in Needs you goes as the person the card is for, noted as answered for them (a question an agent asked in its conversation, for no one person, goes as the person you're viewing as), and an ask to another machine goes as the person you're viewing as, or as this computer's user if you haven't chosen one.`,
  // ...and they were the last person here.
  doneLast: (/** @type {string} */ name) => `Removed ${name}, the last person on this machine.`,
  wasConfiguredLast: "To have a person here again, add someone with rig gateway human add. Until then, what's sent from here goes as this computer's user.",
  // Core archived them, then couldn't finish (re-reading its people); the removal stands.
  archivedLate: "Core couldn't finish updating its list, so they may still show for a moment.",
  unknown: "That person isn't on this machine now.",
  failed: "That didn't work just now. Try again in a moment.",
  // The page confirmed someone by name, and Core now lists someone else under that id (removed and added again meanwhile).
  changed: "That person changed since you chose Remove, so nobody was removed. Check the list and try again.",
});

/** What rig printed when it refused: its LAST two lines (its daemon retries and "Gave up…" come first, the refusal itself last). @param {unknown} errOut */
const refusalLines = (errOut) => String(errOut ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-2).join(" ");
/** Those lines as a message, at most 400 characters. @param {unknown} errOut */
export const refusalText = (errOut) => refusalLines(errOut).slice(0, 400);
/** Rig's refusal as an Error: its message cut to 400 characters, its kind (removeRefusal) read from the whole lines first, so words past the
 *  cut still say what it was. @param {unknown} errOut */
export const refusalError = (errOut) => Object.assign(new Error(refusalText(errOut)), { refusal: removeRefusal(refusalLines(errOut)) });

/** What Core's `rig gateway human remove` said when it refused, from its last line. -> "busy" | "unread" | "gone" | "failed" @param {string} text */
export const removeRefusal = (text) => {
  const t = String(text ?? "");
  // Couldn't check first: Core's whole line for it also says "would be orphaned" ("... needs a reachable daemon to prove nothing would be
  // orphaned"), which isn't open work.
  if (/could not be checked|unreachable board|needs a reachable daemon/i.test(t)) return "unread";
  if (/in-flight item|would be orphaned/i.test(t)) return "busy";
  // Core's own words for a person it doesn't hold (human-registry unknownHumanError), never a loose "not found" (a missing rig says that).
  if (/no human "[^"]*" is registered/i.test(t)) return "gone";
  // Core archived the person, then a later step failed ("fragment archived to … but re-projection failed"): removed, not refused.
  if (/fragment archived to /i.test(t)) return "archived";
  return "failed";
};

/** Whom this Studio removed, and when, kept in its data folder (removed-people.json, newest last, at most 200): a note, never access.
 *  viewingAs: whom the page was viewing as, which isn't who acted (there's no sign-in). -> false when it couldn't be written (no data folder).
 *  @param {string | null | undefined} dataDir @param {{ id: string, name: string, viewingAs: string | null, at: string }} rec */
export function recordRemoval(dataDir, rec) {
  if (!dataDir) return false;
  const file = path.join(dataDir, "removed-people.json");
  let list = [];
  // A history that reads but isn't a list (hand-edited, cut short) is kept beside it, never replaced: the new one starts from this removal.
  // One that can't be read at all (no permission, a folder in its place), or kept aside, isn't written over: nothing is noted, and it's said.
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (/** @type {any} */ (e)?.code !== "ENOENT") return false; }
  if (text) {
    try { const j = JSON.parse(text); if (Array.isArray(j)) list = j; else throw new Error("not a list"); }
    catch { try { fs.renameSync(file, `${file}.unreadable-${Date.now()}`); } catch { return false; } }
  }
  // The history keeps its newest 200, and the latest entry for anyone older: whom this Studio removed (removedIds) never ages out of it.
  const all = [...list, rec], newest = all.slice(-200), have = new Set(newest.map((r) => r?.id));
  const older = new Map(all.slice(0, -200).filter((r) => typeof r?.id === "string" && !have.has(r.id)).map((r) => [r.id, r]));
  list = [...older.values(), ...newest];
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 1) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/** The ids this Studio removed, from its history (removed-people.json): one it removed stays gone while Core doesn't list them, even when Core
 *  lists no one. A history that can't be read is an empty set.  @param {string | null | undefined} dataDir -> Set<string> */
export function removedIds(dataDir) {
  try {
    const j = dataDir ? JSON.parse(fs.readFileSync(path.join(dataDir, "removed-people.json"), "utf8")) : null;
    return new Set(Array.isArray(j) ? j.map((r) => r?.id).filter((x) => typeof x === "string") : []);
  } catch { return new Set(); }
}

/** Whether the config's person (an entity id) is one Core no longer lists, so not "you" and not an actor any more. A list that couldn't be read
 *  (not an array) proves nothing. An empty one (no one registered: the machine's own person) proves it only for a person this Studio removed.
 *  @param {any[] | null | undefined} list Core's people as the host reads them ({ id }) @param {string | null | undefined} id
 *  @param {Set<string>} [removedHere] whom this Studio removed (removedIds) */
export const configGone = (list, id, removedHere) => !!id && Array.isArray(list) && !list.some((h) => h?.id === id) && (list.length > 0 || !!removedHere?.has(id));

/** The configured customer seat a local request records as, or null when it names a person Core no longer lists (Core would refuse them).
 *  @param {string | null | undefined} customer @param {any[] | null | undefined} list @param {Set<string>} [removedHere] */
export const configuredCustomer = (customer, list, removedHere) => {
  const c = /^[a-z0-9][a-z0-9._-]{0,79}@[a-z0-9][a-z0-9-]{0,79}$/.test(String(customer ?? "")) ? String(customer) : null;
  return c && c.endsWith("@external") && configGone(list, c.slice(0, -"@external".length), removedHere) ? null : c;
};
