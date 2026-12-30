// An app's mark in Studio's Apps rail: app.json may declare "icon" (a name in the UI kit's icon registry), drawn as <or-icon>; an app
// that declares only the older Unicode "glyph" keeps it, and one with neither shows its name alone, as before. Invented records.
import test from "node:test";
import assert from "node:assert/strict";
import { registeredApps, appMark as hostMark } from "../server/host.mjs";

const files = {
  "/s/studio.json": JSON.stringify({ apps: ["runner", "notes", "plain", "odd"] }),
  "/s/extensions/apps/runner/app.json": JSON.stringify({ name: "Runner", category: "tools", surface: { path: "/surfaces/runner.html", glyph: "⬡", icon: "play" } }),
  "/s/extensions/apps/notes/app.json": JSON.stringify({ name: "Notes", category: "tools", surface: { path: "/surfaces/notes.html", glyph: "▤" } }),
  "/s/extensions/apps/plain/app.json": JSON.stringify({ name: "Plain", category: "tools", surface: { path: "/surfaces/plain.html" } }),
  "/s/extensions/apps/odd/app.json": JSON.stringify({ name: "Odd", category: "tools", icon: "no-such-icon", surface: { glyph: "<script>" } }),
};
const read = (f) => { if (!(f in files)) { const e = new Error("no"); e.code = "ENOENT"; throw e; } return files[f]; };

test("the host passes a declared icon and a short glyph through, and nothing malformed", () => {
  const got = Object.fromEntries(registeredApps({ studioDir: "/s" }, read).map((a) => [a.id, { icon: a.icon, glyph: a.glyph }]));
  assert.deepEqual(got.runner, { icon: "play", glyph: "⬡" });
  assert.deepEqual(got.notes, { icon: undefined, glyph: "▤" });
  assert.deepEqual(got.plain, { icon: undefined, glyph: undefined }, "neither: the app's record is as it was");
  assert.deepEqual(got.odd, { icon: "no-such-icon", glyph: undefined }, "a well-formed name passes (the page checks the registry); markup never does");
  assert.deepEqual(hostMark({ icon: "Not A Name", surface: { glyph: "abc" } }), {}, "a malformed name or a long string is dropped");
  assert.deepEqual(hostMark(null), {});
});

// The Apps place draws through the template layer, so this check runs in a browser: test/browser/apps.html (harness.run()).
