// Work's Who column, Latest and Needs-you's "from" use Live's one naming rule (live-log namesOf), so two agents with one short
// name read apart ("builder1 · studio" / "builder1 · lab"), with the address in the tooltip, as Live's feed and drawer name them on the same
// page. A unique name reads as before.
// The fixtures are in Core's served shape (/api/places/needs/items and Work's in-flight list): a seat that isn't a live
// seat on this daemon (another machine's sender, a seat gone) arrives as { kind: 'unknown', address }, not { kind: 'agent' }.
import test from "node:test";
import assert from "node:assert/strict";
import { whoCell, listNames, whoHtml } from "../web/places/work/view.mjs";
import { latest } from "../web/places/work/latest.mjs";
import { fromWords } from "../web/places/needs/index.mjs";
import { namesOf } from "../web/live-log.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const here = { kind: "unknown", address: "builder1@studio" };
const there = { kind: "unknown", address: "builder1@lab@host-1a2b3c4d" };
const tester = { kind: "unknown", address: "lab-tester@lab@host-1a2b3c4d" };
const person = { kind: "unknown", address: "maya@external" };
const strip = (h) => toHtml(h).replace(/<[^>]+>/g, "");
// The case: builder1@lab asks maya (Needs-you), builder1@studio asks maya, and lab-tester's request waits for builder1@studio.
const items = [
  { id: "GEN-0001", state: "pending", open: true, from: here, assignee: person },
  { id: "GEN-0002", state: "pending", open: true, from: there, assignee: person },
  { id: "q3", state: "pending", open: true, from: tester, assignee: here },
];

test("Work's Who in the served shape: lab-tester's request to builder1@studio reads 'builder1 · studio', as Live reads it beside it", () => {
  const named = listNames(items), live = namesOf(items.flatMap((q) => [q.from.address, q.assignee.address]));
  assert.equal(strip(whoCell(items[2], new Map(), undefined, named)), "builder1 · studio", "the list's senders count: builder1@lab is in it");
  assert.equal(strip(whoCell(items[2], new Map(), undefined, named)), live(here.address), "the same words as Live");
  assert.match(toHtml(whoHtml(here, named)), /title="builder1@studio"/, "the address in the tooltip");
  assert.equal(strip(whoCell(items[0], new Map(), undefined, named)), "maya", "a person never gets a team added");
  assert.equal(strip(whoCell(items[2])), "builder1", "without the page's names (an older caller), unchanged");
});

test("Needs-you's from in the served shape: the two askers read apart; a unique asker and Core's kernel seat keep their words", () => {
  const named = namesOf(items.flatMap((i) => [i.from.address, i.assignee.address]));
  assert.deepEqual([here, there].map((f) => fromWords(f, named)), ["builder1 · studio", "builder1 · lab"]);
  assert.equal(fromWords(tester, named), "lab-tester");
  assert.equal(fromWords(there), "builder1", "alone, its short name");
  assert.equal(fromWords({ kind: "agent", name: "advisor-lead", address: "advisor-lead@kernel" }, namesOf(["advisor-lead@kernel"])), "your Advisor");
  assert.equal(fromWords({ kind: "agent", name: "builder1", address: "builder1@studio" }, named), "builder1 · studio", "a live seat alike");
});

test("ended rows and Latest take the same names: an ended request to builder1@studio reads 'to builder1 · studio · ended'", () => {
  const ended = { id: "q4", state: "done", open: false, from: tester, assignee: here, stateWords: "Done" };
  const list = [...items, ended], named = listNames(list);
  assert.equal(strip(whoCell(ended, new Map(), undefined, named)), "to builder1 · studio · ended");
  const ctx = { href: (o) => `/work?item=${o.item}` };
  const shown = strip(latest({ ok: true, items: list.map((q) => ({ ...q, title: q.id, updatedAt: new Date().toISOString() })) }, ctx));
  assert.match(shown, /pending, builder1 · studio/, "Latest's open row");
  assert.match(shown, /to builder1 · studio · ended/, "Latest's ended row");
});

test("Needs-you's from line puts a namesake's address in its tooltip, as Work's Who does", () => {
  const src = (p) => import("node:fs").then((fs) => fs.readFileSync(new URL(p, import.meta.url), "utf8"));
  return src("../web/places/needs/index.mjs").then((s) => assert.ok(s.includes('w.includes(" · ") ? html`<span title=${partyAddress(from)}>${w}</span>` : w'), "the card's from line"));
});

test("the mission page's Needs you block and a service's asks name namesakes apart too (plain-text lines)", async () => {
  const { namedWords } = await import("../web/places/work/view.mjs");
  const named = listNames(items);
  assert.deepEqual([here, there, tester, person].map((w) => namedWords(w, named)), ["builder1 · studio", "builder1 · lab", "lab-tester", "maya"]);
  assert.equal(namedWords(there), "builder1", "without the page's names, unchanged");
  const fs = await import("node:fs"), src = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  assert.ok(src("../web/places/work/plan.mjs").includes("n.from ? `from ${namedWords(n.from, named)}` : \"\""), "the mission page's Needs you block");
  assert.ok(src("../web/places/work/services.mjs").includes("a.from ? `from ${namedWords(a.from, named)}` : null"), "a service's asks");
});

test("an agent that answered an ended request, a mission's Who's here and an area's With take the same names", async () => {
  // The answerer is a seat Core proved (provenSeat: a two-part seat on this machine); a three-part network answerer isn't named as one at
  // all (actorWords' proof rule, unchanged here), so it can't be a namesake.
  const answered = { id: "q5", state: "done", open: false, from: tester, assignee: here, ask: { recorded: { by: here, provenance: "transport:v1", at: "2026-12-22T06:00:00.000Z" } } };
  const named = listNames([...items, answered]);
  assert.equal(strip(whoCell(answered, new Map(), undefined, named)), "builder1 · studio · answered");
  assert.match(toHtml(whoCell(answered, new Map(), undefined, named)), /title="builder1@studio"/);
  assert.equal(strip(whoCell(answered)), "builder1 · answered", "without the page's names, unchanged");
  const asPerson = { ...answered, ask: { recorded: { by: { kind: "you" }, provenance: "transport:v1" } } };
  assert.match(strip(whoCell(asPerson, new Map(), undefined, named)), /^you/, "a person's answer never gets a team");
  const fs = await import("node:fs"), src = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  assert.ok(src("../web/places/work/plan.mjs").includes("[...who.values()].map((a) => whoHtml(a, named))"), "the mission page's Who's here");
  assert.ok(src("../web/places/work/services.mjs").includes('<td data-l="With">${namedWords(i.assignee, named)}</td>'), "an area's open table");
});

// r17: the sweep. Every site that renders an agent's name reads it through the page's one set (Live's namesOf), so a namesake that appears
// only as an answerer or closer, on a mission's slice table, in a wait, on Live's board or in a decision's path still reads apart.
const lab = { kind: "unknown", address: "builder1@lab" };
const sliceD = () => ({ mission: { id: "m1", title: "M" },
  slices: [{ key: "01-one", title: "One", run: { owner: { kind: "agent", name: "builder1", address: "builder1@studio" }, open: 1,
    next: { id: "GEN-0011", title: "Next one", state: "pending", who: lab } } }],
  notInSlice: [{ id: "GEN-0012", title: "Loose", assignee: lab }] });
const ctx = { href: () => "#" };

test("F1: an agent that only answered or closed is on the page's names, so its namesake reads apart", () => {
  const answeredByLab = { id: "q6", state: "done", open: false, from: tester, assignee: person, ask: { recorded: { by: lab, provenance: "transport:v1" } } };
  const closedByLab = { id: "q7", state: "done", open: false, from: tester, assignee: person, closer: { actor: lab } };
  const mine = { id: "q8", state: "pending", open: true, from: tester, assignee: here };
  assert.equal(listNames([mine, answeredByLab])(here.address), "builder1 · studio", "the answerer counts");
  assert.equal(listNames([mine, closedByLab])(here.address), "builder1 · studio", "the closer counts");
  assert.equal(listNames([mine, { ...answeredByLab, ask: { recorded: { by: { kind: "you" } } } }])(here.address), "builder1", "a person answering adds no namesake");
});

test("N2: a mission's slice table (Owner, Next · waits on) and Not in a slice take the mission's one set", async () => {
  const { sliceTable, driftHtml } = await import("../web/places/work/plan.mjs");
  const t = strip(sliceTable(sliceD(), ctx));
  assert.match(t, /builder1 · studio/, "the owner");
  assert.match(t, /waits on builder1 · lab/, "who the next step waits on");
  assert.match(strip(driftHtml(sliceD(), ctx)), /Loose · builder1 · lab/, "Not in a slice");
});

test("a wait on a seat reads apart; Live's Worth a look, board holders and agents list read apart", async () => {
  const { waitParts } = await import("../web/places/work/blocker.mjs");
  const nm = namesOf([here.address, lab.address]);
  assert.equal(waitParts("external:builder1@lab", nm).head, "builder1 · lab");
  assert.equal(waitParts("external:builder1@lab").head, "builder1", "without the page's names, unchanged");
  const { worthALook } = await import("../web/places/work/live.mjs");
  const req = (id, to) => [id, { id, st: "claim", backs: 3, to, from: "lab-tester@lab", title: id, since: 0 }];
  const lines = worthALook({ requests: new Map([req("A", here.address), req("B", lab.address)]) }, 60_000, null, [], { live: false }).map((x) => strip(x.text));
  assert.ok(lines.some((l) => l.includes("with builder1 · studio")) && lines.some((l) => l.includes("with builder1 · lab")), lines.join(" | "));
  const { missionModel, levelNames, agentsOf } = await import("../web/places/work/live-work.mjs");
  const slice = (key, address) => ({ key, title: key, run: { owner: { kind: "agent", name: "builder1", address }, open: 1, next: { state: "in-progress" } } });
  const ms = [{ id: "m1", title: "M", slices: [slice("01-a", here.address), slice("02-b", lab.address)] }];
  assert.deepEqual(missionModel(ms[0], levelNames(ms)).slices.map((s) => s.holder), ["builder1 · studio", "builder1 · lab"], "two holders don't merge on the board");
  assert.deepEqual(missionModel(ms[0]).slices.map((s) => s.holder), ["builder1", "builder1"], "without the level's names, unchanged");
  assert.deepEqual(agentsOf(new Map([req("A", here.address), req("B", lab.address)]), 60_000).map((a) => a.name).sort(), ["builder1 · lab", "builder1 · studio"]);
});

test("Needs-you's agentName, a decision's asker and path, and the roster's names read apart", async () => {
  const { agentName } = await import("../web/places/needs/filters.mjs");
  assert.equal(agentName(lab, namesOf([here.address, lab.address])), "builder1 · lab");
  assert.equal(agentName(lab), "builder1", "without the page's names, unchanged");
  const { WORDS } = await import("../web/places/work/decisions.mjs");
  const origin = WORDS.origin({ askedBy: here.address, path: [here.address, lab.address], decidedBy: { you: true }, at: "2026-12-22T06:00:00.000Z" });
  assert.match(origin, /Asked by builder1 · studio · came up through builder1 · studio → builder1 · lab/);
  const { agentsOf } = await import("../web/places/work/list.mjs");
  const roster = agentsOf({ agents: [{ id: "builder1@studio", name: "builder1" }, { id: "builder1@lab", name: "builder1" }, { id: "maya-lead@studio", name: "maya-lead" }] });
  assert.deepEqual([...roster.values()].map((a) => a.name), ["builder1 · studio", "builder1 · lab", "maya-lead"]);
});

// r18 (the desk's r17 read, R17-F1..F3): each through the page's own wiring, never a hand-built set.
const rung18 = (v) => ({ value: v, basis: "b" });
const exRow = (seats) => ({ derived_at: "2026-12-22T09:00:00Z", q4_records: { basis: "b" },
  q2_sequencing: seats.map(([dir, id, seat]) => ({ slice_id: id, dir, depends_on: [], next_up: false, next_up_basis: "deps", next_up_rank: null, soft_after: [], blocked_on_rows: [],
    work_rows: [{ qitem_id: `q-${id}`, seat, state: "in-progress", summary: dir, blocked_on: null }], planned_owners: [] })),
  q3_care: seats.map(([, id]) => ({ slice_id: id, build_wave: "w1", review_model: "MEDIUM", planning_dial: "INDETERMINATE", source: {} })),
  q4_ladder: seats.map(([dir, id]) => ({ slice_id: id, dir, recorded_status: { word: "active", bucket: "active", basis: "b" }, locked: rung18(false),
    built: { candidate_sha: "INDETERMINATE", basis: "b" }, reviewed: { value: "INDETERMINATE", basis: "b", legs: [] }, folded: rung18("INDETERMINATE"), adopted: rung18("NOT_APPLICABLE") })),
  q1_lanes: seats.map(([dir, id, seat]) => ({ qitem_id: `q-${id}`, slice: dir, seat, activity: { activity: "working", needs_input: { count: 0, reason: null } } })),
  q5_park: [], readiness: { slices: [] } });

test("R17-F1: the mission page's step board names two owners with one short name apart, with the mission's one set", async () => {
  const { reduceExecution } = await import("../server/places/lib/exec-view.mjs");
  const { spacePage } = await import("../web/places/work/plan.mjs");
  const execution = reduceExecution(exRow([["01-a", "M.1", "builder1@studio"], ["02-b", "M.2", "builder1@lab"]]));
  const slices = [["01-a", "M.1", "builder1@studio"], ["02-b", "M.2", "builder1@lab"]].map(([key, id, address]) => ({ key, id, title: key,
    run: { open: 1, owner: { kind: "agent", name: "builder1", address } } }));
  const page = strip(spacePage({ mission: { id: "m1", title: "M", execution }, slices }, ctx, { items: [], kind: "mission" }));
  const board = page.slice(0, page.indexOf("Slices"));
  assert.match(board, /builder1 · studio/, board.slice(0, 400));
  assert.match(board, /builder1 · lab/);
});

test("R17-F2: Needs-you's page set holds the path's agents, so a path builder1@lab → builder1@studio reads apart", async () => {
  const { needsNames, pathLine, resumedHtml } = await import("../web/places/needs/index.mjs");
  const page = [{ id: "GEN-0021", open: true, from: tester, assignee: person, path: { through: [lab, here], bounded: false },
    resumed: { agent: { kind: "unknown", address: "lab-tester@studio" }, done: false } },
    { id: "GEN-0022", open: true, from: { kind: "unknown", address: "lab-tester@lab" }, assignee: person }];
  const named = needsNames(page);
  assert.match(strip(pathLine(page[0].path, false, named)), /builder1 · lab → builder1 · studio/);
  assert.match(strip(resumedHtml(page[0], ctx, named)), /lab-tester · studio/, "the resumed agent is on the page's set too");
});

test("R17-F3: the item page's recorded answer and delegated decision take the item's history-aware set", async () => {
  const { itemAnswerHtml } = await import("../web/places/work/view.mjs");
  const i = { id: "q9", state: "done", open: false, from: tester, assignee: person,
    ask: { recorded: { by: here, provenance: "transport:v1", at: "2026-12-22T06:00:00.000Z", text: "yes" } } };
  const d = { history: [{ actor: "builder1@lab", by: "builder1@lab", to: "done", at: "2026-12-22T06:00:00.000Z" }] };
  assert.match(strip(itemAnswerHtml(i, d)), /builder1 · studio/, "the history's builder1@lab is on the item's page");
  const delegated = { ...i, ask: undefined, delegatedDecision: { by: { kind: "agent", name: "builder1", address: "builder1@studio" }, choices: [], at: "2026-12-22T06:00:00.000Z" } };
  assert.match(strip(itemAnswerHtml(delegated, d)), /builder1 · studio, deciding for you/);
});
