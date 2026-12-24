// #5293: an agent idle at its prompt with a background command still running read only "Idle", so a team mid-run looked stalled. Core now
// carries its trusted background-shell fact on the node (activityState.backgroundWork), and, beside it, when the agent last read its own
// queue inside the 2-minute listening window (activityState.queueCheck: { at, until }). Studio says "Idle · background command active",
// why it says no more, and "Queue checked 40 seconds ago." on its own line while the window holds: never "waiting for work", which nothing
// can tell (a queue wait and a real job read the same). Work says why a row reads in progress, with Core's own pickup evidence. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { aboutOf, createHost } from "../server/host.mjs";
import { backgroundOf as serverBackgroundOf, agentOf } from "../server/places/machines.mjs";
import { pickupOf } from "../server/places/work.mjs";
import { BG_WORDS, backgroundNote, queueLine, followBackground } from "../web/places/agents/background.mjs";
import { buildModel, stateOf } from "../web/places/agents/locations.mjs";
import { rowOf, stateLine } from "../web/places/agents/everything.mjs";
import { progressOf, WKWORDS } from "../web/places/work/list.mjs";

const NOW = Date.parse("2026-12-23T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const node = (extra = {}) => ({ logicalId: "dev.build", canonicalSessionName: "build@team", runtime: "claude-code", sessionStatus: "running",
  activityState: { activity: "idle-at-prompt", display: "idle", needsInput: { count: 0, reason: null }, decidedBy: "self-report", seq: 4, lastSwap: null,
    backgroundWork: { rung: "self-report", observedAt: "2026-12-23T11:30:00.000Z" }, ...extra } });
const checked = (agoMs) => ({ queueCheck: { at: iso(NOW - agoMs), until: iso(NOW - agoMs + 120_000) } });
const agent = (about = {}) => ({ id: "build@team", name: "Builder", rig: "team", pod: "dev", app: "claude-code", state: "running", capabilities: { conversation: true },
  about: { activity: "idle", lastActivity: "2026-12-23T11:30:00.000Z", ...about } });

test("the words, in one place, and none says what the command is or that the agent waits for work", () => {
  assert.equal(BG_WORDS.state, "Idle · background command active");
  assert.equal(BG_WORDS.why, "Idle at its prompt with a background command active. OpenRig cannot identify the command or tell whether it is making progress.");
  assert.equal(BG_WORDS.queue("40 seconds ago"), "Queue checked 40 seconds ago.");
  for (const w of [BG_WORDS.state, BG_WORDS.why, BG_WORDS.queue("1 second ago")]) assert.doesNotMatch(w, /waiting for work|its own wait|most likely/i);
});

test("the server reads Core's background shell on an idle node only, with its queue check when Core sends one", () => {
  assert.deepEqual(serverBackgroundOf(node()), {});
  assert.deepEqual(serverBackgroundOf(node(checked(40_000))), checked(40_000));
  assert.equal(serverBackgroundOf(node({ backgroundWork: undefined })), null, "no shell");
  assert.equal(serverBackgroundOf(node({ display: "working", activity: "working" })), null, "it qualifies an idle only");
  assert.equal(serverBackgroundOf(node({ display: "unknown", activity: "unknown" })), null, "unknown evidence: no badge");
  assert.equal(serverBackgroundOf({ ...node(), sessionStatus: "exited" }), null, "a stopped seat");
  assert.equal(serverBackgroundOf({ canonicalSessionName: "b@t" }), null, "an older Core");
  assert.deepEqual(serverBackgroundOf(node({ queueCheck: { at: "not a time", until: null } })), {}, "an unreadable check is no check");
});

test("aboutOf and a paired machine's agent carry it beside the idle", () => {
  assert.deepEqual(aboutOf(node(checked(5_000))).background, checked(5_000));
  assert.equal(aboutOf(node()).activity, "idle", "still idle");
  assert.equal(aboutOf(node({ backgroundWork: undefined })).background, undefined);
  assert.deepEqual(agentOf(node(), "m1")?.background, {});
});

test("the state: 'Idle · background command active', still Idle in every count; the queue line only while Core's window holds", () => {
  const st = stateOf({ kind: "idle", last: "2026-12-23T11:30:00.000Z", background: true }, NOW);
  assert.deepEqual(st, { kind: "idle", cls: "idle", line: "", words: BG_WORDS.state });
  assert.match(stateOf({ kind: "idle", last: "2026-12-23T11:30:00.000Z" }, NOW).words, /^Idle (for|since)/, "control: no shell, the idle words as before");
  assert.equal(stateOf({ kind: "working", last: iso(NOW), background: true }, NOW).words, "Working · now", "a shell never changes a working agent's words");
  const r = rowOf(agent({ background: {} }), { machine: "", machineId: null, asks: new Map() });
  assert.equal(r.kind, "idle"); assert.deepEqual(r.background, {});
  assert.equal(stateLine(r), BG_WORDS.state);
  assert.equal(rowOf(agent({ activity: "working", background: {} }), { machine: "", machineId: null, asks: new Map() }).background, null);
});

// buildModel reads the viewer's clock: a check made just now, by it.
const checkedNow = (agoMs) => ({ queueCheck: { at: iso(Date.now() - agoMs), until: iso(Date.now() - agoMs + 120_000) } });

test("only a queue wait: the background label, and the queue check said as a read", () => {
  const a = agent({ background: checked(40_000) });
  assert.deepEqual(backgroundNote(a, NOW), { why: BG_WORDS.why, queue: "Queue checked 40 seconds ago." });
  const m = buildModel({ hereName: "Bench", agents: [agent({ background: checkedNow(40_000) })] });
  assert.equal(m.rows[0].words, BG_WORDS.state);
  assert.equal(m.rows[0].kind, "idle");
});

test("a real job beside a queue read gets the same words, and nothing says which it is", () => {
  // Core can't tell a test run plus a queue list from a queue wait, so Studio can't either: the label stays, the read is said as a read.
  const row = buildModel({ hereName: "Bench", agents: [agent({ background: checkedNow(15_000) })] }).rows[0];
  assert.equal(row.words, BG_WORDS.state);
  // The hover is the why, then the queue line, compared as text: no pattern, so nothing in it needs escaping.
  assert.ok([15, 16].some((s) => row.stateTitle === `${BG_WORDS.why} Queue checked ${s} seconds ago.`), row.stateTitle);
});

test("the queue check expires while the shell is still live: the label stays; the queue line goes, even from a kept read", () => {
  const b = checked(40_000);
  assert.equal(queueLine(b, NOW + 79_000), "Queue checked 1 min ago.");
  assert.equal(queueLine(b, NOW + 80_000), "", "at the window's end");
  assert.equal(queueLine(b, NOW + 600_000), "", "a kept copy ten minutes on");
  assert.deepEqual(backgroundNote(agent({ background: b }), NOW + 81_000), { why: BG_WORDS.why, queue: "" });
  assert.equal(queueLine({ queueCheck: { at: iso(NOW - 900), until: iso(NOW + 60_000) } }, NOW), "Queue checked 1 second ago.");
});

test("the shell ends, or the evidence is unavailable: no background line is kept", () => {
  assert.equal(backgroundNote(agent(), NOW), null);
  const ended = buildModel({ hereName: "Bench", agents: [agent()] }).rows[0];
  assert.match(ended.words, /^Idle (for|since)/); assert.equal(ended.stateTitle, undefined);
  const unknown = buildModel({ hereName: "Bench", agents: [agent({ activity: "unknown", background: {} })] }).rows[0];
  assert.equal(unknown.words, "Running", "Core's activity unknown: today's words, never a background badge");
});

test("the agents latest read carries the background command, and null once it has ended", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "build@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  let n = node(checked(10_000));
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "k", seat: "build@team", runtime: "claude-code", logicalId: "dev.build", available: true, state: "running" }] }] }] : [404, {}] };
  let clock = NOW;
  const h = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [n] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const latest = async () => (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/latest?ids=${encodeURIComponent("build@team")}`)).json()).agents[0];
  assert.deepEqual((await latest()).background, checked(10_000), "a live shell: the live read says so, with its queue check");
  n = node({ backgroundWork: undefined });
  clock += 11 * 60_000;
  await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();   // the served roster refreshes behind
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.equal((await latest()).background, null, "the shell ended: the live read says there's none");
});

test("the agent page's Now read follows the background command into the agent and tells the page, both ways", async (t) => {
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const a = agent();
  let answer = { agents: [{ id: a.id, state: "running", activity: "idle", lastActivity: null, background: {}, chat: { changed: false } }] };
  let moved = 0;
  const ac = new AbortController(); t.after(() => ac.abort());
  nowLine({ addEventListener() {} }, a, { api: async () => answer }, ac.signal, () => { moved++; }, { win: { document: { visibilityState: "visible" } }, paint: () => {}, everyMs: 10 });
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(a.about.background, {}, "a shell that started after the page opened reaches the agent");
  assert.equal(moved, 1);
  answer = { agents: [{ ...answer.agents[0], background: null }] };
  await new Promise((r) => setTimeout(r, 30)); for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  ac.abort();
  assert.equal(a.about.background, undefined, "an ended shell leaves the agent");
  assert.equal(moved, 2);
});

test("followBackground draws the note now, takes the queue line off at the window's end, and draws nothing when not idle", async (t) => {
  const ac = new AbortController(); t.after(() => ac.abort());
  const a = agent({ background: { queueCheck: { at: iso(Date.now() - 2_000), until: iso(Date.now() + 120) } } });
  const drawn = [];
  followBackground(a, (note) => drawn.push(note), ac.signal);
  assert.equal(drawn[0]?.why, BG_WORDS.why);
  assert.match(drawn[0]?.queue ?? "", /^Queue checked \d seconds? ago\.$/);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(drawn.at(-1), { why: BG_WORDS.why, queue: "" }, "the window ended with the page open: the line went");
  const notIdle = [];
  followBackground(a, (note) => notIdle.push(note), ac.signal, () => false);
  assert.deepEqual(notIdle, [null]);
});

test("the agent pages draw the note in their own slot and redraw it with the state", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /<div data-limit-slot><\/div><div data-background-slot><\/div>/);
  assert.match(page, /onState: \(\) => \{\n\s+chip\(\); refreshAsks\(\); drawLimit\(\); drawBackground\(\);/);
  const paired = fs.readFileSync(new URL("../web/places/agents/machines.mjs", import.meta.url), "utf8");
  assert.match(paired, /if \(!Object\.hasOwn\(now, "background"\)\) delete a\.background;/, "a paired agent's ended shell is taken off on its fresh read");
});

test("the agent page's note follows its asks: an open ask makes the state Needs you, and the note goes", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(page, /idleNow = \(\) => headState\(a, asks\)\.kind === "idle"/, "the note asks the same question as the chip, with its asks");
  assert.match(page, /needs\.then\(\(d\) => \{[^\n]*asks = asksFrom\(d\); chip\(\); drawBackground\(\); \}\);/, "redrawn when Needs you first answers");
  assert.match(page, /asks = asksFrom\(d\); chip\(\); onAsks\(d\); drawBackground\(\);/, "and on every later read of it");
  // And what that question answers: the same agent is Idle with no ask, and isn't once it asks something.
  const { headState } = await import("../web/places/agents/agent-page.mjs");
  const a = agent({ background: {} });
  assert.equal(headState(a, new Map()).kind, "idle");
  assert.notEqual(headState(a, new Map([[a.id, { at: "2026-12-23T11:50:00.000Z" }]])).kind, "idle");
});

test("Work: Core's pickup evidence rides on the item, and a row working on the background-shell grace says why", () => {
  const ev = "owner idle at prompt with a live background shell; no queue change for 12 min (grace 60 min)";
  assert.deepEqual(pickupOf({ pickup: { state: "working", grace: "background-shell", evidence: ev } }), { state: "working", grace: "background-shell", evidence: ev });
  assert.deepEqual(pickupOf({ pickup: { state: "stalled-after-claim", evidence: "claimed 9 min ago; no queue change" } }), { state: "stalled-after-claim", evidence: "claimed 9 min ago; no queue change" });
  assert.equal(pickupOf({ pickup: { state: "working" } }), null, "nothing past its state");
  assert.equal(pickupOf({}), null, "an older Core");
  const item = { open: true, state: "in-progress", pickup: { state: "working", grace: "background-shell", evidence: ev } };
  assert.deepEqual(progressOf(item), { words: `In progress · ${WKWORDS.background}`, tone: "", bar: null });
  assert.equal(progressOf({ open: true, state: "in-progress" }).words, "In progress", "control: no grace, as before");
  assert.equal(progressOf(item, { paused: true }).words, "In progress · paused at a prompt", "a prompt it's paused at says more");
});

// A paired machine's agent page, mounted as agent-usage-limit.test.mjs mounts it: its note and chip drawn into slots.
const { toHtml } = await import("./browser/tpl-string.mjs");
const flushAll = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
const slot = () => { const s = { html: "" }; s._$litPart$ = { _$AI: (v) => { s.html = toHtml(v); }, _$AN: () => {} }; return s; };
const farAgent = () => ({ seat: "build@team", name: "Builder", app: "claude-code", rig: "team", pod: "dev", state: "running", activity: "idle", lastActivity: "2026-12-23T11:30:00.000Z", background: {} });
async function mountPaired(t, api) {
  const { machineAgent, forgetMachines } = await import("../web/places/agents/machines.mjs");
  forgetMachines();   // this page's kept machine reads, from earlier tests
  const note = slot(), chip = slot();
  const el = { innerHTML: "", dataset: {}, addEventListener() {}, querySelector: (q) => (q === "[data-background-slot]" ? note : q === "[data-machine-chip]" ? chip : null) };
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); }, _$AN: () => {} } }) };
  el.replaceChildren = (root) => { if (root) root.parentNode = el; };
  const ctx = { workspace: "Bench", href: () => "/x", go() {}, has: () => false, api };
  const ui = { APP: { "claude-code": "Claude Code" }, stateWord: () => "", missing: (s) => s, terminal: null, conversation: () => {}, tabsLabel: "Agent" };
  const ac = new AbortController(); t.after(() => ac.abort());
  await machineAgent(el, { agent: "m:box2:build@team", tab: "about" }, ctx, ac.signal, ui);
  await flushAll();
  return { noteSays: () => note.html.includes(BG_WORDS.why), chipSays: () => chip.html.includes(BG_WORDS.state) };
}

test("a paired agent's page: an ask that arrives makes the state Needs you, and the note goes", async (t) => {
  const list = { ok: true, machine: { id: "box2", name: "Box two" }, agents: [farAgent()] };
  let answerNeeds = (/** @type {any} */ _d) => {};
  const needs = new Promise((r) => { answerNeeds = r; });
  const page = await mountPaired(t, async (p) => (String(p).startsWith("/api/places/machines/box2/agents") ? list : String(p).startsWith("/api/places/needs/items") ? needs : { items: [] }));
  assert.ok(page.noteSays(), "idle with a background command, before Needs you answers: the note");
  answerNeeds({ items: [{ machine: "box2", from: { kind: "agent", address: "build@team" }, updatedAt: "2026-12-23T11:50:00.000Z", title: "Which branch?" }] });
  await flushAll();
  assert.ok(!page.chipSays(), "the chip reads Needs you");
  assert.ok(!page.noteSays(), "and the note goes with it");
});

test("a paired agent's page keeps the background command only while a live read shows it: a kept copy, a read without it, or a failed read takes it off", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const live = () => ({ ok: true, machine: { id: "box2", name: "Box two" }, agents: [farAgent()] });
  let answer = /** @type {any} */ (live()), fail = false;
  const page = await mountPaired(t, async (p) => {
    if (String(p).startsWith("/api/places/machines/box2/agents")) { if (fail) throw new Error("unreachable"); return answer; }
    return { items: [] };
  });
  const read = async (/** @type {any} */ next) => { answer = next; t.mock.timers.tick(10_000); await flushAll(); };
  assert.ok(page.noteSays() && page.chipSays(), "a live read with the shell: the note and the chip say it");
  // The machine can't be read now: the host answers its kept copy (readAt), which still carries the old shell.
  await read({ ...live(), readAt: "2026-12-23T11:58:00.000Z", why: "Box two can't be reached right now." });
  assert.ok(!page.noteSays(), "a kept copy can't vouch for it: no note");
  assert.ok(!page.chipSays(), "and the chip stops saying it");
  await read(live());
  assert.ok(page.noteSays() && page.chipSays(), "control: the next live read with the shell puts both back");
  await read({ ok: true, machine: { id: "box2", name: "Box two" }, agents: [] });
  assert.ok(!page.noteSays() && !page.chipSays(), "a read without this agent (even the kept copy has expired): neither says it");
  await read(live());
  assert.ok(page.noteSays(), "back again");
  fail = true; t.mock.timers.tick(10_000); await flushAll();
  assert.ok(!page.noteSays() && !page.chipSays(), "a failed read: neither says it");
});

test("a slice page's items carry Core's pickup evidence, as the other item paths do", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { handle } = await import("../server/places/work.mjs");
  const { _closeStores, _resetAgents } = await import("../server/places/lib/context.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bg-slice-"));
  t.after(() => { _closeStores(); _resetAgents(); fs.rmSync(root, { recursive: true, force: true }); });
  const files = { "alpha/project.yaml": "schema: openrig.project/v0alpha1\nmetadata:\n  id: alpha\n",
    "alpha/missions/photos/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: M.1\ncomposition:\n  slices:\n    - ref: slices/a/slice.yaml\n",
    "alpha/missions/photos/slices/a/SPEC.md": "---\nid: S.1\n---\n# Photos\n## Requirements\n- R1 Keep the photo.\n",
    "alpha/missions/photos/slices/a/slice.yaml": "execution:\n  depends_on: []\n" };
  for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s); }
  const ev = "owner idle at prompt with a live background shell; no queue change for 12 min (grace 60 min)";
  const tags = ["project:alpha", "mission:M.1", "slice:S.1"];
  const rows = [{ qitemId: "qitem-bg-shell", summary: "Invented work under a background shell", state: "in-progress", tags, destinationSession: "impl@invented", tsUpdated: "2026-12-23T11:48:00Z",
    pickup: { state: "working", grace: "background-shell", evidence: ev } },
  { qitemId: "qitem-bg-none", summary: "Invented work with no pickup record", state: "pending", tags, destinationSession: "impl@invented", tsUpdated: "2026-12-23T11:48:00Z" }];
  const cfg = { daemon: "http://invented", dataDir: path.join(root, ".data"), daemonId: "invented-bg-slice", roots: { work: root } };
  let body;
  await handle({ method: "GET", url: "http://x/api/places/work/plan?mission=photos&slice=a" }, {}, { path: "/plan", viewer: { owner: true, entityId: "maya" }, cfg,
    json: (_r, _s, b) => { body = b; return true; },
    daemon: async (p) => { const u = new URL(p, "http://fake"); if (u.pathname !== "/api/queue/list") return { status: 200, body: [] };
      let r = rows; for (const tag of u.searchParams.getAll("tag")) r = r.filter((x) => x.tags.includes(tag)); return { status: 200, body: r }; } });
  assert.equal(body?.ok, true, body?.why);
  const byId = new Map((body.slice.items ?? []).map((i) => [i.id, i]));
  assert.deepEqual(byId.get("qitem-bg-shell")?.pickup, { state: "working", grace: "background-shell", evidence: ev }, "the slice page's item has Core's evidence");
  assert.equal(progressOf(byId.get("qitem-bg-shell")).words, `In progress · ${WKWORDS.background}`, "so its line says why it reads in progress");
  assert.ok(byId.has("qitem-bg-none") && !Object.hasOwn(byId.get("qitem-bg-none"), "pickup"), "control: a row Core sent no pickup for has none");
});
