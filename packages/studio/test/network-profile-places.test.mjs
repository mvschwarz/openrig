// A network-only Studio (the network's profile of this same UI) hides the places that need a machine of its own: its host answers files,
// apps and signins false, and each of those places' own shown() leaves it out. Settings stays shown: a person manages the network there.
// Core's own host leaves those keys absent, so a machine's Studio shows every place as before. Where '/' lands still makes sense in both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PLACES, shownPlacesFor, landingFor } from "../web/shell/registry.mjs";

const ids = (info) => shownPlacesFor(info).map((p) => p.id).sort();
const NETWORK = { files: false, apps: false, signins: false };

test("a network-profile info hides exactly Files, Apps and Sign-ins, and keeps Settings", () => {
  assert.deepEqual(ids(NETWORK), ["agents", "home", "needs", "people", "settings", "work"]);
  assert.deepEqual(PLACES.map((p) => p.id).filter((id) => !ids(NETWORK).includes(id)).sort(), ["accounts", "apps", "files"]);
});

test("Settings has no host switch: a settings key changes nothing", () => {
  assert.ok(ids({ ...NETWORK, settings: false }).includes("settings"));
  assert.equal(typeof PLACES.find((p) => p.id === "settings")?.shown, "undefined");
});

test("Core's own host leaves the keys absent: every place shows, as before", () => {
  assert.deepEqual(ids({}), PLACES.map((p) => p.id).sort());
  // only false hides: a host that answers true, or anything else, changes nothing
  assert.deepEqual(ids({ files: true, apps: true, signins: true }), PLACES.map((p) => p.id).sort());
});

test("'/' still lands on Home, or on Agents when Home isn't shown either", () => {
  assert.equal(landingFor(NETWORK), "/home");
  assert.equal(landingFor({ ...NETWORK, home: false }), "/agents");
  assert.equal(landingFor({}), "/home");
});

test("a machine page is unchanged: only Agents and Sign-ins, landing on Sign-ins", () => {
  assert.deepEqual(ids({ machinePage: true }), ["accounts", "agents"]);
  assert.equal(landingFor({ machinePage: true }), "/accounts");
});
