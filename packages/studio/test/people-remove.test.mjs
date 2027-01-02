// Remove a person this machine holds (People, "On this machine": there was no way to). Anyone here may; the host removes them through
// Core's own `rig gateway human remove` (a test passes its own) and says Core's refusal as it is. No guards: this Studio has no sign-in, so
// it notes when and whom the page viewed as, never who acted, and says so when it can't note it.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHost, attachHost } from "../server/host.mjs";
import { REMOVE_WORDS, removeRefusal, refusalText, refusalError, configuredCustomer, configGone, recordRemoval, removedIds } from "../server/remove-person.mjs";
import people, { machineList, peopleTpl, PWORDS, goneAlready, PEOPLE_POLL_MS } from "../web/places/people/index.mjs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";

/** A host over Core's people (`humans`), with the removeHuman stand-in (`refuse`: what Core says instead of removing). */
async function host(t, { humans, refuse = "", cfgMore = {}, dir = "", door = null } = /** @type {any} */ ({})) {
  const dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), "people-remove-")); if (!dir) t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const removed = [], registry = { state: "available" };
  // A read held back (holdNext): Core answers with the people as they were when it was asked, delivered once released. started resolves when
  // that read has reached Core, so a test can wait on it rather than on a timer.
  let hold = /** @type {{ wait: Promise<void>, began: () => void } | null} */ (null);
  const holdNext = () => { let release = () => {}, began = () => {};
    const wait = new Promise((r) => { release = () => r(undefined); }), started = new Promise((r) => { began = () => r(undefined); });
    hold = { wait, began }; return { release, started }; };
  // Core's answer when its people can't be read: the registry says unavailable, and the list is empty (connections-projection).
  const fetchImpl = async (/** @type {any} */ u) => {
    if (!String(u).endsWith("/api/gateway/connections")) return new Response("{}", { status: 404 });
    const body = JSON.stringify({ registry: { ...registry }, humans: registry.state === "unavailable" ? [] : humans });
    const held = hold; hold = null; if (held) { held.began(); await held.wait; }
    return new Response(body, { headers: { "content-type": "application/json" } });
  };
  const removeHuman = async (/** @type {string} */ id) => {
    if (refuse === "rig failed, then people unreadable") { registry.state = "unavailable"; throw new Error("Error: timed out"); }
    if (refuse === "archived, then projection failed") { removed.push(id); throw refusalError('refused: fragment archived to /home/x/.openrig/humans/.archive/sam.2026.yaml but re-projection failed: EACCES'); }
    if (refuse === "removed, then rig failed") { removed.push(id); humans.splice(humans.findIndex((h) => h.entityId === id), 1); throw new Error("Error: timed out"); }
    if (refuse) throw new Error(refuse);
    removed.push(id); humans.splice(humans.findIndex((h) => h.entityId === id), 1);
  };
  const cfg = { port: 0, dataDir, daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [], ...cfgMore, ...(door ? { door: "door.mjs" } : {}) };
  // door: a principal every request is admitted with (a door in front of this Studio, as a hooks module would give it).
  const doorOpt = door ? async () => ({ file: "door.mjs", describe: "a test door", close: () => {},
    admission: { http: (/** @type {any} */ _req, /** @type {any} */ _res, /** @type {any} */ next) => next(door), upgrade: (/** @type {any} */ _req, /** @type {any} */ _s, /** @type {any} */ _h, /** @type {any} */ next) => next(door) } }) : null;
  const h = await createHost(cfg, { fetchImpl, removeHuman, addHuman: async () => {}, ...(doorOpt ? { door: doorOpt } : {}) });
  const s = attachHost(http.createServer(), h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = /** @type {any} */ (s.address()).port;
  const origin = `http://127.0.0.1:${cfg.port}`, headers = {};
  const remove = async (/** @type {any} */ person, /** @type {any} */ more = {}) => { const r = await fetch(origin + "/api/studio/people/remove", { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify({ person, ...more }) });
    return { status: r.status, body: await r.json() }; };
  const read = async () => (await fetch(origin + "/api/studio/people", { headers })).json();
  const info = async () => (await fetch(origin + "/api/studio/info", { headers })).json();
  return { remove, read, info, removed, dataDir, registry, holdNext };
}
const two = () => [{ entityId: "rosa", displayName: "Rosa" }, { entityId: "sam", displayName: "Sam" }];

test("anyone here removes a person: Core removes them, People no longer lists them, and it's noted with the view, not as who acted", async (t) => {
  const h = await host(t, { humans: two() });
  const r = await h.remove("sam");
  assert.deepEqual([r.status, r.body], [200, { ok: true, person: "sam", said: "Removed Sam." }]);
  assert.deepEqual(h.removed, ["sam"], "through Core's own remove");
  assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa"]);
  const rec = JSON.parse(fs.readFileSync(path.join(h.dataDir, "removed-people.json"), "utf8"));
  assert.deepEqual(rec.map((/** @type {any} */ x) => [x.id, x.name]), [["sam", "Sam"]]);
  assert.ok(typeof rec[0].at === "string" && "viewingAs" in rec[0] && !("by" in rec[0]), "when, and the view; never a claim of who acted");
});

test("Core's refusals are said as they are, and nothing is removed: open work, work it couldn't check, a rig failure", async (t) => {
  for (const [refuse, status, why] of [
    ['refused: refusing to remove "sam" — 1 in-flight item(s) would be orphaned:', 409, REMOVE_WORDS.busy("Sam")],
    // Core's whole line (cli gateway human remove), which also says "would be orphaned": it couldn't check, it isn't open work.
    ["refused: the queue could not be checked for non-terminal rows addressed to sam@external (fetch failed) — remove needs a reachable daemon to prove nothing would be orphaned; --force does not override an unchecked board.", 409, REMOVE_WORDS.unread("Sam")],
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

test("no guards: this machine's own person and the person the page views as are removed like anyone; someone not here isn't", async (t) => {
  for (const cfgMore of [{ customer: "sam@external" }, { person: "sam" }]) {
    const h = await host(t, { humans: two(), cfgMore });
    assert.deepEqual([(await h.remove("sam")).status, h.removed], [200, ["sam"]], JSON.stringify(cfgMore));
    // The view that named them falls back to this browser's default: People lists only who's left.
    assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa"]);
  }
  const unknown = await host(t, { humans: two() });
  assert.deepEqual([(await unknown.remove("kai")).status, (await unknown.remove("kai")).body.why], [404, REMOVE_WORDS.unknown]);
  assert.deepEqual(unknown.removed, [], "no one removed");
});

test("a removal this Studio can't note in its history still stands, and says it wasn't noted", async (t) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "people-remove-file-")), "not-a-folder");
  fs.writeFileSync(file, "");
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const { recordRemoval } = await import("../server/remove-person.mjs");
  assert.equal(recordRemoval(file, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T00:00:00Z" }), false, "a data folder that can't hold it");
  assert.equal(recordRemoval(null, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T00:00:00Z" }), false, "no data folder");
  const r = await (await host(t, { humans: two(), cfgMore: { dataDir: file } })).remove("sam");
  assert.deepEqual([r.status, r.body.ok, r.body.said, r.body.recorded], [200, true, REMOVE_WORDS.unrecorded("Sam"), false]);
});

test("Core's words: what each refusal is", () => {
  assert.equal(removeRefusal('refusing to remove "sam" — 2 in-flight item(s) would be orphaned'), "busy");
  assert.equal(removeRefusal("the queue could not be checked for non-terminal rows"), "unread");
  assert.equal(removeRefusal("refused: the queue could not be checked for non-terminal rows addressed to sam@external (fetch failed) — remove needs a reachable daemon to prove nothing would be orphaned; --force does not override an unchecked board."), "unread", "Core's whole line: unread, though it says 'would be orphaned'");
  assert.equal(removeRefusal('no human "sam" is registered — known humans: (none)'), "gone");
  assert.equal(removeRefusal("spawn rig ENOENT"), "failed");
});

test("the page: Remove on each person here, a confirm in place, the host's line above the list", () => {
  const people = { state: "ok", people: [{ id: "rosa", name: "Rosa" }, { id: "sam", name: "Sam" }] };
  const plain = toHtml(machineList(people, "rosa", "", { asking: null, busy: null }));
  assert.equal((plain.match(/data-person-remove="/g) ?? []).length, 2, plain);
  assert.ok(plain.includes('data-person-remove="sam"') && plain.includes('data-person-remove="rosa"'), "on everyone, the person viewed as too");
  assert.equal((toHtml(machineList(people, "rosa")).match(/data-person-remove=/g) ?? []).length, 0, "no Remove offered: none drawn");
  const asking = toHtml(machineList(people, "rosa", "", { asking: "sam", busy: null }));
  assert.ok(asking.includes(PWORDS.removeConfirm("Sam")) && asking.includes('data-person-remove-yes="sam"') && asking.includes("data-person-remove-no"), asking);
  assert.ok(toHtml(machineList(people, "rosa", "", { asking: null, busy: "sam" })).includes(PWORDS.removing));
  assert.ok(asking.includes(">Keep them<"), "the way out keeps them");
  const page = toHtml(peopleTpl({ network: "", invite: "", people, remove: { asking: null, busy: null, line: "Removed Sam.", bad: false } }));
  assert.match(page, /role="status" tabindex="-1" data-person-removed>Removed Sam\.</);
  assert.equal(PWORDS.removeConfirm("Sam"), REMOVE_WORDS.confirm("Sam"), "one wording for the confirm");
  assert.doesNotMatch(PWORDS.removeConfirm("Sam"), /sign/i, "no sign-in here: the confirm names Core's own way back");
  assert.match(PWORDS.removeConfirm("Sam"), /rig gateway human add/);
});

test("removing the person the config names: nobody is 'you' afterwards until a person is chosen, and the answer says to choose who you are before sending", async (t) => {
  const h = await host(t, { humans: two(), cfgMore: { person: "sam" } });
  assert.equal((await h.read()).person, "sam", "the config's person, while Core lists them");
  const r = await h.remove("sam");
  assert.equal(r.status, 200);
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.wasConfigured("Sam")}`);
  assert.equal(r.body.configNames, true);
  const after = await h.read();
  assert.equal(after.person ?? null, null, "not 'you' any more: Core refuses writes from a person it doesn't list");
  assert.deepEqual(after.people.map((/** @type {any} */ p) => p.id), ["rosa"]);
  // The answer says to choose in Viewing as, so the account menu offers it even with one person left (seen in a browser: two
  // people, the configured one removed, and Viewing as, shown only with two or more, wasn't there to choose in).
  const info = await h.info();
  assert.equal(info.person ?? null, null);
  assert.equal(info.choosable, true, "nobody is you: Viewing as is offered, with Rosa in it");
});

test("behind a door, removing the configured person never says the configured customer acts now: behind a door it never does", async (t) => {
  // A visitor the door admitted with no person (an email nobody here has) removes the person the config names; the configured customer
  // is still listed, but behind a door who acts is the admitted person or no one, never the configured customer.
  const h = await host(t, { humans: two(), cfgMore: { person: "sam", customer: "rosa@external" }, door: { email: "visitor@example.com" } });
  const r = await h.remove("sam");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.wasConfigured("Sam")}`);
  assert.doesNotMatch(r.body.said, /Rosa/, "never 'acts as Rosa'");
});

test("one person and nobody else: they're you and there's nothing to choose, as before", async (t) => {
  const h = await host(t, { humans: [{ entityId: "rosa", displayName: "Rosa" }] });
  const info = await h.info();
  assert.equal(info.person?.id, "rosa"); assert.equal(info.choosable, false);
});

test("a configured customer who is a removed person records nothing; any other customer stands, and an unread list proves nothing", () => {
  const listed = [{ id: "rosa" }];
  assert.equal(configuredCustomer("sam@external", listed), null, "removed here: Core would refuse them");
  assert.equal(configuredCustomer("rosa@external", listed), "rosa@external");
  assert.equal(configuredCustomer("human@host", listed), "human@host", "not a person's address: as before");
  assert.equal(configuredCustomer("sam@external", null), "sam@external", "the list couldn't be read: unknown, kept");
  assert.equal(configuredCustomer("sam@external", []), "sam@external", "no one registered: the machine's own person, as before");
});

test("a removal history that isn't a list is kept aside, never replaced", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-history-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "removed-people.json"), '{"hand":"edited"}');
  assert.equal(recordRemoval(dir, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T00:00:00.000Z" }), true);
  const kept = fs.readdirSync(dir).filter((f) => f.startsWith("removed-people.json.unreadable-"));
  assert.equal(kept.length, 1, "the earlier history, beside the new one");
  assert.equal(fs.readFileSync(path.join(dir, kept[0]), "utf8"), '{"hand":"edited"}');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "removed-people.json"), "utf8")).map((/** @type {any} */ x) => x.id), ["sam"]);
});

test("a removal history that can't be read at all isn't written over: nothing is noted, and it's said", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "removed-history-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "removed-people.json"));   // a folder where the history goes: it can't be read as a file
  fs.writeFileSync(path.join(dir, "removed-people.json", "keep.txt"), "kept");
  assert.equal(recordRemoval(dir, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T00:00:00.000Z" }), false);
  assert.deepEqual(fs.readdirSync(dir), ["removed-people.json"], "nothing moved aside, nothing new written");
  assert.equal(fs.readFileSync(path.join(dir, "removed-people.json", "keep.txt"), "utf8"), "kept");
});

test("rig's refusal is read whole before its message is cut: a long line still says it's open work", () => {
  const long = `Error: cannot remove human "sam": ${"qitem-20261228000000-0123456789abcdef, ".repeat(12)}are in-flight items that would be orphaned`;
  assert.ok(long.indexOf("in-flight") > 400, "the words that say what it was come past the cut");
  const e = refusalError(`retrying the daemon\nGave up after 3 tries\n${long}`);
  assert.equal(e.message.length, 400, "the message is cut");
  assert.equal(removeRefusal(e.message), "failed", "the cut message alone wouldn't say");
  assert.equal(e.refusal, "busy", "the whole refusal does");
});

test("removing the last person turns the panel to Add me, and the removal's line still shows above it", () => {
  const people = { state: "ok", people: [], addSelf: { suggest: "Maya" } };
  const page = toHtml(peopleTpl({ network: "", invite: "", people, remove: { asking: null, busy: null, line: "Removed Sam, the last person on this machine.", bad: false } }));
  assert.match(page, /data-person-removed>Removed Sam, the last person on this machine\.</);
  assert.match(page, /data-add-me|Add me/, "and Add me stands below it");
});

test("removing the last person, whom the config names: they stay gone though Core lists no one, after a restart too, and the line says no one is left", async (t) => {
  const humans = [{ entityId: "sam", displayName: "Sam" }];
  const h = await host(t, { humans, cfgMore: { person: "sam", customer: "sam@external" } });
  assert.equal((await h.read()).person, "sam");
  const r = await h.remove("sam");
  assert.equal(r.status, 200);
  assert.equal(r.body.said, "Removed Sam, the last person on this machine. To have a person here again, add someone with rig gateway human add. Until then, what's sent from here goes as this computer's user.", "no one is left to choose in Viewing as");
  assert.equal((await h.read()).person ?? null, null, "not 'you' though Core's list is empty now");
  // A restart: the history still says this Studio removed them.
  const again = await host(t, { humans: [], cfgMore: { person: "sam", customer: "sam@external" }, dir: h.dataDir });
  assert.equal((await again.read()).person ?? null, null, "still gone after a restart");
  // Added back with rig gateway human add: Core lists them, so the config's person stands again.
  const back = await host(t, { humans: [{ entityId: "sam", displayName: "Sam" }], cfgMore: { person: "sam" }, dir: h.dataDir });
  assert.equal((await back.read()).person, "sam", "listed again: the config's person stands");
});

test("an empty list proves a configured person or customer gone only when this Studio removed them", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "people-removed-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual([...removedIds(dir)], [], "no history: no one");
  recordRemoval(dir, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T07:00:00.000Z" });
  const gone = removedIds(dir);
  assert.deepEqual([...gone], ["sam"]);
  assert.equal(configuredCustomer("sam@external", [], gone), null, "removed here, no one listed: gone");
  assert.equal(configuredCustomer("rosa@external", [], gone), "rosa@external", "not removed here: an empty list proves nothing");
  assert.equal(configuredCustomer("sam@external", [{ id: "sam" }], gone), "sam@external", "added back: listed, so it stands");
  assert.equal(configuredCustomer("sam@external", null, gone), "sam@external", "unread: unknown, kept");
  fs.writeFileSync(path.join(dir, "removed-people.json"), "{not json");
  assert.deepEqual([...removedIds(dir)], [], "an unreadable history: no one");
});

test("Core's refusal is read from the end of what rig printed: its daemon retries come first, and 'couldn't check' is still 'couldn't check'", () => {
  // Seen in a browser: with the queue unreachable, rig printed three retry lines and then its refusal last; reading the first two
  // lines gave "failed" ("That didn't work just now") in place of REMOVE_WORDS.unread.
  const stderr = ["[openrig] Daemon request retry: attempt 2/6, waiting 193ms.", "[openrig] Daemon request retry: attempt 3/6, waiting 1820ms.",
    "[openrig] Daemon request retry: attempt 4/6, waiting 2898ms.", "[openrig] Gave up after 3 attempts over 5s; the last error follows.",
    "refused: the queue could not be checked for non-terminal rows addressed to rosa@external (Cannot connect to the OpenRig daemon at http://127.0.0.1:44999: fetch failed (ECONNREFUSED)) — remove needs a reachable daemon to prove nothing would be orphaned; --force does not override an unchecked board.", ""].join("\n");
  assert.equal(removeRefusal(refusalText(stderr)), "unread");
  assert.equal(removeRefusal(refusalText("refused: rosa has 1 in-flight item(s); closing them first\n")), "busy");
  assert.ok(refusalText("x".repeat(2000)).length <= 400, "kept short");
});

test("the page: each Remove names whom, Keep them comes first, the confirm is its own wrapping row read as one group, and one removal at a time", () => {
  const people = { state: "ok", people: [{ id: "rosa", name: "Rosa Diaz" }, { id: "sam", name: "Sam Okafor" }] };
  const plain = toHtml(machineList(people, "rosa", "", { asking: null, busy: null }));
  assert.match(plain, /data-person-remove="sam"[^>]*aria-label="Remove Sam Okafor"/, plain);
  const asking = toHtml(machineList(people, "rosa", "", { asking: "sam", busy: null }));
  const rows = asking.split("<tr").slice(1);
  assert.equal(rows.length, 3, asking);
  assert.match(rows[1], />Sam Okafor</); assert.doesNotMatch(rows[1], /data-person-remove-yes/, "not squeezed into his actions cell");
  assert.match(rows[2], /<td class="wrap" colspan="2">/); assert.match(rows[2], /role="group" aria-labelledby="pp-remove-q-sam"/); assert.match(rows[2], /id="pp-remove-q-sam"/);
  assert.ok(rows[2].indexOf('data-person-remove-no="sam"') > 0 && rows[2].indexOf('data-person-remove-no="sam"') < rows[2].indexOf("data-person-remove-yes"), "Keep them first, the red Remove last");
  assert.match(rows[2], /data-person-remove-yes="sam"[^>]*aria-label="Remove Sam Okafor"/);
  assert.match(toHtml(machineList(people, "rosa", "", { asking: null, busy: "sam" })), /data-person-remove="rosa"[^>]*disabled/, "one removal at a time");
  assert.match(toHtml(peopleTpl({ network: "", invite: "", people, remove: { asking: null, busy: null, line: "Removed Sam Okafor.", bad: false } })), /role="status" tabindex="-1" data-person-removed>/);
});

test("a person someone else already removed: the refusal is said, and People reads the list again so they stop showing", async (t) => {
  const h = await host(t, { humans: two() });
  const first = await h.remove("sam"), second = await h.remove("sam");
  assert.equal(first.status, 200);
  assert.equal(second.status, 404, "the second tab's Remove: already gone");
  assert.equal(goneAlready({ ok: false, status: second.status, why: second.body.why }), true, "the page's answer for it, as api() gives it");
  assert.equal(goneAlready({ ok: false, status: 409, why: "open work" }), false, "a refusal for open work leaves the list as it is");
  assert.equal(goneAlready({ ok: false, status: 0 }), false, "no answer: nothing is known");
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(goneAlready\(r\)\) \{ d\.again\(\); await refresh\(\);/, "a stale list is read again, not only redrawn");
});

test("the confirm is for the person it named: someone re-added under that id since isn't removed, and the page reads the list again", async (t) => {
  const humans = [{ entityId: "rosa", displayName: "Rosa" }, { entityId: "sam", displayName: "Sam Lee" }];
  const h = await host(t, { humans });
  const r = await h.remove("sam", { name: "Sam" });   // the page confirmed "Remove Sam?"; Core now lists a different Sam under that id
  assert.deepEqual([r.status, r.body.reason], [409, "changed"]);
  assert.equal(r.body.why, REMOVE_WORDS.changed);
  assert.deepEqual(h.removed, [], "nobody removed");
  assert.equal(goneAlready({ ok: false, status: 409, why: r.body.why, code: "changed" }), true, "the page reads the list again");
  assert.equal((await h.remove("sam", { name: "Sam Lee" })).status, 200, "the name it confirmed: removed");
});

test("rig fails after Core already removed them: that's said as removed, not as a failure", async (t) => {
  const h = await host(t, { humans: two(), refuse: "removed, then rig failed" });
  const r = await h.remove("sam");
  assert.deepEqual([r.status, r.body.said], [200, "Removed Sam."]);
  assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa"]);
});

test("a person re-added under a removed id stands again: this Studio's history never hides someone Core lists", () => {
  const removed = new Set(["sam"]);
  assert.equal(configGone([{ id: "rosa" }, { id: "sam" }], "sam", removed), false, "listed again: they stand");
  assert.equal(configuredCustomer("sam@external", [{ id: "sam" }], removed), "sam@external");
  assert.equal(configGone([], "sam", removed), true, "not listed, and removed here: gone though Core lists no one");
});

test("Core archived them and then failed to re-read its people: that's a removal, noted, and said with the delay, not a failure", async (t) => {
  assert.equal(removeRefusal("refused: fragment archived to /x/.archive/sam.yaml but re-projection failed: EACCES"), "archived");
  const h = await host(t, { humans: two(), refuse: "archived, then projection failed" });
  const r = await h.remove("sam");
  assert.deepEqual([r.status, r.body.said], [200, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.archivedLate}`], "Core's list may still show them");
  const rec = JSON.parse(fs.readFileSync(path.join(h.dataDir, "removed-people.json"), "utf8"));
  assert.deepEqual(rec.map((/** @type {any} */ x) => x.id), ["sam"], "Studio's side of it is done: noted");
});

test("after removing the person the settings name, the answer says who each write goes as, never that choosing a view sets it", () => {
  const w = REMOVE_WORDS.wasConfigured("Sam");
  assert.match(w, /an answer in Needs you goes as the person the card is for/);
  assert.match(w, /an ask to another machine goes as the person you're viewing as, or as this computer's user/);
  assert.doesNotMatch(w + REMOVE_WORDS.wasConfiguredLast, /before you send|choose who you are/, "a view pick doesn't set who acts");
});

test("who acts after removing a person the settings name is said as it is, in each setting", async (t) => {
  const three = () => [{ entityId: "rosa", displayName: "Rosa" }, { entityId: "sam", displayName: "Sam" }, { entityId: "kai", displayName: "Kai" }];
  // The person is Sam, the customer seat another listed person's: writes go as that seat.
  let r = await (await host(t, { humans: three(), cfgMore: { person: "sam", customer: "kai@external" } })).remove("sam");
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.actsAs("Sam", "kai@external")}`);
  // Only the customer names Sam, and the settings' person is Rosa: Rosa acts.
  r = await (await host(t, { humans: three(), cfgMore: { person: "rosa", customer: "sam@external" } })).remove("sam");
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.actsAs("Sam", "Rosa")}`);
  // Only the customer names Sam, no person set, one person left: that one person acts.
  r = await (await host(t, { humans: two(), cfgMore: { customer: "sam@external" } })).remove("sam");
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.actsAs("Sam", "Rosa")}`);
  // Nobody acts: the fallbacks, the conversation question's included.
  r = await (await host(t, { humans: three(), cfgMore: { person: "sam", customer: "sam@external" } })).remove("sam");
  assert.equal(r.body.said, `${REMOVE_WORDS.done("Sam")} ${REMOVE_WORDS.wasConfigured("Sam")}`);
  assert.match(REMOVE_WORDS.wasConfigured("Sam"), /a question an agent asked in its conversation, for no one person, goes as the person you're viewing as/);
});

test("people Core couldn't read prove nothing: a failed removal then an unreadable list isn't said as removed, while a list read empty is", async (t) => {
  const h = await host(t, { humans: two(), refuse: "rig failed, then people unreadable" });
  const r = await h.remove("sam");
  assert.deepEqual([r.status, r.body.ok, r.body.why, r.body.reason], [502, false, REMOVE_WORDS.failed, "failed"], "couldn't confirm: not Removed");
  assert.equal(fs.existsSync(path.join(h.dataDir, "removed-people.json")), false, "nothing noted");
  // Unreadable before anything is tried: nothing is removed, and it's said it couldn't be read.
  const before = await host(t, { humans: two() }); before.registry.state = "unavailable";
  const b = await before.remove("sam");
  assert.deepEqual([b.status, b.body.reason], [503, "unread"]);
  assert.deepEqual(before.removed, []);
  // Read, and empty: that is Core saying nobody is left, so a removal rig failed to report stands.
  const last = await host(t, { humans: [{ entityId: "sam", displayName: "Sam" }], refuse: "removed, then rig failed" });
  const l = await last.remove("sam");
  assert.equal(l.status, 200);
  assert.equal(l.body.said, REMOVE_WORDS.doneLast("Sam"));
});

test("Yes sends the name the confirm asked about: a refresh while it's open can't swap in whoever Core lists under that id now", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const prev = globalThis.document;
  globalThis.document = /** @type {any} */ ({ visibilityState: "visible", addEventListener() {}, dispatchEvent() { return true; } });
  try {
    let listed = [{ id: "rosa", name: "Rosa" }, { id: "sam", name: "Sam" }];
    const sent = /** @type {any[]} */ ([]);
    const ctx = { href: () => "/", has: () => false, cloud: {}, viewer: {},
      api: async (/** @type {string} */ p, /** @type {any} */ o) => {
        if (p === "/api/studio/people") return { people: listed.map((x) => ({ ...x })) };
        if (p === "/api/studio/people/remove") { sent.push(o.body); return { ok: false, status: 409, code: "changed", why: REMOVE_WORDS.changed }; }
        return { ok: false };
      } };
    const listeners = /** @type {Record<string, Function>} */ ({});
    const main = fakeEl({});
    const made = main.ownerDocument.createElement;
    main.ownerDocument.createElement = () => Object.assign(made(), { addEventListener: (/** @type {string} */ k, /** @type {Function} */ f) => { listeners[k] = f; }, querySelector: () => null });
    const ac = new AbortController();
    await people.main(main, {}, ctx, ac.signal);
    const hit = (/** @type {string} */ attr) => ({ target: { closest: (/** @type {string} */ sel) => sel === `[${attr}]` ? { getAttribute: () => "sam" } : null } });
    await listeners.click(hit("data-person-remove"));
    assert.ok(main.innerHTML.includes(PWORDS.removeConfirm("Sam")), "asks about Sam");
    // Meanwhile Sam was removed elsewhere and someone else added under that id; the 30 s refresh redraws the open confirm.
    listed = [{ id: "rosa", name: "Rosa" }, { id: "sam", name: "Sam Lee" }];
    mock.timers.tick(PEOPLE_POLL_MS); for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
    assert.ok(main.innerHTML.includes("Sam Lee"), "the list shows whom Core lists now");
    assert.ok(main.innerHTML.includes(PWORDS.removeConfirm("Sam")) && !main.innerHTML.includes(PWORDS.removeConfirm("Sam Lee")), "the question still names whom it asked about");
    await listeners.click(hit("data-person-remove-yes"));
    assert.deepEqual(sent, [{ person: "sam", name: "Sam" }], "Yes sends the name confirmed, so the host refuses the replacement");
    ac.abort();
  } finally { mock.timers.reset(); globalThis.document = prev; }
});

test("a removal stands though a read of the people began before it and answers after: the late answer isn't kept", async (t) => {
  const h = await host(t, { humans: two() });
  const { release, started } = h.holdNext();
  const early = h.read();   // Core is asked while Sam is listed; its answer is held
  try {
    await started;   // that read has reached Core and holds the hold, so the removal never takes it
    assert.equal((await h.remove("sam")).status, 200);
  } finally { release(); }
  await early;   // the early answer, with Sam, arrives after the removal
  assert.deepEqual((await h.read()).people.map((/** @type {any} */ p) => p.id), ["rosa"], "the next read doesn't serve the list from before the removal");
});

test("whom this Studio removed stays known however long the history grows: the oldest entries go, never the last word on a person", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "people-remove-cap-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(recordRemoval(dir, { id: "sam", name: "Sam", viewingAs: null, at: "2026-12-28T00:00:00.000Z" }), true);
  for (let i = 0; i < 230; i++) recordRemoval(dir, { id: `p${i}`, name: `P${i}`, viewingAs: null, at: new Date(Date.UTC(2026, 11, 28, 1, 0, i)).toISOString() });
  assert.ok(removedIds(dir).has("sam"), "Sam, removed before 230 others, is still known as removed");
  assert.equal(removedIds(dir).size, 231);
  // The newest 200 entries, and the latest entry for each person older than them: a person removed again and again (added back between)
  // keeps only their last entries, so the history stays bounded by whom it names.
  for (let i = 0; i < 260; i++) recordRemoval(dir, { id: "kai", name: "Kai", viewingAs: null, at: new Date(Date.UTC(2026, 11, 28, 2, 0, i)).toISOString() });
  const kept = JSON.parse(fs.readFileSync(path.join(dir, "removed-people.json"), "utf8"));
  assert.equal(kept.filter((/** @type {any} */ r) => r.id === "kai").length, 200, "Kai's newest 200");
  assert.equal(kept.length, 200 + 231, "and one entry each for Sam and the 230 before Kai");
  assert.ok(removedIds(dir).has("sam") && removedIds(dir).has("p0"));
});
