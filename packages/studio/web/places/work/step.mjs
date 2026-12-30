// @ts-check
// Where a Work row is in its own workflow, beside its state word. Work's table renders stepHtml(q) after the state chip. The server's item.step (server/places/lib/wfstep.mjs):
// "Step 4 of 11 · Review plan" only where the workflow is one simple chain; "In QA" otherwise; nothing outside a workflow.
import { html, nothing } from "../../shell/tpl.mjs";

/** The words for item.step, or "" when there is none. */
export function stepWords(step) {
  const label = typeof step?.label === "string" ? step.label.trim() : "";
  if (!label) return "";
  if (Number.isInteger(step.k) && Number.isInteger(step.n) && step.k >= 1 && step.k <= step.n) return `Step ${step.k} of ${step.n} · ${label}`;
  return `In ${/^[A-Z0-9]{2,}\b/.test(label) ? label : label[0].toLowerCase() + label.slice(1)}`;
}
/** The line under the state chip (a template), or nothing. */
export const stepHtml = (q) => { const w = stepWords(q?.step); return w ? html`<span class="sub step">${w}</span>` : nothing; };
