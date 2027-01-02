// @ts-check
// One way Work teaches: open on this browser's first load, folded on later loads. Its sidebar and library share the missions line; a new
// mission's page has its own, so the first step is taught the first time the person opens one, whenever that is.
import { html } from "../../shell/tpl.mjs";

export const TEACH_MISSIONS = "A mission is one piece of work your team is carrying, like Client deck. Its slices are the steps.";
export const TEACH_LIBRARY = "Each mission is one piece of your work, like Client deck. Its slices hold what's done, what's open and what's next.";
export const TEACH_NEW_MISSION = "A mission is a piece of work with a finish line, and its slices are the steps. Your agents add the slices as they plan, and this page fills in as they work. To get it moving, tell your Advisor what this mission is for.";
const TAUGHT_KEY = "openrig.studio.work.missions-taught", NEW_MISSION_KEY = "openrig.studio.work.new-mission-taught";
const browserStorage = () => { try { return localStorage; } catch { return null; } };
/** Whether a lesson shows open: the first time on this browser, then folded. A storage that throws keeps it open. @param {string} key */
function taughtOpen(key, storage = browserStorage()) {
  let seen = false; try { seen = storage?.getItem(key) === "1"; } catch { seen = false; }
  if (!seen) { try { storage?.setItem(key, "1"); } catch { /* private mode: it just shows open again */ } }
  return !seen;
}
export function teachMissionsOpen(storage = browserStorage()) { return taughtOpen(TAUGHT_KEY, storage); }
// A background redraw must not fold a lesson while the person reads it: each is decided once per page load.
const taught = /** @type {Map<string, boolean>} */ (new Map());
const lesson = (/** @type {string} */ key, /** @type {string} */ words) => {
  if (!taught.has(key)) taught.set(key, taughtOpen(key));
  return html`<details class="wk-teach" ?open=${taught.get(key)}><summary>What's a mission?</summary><p>${words}</p></details>`;
};
export const teachMissions = (words = TEACH_MISSIONS) => lesson(TAUGHT_KEY, words);
/** A mission with nothing started yet: what it is and the first step, in place of how its work runs. */
export const teachNewMission = () => lesson(NEW_MISSION_KEY, TEACH_NEW_MISSION);
/** Tests: forget what was decided, as a reload does. */
export const _forgetTaught = () => { taught.clear(); };
