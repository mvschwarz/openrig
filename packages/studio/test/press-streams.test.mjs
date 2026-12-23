// The workstreams a Press is organised by, wherever it's read (server/places/lib/press-streams.mjs): the Studio whose Press is its own
// keeps them and writes a copy into the Press folder; a Studio showing that Press from a paired machine reads the copy and never changes
// them. Invented machines, folders and teams; no real person.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { keptOn, readStreams, publishStreams, PRESS_FILE, PRESS_SCHEMA, _forgetTold } from "../server/places/lib/press-streams.mjs";
import { pressDir } from "../server/places/lib/press.mjs";
import { handle as needs } from "../server/places/needs.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
import { toHtml } from "./browser/tpl-string.mjs";
import { listTpl, oneTpl, SWORDS } from "../web/places/home/streams.mjs";

const daemon = async () => ({ status: 404, body: null });
daemon.post = async () => ({ status: 404, body: null });
const MAYA = { owner: true, name: "Maya", entityId: "maya" };
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "ps-")); dirs.push(d); return d; };
/** This machine's own Press, under its Files root (with the Press folder made unless told not to). */
const localCfg = ({ press = true } = {}) => {
  const d = tmp(); if (press) fs.mkdirSync(path.join(d, "project", "press"), { recursive: true });
  return { daemon: `http://fake-ps-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-01", roots: { work: d }, lead: "orch-lead@team" };
};
/** A Studio whose Home shows a paired machine's Press. */
const pairedCfg = () => { const d = tmp(); return { daemon: `http://fake-ps-${dirs.length}`, dataDir: path.join(d, "data"), daemonId: "daemon-test-02", roots: {}, home: { editions: { root: "m:mac-one:workspace", path: "project/briefings" } }, lead: "orch-lead@team" }; };
const store = (data, { ok = true, writable = true } = {}) => ({ writable, read: (kind) => (kind === "workstreams" ? (ok ? { ok: true, data } : { ok: false, why: "unreadable" }) : { ok: true, data: {} }) });
const REG = { streams: [{ id: "launch", name: "Launch", code: "LCH", coordinator: "owner-lead@shop", rigs: ["shop"] }, { id: "growth", name: "Growth", code: "GRO" }], retiredCodes: ["OLD"] };
const copyOf = (cfg) => path.join(pressDir(cfg).dir, PRESS_FILE);
async function call(cfg, { method = "POST", p, body, viewer = MAYA }) {
  const r = { code: 0, body: null };
  const json = (_res, code, b) => { r.code = code; r.body = b; return true; };
  await needs({ method, url: `http://x/api/places/needs/${p}`, body }, {}, { path: p, viewer, daemon, json, readBody: async () => JSON.stringify(body ?? {}), cfg });
  return r;
}
test.afterEach(() => { _closeStores(); _resetAgents(); });
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

test("kept on: a paired machine's Press names that machine; this machine's own Press is nobody else's", () => {
  assert.deepEqual(keptOn(pairedCfg()), { machine: "mac-one" });
  assert.equal(keptOn(localCfg()), null);
});

test("a local Press reads this Studio's own registry, unchanged", () => {
  const cfg = localCfg();
  assert.deepEqual(readStreams(cfg, store(REG)), { ok: true, data: REG });
});

test("a paired Press reads the copy that came with it; missing or unreadable copies say so plainly", () => {
  const cfg = pairedCfg(), f = copyOf(cfg);
  const missing = readStreams(cfg, store(REG), { name: "Studio Mac" });
  assert.equal(missing.ok, false); assert.match(missing.why, /kept on Studio Mac, with its Press, and haven't arrived here yet/);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ schema: PRESS_SCHEMA, ...REG }));
  const got = readStreams(cfg, store({ streams: [{ id: "local-only", name: "Mine", code: "MIN" }] }));
  assert.equal(got.ok, true);
  assert.deepEqual(got.data.streams.map((s) => s.id), ["launch", "growth"], "the paired machine's, never this Studio's own store");
  assert.deepEqual(got.data.retiredCodes, ["OLD"]);
  fs.writeFileSync(f, "{ not json");
  assert.match(readStreams(cfg, store(REG)).why, /couldn't be read/);
  fs.writeFileSync(f, JSON.stringify({ schema: "something-else", streams: [] }));
  assert.equal(readStreams(cfg, store(REG)).ok, false, "another kind of file is never taken for the workstreams");
});

test("publish writes the copy into this Studio's own Press folder, and not again when nothing changed", () => {
  const cfg = localCfg(), f = copyOf(cfg);
  assert.deepEqual(publishStreams(cfg, store(REG)), { wrote: true });
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(j, { schema: PRESS_SCHEMA, ...REG });
  const before = fs.statSync(f).mtimeMs;
  assert.deepEqual(publishStreams(cfg, store(REG)), { wrote: false, why: "same" });
  assert.equal(fs.statSync(f).mtimeMs, before);
  assert.deepEqual(fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(".")), [], "no temporary file is left behind");
  // What a paired Studio then reads is exactly this.
  assert.deepEqual(readStreams(cfg, store(REG)).data, REG);
});

test("publish never writes for a paired Press, a Press folder that isn't there or is a link, an unread registry, or a Studio that isn't saving", () => {
  assert.equal(publishStreams(pairedCfg(), store(REG)).wrote, false);
  const none = localCfg({ press: false });
  assert.deepEqual(publishStreams(none, store(REG)), { wrote: false, why: "no-press" });
  assert.equal(fs.existsSync(pressDir(none).dir), false, "the Press folder is never made");
  const linked = localCfg({ press: false }), elsewhere = tmp();
  fs.mkdirSync(path.join(linked.roots.work, "project"), { recursive: true });
  fs.symlinkSync(elsewhere, pressDir(linked).dir);
  assert.deepEqual(publishStreams(linked, store(REG)), { wrote: false, why: "not-a-folder" });
  assert.deepEqual(fs.readdirSync(elsewhere), [], "nothing is written through a link");
  assert.deepEqual(publishStreams(localCfg(), store(REG, { ok: false })), { wrote: false, why: "unread" });
  assert.deepEqual(publishStreams(localCfg(), store(REG, { writable: false })), { wrote: false, why: "not-writer" });
});

test("a copy that can't be written is said in the log once per reason; normal skips aren't said", (t) => {
  _forgetTold();
  const said = []; const warn = console.warn; console.warn = (m) => said.push(String(m)); t.after(() => { console.warn = warn; });
  const linked = localCfg({ press: false }), elsewhere = tmp();
  fs.mkdirSync(path.join(linked.roots.work, "project"), { recursive: true });
  fs.symlinkSync(elsewhere, pressDir(linked).dir);
  publishStreams(linked, store(REG)); publishStreams(linked, store(REG));
  assert.equal(said.length, 1, "a Press folder that's a link: said once");
  assert.match(said[0], /wasn't written \(not-a-folder\)/);
  publishStreams(localCfg(), store(REG, { ok: false }));
  assert.equal(said.length, 2, "another reason is said too");
  publishStreams(pairedCfg(), store(REG)); publishStreams(localCfg({ press: false }), store(REG)); publishStreams(localCfg(), store(REG, { writable: false }));
  const c = localCfg(); publishStreams(c, store(REG)); publishStreams(c, store(REG));
  assert.equal(said.length, 2, "another machine's Press, no Press, not the saver, written and unchanged: nothing said");
});

test("a Studio showing a paired machine's Press lists that machine's workstreams and refuses to change them", async () => {
  const cfg = pairedCfg(), f = copyOf(cfg);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ schema: PRESS_SCHEMA, ...REG }));
  const listed = await call(cfg, { method: "GET", p: "workstreams" });
  assert.equal(listed.code, 200);
  assert.equal(listed.body.known, true);
  assert.deepEqual(listed.body.streams.map((s) => s.id), ["launch", "growth"]);
  assert.deepEqual(listed.body.retiredCodes, ["OLD"]);
  assert.equal(listed.body.keptOn.machine, "mac-one");
  for (const [p, body] of [["workstreams", { id: "new-one", name: "New one", code: "NEW" }], ["workstreams/edit", { id: "launch", name: "Renamed" }], ["workstreams/retire", { id: "launch" }]]) {
    const r = await call(cfg, { p, body });
    assert.equal(r.code, 409, p);
    assert.match(r.body.why, /kept on .+, with its Press, so they're changed there: in its Studio, or by asking one of its agents/);
  }
  assert.equal(fs.existsSync(path.join(cfg.dataDir, "workstreams.json")), false, "no second list is started here");
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).streams.map((s) => s.id), ["launch", "growth"], "the copy is untouched");
});

test("on a Studio whose Press is its own, each change is copied into its Press folder (create, edit, retire)", async () => {
  const cfg = localCfg(), f = copyOf(cfg);
  assert.equal((await call(cfg, { p: "workstreams", body: { id: "launch", name: "Launch", code: "LCH", rigs: ["shop"] } })).code, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).streams.map((s) => s.name), ["Launch"]);
  assert.equal((await call(cfg, { p: "workstreams/edit", body: { id: "launch", name: "Launch week" } })).code, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).streams.map((s) => s.name), ["Launch week"]);
  assert.equal((await call(cfg, { p: "workstreams/retire", body: { id: "launch" } })).code, 200);
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual([j.streams, j.retiredCodes], [[], ["LCH"]]);
  const listed = await call(cfg, { method: "GET", p: "workstreams" });
  assert.equal(listed.body.keptOn, undefined, "this Studio's own are never 'kept' elsewhere");
});

test("the page: workstreams kept on another machine show where they're changed, with no New, Edit or Ask", () => {
  const agents = new Map(), ctx = { href: (o) => `/x?${JSON.stringify(o)}` };
  const list = toHtml(listTpl(REG.streams, new Map(), { agents, lead: "advisor-lead@kernel", ctx, kept: "Studio Mac" }));
  assert.ok(list.includes(SWORDS.kept("Studio Mac").replace(/'/g, "&#39;")) || list.includes(SWORDS.kept("Studio Mac")), list);
  assert.doesNotMatch(list, /New workstream|data-ws-ask/);
  const one = toHtml(oneTpl(REG.streams[0], { journals: [], posts: [], agents, ctx, kept: "Studio Mac" }));
  assert.match(one, /data-ws-kept/);
  assert.doesNotMatch(one, /edit=1/);
  assert.match(one, /Its work in Work/);
  // This Studio's own: New, Ask and Edit as before, no kept line.
  const own = toHtml(listTpl(REG.streams, new Map(), { agents, lead: "advisor-lead@kernel", ctx }));
  assert.match(own, /New workstream/); assert.doesNotMatch(own, /data-ws-kept/);
  assert.match(toHtml(oneTpl(REG.streams[0], { journals: [], posts: [], agents, ctx })), /edit=1/);
});
