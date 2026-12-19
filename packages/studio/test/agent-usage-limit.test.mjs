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
  assert.equal(LIMIT_WORDS.line("Builder", LIMIT_WORDS.unknown), "Builder ran out of usage on its plan. It resumes when its usage resets.");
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
  assert.equal(limitLine({ ...a, about: { usageLimit: { resetsAt: null } } }, before), "Builder ran out of usage on its plan. It resumes when its usage resets.");
  assert.equal(limitLine({ ...a, about: {} }), "");
});

// An agent waiting at a prompt in its terminal keeps its Needs you card when it's also out of usage: the prompt comes first, and the limit
// is still said beside it, on its card and its own page.
test("a prompt waiting with a usage limit keeps its Needs you card, and the limit is still said", async () => {
  const { conditionsOf } = await import("../server/places/recovery.mjs");
  const a = { id: "build@team", name: "Builder", state: "running", about: { activity: "needs-input", usageLimit: { resetsAt: null } } };
  assert.equal(recoveryOf(a)?.reason, "prompt");
  assert.equal(limitLine(a), "Builder ran out of usage on its plan. It resumes when its usage resets.");
  const cards = await conditionsOf({ here: { name: "Bench", agents: [a] } });
  assert.deepEqual(cards.map((c) => c.kind), ["prompt"]);
  assert.equal(cards[0].agent, "build@team");
});

// Once the reset Core stated has passed (Core still reports the limit until the agent's next turn), the line says it has reset, never
// that it "resumes when its usage resets".
test("a usage limit whose reset has passed says it has reset", () => {
  const a = { id: "build@team", name: "Builder", state: "running", about: { usageLimit: { resetsAt: RESET } } };
  const after = Date.parse(RESET) + 60_000;
  assert.equal(LIMIT_WORDS.reset("Builder"), "Builder's usage has reset; it can work again.");
  assert.equal(limitLine(a, after), "Builder's usage has reset; it can work again.");
  assert.equal(limitLine(a, Date.parse(RESET)), "Builder's usage has reset; it can work again.", "at the reset itself");
  assert.equal(limitLine(a, Date.parse(RESET) - 60_000), LIMIT_WORDS.line("Builder", limitWhen(RESET, Date.parse(RESET) - 60_000)));
});

test("when it resumes, in the viewer's own time: today, tomorrow, a later day; no time or one already past says 'when its usage resets'", () => {
  const now = new Date(2026, 11, 20, 8, 0).getTime();   // local time, so the test holds in any zone
  const time = (/** @type {Date} */ d) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = new Date(2026, 11, 20, 15, 40), tomorrow = new Date(2026, 11, 21, 9, 5), later = new Date(2026, 11, 23, 9, 5);
  assert.equal(limitWhen(today.toISOString(), now), `at ${time(today)}`);
  assert.equal(limitWhen(tomorrow.toISOString(), now), `tomorrow at ${time(tomorrow)}`);
  assert.equal(limitWhen(later.toISOString(), now), `on ${later.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} at ${time(later)}`);
  assert.equal(limitWhen(null, now), "when its usage resets");
  assert.equal(limitWhen(new Date(2026, 11, 20, 7, 0).toISOString(), now), "when its usage resets", "a reset already past");
});

test("Agents: the agent's card says why it stopped and when it resumes, over its last words", () => {
  const a = { id: "build@team", name: "Builder", rig: "team", pod: "dev", app: "claude-code", state: "running", capabilities: { conversation: true }, about: { activity: "unknown", usageLimit: { resetsAt: null } } };
  const m = buildModel({ hereName: "Bench", agents: [a], says: new Map([["build@team", { says: "Working on the form.", log: [] }]]) });
  assert.equal(m.rows[0].says, "Builder ran out of usage on its plan. It resumes when its usage resets.");
  const ok = buildModel({ hereName: "Bench", agents: [{ ...a, about: { activity: "idle" } }], says: new Map([["build@team", { says: "Working on the form.", log: [] }]]) });
  assert.equal(ok.rows[0].says, "Working on the form.", "no limit: its own words, as before");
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
  assert.match(page, /const limit = !need \? limitLine\(a\) : "";/);
  assert.match(page, /\$\{limit \? html`<p class="v2a-note" role="status" data-limit>\$\{limit\}<\/p>` : nothing\}/);
});
