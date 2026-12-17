// An agent's app mark for Studio's places: the kit's registry (web/kit/logos.mjs MARKS, with each mark's source and licence in the kit's
// NOTICE) and the kit's icons (web/kit/icons.mjs), inside Studio's .pi tile:
// one mark per product, everywhere, from one place. Every mark reads on dark and light: Claude's spark in its terra cotta, the OpenAI blossom and Codex in the text colour.
import { MARKS } from "../kit/logos.mjs";
import { icon } from "../kit/icons.mjs";

const RING = new Set(["openrig", "studio"]);   // OpenRig's own: a Studio participant is ours too
/** The agent's app mark; the OpenRig ring for OpenRig and Studio; otherwise the kit's neutral agent glyph (never another product's mark). */
export const appIcon = (app) => MARKS[app] ? `<span class="pi" aria-hidden="true">${MARKS[app]}</span>`
  : RING.has(app) ? `<span class="pi" aria-hidden="true"><i class="ring-sm"></i></span>`
  : `<span class="pi unk" aria-hidden="true">${icon("agents", { size: 16 })}</span>`;
