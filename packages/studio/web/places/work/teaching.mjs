// @ts-check
// One teaching state for Work's sidebar and library: open on this browser's first load, folded on later loads.
import { html } from "../../shell/tpl.mjs";

export const TEACH_MISSIONS = "A mission is one piece of work your team is carrying, like Client deck. Its slices are the steps.";
export const TEACH_LIBRARY = "Each mission is one piece of your work, like Client deck. Its slices hold what's done, what's open and what's next.";
const TAUGHT_KEY = "openrig.studio.work.missions-taught";
export function teachMissionsOpen(storage = (() => { try { return localStorage; } catch { return null; } })()) {
  let seen = false; try { seen = storage?.getItem(TAUGHT_KEY) === "1"; } catch { seen = false; }
  if (!seen) { try { storage?.setItem(TAUGHT_KEY, "1"); } catch { /* private mode: it just shows open again */ } }
  return !seen;
}
let teachOpen = null; // A background redraw must not fold the explanation while the person reads it.
export const teachMissions = (words = TEACH_MISSIONS) => {
  teachOpen ??= teachMissionsOpen();
  return html`<details class="wk-teach" ?open=${teachOpen}><summary>What's a mission?</summary><p>${words}</p></details>`;
};
