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
  assert.match(app, /if \(p\.id === "needs"\) title\.markRead\(\)/, "the strip's own Needs read counts toward the visibility floor");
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

test("the account menu's switches are reachable by the keyboard like any menu item", () => {
  const frame = src("../web/shell/frame.mjs");
  const menu = src("../web/kit/menu.mjs");
  assert.match(frame, /<input type="checkbox" role="menuitemcheckbox" data-icon-badge/, "the icon switch carries the checkbox menu-item role");
  assert.match(frame, /<input type="checkbox" role="menuitemcheckbox" data-needs-alerts/, "the alerts switch carries it too");
  assert.match(menu, /querySelectorAll\('\[role="menuitem"\], \[role="menuitemcheckbox"\]'\)/, "the menu's keyboard walk includes checkbox items");
  assert.match(menu, /: '\[role="menuitem"\]'\)\) close\(false\)/, "choosing a checkbox still keeps the menu open");
});
