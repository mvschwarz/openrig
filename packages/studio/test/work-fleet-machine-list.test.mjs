// A fleet primary looking for an item on its paired machines when the machine list itself can't be read (its own process: the machines
// list is kept a while once read, so this runs before anything has read it).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test("an item lookup on a fleet primary whose machine list can't be read says so, never 'isn't available here'", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "work-fleet-machine-list-")); dirs.push(dataDir);
  const daemon = async (/** @type {string} */ u) => (u.startsWith("/api/hosts") ? { status: 503, body: {} } : u.startsWith("/api/queue/qitem-") ? { status: 404, body: {} } : { status: 200, body: [] });
  const cfg = { daemon: "http://invented", dataDir, daemonId: "fleet-primary", roots: {} };
  let body;
  await handle({ method: "GET", url: "http://x/api/places/work/item/qitem-20261216070000-eeeeeeee" }, {}, { path: "/item/qitem-20261216070000-eeeeeeee", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon });
  assert.equal(body.ok, false); assert.match(body.why, /couldn't list the paired machines just now/);
});
