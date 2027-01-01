// A closed card showed one line, ONE option (the recommended
// one, answering at once, unread) and Later; a card with no recommended option showed none; a link to a card on another machine said it
// wasn't waiting. Now: every option, recommended first, opens the card with it chosen (the whole text before Decide); A answers only an
// open card; a bare id opens its card on any machine; a read that missed a machine never says "not waiting".
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { pickOptionsOf, recOf, searchViews, byOpenId, keyOf, incompleteRead } from "../web/places/needs/index.mjs";

const ask = (options, extra = {}) => ({ id: "qitem-20261211070503-0000000000000004", machine: "station-b", revision: "r1", ask: { questions: [{ id: "learn-course", question: "Still want the /learn course?", options }] }, ...extra });
const data = { canAnswer: true, canWrite: true };

test("a closed card offers EVERY option of its one question, recommended first; none is hidden for lacking a recommendation", () => {
  assert.deepEqual(pickOptionsOf(ask([{ id: "pursue", label: "Pursue" }, { id: "retire", label: "Retire" }]), data).map((p) => p.label), ["Pursue", "Retire"]);
  assert.deepEqual(pickOptionsOf(ask([{ id: "a", label: "Keep" }, { id: "b", label: "Rename", recommended: true }]), data).map((p) => [p.label, p.recommended]), [["Rename", true], ["Keep", false]]);
  assert.deepEqual(pickOptionsOf(ask([{ id: "a", label: "A" }]), { canAnswer: false }), [], "can't answer here: none");
  assert.deepEqual(pickOptionsOf(ask([{ id: "a", label: "A" }], { open: false, ask: { questions: [{ id: "q", options: [{ id: "a", label: "A" }] }], recorded: true } }), data), [], "decided: none");
  assert.deepEqual(pickOptionsOf(ask([{ id: "a", label: "A" }], { parked: true }), data), [], "parked on an agent: none");
  assert.ok(recOf(ask([{ id: "b", label: "Rename", recommended: true }]), data), "the recommendation is still known (A on an open card)");
});

// A closed card's choice answers in ONE click, as a one-time answer
// with exactly that option; A still answers only an open card.
test("the page: a closed card's option answers in one click (that option, one-time); A answers only an open one", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /one1 \? html`<button class="btn sec sm" type="button" data-snap=/, "no separate one-tap recommendation");
  assert.match(src, /picks\.map\(\(p\) => html`<button class="btn sec sm" type="button" data-pick=\$\{keyOf\(i\)\}/);
  assert.match(src, /if \(ds\.pick\) \{[\s\S]*?pressed\(t\); await act\(\(\) => answer\(it, \{ choices: \{ \[ds\.q\]: ds\.o \} \}, \{ quick: true \}\)\); return;/);
  assert.match(src, /if \(rec && r\.open === keyOf\(i\)\) \{/);
});

test("a bare id opens its card on another machine; a read that missed a machine says the card couldn't be read, never 'not waiting'", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  // One search across views (searchViews), shared by Go to a ref, ?ref= and a bare id; filters cleared.
  assert.match(src, /const s = await searchViews\(ctx, r, awayNow\?\.size \? \{ \.\.\.d, items: d\.items\.filter\(\(i\) => !awayNow\.has\(keyOf\(i\)\)\) \} : d, byOpenKey\(r\.open\), signal, byOpenId\(r\.open\)\); if \(!s\) return;\n\s+if \(s\.item\) \{ ctx\.go\(ctx\.href\(\{ needs: \{ layer: s\.layer, open: keyOf\(s\.item\) \} \}\), \{ replace: true \}\); return; \}/);
  assert.match(src, /if \(!String\(r\.open\)\.includes\("\/"\)\) \{ bareRef = r\.open; bareViewsFailed = s\.failed; \} else if \(s\.failed\) viewsUnread = true;/, "in no view: find's fallback for a bare id, even when a view failed (its 'not here' then isn't definite); a machine's key that a failed view may hold: the unread note");
  assert.match(src, /if \(r\.open && d\?\.known && !\(d\.items \?\? \[\]\)\.some\(\(i\) => keyOf\(i\) === r\.open && !awayNow\?\.has\(keyOf\(i\)\)\)\)/, "any key is searched in every view, another machine's <machine>/<id> included");
  assert.match(src, /\? \(viewsUnread \|\| incompleteRead\(d\)/, "a failed view is a read that may be missing it");
  assert.equal((src.match(/for \(const layer of \[r\.layer, \.\.\./g) ?? []).length, 1, "one copy of the view search");
  assert.match(src, /\(viewsUnread \|\| incompleteRead\(d\) \|\| offMayHold\(d, r\.open\)\n(\s+\/\/[^\n]*\n)+\s+\? html`<p class="sub" role="note" data-open-unread>\$\{NEXT_WORDS\.openUnread\}<\/p>`/);
  assert.match(src, /export const incompleteRead = \(x\) => \(x\?\.machinesDown\?\.length \?\? 0\) > 0 \|\| !!x\?\.partial \|\| \(x\?\.unreadable \?\? 0\) > 0 \|\| !!x\?\.listBounded \|\| !!\(x\?\.servedFrom && x\?\.refresh === "failed"\);/);
});

test("a non-recommended option clicked on the closed card sends THAT option, once, never the recommendation", async () => {
  const saved = { document: globalThis.document, location: globalThis.location, CSS: globalThis.CSS };
  globalThis.document = { querySelector: () => ({}) }; globalThis.location = { pathname: "/needs", search: "" }; globalThis.CSS = { escape: (s) => s };
  let undoMs = 0, timing = /** @type {any} */ (null);
  try {
    const { default: needs, answerTiming } = await import("../web/places/needs/index.mjs");
    undoMs = answerTiming.undoMs; answerTiming.undoMs = 0; timing = answerTiming;   // A holds its answer (test/needs-quick-hold.test.mjs); not here
    const { fakeEl } = await import("./browser/tpl-string.mjs");
    const id = "qitem-h1-pick-then-a";
    const it = { id, title: "Still want the course?", revision: "dr-1", layer: "current", open: true, assignee: { kind: "you", address: "maya@external" },
      from: { kind: "agent", name: "impl", address: "impl@team" }, reference: { ref: "GEN-0001" },
      ask: { intent: "decision", questions: [{ id: "q1", question: "Still want it?", options: [{ id: "pursue", label: "Pursue", recommended: true }, { id: "retire", label: "Retire" }] }] } };
    const posts = [];
    const body = { known: true, viewKey: "h1", items: [it], counts: { current: 1 }, workstreams: [], unregistered: [], none: 1, canWrite: true, canAnswer: true };
    const ctx = { api: async (_u, o) => { if (o?.method === "POST") { posts.push(typeof o.body === "string" ? JSON.parse(o.body) : o.body); return { ok: true, outcome: "recorded", item: { ...it, open: false } }; } return body; },
      href: () => "/needs", badge() {}, go() {}, store: { get: () => null, set() {} } };
    const e = fakeEl({ innerHTML: "", listeners: {}, contains: () => true, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
    const signal = new AbortController().signal;
    await needs.main(e, { layer: "current", stream: "all" }, ctx, signal);
    // The closed card's "Retire": one click answers with it, never the recommended Pursue.
    const btn = { disabled: false, textContent: "Retire", setAttribute() {}, dataset: { pick: id, q: "q1", o: "retire" } };
    await e.listeners.click({ target: { closest: () => btn } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(posts.length, 1, "one click, one answer");
    assert.deepEqual(posts[0].choices, { q1: "retire" });
    assert.equal(posts[0].decision?.kind ?? "one-time", "one-time", "a one-click answer never saves a standing decision the person didn't see");
  } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; if (timing) timing.undoMs = undoMs; }
});

// The closed card's options are "btn sec" buttons, and the shell's section rules (.sec, .sec + .sec)
// also matched them: every option after the first lost its outline and dropped 20px under a line, so the first option looked recommended
// on a card with none (Pursue / Retire), and "Recommended" stacked under the label. And a card opened by a link, an option or A near the
// bottom showed only its title: the scroll went to its head, already on screen, leaving the text and Decide below.
test("a secondary button is never styled as a section; an opened card is scrolled into view whole, not just its head", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /(^|[\s}])\.sec\s*\+\s*\.sec\s*\{/m, "the sibling rule names sections only");
  assert.doesNotMatch(css, /(^|[\s}])\.sec\s*\{/m, "the section rule names sections only");
  assert.match(css, /\.sec:not\(\.btn\) \+ \.sec:not\(\.btn\)\{/);
  const home = fs.readFileSync(new URL("../web/places/home/home.css", import.meta.url), "utf8");
  assert.match(home, /\.ask-card \.qa \.btn \.rec\{/, "the closed card's Recommended is the open card's tag");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(r\.open && openSeen\.get\(d\.viewKey\) !== r\.open\) el\.querySelector\(`\[data-open="\$\{CSS\.escape\(r\.open\)\}"\]`\)\?\.closest\("\.ask-card"\)\?\.scrollIntoView\(\{ block: "nearest" \}\);/);
});

// With every option on the closed card (and Later), the options bar never shrank
// (flex:none), so a long title was crushed to one word per line (98 px wide at 1440, 0 px at 1100). The bar now wraps within 60%
// of the head (the narrow layout stacks it under the title, full width).
test("the closed card's options bar wraps within 60% of the head, so the title always keeps room to read", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /\.ask-card \.qa\{display:flex;gap:8px;align-items:center;flex:0 0 auto;max-width:60%;flex-wrap:wrap;justify-content:flex-end\}/);
  assert.match(css, /@container st \(max-width: 760px\)\{ \.ask-card \.hd\{flex-direction:column\} \.ask-card \.qa\{justify-content:flex-start;max-width:none\} \}/);
});

// The open card, the closed card's options and A decide with one rule. An OPEN card already recorded (or with every
// question answered) or one in History offered options, and A sent the recommendation, though there was nothing left to decide.
test("one rule: an open card already answered, or one in History, offers no option and A has nothing to send", () => {
  const recd = ask([{ id: "b", label: "Rename", recommended: true }], { open: true, ask: { questions: [{ id: "q", options: [{ id: "b", label: "Rename", recommended: true }] }], recorded: { at: "2026-12-11T11:00:00Z" } } });
  assert.deepEqual(pickOptionsOf(recd, data), [], "open but recorded: none");
  assert.equal(recOf(recd, data), null, "open but recorded: A sends nothing");
  const all = ask([{ id: "b", label: "Rename", recommended: true }], { ask: { questions: [{ id: "q", options: [{ id: "b", label: "Rename", recommended: true }] }], answers: { q: "b" } } });
  assert.deepEqual(pickOptionsOf(all, data), [], "every question answered: none");
  assert.equal(recOf(all, data), null);
  const fresh = ask([{ id: "b", label: "Rename", recommended: true }]);
  assert.deepEqual(pickOptionsOf(fresh, data, "decided"), [], "in History: none");
  assert.equal(recOf(fresh, data, "decided"), null, "in History: A sends nothing");
  assert.ok(recOf(fresh, data, "current"), "the same card in Current still has its recommendation");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const answerable = answerableHere\(i, data, r\.layer\);/, "the open card uses the one rule");
  assert.match(src, /const picks = pickOptionsOf\(i, data, r\.layer\);/);
  assert.match(src, /const rec = recOf\(i, d, r\.layer\);/, "A uses it too");
});

// .btn is nowrap, so one long option label overran the title on wide screens inside the 60% bar; it wraps at every width.
test("a long option label wraps inside the bar at every width, not only narrow", () => {
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  assert.match(css, /\.ask-card \.qa \.btn\{flex:0 0 auto;white-space:normal;height:auto;max-width:100%;text-align:left;overflow-wrap:break-word\}/);
  // With overflow-wrap:anywhere and a shrinking bar, short options squeezed ("Post as / written", one
  // letter a line in a flex button) and the tag broke ("Recom / mended"). The bar keeps its options' width up to 60%, a button keeps its
  // own, break-word never shrinks a label below its longest word, and the tag never wraps.
  assert.doesNotMatch(css, /\.ask-card \.qa \.btn\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.ask-card \.qa \.btn \.rec\{white-space:nowrap;flex:none\}/);
  assert.ok(!/openrig-shell\[narrow\][^{]*\.qa \.btn\{white-space:normal/.test(fs.readFileSync(new URL("../web/places/needs/needs.css", import.meta.url), "utf8")), "one rule, not a narrow copy");
});

// The view search's behaviour, on a fake api: this view first, the others in order; a failed view reported; a bare id
// matches its own key or exactly one machine's card.
test("searchViews: this view first, then the rest; a hit names its view; a miss says whether a view couldn't be read", async () => {
  const views = { later: { known: true, items: [{ id: "qitem-b" }] }, withdrawn: null, fyi: { known: true, items: [] }, decided: { known: true, items: [{ id: "qitem-c", machine: "m2" }] } };
  const asked = [], ctx = { api: (u) => { const l = new URL(u, "http://x").searchParams.get("layer") || "current"; asked.push(l); return Promise.resolve(views[l]); } };
  const sig = new AbortController().signal, here = { known: true, items: [{ id: "qitem-a" }] }, r = { layer: "current" };
  assert.deepEqual(await searchViews(ctx, r, here, byOpenId("qitem-a"), sig), { layer: "current", item: { id: "qitem-a" } });
  assert.deepEqual(asked, [], "found on screen: nothing fetched");
  const hit = await searchViews(ctx, r, here, byOpenId("qitem-c"), sig);
  assert.deepEqual([hit.layer, keyOf(hit.item)], ["decided", "m2/qitem-c"], "another machine's card, by its bare id");
  assert.deepEqual(asked, ["later", "withdrawn", "fyi", "decided"]);
  assert.deepEqual(await searchViews(ctx, r, here, byOpenId("qitem-z"), sig), { failed: true }, "Withdrawn couldn't be read: the miss says so");
  const gone = new AbortController(); gone.abort();
  assert.equal(await searchViews(ctx, r, here, byOpenId("qitem-z"), gone.signal), null, "the page moved on");
  const two = [{ id: "qitem-d", machine: "m1" }, { id: "qitem-d", machine: "m2" }];
  assert.equal(byOpenId("qitem-d")(two), null, "two machines with that id: the link can't say which");
  assert.deepEqual(byOpenId("m1/qitem-d")(two), two[0], "a machine key is exact");
});

// A view read only in part (another machine unreachable, a partial or bounded list) counts as unread, so a bare id to
// a card on an unreachable machine says "couldn't be read", never "No card"; find's not-found without a why keeps the page's own line.
test("a partly read view counts as unread; a bare id's find miss keeps 'isn't waiting · See it in Work'; only definite answers clear the card", async () => {
  for (const x of [{ machinesDown: ["m2"] }, { partial: true }, { unreadable: 1 }, { listBounded: true }, { servedFrom: "cache", refresh: "failed" }]) assert.equal(incompleteRead(x), true, JSON.stringify(x));
  assert.equal(incompleteRead({ known: true, items: [] }), false);
  const ctx = { api: () => Promise.resolve({ known: true, items: [] }) }, sig = new AbortController().signal;
  assert.deepEqual(await searchViews(ctx, { layer: "current" }, { known: true, items: [], machinesDown: ["m2"] }, byOpenId("qitem-x"), sig), { failed: true });
  assert.deepEqual(await searchViews(ctx, { layer: "current" }, { known: true, items: [] }, byOpenId("qitem-x"), sig), { failed: false });
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(incompleteRead\(x\) \|\| offMayHold\(x, r\.open\)\) failed = true;/);
  // A machine that isn't connected wasn't read: a miss that may be there is "couldn't be checked", a miss elsewhere is a miss.
  const off = { known: true, items: [], machinesOff: [{ id: "lab", name: "Lab", since: null }] };
  assert.deepEqual(await searchViews(ctx, { layer: "current", open: "lab/qitem-x" }, off, byOpenId("lab/qitem-x"), sig), { failed: true });
  assert.deepEqual(await searchViews(ctx, { layer: "current", open: "dock/qitem-x" }, off, byOpenId("dock/qitem-x"), sig), { failed: false });
  assert.match(src, /const sure = definite && !\(bareViewsFailed && f\?\.found === false\);\n\s+if \(bareRef\) \{ if \(sure\) \{ refMiss = definite; r = \{ \.\.\.r, open: "" \}; \} else if \(!f \|\| f\.ok === false \|\| bareViewsFailed\) viewsUnread = true; \}/, "a bare id: definite answers only; else the page's own line, or the unread note when a view wasn't read whole");
  assert.match(src, /refMiss = NWORDS\.refNotYet\(shown\);   \/\/ r\.open stays/, "not yet: the card still opens on a later reread");
  // One search: the sidebar's Go to a ref box folded into the list's search; a ?ref= link still finds its card (find above).
  assert.doesNotMatch(src, /nd-goref/, "no second search box in the sidebar");
});

// A bare id whose card is still waiting but not in the list yet (a fresh Press page) shows one line, "not yet", never also
// "isn't waiting"; a later reread that brings it in still opens it (open is kept).
test("a find notice suppresses the 'isn't waiting' line", () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const lost = r\.open && !refMiss && !justDecided\.length &&/);
  assert.match(src, /refMiss = NWORDS\.refNotYet\(shown\);   \/\/ r\.open stays/);
});

// A closed question whose choices came as text (no option buttons) offered only Later. It now has one Answer button that opens
// it (the same data-open the card's head uses), and only where it can be answered here and no other way in is on the card.
test("a closed question with no option buttons offers Answer, which opens it; never only Later", async () => {
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('!picks.length && canAnswer && i.ask && !i.update && !i.permission && !there && !linkHref && !todoDone(i, data, r.layer) ? html`<button class="btn sec sm" type="button" data-answer-open=${keyOf(i)}>${NWORDS.answerOpen}</button>` : nothing}'));
  assert.ok(src.includes('const t = /** @type {HTMLButtonElement} */ (/** @type {Element} */ (e.target).closest("button,[data-open]"));'), "the button is the click's target");
  assert.ok(src.includes('if (ds.answerOpen) { refocus = ds.answerOpen; ctx.go(ctx.href({ needs: { ...r, open: ds.answerOpen } }), { replace: true }); return; }'), "and opens its card, never toggles it shut");
  assert.ok(!/data-open=\$\{keyOf\(i\)\} data-answer-open/.test(src), "data-open stays the card head's alone");
  const { NWORDS } = await import("../web/places/needs/filters.mjs");
  assert.equal(NWORDS.answerOpen, "Answer");
  assert.deepEqual(pickOptionsOf({ id: "q1", ask: { questions: [{ id: "tagline", question: "Which tagline?" }] } }, data), [], "a text-only question has no option buttons, so Answer is what it shows");
});

// The person met seat addresses ("from dev-build@starter", "New app · ask operator-agent"). A card names its
// asker by name (a kernel seat as "your Operator"); Apps' New app line names who builds it the same way.
test("a card's asker and Apps' New app line name an agent, never its address", async () => {
  const { seatWords } = await import("../web/places/needs/index.mjs");
  assert.equal(seatWords("dev-build@starter"), "dev-build");
  assert.equal(seatWords("operator-agent@kernel"), "your Operator");
  assert.equal(seatWords("advisor-lead@kernel"), "your Advisor");
  // The one kernel mapping (kernelNameOf): the Queue worker by its name, never "your Queue"; OpenRig's own sender is no member.
  assert.equal(seatWords("queue-worker@kernel"), "your Queue worker");
  assert.equal(seatWords("daemon@kernel"), "daemon");
  // Another computer's kernel member (a three-part address) is never "your": it reads with its location, the one place the card names,
  // even alone on the page (no namesake to read it apart).
  const { fromWords } = await import("../web/places/needs/index.mjs");
  assert.equal(seatWords("operator-agent@kernel@macmini"), "Operator · macmini");
  assert.equal(seatWords("advisor-lead@kernel@cloud1"), "Advisor · cloud1");
  assert.equal(seatWords("dev-build@starter@macmini"), "dev-build");
  assert.equal(fromWords({ kind: "agent", address: "operator-agent@kernel@macmini" }, () => "Operator"), "Operator · macmini", "a lone remote Operator");
  assert.equal(fromWords({ kind: "agent", address: "operator-agent@kernel" }), "your Operator", "this computer's own");
  const src = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('? seatWords(a) : whoWords(from); };'), "the card's from line uses it");
  assert.ok(src.includes('const apart = named && partyAddress(from) ? named(partyAddress(from)) : "";'), "and reads a namesake on the page apart first");
  const apps = fs.readFileSync(new URL("../web/places/apps/index.mjs", import.meta.url), "utf8");
  assert.ok(apps.includes('const lead = ctx.lead ? leadName(ctx.lead) : "";'), "New app names the lead as the empty state does (leadName)");
  const { leadName } = await import("../web/places/apps/index.mjs");
  assert.equal(leadName("operator-agent@kernel"), "your Operator"); assert.equal(leadName("dev-build@starter"), "dev-build");
  assert.equal(leadName("queue-worker@kernel"), "your Queue worker", "Apps reads the same mapping");
});

test("a link's exact key is looked for in every view before another machine's card with the same id: a home card's link never opens a remote one", async () => {
  const { searchViews, byOpenKey, byOpenId } = await import("../web/places/needs/index.mjs");
  const home = { id: "qitem-same", title: "Home's" }, remote = { id: "qitem-same", machine: "laptop", title: "The laptop's" };
  const views = { current: [remote], later: [home] };
  const ctx = { api: async (u) => ({ known: true, items: /layer=later/.test(u) ? views.later : /layer=/.test(u) ? [] : views.current }) };
  const r = { layer: "current" }, signal = new AbortController().signal, d = { known: true, items: views.current };
  const hit = await searchViews(ctx, r, d, byOpenKey("qitem-same"), signal, byOpenId("qitem-same"));
  assert.equal(hit?.layer, "later"); assert.equal(hit?.item, home, "the home card, in Saved for later, not the laptop's in Current");
  // No home card anywhere: the one remote card with that id is still found (a bare id's old link).
  views.later = [];
  const lone = await searchViews(ctx, r, d, byOpenKey("qitem-same"), signal, byOpenId("qitem-same"));
  assert.equal(lone?.item, remote);
  // A view that couldn't be read may hold the home card: never the remote one then.
  const ctx2 = { api: async (u) => (/layer=later/.test(u) ? null : { known: true, items: /layer=/.test(u) ? [] : [remote] }) };
  const unsure = await searchViews(ctx2, r, d, byOpenKey("qitem-same"), signal, byOpenId("qitem-same"));
  assert.equal(unsure?.item, undefined); assert.equal(unsure?.failed, true);
});
