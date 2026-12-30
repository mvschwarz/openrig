// Work for missions: a slice OpenRig projects reads INTENT -> PLAN -> DELIVERED -> Now; a mission's slices are a table
// (slice | owner | where | next step and who it waits on | proof | last moved), stuck and needing you first, proven last; and its work in no
// slice is listed, never hidden. The slice shapes are the host's (server/places/work.mjs planOf with lib/scope-read.mjs); text invented.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml } from "./browser/tpl-string.mjs";
import { html } from "../web/shell/tpl.mjs";
import * as plan from "../web/places/work/plan.mjs";

const ctx = { href: (t) => JSON.stringify(t), lead: "lead@w" };
const text = (h) => h.replace(/<(td|th|br)\b[^>]*>/g, " ").replace(/<[^>]*>/g, "").replace(/&#39;/g, "'").replace(/&amp;/g, "&").replace(/[◔]/g, "").replace(/\s+/g, " ").trim();
const mission = { id: "m", title: "Menu", project: "p" };
const DETAIL = { intent: "A guest reads the menu on a phone.", plan: ["The menu fits a phone.", "Prices show in euros."],
  delivered: [{ n: 1, text: "A phone capture of the menu.", paired: true, proofs: [{ verdict: "PASS", kind: "qa", media: ["menu.png"], file: "proof/C1.md" }] },
    { n: 2, text: "Prices read in euros.", paired: false, proofs: [] }], stage: "wip", status: "active", paired: 1, total: 2, now: "Menu page built; QA's phone walk next." };

test("a projected slice: Intent, Plan (its mini-requirements), Delivered (proof or 'Not yet', and the count), then Now", () => {
  const s = { key: "02-menu", title: "Menu on a phone", rows: [], scope: { stage: "wip", paired: 1, total: 2, detail: DETAIL }, openWork: [] };
  const h = toHtml(plan.slicePage({ mission, slice: s }, ctx)), t = text(h);
  // The sections by their headings (the page's meta line can say "Planned", so never by the bare word).
  const at = (w) => h.search(new RegExp(`<h3 class="h3s">${w}\\b`));
  for (const w of ["Intent", "Plan", "Delivered", "Now"]) assert.ok(at(w) >= 0, w);
  assert.ok(at("Intent") < at("Plan") && at("Plan") < at("Delivered") && at("Delivered") < at("Now"), "in that order");
  assert.match(t, /A guest reads the menu on a phone\./, "Core's intent, with no one-line intent in the SPEC");
  assert.match(t, /1 of 2 proven/); assert.match(t, /PASS \(qa\) · 1 file/); assert.doesNotMatch(t, /menu\.png/, "no raw file names"); assert.match(t, /Prices read in euros\.\s*Not yet/);
  assert.doesNotMatch(t, /Studio doesn't track promises/, "never the Notes fallback");
});

const it = (o) => ({ open: 0, needsYou: 0, stuck: 0, noOne: false, owner: null, next: null, last: null, ...o });
test("a mission's slices: a table, stuck/needs-you first, moving next, proven last; owner, next step and who it waits on; 'No one on this'", () => {
  const slices = [
    { key: "01-done", title: "Done one", scope: { paired: 2, total: 2 }, run: it({ last: { at: "2026-12-15T10:00:00Z" } }) },
    { key: "02-idle", title: "Idle one", scope: { paired: 0, total: 3 }, run: it({ noOne: true }) },
    { key: "03-moving", title: "Moving one", scope: { paired: 0, total: 2 }, run: it({ open: 1, owner: { kind: "agent", name: "dev-build", address: "dev-build@w" },
      next: { id: "qitem-20261216030000-aaaaaaaa", title: "Build the menu page", who: { kind: "agent", name: "dev-build", address: "dev-build@w" } } }) },
    { key: "04-stuck", title: "Stuck one", scope: { paired: 0, total: 1 }, run: it({ open: 1, stuck: 1, next: { id: "qitem-20261216030000-bbbbbbbb", title: "Pick the font", who: { kind: "you" } } }) },
  ];
  const h = toHtml(plan.sliceTable({ mission, slices }, ctx)), t = text(h);
  assert.deepEqual([...h.matchAll(/data-slice="([^"]+)"/g)].map((m) => m[1]), ["04-stuck", "03-moving", "02-idle", "01-done"]);
  // The next step sits under the slice's name (six columns crushed every cell at a laptop's width); then where, owner, proof, moved.
  assert.match(t, /Stuck one\s*Next\s*Pick the font\s*· waits on you\s*Stuck.*Not yet/);
  assert.match(t, /Moving one\s*Next\s*Build the menu page\s*· waits on dev-build\s*Building\s*dev-build\s*Not yet/);
  assert.match(t, /Idle one\s*Paused\s*No one on this/, "moved, then quiet: the drift pair");
  assert.match(t, /Done one.*Proven.*Proven/);
  for (const w of ["Slice", "Where", "Owner", "Proven", "Moved"]) assert.match(h, new RegExp(`<th[^>]*>${w}</th>`), w);
  assert.match(h, /<td class="wk-c-where bad">Stuck<\/td>/, "stuck in the danger tone");
});

// A built and tested slice whose proof wasn't recorded read "Paused · No one on this". Its work closed as done, so it
// reads "Awaiting proof" in the waiting tone, sits in the board's In QA column, and never says No one on this.
test("a slice whose work closed as done with no proof recorded reads 'Awaiting proof' (In QA on the board), never Paused or No one on this", () => {
  const slices = [{ key: "01-built", title: "Built one", scope: { paired: 0, total: 2 }, run: it({ awaitingProof: true, last: { at: "2026-12-16T15:00:00Z" } }) }];
  const h = toHtml(plan.sliceTable({ mission, slices }, ctx)), t = text(h);
  assert.match(h, /<td class="wk-c-where wait">Awaiting proof<\/td>/);
  assert.doesNotMatch(t, /Paused|No one on this/);
  assert.equal(plan.whereWords({ scope: { paired: 0, total: 2 }, run: it({ awaitingProof: true }) }), "Awaiting proof");
  assert.equal(plan.whereWords({ scope: { paired: 0, total: 2 }, run: it({ noOne: true }) }), "Paused", "the drift keeps its words");
});

test("'Not in a slice': the mission's open work in none of its slices, each a link; none, nothing shown", () => {
  const loose = [{ id: "qitem-20261216030000-cccccccc", title: "conversation-0a75170457e7@kernel closed: a loose end", assignee: { kind: "agent", name: "dev-review", address: "dev-review@w" } }];
  const t = text(toHtml(plan.driftHtml({ notInSlice: loose }, ctx)));
  assert.match(t, /Not in a slice · 1/); assert.match(t, /your conversation closed: a loose end · dev-review/);
  assert.equal(plan.driftHtml({ notInSlice: [] }, ctx), "");
});

import * as svc from "../web/places/work/services.mjs";
test("Work's opening view: one row per live mission (intent, slices by where they are, what needs attention), stuck and needs-you first, done last and folded", () => {
  const sl = (key, o) => ({ key, title: key, ...o });
  const missions = [
    { id: "quiet", title: "Quiet", intent: "Not started.", health: { open: 0, needsYou: 0, stuck: 0, last: null }, slices: [sl("a", { scope: { paired: 0, total: 1 }, run: { noOne: true } })] },
    { id: "done", title: "Finished", health: { open: 0 }, slices: [sl("a", { scope: { paired: 2, total: 2 } })] },
    { id: "moving", title: "Moving", health: { open: 2, needsYou: 0, stuck: 0, last: "2026-12-16T03:00:00Z" }, notInSlice: 3, slices: [sl("a", { scope: { paired: 0, total: 2 }, run: { open: 2 } })] },
    { id: "hot", title: "Hot", intent: "conversation-0a75170457e7@kernel asked for this.", health: { open: 1, needsYou: 1, stuck: 1 }, slices: [sl("a", { scope: { paired: 0, total: 1 }, run: { open: 1, stuck: 1 } }), sl("b", { scope: { paired: 1, total: 1 } })] },
  ];
  const h = toHtml(svc.missionsOverview([{ project: "p", title: "P", missions }], ctx, null)), t = text(h);
  assert.deepEqual([...h.matchAll(/data-mission="([^"]+)"/g)].map((m) => m[1]), ["hot", "moving", "quiet", "done"]);
  assert.match(t, /Hot\s*your conversation asked for this\. 1 Stuck · 1 Proven 1 stuck\s*1 needs you/);
  assert.match(t, /Moving 1 Building 3 not in a slice/);
  assert.match(t, /Quiet\s*Not started\. 1 Paused 1 with no one on it/);
  assert.match(h, /<details class="wk-done"><summary class="h3s">Done \(1\)<\/summary>/, "done last, folded");
});

test("the projected slice page leads with where it is, who's on it and a glance at plan, proven, open and what it waits on; its files are cards that open beside the page", () => {
  const s = { key: "08-work", title: "Slice 08 — Work: a place to run missions", rows: [], scope: { paired: 1, total: 2, detail: DETAIL },
    run: { open: 2, needsYou: 0, stuck: 0, noOne: false, owner: { kind: "agent", name: "dev-build", address: "dev-build@w" }, next: { id: "q1", title: "Build it", blockedOn: "external:review" }, last: { at: new Date().toISOString() } },
    specFile: { root: "work", path: "m/slices/08-work/SPEC.md" }, progressFile: { root: "work", path: "m/slices/08-work/PROGRESS.md" }, proofFile: null,
    openWork: [{ id: "q1", title: "Build it", assignee: { kind: "agent", name: "dev-build" } }] };
  const h = toHtml(plan.slicePage({ mission, slice: s }, ctx)), t = text(h);
  assert.match(h, /<h2 class="t" style="margin-top:4px">Work: a place to run missions<\/h2>/, "the title without its 'Slice 08 —'");
  assert.match(t, /Building/); assert.match(t, /dev-build/); assert.match(t, /moved /);
  assert.match(h, /class="wk-glance"/); assert.match(t, /Proven\s*1 of 2/); assert.match(t, /Open work\s*2\s*moving/); assert.match(t, /Waits on\s*review/);
  assert.equal((h.match(/class="wk-fcard"[^>]*data-doc-peek/g) ?? []).length, 2, "Spec and Progress (no proof file): cards that open in the drawer");
  assert.doesNotMatch(t, /Open work\s*Build it/, "no separate open-work list: the work table below carries it");
});

test("a mission's files: its own documents as cards that open beside the page, every other file folded under All files (n)", () => {
  const f = (name) => ({ name, file: { root: "work", path: `m/${name}` } });
  const d = { mission: { ...mission, folder: { root: "work", path: "m" }, files: [f("SPEC.md"), f("NOTES.md"), f("ARCHIVE-20261204T190142Z-NOTES.md"), f("mission.yaml")] }, slices: [] };
  const h = toHtml(plan.spacePage(d, ctx, { kind: "mission", items: [] })), t = text(h);
  assert.equal((h.match(/class="wk-fcard"[^>]*data-doc-peek/g) ?? []).length, 2, "Spec and Notes as cards");
  assert.match(t, /Spec\s*What it's for, and what done looks like/); assert.match(t, /Notes\s*What's top of mind/);
  assert.match(h, /<details class="wk-allfiles"><summary class="lnk">All files \(2\)<\/summary>/, "the rest folded behind their count");
  assert.equal((h.match(/class="lnk"[^>]*data-doc-peek/g) ?? []).length, 2, "each folded file opens beside the page too");
  assert.doesNotMatch(h, /<h3 class="h3s">Lately<\/h3>/, "nothing recorded under it: no empty Lately table");
});

test("what a slice waits on is said in words, never a raw id; with nothing blocked the glance says who has it", () => {
  const base = { key: "08-work", title: "Work", rows: [], scope: { paired: 0, total: 1, detail: DETAIL }, openWork: [] };
  const page = (next) => text(toHtml(plan.slicePage({ mission, slice: { ...base, run: { open: 1, owner: null, next, last: null } } }, ctx)));
  const byItem = toHtml(plan.slicePage({ mission, slice: { ...base, run: { open: 1, next: { id: "q1", title: "x", blockedOn: "qitem-20261216030000-0000000000000013" } } } }, ctx));
  assert.doesNotMatch(byItem, />qitem-/, "no raw item id"); assert.match(byItem, /Waits on<\/span><b class="wk-glance-w"><a class="wk-snextl"[^>]*>another item<\/a>/);
  assert.match(page({ id: "q1", title: "x", blockedOn: "external:coord-lead@team-x" }), /Waits on\s*coord-lead/, "a seat's name, without external: or @rig");
  assert.match(page({ id: "q1", title: "x", who: { kind: "agent", name: "dev-build", address: "dev-build@w" } }), /Who has it\s*dev-build/, "a working agent has it; nothing waits");
  assert.match(page({ id: "q1", title: "x", who: { kind: "you" } }), /Waits on\s*you/);
  assert.equal(plan.isProjected(base), true); assert.equal(plan.isProjected({ ...base, proposed: { by: "x" } }), false, "one test, proposals excluded");
});
test("the slice page's intent is the SPEC's one line, not Core's whole section; a recorded label reads as the kind of wait, the label kept small beneath", () => {
  const base = { key: "08-work", title: "Work", rows: [], openWork: [] };
  const long = "READ FIRST: builders open /Users/someone/code/projects/x/SPEC.md and the router. " + "More notes for builders. ".repeat(20);
  const pg = (slice) => toHtml(plan.slicePage({ mission, slice: { ...base, ...slice } }, ctx));
  const one = text(pg({ intent: "A person opens Work and sees every mission at a glance.", scope: { paired: 0, total: 1, detail: { ...DETAIL, intent: long } } }));
  assert.match(one, /Intent\s*A person opens Work and sees every mission at a glance\./); assert.doesNotMatch(one, /READ FIRST|\/Users\//, "builders' notes stay off the page");
  assert.match(text(pg({ scope: { paired: 0, total: 1, detail: DETAIL } })), /Intent\s*A guest reads the menu on a phone\./, "no line: Core's section");
  const waits = (blockedOn) => pg({ scope: { paired: 0, total: 1, detail: DETAIL }, run: { open: 1, next: { id: "q1", title: "Check it on the demo machine", blockedOn } } });
  const ext = waits("external:menu-photos-on-demo");
  assert.match(text(ext), /Waits on\s*something outside the team\s*menu photos on demo/); assert.match(ext, /<span class="sub wk-glance-n"[^>]*>menu photos on demo<\/span>/, "the label is the small note, not the headline");
  assert.match(text(waits("gate:qa-signoff")), /Waits on\s*a gate\s*qa signoff/);
  assert.match(text(waits("external:review")), /Waits on\s*review/, "one word is already words");
  assert.match(text(waits("Nadia's sign-in on the demo machine")), /Waits on\s*Nadia's sign-in on the demo machine/, "a wait written as words reads as written");
  assert.match(text(waits("external:owner-hold")), /Waits on\s*paused by its owner/);
  const row = toHtml(plan.sliceTable({ mission, slices: [{ ...base, scope: { paired: 0, total: 1 }, run: { open: 1, next: { id: "q1", title: "Check it", blockedOn: "external:menu-photos-on-demo" } } }] }, ctx));
  assert.match(row, /waits on <span title="menu photos on demo">something outside the team<\/span>/, "the table's Next line: the kind, the label on hover");
});
test("a mission page whose execution view can't be read here says why in its place (before Core's allowlist change)", () => {
  const h = toHtml(plan.executionHtml({ mission: { ...mission, executionWhy: "This mission's diagram is on Station B and can't be shown here yet." }, slices: [] }, ctx));
  assert.match(h, /How the work runs<\/h3>\s*<p class="sub" role="note">This mission(?:'|&#39;)s diagram is on Station B and can(?:'|&#39;)t be shown here yet\.<\/p>/);
  assert.equal(plan.executionHtml({ mission, slices: [] }, ctx), "", "neither: nothing");
});

test("Work opens on the missions overview when a project is recorded, not only when the queue names one (a fleet primary's projects are its machines')", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  const at = src.indexOf("if (r.opening && machines !== null) {\n      // A project counts");
  assert.ok(at > 0, "the opening redirect reads both");
  const block = src.slice(at, at + 900);
  assert.match(block, /ctx\.api\("\/api\/places\/work\/projects"\)/);
  assert.match(block, /\(pj\?\.ok && \(pj\.projects \?\? \[\]\)\.length\)/);
  assert.match(block, /missions: "all"/);
});

test("a slice whose work wasn't read (the host's runUnknown) reads 'Not known': never Planned, Paused or No one on this; the mission says why above the table", () => {
  const sl = (k, o = {}) => ({ key: k, title: `Slice ${k}`, rows: [], scope: { paired: 0, total: 2 }, openWork: [], run: null, runUnknown: true, ...o });
  const slices = [sl("a"), sl("b", { scope: { paired: 2, total: 2 } })];
  assert.equal(plan.whereWords(slices[0]), "Not known"); assert.equal(plan.whereWords(slices[1]), "Proven", "what the records prove still shows");
  const t = toHtml(plan.sliceTable({ mission, slices }, ctx));
  assert.match(t, /<td class="wk-c-where muted">Not known<\/td>/); assert.doesNotMatch(t, /Planned|Paused|No one on this/);
  const board = toHtml(plan.executionHtml({ mission: { ...mission, execution: null }, slices }, ctx));
  assert.doesNotMatch(board, /paused|No one on this/i);
});

test("the mission page says why above its slices when their work wasn't read", () => {
  const slices = [{ key: "a", title: "A", rows: [], scope: { paired: 0, total: 1 }, openWork: [], run: null, runUnknown: true }];
  const h = toHtml(plan.spacePage({ mission: { ...mission, kind: "mission" }, slices, itemsWhy: "Computer 1 didn't answer, so this mission's work isn't shown." }, ctx, { table: () => "", items: [], kind: "mission" }));
  assert.match(h, /<h3 class="h3s">Slices<\/h3><p class="sub" role="note" data-work-unread>Computer 1 didn(?:'|&#39;)t answer, so this mission(?:'|&#39;)s work isn(?:'|&#39;)t shown\.<\/p>/);
});

test("a SPEC line's inline Markdown renders (bold, code, emphasis), never raw markers or HTML", () => {
  const h = toHtml(html`${plan.inlineMd("**One** spine: `Project` -> *Missions*, __no__ <b>tags</b>; 2 * 3 stays")}`);
  assert.match(h, /<b>One<\/b> spine: <code>Project<\/code> -&gt; <em>Missions<\/em>, <b>no<\/b> &lt;b&gt;tags&lt;\/b&gt;; 2 \* 3 stays/);
  assert.doesNotMatch(h, /\*\*/);
  assert.equal(text(toHtml(html`${plan.inlineMd("**Planned.** [The plan](../../PLAN.md) is agreed.")}`)), "Planned. The plan is agreed.", "a link reads as its words");
});

test("a paused slice with no one on it leaves the board for one line under it, said as drift", () => {
  const sl = (k, run) => ({ key: k, title: `Slice ${k}`, rows: [], scope: { paired: 0, total: 1 }, openWork: [], run });
  const slices = [sl("quiet", { open: 0, noOne: true, last: { at: new Date().toISOString() } }), sl("busy", { open: 2, owner: { kind: "agent", name: "dev-build", address: "dev-build@w" } })];
  const h = toHtml(plan.executionHtml({ mission, slices }, ctx));
  assert.doesNotMatch(h, /data-step-slice="quiet"/, "not a card in Building");
  assert.match(h, /data-step="building"[\s\S]*data-step-slice="busy"/);
  assert.match(text(h), /Paused, no one on it:\s*Slice quiet/);
});

test("a slice awaiting its proof is a card in the board's In QA column, its state 'awaiting proof', never the paused line", () => {
  const sl = (k, run) => ({ key: k, title: `Slice ${k}`, rows: [], scope: { paired: 0, total: 1 }, openWork: [], run });
  const h = toHtml(plan.executionHtml({ mission, slices: [sl("built", { open: 0, awaitingProof: true, last: { at: new Date().toISOString() } })] }, ctx));
  assert.match(h, /data-step="qa"[\s\S]*data-step-slice="built"/);
  assert.match(text(h), /awaiting proof/);
  assert.doesNotMatch(text(h), /Paused|no one on it|No one on this/);
});

test("slices whose work wasn't read never fill PLANNED; they read in one line under the board, 'isn't known yet'", () => {
  const sl = (k, o = {}) => ({ key: k, title: `Slice ${k}`, rows: [], scope: { paired: 0, total: 1 }, openWork: [], run: null, runUnknown: true, ...o });
  const h = toHtml(plan.executionHtml({ mission, slices: [sl("a"), sl("b"), sl("c", { scope: { paired: 1, total: 1 } })] }, ctx));
  assert.doesNotMatch(h, /data-step-slice="a"|data-step-slice="b"/, "not cards on the board");
  assert.match(text(h), /Where these are isn't known yet \(their work wasn't read\):\s*Slice a, Slice b/);
  assert.match(h, /data-step="proven"[\s\S]*data-step-slice="c"/, "what the records prove still shows");
});

test("a project that couldn't be read says the host's reason and where its copies are, in the overview; no reason keeps the general line", async () => {
  const { unreadWhy } = await import("../web/places/work/list.mjs");
  const why = "Project openrig is in more than one folder, so its missions can't be listed. Ask your operator to check the project IDs in those folders.";
  assert.deepEqual(unreadWhy({ ok: false, why, places: ["Station B: workspace/projects/ops", { machineName: "Studio Two", root: "world2", path: "projects/ops" }] }),
    { why, places: ["Station B: workspace/projects/ops", "Studio Two: world2/projects/ops"] });
  assert.deepEqual(unreadWhy(null), { why: "", places: [] });
  const h = text(toHtml(svc.missionsOverview([], ctx, () => "", { failed: true, unread: [{ id: "openrig", why, places: ["Station B: workspace/projects/ops"] }] })));
  assert.match(h, /openrig couldn't be read: Project openrig is in more than one folder[\s\S]*Station B: workspace\/projects\/ops/);
  assert.doesNotMatch(h, /Some projects can't be read/);
  assert.match(text(toHtml(svc.missionsOverview([], ctx, () => "", { failed: true }))), /Some projects can't be read right now, so their missions aren't listed\./);
});

test("on a phone each mission is a block, and Add a location's action has its own line", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../web/places/work/work.css", import.meta.url), "utf8"), studio = readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  const phone = /\.wk-missionsw\{container-type:inline-size\}[\s\S]*?@container \(max-width:620px\)\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  assert.match(phone, /\.wk-missions thead\{display:none\}/); assert.match(phone, /\.wk-missions tr\{display:flex;flex-wrap:wrap/);
  assert.match(phone, /\.wk-mintent\{[^}]*-webkit-line-clamp:2/, "the intent keeps to two lines"); assert.match(phone, /\.wk-msep\{display:none\}/, "no separator left hanging after the name");
  const src = readFileSync(new URL("../web/places/work/services.mjs", import.meta.url), "utf8");
  for (const c of ["wk-missionsw", "wk-mintent", "wk-mproj", "wk-msep"]) assert.ok(src.includes(c), `the table draws ${c}`);
  assert.match(studio, /\.ad-act \.or-wait\{[^}]*height:var\(--or-meta-lh\)/, "the card keeps its height while it checks");
  assert.match(studio, /@container ad \(max-width: 480px\)\{ \.ad-card\{[^}]*grid-template-areas:"ic name" "ic what" "ic act"/);
});

test("on a phone a mission's slices are blocks and a slice's files are one width; work with no title still has words to tap", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../web/places/work/work.css", import.meta.url), "utf8");
  assert.match(css, /@container \(max-width:480px\)\{\s*\.wk-slices,\.wk-slices tbody\{display:block\}/); assert.match(css, /@media \(max-width:560px\)\{\.wk-fcard\{flex:1 1 100%\}\}/);
  const h = toHtml(plan.driftHtml({ notInSlice: [{ id: "q1", title: null, assignee: "dev@w" }, { id: "q2", title: "Fix the menu" }] }, ctx));
  assert.match(h, /<a class="or-link"[^>]*>Untitled<\/a>/); assert.match(h, />Fix the menu<\/a>/);
  const row = toHtml(plan.sliceTable({ mission, slices: [{ key: "a", title: "Slice a", rows: [], scope: { paired: 0, total: 1 }, openWork: [], run: { open: 1, next: { id: "q3", title: null } } }] }, ctx));
  assert.match(row, /<a class="wk-snextl"[^>]*>Untitled<\/a>/, "the slice table's Next link has words to tap too");
});
