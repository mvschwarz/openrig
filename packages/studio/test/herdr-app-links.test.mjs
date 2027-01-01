// Where Open in Herdr shows on this Studio (herdrWhere), and the Apps place passing the page's address into an app's frame. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { herdrWhere } from "../web/places/agents/agent-page.mjs";
import { frameAt } from "../web/places/apps/index.mjs";

test("an app framed by this Studio's own path gets the page's #…; an app on its own origin, or a page with none, keeps its own address", () => {
  assert.equal(frameAt("/surfaces/herdr.html", "#rig=team&seat=team-lead%40team"), "/surfaces/herdr.html#rig=team&seat=team-lead%40team");
  assert.equal(frameAt("/surfaces/herdr.html#old", "#rig=team"), "/surfaces/herdr.html#rig=team", "the page's address replaces the frame's own");
  assert.equal(frameAt("/surfaces/herdr.html", ""), "/surfaces/herdr.html");
  assert.equal(frameAt("/surfaces/herdr.html", "#"), "/surfaces/herdr.html");
  assert.equal(frameAt("https://app.example.com/", "#rig=team"), "https://app.example.com/", "never to another origin");
});

test("where Herdr opens: show only when the real Herdr runs here and it opens from this browser (no Studio Herdr app needed); a failed read isn't kept", async () => {
  const ctx = (h, place = null) => ({ api: async (p) => (p === "/api/studio/terminal/herdr" ? h : place) });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: true, installed: true, running: true })), { at: "desktop", app: true, show: true, inStudio: false });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, installed: true, running: true }, { team: "/team/" })), { at: "forwarded", app: true, show: true, inStudio: false });
  // Either alone shows nothing; installed but not running counts as not there; and it never goes to Studio's app.
  assert.deepEqual(await herdrWhere(ctx({ herdr: null, app: true, installed: true, running: false })), { at: null, app: true, show: false, inStudio: false });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: false, installed: true, running: true })), { at: "desktop", app: false, show: true, inStudio: false }, "no Studio Herdr app (current Apps ship none): still shown");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", installed: true, running: true })), { at: "desktop", app: false, show: true, inStudio: false }, "the app not listed at all");
  assert.deepEqual(await herdrWhere(ctx({ herdr: null, app: true, installed: true, running: true })), { at: null, app: true, show: false, inStudio: false }, "a phone or another browser: not here");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, running: true }, { team: null })), { at: null, app: true, show: false, inStudio: false }, "a local Studio that only looks forwarded");
  // Running is what decides: installed but stopped (or a silent Herdr, installed unknown) shows nothing, here or through /team/.
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: true, installed: true, running: false })), { at: "desktop", app: true, show: false, inStudio: false }, "desktop, Herdr stopped");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, installed: null, running: false }, { team: "/team/" })), { at: "forwarded", app: true, show: false, inStudio: false }, "forwarded, Herdr not running");
  assert.deepEqual(await herdrWhere(ctx(null)), { at: null, app: false, show: false, inStudio: false });
});

test("an agent's Open in Herdr asks for that agent (its rig and seat), never every rig on the machine", async () => {
  const { herdrOpenBody, HERDR_LABEL, HERDR_RIG_LABEL, HERDR_RIG_ARIA } = await import("../web/places/agents/index.mjs");
  assert.deepEqual(herdrOpenBody({ id: "lead@team", about: { rigName: "team" } }), { rig: "team", seat: "lead@team" }, "its rig and its own seat");
  assert.deepEqual(herdrOpenBody({ id: "lead@team", rig: "team" }), { rig: "team", seat: "lead@team" });
  assert.equal(herdrOpenBody({ id: "lead@team" }), null, "no rig: no body (an empty one would open every rig), so no menu item");
  assert.equal(herdrOpenBody({ about: { rigName: "team" } }), null, "no seat: never the whole rig from an agent");
  assert.equal(HERDR_LABEL, "Open in Herdr", "a machine's Location: every rig there");
  assert.equal(HERDR_RIG_LABEL, "Open the rig in Herdr");
  assert.equal(HERDR_RIG_ARIA("team"), "Open team in Herdr");
});

test("an agent's Open in menu: its words, and one line for what its Herdr open did", async () => {
  const { OWORDS, openInSaid } = await import("../web/places/agents/agent-page.mjs");
  assert.equal(OWORDS.label, "Open in");
  assert.equal(OWORDS.aria("Lead"), "Open Lead in\u2026");
  assert.deepEqual([OWORDS.terminal, OWORDS.terminalHint], ["Terminal", "Here, in Studio"]);
  assert.deepEqual([OWORDS.herdr("Sam's Mac mini"), OWORDS.herdrHint("Lead")], ["Herdr on Sam's Mac mini", "Your Herdr app, with Lead in its own space"]);
  const HW = { down: (w) => `down on ${w}`, failed: (why) => `failed: ${why}` };
  assert.equal(openInSaid({ ok: true, opened: 1, absent: 0, focused: true }, "Lead", "the Mac", HW), "Lead was already open in Herdr on the Mac. It's in front now.");
  assert.equal(openInSaid({ ok: true, opened: 1, absent: 0, focused: false }, "Lead", "the Mac", HW), "Opened Lead in Herdr on the Mac, in its own space.");
  assert.equal(openInSaid({ ok: true, opened: 0, absent: 1 }, "Lead", "the Mac", HW), "Lead isn't running, so Herdr has nothing to show. Start it, then open it again.");
  assert.equal(openInSaid({ ok: false, kind: "herdr_down" }, "Lead", "the Mac", HW), "down on the Mac");
  assert.equal(openInSaid(null, "Lead", "the Mac", HW), "failed: undefined");
});

// Herdr in Studio: the Terminal app's Herdr (Herdr's shared session through /team/), for anyone admitted where this Studio carries it.
test("Herdr in Studio: offered where the host carries /team/ to the Terminal app and this place serves it; a link to the app that opens that agent or rig", async () => {
  const { herdrStudioHref, openInTpl, OWORDS } = await import("../web/places/agents/agent-page.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const ctx = (h, place = null) => ({ api: async (p) => (p === "/api/studio/terminal/herdr" ? h : place) });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", team: true, running: false }, { team: "/team/" })), { at: "forwarded", app: false, show: false, inStudio: true }, "Herdr not running yet: the app's attach starts it");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", team: true, running: true }, { team: "/team/" })), { at: "desktop", app: false, show: true, inStudio: true }, "on this computer: both");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", team: true, running: true }, { team: null })), { at: null, app: false, show: false, inStudio: false }, "the place serves no /team/");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", team: true, startable: true, running: false }, { team: null })), { at: null, app: false, show: false, inStudio: true }, "Herdr installed, not running: offered, and the ask starts it");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", running: true }, { team: "/team/" })), { at: "forwarded", app: false, show: true, inStudio: false }, "the host doesn't offer it (the Terminal app turned off)");
  assert.equal(herdrStudioHref({ rig: "team", seat: "lead@team" }), "/apps/terminal#herdr&rig=team&seat=lead%40team");
  assert.equal(herdrStudioHref({ rig: "research" }), "/apps/terminal#herdr&rig=research");
  assert.deepEqual([OWORDS.herdrStudio, OWORDS.herdrStudioHint("Lead")], ["Herdr in Studio", "Herdr here, in the Terminal app, with Lead in its own space"]);
  const c = { href: () => "/agents?agent=lead%40team&tab=term" };
  const a = { id: "lead@team", name: "Lead" };
  const both = toHtml(openInTpl(a, c, { where: "the Mac", go: () => {}, desktop: true, studio: herdrStudioHref({ rig: "team", seat: "lead@team" }) }));
  assert.match(both, /data-open-herdr[ >]/); assert.match(both, /href="\/apps\/terminal#herdr&amp;rig=team&amp;seat=lead%40team"[^>]*data-open-herdr-studio|data-open-herdr-studio[^>]*href="\/apps\/terminal#herdr&amp;rig=team&amp;seat=lead%40team"/);
  const studioOnly = toHtml(openInTpl(a, c, { where: "the Mac", go: () => {}, desktop: false, studio: "/apps/terminal#herdr&rig=team&seat=lead%40team" }));
  assert.doesNotMatch(studioOnly, /data-open-herdr[ >]/, "another computer: no Herdr on <computer>"); assert.match(studioOnly, /Herdr in Studio/);
  const desktopOnly = toHtml(openInTpl(a, c, { where: "the Mac", go: () => {} }));
  assert.match(desktopOnly, /Herdr on the Mac/); assert.doesNotMatch(desktopOnly, /Herdr in Studio/, "as before, where the Studio carries no /team/");
});

test("a rig's section links to Herdr in Studio where this Studio carries it, unless Herdr opens on this desktop", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(rig && studio && at !== "desktop"\) return html`<a class="or-btn small v2a-desk-only" href=\$\{herdrStudioHref\(\{ rig \}\)\}/);
  assert.match(src, /herdr\.at = w\.show \? w\.at : null; herdr\.studio = w\.inStudio === true;/);
  const { HERDR_STUDIO_TIP } = await import("../web/places/agents/index.mjs");
  assert.equal(HERDR_STUDIO_TIP("research"), "research's agents in Herdr, here in the Terminal app, in their own space");
});
