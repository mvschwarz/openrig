// Node tests of web/places/work/plan.mjs: plan.mjs's exports with each template they return read as its HTML (tpl-string.mjs, the one
// template-to-string helper), so the word and markup checks keep reading text without a browser. Strings, numbers and null pass through.
// The real drawing is checked in a browser: test/browser/work.html and the Work plan pages.
import { toHtml } from "./tpl-string.mjs";
import * as plan from "../../web/places/work/plan.mjs";

export { toHtml };
const asString = (f) => (...a) => { const r = f(...a); return r && typeof r === "object" ? toHtml(r) : r; };
export const { missionMap, slicePage, spacePage, shippedPage, releasePage, progressHtml, endedBanner, deferredHtml, missionIntent, endingHtml, startedFrom, askLead } =
  Object.fromEntries(Object.entries(plan).map(([k, f]) => [k, typeof f === "function" ? asString(f) : f]));
export const { stageWords, countWords, endedWord, proposedWords, askHref, askToPlan, proposedOpen, notesLine, ago, fitMissionMap, fitOnResize, missionProgress, mapBoxWidth, MAP_MIN_BOX, PROGRESS_WORDS } = plan;
