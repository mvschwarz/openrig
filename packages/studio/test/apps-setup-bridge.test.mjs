// The new Studio's Apps place answers a framed classic app (Set up) the way the classic shell did: open-surface opens another listed app,
// and the classic operator panel opens the lead's conversation (both were once missing).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { surfaceTarget, operatorPanel } from "../web/places/apps/index.mjs";

test("open-surface: a listed app opens here; an unlisted one is said, never guessed; anything else is ignored", () => {
  const apps = [{ id: "setup" }, { id: "sign-in" }, { id: "connections" }];
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "sign-in" }), { app: "sign-in" });
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "connections" }), { app: "connections" });
  assert.deepEqual(surfaceTarget(apps, { t: "open-surface", id: "steering" }), { missing: "steering" });
  for (const d of [null, "open-surface", { t: "header", title: "SET UP" }, { t: "open-surfaces", id: "setup" }]) assert.equal(surfaceTarget(apps, d), null);
});

test("Set up's own use of the panel works: it awaits the property (a promise), then openOn", async () => {
  const went = []; const ctx = { lead: "lead@team", go: (u) => went.push(u), href: (r) => `/agents/${r.agent}` };
  const top = { __collabShellPanel: Promise.resolve(operatorPanel(ctx)) };
  const shellPanel = () => top.__collabShellPanel;               // Set up's setup.html:112, verbatim in shape
  const panel = shellPanel() ? await shellPanel() : null;         // setup.html:132
  assert.equal(typeof panel.openOn, "function"); assert.equal(await panel.openOn("agent-aaa"), true); assert.deepEqual(went, ["/agents/lead@team"]);
});

test("the classic operator panel opens this Studio's lead conversation, with no introduction to request", async () => {
  const went = []; const ctx = { lead: "lead@team", go: (u) => went.push(u), href: (r) => `/agents/${r.agent}` };
  const p = operatorPanel(ctx);
  await p.ready;
  assert.deepEqual(p.roster(), { defaults: { "*": "lead@team" } });
  assert.equal(p.begin, undefined, "Set up then asks the person to say hello themselves");
  assert.equal(await p.openOn("agent-aaa"), true); assert.deepEqual(went, ["/agents/lead@team"]);
  assert.equal(await operatorPanel({ ...ctx, lead: null }).openOn("x"), false, "no lead: Set up says to open it from the menu");
});

test("the bridge listens only to this place's own frame and origin, and clears itself when the app is left", () => {
  const src = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.match(src, /e\.source !== frame\.contentWindow \|\| e\.origin !== location\.origin/);
  assert.match(src, /if \(frame && !a\.own\)/, "never for the project app on its own origin");
  assert.match(src, /removeEventListener\("message", onMsg\); if \(window\.__collabShellPanel === panel\) delete window\.__collabShellPanel/);
  // Set up awaits the property itself (const panel = shellPanel() ? await shellPanel() : null), so it must be the
  // panel's promise, not a function returning one.
  assert.match(src, /const panel = Promise\.resolve\(operatorPanel\(ctx\)\);/);
  assert.doesNotMatch(src, /const panel = \(\) =>/);
});
