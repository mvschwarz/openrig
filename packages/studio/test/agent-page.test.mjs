// An agent's page: the header (breadcrumb, state chip in THE one set of state words,
// the line under the name), About's two columns, and the Conversation's ask cards, with the honesty rules: a word or number only where
// Studio knows it. Invented agents.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { trueState, atPermission, subline, headState, stateChip, crumbsOf, headTpl, aboutRows, aboutCards, AWORDS, askCardTpl, throughOf, inlineAsks, IWORDS, answersTo, restartSaid, RWORDS } from "../web/places/agents/agent-page.mjs";
import { clockWords } from "../web/shell/times.mjs";
import { asksFrom } from "../web/places/agents/locations.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const APP = { "claude-code": "Claude Code", codex: "Codex" };
const NOW = Date.now(), ago = (m) => new Date(NOW - m * 60000).toISOString();
const agent = (extra = {}, about = {}) => ({ id: "builder@team", name: "builder", rig: "team", app: "claude-code", pod: "dev", state: "running", capabilities: { conversation: true, terminal: true },
  about: { logicalId: "dev.builder", rigName: "team", runtime: "claude-code", thisMachine: true, ...about }, ...extra });
const ctx = (o = {}) => ({ lead: "lead@team", workspace: "harbor-box", href: (t) => JSON.stringify(t), has: () => false, ...o });
const text = (t) => toHtml(t).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

test("Core's coarse state: waiting at a prompt, idle, offline; 'running' is only an internal key", () => {
  assert.equal(trueState(agent({}, { activity: "needs-input" })), "waiting");
  assert.equal(trueState(agent({}, { activity: "idle" })), "idle");
  for (const s of ["exited", "stopped", "detached"]) assert.equal(trueState(agent({ state: s }, { activity: "needs-input" })), "offline", s);
  assert.equal(atPermission(agent({}, { activity: "needs-input", needsInput: "dialog owns input" })), true, "any prompt is an answer in its terminal");
  assert.equal(atPermission(agent({}, { activity: "working", needsInput: "permission_prompt" })), false, "a stale reason while it works");
});

test("the header's state is THE one set of words (stateOf, the cards' own): Running when nothing more is reported (never 'On', the network chip's word)", () => {
  assert.equal(headState(agent({}, { activity: "needs-input", lastActivity: ago(12) })).words, "Waiting at a prompt · 12 min");
  assert.equal(headState(agent({}, { activity: "working", lastActivity: ago(3) })).words, "Working · 3 min");
  assert.equal(headState(agent({}, { activity: "idle", lastActivity: ago(40) })).words, "Idle for 40 min");
  assert.equal(headState(agent({ state: "stopped" })).words, "Offline");
  assert.equal(headState(agent({}, { activity: null })).words, "Running", "a running session with no activity reported is Running");
  assert.equal(headState(agent({}, { activity: null })).detail, "Running · activity isn't reported", "with room, it says why it says no more");
  // An open ask to you in Needs you, while Core reports nothing else: Needs you, with the ask's age.
  const asks = asksFrom({ items: [{ id: "q1", from: { kind: "agent", address: "builder@team" }, layer: "current", createdAt: ago(5), reference: { ref: "ND-0007" } }] });
  assert.equal(headState(agent({}, { activity: null }), asks).words, "Needs you · 5 min");
  assert.equal(asks.get("builder@team").ref, "ND-0007", "the ask carries its ref for the Terminal's footer");
  const chip = toHtml(stateChip(agent({}, { activity: "needs-input", lastActivity: ago(12) })));
  // The boards' mono chip: the kit's .or-chip.mono, the shared .or-agent-chip, its tone; the card's words (the chip uppercases them).
  assert.match(chip, /class="or-chip mono or-agent-chip v2a-chip warn" data-true-state="prompt"><span class="or-dot waiting"[^>]*><\/span>Waiting at a prompt · 12 min</);
  assert.doesNotMatch(chip, /or-status/, "not the dot-and-words status");
  // A lead that can't work until it's signed in says so, not the prompt Claude sits at.
  assert.match(toHtml(stateChip(agent({ signinNeeded: "claude" }, { activity: "needs-input", lastActivity: ago(3) }))), /data-true-state="signin"><span class="or-dot waiting"[^>]*><\/span>Needs a sign-in</);
  // "Running" only when nothing more is reported: an agent with activity never says it.
  for (const a of [agent({}, { activity: "working" }), agent({}, { activity: "idle" })]) assert.doesNotMatch(toHtml(stateChip(a)), /Running|RUNNING/);
  assert.match(toHtml(stateChip(agent({}, { activity: null }))), /Running · activity isn't reported/);
});

test("the line under the name: '<harness> · <rig> · <machine>', only what Studio knows", () => {
  // "<harness> · <rig> · <machine>"; no pod, no "answers to" (About says it).
  assert.equal(subline(agent(), { lead: "lead@team", APP, machine: "My Mac" }), "Claude Code · team · My Mac");
  assert.equal(subline(agent({ id: "lead@team" }, { logicalId: "lead.lead" }), { lead: "lead@team", APP, machine: "My Mac" }), "Claude Code · team · My Mac", "the lead too: no 'answers to you'");
  // A Hosted box's generic rig is left out: the machine's name says which team.
  assert.equal(subline(agent({ id: "workshop-lead@hosted", rig: "hosted" }, { rigName: "hosted", logicalId: "workshop.lead" }), { APP, machine: "General team" }), "Claude Code · General team");
  assert.equal(subline({ id: "x@y", rig: "y", app: "pi" }, { lead: null, APP }), "pi · y", "no machine known: the app and the rig");
  assert.equal(answersTo(agent(), null), null);
});

test("the breadcrumb: location · rig · pod, each a link into Agents; a phone starts at Agents and leaves the location out", () => {
  const h = toHtml(crumbsOf(agent(), ctx()));
  assert.match(h, /<li class="v2-phone-only"><a href="\/agents">Agents<\/a><\/li><li class="v2a-desk-only"><a href="\/agents\?in=loc%3Ahere">harbor-box<\/a><\/li>/);
  assert.match(h, /<a href="\/agents\?in=rig%3Ahere%7Cteam">team<\/a>/); assert.match(h, /<a href="\/agents\?in=pod%3Ahere%7Cteam%7Cdev">dev<\/a>/);
  // A Hosted box's generic rig is never a crumb: the location already names the machine; the pod keeps its link.
  const box = toHtml(crumbsOf(agent({ id: "workshop-lead@hosted", rig: "hosted", pod: "workshop" }, { rigName: "hosted", logicalId: "workshop.lead" }), ctx()));
  assert.doesNotMatch(box, />hosted</); assert.match(box, /<a href="\/agents\?in=pod%3Ahere%7Chosted%7Cworkshop">workshop<\/a>/);
});

test("the header: the name, its chip's slot, Pop out's slot and Pin; this Studio's lead stays pinned", () => {
  const h = toHtml(headTpl(agent(), ctx(), { APP, mark: "", pinned: false }));
  assert.match(h, /<h1 class="v2a-title">[\s\S]*<span class="v2a-name">builder<\/span>[\s\S]*<span id="achip"/);
  assert.match(h, /data-subline>Claude Code · team(?: · [^<]+)?</); assert.doesNotMatch(h, /pod in|answers to/); assert.match(h, /id="anow"/);
  assert.match(h, /id="pin" aria-pressed="false">[\s\S]*Pin<\/button>/);
  assert.match(h, /v2a-short v2-phone-only">Claude Code · harbor-box</, "the phone's line beside the chip");
  // Pinned is the pressed look (the kit's chip), never the dashed disabled button.
  const lead = toHtml(headTpl(agent({ id: "lead@team" }), ctx(), { APP, mark: "", pinned: true }));
  assert.match(lead, /class="or-chip v2a-pin" type="button" aria-pressed="true" aria-disabled="true" title="Your lead stays pinned">[\s\S]*Pinned/);
  assert.doesNotMatch(lead, / disabled /);
  // Not signed in: the head's one orange is Sign in (to Sign-ins); signed in, there's none.
  assert.match(toHtml(headTpl(agent({ id: "lead@team", signinNeeded: "claude" }), ctx(), { APP, mark: "", pinned: true })), /<a class="or-btn small primary" href="\/accounts" data-head-signin>Sign in<\/a>/);
  assert.doesNotMatch(lead, /data-head-signin/);
});

const about = (ab = {}, o = {}, c = ctx({ lead: "builder@team" })) => text(aboutCards(agent({}, ab), c, { APP, appIcon: () => "", machine: "this Mac", rigCount: 3, ...o }));

test("About: two columns, only the rows Studio knows; no 'In this seat' or 'Started' until Core sends them", () => {
  const t = about({ activity: "working", lastActivity: ago(2), model: "gpt-x" });
  assert.match(t, /Role builder in the dev pod Rig team · 3 agents Location this Mac Runs on Claude Code · gpt-x Kind Coding agent Answers to You State Working · 2 min Network Not on a network/);
  assert.doesNotMatch(t, /In this seat|Started|Not known|Running/);
  const other = about({}, {}, ctx({ lead: "lead@other" }));
  assert.doesNotMatch(other, /Answers to/, "an agent in another rig than the lead's: who it answers to isn't known, so no row");
  const { who, state } = aboutRows(agent(), ctx(), { APP, appIcon: () => "", machine: "m", rigCount: null });
  assert.deepEqual(who.map(([k]) => k), [AWORDS.role, AWORDS.rig, AWORDS.location, AWORDS.runsOn, AWORDS.kind, AWORDS.answersTo]);
  assert.deepEqual(state.map(([k]) => k), [AWORDS.state, AWORDS.network]);
  assert.match(about({}, { machineSub: "OpenRig hosts" }), /Location this Mac · OpenRig hosts/);
});

test("About: a network whose name isn't known is 'your OpenRig network', never 'Not known's network'", () => {
  for (const ab of [{ networkAlias: "n-abc" }, { network: {} }, { network: { name: "" } }]) assert.match(about(ab), /Shared with your OpenRig network/, JSON.stringify(ab));
  assert.match(about({ network: { name: "Sol" } }), /Shared with Sol's network/);
  assert.match(about({ networkAlias: "n-abc" }, {}, ctx({ lead: "other@team" })), /Not on a network/, "only the lead says what it shares");
});

test("About names another machine 'Unnamed machine' and gives its raw id its own row", () => {
  assert.match(about({ thisMachine: false, hostSelfId: "hostid-example1" }), /Location Unnamed machine Machine ID hostid-example1/);
  assert.doesNotMatch(about({ thisMachine: true, hostSelfId: "hostid-example1" }), /hostid-example1|Machine ID/);
});

const ask = (extra = {}) => ({ id: "qitem-1", title: "Ship it?", from: { kind: "agent", address: "builder@team" }, layer: "current", revision: "r1", createdAt: ago(12),
  ask: { questions: [{ id: "q1", question: "Run the migration on staging?", options: [] }], answers: {} }, ...extra });

test("an ask card: the kicker, the question, its first line; the ref chip only with a ref; 'came up through' only when Needs you knows it", () => {
  const bare = toHtml(askCardTpl(ask({ body: "One table and an index.\nmore" }), agent(), ctx()));
  assert.match(bare, /ASKING YOU · ALSO IN NEEDS YOU/); assert.match(bare, /class="v2a-asktitle">Run the migration on staging\?</); assert.match(bare, /v2a-askbody">One table and an index\.</);
  assert.doesNotMatch(bare, /came up through|or-ref|Answer in its terminal|Later/, "no path, no ref, not at a prompt, no Later: none of them");
  const full = toHtml(askCardTpl(ask({ reference: { ref: "ND-0145" }, path: { through: [{ name: "builder" }, { address: "lead@team" }] } }), agent({}, { activity: "needs-input" }), ctx(), { canLater: true, ago: "12 min" }));
  assert.match(full, /<button class="or-ref v2a-desk-only" type="button" data-copy="ND-0145" aria-label="Copy ref ND-0145">ND-0145/);
  assert.match(full, /data-ask-terminal href="[^"]*term[^"]*">Answer in its terminal</); assert.match(full, /data-inline-later>Later</);
  assert.match(full, /data-through>came up through builder → lead · 12 min</);
  assert.equal(throughOf({ path: { through: [] } }), ""); assert.equal(throughOf({}), "");
  assert.doesNotMatch(toHtml(askCardTpl(ask(), agent({ capabilities: { conversation: true } }, { activity: "needs-input" }), ctx())), /Answer in its terminal/, "no Terminal tab: no way to answer there");
  // A question with options keeps its answers here (recommended first in the signal colour).
  const opts = toHtml(askCardTpl(ask({ ask: { questions: [{ id: "q1", question: "Ship?", options: [{ id: "y", label: "Ship it", recommended: true }, { id: "n", label: "Not yet" }] }], answers: {} } }), agent(), ctx()));
  assert.match(opts, /class="or-btn small primary"[^>]*data-inline-choice="y">Ship it</); assert.match(opts, /data-inline-choice="n">Not yet</);
});

test("the Conversation's asks: this agent's open ones from the page's Needs you read; Later goes through Needs you's own route", async () => {
  const calls = [];
  const c = ctx({ api: async (p, init) => { calls.push([p, init?.body]); return { ok: true }; }, store: { get: () => null, set() {} } });
  const d = { viewKey: "v1", items: [ask({ id: "a" }), ask({ id: "b", from: { address: "other@team" } }), ask({ id: "c", layer: "later" }), ask({ id: "d", parked: true })] };
  const ac = new AbortController(), out = inlineAsks(agent(), c, ac.signal, Promise.resolve(d));
  let changed = 0; out.onChange = () => changed++;
  await out.ready;
  assert.deepEqual(out.items.map((x) => x.i.id), ["a"], "only its own, open, current, not parked");
  assert.ok(changed >= 1);
  const card = out.card(out.items[0]);
  assert.match(toHtml(card), /data-inline-later>Later</, "Later where Needs you can set it aside");
  const later = findHandler(card, "data-inline-later"); await later();
  assert.deepEqual(calls.at(-1), ["/api/places/needs/layer", { id: "a", layer: "later", viewKey: "v1" }]);
  assert.match(toHtml(out.card(out.items[0])), new RegExp(IWORDS.laterSaid.replace(/[.]/g, "\\.")));
});

// After Allow once the card still said "Asking you" and Send stayed quiet until a reload, and a new prompt's card
// waited for a reload too. The page now hands newer Needs you reads to update().
test("the Conversation's asks follow newer reads: a new ask appears, one answered here stays as answered, one settled elsewhere goes", async () => {
  const c = ctx({ store: { get: () => null, set() {} }, api: async () => ({ ok: true }) });
  const pick = (id) => ask({ id, ask: { questions: [{ id: "q1", question: `Allow ${id}?`, options: [{ id: "y", label: "Allow once" }, { id: "n", label: "Deny" }] }], answers: {} } });
  let release; const first = new Promise((r) => { release = r; });
  const ac = new AbortController(), out = inlineAsks(agent(), c, ac.signal, first);
  // A newer read lands before the page's first one: the first, older read doesn't overwrite it.
  out.update({ viewKey: "v1", items: [pick("a"), pick("b")] });
  release({ viewKey: "v0", items: [] }); await out.ready;
  assert.deepEqual(out.items.map((x) => x.i.id), ["a", "b"], "the newer read stands");
  // Answer a here (the press answers it); then Needs you no longer has a or b (b was settled in its terminal), and c came up.
  await findHandler(out.card(out.items[0]), "@click")();
  out.update({ viewKey: "v1", items: [pick("c")] });
  assert.deepEqual(out.items.map((x) => [x.i.id, x.done === true]), [["c", false], ["a", true]], "c is new; a stays, answered; b went");
  const done = toHtml(out.card(out.items[1]));
  assert.match(done, /data-ask-done/); assert.match(done, /ANSWERED/); assert.match(done, /Answered: Allow once\./);
  assert.doesNotMatch(done, /ASKING YOU|data-inline-choice|Open in Needs you|data-inline-later/, "it asks nothing now");
  assert.match(toHtml(out.card(out.items[0])), /ASKING YOU/, "c asks");
  // An answer that leaves the ask open (another question) keeps it asking; a failed read changes nothing.
  out.update({ viewKey: "v1", items: [pick("c"), pick("a")] });
  assert.deepEqual(out.items.map((x) => [x.i.id, x.done === true]), [["c", false], ["a", false]]);
  const before = out.items; out.update({ ok: false, why: "x" }); out.update(null);
  assert.equal(out.items, before, "a refused or empty read keeps what's shown");
  ac.abort();
});

test("the agent page re-reads its asks when Core's state moves and on Needs you's own clock, and hands them to the chip and the cards", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("asks = asksFrom(d); chip(); onAsks(d);"), "one read feeds both");
  assert.ok(src.includes("chip(); refreshAsks();"), "on Core's state moving");
  assert.ok(src.includes("needsPollMs(Date.now() - lastInput)"), "Needs you's clock: 10 s in use, 30 s idle");
  assert.ok(src.includes('if (globalThis.document?.visibilityState !== "hidden") await refreshAsks();'), "nothing while hidden");
  assert.ok(src.includes("const ia = inlineAsks(a, ctx, signal, needs, settled); onAsks = ia.update;"));
  assert.ok(src.includes('const settled = () => { refreshAsks(); el.querySelector("#anow")?.dispatchEvent(new Event(NOW_READ)); };'), "an answer here reads Core's state too");
  assert.ok(src.includes("if (signal.aborted || askRead > 0) return; asks = asksFrom(d); chip();"), "the first read never overwrites a newer one");
  const { needsPollMs, NEEDS_POLL_MS, NEEDS_IDLE_POLL_MS, NEEDS_IDLE_MS } = await import("../web/places/needs/filters.mjs");
  assert.equal(needsPollMs(0), NEEDS_POLL_MS); assert.equal(needsPollMs(NEEDS_IDLE_MS), NEEDS_IDLE_POLL_MS);
});

// The @click handler bound right after an attribute in a template (the tests have no DOM to click in).
test("only a successful inline answer or Later refreshes the page's Needs you state", async () => {
  for (const action of ["choice", "later"]) for (const outcome of ["ok", "changed", "unknown", "left"]) {
    const ac = new AbortController(); let updates = 0;
    const c = ctx({ store: { get: () => null, set() {} }, api: async () => {
      if (outcome === "left") ac.abort();
      return outcome === "ok" || outcome === "left" ? { ok: true } : outcome === "changed" ? { ok: false, outcome: "changed" } : null;
    } });
    const i = ask({ ask: { questions: [{ id: "q1", question: "Color?", options: [{ id: "blue", label: "Blue" }] }], answers: {} } });
    const out = inlineAsks(agent(), c, ac.signal, Promise.resolve({ viewKey: "v1", items: [i] }), () => updates++);
    await out.ready;
    await findHandler(out.card(out.items[0]), action === "later" ? "data-inline-later" : "@click")();
    assert.equal(updates, outcome === "ok" ? 1 : 0, `${action}: ${outcome}`);
    ac.abort();
  }
});

function findHandler(t, attr) {
  const walk = (v) => {
    if (!v || typeof v !== "object") return null;
    if (Array.isArray(v)) { for (const x of v) { const f = walk(x); if (f) return f; } return null; }
    if (Array.isArray(v.strings)) {
      for (let i = 0; i < v.values.length; i++) if (v.strings[i].includes(attr) && typeof v.values[i] === "function") return v.values[i];
      for (const x of v.values) { const f = walk(x); if (f) return f; }
    }
    return null;
  };
  return walk(t);
}

test("an agent's folder as Files can open it: under a Files root only, never the absolute path", async () => {
  const { folderIn } = await import("../server/host.mjs");
  const roots = { work: "/home/hosted/work", rigs: "/home/hosted/rigs" };
  assert.deepEqual(folderIn(roots, "/home/hosted/rigs/team/builder"), { root: "rigs", path: "team/builder" });
  assert.deepEqual(folderIn(roots, "/home/hosted/work"), { root: "work", path: "" });
  for (const bad of ["/home/hosted/workshop", "/etc", "relative/x", "/home/hosted/rigs/../../etc", null, 42]) assert.equal(folderIn(roots, bad), null, String(bad));
  assert.equal(folderIn(null, "/home/hosted/work"), null, "no Files here: no link");
});

// "<agent> restarted at 8:33 AM." on the shared clock; "It picked up the same conversation." only when the
// answer says resumed (Core said so); no answer is never "Nothing changed".
test("Restart's line: when it restarted, the same conversation only when resumed, and honest words when it can't tell", () => {
  const at = new Date(2026, 11, 4, 8, 33, 12).toISOString();
  assert.equal(clockWords(at), "8:33 AM"); assert.equal(clockWords("nope"), ""); assert.equal(clockWords(null), "");
  // Conversation continuity: never promised before Core answers; the same conversation only on Core's 'resumed'.
  assert.equal(restartSaid("workshop-lead", { ok: true, at, resumed: true }), "workshop-lead is back in the same conversation.");
  assert.equal(restartSaid("workshop-lead", { ok: true, at, state: "rebuilt" }), "workshop-lead started a new session.");
  assert.equal(restartSaid("workshop-lead", { ok: true, at, resumed: "yes" }), "workshop-lead started a new session.", "only resumed: true counts");
  assert.equal(restartSaid("workshop-lead", { ok: true }), "workshop-lead started a new session.");
  assert.doesNotMatch(RWORDS.restartBody, /same conversation/, "the confirm promises nothing about the conversation");
  assert.equal(restartSaid("workshop-lead", null), RWORDS.noAnswer("workshop-lead"));
  assert.equal(restartSaid("workshop-lead", { ok: false, status: 0, why: "This machine isn't answering." }), "Studio didn't hear back, so it can't say whether workshop-lead restarted.");
  assert.equal(restartSaid("workshop-lead", { ok: false, status: 504, why: "x" }), RWORDS.noAnswer("workshop-lead"));
  assert.equal(restartSaid("workshop-lead", { ok: false, why: "Core didn't stop it, so nothing changed." }), "Nothing changed: Core didn't stop it, so nothing changed.");
  // Never Core's raw reason (it was cut mid-command at 200 characters); a sentence, naming a lost conversation.
  assert.equal(restartSaid("workshop-lead", { ok: false, stopped: true, why: "it needs a decision before it starts" }), "workshop-lead stopped but didn't start again.");
  assert.equal(restartSaid("workshop-lead", { ok: false, stopped: true }), RWORDS.stoppedOnly("workshop-lead"));
  assert.equal(restartSaid("main-coder", { ok: false, stopped: true, why: "Original session unresumable: resume source 'codex_id' recorded but no token available. No session was started. Restore the original session manually, or deliberately start only this seat fresh: rig s" }),
    "main-coder stopped and didn't start again, because its conversation couldn't be picked up.");
});

test("About's Runs on: a model Core can't name yet says why when the reason is worth saying; otherwise nothing is guessed", () => {
  assert.match(about({ model: null, modelObservation: { model: null, source: "record-predates-current-occupant", at: null } }), /Runs on Claude Code · model shows after its next turn Kind Coding agent Answers to/, "a restarted agent before its first turn");
  assert.match(about({ model: null, modelObservation: { model: null, source: "observer-unavailable", at: null } }), /Runs on Claude Code Kind Coding agent Answers to/, "a reason without plain words worth saying stays unsaid");
  assert.match(about({ model: null }), /Runs on Claude Code Kind Coding agent Answers to/, "no reason: nothing");
  assert.match(about({ model: "gpt-x", modelObservation: { model: "gpt-x", source: "record-predates-current-occupant", at: null } }), /Runs on Claude Code · gpt-x Kind Coding agent Answers to/, "a known model always wins");
  // Core's own shape: the reason is in `reason`, with status "unknown"; source is null.
  assert.match(about({ model: null, modelObservation: { model: null, source: null, at: null, status: "unknown", reason: "record-predates-current-occupant" } }), /Runs on Claude Code · model shows after its next turn Kind Coding agent Answers to/, "Core's reason field");
});

// A pressed choice says Sending… on the card at once; a send that didn't go puts the
// choices back with "Not sent. Try again."; an answer says what was answered.
test("an inline ask card answers at once: Sending… while it sends, the choices back with Not sent. Try again. on a failure", () => {
  const sending = toHtml(askCardTpl(ask({ ask: { questions: [{ id: "q1", question: "Run?", options: [{ id: "yes", label: "Yes" }] }], answers: {} } }), agent(), ctx(), { busy: true }));
  assert.match(sending, /<p class="v2a-asksaid" role="status" aria-busy="true" data-inline-sending>Sending…<\/p>/);
  assert.doesNotMatch(sending, /data-inline-choice/, "no second press while it sends");
  const withYes = ask({ ask: { questions: [{ id: "q1", question: "Run the migration on staging?", options: [{ id: "yes", label: "Yes" }] }], answers: {} } });
  const failed = toHtml(askCardTpl(withYes, agent(), ctx(), { error: IWORDS.notSent }));
  assert.match(failed, /<p class="v2a-asksaid" role="alert" data-inline-error>Not sent\. Try again\.<\/p><div class="v2a-askacts">/);
  assert.match(failed, /data-inline-choice/, "the choices are back, to try again");
  assert.match(toHtml(askCardTpl(ask(), agent(), ctx(), { said: IWORDS.answered("Yes") })), /data-inline-said>Answered: Yes\.<\/p>/);
});

// With Core unreachable both refusals read the server's "This item couldn't be read, so nothing was sent. Try again in a
// moment." The card says the agreed "Not sent. Try again." for that one; other refusals (already answered, changed) keep their own words.
test("an unread refusal reads Not sent. Try again. on both Needs you's card and the inline ask; other refusals keep their words", () => {
  const needs = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(needs, /: outcome === "unread" \? ANSWER_WORDS\.notSent : res\.why \|\| ANSWER_WORDS\.notSent,/);
  const page = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(page, /errors\.set\(i\.id, r\?\.outcome !== "unread" && typeof r\?\.why === "string" && r\.why \? r\.why : IWORDS\.notSent\);/);
});

// After Allow once the card said Answered at once, but the header kept "Waiting at a prompt" for ~22 s (the Now line's
// 15 s clock plus Core's moment). NOW_READ on the Now line's element reads at once and again NOW_AGAIN_MS later.
test("an answer on the page makes the Now line read Core's state at once and again a moment later; the header follows", async () => {
  const { nowLine, NOW_READ, NOW_AGAIN_MS } = await import("../web/places/agents/agent-page.mjs");
  const ET = globalThis.EventTarget, el = new ET(); let reads = 0, activity = "needs-input", states = 0;
  const c = new AbortController(), a = { id: "rosa@ship", state: "running", capabilities: { conversation: true }, about: { activity: "needs-input" } };
  const ctx = { api: async () => { reads++; return { agents: [{ id: a.id, activity }] }; } };
  nowLine(el, a, ctx, c.signal, () => states++, { win: { document: { visibilityState: "visible" } }, everyMs: 600_000, paint: () => {} });
  await new Promise((r) => setTimeout(r, 10)); const first = reads;
  activity = "working"; el.dispatchEvent(new Event(NOW_READ)); await new Promise((r) => setTimeout(r, 10));
  assert.equal(reads, first + 1, "read at once"); assert.equal(a.about.activity, "working"); assert.equal(states, 1, "the header heard it");
  await new Promise((r) => setTimeout(r, NOW_AGAIN_MS + 50));
  assert.equal(reads, first + 2, "and once more a moment later");
  c.abort(); el.dispatchEvent(new Event(NOW_READ)); await new Promise((r) => setTimeout(r, 10));
  assert.equal(reads, first + 2, "nothing once the page is left (the later read is cleared too)");
  const { NOW_LATER_MS } = await import("../web/places/agents/agent-page.mjs");
  assert.ok(NOW_LATER_MS > NOW_AGAIN_MS && NOW_LATER_MS < 15_000, "a third read for Core's lagging 'since', before the 15 s clock");
});

test("About's Rig row: a Hosted box's generic rig reads as its machine's name (C's line 26)", () => {
  const t = about({ rigName: "hosted", thisMachine: true }, { machine: "General team" });
  assert.match(t, /Rig General team · 3 agents/); assert.doesNotMatch(t, /Rig hosted/);
  assert.match(about({ rigName: "team", thisMachine: true }, { machine: "General team" }), /Rig team · 3 agents/, "a rig with its own name keeps it");
});

// The header reads "Claude Code · General team"; the card and the crumbs must not say "hosted", and the Now line never quotes an upkeep answer.
test("a Hosted box's generic rig: no 'hosted' on the card line; the Now line never quotes an upkeep answer", async () => {
  const { cardMeta } = await import("../web/places/agents/views.mjs");
  const { nowLine } = await import("../web/places/agents/agent-page.mjs");
  const { isUpkeepLine, saysOf } = await import("../web/places/agents/locations.mjs");
  assert.equal(cardMeta({ app: "claude-code", rig: "hosted", pod: "workshop", loc: "here" }, "General team"), "Claude Code · General team");
  assert.equal(cardMeta({ app: "claude-code", rig: "team", pod: "dev", loc: "here" }, "My Mac"), "Claude Code · team · My Mac", "a named rig stays");
  // The agent page's crumbs come from crumbsOf, beside HOSTED_RIG.
  // The upkeep answer's exact shape, and nothing a person would say.
  assert.equal(isUpkeepLine("Got it: example-context."), true);
  assert.equal(isUpkeepLine("Got it: the prices are in."), false);
  assert.equal(isUpkeepLine("I wrote classes.md and asked you about prices."), false);
  assert.equal(saysOf([{ from: "agent", text: "I wrote classes.md." }, { from: "agent", text: "Got it: example-context." }]).says, "I wrote classes.md.");
  // The Now line: Core's working summary is the upkeep answer, so the line keeps what it last said for the person.
  const painted = []; const c = new AbortController();
  const a = { id: "workshop-lead@hosted", state: "running", capabilities: { conversation: true }, about: {} };
  let summary = "Got it: example-context.";
  const api = async () => ({ agents: [{ id: a.id, working: { summary }, chat: { cursor: "c1", changed: true, messages: [{ from: "agent", text: "I wrote classes.md." }] } }] });
  nowLine({}, a, { api }, c.signal, null, { win: { document: { visibilityState: "visible" } }, everyMs: 600_000, paint: (_, t) => painted.push(t) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(painted.at(-1), "I wrote classes.md.");
  c.abort();
});

// An agent that finished kept "Now: <its last message>" in its header, as if it were still doing it.
test("the Now line: an idle agent with no work item in progress shows what it last said, labelled so; working again, it's Now", async (t) => {
  const { nowLine, PWORDS: W } = await import("../web/places/agents/agent-page.mjs");
  const painted = []; const c = new AbortController();
  const a = { id: "workshop-lead@team", state: "running", capabilities: { conversation: true }, about: { activity: "working" } };
  let x = { id: a.id, activity: "idle", working: null, chat: { cursor: "c1", changed: true, messages: [{ from: "agent", text: "The layout question is in Needs you." }] } };
  const el = new globalThis.EventTarget();
  nowLine(el, a, { api: async () => ({ agents: [x] }) }, c.signal, null, { win: { document: { visibilityState: "visible" } }, everyMs: 600_000, paint: (_, text, last) => painted.push({ t: text, last: !!last }) });
  t.after(() => c.abort());
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(painted.at(-1), { t: "The layout question is in Needs you.", last: true }, "idle, nothing in progress: the last thing it said");
  assert.equal(W.lastSaid("x"), "Last said: x");
  const { NOW_READ } = await import("../web/places/agents/agent-page.mjs");
  x = { id: a.id, activity: "working", working: null, chat: { cursor: "c1", changed: false } };
  el.dispatchEvent(new Event(NOW_READ)); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(painted.at(-1), { t: "The layout question is in Needs you.", last: false }, "working: Now");
  x = { id: a.id, activity: "idle", working: { id: "q1", summary: "Draft the pricing page" }, chat: { cursor: "c1", changed: false } };
  el.dispatchEvent(new Event(NOW_READ)); await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(painted.at(-1), { t: "Draft the pricing page", last: false }, "a work item in progress: Now, even between turns");
});

test("every header's state is the boards' mono chip, its tone from the state", async () => {
  const { chipTone, stateChipTpl } = await import("../web/places/agents/state-chip.mjs");
  assert.equal(chipTone({ cls: "working" }), "ok"); assert.equal(chipTone({ cls: "waiting" }), "warn");
  assert.equal(chipTone({ cls: "offline" }), "bad"); assert.equal(chipTone({ cls: "offline", line: "stuck" }), "bad");
  assert.equal(chipTone({ cls: "idle" }), "", "idle, connected and unknown: the plain chip");
  const idle = toHtml(stateChipTpl({ kind: "idle", cls: "idle", words: "Idle since 20:29" }));
  assert.match(idle, /class="or-chip mono or-agent-chip v2a-chip" data-true-state="idle"><span class="or-dot idle"[^>]*><\/span>Idle since 20:29</);
  assert.match(toHtml(stateChipTpl({ kind: "active", cls: "working", words: "Active · now" }, { net: true })), /class="or-chip mono or-agent-chip v2a-chip ok" data-net-state="active"/);
  const fs = await import("node:fs");
  for (const f of ["agent-page.mjs", "machines.mjs", "index.mjs"]) assert.doesNotMatch(fs.readFileSync(new URL(`../web/places/agents/${f}`, import.meta.url), "utf8"), /or-status v2-state v2a-chip/, `${f}: no dot-and-words header state left`);
});

// A paired machine that couldn't be reached read "Last seen just now" in the header beside
// "Showing its agents as of 2:20 AM": the same kept read in two words. The chip says the kept read's clock time, as the line does.
test("an unreachable machine's agent: 'Last seen <the kept read's clock time>', never 'just now'", async () => {
  const { stateOf } = await import("../web/places/agents/locations.mjs");
  const { hhmm } = await import("../web/places/agents/machines.mjs");
  const read = new Date(Date.now() - 20_000).toISOString();
  const s = stateOf({ kind: "working", seen: true, seenAt: read });
  assert.equal(s.words, `Last seen ${hhmm(read)}`); assert.equal(s.cls, "unknown"); assert.doesNotMatch(s.words, /just now/);
  assert.equal(stateOf({ kind: "offline", seen: true }).words, "Last seen", "no time kept: no time said");
});

// A Hosted seat's line must not read "I'm workshop-lead@hosted, the lead of the \" (Markdown's hard line break, and the generic rig in the
// seat's address), and Pinned must not tag the lead "hosted".
test("words on a card: a Hosted seat's address by its name, no trailing line-break backslash; email addresses untouched", async () => {
  const { sayOf } = await import("../web/places/agents/everything.mjs");
  assert.equal(sayOf("I'm workshop-lead@hosted, the lead of the \\\nGeneral team."), "I'm workshop-lead, the lead of the");
  assert.equal(sayOf("Ask builder@hosted for the page."), "Ask builder for the page.");
  assert.equal(sayOf("I'm workshop-lead@hosted. Done."), "I'm workshop-lead. Done.", "a sentence's full stop isn't a domain");
  assert.equal(sayOf("Mail rosa@hosted.example.com about it."), "Mail rosa@hosted.example.com about it.", "an email address stays");
  assert.equal(sayOf("Ask lead@team for it."), "Ask lead@team for it.", "a named rig stays");
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("pinned.map((r) => seatRow(0, r, (r.rig && rigName(r.rig, model.locations.find("), "Pinned names a rig by rigName");
});

test("the agent's self-introduction isn't the card or Now line; the last real line stays", async () => {
  const { isUpkeepLine, saysOf } = await import("../web/places/agents/locations.mjs");
  assert.equal(isUpkeepLine("I'm workshop-lead@hosted, the lead of the \\"), true);
  assert.equal(isUpkeepLine("Hi, I'm builder@team."), true, "the introduction alone");
  assert.equal(isUpkeepLine("I’m workshop-lead@hosted, the lead of the team."), true, "a typographic apostrophe");
  assert.equal(isUpkeepLine("Hello! I'm builder@team, ready."), true);
  assert.equal(isUpkeepLine("I’m on it: the page is next."), false);
  assert.equal(isUpkeepLine("I'm building the page now."), false, "real work in the first person stays");
  assert.equal(isUpkeepLine("I'm done: the page is in Apps."), false);
  // A real reply that opens with the introduction stays.
  const real = "I'm workshop-lead@hosted. I've built your Run Log app: [Run Log](/apps/run-log). Open it and add today's run.";
  assert.equal(isUpkeepLine(real), false);
  assert.equal(isUpkeepLine("I'm workshop-lead@hosted. The classes page is ready."), false, "anything after the introduction is the reply");
  assert.equal(saysOf([{ from: "agent", text: "On it, starting now." }, { from: "agent", text: real }]).says.startsWith("I'm workshop-lead. I've built your Run Log app"), true);
  assert.equal(saysOf([{ from: "agent", text: "The pottery page is in Apps." }, { from: "agent", text: "I'm workshop-lead@hosted, the lead of the team." }]).says, "The pottery page is in Apps.");
});
