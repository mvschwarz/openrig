// "Open all terminals" with the Herdr app on this Studio: the link opens the app here, on the rig (and the agent), and the Apps place
// passes that address into the app's frame. Copyright 2026 mvschwarz. Licensed under the Apache License, Version 2.0.
import test from "node:test";
import assert from "node:assert/strict";
import { herdrAppHref, herdrWhere } from "../web/places/agents/agent-page.mjs";
import { frameAt } from "../web/places/apps/index.mjs";

test("the Herdr app's address for a rig, and for an agent in it: Studio's own page, its parts encoded", () => {
  assert.equal(herdrAppHref("team"), "/apps/herdr#rig=team");
  assert.equal(herdrAppHref("team", "team-lead@team"), "/apps/herdr#rig=team&seat=team-lead%40team");
  assert.equal(herdrAppHref(""), "/apps/herdr#");
});

test("an app framed by this Studio's own path gets the page's #…; an app on its own origin, or a page with none, keeps its own address", () => {
  assert.equal(frameAt("/surfaces/herdr.html", "#rig=team&seat=team-lead%40team"), "/surfaces/herdr.html#rig=team&seat=team-lead%40team");
  assert.equal(frameAt("/surfaces/herdr.html#old", "#rig=team"), "/surfaces/herdr.html#rig=team", "the page's address replaces the frame's own");
  assert.equal(frameAt("/surfaces/herdr.html", ""), "/surfaces/herdr.html");
  assert.equal(frameAt("/surfaces/herdr.html", "#"), "/surfaces/herdr.html");
  assert.equal(frameAt("https://app.example.com/", "#rig=team"), "https://app.example.com/", "never to another origin");
});

test("where Herdr opens: show only when the real Herdr runs here, its app is here, and it opens from this browser; a failed read isn't kept", async () => {
  const ctx = (h, place = null) => ({ api: async (p) => (p === "/api/studio/terminal/herdr" ? h : place) });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: true, installed: true, running: true })), { at: "desktop", app: true, show: true });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, installed: true, running: true }, { team: "/team/" })), { at: "forwarded", app: true, show: true });
  // Either alone shows nothing; installed but not running counts as not there; and it never goes to Studio's app.
  assert.deepEqual(await herdrWhere(ctx({ herdr: null, app: true, installed: true, running: false })), { at: null, app: true, show: false });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: false, installed: true, running: true })), { at: "desktop", app: false, show: false });
  assert.deepEqual(await herdrWhere(ctx({ herdr: null, app: true, installed: true, running: true })), { at: null, app: true, show: false }, "a phone or another browser: not here");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, running: true }, { team: null })), { at: null, app: true, show: false }, "a local Studio that only looks forwarded");
  // Running is what decides: installed but stopped (or a silent Herdr, installed unknown) shows nothing, here or through /team/.
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: true, installed: true, running: false })), { at: "desktop", app: true, show: false }, "desktop, Herdr stopped");
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded", app: true, installed: null, running: false }, { team: "/team/" })), { at: "forwarded", app: true, show: false }, "forwarded, Herdr not running");
  assert.deepEqual(await herdrWhere(ctx(null)), { at: null, app: false, show: false });
});

test("an agent's Open in Herdr opens its rig, never every rig on the machine", async () => {
  const { herdrOpenBody, HERDR_LABEL } = await import("../web/places/agents/index.mjs");
  assert.deepEqual(herdrOpenBody({ id: "lead@team", about: { rigName: "team" } }), { rig: "team", seat: "lead@team" }, "its rig, landing on its own pane");
  assert.deepEqual(herdrOpenBody({ id: "lead@team", rig: "team" }), { rig: "team", seat: "lead@team" });
  assert.equal(herdrOpenBody({ id: "lead@team" }), null, "no rig: no body (an empty one would open every rig), so no button");
  assert.equal(HERDR_LABEL, "Open in Herdr");
});
