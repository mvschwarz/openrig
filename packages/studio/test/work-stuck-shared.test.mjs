// Work's "unclaimed past its backstop" comes from the host's one shared read of the waiting rows (the read behind /api/live/stuck), so
// Work's lists and mission pages name the same stuck items as Live, and no page pays for a full read of its own. Invented records and an
// invented daemon.
import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { handle as work } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";
const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
const T = ["project:p", "mission:m1"];
// Compact rows, as Work reads them: no waiting view, so no backstop on the row itself.
const ROWS = [
  { qitemId: "qitem-20261220000000-aaaaaaaa", summary: "Waiting long past its backstop", state: "pending", tags: T, destinationSession: "a@x", sourceSession: "b@x", tsCreated: ago(5), tsUpdated: ago(5), pickup: { state: "unclaimed" } },
  { qitemId: "qitem-20261220000000-bbbbbbbb", summary: "Waiting, not yet due", state: "pending", tags: T, destinationSession: "a@x", sourceSession: "b@x", tsCreated: ago(0.1), tsUpdated: ago(0.1), pickup: { state: "unclaimed" } },
  { qitemId: "qitem-20261220000000-cccccccc", summary: "Claimed and gone quiet", state: "in-progress", tags: T, destinationSession: "a@x", sourceSession: "b@x", tsCreated: ago(3), tsUpdated: ago(3), claimedAt: ago(3), pickup: { state: "stalled-after-claim" } },
  { qitemId: "qitem-20261220000000-dddddddd", summary: "Claimed since the shared read", state: "in-progress", tags: T, destinationSession: "a@x", sourceSession: "b@x", tsCreated: ago(4), tsUpdated: ago(0.01), claimedAt: ago(0.01), pickup: { state: "working" } },
];
// The shared read's judgements, as /api/live/stuck gives them: the old waiting row, the stalled claim, and one claimed since that read.
const SHARED = { status: 200, body: { stuck: {
  "qitem-20261220000000-aaaaaaaa": { kind: "unclaimed", since: ago(5), at: ago(0.05) },
  "qitem-20261220000000-cccccccc": { kind: "stalled", since: ago(3), at: ago(0.05) },
  "qitem-20261220000000-dddddddd": { kind: "unclaimed", since: ago(4), at: ago(0.05) } }, at: ago(0.05), more: false } };
const daemon = async (p) => { const u = new URL(p, "http://d");
  if (u.pathname === "/api/queue/list") { let r = ROWS; const st = u.searchParams.get("state"); if (st) r = r.filter((x) => st.split(",").includes(x.state));
    if (u.searchParams.get("activeOnly") === "1") r = r.filter((x) => ["pending", "in-progress", "blocked"].includes(x.state));
    for (const t of u.searchParams.getAll("tag")) r = r.filter((x) => x.tags.includes(t)); return { status: 200, body: r }; }
  return { status: 404, body: null }; };
const cfgOf = () => { const x = fs.mkdtempSync(path.join(os.tmpdir(), "work-stuck-shared-")); dirs.push(x); return { daemon: `http://fake-${path.basename(x)}`, dataDir: path.join(x, "data"), daemonId: "daemon-ws-01", roots: { work: x } }; };
async function list(url, extra) { let body; await work({ method: "GET", url }, {}, { path: "/list", viewer: { owner: true, entityId: "maya" }, daemon, cfg: cfgOf(), json: (_r, _s, b) => { body = b; return true; }, ...extra }); return body; }
const stuckOf = (b) => Object.fromEntries(b.items.map((i) => [i.title, i.stuck?.kind ?? null]));

test("Work's in-flight list takes 'unclaimed past its backstop' from the shared read: the same items Live names", async () => {
  let reads = 0; const b = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: async () => { reads++; return SHARED; } });
  assert.deepEqual(stuckOf(b), { "Waiting long past its backstop": "unclaimed", "Waiting, not yet due": null, "Claimed and gone quiet": "stalled", "Claimed since the shared read": null });
  assert.equal(reads, 1, "one shared read per page");
  assert.ok(!(b.notices ?? []).some((n) => /pickup deadline/.test(n)), "nothing to say when the read answered");
});

test("a tag's list (a project's or a mission's) says the same", async () => {
  const b = await list("http://x/api/places/work/list?mission=m1", { stuckRead: async () => SHARED });
  assert.equal(stuckOf(b)["Waiting long past its backstop"], "unclaimed");
});

test("if the shared read can't answer, Work says it couldn't check, and calls nothing unclaimed", async () => {
  for (const fail of [async () => ({ status: 502, body: { ok: false } }), async () => { throw new Error("down"); }]) {
    const b = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: fail });
    assert.equal(stuckOf(b)["Waiting long past its backstop"], null);
    assert.equal(stuckOf(b)["Claimed and gone quiet"], "stalled", "a stalled claim is on the row itself");
    assert.ok((b.notices ?? []).some((n) => /couldn't check whether open items are past their pickup deadline/.test(n)), JSON.stringify(b.notices));
  }
});

test("a mission's page (its slices and health, which the Missions table counts) takes the shared read too, and says when it couldn't", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-stuck-plan-")); dirs.push(root);
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  w("p/project.yaml", "schema: openrig.project/v0alpha1\nmetadata:\n  id: p\n  name: P\n");
  w("p/missions/m1/mission.yaml", "id: m1\nintent: SPEC.md\nslices:\n  s1: slices/s1/slice.yaml\n"); w("p/missions/m1/SPEC.md", "---\nid: m1\n---\n# M1\n");
  w("p/missions/m1/slices/s1/slice.yaml", "kind: slice\n"); w("p/missions/m1/slices/s1/SPEC.md", "---\nid: m1.s1\n---\n# S1\n");
  const row = { ...ROWS[0], tags: ["project:p", "mission:m1", "slice:s1"] };
  const d = async (p) => { const u = new URL(p, "http://d"); if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.getAll("tag").every((t) => row.tags.includes(t)) ? [row] : [] }; return { status: 404, body: null }; };
  const plan = async (stuckRead) => { let body; await work({ method: "GET", url: "http://x/api/places/work/plan?mission=m1&project=p" }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, daemon: d,
    json: (_r, _c, b) => { body = b; return true; }, cfg: { daemon: "http://f", dataDir: path.join(root, ".d"), daemonId: "d-ws-02", roots: { work: root } }, stuckRead }); return body; };
  const ok = await plan(async () => SHARED);
  assert.equal(ok.slices[0].run.stuck, 1); assert.equal(ok.health.stuck, 1); assert.equal(ok.health.stuckFirst.kind, "unclaimed"); assert.equal(ok.stuckWhy, undefined);
  const failed = await plan(async () => ({ status: 502 }));
  assert.equal(failed.health.stuck, 0); assert.match(failed.stuckWhy, /couldn't check whether open items are past their pickup deadline/);
});

// A shared read cut short (more: true: a list reached its row limit) can't say which waiting requests are past their backstop: Work says it
// couldn't check, as Live does with the same answer, and calls nothing unclaimed from the part it got. A stalled claim is on the row itself.
test("a shared read that was cut short is treated as not known, never as the whole judgement", async () => {
  const cut = { status: 200, body: { ...SHARED.body, more: true, cut: { waiting: true, claimed: false } } };   // only the waiting list was cut
  const b = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: async () => cut });
  assert.deepEqual(stuckOf(b), { "Waiting long past its backstop": null, "Waiting, not yet due": null, "Claimed and gone quiet": "stalled", "Claimed since the shared read": null });
  assert.ok((b.notices ?? []).some((n) => /couldn't check whether open items are past their pickup deadline/.test(n)), JSON.stringify(b.notices));
});

// A request judged unclaimed, then claimed and let go again before the next waiting read, has a fresh pending spell: Core counts its
// backstop from that return. The old judgement doesn't carry over: the row moved after the read began.
test("a judgement older than the row's latest move is retired, not carried into a new waiting spell", async () => {
  const back = { ...ROWS[0], tsUpdated: ago(0.01) };   // back to waiting 36 s ago; the shared read began 3 min ago
  const saved = ROWS[0]; ROWS[0] = back;
  try {
    const b = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: async () => SHARED });
    assert.equal(stuckOf(b)["Waiting long past its backstop"], null);
  } finally { ROWS[0] = saved; }
  const still = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: async () => SHARED });
  assert.equal(stuckOf(still)["Waiting long past its backstop"], "unclaimed", "unmoved since the read began: still judged");
});

// "Couldn't check" travels with the counts: the project's missions read (the Missions overview's source) and a slice's page carry it.
test("the project's missions read and a slice's read carry 'couldn't check' when the shared read failed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-stuck-proj-")); dirs.push(root);
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  w("p/project.yaml", "schema: openrig.project/v0alpha1\nmetadata:\n  id: p\n  name: P\n");
  w("p/missions/m1/mission.yaml", "id: m1\nintent: SPEC.md\nslices:\n  s1: slices/s1/slice.yaml\n"); w("p/missions/m1/SPEC.md", "---\nid: m1\n---\n# M1\n");
  w("p/missions/m1/slices/s1/slice.yaml", "kind: slice\n"); w("p/missions/m1/slices/s1/SPEC.md", "---\nid: m1.s1\n---\n# S1\n");
  const row = { ...ROWS[0], tags: ["project:p", "mission:m1", "slice:s1"] };
  const d = async (p) => { const u = new URL(p, "http://d"); if (u.pathname === "/api/queue/list") return { status: 200, body: u.searchParams.getAll("tag").every((t) => row.tags.includes(t)) ? [row] : [] }; return { status: 404, body: null }; };
  const read = async (url, stuckRead) => { let body; await work({ method: "GET", url }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, daemon: d,
    json: (_r, _c, b) => { body = b; return true; }, cfg: { daemon: "http://f", dataDir: path.join(root, ".d"), daemonId: "d-ws-03", roots: { work: root } }, stuckRead }); return body; };
  const failed = async () => ({ status: 502 });
  const ms = await read("http://x/api/places/work/plan?project=p&missions=1", failed);
  const m1 = (ms.missions ?? []).find((m) => m.id === "m1");
  assert.ok(m1, JSON.stringify(ms).slice(0, 300)); assert.match(m1.stuckWhy ?? "", /couldn't check whether open items are past their pickup deadline/);
  const ok = await read("http://x/api/places/work/plan?project=p&missions=1", async () => SHARED);
  assert.equal((ok.missions ?? []).find((m) => m.id === "m1")?.stuckWhy, undefined, "said only when it couldn't check");
  const sl = await read("http://x/api/places/work/plan?project=p&mission=m1&slice=s1", failed);
  assert.match(sl.stuckWhy ?? "", /couldn't check/);
});

// The slice page says it too (the mission page already does).
test("a slice's page shows 'couldn't check' from its read", async () => {
  const { fakeEl } = await import("./browser/tpl-string.mjs");
  const work2 = (await import("../web/places/work/index.mjs")).default;
  const savedDocument = globalThis.document; globalThis.document = { querySelector: () => ({ sheet: {}, addEventListener: (_e, f) => f?.() }) };
  try {
    const why = "Studio couldn't check whether open items are past their pickup deadline, so some stuck items may not be marked.";
    const row = { id: "qitem-20261220000000-aaaaaaaa", title: "Waiting long past its backstop", state: "pending", slices: ["s1"] };
    const slice = { key: "s1", title: "S1", items: [row], itemCount: 1 };
    const plan = { ok: true, stuckWhy: why, mission: { id: "m1", project: "p", title: "M1", workshape: "sdlc" }, slice, slices: [slice], items: [row] };
    const el = fakeEl({ innerHTML: "" });
    await work2.main(el, { slice: "s1", mission: "m1", project: "p" }, { href: () => "/", go: () => {}, api: async (q) => q.startsWith("/api/places/work/plan?") ? plan : q === "/api/studio/apps" ? { ok: true, apps: [] } : { ok: true, items: [row] } }, new AbortController().signal);
    assert.match(el.innerHTML, /couldn&#39;t check whether open items are past their pickup deadline|couldn't check whether open items are past their pickup deadline/);
  } finally { if (savedDocument === undefined) delete globalThis.document; else globalThis.document = savedDocument; }
});

// Work and Live name the same stuck items from the same answer. Only the waiting list cut short: the claimed list was read whole, so its
// stalled claims are named (by both) and only "unclaimed" isn't known. The claimed list cut short too, or a host that doesn't say which
// list: neither can know which claims are stalled, so both name none and say they couldn't check.
test("a cut-short read: stalled named only when the claimed list was read whole", async () => {
  const names = async (body) => { const b = await list("http://x/api/places/work/list?view=in-flight", { stuckRead: async () => ({ status: 200, body }) }); return [stuckOf(b), b.notices ?? []]; };
  const [onlyWaiting, n1] = await names({ ...SHARED.body, more: true, cut: { waiting: true, claimed: false } });
  assert.equal(onlyWaiting["Claimed and gone quiet"], "stalled"); assert.equal(onlyWaiting["Waiting long past its backstop"], null);
  assert.ok(n1.some((n) => /couldn't check/.test(n)));
  for (const cut of [{ waiting: false, claimed: true }, { waiting: true, claimed: true }, undefined]) {
    const [s, n] = await names({ ...SHARED.body, more: true, ...(cut ? { cut } : {}) });
    assert.deepEqual(Object.values(s).filter(Boolean), [], `cut ${JSON.stringify(cut)}: nothing named`);
    assert.ok(n.some((x) => /couldn't check/.test(x)));
  }
});


test("a Work page waits for the shared stuck read no longer than its own read: a slow read is a failed one for that page, and the next uses it", async (t) => {
  const { sharedStuck, WORK_STUCK_WAIT_MS } = await import("../server/places/work.mjs");
  assert.equal(WORK_STUCK_WAIT_MS, 15_000);
  // The wait's timer is unref'd (it never holds a server open), and the slow read never settles here, so the test holds the loop itself.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  let settle = /** @type {any} */ (null);
  const slow = new Promise((res) => { settle = res; });
  const t0 = Date.now();
  const j = await sharedStuck({ stuckRead: () => slow, stuckWaitMs: 30 });
  assert.ok(Date.now() - t0 < 1000, "it didn't wait for the slow read");
  assert.equal(j.known, false, "not known: the page says it couldn't check");
  // Each row's own stalled claim (Core's pickup on the row) still stands, as for any failed read.
  assert.deepEqual(j.of({ qitemId: "q1", state: "in-progress", pickup: { state: "stalled-after-claim" }, claimedAt: "2026-12-20T00:00:00Z" }), { kind: "stalled", since: "2026-12-20T00:00:00Z" });
  settle({ status: 200, body: { stuck: {}, at: new Date().toISOString(), more: false } });
  const k = await sharedStuck({ stuckRead: () => slow, stuckWaitMs: 30 });
  assert.equal(k.known, true, "once the read has landed, the next page uses it");
});
