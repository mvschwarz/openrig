// The Press on a paired machine: a Studio whose Home folder is a paired machine's shared folder (m:<machine>:<folder>, the key Files and
// Work use) shows that machine's Press, brought into its own data folder through home's Core and read by the same Press readers. Invented
// machine, files and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pressDir, machineRootOf, MEDIA_TYPE } from "../server/places/lib/press.mjs";
import { refreshPressFrom, forgetPressFrom, REFRESH_MS } from "../server/places/lib/press-from.mjs";
import { forgetReads, expireReads } from "../server/places/lib/hostfs.mjs";
import { _resetPressCache } from "../server/places/lib/press-read.mjs";
import { handle as home, PRESS_FROM_WORDS, fromLine } from "../server/places/home.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
const data = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "press-from-")); dirs.push(d); return d; };
test.afterEach(() => { forgetPressFrom(); forgetReads(); _resetPressCache(); _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const page = (h, body = "<p>Hi</p>") => `<!doctype html><html><head><script type="${MEDIA_TYPE}">${JSON.stringify(h)}</script></head><body>${body}</body></html>`;
const PRESS = "projects/ops/project/press";
const FRONT = page({ kind: "front-page", date: "2026-12-17", author: "press-writer@press", title: "Thursday" });

/** A home Core with the machine "station-b" sharing `files` under "workspace" (mutable: tests change it), or out of reach when `down`. */
function core(files, { machine = "station-b" } = {}) {
  const state = { down: false, reads: 0 };
  const entriesAt = (rel) => {
    const pre = rel ? `${rel}/` : "", names = new Map();
    for (const [p, s] of Object.entries(files)) if (p.startsWith(pre)) { const [first, ...more] = p.slice(pre.length).split("/"); names.set(first, more.length ? { type: "dir", size: null } : { type: "file", size: Buffer.byteLength(s.text ?? (typeof s === "string" ? s : "x")) }); }
    return names.size ? [...names].map(([name, e]) => ({ name, ...e, mtime: e.type === "file" ? (files[pre + name]?.mtime ?? "2026-12-17T14:30:00.000Z") : null })) : null;
  };
  const daemon = async (u) => {
    const url = new URL(u, "http://invented"), q = (k) => url.searchParams.get(k) ?? "";
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: machine, transport: "http", name: "Station B" }] } };
    if (state.down && url.pathname.startsWith("/api/files/")) return { status: 502, body: { error: "host_unreachable" } };
    if (url.pathname === "/api/files/list" && q("host") === machine && q("root") === "workspace") {
      const e = entriesAt(q("path")); return e ? { status: 200, body: { entries: e } } : { status: 404, body: { error: "not_found" } };
    }
    if (url.pathname === "/api/files/read" && q("host") === machine && q("root") === "workspace") {
      const f = files[q("path")]; state.reads++;
      state.inflight = (state.inflight ?? 0) + 1; state.peak = Math.max(state.peak ?? 0, state.inflight);
      await new Promise((r) => setTimeout(r, 2)); state.inflight--;
      if (f?.binary) return { status: 200, body: { content: "", binary: true, truncated: false } };
      return f !== undefined ? { status: 200, body: { content: f.text ?? f, binary: false, truncated: false } } : { status: 404, body: { error: "not_found" } };
    }
    return { status: 200, body: [] };
  };
  return { daemon, state, files };
}
const cfgOf = (dataDir) => ({ roots: {}, dataDir, home: { editions: { root: "m:station-b:workspace", path: "projects/ops/project/briefings" } }, owner: { timeZone: "America/Los_Angeles" } });
async function get(cfg, daemon, p) {
  const r = { code: 0, body: null };
  const res = { writeHead: (code) => { r.code = code; }, end: () => {} };
  await home({ method: "GET", url: `/${p}`, headers: { host: "studio.test" } }, res, { path: `/${p.split("?")[0]}`, viewer: { owner: true, name: "Rosa", entityId: "rosa" },
    daemon, json: (_res, code, body) => { r.code = code; r.body = body; return true; }, readBody: async () => "{}", cfg });
  return r;
}

test("Home's folder can be a paired machine's shared folder: the Press is kept in this Studio's data folder; without one, it says why", () => {
  assert.deepEqual(machineRootOf("m:station-b:workspace"), { machine: "station-b", root: "workspace" });
  for (const bad of ["station-b:workspace", "m::workspace", "m:par ent:workspace", "m:station-b:a/b", "m:station-b:..", "work"]) assert.equal(machineRootOf(bad), null, bad);
  const d = data(), w = pressDir(cfgOf(d));
  assert.equal(w.dir, path.join(d, "press-from", "station-b", "workspace", ...PRESS.split("/")));
  assert.deepEqual(w.from, { machine: "station-b", root: "workspace", rel: PRESS, copy: path.join(d, "press-from", "station-b", "workspace") });
  assert.equal(w.root, "m:station-b:workspace"); assert.equal(w.path, PRESS);
  assert.equal(pressDir({ ...cfgOf(d), dataDir: undefined }).why, "This Studio has no data folder, so it can't show another machine's Press.");
  assert.equal(pressDir({ roots: {} }).why, "This machine has no folder for the Press set up.", "no folder named: as before");
  // A Studio's own folder is still its own, even with the same-looking key among its roots.
  assert.equal(pressDir({ roots: { "m:station-b:workspace": "/own/world" }, dataDir: d, home: cfgOf(d).home }).dir, path.join("/own/world", ...PRESS.split("/")));
});

test("the machine's Press comes over whole, then only what changed; what it no longer has goes; never more than once a minute", async () => {
  const files = { [`${PRESS}/2026-12-17/front-page.html`]: FRONT, [`${PRESS}/2026-12-17/posts/ops-daily.md`]: "---\nkind: post\n---\nShipped.\n", [`${PRESS}/.writing`]: "half", "projects/ops/other.md": "not the Press" };
  const c = core(files), d = data(), w = pressDir(cfgOf(d));
  let t = 1_000_000;
  const now = () => t;
  const r1 = await refreshPressFrom(w, c.daemon, { now });
  assert.deepEqual(r1, { okAt: t, why: null });
  assert.equal(fs.readFileSync(path.join(w.dir, "2026-12-17", "front-page.html"), "utf8"), FRONT);
  assert.ok(fs.existsSync(path.join(w.dir, "2026-12-17", "posts", "ops-daily.md")));
  assert.ok(!fs.existsSync(path.join(w.dir, ".writing")), "a writer's dot-file isn't brought over");
  assert.equal(fs.statSync(path.join(w.dir, "2026-12-17", "front-page.html")).mtime.toISOString(), "2026-12-17T14:30:00.000Z", "with the machine's time");
  const reads = c.state.reads;
  // Within the minute: nothing asked of the machine.
  t += REFRESH_MS - 1; await refreshPressFrom(w, c.daemon, { now }); assert.equal(c.state.reads, reads);
  // A minute on, nothing changed: listed, nothing read again.
  t += 1; expireReads(); await refreshPressFrom(w, c.daemon, { now }); assert.equal(c.state.reads, reads, "an unchanged file isn't read again");
  // A correction arrives, the post goes.
  files[`${PRESS}/2026-12-17/front-page.html`] = { text: FRONT.replace("Thursday", "Thursday, corrected"), mtime: "2026-12-17T15:00:00.000Z" };
  delete files[`${PRESS}/2026-12-17/posts/ops-daily.md`];
  t += REFRESH_MS; expireReads(); await refreshPressFrom(w, c.daemon, { now });
  assert.match(fs.readFileSync(path.join(w.dir, "2026-12-17", "front-page.html"), "utf8"), /Thursday, corrected/);
  assert.ok(!fs.existsSync(path.join(w.dir, "2026-12-17", "posts", "ops-daily.md")), "what the machine no longer has goes");
  assert.equal(c.state.reads, reads + 1, "only the changed file was read");
  assert.deepEqual(fs.readdirSync(w.from.copy).filter((n) => n.startsWith(".draft")), [], "no draft left behind");
});

test("the machine out of reach: what was read stays, said with since when; never emptied; never read: said so", async () => {
  const files = { [`${PRESS}/2026-12-17/front-page.html`]: FRONT };
  const c = core(files), d = data(), w = pressDir(cfgOf(d));
  let t = 2_000_000; const now = () => t;
  await refreshPressFrom(w, c.daemon, { now });
  c.state.down = true; forgetReads();
  t += REFRESH_MS; const r = await refreshPressFrom(w, c.daemon, { now });
  assert.deepEqual(r, { okAt: 2_000_000, why: "unreachable" });
  assert.ok(fs.existsSync(path.join(w.dir, "2026-12-17", "front-page.html")), "the copy stays");
  // A Studio that never reached the machine.
  forgetPressFrom(); const d2 = data(), w2 = pressDir(cfgOf(d2));
  assert.deepEqual(await refreshPressFrom(w2, c.daemon, { now }), { okAt: null, why: "unreachable" });
});

test("Home opens on the machine's front page, read from the copy; out of reach it says since when, in the owner's zone", async () => {
  const files = { [`${PRESS}/2026-12-17/front-page.html`]: FRONT };
  const c = core(files), d = data(), cfg = cfgOf(d);
  const r = await get(cfg, c.daemon, "press?day=2026-12-17");
  assert.equal(r.code, 200); assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.equal(r.body.empty, false); assert.equal(r.body.why, null);
  assert.match(String(r.body.opening), /2026-12-17\/front-page$/); assert.equal(r.body.folder.root, "m:station-b:workspace");
  // The piece itself, read from the copy.
  const p = await get(cfg, c.daemon, "press/piece/2026-12-17/front-page");
  assert.equal(p.code, 200, JSON.stringify(p.body));
  // Out of reach a minute later: the same Press, and one line naming the machine and when it was read.
  c.state.down = true; forgetReads(); forgetPressFrom();
  const listFile = path.join(d, "press-from", "station-b", "workspace", ".press-from.json");
  fs.writeFileSync(listFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(listFile, "utf8")), okAt: Date.parse("2026-12-17T14:31:00Z") }));
  const r2 = await get(cfg, c.daemon, "press?day=2026-12-17");
  assert.match(String(r2.body.opening), /2026-12-17\/front-page$/, "the Press read earlier still opens");
  assert.equal(r2.body.why, "Station B couldn't be reached just now, so this is its Press as read at Dec 17, 6:31 AM.");
});

test("the words (status lines are the team's own)", () => {
  assert.equal(PRESS_FROM_WORDS.never("Station B"), "This Press is on Station B, which couldn't be reached just now. Reload to try again.");
  assert.equal(PRESS_FROM_WORDS.since("Station B", "Dec 17, 6:31 AM"), "Station B couldn't be reached just now, so this is its Press as read at Dec 17, 6:31 AM.");
  assert.equal(PRESS_FROM_WORDS.cut("Station B"), "Station B's Press has more than Studio brings over at once, so some of its pieces may be missing here.");
  assert.equal(fromLine({ okAt: null, why: "unreachable" }, "Station B", null), PRESS_FROM_WORDS.never("Station B"));
  assert.equal(fromLine({ okAt: 1, why: "cut" }, "Station B", null), PRESS_FROM_WORDS.cut("Station B"));
});

test("a Studio showing a paired machine's Press registers no Press duties: that Press is written on its own machine", async () => {
  const { pressDuties } = await import("../server/press-duties.mjs");
  let reads = 0;
  const d = pressDuties({ readRoster: async () => { reads++; return []; }, cfg: cfgOf(data()), rig: async () => { throw new Error("no rig call expected"); }, skill: async () => { throw new Error("no setup expected"); } });
  await d.check();
  assert.equal(reads, 0, "no round: the roster isn't even read");
  assert.deepEqual(await d.turnOn(), { ok: false, on: [] });
  d.start(); d.stop();
});

test("a file that can't come as text is left out, never the machine out of reach; deletes still run; an emptied folder goes", async () => {
  const files = { [`${PRESS}/2026-12-17/front-page.html`]: FRONT, [`${PRESS}/2026-12-16/posts/a.md`]: "A", [`${PRESS}/2026-12-17/chart.png`]: { binary: true } };
  const c = core(files), d = data(), w = pressDir(cfgOf(d));
  let t = 3_000_000; const now = () => t;
  assert.deepEqual(await refreshPressFrom(w, c.daemon, { now }), { okAt: t, why: null }, "the binary file is skipped; the read is whole");
  assert.ok(!fs.existsSync(path.join(w.dir, "2026-12-17", "chart.png")));
  delete files[`${PRESS}/2026-12-16/posts/a.md`];
  t += REFRESH_MS; expireReads(); assert.deepEqual(await refreshPressFrom(w, c.daemon, { now }), { okAt: t, why: null });
  assert.ok(!fs.existsSync(path.join(w.dir, "2026-12-16")), "the post went, and the day folder it left empty with it");
  assert.ok(fs.existsSync(path.join(w.dir, "2026-12-17", "front-page.html")));
});

test("the copy takes at most two of the machine's reads at once (Work's reads of that machine share its turns)", async () => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${PRESS}/2026-12-17/posts/p${i}.md`, `post ${i}`]));
  const c = core(files), w = pressDir(cfgOf(data()));
  await refreshPressFrom(w, c.daemon, { now: () => 4_000_000 });
  assert.equal(c.state.reads, 12); assert.ok(c.state.peak <= 2, `peak ${c.state.peak}`);
});
