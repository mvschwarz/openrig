// A location's live CPU, memory and storage the server's projection of
// Core's /api/ps/resources and its route, then the page's words (views.mjs resourceTiles).
import test from "node:test";
import assert from "node:assert/strict";
import { resourcesOf, createResources } from "../server/places/resources.mjs";
import { resourceTiles, RWORDS } from "../web/places/agents/views.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const GB = 1024 ** 3;
const CORE = { sampledAt: "2026-12-04T10:00:00.000Z", cpuCount: 8, loadAverage: [1, 1, 1],
  cpu: { busyPercent: 38.4, from: "2026-12-04T09:59:50.000Z", to: "2026-12-04T10:00:00.000Z", unavailable: null },
  memory: { totalBytes: 16 * GB, freeBytes: 4.8 * GB, note: "free counts free pages only; memory macOS holds as reclaimable cache isn't included", unavailable: null },
  storage: [{ holds: ["openrig-home", "database"], paths: ["/Users/rosa/.openrig", "/Users/rosa/.openrig/db"], totalBytes: 512 * GB, availableBytes: 298 * GB, unavailable: null }] };

test("resourcesOf: numbers and reasons only; never a path, a note or an error's words", () => {
  const r = resourcesOf(CORE);
  assert.deepEqual(r, { reported: true, cpuCount: 8, cpu: { percent: 38.4, to: "2026-12-04T10:00:00.000Z", why: null },
    memory: { totalBytes: 16 * GB, freeBytes: 4.8 * GB, mac: true, why: null },
    storage: [{ holds: ["openrig-home", "database"], totalBytes: 512 * GB, availableBytes: 298 * GB, why: null }] });
  assert.doesNotMatch(JSON.stringify(resourcesOf({ ...CORE, storage: [{ holds: ["database"], paths: ["/x"], totalBytes: null, availableBytes: null, unavailable: "statfs-failed", detail: "EACCES /Users/rosa" }] })), /Users|EACCES|\/x/);
  // An older Core: none of the three.
  assert.deepEqual(resourcesOf({ sampledAt: "x", cpuCount: 8, loadAverage: [1, 1, 1] }), { reported: false });
  // Null stays null with its reason, never 0; nonsense is dropped.
  const odd = resourcesOf({ cpu: { busyPercent: null, from: null, to: null, unavailable: "first-sample-pending" }, memory: { totalBytes: null, freeBytes: null, note: "", unavailable: "not-reported" },
    storage: [{ holds: ["database", "evil"], totalBytes: -1, availableBytes: 3, unavailable: null }, { holds: ["database"], totalBytes: null, availableBytes: null, unavailable: "in-memory-database" }], cpuCount: "8" });
  assert.deepEqual(odd.cpu, { percent: null, to: null, why: "first-sample-pending" });
  assert.deepEqual(odd.memory, { totalBytes: null, freeBytes: null, mac: false, why: "not-reported" });
  assert.deepEqual(odd.storage, [{ holds: ["database"], totalBytes: null, availableBytes: 3, why: "statfs-failed" }, { holds: ["database"], totalBytes: null, availableBytes: null, why: "in-memory-database" }]);
  assert.equal(odd.cpuCount, null);
});

test("the route: this machine, or a machine home's registry lists (by id, never raw); a daemon that doesn't answer says so", async () => {
  const asked = [];
  const daemon = { get: async (p) => { asked.push(p); return p.startsWith("/api/ps/resources") ? { status: 200, body: CORE } : { status: 404, body: null }; } };
  const machines = { machines: async () => ({ machines: [{ id: "laptop-1", name: "laptop" }] }) };
  const handle = createResources({ machines });
  const call = async (path) => { let out; const done = await handle({ method: "GET" }, null, { path, daemon, json: (code, body) => { out = { code, body }; } }); return { done, ...out }; };
  const here = await call("/");
  assert.equal(here.code, 200); assert.equal(here.body.ok, true); assert.equal(here.body.resources.cpu.percent, 38.4);
  assert.equal((await call("/laptop-1")).body.ok, true);
  assert.deepEqual(asked, ["/api/ps/resources", "/api/ps/resources?host=laptop-1"]);
  assert.equal((await call("/other")).code, 404, "not in home's registry");
  assert.equal((await call("/..%2f")).code, 404);
  const down = createResources({ machines });
  let out; await down({ method: "GET" }, null, { path: "/", daemon: { get: async () => ({ status: 503, body: null }) }, json: (code, body) => { out = { code, body }; } });
  assert.deepEqual(out.body.ok, false);
});

const text = (t) => toHtml(t).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tiles = (st, samples) => resourceTiles(st, samples).map(text);

test("the words: CPU % of N CPUs; GB of GB in use; GB of GB used; null never 0; the older-Core line", () => {
  const ok = { ok: true, resources: resourcesOf(CORE) };
  const [cpu, mem, disk] = tiles(ok);
  assert.match(cpu, /^CPU live 38% of 8 CPUs$/);
  assert.match(mem, /^Memory live 11\.2 GB of 16 GB in use On a Mac this includes memory the system can free\.$/);
  assert.match(disk, /^Storage live 214 GB of 512 GB used$/, "one disk holds both: no label");
  // The sparkline only from samples kept while this page was open, and labelled so.
  const withSamples = toHtml(resourceTiles(ok, [30, 38])[0]);
  assert.match(withSamples, /while this page was open/); assert.match(withSamples, /<svg/);
  assert.doesNotMatch(toHtml(resourceTiles(ok, [38])[0]), /<svg/, "one sample is no line");
  // The CPU's reasons.
  const cpuWith = (c) => tiles({ ok: true, resources: resourcesOf({ ...CORE, cpu: c }) })[0];
  assert.match(cpuWith({ busyPercent: null, from: null, to: null, unavailable: "first-sample-pending" }), /Measuring…/);
  assert.match(cpuWith({ busyPercent: null, from: null, to: null, unavailable: "no-cpu-counters" }), /CPU live Not reported$/);
  const t = new Date(); t.setHours(9, 20, 0, 0);
  assert.match(cpuWith({ busyPercent: null, from: null, to: t.toISOString(), unavailable: "stale" }), /Not reported since 0?9:20/);
  assert.match(cpuWith({ busyPercent: null, from: null, to: "2026-12-03T09:20:00.000Z", unavailable: "stale" }), /Not reported since 3 Dec/);
  // Memory not reported; Linux has no Mac line.
  assert.match(tiles({ ok: true, resources: resourcesOf({ ...CORE, memory: { totalBytes: null, freeBytes: null, note: "", unavailable: "not-reported" } }) })[1], /Memory live Not reported$/);
  assert.doesNotMatch(tiles({ ok: true, resources: resourcesOf({ ...CORE, memory: { ...CORE.memory, note: "free is the kernel's estimate (MemAvailable)" } }) })[1], /Mac/);
  // Two disks: each labelled; one failed reads Not reported; a database in memory isn't shown.
  const two = tiles({ ok: true, resources: resourcesOf({ ...CORE, storage: [
    { holds: ["openrig-home"], paths: ["/a"], totalBytes: 512 * GB, availableBytes: 298 * GB, unavailable: null },
    { holds: ["database"], paths: ["/b"], totalBytes: null, availableBytes: null, unavailable: "statfs-failed", detail: "x" }] }) });
  assert.deepEqual(two.slice(2), ["Storage · OpenRig's home live 214 GB of 512 GB used", "Storage · Database live Not reported"]);
  const mem2 = tiles({ ok: true, resources: resourcesOf({ ...CORE, storage: [{ holds: ["openrig-home"], paths: ["/a"], totalBytes: 512 * GB, availableBytes: 298 * GB, unavailable: null },
    { holds: ["database"], paths: [null], totalBytes: null, availableBytes: null, unavailable: "in-memory-database" }] }) });
  assert.equal(mem2.length, 3); assert.equal(mem2[2], "Storage live 214 GB of 512 GB used");
  // An older OpenRig on that machine: the one line. Reading, and a read that failed.
  assert.deepEqual(tiles({ ok: true, resources: resourcesOf({ sampledAt: "x", cpuCount: 8 }) }), ["CPU, memory and storage Not reported. Update OpenRig on this machine to see it."]);
  assert.ok(tiles(undefined).every((x) => /Reading…$/.test(x)));
  assert.ok(tiles({ ok: false }).every((x) => /Not reported$/.test(x)));
  for (const x of tiles({ ok: true, resources: resourcesOf({ ...CORE, cpu: { busyPercent: null, unavailable: "no-cpu-counters" } }) })) assert.doesNotMatch(x, /\b0%|\b0 GB/);
});
