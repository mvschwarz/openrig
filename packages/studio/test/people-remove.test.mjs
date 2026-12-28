// Remove a person this machine holds (People, "On this machine": there was no way to). Anyone here may; the host removes them through
// Core's own `rig gateway human remove` (a test passes its own), says Core's refusal as it is, and records who did it. Never this machine's
// own person or the one asking.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, attachHost } from "../server/host.mjs";
import { REMOVE_WORDS, removeRefusal } from "../server/remove-person.mjs";
import { machineList, peopleTpl, PWORDS } from "../web/places/people/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

/** A host over Core's people (`humans`), with the removeHuman stand-in (`refuse`: what Core says instead of removing). */
async function host(t, { humans, refuse = "", cfgMore = {} } = /** @type {any} */ ({})) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "people-remove-")); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const removed = [];
  const fetchImpl = async (/** @type {any} */ u) => String(u).endsWith("/api/gateway/connections") ? new Response(JSON.stringify({ humans }), { headers: { "content-type": "application/json" } })
    : new Response("{}", { status: 404 });
  const removeHuman = async (/** @type {string} */ id) => {
    if (refuse) throw new Error(refuse);
    removed.push(id); humans.splice(humans.findIndex((h) => h.entityId === id), 1);
  };
  const cfg = { port: 0, dataDir, daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [], ...cfgMore };
  const h = await createHost(cfg, { fetchImpl, removeHuman, addHuman: async () => {} });
  const s = attachHost(http.createServer(), h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = /** @type {any} */ (s.address()).port;
  const origin = `http://127.0.0.1:${cfg.port}`, headers = {};
  const remove = async (/** @type {any} */ person) => { const r = await fetch(origin + "/api/studio/people/remove", { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify({ person }) });
    return { status: r.status, body: await r.json() }; };
  const read = async () => (await fetch(origin + "/api/studio/people", { headers })).json();
  return { remove, read, removed, dataDir };
}
const two = () => [{ entityId: "rosa", displayName: "Rosa" }, { entityId: "sam", displayName: "Sam" }];

test("anyone here removes a person: Core removes them, People no longer lists them, and who did it is recorded", async (t) => {
  const h = await host(t, { humans: two() });
  const r = await h.remove("sam");
  assert.deepEqual([r.status, r.body], [200, { ok: true, person: "sam", said: "Removed Sam." }]);
  assert.deepEqual(h.removed, ["sam"], "through Core's own remove");
  assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa"]);
  const rec = JSON.parse(fs.readFileSync(path.join(h.dataDir, "removed-people.json"), "utf8"));
  assert.deepEqual(rec.map((/** @type {any} */ x) => [x.id, x.name]), [["sam", "Sam"]]);
  assert.ok(typeof rec[0].at === "string" && "by" in rec[0], "when, and by whom (the local page with no one picked: none named)");
});

test("Core's refusals are said as they are, and nothing is removed: open work, work it couldn't check, a rig failure", async (t) => {
  for (const [refuse, status, why] of [
    ['refused: refusing to remove "sam" — 1 in-flight item(s) would be orphaned:', 409, REMOVE_WORDS.busy("Sam")],
    ["refused: the queue could not be checked for non-terminal rows addressed to sam@external (fetch failed)", 409, REMOVE_WORDS.unread("Sam")],
    ["rig: command not found", 502, REMOVE_WORDS.failed]]) {
    const h = await host(t, { humans: two(), refuse });
    const r = await h.remove("sam");
    assert.deepEqual([r.status, r.body.ok, r.body.why], [status, false, why], refuse);
    assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa", "sam"], "still listed");
    assert.equal(fs.existsSync(path.join(h.dataDir, "removed-people.json")), false, "nothing recorded");
  }
  // Already gone in Core (another tab removed them): that's done.
  const gone = await host(t, { humans: two(), refuse: 'refused: no human "sam" is registered — known humans: rosa' });
  assert.equal((await gone.remove("sam")).status, 200);
});

test("never this machine's own person, the one asking, or someone who isn't here", async (t) => {
  const own = await host(t, { humans: two(), cfgMore: { customer: "sam@external" } });
  assert.deepEqual([(await own.remove("sam")).status, (await own.remove("sam")).body.why], [409, REMOVE_WORDS.installed("Sam")]);
  const self = await host(t, { humans: two(), cfgMore: { person: "sam" } });
  assert.deepEqual([(await self.remove("sam")).status, (await self.remove("sam")).body.why], [409, REMOVE_WORDS.self]);
  const unknown = await host(t, { humans: two() });
  assert.deepEqual([(await unknown.remove("kai")).status, (await unknown.remove("kai")).body.why], [404, REMOVE_WORDS.unknown]);
  assert.deepEqual([...own.removed, ...self.removed, ...unknown.removed], [], "no one removed");
});

test("Core's words: what each refusal is", () => {
  assert.equal(removeRefusal('refusing to remove "sam" — 2 in-flight item(s) would be orphaned'), "busy");
  assert.equal(removeRefusal("the queue could not be checked for non-terminal rows"), "unread");
  assert.equal(removeRefusal('no human "sam" is registered — known humans: (none)'), "gone");
  assert.equal(removeRefusal("spawn rig ENOENT"), "failed");
});

test("the page: Remove on each person here, a confirm in place, the host's line above the list", () => {
  const people = { state: "ok", people: [{ id: "rosa", name: "Rosa" }, { id: "sam", name: "Sam" }] };
  const plain = toHtml(machineList(people, "rosa", "", { asking: null, busy: null }));
  assert.equal((plain.match(/data-person-remove="/g) ?? []).length, 1, plain);
  assert.ok(plain.includes('data-person-remove="sam"') && !plain.includes('data-person-remove="rosa"'), "not on the person viewed as");
  assert.equal((toHtml(machineList(people, "rosa")).match(/data-person-remove=/g) ?? []).length, 0, "no Remove offered: none drawn");
  const asking = toHtml(machineList(people, "rosa", "", { asking: "sam", busy: null }));
  assert.ok(asking.includes(PWORDS.removeConfirm("Sam")) && asking.includes('data-person-remove-yes="sam"') && asking.includes("data-person-remove-no"), asking);
  assert.ok(toHtml(machineList(people, "rosa", "", { asking: null, busy: "sam" })).includes(PWORDS.removing));
  assert.ok(asking.includes(">Keep them<"), "the way out keeps them");
  const page = toHtml(peopleTpl({ network: "", invite: "", people, remove: { asking: null, busy: null, line: "Removed Sam.", bad: false } }));
  assert.match(page, /role="status" data-person-removed>Removed Sam\.</);
  assert.equal(PWORDS.removeConfirm("Sam"), REMOVE_WORDS.confirm("Sam"), "one wording for the confirm");
});
