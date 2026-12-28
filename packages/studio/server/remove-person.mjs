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

/** Whom this Studio removed, and when, kept in its data folder (removed-people.json, newest last, at most 200): a note, never access.
 *  viewingAs: whom the page was viewing as, which isn't who acted (there's no sign-in). -> false when it couldn't be written (no data folder).
 *  @param {string | null | undefined} dataDir @param {{ id: string, name: string, viewingAs: string | null, at: string }} rec */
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
