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

test("where Herdr opens: the host's app flag rides with desktop or forwarded; a failed read isn't kept", async () => {
  const ctx = (h, place = null) => ({ api: async (p) => (p === "/api/studio/terminal/herdr" ? h : place) });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "desktop", app: true })), { at: "desktop", app: true });
  assert.deepEqual(await herdrWhere(ctx({ herdr: null, app: true })), { at: null, app: true });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded" }, { team: "/team/" })), { at: "forwarded", app: false });
  assert.deepEqual(await herdrWhere(ctx({ herdr: "forwarded" }, { team: null })), { at: null, app: false });
  assert.deepEqual(await herdrWhere(ctx(null)), { at: null, app: false });
});
