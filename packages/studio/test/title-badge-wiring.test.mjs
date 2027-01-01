// The shell's wiring of the title sync (web/shell/title.mjs): one badge read shared with the strip, woken by the live stream's
// queue events and the person's return — never a timer of its own (the wiring the browser harness runs for real in title-badge.html).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");

test("the shell wires the title sync to the one badge read and the person's triggers", () => {
  const app = src("../web/shell/app.mjs");
  assert.match(app, /const title = titleSync\(\{/, "the sync is made once, at the shell's boot");
  assert.match(app, /live: liveClient\(globalThis\)/, "woken by the page's one Live stream, shared with the places");
  assert.match(app, /title\.apply\(S\.badges\.needs\)/, "every strip draw syncs the title and the icon from the same value");
  assert.match(app, /title\.markRead\(\);/, "the shared flight's completion counts toward the visibility floor (markRead lives in the helper now)");
  assert.match(app, /data-icon-badge/, "the account menu's switch is handled");
  assert.doesNotMatch(app, /setInterval/, "no new timer in the shell for this");
});

test("the title module: one read per burst, the floor kept, the return the only other trigger", () => {
  const title = src("../web/shell/title.mjs");
  assert.match(title, /if \(pending\) return/, "a pending read absorbs a burst of events");
  assert.match(title, /Math\.max\(ms, minMs - \(Date\.now\(\) - lastRead\)\)/, "the read waits at least the floor after the last one");
  assert.match(title, /visibilitychange/, "the person's return to the tab is the other trigger");
  assert.doesNotMatch(title, /setInterval/, "no polling: only the stream's events and the person's return");
});

test("the icon switch exists only where the browser supports the badge, and a refusal says why", () => {
  const frame = src("../web/shell/frame.mjs");
  assert.match(frame, /iconBadge\?\.supported/, "the switch is gated on the browser's support");
  assert.match(frame, /data-icon-badge/, "the switch itself");
  assert.match(frame, /iconBadge\.why/, "the refused-permission note under it");
});

test("the title read follows the shown places, never the boot's whole roster", () => {
  const app = src("../web/shell/app.mjs");
  assert.match(app, /const p = shownPlaces\(\)\.find\(\(x\) => x\.id === "needs"\)/, "the read closure reads only the places the person can see");
  assert.doesNotMatch(app, /PLACES\.find\(\(x\) => x\.id === "needs"\)/, "never the whole roster: a machine page reads no Needs count");
  assert.match(app, /if \(viewerAt !== at\) return undefined;/, "a badge read the previous viewer started commits nothing");
});

test("both viewer-change paths reset the title and bump the read's view", () => {
  const app = src("../web/shell/app.mjs");
  assert.ok((app.match(/title\.reset\(\)/g) ?? []).length >= 2, "the person-pick path resets the title like the event path does");
  assert.ok((app.match(/viewerAt\+\+/g) ?? []).length === 2, "both viewer-change paths bump the read's view");
});

test("the account menu's switch is reachable by the keyboard like any menu item", () => {
  const frame = src("../web/shell/frame.mjs");
  const menu = src("../web/kit/menu.mjs");
  assert.match(frame, /<input type="checkbox" role="menuitemcheckbox" data-icon-badge/, "the switch carries the checkbox menu-item role");
  assert.match(menu, /export const MENU_ITEM = '\[role="menuitem"\], \[role="menuitemcheckbox"\], \[role="menuitemradio"\]';/, "the menu's keyboard walk includes checkbox items");
  assert.match(menu, /closest\?\.\(nav \? "a\[href\], button" : MENU_ITEM\)\) close\(false\)/, "choosing a checkbox still keeps the menu open");
});

test("the icon switch is named for the typeahead and updated in place after a choice", () => {
  const frame = src("../web/shell/frame.mjs");
  const app = src("../web/shell/app.mjs");
  const menu = src("../web/kit/menu.mjs");
  assert.match(frame, /data-icon-badge aria-label=/, "the switch input carries its visible words as aria-label");
  assert.match(frame, /data-icon-badge-note/, "the refusal note is findable in place, not only at draw time");
  assert.match(app, /function refreshIconBadgeSwitch\(\)/, "a choice updates the switch where it stands");
  assert.match(app, /S\.iconBadgeWhy = r\.ok \? "" : \(r\.why \?\? ""\); refreshIconBadgeSwitch\(\)/, "the switch's own handler refreshes it in place");
  assert.doesNotMatch(app, /\(r\.why \?\? ""\); drawHeader\(\); \}\)/, "never a full header redraw off the switch's choice - it would close the open menu");
  assert.match(menu, /aria-label/, "the kit's itemName reads an item's aria-label first");
});

test("the title's badge read is forced-fresh through the shared cache", () => {
  const app = src("../web/shell/app.mjs");
  assert.match(app, /p\.badge\(ctxFor\(p, cache\.reader\(\{ fresh: true \}\)\)/, "the title read bypasses hits but lands its answer in the cache via keep");
  assert.doesNotMatch(app, /ctxFor\(p, api\), new AbortController/, "never a bare host read either: the fresh answer must reach the cache the gated loop reads");
  assert.match(app, /this publisher is the revalidator/, "the WHY is said where the read is made");
});

test("the shell's Needs badge has one coalescing reader: the title's refresh and the 30 s loop share one flight", () => {
  const app = src("../web/shell/app.mjs");
  const title = src("../web/shell/title.mjs");
  assert.match(app, /const needsBadge = \(\) => \{/, "the single shared Needs-badge reader exists");
  assert.match(app, /if \(needsFlight\) return needsFlight;/, "an in-flight read is joined, never raced");
  assert.match(app, /cache\.reader\(\{ fresh: true \}\)/, "the shared flight is always the forced-fresh reader - a cached hit can never supersede it");
  assert.match(app, /new AbortController\(\)\.signal/, "the flight's signal is its own, never a render's");
  assert.match(app, /read: needsBadge,/, "the title's read is the shared flight");
  assert.match(app, /void needsBadge\(\)\.catch/, "the 30 s loop's needs entry joins the same flight");
  assert.match(app, /if \(signal\.aborted \|\| viewerAt !== at\) return;/, "the loop's other badge completions discard after a render abort or a viewer change");
  assert.match(app, /badge: \(n\) => \{ if \(viewerAt !== at\) return;/, "the mounted view's badge write (ctxFor's callback) carries the same viewer guard");
  assert.doesNotMatch(app, /badgeSeq/, "the two-reader sequence counter is gone - one reader, no race");
  assert.match(title, /let readSeq = 0;/, "the title's own refreshes still sequence their reads");
  assert.match(title, /if \(mySeq === readSeq\) apply\(v\);/, "a refresh older than a started-later one publishes nothing");
});
