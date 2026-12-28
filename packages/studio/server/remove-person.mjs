// Remove a person this machine holds (People, "On this machine"): anyone here may, and who did it is recorded. Core removes them its own way
// (`rig gateway human remove`: their record is archived, never deleted, and it refuses while they still have open conversations or open
// rows, or while the queue can't be checked). Never this machine's own person or the one asking. Removing someone from a network is the
// network's own, and stays with its owner.
import fs from "node:fs";
import path from "node:path";

export const REMOVE_WORDS = Object.freeze({
  remove: "Remove",
  confirm: (/** @type {string} */ name) => `Remove ${name} from this machine? Their questions stop coming here. If they can still open this Studio, signing in adds them again.`,
  done: (/** @type {string} */ name) => `Removed ${name}.`,
  busy: (/** @type {string} */ name) => `${name} still has questions or work open here, so they weren't removed. Close those first.`,
  unread: (/** @type {string} */ name) => `This machine's work couldn't be checked just now, so ${name} wasn't removed. Try again in a moment.`,
  installed: (/** @type {string} */ name) => `${name} was set up with this machine, so they stay.`,
  self: "You can't remove yourself here.",
  unknown: "That person isn't on this machine now.",
  failed: "That didn't work just now. Try again in a moment.",
});

/** What Core's `rig gateway human remove` said when it refused, from its last line. -> "busy" | "unread" | "gone" | "failed" @param {string} text */
export const removeRefusal = (text) => {
  const t = String(text ?? "");
  if (/in-flight item|would be orphaned/i.test(t)) return "busy";
  if (/could not be checked|unreachable board|needs a reachable daemon/i.test(t)) return "unread";
  // Core's own words for a person it doesn't hold (human-registry unknownHumanError), never a loose "not found" (a missing rig says that).
  if (/no human "[^"]*" is registered/i.test(t)) return "gone";
  return "failed";
};

/** Who removed whom, kept in the Studio's data folder (removed-people.json, newest last, at most 200): attribution only, never access.
 *  @param {string | null | undefined} dataDir @param {{ id: string, name: string, by: string, byName: string, at: string }} rec */
export function recordRemoval(dataDir, rec) {
  if (!dataDir) return false;
  const file = path.join(dataDir, "removed-people.json");
  let list = [];
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(j)) list = j; } catch { list = []; }
  list = [...list, rec].slice(-200);
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 1) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
