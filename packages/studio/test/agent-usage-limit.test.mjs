// An agent out of usage on its plan said nothing about why it stopped: Core reports a typed usage limit (activityState.usageLimit, with
// the reset it read; an older Core, agentActivity reason "usage_limit" with resetsAt), and Studio dropped it. Now it rides through aboutOf and
// recoveryOf as "limit", and the agent's card on Agents and its own page say why it stopped and when it resumes, in the viewer's own time.
// Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { aboutOf, createHost } from "../server/host.mjs";
import { usageLimitOf, agentOf } from "../server/places/machines.mjs";
import { recoveryOf, LIMIT_WORDS, limitWhen, limitLine } from "../web/places/agents/recovery.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";

const RESET = "2026-12-20T17:40:00.000Z";
const limited = (extra = {}) => ({ logicalId: "dev.build", canonicalSessionName: "build@team", runtime: "claude-code", sessionStatus: "running",
  activityState: { activity: "unknown", display: "unknown", needsInput: { count: 0, reason: null }, decidedBy: "hook", seq: 4, lastSwap: null,
    usageLimit: { rung: "hook", observedAt: "2026-12-20T12:00:00.000Z", resetsAt: RESET } }, ...extra });

test("the words: every word in one place", () => {
  assert.equal(LIMIT_WORDS.line("Builder", "at 9:40 AM"), "Builder ran out of usage on its plan. It resumes at 9:40 AM.");
  assert.equal(LIMIT_WORDS.line("Builder", LIMIT_WORDS.unknown), "Builder ran out of usage on its plan. It resumes when the plan's usage resets.");
  assert.equal(LIMIT_WORDS.tomorrow("9:40 AM"), "tomorrow at 9:40 AM");
  assert.equal(LIMIT_WORDS.on("Tue, Dec 22", "9:40 AM"), "on Tue, Dec 22 at 9:40 AM");
});

test("Core's usage limit is read: its arbitrated limit and reset; an older Core's usage_limit activity; nothing else is one", () => {
  assert.deepEqual(usageLimitOf(limited()), { resetsAt: RESET });
  assert.deepEqual(usageLimitOf(limited({ activityState: { ...limited().activityState, usageLimit: { rung: "hook", observedAt: RESET, resetsAt: null } } })), { resetsAt: null }, "no reset stated");
  assert.equal(usageLimitOf(limited({ activityState: { ...limited().activityState, usageLimit: undefined } })), null, "Core's arbitration says no limit");
  assert.deepEqual(usageLimitOf({ canonicalSessionName: "b@t", agentActivity: { state: "unknown", reason: "usage_limit", resetsAt: RESET } }), { resetsAt: RESET }, "an older Core");
  assert.equal(usageLimitOf({ canonicalSessionName: "b@t", activityState: null, agentActivity: { reason: "usage_limit" } }), null, "Core's arbitration has no state: no guess");
  assert.equal(usageLimitOf(limited({ sessionStatus: "exited" })), null, "a stopped seat says it's stopped");
  assert.equal(usageLimitOf({ canonicalSessionName: "b@t", activityState: { display: "idle" } }), null);
});

test("aboutOf and a paired machine's agent carry it; a sign-in it waits on says more", () => {
  assert.deepEqual(aboutOf(limited()).usageLimit, { resetsAt: RESET });
  assert.equal(aboutOf({ ...limited(), activityState: { display: "idle" } }).usageLimit, undefined);
  assert.deepEqual(agentOf(limited(), "m1")?.usageLimit, { resetsAt: RESET });
  const signedOut = limited({ needsAttention: true, agentActivity: { reason: "provider_auth_error" } });
  assert.equal(aboutOf(signedOut).usageLimit, undefined, "the sign-in is the reason");
});

test("recoveryOf: 'limit' with its reset, after a sign-in and a stop; the line names the agent and when it resumes", () => {
  const a = { id: "build@team", name: "Builder", state: "running", about: { usageLimit: { resetsAt: RESET } } };
  assert.deepEqual(recoveryOf(a), { reason: "limit", provider: null, lost: false, resetsAt: RESET });
  assert.deepEqual(recoveryOf({ name: "Far", state: "running", usageLimit: { resetsAt: null } }), { reason: "limit", provider: null, lost: false, resetsAt: null }, "another machine's agent");
  assert.equal(recoveryOf({ ...a, about: { ...a.about, signinNeeded: "claude" } })?.reason, "signin");
  assert.equal(recoveryOf({ ...a, state: "exited" })?.reason, "stopped");
  assert.equal(recoveryOf({ ...a, about: {} }), null);
  const before = Date.parse(RESET) - 3600_000;
  assert.equal(limitLine(a, before), LIMIT_WORDS.line("Builder", limitWhen(RESET, before)));
  assert.equal(limitLine({ ...a, about: { usageLimit: { resetsAt: null } } }, before), "Builder ran out of usage on its plan. It resumes when the plan's usage resets.");
  assert.equal(limitLine({ ...a, about: {} }), "");
});

// An agent waiting at a prompt in its terminal keeps its Needs you card when it's also out of usage: the prompt comes first, and the limit
// is still said beside it, on its card and its own page.
test("a prompt waiting with a usage limit keeps its Needs you card, and the limit is still said", async () => {
  const { conditionsOf } = await import("../server/places/recovery.mjs");
  const a = { id: "build@team", name: "Builder", state: "running", about: { activity: "needs-input", usageLimit: { resetsAt: null } } };
  assert.equal(recoveryOf(a)?.reason, "prompt");
  assert.equal(limitLine(a), "Builder ran out of usage on its plan. It resumes when the plan's usage resets.");
  const cards = await conditionsOf({ here: { name: "Bench", agents: [a] } });
  assert.deepEqual(cards.map((c) => c.kind), ["prompt"]);
  assert.equal(cards[0].agent, "build@team");
});

// Once the reset Core stated has passed (Core still reports the limit until the agent's next turn), the line says it has reset, never
// that it "resumes when the plan's usage resets".
test("a usage limit whose reset has passed says it has reset", () => {
  const a = { id: "build@team", name: "Builder", state: "running", about: { usageLimit: { resetsAt: RESET } } };
  const after = Date.parse(RESET) + 60_000;
  assert.equal(LIMIT_WORDS.reset("Builder"), "Builder's usage has reset; it can work again.");
  assert.equal(limitLine(a, after), "Builder's usage has reset; it can work again.");
  assert.equal(limitLine(a, Date.parse(RESET)), "Builder's usage has reset; it can work again.", "at the reset itself");
  assert.equal(limitLine(a, Date.parse(RESET) - 60_000), LIMIT_WORDS.line("Builder", limitWhen(RESET, Date.parse(RESET) - 60_000)));
});

test("when it resumes, in the viewer's own time: today, tomorrow, a later day; no time or one already past says 'when the plan's usage resets'", () => {
  const now = new Date(2026, 11, 20, 8, 0).getTime();   // local time, so the test holds in any zone
  const time = (/** @type {Date} */ d) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = new Date(2026, 11, 20, 15, 40), tomorrow = new Date(2026, 11, 21, 9, 5), later = new Date(2026, 11, 23, 9, 5);
  assert.equal(limitWhen(today.toISOString(), now), `at ${time(today)}`);
  assert.equal(limitWhen(tomorrow.toISOString(), now), `tomorrow at ${time(tomorrow)}`);
  assert.equal(limitWhen(later.toISOString(), now), `on ${later.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} at ${time(later)}`);
  assert.equal(limitWhen(null, now), "when the plan's usage resets");
  assert.equal(limitWhen(new Date(2026, 11, 20, 7, 0).toISOString(), now), "when the plan's usage resets", "a reset already past");
});

test("Agents: the agent's card says why it stopped and when it resumes, over its last words", () => {
  const a = { id: "build@team", name: "Builder", rig: "team", pod: "dev", app: "claude-code", state: "running", capabilities: { conversation: true }, about: { activity: "unknown", usageLimit: { resetsAt: null } } };
  const m = buildModel({ hereName: "Bench", agents: [a], says: new Map([["build@team", { says: "Working on the form.", log: [] }]]) });
  assert.equal(m.rows[0].says, "Builder ran out of usage on its plan. It resumes when the plan's usage resets.");
  const ok = buildModel({ hereName: "Bench", agents: [{ ...a, about: { activity: "idle" } }], says: new Map([["build@team", { says: "Working on the form.", log: [] }]]) });
  assert.equal(ok.rows[0].says, "Working on the form.", "no limit: its own words, as before");
});

// The same state everywhere the agent shows: its card in Agents, its page's chip and terminal strip, the wall, and the terminal's footer
// says why it waits. A usage limit reads "Out of usage", never "Working", whatever its activity reads.
test("out of usage: the card, the page's chip and the terminal footer say it, in the waiting colour, never 'Working'", async () => {
  const { limitState, LIMIT_WORDS: W } = await import("../web/places/agents/recovery.mjs");
  const { buildModel } = await import("../web/places/agents/locations.mjs");
  const { headState } = await import("../web/places/agents/agent-page.mjs");
  const { termLine } = await import("../web/places/agents/index.mjs");
  // The card, chip and footer read the clock themselves, so the reset is three hours from now.
  const now = Date.now(), reset = new Date(now + 3 * 3600_000).toISOString();
  const agent = { id: "build@team", seat: "build@team", name: "Builder", rig: "team", pod: "dev", app: "claude-code", state: "running",
    about: { activity: "working", lastActivity: new Date(now - 60_000).toISOString(), usageLimit: { resetsAt: reset } } };
  const st = limitState(agent, now);
  assert.deepEqual([st?.kind, st?.cls], ["limit", "waiting"]);
  assert.equal(st?.words, W.state(limitWhen(reset, now).replace(/^at /, "").replace(/ at /, " ")));
  assert.doesNotMatch(st?.words ?? "", /resumes at /, "a clock time, no 'at'");
  assert.match(st?.words ?? "", /^Out of usage · resumes /);
  assert.equal(limitState({ ...agent, about: { ...agent.about, usageLimit: { resetsAt: null } } }, now)?.words, "Out of usage", "no reset stated");
  assert.equal(limitState({ ...agent, about: { activity: "working" } }, now), null, "no limit: its usual state");
  assert.equal(limitState({ ...agent, about: { ...agent.about, usageLimit: { resetsAt: new Date(now - 60_000).toISOString() } } }, now), null, "the reset has passed");
  const row = buildModel({ hereName: "Computer 1", agents: [agent] }).rows.find((r) => r.id === "build@team");
  assert.equal(row?.kind, "limit"); assert.equal(row?.cls, "waiting"); assert.match(row?.words ?? "", /^Out of usage/);
  assert.equal(headState(agent).kind, "limit", "the page's chip and its terminal strip");
  assert.equal(termLine(agent), `${limitLine(agent)} Choose Type to take part.`, "the footer says why it waits and when it resumes, and how to take part");
  // A prompt waiting while out of usage is the prompt (recoveryOf's order: its Needs you card), never "Out of usage" on the card.
  assert.equal(limitState({ ...agent, about: { ...agent.about, activity: "needs-input" } }, now), null, "a prompt says more");
  assert.equal(termLine({ ...agent, about: { activity: "working" } }), "Watching. Choose Type to take part.");
});

test("the host's agents answer carries the limit on the agent's about", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "build@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null, agentRigs: "all" };
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "k", seat: "build@team", runtime: "claude-code", logicalId: "dev.build", available: true, conversation: "c", state: "running" }] }] }] : [404, {}] };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [limited()] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const body = await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  assert.deepEqual(body.agents[0].about.usageLimit, { resetsAt: RESET });
  assert.equal(recoveryOf(body.agents[0])?.reason, "limit");
});

test("the agent's own page says it under its name, unless a sign-in or a stop says more (as the sign-in line is checked)", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  // Its own render root under the name, drawn and kept current by followLimit; a sign-in it needs says more, read live (signinNeeded),
  // never the page's mount-time need.
  assert.match(page, /<div data-limit-slot><\/div>/);
  assert.match(page, /const drawLimit = followLimit\(a, \(line\) => \{ if \(limitSlot\) render\(line && !a\.about\?\.signinNeeded \? html`<p class="v2a-note" role="status" data-limit>\$\{line\}<\/p>` : nothing, limitSlot\); \}, signal\);/);
  // A limit reached or over while the page is open: the Now read's onState draws it again.
  assert.match(page, /onState: \(\) => \{\n\s+chip\(\); refreshAsks\(\); drawLimit\(\);/);
});

// ---- An open page follows the limit: reached after it opened, over, or past its stated reset ----
// The agent page drew the note once: it stayed "ran out of usage" while the chip said Working again, a limit reached after the page opened
// never showed, and "It resumes at 3:40 PM" stayed after 3:40 PM. A paired machine's agent's page didn't say it at all.
const { toHtml } = await import("./browser/tpl-string.mjs");
const flushAll = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
/** A render slot the page draws into on its own (as lit's render root): its last drawing as HTML. */
const slot = () => { const s = { html: "" }; s._$litPart$ = { _$AI: (v) => { s.html = toHtml(v); }, _$AN: () => {} }; return s; };

test("the agents latest read carries the agent's usage limit, and null once it has none", async (t) => {
  const cfg = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Bench", lead: "build@team", customer: null, owner: { name: "Ada" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
  let node = limited();
  const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [{ key: "k", seat: "build@team", runtime: "claude-code", logicalId: "dev.build", available: true, state: "running" }] }] }] : [404, {}] };
  let clock = Date.parse("2026-12-20T12:00:00.000Z");
  const h = await createHost(cfg, { boxChat: chat, now: () => clock, fetchImpl: async (url) => new Response(JSON.stringify(String(url).endsWith("/api/ps") ? [node] : {}), { status: String(url).endsWith("/api/ps") ? 200 : 404 }) });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const latest = async () => (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/latest?ids=${encodeURIComponent("build@team")}`)).json()).agents[0];
  assert.deepEqual((await latest()).usageLimit, { resetsAt: RESET }, "out of usage: the live read says so");
  node = { ...limited(), activityState: { ...limited().activityState, usageLimit: undefined, display: "working" } };
  clock += 11 * 60_000;
  await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();   // the served roster refreshes behind
  await flushAll();
  assert.equal((await latest()).usageLimit, null, "working again: the live read says there's no limit");
});

test("the Now line's live read follows the usage limit into the agent and tells the page, both ways", async (t) => {
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const a = { id: "build@team", name: "Builder", state: "running", capabilities: { conversation: true }, about: { activity: "working" } };
  let answer = { agents: [{ id: a.id, state: "running", activity: "working", lastActivity: null, usageLimit: { resetsAt: RESET }, chat: { changed: false } }] };
  let moved = 0;
  const ac = new AbortController(); t.after(() => ac.abort());
  nowLine({ addEventListener() {} }, a, { api: async () => answer }, ac.signal, () => { moved++; }, { win: { document: { visibilityState: "visible" } }, paint: () => {}, everyMs: 10 });
  await flushAll();
  assert.deepEqual(a.about.usageLimit, { resetsAt: RESET }, "a limit reached after the page opened reaches the agent");
  assert.equal(moved, 1, "and the page hears it");
  answer = { agents: [{ ...answer.agents[0], usageLimit: null }] };
  await new Promise((r) => setTimeout(r, 30)); await flushAll();
  ac.abort();
  assert.equal(a.about.usageLimit, undefined, "a limit that's over leaves the agent");
  assert.equal(moved, 2);
});

test("followLimit draws the note now, again when the stated reset passes, and again when the agent changes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse(RESET) - 60_000 });
  const { followLimit } = await import("../web/places/agents/recovery.mjs");
  const a = { id: "build@team", name: "Builder", state: "running", about: { usageLimit: { resetsAt: RESET } } };
  const seen = [], ac = new AbortController(); t.after(() => ac.abort());
  const redraw = followLimit(a, (line) => seen.push(line), ac.signal);
  assert.equal(seen.at(-1), LIMIT_WORDS.line("Builder", limitWhen(RESET, Date.parse(RESET) - 60_000)));
  t.mock.timers.tick(60_000);
  assert.equal(seen.at(-1), "Builder's usage has reset; it can work again.", "the reset passed with the page open");
  delete a.about.usageLimit; redraw();
  assert.equal(seen.at(-1), "", "over: no note");
  a.about.usageLimit = { resetsAt: null }; redraw();
  assert.equal(seen.at(-1), "Builder ran out of usage on its plan. It resumes when the plan's usage resets.", "reached again, no reset stated: no time invented");
  const n = seen.length; t.mock.timers.tick(24 * 3600_000);
  assert.equal(seen.length, n, "no reset stated: nothing scheduled");
  ac.abort();
});

test("a paired machine's agent's page says it's out of usage, and follows it as its state is read again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { machineAgent } = await import("../web/places/agents/machines.mjs");
  const far = { seat: "build@team", name: "Builder", app: "claude-code", rig: "team", pod: "dev", state: "running", activity: "unknown", usageLimit: { resetsAt: null } };
  let list = { ok: true, machine: { id: "box2", name: "Box two" }, agents: [far] };
  const limitSlot = slot();
  const el = { innerHTML: "", dataset: {}, addEventListener() {}, querySelector: (q) => (q === "[data-limit-slot]" ? limitSlot : null) };
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); }, _$AN: () => {} } }) };
  el.replaceChildren = (root) => { if (root) root.parentNode = el; };
  const ctx = { workspace: "Bench", href: () => "/x", go() {}, has: () => false,
    api: async (p) => (String(p).startsWith("/api/places/machines/box2/agents") ? list : String(p).includes("/sessions") ? { ok: true, supported: true } : { items: [] }) };
  const ui = { APP: { "claude-code": "Claude Code" }, stateWord: () => "", missing: (s) => s, terminal: null, conversation: () => {}, tabsLabel: "Agent" };
  const ac = new AbortController(); t.after(() => ac.abort());
  await machineAgent(el, { agent: "m:box2:build@team", tab: "conv" }, ctx, ac.signal, ui);
  await flushAll();
  assert.match(limitSlot.html, /data-limit[^>]*>Builder ran out of usage on its plan\. It resumes when the plan's usage resets\.<\/p>/, "said under its name, as on its card");
  list = { ...list, agents: [{ ...far, usageLimit: undefined, activity: "working" }] };
  delete list.agents[0].usageLimit;
  t.mock.timers.tick(10_000); await flushAll();
  assert.doesNotMatch(limitSlot.html, /out of usage/, "working again: the note goes");
});

// The paired page read its state again only on the Conversation tab (after a supported probe), and the Terminal's 'agent-state' redrew
// only the chip: on Terminal, Work, What it knows and About a limit with no stated reset stayed after the agent resumed, and a new one
// never showed. Its state is now read again on every tab, and 'agent-state' redraws the note too.
test("control: a paired machine's agent's page follows its usage limit on every tab, and redraws it on 'agent-state'", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { machineAgent, forgetMachines } = await import("../web/places/agents/machines.mjs");
  forgetMachines();   // this page's kept machine reads, from earlier tests
  const far = { seat: "build@team", name: "Builder", app: "claude-code", rig: "team", pod: "dev", state: "running", activity: "unknown", usageLimit: { resetsAt: null } };
  let list = { ok: true, machine: { id: "box2", name: "Box two" }, agents: [far] };
  const limitSlot = slot(), listeners = {};
  const el = { innerHTML: "", dataset: {}, addEventListener(k, f) { listeners[k] = f; }, querySelector: (q) => (q === "[data-limit-slot]" ? limitSlot : null) };
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); }, _$AN: () => {} } }) };
  el.replaceChildren = (root) => { if (root) root.parentNode = el; };
  const ctx = { workspace: "Bench", href: () => "/x", go() {}, has: () => false,
    api: async (p) => (String(p).startsWith("/api/places/machines/box2/agents") ? list : { items: [] }) };
  const ui = { APP: { "claude-code": "Claude Code" }, stateWord: () => "", missing: (s) => s, terminal: null, conversation: () => {}, tabsLabel: "Agent" };
  const ac = new AbortController(); t.after(() => ac.abort());
  await machineAgent(el, { agent: "m:box2:build@team", tab: "about" }, ctx, ac.signal, ui);
  await flushAll();
  assert.match(limitSlot.html, /Builder ran out of usage on its plan\./, "said on About");
  list = { ...list, agents: [{ seat: "build@team", name: "Builder", app: "claude-code", rig: "team", pod: "dev", state: "running", activity: "working" }] };
  t.mock.timers.tick(10_000); await flushAll();
  assert.doesNotMatch(limitSlot.html, /out of usage/, "working again, on About: the note goes");
  // A new limit, then the agent stops (the Terminal's 'agent-state'): the note follows the stop at once.
  list = { ...list, agents: [{ ...list.agents[0], usageLimit: { resetsAt: null } }] };
  t.mock.timers.tick(10_000); await flushAll();
  assert.match(limitSlot.html, /out of usage/, "a new limit shows");
  const a = list.agents[0];
  a.state = "exited";
  far.state = "exited";
  listeners["agent-state"]?.();
  await flushAll();
  assert.doesNotMatch(limitSlot.html, /out of usage/, "a stop says more than the limit: redrawn on 'agent-state'");
});

// The page tested the sign-in as it was when it opened (need, read once): after a sign-in on the open page only the hint went, so a usage
// limit reached later never showed its note on Terminal (only Conversation remounts). Clearing the sign-in now clears the agent's own
// signinNeeded and redraws the note, which reads that field live.
test("control: a sign-in done on the open agent page clears signinNeeded and redraws the usage-limit note, which reads it live", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const clear = /const clearHead = \(\) => \{([^\n]*)\};/.exec(page)?.[1] ?? "";
  assert.match(clear, /el\.querySelector\("\.v2a-note\[data-signin-hint\]"\)\?\.remove\(\)/, "the line goes");
  assert.match(clear, /if \(a\.about\) delete a\.about\.signinNeeded;/, "the agent no longer waits on a sign-in");
  assert.match(clear, /drawLimit\(\);/, "the note is drawn again");
  const paint = /const drawLimit = followLimit\(a, \(line\) => \{([^\n]*)\}, signal\);/.exec(page)?.[1] ?? "";
  assert.match(paint, /line && !a\.about\?\.signinNeeded \?/, "the note reads the sign-in live");
  assert.doesNotMatch(paint, /!need\b/, "never the mount-time need");
  // And what it reads: with signinNeeded gone, the limit line says the limit (recoveryOf gives a sign-in precedence while it's there).
  const { limitLine } = await import("../web/places/agents/recovery.mjs");
  const a = { name: "Builder", state: "running", about: { signinNeeded: "claude", usageLimit: { resetsAt: null } } };
  const before = limitLine(a);
  delete a.about.signinNeeded;
  assert.match(String(limitLine(a) ?? ""), /Builder ran out of usage/, "the note once the sign-in is done");
  assert.ok(!before || !/ran out of usage/.test(String(before)), "a sign-in it waits on says more first");
});
