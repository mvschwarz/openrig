// A fleet primary (no Files roots of its own; the one Studio for every machine) reads each paired machine's projects, missions and slices
// through home's Core and its host read-through (GET /api/files/{roots,list,read}?host=<id>), with the same readers Work uses for its own
// folders (server/places/lib/hostfs.mjs). A Studio with folders of its own reads only those, exactly as before. Invented files and Core.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handle, forgetMachineRoots, expireMachineRoots, workRoots, unreadMachines, forgetKeptRows, PAGE, _forgetMissions, setMissionsWait, _forgetProjects } from "../server/places/work.mjs";
import hostfs, { machineBase, machinePathOf, setMachineReads, expireReads, machineDown, setReadMs, HUNG_MS, forgetReads, PER_MACHINE, throttle, keptTexts, TEXT_KEEP_MAX, noteMachineRead } from "../server/places/lib/hostfs.mjs";
import { setKeptWrite, KEPT_WRITE_MS } from "../server/places/lib/kept-answers.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); forgetMachineRoots(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const project = (id, name = id) => `schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: ${id}\n  name: ${name}\n`;
const SERVICE = "---\nid: OPS.1\nintent: \"Every agent has a working model account.\"\nworkshape: service\nowner: \"owner@example\"\n---\n\n# Accounts\n";
const SLICE = "---\nid: OPS.1.1\nworkshape: service\n---\n# Claude pool\n";
// The paired machine's shared folder "workspace", as its Core lists and reads it.
const STATION_B = { "projects/ops/project.yaml": project("ops", "Shop Ops"), "projects/ops/missions/accounts/SPEC.md": SERVICE, "projects/ops/missions/accounts/slices/claude-pool/SPEC.md": SLICE };

/** A home Core that has one machine paired ("station-b") sharing STATION_B under "workspace"; every read through it is recorded. */
function core(files = STATION_B, { machine = "station-b" } = {}) {
  const seen = [];
  const entriesAt = (rel) => {
    const pre = rel ? `${rel}/` : "", names = new Map();
    for (const [p, s] of Object.entries(files)) if (p.startsWith(pre)) { const rest = p.slice(pre.length), [first, ...more] = rest.split("/"); names.set(first, more.length ? { type: "dir", size: null } : { type: "file", size: Buffer.byteLength(s) }); }
    return names.size ? [...names].map(([name, e]) => ({ name, ...e, mtime: "2026-12-14T12:00:00.000Z" })) : null;
  };
  const daemon = async (u) => {
    seen.push(u);
    const url = new URL(u, "http://invented"), q = (k) => url.searchParams.get(k) ?? "";
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: machine, transport: "http", name: "Station B" }] } };
    if (url.pathname === "/api/files/roots" && q("host") === machine) return { status: 200, body: { roots: [{ name: "workspace", path: "/Users/someone/world" }] } };
    if (url.pathname === "/api/files/list" && q("host") === machine && q("root") === "workspace") {
      const e = entriesAt(q("path")); return e ? { status: 200, body: { entries: e } } : { status: 404, body: { error: "not_found" } };
    }
    if (url.pathname === "/api/files/read" && q("host") === machine && q("root") === "workspace") {
      const t = files[q("path")]; return typeof t === "string" ? { status: 200, body: { content: t, binary: false, truncated: false, absolutePath: `/Users/someone/world/${q("path")}` } } : { status: 404, body: { error: "not_found" } };
    }
    if (url.pathname === "/api/queue/list") return { status: 200, body: [] };
    return { status: 200, body: [] };
  };
  return { daemon, seen };
}
async function get(cfg, daemon, p, q = "") {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work${p}${q ? `?${q}` : ""}` }, {}, { path: p, viewer: { owner: true, entityId: "maya" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon });
  return body;
}
const data = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "work-machine-folders-")); dirs.push(d); return d; };

test("a fleet primary (no folders of its own) lists a paired machine's project, its missions and slices, read through home's Core", async () => {
  const { daemon, seen } = core();
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, ["ops"]);
  const ms = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(ms.ok, true, ms.why); assert.equal(ms.title, "Shop Ops");
  assert.deepEqual(ms.missions.map((/** @type {any} */ m) => [m.id, m.workshape, m.slices.map((/** @type {any} */ s) => s.key)]), [["accounts", "service", ["claude-pool"]]]);
  // A file it names opens in Files as that machine's folder; no path of the machine's own ever leaves this server.
  assert.deepEqual(ms.missions[0].folder?.root, "m:station-b:workspace");
  assert.doesNotMatch(JSON.stringify(ms), /\/Users\/someone/);
  // Every read went through the read-through, by host; nothing was written.
  assert.ok(seen.some((u) => u.startsWith("/api/files/roots?host=station-b")));
  assert.ok(seen.filter((u) => u.startsWith("/api/files/")).every((u) => /[?&]host=station-b\b/.test(u)), seen.join("\n"));
  const plan = await get(cfg, daemon, "/plan", "project=ops&mission=accounts");
  assert.equal(plan.ok, true, plan.why); assert.equal(plan.mission.title, "Accounts");
  // Its work is that machine's: the mission's queue reads ask it by host, never this Core's own (empty) queue.
  const queueReads = seen.filter((u) => u.startsWith("/api/queue/list") && /mission%3Aaccounts|mission:accounts/.test(decodeURIComponent(u)));
  assert.ok(queueReads.length && queueReads.every((u) => /[?&]host=station-b\b/.test(u)), queueReads.join("\n"));
});

test("a Studio with folders of its own reads only those: a paired machine's folders are never asked", async () => {
  const { daemon, seen } = core();
  const own = data();
  fs.mkdirSync(path.join(own, "missions", "local", "slices", "one"), { recursive: true });
  fs.writeFileSync(path.join(own, "project.yaml"), project("mine"));
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "own-folders", roots: { work: own } };
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, ["mine"]);
  assert.equal(seen.some((u) => u.startsWith("/api/files/")), false, seen.join("\n"));
});

test("a fleet primary's projects read says which machine holds each project, so the sidebar can name the machines it's still reading", async () => {
  const { daemon } = core();
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-homes", roots: {} };
  const list = await get(cfg, daemon, "/projects");
  assert.deepEqual(list.projects, ["ops"]);
  assert.deepEqual(list.machines, [{ id: "station-b", name: "Station B", projects: ["ops"] }]);
  // A Studio with folders of its own reads only those: no machines.
  const own = data();
  fs.writeFileSync(path.join(own, "project.yaml"), project("mine"));
  const mine = await get({ daemon: "http://invented", dataDir: data(), daemonId: "own-homes", roots: { work: own } }, daemon, "/projects");
  assert.deepEqual(mine.projects, ["mine"]); assert.equal("machines" in mine, false);
  // A machine that couldn't be read is named with its id too, so the sidebar never counts it as still being read.
  const down = async (u) => (/^\/api\/files\//.test(u) ? { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } } : daemon(u));
  expireReads(); expireMachineRoots();
  const out = await get(cfg, down, "/projects");
  assert.equal(out.machinesUnread?.[0]?.id, "station-b"); assert.equal(out.machinesUnread?.[0]?.name, "Station B");
});

test("a fleet primary whose machines share nothing says Studio can't read project folders, as before", async () => {
  const { daemon } = core({}, { machine: "empty-box" });
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "shares-nothing", roots: {} };
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, []);
});

test("hostfs: a machine path never leaves its folder; binary and truncated reads are errors, never partial text; other paths are this disk's", async () => {
  const answers = (u) => {
    const url = new URL(u, "http://x"), p = url.searchParams.get("path");
    if (url.pathname === "/api/files/list") return { status: 200, body: { entries: [{ name: "a.md", type: "file", size: 3 }, { name: "pic.png", type: "file", size: 9 }, { name: "big.md", type: "file", size: 9 }, { name: "link", type: "other", size: null }] } };
    if (p === "a.md") return { status: 200, body: { content: "# a", binary: false, truncated: false } };
    if (p === "pic.png") return { status: 200, body: { content: "", binary: true } };
    if (p === "big.md") return { status: 200, body: { content: "# part", truncated: true } };
    return { status: 404, body: {} };
  };
  setMachineReads(async (u) => answers(u));
  const base = machineBase("box-hfs", "shared");
  assert.equal(machinePathOf(`${base}/../../../etc/passwd`), null, "a .. that leaves the machine folders altogether is no path");
  // A .. into another folder is that folder's path, as on this disk; Work's containment check (realInside) then decides, against its roots.
  assert.deepEqual(machinePathOf(`${base}/../other/a.md`), { machine: "box-hfs", root: "other", rel: "a.md" });
  assert.equal(machinePathOf(`${base}/a.md`)?.rel, "a.md");
  assert.equal(await hostfs.readFile(`${base}/a.md`, "utf8"), "# a");
  await assert.rejects(hostfs.readFile(`${base}/pic.png`, "utf8"), { code: "ENOENT" });
  await assert.rejects(hostfs.readFile(`${base}/big.md`, "utf8"), { code: "ENOENT" });
  const names = (await hostfs.readdir(base, { withFileTypes: true })).map((e) => [e.name, e.isDirectory(), e.isFile()]);
  assert.deepEqual(names, [["a.md", false, true], ["pic.png", false, true], ["big.md", false, true], ["link", false, false]], "a link is neither, as a local readdir says");
  assert.equal((await hostfs.stat(`${base}/a.md`)).size, 3);
  // This machine's own disk: exactly node:fs.
  const d = data(); fs.writeFileSync(path.join(d, "x.txt"), "local");
  assert.equal(await hostfs.readFile(path.join(d, "x.txt"), "utf8"), "local");
  assert.equal(await hostfs.realpath(d), fs.realpathSync(d));
});

test("the files bridge reads a paired machine's folder by host for an app: roots?host=, tree and read cross; with a Core that doesn't carry them, raw, versions, earlier versions and writes are refused", async (t) => {
  const { createHost } = await import("../server/host.mjs");
  const http = await import("node:http");
  // The machine list is kept 15 s per process (machines.mjs), so this uses the machine the first test listed.
  const { daemon } = core(STATION_B);
  const fetchImpl = async (u, init = {}) => {
    const url = new URL(String(u));
    if (!url.pathname.startsWith("/api/")) return new Response("{}", { status: 404 });
    // A Core that carries only roots, list and read to another machine (as before files writes crossed): its read-through refuses the rest.
    if (/^\/api\/files\/(asset|versions|write)$/.test(url.pathname)) return new Response(JSON.stringify({ error: "read_through_path_not_allowed" }), { status: 403, headers: { "content-type": "application/json" } });
    const r = await daemon(url.pathname + url.search);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: { "content-type": "application/json" } });
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Shop", lead: null, customer: null, owner: { name: "Owner" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
  const call = (p, init = {}) => fetch(base + p, { redirect: "manual", ...init });
  // Bare roots: this machine's own folders, unchanged (none here); the Files place lists paired machines itself.
  assert.deepEqual(await (await call("/api/studio/files/roots")).json(), { ok: false, why: "No folders are shared on this machine.", none: true });
  // roots?host=: that machine's shared folders, as ids an app reads with tree and read.
  assert.deepEqual(await (await call("/api/studio/files/roots?host=station-b")).json(), { roots: [{ id: "m:station-b:workspace", name: "workspace" }] });
  const tree = await (await call("/api/studio/files/tree?root=m%3Astation-b%3Aworkspace&path=projects/ops")).json();
  assert.deepEqual(tree.entries.map((e) => [e.name, e.dir]), [["project.yaml", false], ["missions", true]]);
  const read = await (await call("/api/studio/files/read?root=m%3Astation-b%3Aworkspace&path=projects/ops/project.yaml")).json();
  assert.match(read.text, /id: ops/); assert.doesNotMatch(JSON.stringify(read), /\/Users\/someone/);
  // That Core doesn't carry raw bytes: said as needing a newer OpenRig, never as a file that isn't there.
  const raw = await call("/api/studio/files/raw?root=m%3Astation-b%3Aworkspace&path=projects/ops/project.yaml");
  assert.equal(raw.status, 409); assert.match((await raw.json()).why, /need a newer OpenRig/);
  // Search and earlier versions are this machine's own folders only.
  assert.equal((await call("/api/studio/files/search?root=m%3Astation-b%3Aworkspace&q=project")).status, 404);
  const vers = await call("/api/studio/files/versions?root=m%3Astation-b%3Aworkspace&path=projects/ops/project.yaml");
  assert.equal(vers.status, 409); assert.match((await vers.json()).why, /need a newer OpenRig/, "that Core doesn't carry versions: said, never empty");
  // An earlier version is never read across: Core's read would answer the file as it is now, as if it were that version.
  const byRev = await call(`/api/studio/files/read?root=m%3Astation-b%3Aworkspace&path=projects/ops/project.yaml&rev=${"a".repeat(40)}`);
  assert.equal(byRev.status, 400); assert.match((await byRev.json()).why, /Earlier versions aren't read across machines yet/);
  // A write is refused: by Studio's own write checks first, and by the bridge if it gets that far.
  assert.ok([403, 405].includes((await call("/api/studio/files/write?root=m%3Astation-b%3Aworkspace&path=x.md", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status));
});

test("a save to a paired machine's folder goes to its Core by the version it was read at, naming who saved it from this Studio's sign-in", async (t) => {
  const { createHost } = await import("../server/host.mjs");
  const http = await import("node:http");
  const { daemon } = core(STATION_B);
  const posts = [];
  const fetchImpl = async (u, init = {}) => {
    const url = new URL(String(u)), json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/files/roots" && url.searchParams.get("host") === "station-b") return json(200, { roots: [{ name: "workspace", writes: true, studioFiles: true, versioned: true }] });
    if (url.pathname === "/api/files/asset") return new Response("<script>alert(1)</script>", { status: 200, headers: { "content-type": "text/html", ...(url.searchParams.get("path") === "y.html" ? { "content-security-policy": "default-src 'self'" } : {}) } });
    if (url.pathname === "/api/files/write" && init.method === "POST") { posts.push({ url: url.pathname + url.search, headers: init.headers, body: JSON.parse(init.body) }); return json(200, { ok: true, mtime: 1765846900000, rev: "c".repeat(40) }); }
    if (!url.pathname.startsWith("/api/")) return new Response("{}", { status: 404 });
    const r = await daemon(url.pathname + url.search);
    return json(r.status, r.body ?? {});
  };
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "tok", workspace: "Shop", lead: null, customer: null, owner: { name: "Owner" }, person: "owner1", writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  const h = await createHost(cfg, { fetchImpl }); const s = http.createServer(h);
  await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  const base = `http://127.0.0.1:${s.address().port}`; cfg.port = s.address().port;
  assert.deepEqual(await (await fetch(`${base}/api/studio/files/roots?host=station-b`)).json(), { roots: [{ id: "m:station-b:workspace", name: "workspace", writes: true, versioned: true }] });
  // This Studio's own folders are read only here (writes: false); another machine's shared folder takes the save its Core says it takes.
  const r = await fetch(`${base}/api/studio/files/write`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ root: "m:station-b:workspace", path: "projects/ops/project.yaml", content: "id: ops\n", baseMtime: 1765846800000 }) });
  const rb = await r.json(); assert.equal(r.status, 200, JSON.stringify(rb)); assert.deepEqual(rb, { ok: true, mtime: 1765846900000, rev: "c".repeat(40) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, "/api/files/write?host=station-b");
  assert.deepEqual(posts[0].body, { root: "workspace", path: "projects/ops/project.yaml", content: "id: ops\n", baseMtime: 1765846800000 });
  assert.equal(posts[0].headers["x-openrig-by"], '{"person":"owner1"}', "who saved it, from this Studio's sign-in");
  assert.equal(posts[0].headers.authorization, "Bearer tok");
  // Another machine's bytes answered as a page under a picture's name are a picture here (typed by name, nosniff): never run as a page.
  const pic = await fetch(`${base}/api/studio/files/raw?root=m%3Astation-b%3Aworkspace&path=x.png`);
  assert.equal(pic.status, 200); assert.equal(pic.headers.get("content-type"), "image/png"); assert.equal(pic.headers.get("x-content-type-options"), "nosniff");
  // A page with a policy of its own gets this Studio's sandbox instead: the far policy never decides how this origin runs it.
  const own = await fetch(`${base}/api/studio/files/raw?root=m%3Astation-b%3Aworkspace&path=y.html`);
  const ownCsp = String(own.headers.get("content-security-policy"));
  assert.match(ownCsp, /^sandbox allow-scripts allow-forms allow-modals; frame-ancestors 'self'$/, ownCsp);
  // This machine's own folders still go to this machine's Files (none here, and writes are off): never to another machine.
  const mine = await fetch(`${base}/api/studio/files/write`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify({ root: "workspace", path: "a.md", content: "x", baseMtime: 1 }) });
  assert.notEqual(mine.status, 200); assert.equal(posts.length, 1);
});

test("a paired machine out of reach: Work keeps its projects as last read and says so, never silently gone; never read, it names the machine", async () => {
  let down = false;
  const { daemon: up } = core();
  const daemon = async (u) => (down && /^\/api\/files\//.test(u) ? { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } } : up(u));
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "outage", roots: {} };
  const good = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(good.ok, true, good.why); assert.equal("machinesUnread" in good, false, "read well: nothing said");
  // The machine goes out of reach and the kept reads age past their 30 s.
  down = true; expireReads(); expireMachineRoots();
  const kept = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(kept.ok, true, "its missions as last read, not gone");
  assert.deepEqual(kept.missions.map((m) => m.id), ["accounts"]);
  assert.equal(kept.machinesUnread?.length, 1); assert.match(kept.machinesUnread[0].name, /\S/); assert.match(String(kept.machinesUnread[0].asOf), /^\d{4}-\d\d-\d\dT/);
  const list = await get(cfg, daemon, "/projects");
  assert.deepEqual(list.projects, ["ops"]); assert.equal(list.machinesUnread?.length, 1);
  // Back in reach: read well again, nothing said.
  down = false; expireReads(); expireMachineRoots();
  assert.equal("machinesUnread" in (await get(cfg, daemon, "/plan", "project=ops&missions=1")), false);
  // Never read before it went out of reach: the plan names the machine, never "no project folders here".
  forgetMachineRoots(); down = true;
  const never = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(never.ok, false); assert.match(never.why, /^Couldn't read .+ just now, so its plans can't be shown\.$/);
  assert.doesNotMatch(never.why, /project folders here/);
});

test("Work's sidebar says a machine it couldn't read, with when its projects are from, or that they aren't shown", async () => {
  const { WKWORDS } = await import("../web/places/work/list.mjs");
  assert.equal(WKWORDS.machineUnread("Mac mini", "2:03 AM"), "Couldn't read Mac mini just now. Its projects are shown as of 2:03 AM.");
  assert.equal(WKWORDS.machineUnread("Mac mini", ""), "Couldn't read Mac mini just now, so its projects aren't shown.");
  const src = fs.readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /unread = Array\.isArray\(r\?\.machinesUnread\)/, "the sidebar takes the projects read's unread machines");
  // Its own short row where its projects would be, the whole sentence in the row's title.
  assert.match(src, /data-machine-unread title=\$\{u\.older \? WKWORDS\.machineOlder\(u\.name\) : WKWORDS\.machineUnread\(u\.name, at\)\}/);
  assert.match(src, /const at = u\.asOf && !u\.older \? hhmm\(u\.asOf\) : "";/);
});

test("one classification of a failed machine read, shared by Files, Work and the files bridge", async () => {
  const { readFailureOf } = await import("../server/places/machinefiles.mjs");
  const cases = [
    [null, "unreachable"], [{ status: 0 }, "unreachable"], [{ status: 504, body: {} }, "unreachable"],
    [{ status: 502, body: { failureClass: "unreachable" } }, "unreachable"],
    [{ status: 502, body: { failureClass: "auth-failed" } }, "refused"],
    [{ status: 403, body: { error: "read_through_path_not_allowed" } }, "older"],
    [{ status: 503, body: { error: "files_routes_unavailable" } }, "none"],
    [{ status: 404, body: { error: "not_found" } }, "answer"], [{ status: 400, body: { error: "path_escape" } }, "answer"]];
  for (const [r, want] of cases) assert.equal(readFailureOf(r), want, JSON.stringify(r));
  // Work's reader counts the first three as "couldn't read" (keeping the last good answer), never a machine's own no.
  assert.deepEqual(cases.map(([r]) => machineDown(r)), ["unreachable", "unreachable", "unreachable", "unreachable", "refused", "older", null, null, null]);
});

test("a paired machine whose OpenRig doesn't carry files across is said as needing a newer OpenRig, never silently empty", async () => {
  forgetMachineRoots();
  const { daemon: up } = core();
  const daemon = async (u) => (/^\/api\/files\//.test(u) ? { status: 403, body: { error: "read_through_path_not_allowed" } } : up(u));
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "older", roots: {} };
  const list = await get(cfg, daemon, "/projects");
  assert.deepEqual(list.projects, []);
  assert.equal(list.machinesUnread?.[0]?.older, true);
  const plan = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.match(plan.why, /needs a newer OpenRig to show its plans here\.$/);
  const { WKWORDS } = await import("../web/places/work/list.mjs");
  assert.equal(WKWORDS.machineOlder("Mac mini"), "Mac mini needs a newer OpenRig to show its projects here.");
});

test("a machine that hangs costs one wait: after a read runs out of time, its next reads fail at once for a while", async () => {
  forgetReads(); setReadMs(60);
  let asked = 0;
  setMachineReads(() => { asked++; return new Promise(() => {}); });   // never answers
  const base = machineBase("hangbox", "shared");
  const t0 = Date.now();
  await assert.rejects(hostfs.readFile(`${base}/a.md`, "utf8"));
  await assert.rejects(hostfs.readFile(`${base}/b.md`, "utf8"));
  await assert.rejects(hostfs.readdir(`${base}/sub`));
  assert.equal(asked, 1, "only the first read waited; the rest failed at once");
  assert.ok(Date.now() - t0 < 60 * 3, "never one wait per read");
  assert.ok(HUNG_MS >= 10_000, "it's left alone long enough to matter");
  setReadMs(8000); forgetReads();
});

test("a mission page on a paired machine reads the project's missions at once, never one after another", async () => {
  // Twelve missions; the page asks for one recorded only by its SPEC id (an alias), so every mission folder must be checked. Each read
  // crosses to the machine (here 40 ms): one after another that's a dozen waits per kind of read, which kept a real page loading for a minute.
  const files = { "projects/ops/project.yaml": project("ops", "Shop Ops") };
  for (let i = 1; i <= 12; i++) files[`projects/ops/missions/m${i}/SPEC.md`] = `---\nid: M.${i}\n---\n# Mission ${i}\n`;
  files["projects/ops/missions/m7/slices/one/SPEC.md"] = "---\nid: M.7.1\n---\n# One\n";
  const { daemon: inner } = core(files);
  let inflight = 0, peak = 0;
  const daemon = async (u) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 40)); try { return await inner(u); } finally { inflight--; } };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  assert.deepEqual((await get(cfg, daemon, "/projects")).projects, ["ops"]);
  forgetReads(); peak = 0;
  const t0 = Date.now();
  const r = await get(cfg, daemon, "/plan", "project=ops&mission=M.7");
  const took = Date.now() - t0;
  assert.equal(r.ok, true, r.why); assert.deepEqual(r.slices.map((/** @type {any} */ s) => s.key), ["one"]);
  // Together, but never more than PER_MACHINE at once to one machine (a burst through home Core's read-through ran a read out of time and
  // marked the machine hung): overlapping, bounded.
  assert.ok(peak >= 2 && peak <= 6, `the missions are read together, at most 6 at once (peak ${peak})`);
  assert.ok(took < 40 * 24, `a handful of waits, not one per mission (${took} ms)`);
});

test("a machine with no name of its own is said by its id in Work's unread line, never 'Unnamed machine'", async () => {
  const { createMachines } = await import("../server/places/machines.mjs");
  const { daemon: up } = core(STATION_B, { machine: "nameless-box" });
  const daemon = async (u) => (/^\/api\/hosts/.test(u) ? { status: 200, body: { hosts: [{ id: "nameless-box", transport: "http" }] } }
    : /^\/api\/files\//.test(u) ? { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } } : up(u));
  forgetMachineRoots();
  await workRoots({ daemon: "http://invented", dataDir: data(), daemonId: "unnamed", roots: {} }, daemon, { machines: createMachines() });
  const names = unreadMachines().map((u) => u.name);
  assert.ok(names.includes("nameless-box"), JSON.stringify(names)); assert.ok(!names.includes("Unnamed machine"));
});

test("a mission's plan on a fleet primary reads only the named project's missions for their ids, never every project's (each read crosses to the machine)", async () => {
  const other = {};
  for (const m of ["a", "b", "c", "d", "e"]) { other[`projects/other/missions/${m}/mission.yaml`] = `schema: openrig.mission/v0alpha1\nmetadata:\n  id: OTHER.${m}\n`; other[`projects/other/missions/${m}/SPEC.md`] = `# ${m}\n`; }
  const { daemon, seen } = core({ ...STATION_B, "projects/other/project.yaml": project("other"), ...other });
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, "/plan", "project=ops&mission=accounts");
  assert.equal(b.ok, true, b.why); assert.equal(b.mission.id, "accounts");
  const otherReads = seen.filter((u) => u.startsWith("/api/files/read") && decodeURIComponent(u).includes("projects/other/missions/"));
  assert.deepEqual(otherReads, [], "another project's missions aren't read to find this one");
  // Asked by its recorded id, the mission is still found (the scan runs, inside its own project).
  forgetReads();
  const byId = await get(cfg, daemon, "/plan", "project=ops&mission=OPS.1");
  assert.equal(byId.ok, true, byId.why);
});

test("a fleet primary asks the mission's machine for Core's projections: each slice's detail when its Core relays only that, and the diagram's absence said", async () => {
  const files = { ...STATION_B, "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n",
    "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n## Intent\nShip one.\n## Mini-requirements\n1. A thing.\n## Proof contract\n- [ ] It works.\n" };
  const base = core(files);
  const seen = [];
  const daemon = async (/** @type {string} */ u) => {
    seen.push(u);
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    // The paired machine's Core relays a slice's own detail; the slice list, its narrative and the execution view are refused there.
    if (/^\/api\/(scopes|views)/.test(url.pathname)) {
      if (host !== "station-b") return { status: 404, body: { error: "not_found" } };   // home Core: doesn't hold the project
      if (url.pathname === "/api/scopes/slice") return { status: 200, body: { detail: { intent: "Ship one.", miniRequirements: ["A thing."], proofContract: [{ index: 1, text: "It works.", paired: false, drops: [] }], stage: "wip", status: "active", proof: { paired: 0, total: 1 } } } };
      return { status: 403, body: { error: "read_through_refused" } };
    }
    return base.daemon(u);
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(b.ok, true, b.why);
  assert.ok(seen.some((u) => u.startsWith("/api/scopes?") && u.includes("host=station-b")), "the slice list is asked of the mission's machine");
  assert.ok(seen.some((u) => u.startsWith("/api/views/execution") && u.includes("host=station-b")), "so is the execution view");
  assert.deepEqual(b.slices.map((/** @type {any} */ s) => [s.key, s.scope?.stage, s.scope?.total]), [["one", "wip", 1]], "each slice's detail stands in for the refused list");
  assert.match(b.mission.executionWhy, /^This mission's diagram is on Station B and can't be shown here yet\.$/);
  assert.equal(b.mission.execution, undefined);
  const sl = await get(cfg, daemon, "/plan", "project=ops&mission=builder&slice=one");
  assert.equal(sl.slice.scope?.detail?.intent, "Ship one.", "the slice page's Intent / Plan / Delivered come from that machine");
  assert.equal(sl.mission.executionWhy, undefined, "a slice page draws no diagram, so says nothing about it");
});

test("one machine's reads wait their turn past PER_MACHINE, and a read's time starts when it's sent, not while it waits", async () => {
  forgetReads(); setReadMs(80);
  let inflight = 0, peak = 0;
  setMachineReads(async () => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 50)); inflight--; return { status: 200, body: { entries: [] } }; });
  try {
    const base = machineBase("busybox", "shared");
    // Twenty folders listed at once: each takes 50 ms, under the 80 ms limit; queued ones would run out of time if their clock ran while waiting.
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => hostfs.readdir(`${base}/f${i}`)));
    assert.equal(all.length, 20);
    assert.equal(PER_MACHINE, 6); assert.ok(peak <= 6 && peak >= 2, `peak ${peak}`);
    assert.deepEqual((await import("../server/places/lib/hostfs.mjs")).machinesUnread(), [], "nothing ran out of time, so the machine isn't unread");
    // Core reads for that machine share the same turns.
    let n = 0, top = 0; const jobs = Array.from({ length: 20 }, () => throttle("busybox", async () => { n++; top = Math.max(top, n); await new Promise((r) => setTimeout(r, 5)); n--; }));
    await Promise.all(jobs); assert.ok(top <= 6 && top >= 2, `top ${top}`);
  } finally { setReadMs(8000); forgetReads(); }
});

test("a mission whose work list doesn't come back says so, never slices that look untouched", async () => {
  // A mission with nothing else in doubt (its record lists its slices), so the failed read is the reason given.
  const files = { ...STATION_B, "projects/ops/missions/builder/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPS.7\ncomposition:\n  slices:\n    - ref: slices/one/slice.yaml\n",
    "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n", "projects/ops/missions/builder/slices/one/slice.yaml": "kind: slice\n", "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n" };
  const base = core(files);
  let lists = 0;
  const daemon = async (/** @type {string} */ u) => (u.startsWith("/api/queue/list") ? (lists++, { status: 504, body: { error: "read_through_timeout" } }) : base.daemon(u));
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(b.ok, true, b.why);
  assert.equal(lists, 4, "each of the two lists (folder name, recorded id) asked twice: once more after it didn't come back");
  assert.equal(b.itemsKnown, false);
  assert.match(b.itemsWhy, /work couldn't be read just now/);
  // Nothing about who's on a slice is claimed from work that wasn't read: no run (so no owner, no "No one on this"), said as unknown.
  for (const sl of b.slices) { assert.equal(sl.run, null, sl.key); assert.equal(sl.runUnknown, true, sl.key); }
});

test("on a paired machine's mission, a slice's owner is the seat on its open work even though this Studio's roster doesn't list it", async () => {
  const files = { ...STATION_B, "projects/ops/missions/builder/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPS.7\ncomposition:\n  slices:\n    - ref: slices/one/slice.yaml\n",
    "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n", "projects/ops/missions/builder/slices/one/slice.yaml": "kind: slice\n", "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n" };
  const base = core(files);
  const row = (/** @type {string} */ id, /** @type {string} */ to) => ({ qitemId: id, summary: "Build it", state: "in-progress", destinationSession: to, tags: ["project:ops", "mission:builder", "slice:one"], tsUpdated: "2026-12-16T07:00:00Z" });
  const daemon = async (/** @type {string} */ u) => (u.startsWith("/api/queue/list") ? { status: 200, body: [row("qitem-20261216070000-aaaaaaaa", "builder-3@team-x")] } : base.daemon(u));
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(b.ok, true, b.why);
  const one = b.slices.find((/** @type {any} */ s) => s.key === "one");
  assert.equal(one.run.open, 1); assert.deepEqual(one.run.owner, { kind: "agent", name: "builder-3", address: "builder-3@team-x" });
  // A person is never made an owner this way.
  const daemon2 = async (/** @type {string} */ u) => (u.startsWith("/api/queue/list") ? { status: 200, body: [row("qitem-20261216070000-bbbbbbbb", "sam@external")] } : base.daemon(u));
  forgetReads(); forgetKeptRows();   // a fresh read of the work, not the kept rows
  const b2 = await get(cfg, daemon2, "/plan", "project=ops&mission=builder");
  assert.equal(b2.slices.find((/** @type {any} */ s) => s.key === "one").run.owner, null);
});

test("a mission found once isn't searched for again for a few minutes: the next page skips the scan of every project's folders", async () => {
  const other = {}; for (const m of ["a", "b", "c"]) other[`projects/other/missions/${m}/SPEC.md`] = `# ${m}\n`;
  const { daemon, seen } = core({ ...STATION_B, "projects/other/project.yaml": project("other"), ...other });
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  assert.equal((await get(cfg, daemon, "/plan", "project=ops&mission=accounts")).ok, true);
  forgetReads(); seen.length = 0;   // the reads' own 30 s have passed
  assert.equal((await get(cfg, daemon, "/plan", "project=ops&mission=accounts")).ok, true);
  const scans = seen.filter((u) => u.startsWith("/api/files/list") && decodeURIComponent(u).includes("projects/other"));
  assert.deepEqual(scans, [], "the other project's folders aren't listed again");
});

test("an item that lives on a paired machine opens on a fleet primary: its own Core doesn't have it, the machine that does answers the page", async () => {
  const id = "qitem-20261216070000-cccccccc";
  const row = { qitemId: id, summary: "Walk the account page", state: "in-progress", destinationSession: "builder-3@team-x", sourceSession: "coord-lead@team-x",
    tags: ["project:ops", "mission:accounts"], tsCreated: "2026-12-16T06:00:00Z", tsUpdated: "2026-12-16T07:00:00Z" };
  const base = core(), asked = [];
  const daemon = async (/** @type {string} */ u) => {
    asked.push(u);
    const url = new URL(u, "http://invented");
    if (url.pathname === `/api/queue/${id}`) return url.searchParams.get("host") === "station-b" ? { status: 200, body: row } : { status: 404, body: { error: "not_found" } };
    if (url.pathname === `/api/queue/${id}/transitions`) return url.searchParams.get("host") === "station-b" ? { status: 403, body: { error: "read_through_refused" } } : { status: 404, body: {} };
    return base.daemon(u);
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, `/item/${id}`);
  assert.equal(b.ok, true, b.why); assert.equal(b.item.id, id); assert.equal(b.item.title, "Walk the account page");
  assert.ok(asked.some((u) => u.startsWith(`/api/queue/${id}?host=station-b`) || u.startsWith(`/api/queue/${id}&host=station-b`) || u === `/api/queue/${id}?host=station-b`), "asked of the paired machine");
  assert.equal(b.historyWhy, "This item's history is on Station B and can't be shown here yet.", "its history is refused there today: said");
  // The machine that has it doesn't answer: the page says where it may be, never the plain dead end.
  const down = await get(cfg, async (u) => (u.startsWith(`/api/queue/${id}`) ? (u.includes("host=station-b") ? { status: 504, body: { error: "read_through_timeout" } } : { status: 404, body: {} }) : base.daemon(u)), `/item/${id}`);
  assert.equal(down.ok, false); assert.equal(down.why, "This item may be on Station B, which couldn't be reached just now. Try again in a minute.");
  // Nowhere: still said plainly.
  const none = await get(cfg, async (u) => (u.startsWith("/api/queue/qitem-") ? { status: 404, body: {} } : base.daemon(u)), "/item/qitem-20261216070000-dddddddd");
  assert.equal(none.ok, false); assert.equal(none.why, "This item isn't available here.");
});

test("a mission's work list that doesn't come back the first time is asked once more, and then reads", async () => {
  const files = { ...STATION_B, "projects/ops/missions/builder/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPS.7\ncomposition:\n  slices:\n    - ref: slices/one/slice.yaml\n",
    "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n", "projects/ops/missions/builder/slices/one/slice.yaml": "kind: slice\n", "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n" };
  const base = core(files), seen = new Map();
  const row = { qitemId: "qitem-20261216070000-ffffffff", summary: "Build it", state: "in-progress", destinationSession: "builder-3@team-x", tags: ["project:ops", "mission:builder", "slice:one"], tsUpdated: "2026-12-16T07:00:00Z" };
  const daemon = async (/** @type {string} */ u) => {
    if (!u.startsWith("/api/queue/list")) return base.daemon(u);
    const n = (seen.get(u) ?? 0) + 1; seen.set(u, n);
    return n === 1 ? { status: 504, body: { error: "read_through_timeout" } } : { status: 200, body: u.includes("mission%3Abuilder") ? [row] : [] };
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const b = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(b.ok, true, b.why); assert.equal(b.itemsKnown, true, b.itemsWhy);
  assert.equal(b.slices.find((/** @type {any} */ s) => s.key === "one").run.owner.name, "builder-3");
});

test("a paired machine's mission work is kept: the next page asks only for what changed since, and merges it by id", async () => {
  const files = { ...STATION_B, "projects/ops/missions/builder/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPS.7\ncomposition:\n  slices:\n    - ref: slices/one/slice.yaml\n",
    "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n", "projects/ops/missions/builder/slices/one/slice.yaml": "kind: slice\n", "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n" };
  const base = core(files), lists = [];
  const row = (/** @type {string} */ id, /** @type {string} */ state, /** @type {string} */ at) => ({ qitemId: id, summary: `Row ${id.slice(-4)}`, state, destinationSession: "builder-3@team-x", tags: ["project:ops", "mission:builder", "slice:one"], tsUpdated: at });
  let rows = [row("qitem-20261216070000-aaaaaaaa", "in-progress", "2026-12-16T07:00:00Z"), row("qitem-20261216070000-bbbbbbbb", "done", "2026-12-16T06:00:00Z")];
  const daemon = async (/** @type {string} */ u) => {
    if (!u.startsWith("/api/queue/list")) return base.daemon(u);
    lists.push(u); const since = new URL(u, "http://x").searchParams.get("updatedSince");
    const mine = u.includes("mission%3Abuilder") ? rows : [];
    return { status: 200, body: since ? mine.filter((r) => r.tsUpdated >= since) : mine };
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const first = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(first.itemsKnown, true, first.itemsWhy); assert.equal(first.slices[0].run.open, 1);
  assert.ok(lists.every((u) => !u.includes("updatedSince")), "the first read is whole");
  // The open row finishes; a new one opens. The next page asks only for what changed since its last read.
  rows = [row("qitem-20261216070000-aaaaaaaa", "done", new Date().toISOString()), rows[1], row("qitem-20261216070000-cccccccc", "pending", new Date().toISOString())];
  lists.length = 0; forgetReads();
  const next = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.ok(lists.length && lists.every((u) => u.includes("updatedSince")), "a delta read");
  // The cut is on Core's clock (the newest row read, 07:00:00Z), less a minute, never this host's clock.
  assert.ok(lists.some((u) => decodeURIComponent(u).includes("updatedSince=2026-12-16T06:59:00.000Z")), lists.join(" "));
  assert.equal(next.itemsKnown, true); assert.equal(next.slices[0].run.open, 1, "the finished row closed, the new one open");
  assert.deepEqual(next.items.map((/** @type {any} */ i) => i.id).sort(), ["qitem-20261216070000-aaaaaaaa", "qitem-20261216070000-bbbbbbbb", "qitem-20261216070000-cccccccc"]);
  // A delta that doesn't come back is unread, never the kept rows passed off as current.
  lists.length = 0; forgetReads();
  const down = await get(cfg, async (u) => (u.startsWith("/api/queue/list") ? { status: 504, body: {} } : base.daemon(u)), "/plan", "project=ops&mission=builder");
  assert.equal(down.itemsKnown, false);
});

test("a mission whose work fills a whole page is kept too, as the newest page: the next read asks only for what changed", async () => {
  forgetKeptRows();
  const files = { ...STATION_B, "projects/ops/missions/builder/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: OPS.7\ncomposition:\n  slices:\n    - ref: slices/one/slice.yaml\n",
    "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n", "projects/ops/missions/builder/slices/one/slice.yaml": "kind: slice\n", "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n" };
  const base = core(files), lists = [];
  const at = (/** @type {number} */ n) => new Date(Date.UTC(2026, 11, 10) + n * 60_000).toISOString();
  const row = (/** @type {number} */ n, state = "done", when = at(n)) => ({ qitemId: `qitem-20261210000000-${String(n).padStart(8, "0")}`, summary: `Row ${n}`, state, destinationSession: "builder-3@team-x", tags: ["project:ops", "mission:builder", "slice:one"], tsUpdated: when });
  // Core holds PAGE + 5 rows for the mission; a whole read answers the newest PAGE.
  let all = Array.from({ length: PAGE + 5 }, (_, i) => row(i));
  const daemon = async (/** @type {string} */ u) => {
    if (!u.startsWith("/api/queue/list")) return base.daemon(u);
    lists.push(u); const since = new URL(u, "http://x").searchParams.get("updatedSince");
    const mine = (u.includes("mission%3Abuilder") ? all : []).filter((r) => !since || r.tsUpdated >= since);
    return { status: 200, body: [...mine].sort((a, b) => b.tsUpdated.localeCompare(a.tsUpdated)).slice(0, PAGE) };
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const first = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.equal(first.items.length, PAGE); assert.match(first.itemsWhy ?? first.relatedWhy ?? "", /limit/);
  // One new open row; the next page asks only for what changed, and shows the same newest page Core would: the new row in, the oldest out.
  all = [...all, row(PAGE + 10, "in-progress", new Date().toISOString())];
  lists.length = 0; forgetReads();
  const next = await get(cfg, daemon, "/plan", "project=ops&mission=builder");
  assert.ok(lists.length && lists.every((u) => u.includes("updatedSince")), `a delta read, not the whole page again: ${lists.join(" ")}`);
  assert.equal(next.items.length, PAGE);
  const ids = new Set(next.items.map((/** @type {any} */ i) => i.id));
  assert.ok(ids.has(row(PAGE + 10).qitemId), "the new row is in"); assert.ok(!ids.has(row(5).qitemId), "the oldest of the page left");
  assert.equal(next.slices[0].run.open, 1);
});

test("the overview's read and the sidebar's, opened together, read a project once: the page's 'now' joins the read on its way", async () => {
  _forgetMissions(); forgetKeptRows();
  const base = core(), lists = [];
  const daemon = async (/** @type {string} */ u) => { if (u.startsWith("/api/queue/list")) { lists.push(u); await new Promise((r) => setTimeout(r, 20)); return { status: 200, body: [] }; } return base.daemon(u); };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
  const one = await get(cfg, daemon, "/plan", "project=ops&missions=1");   // the first read, alone: how many work reads a project takes
  assert.equal(one.ok, true, one.why); const each = lists.length; assert.ok(each > 0);
  // With nothing kept, the sidebar's served ask and the overview's own read at once (Work opening): the sidebar's ask starts
  // ONE read and the overview's joins it rather than reading beside it.
  _forgetMissions(); forgetKeptRows(); lists.length = 0;
  const [side, page] = await Promise.all([get(cfg, daemon, "/plan", "project=ops&missions=1&served=1"), get(cfg, daemon, "/plan", "project=ops&missions=1")]);
  assert.equal(side.ok, true); assert.equal(page.ok, true);
  assert.equal(lists.length, each, `one read of the project's work, not two: ${lists.length} vs ${each}`);
  assert.equal(page.servedAt, undefined, "the page's answer is read now, never served");
});

test("a bounded missions read answers 'still reading' before the web front's cut, and asking again gets that same read", async () => {
  _forgetMissions(); forgetKeptRows(); setMissionsWait(10);
  try {
    const base = core(), lists = [];
    const daemon = async (/** @type {string} */ u) => { if (u.startsWith("/api/queue/list")) { lists.push(u); await new Promise((r) => setTimeout(r, 80)); return { status: 200, body: [] }; } return base.daemon(u); };
    const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-primary", roots: {} };
    const first = await get(cfg, daemon, "/plan", "project=ops&missions=1&bounded=1");
    assert.deepEqual([first.ok, first.reading], [false, true], "past the wait: still reading, not a failure");
    // Asked again (as Work does) until the answer comes: each ask joins the same read, never a second one.
    let again = first, asks = 0;
    while (again.reading && asks++ < 200) again = await get(cfg, daemon, "/plan", "project=ops&missions=1&bounded=1&join=1");
    assert.equal(again.ok, true, again.why); assert.equal(again.servedAt, undefined); assert.ok(asks >= 1);
    const alone = lists.length; _forgetMissions(); forgetKeptRows(); lists.length = 0;
    await get(cfg, daemon, "/plan", "project=ops&missions=1");
    assert.equal(alone, lists.length, `one read's work reads in all (${alone}), however many asks`);
    // Without bounded (the read just above), the request waits for the read as before: never "still reading".
  } finally { setMissionsWait(45_000); }
});

// Work's overview made ~540 relayed calls on every load after 30 s (272 file reads and 114 slice projections among them). A file's
// text is kept while its folder's listing shows the same size and time, and a slice's projection while its folder's listing is unchanged
// (at most SCOPE_KEEP_MS); a machine whose Core doesn't relay a mission's slice list isn't asked for it again for a while.
test("a fleet overview read again after 30 s asks the machine only for its listings: unchanged files and slice projections are kept", async () => {
  const { SCOPE_KEEP_MS } = await import("../server/places/lib/scope-read.mjs");
  const files = { ...STATION_B, "projects/ops/missions/builder/SPEC.md": "---\nid: OPS.7\n---\n# Builder\n",
    "projects/ops/missions/builder/slices/one/SPEC.md": "---\nid: OPS.7.1\n---\n# One\n## Intent\nShip one.\n" };
  const base = core(files);
  const seen = [];
  const daemon = async (/** @type {string} */ u) => {
    seen.push(u);
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    if (/^\/api\/scopes/.test(url.pathname)) {
      if (host !== "station-b") return { status: 404, body: { error: "not_found" } };
      if (url.pathname === "/api/scopes/slice") return { status: 200, body: { detail: { intent: "Ship one.", miniRequirements: [], proofContract: [{ index: 1, text: "It works.", paired: false, drops: [] }], stage: "wip", status: "active", proof: { paired: 0, total: 1 } } } };
      return { status: 403, body: { error: "read_through_refused" } };
    }
    return base.daemon(u);
  };
  const cfg = { daemon: "http://invented", dataDir: data(), daemonId: "fleet-kept", roots: {} };
  const of = (/** @type {string} */ p) => seen.filter((u) => u.startsWith(p)).length;
  const first = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(first.ok, true, first.why);
  assert.ok(of("/api/files/read") > 0 && of("/api/scopes/slice") > 0 && of("/api/scopes?") > 0, seen.join("\n"));
  // 30 s later, nothing changed: listings only. No file read, no slice projection, and the unrelayed slice list isn't asked again.
  seen.length = 0; expireReads(); _forgetMissions();
  const again = await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.equal(again.ok, true, again.why);
  assert.deepEqual(again.missions.map((/** @type {any} */ m) => [m.id, m.slices.map((/** @type {any} */ s) => [s.key, s.scope?.stage])]), first.missions.map((/** @type {any} */ m) => [m.id, m.slices.map((/** @type {any} */ s) => [s.key, s.scope?.stage])]));
  assert.ok(of("/api/files/list") > 0, "the listings are read again");
  assert.equal(of("/api/files/read"), 0, "an unchanged file isn't read again");
  assert.equal(of("/api/scopes/slice"), 0, "an unchanged slice's projection isn't asked again");
  assert.equal(of("/api/scopes?"), 0, "nor the slice list its Core doesn't relay");
  // A changed file (its listing's size moves) is read again, and its slice's projection asked again.
  files["projects/ops/missions/builder/slices/one/SPEC.md"] += "## Mini-requirements\n1. A thing.\n";
  seen.length = 0; expireReads(); _forgetMissions();
  await get(cfg, daemon, "/plan", "project=ops&missions=1");
  assert.ok(seen.some((u) => u.startsWith("/api/files/read") && decodeURIComponent(u).includes("slices/one/SPEC.md")), "the changed SPEC is read");
  assert.equal(of("/api/scopes/slice"), 1, "its slice's projection is asked again");
  // Past SCOPE_KEEP_MS a projection is asked again even unchanged (an in-place proof edit doesn't move the folder's listing).
  const realNow = Date.now; Date.now = () => realNow() + SCOPE_KEEP_MS + 1;
  try {
    seen.length = 0; expireReads(); _forgetMissions();
    await get(cfg, daemon, "/plan", "project=ops&missions=1");
    assert.equal(of("/api/scopes/slice"), 1, "asked again after its keep");
    assert.equal(of("/api/scopes?"), 1, "and the slice list, once its wait is over");
  } finally { Date.now = realNow; }
});

// Kept texts are bounded by size too: a file over TEXT_KEEP_MAX is never kept (read each time its 30 s are up), and the kept
// total is counted, so a fleet of large Markdown files can't hold hundreds of MB in Studio.
test("a kept text is bounded: a file over TEXT_KEEP_MAX is read again every time; small ones are kept and counted", async () => {
  forgetReads();
  const big = "x".repeat(TEXT_KEEP_MAX + 1), small = "# Small\n";
  const asked = [];
  setMachineReads(async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), p = url.searchParams.get("path") ?? "";
    asked.push(`${url.pathname} ${p}`);
    if (url.pathname === "/api/files/list") return { status: 200, body: { entries: [{ name: "BIG.md", type: "file", size: big.length, mtime: "2026-12-16T10:00:00.000Z" }, { name: "SMALL.md", type: "file", size: small.length, mtime: "2026-12-16T10:00:00.000Z" }] } };
    if (url.pathname === "/api/files/read") return { status: 200, body: { content: p.endsWith("BIG.md") ? big : small, binary: false, truncated: false } };
    return { status: 404, body: {} };
  });
  try {
    const base = machineBase("sizebox", "shared");
    for (let i = 0; i < 3; i++) {
      assert.equal(await hostfs.readFile(`${base}/BIG.md`, "utf8"), big); assert.equal(await hostfs.readFile(`${base}/SMALL.md`, "utf8"), small);
      expireReads();
    }
    const reads = (/** @type {string} */ n) => asked.filter((x) => x === `/api/files/read ${n}`).length;
    assert.equal(reads("BIG.md"), 3, "over the size: read each time");
    assert.equal(reads("SMALL.md"), 1, "small and unchanged: read once");
    assert.deepEqual(keptTexts(), { n: 1, bytes: small.length });
  } finally { setMachineReads(null); forgetReads(); }
});

test("a projects list scanned with a machine unread stays partial when that machine is read well later: said, and not kept for the next start", async () => {
  const { daemon: a } = core(STATION_B, { machine: "station-a" });
  let bDown = true;
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-a", transport: "http", name: "Station A" }, { id: "station-b", transport: "http", name: "Station B" }] } };
    if (host === "station-b") return bDown ? { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } } : { status: 200, body: { roots: [] } };
    return a(u);
  };
  const dataDir = data(), cfg = { daemon: "http://invented", dataDir, daemonId: "partial-scan", roots: {} }, wait = KEPT_WRITE_MS;
  const { createMachines } = await import("../server/places/machines.mjs");
  forgetMachineRoots(); _forgetProjects(); setKeptWrite(5);   // no earlier test's machine list, reads or projects scan
  try {
  await workRoots(cfg, daemon, { machines: createMachines() });   // this test's two machines (Station B out of reach)
  const first = await get(cfg, daemon, "/projects", "join=1");
  assert.deepEqual(first.projects, ["ops"]);
  assert.equal(first.machinesUnread?.[0]?.id, "station-b", "the scan couldn't read Station B");
  // Station B is read well by something else (no rescan: the scan's ids are still within their minute).
  bDown = false; noteMachineRead("station-b", true);
  const again = await get(cfg, daemon, "/projects", "join=1");
  assert.deepEqual(again.projects, ["ops"], "the same ids, from the scan that missed Station B");
  assert.equal(again.machinesUnread?.[0]?.id, "station-b", "a later good read doesn't make the partial scan's list complete");
  await new Promise((r) => setTimeout(r, 50));   // past the keep's write wait
  const file = path.join(dataDir, "work-kept.json");
  const keptProjects = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}) : [];
  assert.deepEqual(keptProjects, [], "the partial list isn't kept as the next start's baseline");
  } finally { setKeptWrite(wait); }
});

test("a machine in the roots whose read fails during the scan itself is said as unread, and that partial list isn't kept", async () => {
  const { daemon: a } = core(STATION_B, { machine: "station-a" }), { daemon: b } = core({ "projects/shop/project.yaml": project("shop", "Shop") }, { machine: "station-b" });
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-a", transport: "http", name: "Station A" }, { id: "station-b", transport: "http", name: "Station B" }] } };
    // Station B's folders are found (its roots read well), then its files can't be read while the scan runs.
    if (host === "station-b" && url.pathname !== "/api/files/roots") return { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } };
    return host === "station-b" ? b(u) : a(u);
  };
  const dataDir = data(), cfg = { daemon: "http://invented", dataDir, daemonId: "scan-time-fail", roots: {} }, wait = KEPT_WRITE_MS;
  const { createMachines } = await import("../server/places/machines.mjs");
  forgetMachineRoots(); _forgetProjects(); setKeptWrite(5);
  try {
    const roots = await workRoots(cfg, daemon, { machines: createMachines() });
    assert.ok(Object.keys(roots).some((k) => k.startsWith("m:station-b:")), "Station B is in the roots: its discovery read well");
    const out = await get(cfg, daemon, "/projects", "join=1");
    assert.deepEqual(out.projects, ["ops"]);
    assert.equal(out.machinesUnread?.[0]?.id, "station-b", "the failure during the scan itself is recorded");
    // Station B is read well by something else (no rescan: the ids are still within their minute): the scan's own record keeps it said.
    noteMachineRead("station-b", true);
    const again = await get(cfg, daemon, "/projects", "join=1");
    assert.equal(again.machinesUnread?.[0]?.id, "station-b", "the scan recorded its own failed read, so a later good read doesn't complete its list");
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dataDir, "work-kept.json");
    const keptProjects = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}) : [];
    assert.deepEqual(keptProjects, [], "the partial list isn't kept as the next start's baseline");
  } finally { setKeptWrite(wait); }
});

test("a roots discovery whose machine list couldn't be read: its empty list isn't kept as the next start's", async () => {
  const daemon = async (/** @type {string} */ u) => (new URL(u, "http://invented").pathname === "/api/hosts" ? { status: 500, body: { error: "boom" } } : { status: 404, body: {} });
  const dataDir = data(), cfg = { daemon: "http://invented", dataDir, daemonId: "hosts-fail", roots: {} }, wait = KEPT_WRITE_MS;
  const { createMachines } = await import("../server/places/machines.mjs");
  forgetMachineRoots(); _forgetProjects(); setKeptWrite(5);
  try {
    await workRoots(cfg, daemon, { machines: createMachines() });
    const out = await get(cfg, daemon, "/projects", "join=1");
    assert.deepEqual(out.projects, []);
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dataDir, "work-kept.json");
    const keptProjects = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}) : [];
    assert.deepEqual(keptProjects, [], "no machines listed because the list failed isn't \"no projects\"");
  } finally { setKeptWrite(wait); }
});

test("a projects scan that couldn't read a machine stays partial when that machine is read well while the scan is still running", async () => {
  const { daemon: a } = core(STATION_B, { machine: "station-a" });
  let release = () => {}, listing = false; const gate = new Promise((r) => { release = r; });
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-a", transport: "http", name: "Station A" }, { id: "station-b", transport: "http", name: "Station B" }] } };
    if (host === "station-b") return { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } };
    if (host === "station-a" && url.pathname === "/api/files/list") { listing = true; await gate; }   // Station A's scan held open
    return a(u);
  };
  const dataDir = data(), cfg = { daemon: "http://invented", dataDir, daemonId: "mid-scan", roots: {} }, wait = KEPT_WRITE_MS;
  const { createMachines } = await import("../server/places/machines.mjs");
  forgetMachineRoots(); _forgetProjects(); setKeptWrite(5);
  try {
    await workRoots(cfg, daemon, { machines: createMachines() });   // the roots discovery can't read Station B
    const answer = get(cfg, daemon, "/projects", "join=1");
    for (let i = 0; i < 200 && !listing; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(listing, "Station A's scan is under way");
    noteMachineRead("station-b", true);   // something else reads Station B well, while the scan runs
    release();
    const out = await answer;
    assert.deepEqual(out.projects, ["ops"]);
    assert.equal(out.machinesUnread?.[0]?.id, "station-b", "a machine read well during the scan doesn't make the scan's list complete");
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dataDir, "work-kept.json");
    const keptProjects = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}) : [];
    assert.deepEqual(keptProjects, [], "the partial list isn't kept as the next start's baseline");
  } finally { release(); setKeptWrite(wait); }
});

test("a request scanning roots taken while a machine was unread stays partial when another request finds new roots meanwhile", async () => {
  const { daemon: a } = core(STATION_B, { machine: "station-a" });
  let bDown = true, release = () => {}, holding = false, gateOn = false; const gate = new Promise((r) => { release = r; });
  const daemon = async (/** @type {string} */ u) => {
    const url = new URL(u, "http://invented"), host = url.searchParams.get("host");
    if (url.pathname === "/api/hosts") return { status: 200, body: { hosts: [{ id: "station-a", transport: "http", name: "Station A" }, { id: "station-b", transport: "http", name: "Station B" }] } };
    if (host === "station-b") return bDown ? { status: 502, body: { error: "remote_read_failed", failureClass: "unreachable" } } : { status: 200, body: { roots: [] } };
    if (gateOn && url.pathname === "/api/rigs") { holding = true; await gate; }   // the first request's context read, held open
    return a(u);
  };
  const dataDir = data(), cfg = { daemon: "http://invented", dataDir, daemonId: "roots-handoff", roots: {} }, wait = KEPT_WRITE_MS;
  const { createMachines } = await import("../server/places/machines.mjs");
  forgetMachineRoots(); _forgetProjects(); setKeptWrite(5);
  try {
    await workRoots(cfg, daemon, { machines: createMachines() });   // roots without Station B (it couldn't be read)
    gateOn = true;
    const first = get(cfg, daemon, "/projects", "join=1");   // takes those roots, then waits on its context
    for (let i = 0; i < 200 && !holding; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(holding, "the first request holds the old roots");
    gateOn = false; bDown = false; expireMachineRoots();
    await workRoots(cfg, daemon, { machines: createMachines() });   // another request: new roots, Station B read well
    release();
    const out = await first;
    assert.deepEqual(out.projects, ["ops"]);
    assert.equal(out.machinesUnread?.[0]?.id, "station-b", "the old roots' discovery couldn't read Station B, whatever roots are kept now");
    await new Promise((r) => setTimeout(r, 50));
    const file = path.join(dataDir, "work-kept.json");
    const keptProjects = fs.existsSync(file) ? Object.keys(JSON.parse(fs.readFileSync(file, "utf8")).projects ?? {}) : [];
    assert.deepEqual(keptProjects, [], "the partial list isn't kept as the next start's baseline");
  } finally { release(); setKeptWrite(wait); }
});
