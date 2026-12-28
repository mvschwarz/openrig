// @ts-check
// The Studio UI's one template layer: every place draws with lit-html through this module.
//   - html`…` escapes every ${value} by default (text and attributes); a place never builds HTML strings or calls esc().
//   - render(template, container) updates only what changed; repeat(items, key, row) keeps list rows in place across reads, so a
//     2-second poll never redraws a section or needs a scroll or focus repair.
//   - trusted(html) is the ONE way in for HTML we produced ourselves and already made safe: markdown() output (escape-first), and the
//     kit's icon/logo strings (icons.mjs, appIcon). Never pass it text that came from a person, an agent or a daemon.
// Vendored and pinned: vendor/lit-html (PROVENANCE.md). No build step.
import { html, svg, render, nothing } from "./vendor/lit-html/lit-html.js";
import { repeat } from "./vendor/lit-html/directives/repeat.js";
import { live } from "./vendor/lit-html/directives/live.js";
import { unsafeHTML } from "./vendor/lit-html/directives/unsafe-html.js";
import { appIcon as appIconHtml } from "./icons.mjs";

export { html, svg, render, nothing, repeat, live };
/** HTML we made and already made safe (markdown() output, the kit's icon strings): the one documented unsafeHTML boundary. */
export const trusted = (safeHtml) => unsafeHTML(String(safeHtml ?? ""));
/** An app's icon (shell/icons.mjs appIcon), as a template part. */
export const appIcon = (app) => trusted(appIconHtml(app));
/** A fresh render root inside el: replaces whatever el held (a loading line, an earlier non-template render) with one container. */
export function mount(el) {
  const root = el.ownerDocument.createElement("div"); root.style.display = "contents"; el.replaceChildren(root);
  return root;
}
