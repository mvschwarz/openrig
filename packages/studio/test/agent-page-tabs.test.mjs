// An agent's page (its Work, Terminal and Conversation tabs): Work's summary, notice, segments and table;
// the Terminal's LIVE line and footer (no Allow/Deny anywhere); the conversation's day lines and asks in its flow. The honesty rules: a
// word or number only where Studio knows it. Invented agents.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { workModel, workTpl, workTab, WWORDS } from "../web/places/agents/agent-work.mjs";
import { termLine, liveTpl, TWORDS, threadFlow, dayWords } from "../web/places/agents/index.mjs";
import { asksFrom, sinceWords, dayMonth } from "../web/places/agents/locations.mjs";
import { when } from "../web/places/agents/index.mjs";
import { knowsGroups } from "../web/places/agents/knows.mjs";
import { promptRef, stateChip } from "../web/places/agents/agent-page.mjs";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";

const NOW = Date.now(), ago = (m) => new Date(NOW - m * 60000).toISOString();
const agent = (about = {}, extra = {}) => ({ id: "harbor@shop", name: "harbor", rig: "shop", app: "codex", state: "running", capabilities: { conversation: true, terminal: true, work: true },
  about: { logicalId: "web.harbor", rigName: "shop", runtime: "codex", ...about }, ...extra });
const ctx = { href: (t) => (t.item ? `/work/item/${t.item}` : t.needs ? `/needs?open=${t.needs.open ?? ""}` : t.agent ? `/agents/${t.agent}?tab=${t.tab ?? ""}` : "#"), store: { get: (_k, d) => d, set() {} } };
const WORK = { items: [
  { id: "q-1", summary: "Time-slot table on staging", state: "in-progress", updated: ago(12) },
  { id: "q-2", summary: "Booking page reads the new table", state: "in-progress", updated: ago(12) },
  { id: "q-3", summary: "Run the migration?", state: "pending", updated: ago(12) },
  { id: "q-4", summary: "Rebook in one tap", state: "pending", updated: ago(190) },
  { id: "q-5", summary: "Double bookings fixed", state: "done", updated: ago(1500) }] };
const NEEDS = { items: [{ id: "q-3", title: "Run the migration?", from: { kind: "agent", address: "harbor@shop" }, layer: "current", reference: { ref: "ND-0145" }, createdAt: ago(12) },
  { id: "q-9", title: "Which shops first?", from: { kind: "agent", address: "harbor@shop" }, layer: "current", createdAt: ago(30) }] };

test("Work: the summary counts what it works on, what's paused at its prompt and what waits on you; In flight | Needs you | Done", () => {
  const m = workModel(agent({ activity: "needs-input" }), WORK, NEEDS);
  assert.deepEqual(m.counts, { open: 5, paused: 2, needs: 2 }, "4 open items plus its own ask that isn't one of them; 2 in progress while it waits at a prompt");
  const flight = toHtml(workTpl(agent({ activity: "needs-input" }), m, "flight", ctx, () => {}));
  assert.match(flight, /data-work-summary>5 open items · <span class="v2-state waiting">2 paused at its prompt<\/span> · 2 waiting on you</);
  assert.match(flight, /class="or-notice warn band v2a-notice"[^>]*data-work-prompt>[\s\S]*harbor is waiting at a prompt in its terminal, so 2 items are paused\.[\s\S]*href="\/agents\/harbor@shop\?tab=term">Open its terminal →/);
  assert.match(flight, /aria-pressed="true"[^>]*>In flight<[\s\S]*>Needs you<[\s\S]*>Done</);
  assert.match(flight, /<th>Item<\/th><th>Progress<\/th><th>Updated<\/th>/, "no REF column where no row has one; no WHO (every row is its own)");
  assert.match(flight, /Time-slot table on staging<\/a><\/td><td data-label="Progress" class="v2a-prog warn">In progress · paused at a prompt</);
  assert.match(flight, /Rebook in one tap<\/a><\/td><td data-label="Progress" class="v2a-prog on">Waiting to start</);
  assert.doesNotMatch(flight, /Run the migration\?|Double bookings|Step \d|of \d/, "Needs you and Done rows aren't in flight; no steps Core doesn't record");
  const needs = toHtml(workTpl(agent({ activity: "needs-input" }), m, "needs", ctx, () => {}));
  assert.match(needs, /<th>Ref<\/th><th>Item<\/th>/); assert.match(needs, /data-label="Ref">ND-0145</);
  assert.match(needs, /href="\/needs\?open=q-9">Which shops first\?</, "its own ask that isn't one of its items opens in Needs you");
  assert.match(toHtml(workTpl(agent(), workModel(agent(), WORK, NEEDS), "done", ctx, () => {})), /Double bookings fixed[\s\S]*class="v2a-prog ">Done</);
});

test("Work, honestly: no prompt, no notice and nothing 'paused'; an unread queue or Needs you says so; empty segments say so plainly", () => {
  const m = workModel(agent({ activity: "working" }), WORK, NEEDS), h = toHtml(workTpl(agent({ activity: "working" }), m, "flight", ctx, () => {}));
  assert.doesNotMatch(h, /paused|data-work-prompt/);
  assert.match(toHtml(workTpl(agent(), workModel(agent(), { ok: false, why: "Core didn't answer." }, null), "flight", ctx, () => {})), /The queue couldn't be read: Core didn't answer\.[\s\S]*Needs you couldn't be read just now/);
  assert.match(toHtml(workTpl(agent(), workModel(agent(), { items: [] }, { items: [] }), "needs", ctx, () => {})), /Nothing from harbor is waiting on you\./);
  assert.match(toHtml(workTpl(agent({ activity: "needs-input" }, { capabilities: { work: true } }), workModel(agent({ activity: "needs-input" }), { items: [] }, { items: [] }), "flight", ctx, () => {})),
    /harbor is waiting at a prompt in its terminal\.<\/p><\/div>/, "no items paused, no Terminal tab: the notice alone, without a link");
  assert.equal(WWORDS.notice("harbor", 1), "harbor is waiting at a prompt in its terminal, so one item is paused.");
});

test("Work tab: one read of its items and the page's Needs you read, drawn with the kit's table", async () => {
  const reads = [], e = fakeEl({ innerHTML: "" });
  await workTab(e, agent(), { ...ctx, api: async (p) => { reads.push(p); return WORK; } }, new AbortController().signal, Promise.resolve(NEEDS));
  assert.deepEqual(reads, ["/api/studio/agents/harbor%40shop/work"]);
  assert.match(e.innerHTML, /<table class="or-table stack">/);
});

test("Terminal: the Live line says the connection, not the state again; the footer says where to answer, with Needs you's ref; no Allow/Deny", () => {
  const waiting = agent({ activity: "needs-input", lastActivity: ago(12) });
  assert.match(toHtml(liveTpl(waiting)), /^<span class="or-dot working"[^>]*><\/span>Live$/, "the header has the name, app and state");
  assert.doesNotMatch(toHtml(liveTpl(waiting)), /harbor|Codex|Waiting/);
  assert.match(toHtml(liveTpl(agent({ activity: null }), null, { live: false })), /Running$/, "down: the state, Running when nothing more is reported, never On");
  // Nothing ties a terminal prompt to a Needs you item, so "the same question" is said only when it has exactly one open item there.
  assert.equal(promptRef(NEEDS, waiting), "", "two open items: which one is the prompt isn't known");
  const ref = promptRef({ items: [NEEDS.items[0]] }, waiting);
  assert.equal(ref, "ND-0145", "one open item: its ref");
  assert.equal(asksFrom(NEEDS).get("harbor@shop")?.id, "q-3", "the cards' ask is the newest (asksFrom)");
  assert.equal(termLine(waiting, { canType: true, ref }), "Watching. Choose Type to answer in the terminal; the same question is ND-0145 in Needs you.");
  assert.equal(termLine(waiting, { canType: true }), "Watching. Choose Type to answer in the terminal.", "no ref: the line without it");
  assert.equal(termLine(waiting, { canType: false, ref }), "Watching. harbor is waiting for an answer in its terminal, and this machine can't type into it; the same question is ND-0145 in Needs you.");
  assert.equal(termLine(agent({ activity: "working" }), { canType: true }), TWORDS.watching);
  // At a prompt, Claude Code keeps its message box active, so a number goes into the box: the line says how to choose.
  assert.equal(termLine(waiting, { typing: true }), "You're typing into harbor's terminal. To choose, use ↑ ↓ and Enter; a number types into its message box.");
  assert.equal(termLine(agent({ activity: "working" }), { typing: true }), "You're typing into harbor's terminal.", "not at a prompt: as before");
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /permissionBanner|data-permission-banner|>Allow<|>Deny<|Allow\/Deny strip/, "no Allow/Deny strip on the Terminal tab");
  assert.match(src, /class="or-tabs segmented v2a-seg" role="group"/, "Watch | Type is the kit's segmented control");
});

test("Conversation: a day line where the day changes; each open ask sits where it came up, one with no time at the end", () => {
  // A fixed local noon keeps the five-days-ago case in the same year, even when the suite runs in early January.
  const noon = new Date(2026, 11, 4, 12);
  const NOON = noon.getTime(), at = (/** @type {number} */ m) => new Date(NOON - m * 60000).toISOString();
  const now = new Date(NOON), y = new Date(NOON - 86400000);
  assert.equal(dayWords(now.toISOString(), now), "Today"); assert.equal(dayWords(y.toISOString(), now), "Yesterday"); assert.equal(dayWords("nope", now), "");
  assert.match(dayWords(new Date(NOON - 5 * 86400000).toISOString(), now), /^\d{1,2} [A-Z][a-z]{2,}$/);
  assert.equal(dayWords(new Date(2025, 11, 28, 12).toISOString(), new Date(2026, 0, 2, 12)), "28 Dec 2025", "across New Year the year is shown");
  const e = (k, t) => ({ key: k, m: { at: t, from: "agent", text: k } });
  const flow = threadFlow([e("a", y.toISOString()), e("b", at(30)), e("c", at(5))], [{ i: { id: "q" }, at: at(12) }, { i: { id: "z" }, at: null }], now);
  assert.deepEqual(flow.map((x) => x.key), ["day:Yesterday", "a", "day:Today", "b", "ask:q", "c", "ask:z"]);
  assert.deepEqual(threadFlow([], [{ i: { id: "q" }, at: at(1) }], now).map((x) => x.key), ["day:Today", "ask:q"], "asks with no conversation yet still show");
});

test("a network agent keeps its own tabs (Conversation, Work, About) in the same v2 frame, its state in the network side's words", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8"), net = src.slice(src.indexOf("async function networkAgent("));
  assert.match(net, /stateOf\(\{ kind: "", last: a\.lastCallAt \|\| null, checkedIn: a\.checkedInAt \|\| null, net: true, connection: a\.connection \?\? null, app: a\.app \?\? null \}\)/, "Active · t, Checked in, Idle since, Disconnected, Last seen: the cards' words");
  assert.match(net, /<nav class="or-tabs v2a-tabs" aria-label=\$\{PWORDS\.tabs\}>\$\{netTabs\}<\/nav>/);
  assert.match(net, /NET_TABS\.map\(/); assert.doesNotMatch(net, /Checked in \$\{|class="subtabs"|class="st2"/, "no old header chips or tabs");
});

test("the agent page's words: never Running, Wall, Everything, workspace, server, Ask your lead or 'Needs me'; no customer names", () => {
  for (const f of ["index.mjs", "agent-page.mjs", "agent-work.mjs", "knows.mjs"]) {
    const src = fs.readFileSync(new URL(`../web/places/agents/${f}`, import.meta.url), "utf8");
    // The code without its comments: what can reach the screen (index.mjs keeps the old stateWord for the wall and another machine's seat).
    const shown = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    if (f !== "index.mjs") assert.doesNotMatch(shown, /\bRunning\b|\bWall\b|\bEverything\b|(?<![.\w])workspace\b|\bserver\b|Ask your lead|Needs me\b/, f);   // ctx.workspace is a name, not a word shown
  }
});

test("dates read day first everywhere: '3 Dec, 12:21 AM', never 'Dec 3'; a recap says how old it is", () => {
  const now = new Date(2026, 11, 4, 10, 0), old = new Date(2026, 11, 3, 0, 21);
  assert.equal(dayMonth(old), "3 Dec");
  assert.match(when(old.toISOString(), now), /^3 Dec, /, "an older message's time");
  assert.doesNotMatch(when(old.toISOString(), now), /Dec 3/);
  assert.equal(sinceWords(new Date(2026, 11, 1, 9, 0).toISOString(), now), "1 Dec");
  // What it knows: "Where it is now · written <age>", under an hour relative, past it the clock or the date.
  const at = new Date(Date.now() - 40 * 60_000).toISOString();
  const hand = knowsGroups({ files: [{ name: "RECAP.md", text: "## Where I am\nDone.", at }] }, null).find((g) => g.key === "handovers");
  assert.equal(hand.items[0].title, "Where it is now"); assert.equal(hand.items[0].meta, "written 40 min ago");
  const unknown = knowsGroups({ files: [{ name: "RECAP.md", text: "x" }] }, null).find((g) => g.key === "handovers");
  assert.equal(unknown.items[0].meta, "RECAP.md", "no time known: no age claimed");
});

// ---- a fresh agent's Terminal: the LIVE line names its working folder and when it started, where Core reports them --------------
test("the Live line is '● Live · ~/code/site · started <time>' where Core reports them; else the name, app and state; About's Started", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 4, 12) }); // Keep the rendering clock in the fixture year.
  const { startedWords } = await import("../web/places/agents/index.mjs");
  const { aboutRows, AWORDS } = await import("../web/places/agents/agent-page.mjs");
  const live = agent({ activity: "needs-input", lastActivity: ago(1), workdir: "~/code/harbor-site", startedAt: ago(30) });
  const h = toHtml(liveTpl(live));
  assert.match(h, /^<span class="or-dot working"[^>]*><\/span>Live · <span class="v2a-livedir" title="~\/code\/harbor-site">~\/code\/harbor-site<\/span> · <span class="v2a-livestart">started [^<]+<\/span>$/);
  assert.doesNotMatch(h, /Codex|Waiting at a prompt/, "the state is the header's, above");
  assert.equal(startedWords(new Date(2026, 11, 4, 8, 58).toISOString(), new Date(2026, 11, 4, 12, 0)).replace(/\s/g, " "), new Date(2026, 11, 4, 8, 58).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " "), "today: the clock");
  assert.match(startedWords(new Date(2026, 10, 26, 16, 20).toISOString(), new Date(2026, 11, 4, 12, 0)), /^26 Nov, 4:20\sPM$/, "before today: day first");
  assert.match(toHtml(liveTpl(agent({ workdir: "~/code/x" }))), /Live · <span class="v2a-livedir"[^>]*>~\/code\/x<\/span>$/, "only what's reported: no start time, no 'started'");
  assert.match(toHtml(liveTpl(agent({ activity: "working", lastActivity: ago(2) }))), /<\/span>Live$/, "neither reported: Live alone");
  const rows = (ab) => aboutRows(agent(ab), { lead: null }, { APP: { codex: "Codex" }, appIcon: () => "", machine: "m" }).state;
  assert.deepEqual(rows({ startedAt: ago(30) }).map(([k]) => k), [AWORDS.state, AWORDS.network, AWORDS.started]);
  assert.match(String(rows({ startedAt: new Date(2026, 10, 26, 16, 20).toISOString() })[2][1]), /^26 Nov, 4:20\sPM$/);
  assert.deepEqual(rows({}).map(([k]) => k), [AWORDS.state, AWORDS.network], "not sent: no Started row");
});

test("the Live line, the host: Core's cwd as '~/…' under this user's home (the home's path stays here), else as reported; startupCompletedAt as startedAt", async () => {
  const { aboutOf, workdirOf } = await import("../server/host.mjs");
  assert.equal(workdirOf("/home/rosa/code/harbor-site", "/home/rosa"), "~/code/harbor-site");
  assert.equal(workdirOf("/home/rosa", "/home/rosa"), "~");
  assert.equal(workdirOf("/home/rosalind/x", "/home/rosa"), "/home/rosalind/x", "a sibling folder isn't under the home");
  assert.equal(workdirOf("/srv/sites/harbor", "/home/rosa"), "/srv/sites/harbor");
  for (const bad of [null, "", "code/x", "/a\0b", 7]) assert.equal(workdirOf(bad, "/home/rosa"), null, String(bad));
  // A symlinked or bind-mounted home matches by its real path too; macOS compares case-insensitively; elsewhere case counts.
  const linked = { platform: "linux", real: (h) => (h === "/home/rosa" ? "/data/users/rosa" : h) };
  assert.equal(workdirOf("/data/users/rosa/code/harbor-site", "/home/rosa", linked), "~/code/harbor-site", "Core reports the real path");
  assert.equal(workdirOf("/data/users/rosa", "/home/rosa", linked), "~");
  assert.equal(workdirOf("/home/rosa/code", "/home/rosa", linked), "~/code", "the home as written still matches");
  assert.equal(workdirOf("/data/users/rosalind/x", "/home/rosa", linked), "/data/users/rosalind/x", "a sibling of the real home isn't under it");
  const mac = { platform: "darwin", real: () => null };
  assert.equal(workdirOf("/users/rosa/Code/Harbor", "/Users/rosa", mac), "~/Code/Harbor", "macOS: any case; the rest keeps Core's own case");
  assert.equal(workdirOf("/USERS/ROSA", "/Users/rosa", mac), "~");
  assert.equal(workdirOf("/users/rosa/x", "/Users/rosa", { platform: "linux", real: () => null }), "/users/rosa/x", "Linux: case counts");
  assert.equal(workdirOf("/srv/sites/harbor", "/home/rosa", linked), "/srv/sites/harbor", "outside the home: the path as Core reports it");
  assert.equal(workdirOf("/home/rosa/x", "/home/rosa", { platform: "linux", real: () => "/" }), "~/x", "a real path of / is never a home");
  // A path past 300 characters ends in an ellipsis.
  const long = workdirOf(`/srv/${"a".repeat(400)}`, "/home/rosa");
  assert.equal(long.length, 300); assert.ok(long.endsWith("…")); assert.ok(long.startsWith("/srv/aaa"));
  assert.equal(workdirOf(`/srv/${"b".repeat(295)}`, "/home/rosa"), `/srv/${"b".repeat(295)}`, "300 exactly: whole");
  const ab = aboutOf({ logicalId: "lead.harbor-lead", cwd: "/home/rosa/code/harbor-site", startupCompletedAt: "2026-12-04T08:58:00.000Z" }, { home: "/home/rosa" });
  assert.equal(ab.workdir, "~/code/harbor-site"); assert.equal(ab.startedAt, "2026-12-04T08:58:00.000Z");
  const none = aboutOf({ logicalId: "lead.x", startupCompletedAt: "not a time" });
  assert.equal(none.workdir, null); assert.equal(none.startedAt, null);
});

// The strip said LIVE (and a stopped seat's chip, running) under "That machine isn't answering." / "<agent> isn't running.".
test("the LIVE line says LIVE only while the terminal is connected; a stopped seat reads Stopped, never running", () => {
  const waiting = agent({ activity: "needs-input", lastActivity: ago(3) });
  assert.match(toHtml(liveTpl(waiting, null, { live: false })), /^<span class="or-dot waiting"[^>]*><\/span>Waiting at a prompt · 3 min$/, "down: the state, without Live");
  assert.match(toHtml(liveTpl(waiting, null, { live: true })), /<\/span>Live$/);
  const h = toHtml(liveTpl(agent({ workdir: "~/w5/project", startedAt: ago(30) }), null, { live: false }));
  assert.match(h, /^<span class="or-dot [^"]*"[^>]*><\/span>(<!---->)*<span class="v2a-livedir"[^>]*>~\/w5\/project<\/span>(<!---->)* · (<!---->)*<span class="v2a-livestart">started /, "no LIVE and no leading separator");
  assert.doesNotMatch(h, /Live/);
  // A relay close that says the session is gone marks the agent exited: the one set of state words then say Stopped (never Running).
  const stopped = { ...waiting, state: "exited" };
  assert.match(toHtml(liveTpl(stopped, null, { live: false })), /<\/span>Stopped$/);
  assert.match(toHtml(stateChip(stopped)), /data-true-state="stopped"/);
  assert.match(toHtml(liveTpl({ ...agent({ workdir: "~/x" }), state: "detached" }, null, { live: false })), /class="v2-lost"[\s\S]*Stopped unexpectedly[\s\S]*~\/x/, "its icon never stands without its words");
});
