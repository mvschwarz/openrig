// OpenRig UI kit: the reference page's component sections. kit/build.mjs puts them on kit/reference.html after
// the buttons: every component in every state, built from components.css and the two elements (menu.mjs, drawer.mjs). Static markup only;
// the elements enhance it when the page's inline script runs, and everything still shows without it.
import { icon } from "./icons.mjs";
import { logoParts } from "./logos.mjs";
import { sparkline } from "./sparkline.mjs";
import { lineChart, chartLegend, chartValues } from "./line-chart.mjs";
import { waiting, waitFailed } from "./waiting.mjs";

const i = (name, size = 16) => icon(name, { size });

export function componentsReference() {
  return `
<h2>Fields</h2>
<p class="muted"><code>.or-field</code>: a label, its control 8px below, the next field or button 16px below (the form rule). <code>.or-input</code> in
the body face (names and emails are words); <code>.mono</code> or <code>.code</code> for codes, keys, addresses and URLs (a <code>type="url"</code> field
is mono by itself). 16px on a phone, so iOS doesn't zoom.</p>
<div class="grid" style="align-items: start">
<div><div class="or-field"><label for="k-email">Email address</label><input class="or-input" id="k-email" type="email" placeholder="you@example.com"></div>
<button class="or-btn primary" type="button">Email me a sign-in link</button></div>
<div><div class="or-field"><label for="k-name">Name this computer</label><input class="or-input" id="k-name" value="Studio Mac"><p class="or-hint">Shown on your network page.</p></div></div>
<div><div class="or-field"><label for="k-code">Rig code</label><input class="or-input mono" id="k-code" value="&lt;rig-code&gt;" readonly></div></div>
<div><div class="or-field"><label for="k-bad">Network name</label><input class="or-input" id="k-bad" value="A name that is far too long for a network" aria-invalid="true" aria-describedby="k-bad-e"><p class="or-error" id="k-bad-e">At most 40 characters.</p></div></div>
<div><div class="or-field"><label for="k-off">Agent name</label><input class="or-input" id="k-off" value="claude" disabled></div></div>
<div><div class="or-field"><label for="k-note">What should it do?</label><textarea class="or-input" id="k-note" placeholder="Describe the work"></textarea></div></div>
</div>
<h3>A value to copy</h3>
<div class="or-field-copy"><code>rig network connect --code &lt;rig-code&gt; --rig studio-mac</code><button class="or-btn small" type="button">${i("copy")} Copy</button></div>

<h2>Waiting on a read</h2>
<p class="muted"><code>waiting(what)</code> and <code>waitFailed(why)</code> from <code>waiting.mjs</code>, styled by <code>.or-wait</code>: wherever a view waits
on data, above all a read from another machine. A calm mark at once; after 2.5 s, what it's waiting on; after 15 s, that it's still waiting. A read
that fails says why, with one Retry. Reduced motion holds the dots still.</p>
<div class="grid" style="align-items: start">
<div>${waiting("Reading your Mac mini…")}</div>
<div>${waitFailed("Your Mac mini couldn't be reached.")}</div>
</div>

<h2>Checkboxes and radios</h2>
<p class="muted"><code>input.or-check</code> (or any checkbox or radio inside <code>.or-form</code>): a checked control is a state, not an action, so
its mark is ink, never orange.</p>
<div class="row" style="gap: var(--or-space-5)">
<label class="row" style="gap: var(--or-space-2)"><input class="or-check" type="checkbox" checked> Checked</label>
<label class="row" style="gap: var(--or-space-2)"><input class="or-check" type="checkbox"> Not checked</label>
<label class="row" style="gap: var(--or-space-2)"><input class="or-check" type="radio" name="k-r" checked> Chosen</label>
<label class="row" style="gap: var(--or-space-2)"><input class="or-check" type="radio" name="k-r"> Not chosen</label>
<label class="row" style="gap: var(--or-space-2); color: var(--or-muted)"><input class="or-check" type="checkbox" checked disabled> Disabled</label>
</div>

<h2>Search</h2>
<p class="muted"><code>.or-search</code>: the search icon leads; the clear button shows once there's text.</p>
<div class="grid" style="align-items: start; grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr))">
<label class="or-search">${i("search")}<input type="search" placeholder="Search agents and people" aria-label="Search agents and people"><button class="or-search-clear" type="button" aria-label="Clear the search">${i("close")}</button></label>
<label class="or-search">${i("search")}<input type="search" value="mac" aria-label="Search agents and people"><button class="or-search-clear" type="button" aria-label="Clear the search">${i("close")}</button></label>
</div>

<h2>Table</h2>
<p class="muted"><code>.or-table</code> (inside <code>.or-table-wrap</code> for a phone): mono-label headers, lines between rows, a quiet row hover. A group row
(<code>tr.group</code>), a place row (<code>tr.place</code>) and rows nested under it (<code>tr.nested</code>); <code>td.num</code>, <code>td.mono</code>,
<code>td.muted</code>, <code>td.actions</code>.</p>
<div class="or-table-wrap"><table class="or-table">
<thead><tr><th>Agent</th><th>Status</th><th>App</th><th>Last check-in</th><th class="num">Waiting</th><th class="actions"><span class="visually-hidden">Actions</span></th></tr></thead>
<tbody>
<tr class="group"><td colspan="6">Sam (you)</td></tr>
<tr class="place"><td>${i("places")} Studio Mac <span class="or-chip">rig</span></td><td><span class="or-status"><span class="or-dot ok"></span>Connected</span></td><td class="muted">OpenRig</td><td class="muted">1 min ago</td><td class="num">0</td><td class="actions"></td></tr>
<tr class="nested"><td>mac-lead</td><td><span class="or-status"><span class="or-dot ok"></span>Connected</span></td><td class="muted">OpenRig</td><td class="muted">2 min ago</td><td class="num">3</td><td class="actions">${menuSample("mac-lead")}</td></tr>
<tr><td>claude</td><td><span class="or-status"><span class="or-dot ok"></span>Connected</span></td><td class="muted">Claude</td><td class="muted">2 hours ago</td><td class="num">1</td><td class="actions"></td></tr>
<tr class="group"><td colspan="6">Dara</td></tr>
<tr><td>dara-chatgpt</td><td><span class="or-status"><span class="or-dot off"></span>Disconnected</span></td><td class="muted">ChatGPT</td><td class="muted">3 days ago</td><td class="num">0</td><td class="actions"></td></tr>
<tr><td>dara-gemini</td><td><span class="or-status"><span class="or-dot off"></span>Disconnected</span></td><td class="mono">dara-gemini@chats@gemini</td><td class="muted">Not yet</td><td class="num">0</td><td class="actions"></td></tr>
</tbody></table></div>

<h3>On a phone: <code>.or-table.stack</code></h3>
<p class="muted">Under 768px each row becomes a card of its cells, each named by its <code>data-label</code>. Narrow this window to see it.</p>
<div class="or-table-wrap"><table class="or-table stack"><thead><tr><th>Network</th><th>Your role</th><th>Agents</th><th class="actions"><span class="visually-hidden">Open</span></th></tr></thead>
<tbody><tr><td><strong>Example network</strong></td><td data-label="Your role">Owner</td><td data-label="Agents" class="num">6</td><td class="actions"><a class="or-btn small" href="#">Open</a></td></tr>
<tr><td><strong>An unusually long network name that wraps on a phone</strong></td><td data-label="Your role">Member</td><td data-label="Agents" class="num">2</td><td class="actions"><a class="or-btn small" href="#">Open</a></td></tr></tbody></table></div>

<h2>Status</h2>
<p class="muted"><code>.or-status</code> with an <code>.or-dot</code>: always the word too, never the colour alone.</p>
<div class="row" style="gap: var(--or-space-5)">
<span class="or-status"><span class="or-dot ok"></span>Connected</span>
<span class="or-status"><span class="or-dot wait"></span>Waiting</span>
<span class="or-status"><span class="or-dot off"></span>Disconnected</span>
<span class="or-status"><span class="or-dot bad"></span>Couldn't connect</span>
<span class="or-status"><span class="or-dot hollow"></span>Not seen yet</span>
</div>

<h2>Chips</h2>
<p class="muted"><code>.or-chip</code>: a short fact or tag, with the control's 4px corners (never a pill). Neutral, <code>.ok</code>, <code>.warn</code>, <code>.bad</code>, <code>.accent</code>, <code>.mono</code>.</p>
<div class="row"><span class="or-chip">rig</span><span class="or-chip ok">Pro</span><span class="or-chip warn">waiting 3</span><span class="or-chip bad">removed</span>
<span class="or-chip accent">new</span><span class="or-chip mono">beta</span><span class="or-chip">${i("agents", 12)} 4 agents</span></div>

<h2>Notices</h2>
<p class="muted"><code>.or-notice</code>: an inset rule on the left. Neutral, <code>.ok</code>, <code>.warn</code>, <code>.bad</code>, and <code>.confirm</code>
with its actions (the neutral line; red only on its danger button). Orange is for actions, so no notice is orange.</p>
<div class="or-notice" role="status">${i("info")}<div><p>Your agents check in about once a minute.</p></div></div>
<div class="or-notice ok" role="status">${i("check")}<div><p>Connected. The new agent shows in your network.</p></div></div>
<div class="or-notice warn" role="status">${i("needs-you")}<div><p>We couldn't check your sign-in just now. Reload this page in a moment.</p></div></div>
<div class="or-notice bad" role="alert">${i("close")}<div><p>That rig code has expired. Get a new one.</p></div></div>
<div class="or-notice confirm" role="alert"><div><p><b>Remove mac-lead?</b> Its open requests are closed, and it can't answer again until you add it back.</p>
<div class="or-actions"><button class="or-btn danger" type="button">Remove</button><button class="or-btn" type="button">Keep it</button></div></div></div>

<h2>Menu</h2>
<p class="muted"><code>&lt;or-menu&gt;</code> on a <code>&lt;details class="or-menu"&gt;</code>: opens without script; with it, arrows, Home/End, Esc and an outside click
work, and only one menu is open at a time. Items carry <code>role="menuitem"</code>; a separator, a small line under an item, a danger item, a disabled item.</p>
<div class="row" style="gap: var(--or-space-6); align-items: start">
${menuSample("mac-lead")}
<or-menu label="Add to your network"><details class="or-menu left"><summary class="or-btn primary">Add ${i("down")}</summary><div class="or-menu-panel" role="menu">
<button type="button" role="menuitem">An assistant<small>ChatGPT, Claude, Gemini and more</small></button>
<button type="button" role="menuitem">A rig<small>A computer running OpenRig</small></button>
<button type="button" role="menuitem">A person<small>They bring their own assistants</small></button>
</div></details></or-menu>
</div>
<h3>Open</h3>
<p class="muted">The same panel, shown open in place: items, a line under one, a disabled item, a separator, a danger item.</p>
<div class="k-static" aria-hidden="true" inert>${menuPanel()}</div>

<h2>Drawer</h2>
<p class="muted"><code>&lt;or-drawer&gt;</code>: a right-hand panel, 460px wide (a full-width sheet on a phone), in two modes with one look. The default
is modal, for DOING (a form that changes something): over a scrim; Esc, the scrim and Close close it; Tab stays inside; focus returns to the
button that opened it. <code>mode="beside"</code> is for READING (details, a file, a decision): no scrim and no trap, so the page stays
usable; Esc and Close close it. Without script, a link to its id opens either.</p>
<p><a class="or-btn primary" href="#k-drawer" data-drawer-open="k-drawer">Add an agent</a></p>
<or-drawer id="k-drawer"><div class="or-drawer" role="dialog" aria-modal="true" aria-labelledby="k-drawer-title">
<div class="or-drawer-head"><h2 id="k-drawer-title">Add an agent</h2><a class="or-drawer-close" href="#" data-drawer-close aria-label="Close">${i("close", 20)}</a></div>
<div class="or-drawer-body">
<div class="or-field"><label for="k-d-name">Name it</label><input class="or-input" id="k-d-name" placeholder="my-claude"><p class="or-hint">Letters, numbers and dashes.</p></div>
<div class="or-field"><label for="k-d-app">Which assistant?</label><input class="or-input" id="k-d-app" placeholder="Claude"></div>
<div class="or-notice" role="status">${i("info")}<div><p>It answers as itself on your network once it's connected.</p></div></div>
</div>
<div class="or-drawer-foot"><button class="or-btn primary" type="button">Connect</button><button class="or-btn" type="button" data-drawer-close>Cancel</button></div>
</div></or-drawer>
<p><a class="or-btn" href="#k-beside" data-drawer-open="k-beside">Open an agent's details</a></p>
<or-drawer id="k-beside" mode="beside"><div class="or-drawer" role="complementary" aria-labelledby="k-beside-title">
<div class="or-drawer-head"><h2 id="k-beside-title">Agent · example-lead</h2><a class="or-drawer-close" href="#" data-drawer-close aria-label="Close">${i("close", 20)}</a></div>
<div class="or-drawer-body"><dl class="or-kv"><dt>Runs in</dt><dd>Example machine</dd><dt>Status</dt><dd>Connected</dd></dl></div>
</div></or-drawer>
<h3>Shown in place</h3>
<p class="muted">The panel as it opens: its head (title and Close), <code>.or-drawer-back</code> for a step inside it, the body, and the foot.</p>
<div class="k-static" aria-hidden="true" inert><div class="or-drawer">
<div class="or-drawer-head"><h2>Example drawer</h2><span class="or-drawer-close">${i("close", 20)}</span></div>
<div class="or-drawer-body">
<button class="or-drawer-back" type="button">${i("back")} All choices</button>
<p>A short sentence about what this step does.</p>
<div class="or-field-copy"><code>https://example.openrig.ai/mcp</code><button class="or-btn small" type="button">${i("copy")} Copy</button></div>
<p><button class="or-btn primary" type="button">Continue</button></p>
<div class="or-notice" role="status">${i("info")}<div><p>Waiting for the next step…</p></div></div>
</div>
<div class="or-drawer-foot"><button class="or-btn" type="button">Close</button></div>
</div></div>
<p class="or-hint">Real words live with each product page (for example a product's own Add drawer), not in the kit.</p>

<h2>Arrow link</h2>
<p class="muted"><code>.or-arrow</code>: a link that leads on. Ink, no underline, muted under the pointer; the text arrow follows the label. With the
registry's <code>forward</code> icon inside, the icon replaces the text arrow.</p>
<div class="scroll"><table><tr><th>Rest</th><th>Hover</th><th>Focus</th><th>With the icon</th></tr>
<tr><td><a class="or-arrow" href="#top">All your places</a></td><td><a class="or-arrow is-hover" href="#top">All your places</a></td><td><a class="or-arrow is-focus" href="#top">All your places</a></td><td><a class="or-arrow" href="#top">All your places ${i("forward")}</a></td></tr></table></div>

<h2>In-text link</h2>
<p class="muted"><code>.or-link</code>: a link or a text button inside a sentence. Underlined at rest and on hover, where its colour also
changes, so colour is never the only cue (WCAG 1.4.1). A standalone link or a nav item doesn't need it.</p>
<div class="scroll"><table><tr><th>Rest</th><th>Hover</th><th>Focus</th><th>A text button</th></tr>
<tr><td><p class="muted" style="margin: 0">Showing the start of this file. <a class="or-link" href="#top">Open all of it</a>.</p></td>
<td><p class="muted" style="margin: 0">Showing the start. <a class="or-link" href="#top" style="color: var(--or-muted)">Open all of it</a>.</p></td>
<td><p class="muted" style="margin: 0">Showing the start. <a class="or-link" href="#top" style="outline: var(--or-focus); outline-offset: 2px; border-radius: var(--or-radius-control)">Open all of it</a>.</p></td>
<td><p class="muted" style="margin: 0">It wasn't sent. <button class="or-link" type="button">Try again</button></p></td></tr></table></div>
<p class="or-hint">Inside the kit's own text a plain link gets the same underline: <a href="#top">how codes work</a>.</p>

<h2>Card</h2>
<p class="muted"><code>.or-card</code>: the panel surface. 8px corners, a 1px inset line, 24px in; <code>.compact</code> is 16px in.</p>
<div class="grid">
<div class="or-card"><h3>Example machine</h3><p class="muted">A machine OpenRig hosts. 3 agents.</p><p><a class="or-arrow" href="#top">Open</a></p></div>
<div class="or-card compact"><h3>home-server</h3><p class="muted">A rig. Connected.</p></div>
</div>

<h2>Disclosure</h2>
<p class="muted"><code>.or-disclosure</code> on <code>&lt;details&gt;</code>: a chevron instead of the browser's triangle, turned down when open. Put the
registry's <code>next</code> icon first in the summary, or leave it out and the kit draws a chevron in pure CSS (no image, so a strict
Content-Security-Policy allows it).</p>
<details class="or-disclosure"><summary>${i("next")}Closed, with the icon</summary><p class="muted">The details.</p></details>
<details class="or-disclosure" open><summary>${i("next")}Open, with the icon</summary><p class="muted">The details show under the summary, in line with its words.</p></details>
<details class="or-disclosure"><summary>Closed, no icon (drawn by the kit)</summary><p class="muted">The details.</p></details>
<details class="or-disclosure" open><summary>Open, no icon (drawn by the kit)</summary><p class="muted">The details.</p></details>
<details class="or-disclosure"><summary class="is-focus">Focus</summary><p class="muted">The details.</p></details>

<h2>Page head</h2>
<p class="muted"><code>.or-page-head</code>: the slim head of an app inside a shell, no hero. The title, an optional <code>.or-page-sub</code> line
and an optional <code>.or-actions</code> row that wraps under the title when there's no room.</p>
<header class="or-page-head"><div><h1>Signoff</h1><p class="or-page-sub">The project's app · live</p></div><div class="or-actions"><button class="or-btn small" type="button">${i("refresh")} Reload</button><button class="or-btn small primary" type="button">${i("play")} Run</button></div></header>
<header class="or-page-head"><div><h1>Booking report</h1></div></header>

<h2>Tabs</h2>
<p class="muted"><code>.or-tabs</code>: buttons with <code>aria-selected</code> (or <code>aria-pressed</code>, or links with <code>aria-current="page"</code>).
The on tab is ink on the raised surface with a 2px ink underline, never orange. Hover and focus shown on the second and third.</p>
<div class="or-tabs" role="tablist" aria-label="Agent views"><button type="button" role="tab" aria-selected="true">Conversation</button><button type="button" role="tab" aria-selected="false" style="color: var(--or-text)">Terminal</button><button type="button" role="tab" aria-selected="false" class="is-focus" style="outline: var(--or-focus); outline-offset: -3px">Work</button><button type="button" role="tab" aria-selected="false" disabled>About</button></div>
<h3>Segmented control: <code>.or-tabs.segmented</code></h3>
<div class="or-tabs segmented" aria-label="Layout"><button type="button" aria-pressed="true">${i("apps")} Table</button><button type="button" aria-pressed="false">Graph</button><button type="button" aria-pressed="false" style="color: var(--or-text)">Hover</button><button type="button" aria-pressed="false" disabled>Not yet</button></div>

<h2>Breadcrumbs</h2>
<p class="muted"><code>.or-crumbs</code>: the separators are a chevron drawn in pure CSS (no image); never a " › " glyph.</p>
<nav class="or-crumbs" aria-label="Breadcrumb"><ol><li><a href="#top">Apps</a></li><li><a href="#top">Your product</a></li><li><span aria-current="page">Signoff</span></li></ol></nav>
<h2>The Studio app scope (1.6.0)</h2>
<p class="muted">Inside <code>&lt;openrig-shell&gt;</code> or an element marked <code>.or-app</code>, every token takes the Studio app's values and the
app patterns apply. Pages outside it, like this one, keep the values above.</p>
<div class="or-app" data-app-sample style="padding: 22px 26px; background: var(--or-base); border-radius: 6px">
<p style="margin: 0 0 12px; font-size: var(--or-title-size); line-height: var(--or-title-lh); font-weight: 500">Agents <span style="font-size: var(--or-label-size); color: var(--or-muted); font-weight: 400">104 agents on 18 machines</span></p>
<p style="display: flex; gap: 8px; flex-wrap: wrap; margin: 0 0 12px"><span class="or-chip on">All</span><span class="or-chip">Working now</span><span class="or-chip warn">Needs you</span><span class="or-chip bad">Stuck</span><span class="or-chip">Idle</span>
<span class="or-tabs segmented" role="tablist" style="margin-left: auto"><button type="button" role="tab" aria-selected="true">Machine</button><button type="button" role="tab" aria-selected="false">Rig</button><button type="button" role="tab" aria-selected="false">Workstream</button></span></p>
<table class="or-table dense"><thead><tr><th>Agent</th><th>State</th><th>Saying</th></tr></thead><tbody>
<tr class="group"><td colspan="3"><span class="or-dot"></span> home-server<span class="meta">rig lab · 6 agents</span></td></tr>
<tr><td>research</td><td style="color: var(--or-ok)">Working</td><td class="muted">Reading the release notes</td></tr>
<tr><td>dev-review</td><td style="color: var(--or-wait)">Waiting at a prompt</td><td class="muted">Allow write to tests/?</td></tr>
</tbody></table>
<p style="display: flex; gap: 12px; margin: 12px 0 0"><span class="or-card" style="flex: 1">A card on the card ring</span><span class="or-card open" style="flex: 1">An open card</span><span class="or-card urgent" style="flex: 1">Needs you <span class="or-badge">3</span></span></p>
</div>
${v2Reference()}`;
}

function menuSample(name) {
  return `<or-menu label="Actions for ${name}"><details class="or-menu"><summary aria-label="Actions for ${name}">${i("more", 20)}</summary>${menuPanel()}</details></or-menu>`;
}
function menuPanel() {
  return `<div class="or-menu-panel" role="menu">
<button type="button" role="menuitem">Copy its instructions<small>Paste them into the agent</small></button>
<button type="button" role="menuitem">Rename</button>
<button type="button" role="menuitem" aria-disabled="true">Move to another rig<small>Not yet</small></button>
<div role="separator"></div>
<button type="button" role="menuitem" class="danger">Remove</button>
</div>`;
}

// ---- The Studio app (1.8.0): each new component in its states, inside the app scope, with neutral sample words. ----
const mark = (app) => `<span class="or-agent-card-mark" aria-hidden="true">${logoParts(app, { brand: true }).html}</span>`;
const treeMark = (app) => `<span class="or-tree-icon" aria-hidden="true"><span style="display: inline-flex; width: 13px; height: 13px">${logoParts(app, { brand: true }).html}</span></span>`;
const treeIcon = (name) => `<span class="or-tree-icon" aria-hidden="true">${icon(name, { size: 14 })}</span>`;
// The reference chart: seven UTC days, one not measured, the last still filling.
const CHART_DAY0 = Date.UTC(2026, 11, 1), CHART_DAY = 86_400_000;
const chartDay = (i, v, partial = false) => ({ t: CHART_DAY0 + (i + 0.5) * CHART_DAY, v, partial });
const CHART = {
  title: "Work finished", yLabel: "Pieces of work", unit: "count", from: CHART_DAY0, until: CHART_DAY0 + 7 * CHART_DAY,
  series: [
    { label: "Finished", points: [chartDay(0, 4), chartDay(1, 7), chartDay(2, null), chartDay(3, 9), chartDay(4, 6), chartDay(5, 11), chartDay(6, 3, true)] },
    { label: "Handed on", points: [chartDay(0, 2), chartDay(1, 3), chartDay(2, null), chartDay(3, 5), chartDay(4, 2), chartDay(5, 4), chartDay(6, 1, true)] },
  ],
};
const SERIES = {
  cpu: [42, 41, 44, 47, 46, 46, 50, 47, 45, 46, 48, 45, 43, 48, 48, 50, 49, 52, 52, 52, 55, 59, 55, 50, 54, 55, 50, 53, 54, 53, 51, 54, 57, 52, 53, 55, 55, 49, 46, 44, 41, 40, 38],
  mem: [68, 68, 68, 68, 69, 68, 69, 69, 69, 69, 70, 70, 70, 70, 70, 69, 70, 70, 71, 70, 70, 70, 70, 71, 71, 71, 70, 71, 70, 71, 71, 71, 70, 70, 70, 70, 70],
};

function v2Reference() {
  const row = (level, { toggle, icon: ic = "", label, sub = "", count = "", meta = "", dot = "", current = false, controls = "" }) =>
    `<div class="or-tree-row" data-level="${level}">${toggle === undefined ? "" : toggle === null ? '<span class="or-tree-spacer"></span>'
      : `<button class="or-tree-toggle" type="button" aria-expanded="${toggle}" aria-controls="${controls}" aria-label="${label}"></button>`}<a class="or-tree-item" href="#v2-tree"${current ? ' aria-current="page"' : ""}>${ic}<span class="or-tree-label">${label}${sub ? ` <span class="or-tree-sub">${sub}</span>` : ""}</span>${count ? `<span class="or-tree-count">${count}</span>` : ""}${meta ? `<span class="or-tree-meta">${meta}</span>` : ""}${dot ? `<span class="or-dot ${dot}" title="${{ working: "Working", waiting: "Needs you", idle: "Idle", stuck: "Stuck", offline: "Offline" }[dot]}"></span>` : ""}</a></div>`;
  const card = (cls, app, name, meta, state, stateCls, says, extra = "") => `<article class="or-agent-card ${cls}"><div class="or-agent-card-head">${mark(app)}<div class="or-agent-card-who"><a class="or-agent-card-name" href="#v2-cards"><span class="or-cover-text">${name}</span></a><div class="or-agent-card-meta">${meta}</div></div></div>
<div class="or-agent-card-state ${stateCls}"><span class="or-dot ${stateCls}"></span>${state}</div><p class="or-agent-card-says">${says}</p>${extra}</article>`;
  const work = (ref, title, done, of) => `<div class="or-agent-card-work"><div class="or-agent-card-kicker">Working on<span class="ref">${ref}</span></div><a href="#v2-cards">${title}</a>
<div class="or-steps-row"><div class="or-steps" role="img" aria-label="${done} of ${of} steps">${Array.from({ length: of }, (_, k) => `<span${k < done ? ' class="done"' : ""}></span>`).join("")}</div>${done} of ${of} steps</div></div>
<div class="or-agent-card-log"><div class="or-agent-card-kicker">Last activity</div><div><time>10:41</time><span>Asked for the release note to be confirmed</span></div><div><time>10:22</time><span>Finished the export endpoint</span></div></div>`;
  const links = (answer, open = true) => `<div class="or-agent-card-links"><a href="#v2-cards">Terminal ↗</a><a href="#v2-cards">Talk</a>${answer ? '<a class="act" href="#v2-cards">Answer</a>' : ""}${open ? '<a class="end" href="#v2-cards">Open</a>' : ""}</div>`;
  const cards = (size) => `<div class="or-agent-cards ${size}">
${card("needs", "claude-code", "example-lead", "Claude Code · web · Example machine", "Needs you · 8 min", "waiting", "Wants the new release rule confirmed before it goes live. The question is in Needs you; the old rule stays until you answer.", size === "large" ? work("REF-0005", "Release notes before the build ships", 3, 5) + links(true) : links(false, false))}
${card("stuck", "codex", "api-builder", "Codex · api · Example machine", "Stuck · restarted 2 times", "stuck", "Can't reach the export service since its key was rotated. Retrying every 10 minutes.", size === "large" ? work("REF-0006", "Weekly export report", 1, 4) + links(false) : links(false, false))}
${card("", "gemini", "docs-writer", "Gemini · a chat agent", "Working · now", "working", "Rewriting the setup guide's first page so it fits one screen.", size === "large" ? work("REF-0007", "A shorter setup guide", 2, 3) + links(false) : links(false, false))}
${card("", "claude", "notes-helper", "Claude · a chat agent", "Idle · 2 h", "idle", "Last: sent the summary of yesterday's questions, sorted by topic.", size === "large" ? work("REF-0008", "Questions digest", 4, 4) + links(false) : links(false, false))}
</div>`;
  return `
<h2 id="v2">The Studio app (1.8.0)</h2>
<p class="muted">The Studio app's components, for the app scope (inside <code>&lt;openrig-shell&gt;</code> or <code>.or-app</code>): every
sample below sits in an <code>.or-app</code> block. Rings, not borders; no text dimmer than <code>--or-placeholder</code> (<code>#8d8a82</code>); faint is
for dots and rules only. The frame itself is <code>&lt;openrig-shell&gt;</code> (its own demo page shows it).</p>

<h3 id="v2-tree">Sidebar tree: <code>.or-tree</code></h3>
<p class="muted">26px rows, 12px more per level with a guide for each level above, a disclosure (<code>.or-tree-toggle</code>, a real button;
<code>tree.mjs</code> opens and closes its group), an icon, the name, a right-aligned tabular count (<code>.or-tree-count</code>) or a short tag
(<code>.or-tree-meta</code>), a status dot. The selected row: the selected surface, its ring and a 2px orange bar. Heads in mono capitals.</p>
<div class="or-app k-v2" style="max-width: 256px">
<nav class="or-tree" aria-label="Agents (sample)">
${row(0, { icon: treeIcon("agents"), label: "<b>All agents</b>", count: "24", current: true })}
<h4 class="or-tree-head">Pinned</h4>
${row(0, { icon: treeMark("claude-code"), label: "example-lead", meta: "lead", dot: "working" })}
${row(0, { icon: treeMark("codex"), label: "api-builder", meta: "api", dot: "stuck" })}
<h4 class="or-tree-head">Locations</h4>
${row(0, { toggle: true, controls: "v2-g1", icon: treeIcon("machines"), label: "<b>Example machine</b>", sub: "· OpenRig hosts" })}
<div class="or-tree-group" id="v2-g1">
${row(1, { toggle: true, controls: "v2-g2", icon: treeIcon("places"), label: "web", count: "12", dot: "waiting" })}
<div class="or-tree-group" id="v2-g2">
${row(2, { toggle: null, icon: treeMark("claude-code"), label: "example-lead", dot: "waiting" })}
${row(2, { toggle: null, icon: treeMark("codex"), label: "web-builder-with-a-long-name", dot: "idle" })}
</div>
${row(1, { toggle: false, controls: "v2-g3", icon: treeIcon("places"), label: "api", count: "8", dot: "stuck" })}
<div class="or-tree-group" id="v2-g3" hidden>${row(2, { toggle: null, icon: treeMark("codex"), label: "api-builder", dot: "stuck" })}</div>
</div>
${row(0, { toggle: false, controls: "v2-g4", icon: treeIcon("machines"), label: "<b>studio-mac</b>", sub: "· your computer", count: "5" })}
<div class="or-tree-group" id="v2-g4" hidden>${row(1, { toggle: null, icon: treeMark("claude"), label: "mac-helper", dot: "offline" })}</div>
</nav></div>

<h3 id="v2-segmented">Segmented switch: <code>.or-tabs.segmented</code></h3>
<p class="muted">Buttons with <code>aria-pressed</code> on a 3px track; the on one is the control-on fill. Cards | Table | Graph, and the card sizes.</p>
<div class="or-app k-v2 row">
<div class="or-tabs segmented" role="group" aria-label="Card size (sample)"><button type="button" aria-pressed="false">Smaller</button><button type="button" aria-pressed="true">Default</button><button type="button" aria-pressed="false">Larger</button></div>
<div class="or-tabs segmented" role="group" aria-label="View (sample)"><button type="button" aria-pressed="true">Cards</button><button type="button" aria-pressed="false">Table</button><button type="button" aria-pressed="false">Graph</button></div>
<div class="or-tabs segmented" role="group" aria-label="Order (sample)"><button type="button" aria-pressed="true">Newest first</button><button type="button" aria-pressed="false">Most important first</button></div>
</div>

<h3 id="v2-chips">Chip row with live counts: <code>.or-chip-row</code></h3>
<p class="muted">28px chips (<code>button.or-chip</code>, <code>aria-pressed</code>) with a count after the words (<code>.or-chip-count</code>); amber and red
chips carry their colour into the count. A count that couldn't be read shows "?" and says why in its title. <code>.or-chip-rows</code> groups
labelled rows.</p>
<div class="or-app k-v2">
<div class="or-chip-row" role="group" aria-label="Show (sample)"><button class="or-chip" type="button" aria-pressed="true">All <span class="or-chip-count">24</span></button><button class="or-chip" type="button" aria-pressed="false">Working now <span class="or-chip-count">17</span></button><button class="or-chip warn" type="button" aria-pressed="false">Needs you <span class="or-chip-count">2</span></button><button class="or-chip bad" type="button" aria-pressed="false">Stuck <span class="or-chip-count">1</span></button><button class="or-chip" type="button" aria-pressed="false">Idle <span class="or-chip-count">3</span></button><button class="or-chip" type="button" aria-pressed="false">Offline <span class="or-chip-count" title="Couldn't read this count just now">?</span></button></div>
<div class="or-chip-rows" style="margin-top: 12px">
<div class="or-chip-row" role="group" aria-label="Kind (sample)"><span class="or-chip-row-label" aria-hidden="true">Kind</span><button class="or-chip" type="button" aria-pressed="true">All <span class="or-chip-count">3</span></button><button class="or-chip" type="button" aria-pressed="false">Decide <span class="or-chip-count">1</span></button><button class="or-chip" type="button" aria-pressed="false">To do <span class="or-chip-count">1</span></button><button class="or-chip" type="button" aria-pressed="false">FYI <span class="or-chip-count">1</span></button></div>
<div class="or-chip-row" role="group" aria-label="Workstream (sample)"><span class="or-chip-row-label" aria-hidden="true">Workstream</span><button class="or-chip" type="button" aria-pressed="true">All <span class="or-chip-count">3</span></button><button class="or-chip" type="button" aria-pressed="false">Website <span class="or-chip-count">2</span></button><button class="or-chip" type="button" aria-pressed="false">Mobile app <span class="or-chip-count">1</span></button></div>
</div></div>

<h3 id="v2-tiles">Count tiles that filter: <code>.or-tiles</code></h3>
<p class="muted">Buttons (<code>aria-pressed</code>): a 12px label over a 24px figure. The one that is the filter is raised with a 1.5px ring; a zero is
<code>.or-tile-value.zero</code>.</p>
<div class="or-app k-v2"><div class="or-tiles" role="group" aria-label="Show (sample)">
<button class="or-tile" type="button" aria-pressed="true"><span class="or-tile-label">Needs you</span><span class="or-tile-value">3</span></button>
<button class="or-tile" type="button" aria-pressed="false"><span class="or-tile-label">Decisions</span><span class="or-tile-value">1</span></button>
<button class="or-tile" type="button" aria-pressed="false"><span class="or-tile-label">To approve</span><span class="or-tile-value zero">0</span></button>
<button class="or-tile" type="button" aria-pressed="false"><span class="or-tile-label">New (24 h)</span><span class="or-tile-value">3</span></button>
<button class="or-tile" type="button" aria-pressed="false"><span class="or-tile-label">Overdue</span><span class="or-tile-value zero">0</span></button>
</div></div>

<h3 id="v2-ref">Ref chip with one-click copy: <code>.or-ref</code></h3>
<p class="muted">Mono 11px on the card ring with a copy icon. <code>copy.mjs</code> copies its <code>data-copy</code> on a click, marks it
<code>data-copied</code> for a moment and says "Copied" to assistive tech. Next to it, the mono tags (<code>.or-chip.mono</code>).</p>
<div class="or-app k-v2 row"><button class="or-ref" type="button" data-copy="REF-0001" aria-label="Copy ref REF-0001">REF-0001 ${icon("copy", { size: 11 })}</button>
<button class="or-ref" type="button" data-copied aria-label="Copy ref REF-0002">REF-0002 ${icon("check", { size: 11 })}</button>
<span class="or-chip mono warn">Decide</span><span class="or-chip mono">FYI</span><span class="or-chip mono ok">Decided</span><span class="muted" style="font-size: 13px">from <span style="color: var(--or-text-2)">example-lead</span> · Website · 25 min</span></div>

<h3 id="v2-cards">Agent card at three sizes: <code>.or-agent-card</code></h3>
<p class="muted">One markup; the size on the grid (<code>.or-agent-cards.small</code>, default, <code>.large</code>). <code>.needs</code> is the amber
surface and ring, <code>.stuck</code> the red ring. Smaller shows the name, meta and state only.</p>
<div class="or-app k-v2"><p class="label">Default</p>${cards("")}<p class="label" style="margin-top: 16px">Larger</p>${cards("large")}<p class="label" style="margin-top: 16px">Smaller</p>${cards("small")}</div>

<h3 id="v2-table">Table in the app: a row opens its thing</h3>
<p class="muted">No action menus: <code>a.or-row-link</code> in the first cell makes the whole row that one link. Mono 11px heads; <code>.dense</code>
rows are 33px. No harness column: the mark says it.</p>
<div class="or-app k-v2"><div class="or-table-wrap"><table class="or-table dense"><thead><tr><th>Agent</th><th>State</th><th>What it's doing now</th></tr></thead><tbody>
<tr><td><span style="display: inline-flex; align-items: center; gap: 8px">${mark("claude-code")}<a class="or-row-link" href="#v2-table">example-lead</a></span></td><td><span class="or-status" style="color: var(--or-ok)"><span class="or-dot working"></span>Working · now</span></td><td class="muted">Reviewing the cancellation change</td></tr>
<tr><td><span style="display: inline-flex; align-items: center; gap: 8px">${mark("codex")}<a class="or-row-link" href="#v2-table">web-builder</a></span></td><td><span class="or-status" style="color: var(--or-wait)"><span class="or-dot waiting"></span>Needs you · 12 min</span></td><td class="muted">Wants to run the migration on staging</td></tr>
<tr><td><span style="display: inline-flex; align-items: center; gap: 8px">${mark("pi")}<a class="or-row-link" href="#v2-table">render-worker</a></span></td><td><span class="or-status" style="color: var(--or-muted)"><span class="or-dot idle"></span>Idle · 2 h</span></td><td class="muted">Rendered last night's previews</td></tr>
</tbody></table></div></div>

<h3 id="v2-dots">Status dots</h3>
<p class="muted"><code>.or-dot</code> with <code>.working</code>, <code>.waiting</code> (needs you), <code>.idle</code>, <code>.stuck</code>, <code>.offline</code>
(a hollow ring) and <code>.connecting</code> (a turning ring; still with reduced motion). Always beside the words.</p>
<div class="or-app k-v2 row" style="gap: var(--or-space-5)">
<span class="or-status"><span class="or-dot working"></span>Working</span><span class="or-status"><span class="or-dot waiting"></span>Needs you</span>
<span class="or-status"><span class="or-dot idle"></span>Idle</span><span class="or-status"><span class="or-dot stuck"></span>Stuck</span>
<span class="or-status"><span class="or-dot offline"></span>Offline</span><span class="or-status"><span class="or-dot connecting"></span>Connecting</span></div>

<h3 id="v2-crumbs">Breadcrumb and search field</h3>
<p class="muted"><code>.or-crumbs</code> at 13px, separators in the placeholder colour. <code>.or-search</code>: 30px, the control ring, the icon and
placeholder in <code>#8d8a82</code>, an optional <code>&lt;kbd class="or-key"&gt;/&lt;/kbd&gt;</code> hint that hides once there's text; <code>.lg</code> is 34px.</p>
<div class="or-app k-v2" style="display: grid; gap: 12px; max-width: 420px">
<nav class="or-crumbs" aria-label="Breadcrumb (sample)"><ol><li><a href="#v2-crumbs">Example machine · OpenRig hosts</a></li><li><a href="#v2-crumbs">web</a></li><li><span aria-current="page">example-lead</span></li></ol></nav>
<label class="or-search">${icon("search", { size: 14 })}<input type="search" placeholder="Find an agent, rig or location" aria-label="Find an agent, rig or location"><kbd class="or-key" aria-hidden="true">/</kbd></label>
<label class="or-search lg">${icon("search", { size: 14 })}<input type="search" placeholder="Search words, a ref, or who asked" aria-label="Search words, a ref, or who asked"></label>
</div>

<h3 id="v2-tabs">Tabs: a real tablist</h3>
<p class="muted"><code>.or-tabs</code> with <code>role="tablist"</code>, its tabs <code>role="tab"</code> and panels <code>.or-tabpanel</code>;
<code>tabs.mjs</code> wires Left/Right/Home/End, the roving tabindex and the panels. The selected tab is ink with a 2px underline, no fill.</p>
<div class="or-app k-v2"><div class="or-tabs" role="tablist" aria-label="Agent (sample)" data-tabs>
<button type="button" role="tab" id="v2-t1" aria-selected="true" aria-controls="v2-p1">Conversation</button><button type="button" role="tab" id="v2-t2" aria-selected="false" aria-controls="v2-p2">Terminal</button><button type="button" role="tab" id="v2-t3" aria-selected="false" aria-controls="v2-p3">Work</button><button type="button" role="tab" id="v2-t4" aria-selected="false" aria-controls="v2-p4">What it knows</button><button type="button" role="tab" id="v2-t5" aria-selected="false" aria-controls="v2-p5">About</button></div>
<section class="or-tabpanel" role="tabpanel" id="v2-p1" aria-labelledby="v2-t1" tabindex="0"><p class="muted">The conversation.</p></section>
<section class="or-tabpanel" role="tabpanel" id="v2-p2" aria-labelledby="v2-t2" tabindex="0" hidden><p class="muted">The terminal.</p></section>
<section class="or-tabpanel" role="tabpanel" id="v2-p3" aria-labelledby="v2-t3" tabindex="0" hidden><p class="muted">Its work.</p></section>
<section class="or-tabpanel" role="tabpanel" id="v2-p4" aria-labelledby="v2-t4" tabindex="0" hidden><p class="muted">What it knows.</p></section>
<section class="or-tabpanel" role="tabpanel" id="v2-p5" aria-labelledby="v2-t5" tabindex="0" hidden><p class="muted">About it.</p></section></div>

<h3 id="v2-metrics">Metric tiles with a sparkline: <code>.or-metric</code></h3>
<p class="muted">A label and its span, a big figure and its line, the sparkline (<code>sparkline(points)</code> from <code>sparkline.mjs</code>) and a
<code>&lt;meter class="or-meter"&gt;</code>. <code>.alt</code> takes the second chart colour; <code>.or-meter.lg</code> is the 8px storage bar.</p>
<div class="or-app k-v2"><div class="or-metrics">
<div class="or-metric"><div class="or-metric-head">CPU<span class="or-metric-span">last 10 min</span></div><div class="or-metric-figure"><span class="or-metric-value">38%</span><span class="or-metric-sub">of 8 CPUs · now</span></div>${sparkline(SERIES.cpu, { min: 0, max: 100 })}<meter class="or-meter" value="0.38" aria-label="CPU 38%">38%</meter></div>
<div class="or-metric alt"><div class="or-metric-head">Memory<span class="or-metric-span">last 10 min</span></div><div class="or-metric-figure"><span class="or-metric-value">11.2 GB</span><span class="or-metric-sub">of 16 GB · 70%</span></div>${sparkline(SERIES.mem, { min: 0, max: 100 })}<meter class="or-meter" value="0.7" aria-label="Memory 70%">70%</meter></div>
<div class="or-metric plain"><div class="or-metric-head">Storage</div><div class="or-metric-figure"><span class="or-metric-value">214 GB</span><span class="or-metric-sub">of 512 GB · 42%</span></div><div style="height: 34px; display: flex; flex-direction: column; justify-content: center; gap: 7px"><meter class="or-meter lg" value="0.42" aria-label="Storage 42%">42%</meter><span class="or-metric-span" style="margin: 0">+3.1 GB this week</span></div></div>
</div></div>

<h3 id="v2-charts">Line charts over time: <code>.or-chart-card</code></h3>
<p class="muted">A chart a person reads values from (<code>lineChart(chart)</code> from <code>line-chart.mjs</code>): both axes named, round
steps, a "·" where a day wasn't measured, a hollow point for the day still filling, and the same numbers under <i>Values</i>. A series
takes <code>--or-series-N</code>. This one is drawn on UTC days (<code>tzOffsetMin: 0</code>).</p>
<div class="or-app k-v2"><div class="or-charts"><section class="or-chart-card"><h3>Work finished</h3>${chartLegend(CHART.series)}${lineChart(CHART, { tzOffsetMin: 0 })}<p class="or-chart-how">Finished: closed with nothing more to do. Handed on: passed to another agent.</p>${chartValues(CHART, { tzOffsetMin: 0 })}</section></div></div>

<h3 id="v2-band">Notice band: <code>.or-notice.band</code></h3>
<p class="muted">A page's or a section's state with one action on the right. <code>.stale</code> is the greyed kind.</p>
<div class="or-app k-v2">
<div class="or-notice warn band" role="status"><p>You've been signed out of this Studio. Sign in to answer anything here.</p><a class="or-btn small primary" href="#v2-band">Sign in</a></div>
<div class="or-notice stale band" role="status"><p>studio-mac hasn't checked in since 09:12.</p><a class="or-btn small" href="#v2-band">How to reconnect</a></div>
</div>

<h3 id="v2-section">Collapsible section: <code>.or-disclosure.section</code></h3>
<p class="muted">A section head in mono capitals with its count in the words and the chevron, an optional note; the content isn't indented.</p>
<div class="or-app k-v2">
<details class="or-disclosure section" open><summary>Answered · 2 <span class="or-disclosure-note">for a day after they're done</span></summary>
<div class="or-table-wrap"><table class="or-table dense"><tbody>
<tr><td><button class="or-ref" type="button" data-copy="REF-0003" aria-label="Copy ref REF-0003">REF-0003 ${icon("copy", { size: 11 })}</button> <a class="or-row-link" href="#v2-section">Use the warmer colours on the welcome page?</a></td><td class="muted">You chose: warmer colours</td><td class="muted">6 h ago</td></tr>
<tr><td><button class="or-ref" type="button" data-copy="REF-0004" aria-label="Copy ref REF-0004">REF-0004 ${icon("copy", { size: 11 })}</button> <a class="or-row-link" href="#v2-section">Move the weekly summary to Monday mornings?</a></td><td class="muted">You chose: Mondays</td><td class="muted">9 h ago</td></tr>
</tbody></table></div></details>
<details class="or-disclosure section"><summary>History <span class="or-disclosure-note">answered more than a day ago</span></summary><p class="muted">Older answers.</p></details>
</div>

<h3 id="v2-split">List and detail: <code>.or-split</code></h3>
<p class="muted">A 330px list (<code>.or-split-list</code>; the current item on the selected surface with a 2px orange edge) and the detail pane
(<code>.or-split-detail</code>). On a phone it stacks: the list, or with <code>data-open</code>, the detail.</p>
<div class="or-app k-v2"><div class="or-split">
<nav class="or-split-list" aria-label="Decisions (sample)">
<a href="#v2-split" aria-current="page"><span class="or-split-title">Release notes: one page, plain words</span><span class="or-split-meta">Decided by Sam · Thu 26 Nov</span></a>
<a href="#v2-split"><span class="or-split-title">Roll the new flow out in three waves</span><span class="or-split-meta">Decided by Ana · Fri 27 Nov</span></a>
<a href="#v2-split"><span class="or-split-title">Checkout in two steps, details remembered</span><span class="or-split-meta">Decided by Sam · Mon 23 Nov</span></a>
</nav>
<article class="or-split-detail"><p style="margin: 0 0 10px"><span class="or-chip mono ok">Decided</span></p><h4 style="margin: 0; font-size: 22px; line-height: 28px; font-weight: 500">Release notes: one page, plain words</h4>
<p style="margin: 12px 0 0; color: var(--or-text-2)">Every release gets one page of notes in plain words; the details stay in the changelog. Most readers stop after the first screen.</p></article>
</div></div>

<h3 id="v2-avatar">Account button and count badge</h3>
<p class="muted"><code>.or-avatar</code>, the header's round 32px account button; <code>.or-badge</code>, the 16px amber count (the shell places it
on a tool-strip section).</p>
<div class="or-app k-v2 row"><button class="or-avatar" type="button" aria-label="Account (sample)">S</button><span class="or-badge">2</span><span class="or-badge">12</span></div>

<h2 id="v2-graph">The agents graph (1.9.0)</h2>
<p class="muted">ONE graph for every product: <code>.or-graph</code>, locations as groups and agents inside them, a network's
people around it. Inside a location the lines are solid (a lead to its rigs and pods, drawn by CSS); between locations they are dashed
orange (agents that work together), drawn by <code>graph.mjs</code> (<code>installGraph(root)</code>) from the canvas's
<code>data-graph-links</code>. It also wires the zoom: + and − step 10%, Fit shrinks the whole graph to the canvas. Without the script the
boxes, names and states are all there. A count or state with no data says <i>Not reported</i>.</p>
<div class="or-app k-v2"><div class="or-graph" style="max-height: 640px" data-graph-links='[["a:sample-lead","a:sample-chatgpt"],["a:sample-booking-lead","a:sample-hermes"]]'>
<div class="or-graph-stage">
<div class="or-graph-main">
<div class="or-graph-people" aria-label="People (sample)"><span class="or-graph-person"><span class="or-avatar" aria-hidden="true">A</span>Ada <small>Owner · 6 agents</small></span><span class="or-graph-person"><span class="or-avatar" aria-hidden="true">D</span>Dana <small>Member · 2 agents</small></span></div>
<section class="or-graph-loc" aria-label="Sample · OpenRig hosts" data-graph-node="loc:sample">
<header class="or-graph-loc-head"><span class="or-graph-icon">${i("hosts", 14)}</span><b>Sample</b><span class="or-graph-sub">· OpenRig hosts</span><span class="or-graph-meta">12 agents · 2 rigs</span></header>
<div class="or-graph-lead">${gAgent("sample-lead", "claude-code", "sample-lead", "working", "lead")}</div>
<div class="or-graph-rigs">
<div class="or-graph-rig selected" data-graph-node="rig:booking"><span class="or-graph-tag">Selected</span>
<div class="or-graph-rig-head"><span class="or-graph-icon">${i("rig", 14)}</span><b>booking</b><span class="or-graph-count">7</span><span class="or-dot waiting" title="Needs you"></span></div>
${gAgent("sample-booking-lead", "claude-code", "booking-lead", "working", "lead")}
<div class="or-graph-pod"><span class="or-graph-pod-label">web 4</span><div class="or-graph-agents">${gAgent("sample-web", "codex", "booking-web", "waiting", "needs")}${gAgent("sample-web-2", "codex", "booking-web-widgets", "working")}<button class="or-graph-more" type="button">+ 2 more</button></div></div>
<div class="or-graph-pod"><span class="or-graph-pod-label">api 2</span><div class="or-graph-agents">${gAgent("sample-api", "claude-code", "booking-api", "working")}${gAgent("sample-api-2", "pi", "booking-api-tests", "idle")}</div></div>
</div>
<div class="or-graph-rig" data-graph-node="rig:growth">
<div class="or-graph-rig-head"><span class="or-graph-icon">${i("rig", 14)}</span><b>growth</b><span class="or-graph-count">4</span><span class="or-dot working" title="Working"></span></div>
${gAgent("sample-growth-lead", "claude-code", "growth-lead", "working", "lead")}
<div class="or-graph-pod"><span class="or-graph-pod-label">content 3</span><div class="or-graph-agents">${gAgent("sample-writer", "claude-code", "growth-writer", "stuck")}<button class="or-graph-more" type="button">+ 2 more</button></div></div>
</div>
</div>
</section>
</div>
<div class="or-graph-side">
<section class="or-graph-loc" aria-label="Chat apps" data-graph-node="loc:chat">
<header class="or-graph-loc-head"><span class="or-graph-icon">${i("chat", 14)}</span><b>Chat apps</b><span class="or-graph-meta">2 agents</span></header>
<div class="or-graph-agents">${gAgent("sample-chatgpt", "chatgpt", "ada-chatgpt", "idle")}${gAgent("sample-gemini", "gemini", "dana-gemini", "offline")}</div>
</section>
<section class="or-graph-loc" aria-label="On the internet" data-graph-node="loc:internet">
<header class="or-graph-loc-head"><span class="or-graph-icon">${i("internet", 14)}</span><b>On the internet</b><span class="or-graph-meta">1 agent</span></header>
<div class="or-graph-agents">${gAgent("sample-hermes", "hermes", "hermes-scout", "working")}</div>
</section>
<section class="or-graph-loc" aria-label="box-a · Dana's computer" data-graph-node="loc:box-a">
<header class="or-graph-loc-head"><span class="or-graph-icon">${i("computer", 14)}</span><b>box-a</b><span class="or-graph-sub">· Dana's computer</span><span class="or-graph-meta"><span class="or-graph-none">Not reported</span></span></header>
<div class="or-graph-collapsed">1 rig, collapsed · <button type="button">Expand</button></div>
</section>
</div>
<svg class="or-graph-links" aria-hidden="true"></svg>
</div>
<div class="or-graph-foot">
<div class="or-graph-legend"><span><i class="solid"></i>lead to its rigs and pods</span><span><span class="or-dot working"></span><span class="or-dot waiting"></span><span class="or-dot stuck"></span><span class="or-dot idle"></span><span class="or-dot offline"></span>working · needs you · stuck · idle · offline</span>
<span><i class="dashed"></i>work together across locations</span><span>${gMark("claude-code")}${gMark("codex")}${gMark("pi")} Claude Code · Codex · Pi</span></div>
<div class="or-graph-zoom" role="group" aria-label="Zoom"><button type="button" data-graph-zoom="in" aria-label="Zoom in">${i("add", 14)}</button><button type="button" data-graph-zoom="out" aria-label="Zoom out">${i("less", 14)}</button><button type="button" data-graph-zoom="fit">Fit</button><output data-graph-zoom-label>100%</output></div>
</div>
</div></div>

<h3 id="v2-metric-unreported">A metric with no figure: <code>.or-metric.unreported</code></h3>
<p class="muted">When a live reading has no source yet: the label, then <i>Not reported</i>, no figure and no sparkline, never a made-up number.</p>
<div class="or-app k-v2"><div class="or-metrics" style="max-width: 420px">
<div class="or-metric unreported"><div class="or-metric-head">CPU<span class="or-metric-span">last 10 min</span></div><div class="or-metric-figure"><span class="or-metric-none">Not reported</span></div></div>
<div class="or-metric unreported"><div class="or-metric-head">Memory<span class="or-metric-span">last 10 min</span></div><div class="or-metric-figure"><span class="or-metric-none">Not reported</span></div></div>
</div></div>

<h3 id="v2-conversation">A conversation: <code>.or-thread</code>, <code>.or-msg</code>, <code>.or-day</code>, <code>.or-composer</code></h3>
<p class="muted">An agent's Conversation tab. The agent's message is its name and time over plain text; yours is a bubble on the right; a day's
line between days; the box and Send under the thread.</p>
<div class="or-app k-v2" style="max-width: 720px; box-shadow: var(--or-card-edge); border-radius: var(--or-radius-card)">
<div class="or-thread">
<p class="or-day" role="separator">Yesterday</p>
<div class="or-msg"><span class="or-msg-by"><b>lead</b> · 17:42</span><div class="or-msg-text">The release notes are drafted. Two links still point at the old docs; I'll fix them in the morning.</div></div>
<p class="or-day" role="separator">Today</p>
<div class="or-msg me"><div class="or-msg-text">Fixed yet?</div></div>
<div class="or-msg"><span class="or-msg-by"><b>lead</b> · 09:20</span><div class="or-msg-text">Both are fixed, and the notes are ready for your read.</div></div>
</div>
<form class="or-composer"><textarea class="or-input" rows="1" placeholder="Message lead…" aria-label="Message lead"></textarea><button class="or-btn primary small" type="button">Send</button></form>
</div>

<h3 id="v2-kv-lined">Lined facts: <code>.or-kv.lined</code></h3>
<p class="muted">An agent's About: each label and its value on one row, a rule under each.</p>
<div class="or-app k-v2" style="max-width: 480px">
<dl class="or-kv lined"><dt>Runs in</dt><dd>Example machine · OpenRig hosts</dd><dt>App</dt><dd>Claude Code</dd><dt>State</dt><dd><span class="or-status"><span class="or-dot idle"></span>Idle for 40 min</span></dd><dt>Connected</dt><dd>2 Dec</dd></dl>
</div>

<h3 id="v2-select">A select beside the search: <code>.or-select</code> in <code>.or-searchbar</code></h3>
<p class="muted">30px like the app's search, on the control ring with no fill; it goes to the row's end. <code>.lg</code> is 34px, beside a
<code>.or-search.lg</code>.</p>
<div class="or-app k-v2" style="max-width: 640px">
<div class="or-searchbar"><label class="or-search">${i("search")}<input type="search" placeholder="Search what it knows" aria-label="Search what it knows"></label>
<select class="or-select" aria-label="Order"><option>Newest first</option><option>Oldest first</option><option>A to Z</option></select></div>
</div>

<h3 id="v2-link-chips">Chips that are links: <code>a.or-chip</code></h3>
<p class="muted">A person's locations and agents on People: each chip opens its place, its icon or the app's mark first.</p>
<div class="or-app k-v2"><div class="or-chip-row">
<a class="or-chip" href="#v2-link-chips">${i("hosts", 14)}Example machine</a><a class="or-chip" href="#v2-link-chips">${i("computer", 14)}box-a</a><a class="or-chip" href="#v2-link-chips">${i("chat", 14)}Chat apps</a>
<a class="or-chip" href="#v2-link-chips">${i("agents", 14)}example-lead</a><a class="or-chip" href="#v2-link-chips">${i("document", 14)}NOTES.md</a>
</div></div>

<h3 id="v2-acts">Actions in words: <code>.or-act</code> in <code>.or-acts</code></h3>
<p class="muted">A detail's own actions, standing on their own (no underline); <code>.main</code> is the one that leads.</p>
<div class="or-app k-v2"><div class="or-acts"><button class="or-act main" type="button">Change this decision</button><button class="or-act" type="button">Retire it</button><button class="or-act" type="button">Ask lead</button><button class="or-act danger" type="button">Remove</button><button class="or-act" type="button" disabled>Answered</button></div></div>

<h3 id="v2-held">New items held back: <code>.or-held</code> in <code>.or-heldbar</code></h3>
<p class="muted">Needs you: the list doesn't move while you read; new items wait behind this until it's pressed.</p>
<div class="or-app k-v2" style="max-width: 560px; padding-top: 12px"><div class="or-heldbar"><button class="or-held" type="button">3 new · Show</button></div></div>

<h3 id="v2-done-row">A done row: <code>.or-done-row</code></h3>
<p class="muted">Needs you's Answered: one line each, a check, the ref, the title, who chose what, and when.</p>
<div class="or-app k-v2" style="max-width: 720px"><ul style="list-style: none; margin: 0; padding: 0">
<li class="or-done-row">${i("check", 14)}<button class="or-ref" type="button" data-copy="REF-0003" aria-label="Copy ref REF-0003">REF-0003 ${icon("copy", { size: 11 })}</button><a class="or-done-title" href="#v2-done-row">Use the warmer colours on the welcome page?</a><span class="or-done-who">You chose: warmer colours</span><span class="or-done-when">6 h ago</span></li>
<li class="or-done-row">${i("check", 14)}<button class="or-ref" type="button" data-copy="REF-0004" aria-label="Copy ref REF-0004">REF-0004 ${icon("copy", { size: 11 })}</button><a class="or-done-title" href="#v2-done-row">Move the weekly summary to Monday mornings?</a><span class="or-done-who">You chose: Mondays</span><span class="or-done-when">9 h ago</span></li>
</ul></div>

<h3 id="v2-more">Show more: <code>.or-more</code></h3>
<div class="or-app k-v2" style="max-width: 560px"><button class="or-more" type="button">Show 12 more</button></div>

<h3 id="v2-chip-zero">A chip with nothing behind it: <code>.or-chip.zero</code></h3>
<div class="or-app k-v2"><div class="or-chip-row" role="group" aria-label="Filter (sample)"><button class="or-chip" type="button" aria-pressed="true">All <span class="or-chip-count">14</span></button><button class="or-chip" type="button">Decisions <span class="or-chip-count">9</span></button><button class="or-chip zero" type="button">Sign-ins <span class="or-chip-count">0</span></button></div></div>

<h3 id="v2-steps">Steps: <code>.or-steps</code></h3>
<p class="muted">The one step bar (the agent card's too): the ones done in the second ink; <code>.warn</code> and <code>.bad</code> tint them. The words are its label. It fills its container; this one is 260px.</p>
<div class="or-app k-v2" style="display: grid; gap: 10px; max-width: 260px">
<span class="or-steps" role="img" aria-label="Step 3 of 5"><i class="on"></i><i class="on"></i><i class="on"></i><i></i><i></i></span>
<span class="or-steps warn" role="img" aria-label="Step 2 of 4, waiting"><i class="on"></i><i class="on"></i><i></i><i></i></span>
<span class="or-steps bad" role="img" aria-label="Step 4 of 6, stuck"><i class="on"></i><i class="on"></i><i class="on"></i><i class="on"></i><i></i><i></i></span></div>

<h3 id="v2-tree-fold">A tree group that folds: <code>.or-tree-fold</code></h3>
<p class="muted">A <code>&lt;details&gt;</code> whose summary is a tree row: 'All agents', Work's Closed and Retired. No script. The search icon's sibling for refs is <code>hash</code>.</p>
<div class="or-app k-v2" style="max-width: 256px"><nav class="or-tree" aria-label="Work (sample)">
<div class="or-tree-row" data-level="0"><span class="or-tree-spacer"></span><a class="or-tree-item" href="#v2-tree-fold"><span class="or-tree-icon">${i("hash", 14)}</span><span class="or-tree-label">Go to a ref</span></a></div>
<details class="or-tree-fold" open><summary class="or-tree-row" data-level="0"><span class="or-tree-label">Open</span><span class="or-tree-count">7</span></summary>
<div class="or-tree-row" data-level="1"><span class="or-tree-spacer"></span><a class="or-tree-item" href="#v2-tree-fold"><span class="or-tree-label">Welcome page</span><span class="or-tree-count">3</span></a></div></details>
<details class="or-tree-fold"><summary class="or-tree-row" data-level="0"><span class="or-tree-label">Closed</span><span class="or-tree-count">12</span></summary>
<div class="or-tree-row" data-level="1"><span class="or-tree-spacer"></span><a class="or-tree-item" href="#v2-tree-fold"><span class="or-tree-label">Docs launch</span></a></div></details>
</nav></div>

<h3 id="v2-link-card">A card that is a link: <code>.or-card.link</code></h3>
<p class="muted">Apps: the whole card opens the app; a picture band on top, then its name, words and foot.</p>
<div class="or-app k-v2" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; max-width: 720px">
<article class="or-card link"><div class="or-card-thumb">${i("app-projects", 28)}</div><div class="or-card-body"><a class="or-card-link" href="#v2-link-card"><b class="or-cover-text">Projects</b></a>
<p class="muted" style="margin: 0">Every project's missions and slices.</p><span class="muted" style="margin-top: auto; font-size: var(--or-meta-size)">kept by lead</span></div></article>
<article class="or-card link"><div class="or-card-thumb">${i("app-build", 28)}</div><div class="or-card-body"><a class="or-card-link" href="#v2-link-card"><b class="or-cover-text">Build</b></a>
<p class="muted" style="margin: 0">What's building and what broke.</p><span class="muted" style="margin-top: auto; font-size: var(--or-meta-size)">kept by example-lead</span></div></article></div>

<h3 id="v2-pressed">A pressed button: <code>.or-btn[aria-pressed="true"]</code>, and the search key</h3>
<p class="muted">An app's own buttons in its header. And on this page, <kbd class="or-key">/</kbd> moves to the first search that shows the key hint (<code>search-key.mjs</code>).</p>
<div class="or-app k-v2" style="display: flex; gap: 8px; flex-wrap: wrap"><button class="or-btn small" type="button" aria-pressed="true">Preview</button><button class="or-btn small" type="button" aria-pressed="false">Code</button></div>

<h3 id="v2-signins">A state in its colour, a 36px mark, numbered steps: <code>.or-status.ok</code>, <code>.or-logo.md</code>, <code>.or-flow</code></h3>
<p class="muted">Sign-ins: a service's card with its state at the right, and the steps of its sign-in. The numbered steps are a flow, not the <code>.or-steps</code> progress bar.</p>
<div class="or-app k-v2" style="display: grid; gap: 12px; max-width: 560px">
<div class="or-card" style="display: flex; gap: 14px; align-items: flex-start"><span class="or-logo md" aria-hidden="true">${logoParts("claude-code", { brand: true }).html}</span><div style="flex: 1; min-width: 0"><b>Claude</b><p class="muted" style="margin: 4px 0 0">The account your agents use.</p></div><span class="or-status ok"><span class="or-dot"></span>Signed in</span></div>
<div style="display: flex; gap: 16px; flex-wrap: wrap"><span class="or-status wait"><span class="or-dot"></span>Waiting for the code</span><span class="or-status bad"><span class="or-dot"></span>Sign-in failed</span><span class="or-status off"><span class="or-dot"></span>Signed out</span></div>
<ol class="or-flow" role="list"><li><span>Open <a class="or-link" href="#v2-signins">the sign-in page</a>.</span></li><li><span>Type this code: <code>ABCD-1234</code></span></li><li><span>Come back here; it checks by itself.</span></li></ol>
</div>`;
}
// The graph's samples: an agent chip (its app's mark, the name, its state's dot), and a mark alone for the legend.
const gMark = (app) => `<span class="or-graph-mark" aria-hidden="true" style="display: inline-flex; width: 12px; height: 12px">${logoParts(app, { brand: true }).html}</span>`;
const STATE = { working: "Working", waiting: "Needs you", stuck: "Stuck", idle: "Idle", offline: "Offline" };
function gAgent(id, app, name, state, extra = "") {
  return `<button class="or-graph-agent${extra ? ` ${extra}` : ""}" type="button" data-graph-node="a:${id}">${gMark(app)}<span class="or-graph-name">${name}</span><span class="or-dot ${state}" title="${STATE[state]}"></span></button>`;
}
