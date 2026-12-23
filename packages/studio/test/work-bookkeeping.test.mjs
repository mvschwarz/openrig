// Work shows work, not bookkeeping. In flight showed four "Team seats
// and edges recorded (information only)" rows; Done mixed the real result with "Permission: … asks to Bash: …", "You answered: …" and
// "1 new stream observation(s) from you". Work now folds Core's bookkeeping under one closed line, out of its counts and chips; Work's Needs
// you view still shows an open permission ask. Rows are Core's compact list rows as roster-ready-notice.ts, runner-permissions.ts,
// queue-repository.ts createHumanAnswer and stream-intake.ts write them. Invented names only.
import test from "node:test"; import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fakeEl } from "./browser/tpl-string.mjs";
import { workBookkeeping, isOpenRigHousekeeping } from "../server/places/lib/housekeeping.mjs";
import { toItem } from "../server/places/lib/items.mjs";
import { handle } from "../server/places/work.mjs";
import workPlace, { IN_FLIGHT_EMPTY } from "../web/places/work/index.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const NOW = Date.now(), ago = (m) => new Date(NOW - m * 60000).toISOString();
const ME = "maya@external", BUILD = "dev-build@starter", LEAD = "lead@starter", REVIEW = "dev-review@starter", QA = "dev-qa@starter";
const ELIDED = ["body", "evidenceRef", "humanDetail", "waiting", "chainOfRecord", "replyTo", "humanQuestions", "humanAnswers", "delegatedDecision"];
const row = (qitemId, x) => ({ qitemId, tsCreated: ago(30), tsUpdated: ago(20), priority: "routine", tier: null, fieldsElided: ELIDED, ...x });
const hex = (c, n) => c.repeat(n);

// roster-ready-notice.ts: one per seat of a newly built rig.
const roster = [LEAD, BUILD, REVIEW, QA].map((s, n) => row(`qitem-roster-ready-${hex(String(n + 1), 20)}`, { sourceSession: "daemon@kernel", destinationSession: s, state: "pending",
  summary: "Team seats and edges recorded (information only)", tags: ["roster-ready", "rig:rig-starter-01"] }));
// runner-permissions.ts submitNative: a seat's tool call, asked of the person.
const permTags = (n) => ["runner-permission", "permission-node:node-build-01", "permission-generation:1", `permission-turn:turn-${n}`, "permission-native-hook:PermissionRequest",
  "permission-asked:default", `permission-answer-by:${ago(-60)}`, "permission-actor:main", "permission-option:allow", "permission-option:deny", "permission-allow:allow", "permission-allow-kind:allow_once", "permission-reject:deny"];
const PERM_OPEN = row(`qitem-runner-permission-${hex("a", 24)}`, { sourceSession: BUILD, destinationSession: ME, state: "pending", humanIntent: "decision",
  summary: "Permission: dev-build@starter asks to Bash: git push origin top-flag", tags: permTags(2) });
const PERM_DONE = row(`qitem-runner-permission-${hex("b", 24)}`, { sourceSession: BUILD, destinationSession: ME, state: "done", humanIntent: "decision", closureReason: "no-follow-on",
  summary: "Permission: dev-build@starter asks to Bash: git commit -m 'top flag'", tags: permTags(1) });
// queue-repository.ts createHumanAnswer (mission-control answer): the person's reply row, back to the asker.
const ANSWER = row(`qitem-human-answer-${hex("c", 20)}`, { sourceSession: ME, destinationSession: LEAD, state: "done", closureReason: "no-follow-on",
  summary: `${ME} answered: Ship the --top flag as planned?`, tags: ["human-answer", "project:demo"] });
// stream-intake.ts: the person's stream observation, opened for the lead.
const STREAM = row(`qitem-stream-intake-${hex("d", 16)}`, { sourceSession: "daemon@kernel", destinationSession: LEAD, state: "done", closureReason: "no-follow-on",
  summary: `1 new stream observation(s) from ${ME}`, tags: ["stream-subscription"] });
// The work itself.
const WORK_OPEN = row("qitem-20261208012000-0123456789abcdef", { sourceSession: LEAD, destinationSession: BUILD, state: "in-progress", summary: "Add a --top N flag", tags: ["project:demo", "slice:01-top-flag"] });
const RESULT = row("qitem-20261208012400-0123456789abcdef", { sourceSession: LEAD, destinationSession: BUILD, state: "done", closureReason: "no-follow-on", tsUpdated: ago(2),
  summary: "--top N committed as 2ccd961", tags: ["project:demo", "slice:01-top-flag"] });
// Near misses: they read like bookkeeping, but Core's markers don't agree, so they stay work.
const LOOKALIKE = row("qitem-20261208012500-0123456789abcdef", { sourceSession: LEAD, destinationSession: REVIEW, state: "done", closureReason: "no-follow-on",
  summary: "Permission: review who may push to main (information only)", tags: ["project:demo"] });
const TAGGED = row("qitem-20261208012600-0123456789abcdef", { sourceSession: LEAD, destinationSession: BUILD, state: "done", closureReason: "no-follow-on",
  summary: "Apply the answer: rename the flag", tags: ["human-answer"] });

const who = { person: { entityId: "maya" } };

test("Core's bookkeeping kinds, by Core's own markers; each needs all of them, and a lookalike stays work", () => {
  for (const r of roster) assert.equal(workBookkeeping(r, who), "team-notice");
  assert.equal(workBookkeeping(PERM_OPEN, who), "permission"); assert.equal(workBookkeeping(PERM_DONE, who), "permission");
  assert.equal(workBookkeeping(ANSWER, who), "answer"); assert.equal(workBookkeeping(STREAM, who), "stream");
  // queue-repository.ts's receipt to whoever answered a permission ask (an update, its id the ask's).
  assert.equal(workBookkeeping(row(`qitem-runner-permission-kept-${hex("b", 24)}`, { sourceSession: BUILD, destinationSession: ME, state: "pending", humanIntent: "update",
    summary: "Your answer to dev-build@starter's permission request is kept; the tool hasn't run", tags: [] }), who), "permission");
  // A person's answer row with an older id (before Core's shared reply id) is known by its source.
  assert.equal(workBookkeeping({ ...ANSWER, qitemId: "qitem-20261120105000-aaaaaaaaaaaaaaaa" }, who), "answer");
  for (const r of [WORK_OPEN, RESULT, LOOKALIKE, TAGGED,
    { ...roster[0], tags: ["rig:rig-starter-01"] }, { ...roster[0], sourceSession: LEAD }, { ...roster[0], qitemId: "qitem-20261208012700-0123456789abcdef" },
    { ...STREAM, tags: [] }, { ...STREAM, sourceSession: ME },
    { ...PERM_OPEN, tags: ["project:demo"] }, { ...PERM_OPEN, qitemId: "qitem-20261208012800-0123456789abcdef" },
    { ...ANSWER, tags: ["project:demo"] }, null, {}]) assert.equal(workBookkeeping(r, who), null, JSON.stringify(r?.summary ?? r));
  // Folded, never hidden: each is still an item (its link opens), and none is OpenRig's housekeeping that no list shows.
  for (const r of [...roster, PERM_OPEN, ANSWER, STREAM]) { assert.ok(toItem(r, { who })?.title); assert.equal(isOpenRigHousekeeping(r), false); }
});

test("a message sent out through the network hub: its outbound relay record is bookkeeping; an inbound hub request stays work", () => {
  const hub = ["network-binding:netb-00000000000000000010", "network-peer:person:owner", "network-hub-item:qitem-netout-9e760a389a8c4b3d2a4b", "network-direction:outbound"];
  const out = row("qitem-20261213053233-000000000000000f", { sourceSession: BUILD, destinationSession: "daemon@kernel", state: "done", summary: "To person:owner via network hub: Your team is waiting for your answer", tags: hub });
  assert.equal(workBookkeeping(out, who), "relay");
  assert.equal(workBookkeeping({ ...out, state: "failed", summary: "To person:owner via network hub" }, who), "relay", "a failed relay too: the person's Needs you says what reached them");
  // Each marker is needed: no outbound tag, no hub item, or a destination other than OpenRig's relay is work.
  for (const r of [{ ...out, tags: hub.filter((t) => t !== "network-direction:outbound") }, { ...out, tags: hub.filter((t) => !t.startsWith("network-hub-item:")) },
    { ...out, destinationSession: LEAD }, { ...out, tags: [...hub.filter((t) => !t.startsWith("network-hub-item:")), "network-hub-item:something-else"] }]) assert.equal(workBookkeeping(r, who), null, JSON.stringify(r.tags));
  // A request to a network AGENT is real work ("Sent to <agent> through the network"): only a message to a PERSON is relay bookkeeping.
  const toAgent = { ...out, summary: "To qa-answerer@desk@host-1a2b3c4d via network hub: check the deck", tags: hub.map((t) => (t === "network-peer:person:owner" ? "network-peer:qa-answerer@desk@host-1a2b3c4d" : t)) };
  assert.equal(workBookkeeping(toAgent, who), null);
  // A network request INTO a seat (from daemon@kernel, inbound) is real work.
  const inbound = row("qitem-net-00000000000000000011", { sourceSession: "daemon@kernel", destinationSession: BUILD, state: "done", summary: "From workshop-lead@hosted@host-abcd1234 via network hub: test msg",
    tags: ["network-binding:netb-00000000000000000010", "network-hub-item:qitem-netout-d37dcd9561627becea51"] });
  assert.equal(workBookkeeping(inbound, who), null);
  assert.equal(isOpenRigHousekeeping(out), false, "folded, never hidden");
});

const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ALL = [...roster, PERM_OPEN, WORK_OPEN, PERM_DONE, ANSWER, STREAM, RESULT, LOOKALIKE, TAGGED];
async function get(p) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "work-bk-")); dirs.push(root);
  const cfg = { daemon: `http://invented-${dirs.length}`, dataDir: path.join(root, ".data"), daemonId: "invented-work-bk", roots: {} };
  const daemon = async (u) => {
    const url = new URL(u, "http://fake"), q = url.searchParams;
    if (url.pathname === "/api/rigs") return { status: 200, body: [{ id: "rig-starter-01", name: "starter" }] };
    if (url.pathname === "/api/rigs/rig-starter-01/nodes") return { status: 200, body: [LEAD, BUILD, REVIEW, QA].map((s) => ({ canonicalSessionName: s, rigName: "starter" })) };
    if (url.pathname === "/api/queue/list") {
      let out = ALL;
      if (q.get("activeOnly") === "1") out = out.filter((r) => ["pending", "in-progress", "blocked"].includes(r.state));
      if (q.get("state")) out = out.filter((r) => q.get("state").split(",").includes(r.state));
      if (q.get("destinationSession")) out = out.filter((r) => r.destinationSession === q.get("destinationSession"));
      for (const t of q.getAll("tag")) out = out.filter((r) => r.tags.includes(t));
      return { status: 200, body: out };
    }
    return { status: 404, body: null };
  };
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/${p}` }, {}, { path: `/${p.split("?")[0]}`, viewer: { owner: true, entityId: "maya" }, cfg, daemon,
    json: (_r, _s, b) => { body = b; return true; } });
  return body;
}
const ids = (xs) => xs.map((i) => i.id).sort();

test("In flight lists the work; the team notices and the open permission ask are folded beside it, out of the sidebar's counts", async () => {
  const l = await get("list?view=in-flight");
  assert.deepEqual(ids(l.items), [WORK_OPEN.qitemId], "only the work");
  assert.deepEqual(ids(l.bookkeeping), ids([...roster, PERM_OPEN].map((r) => ({ id: r.qitemId }))), "folded, not lost");
  assert.ok(l.bookkeeping.every((i) => i.body === undefined), "lists carry no bodies");
  const t = (await get("tree")).tree;
  assert.equal(t.views["in-flight"], 1, "In flight counts the work only");
  assert.equal(t.views["needs-you"], 1, "the open permission ask still counts in Needs you");
  assert.equal(t.views["not-in-a-slice"], 0);
  assert.deepEqual(t.agents.map((a) => [a.id, a.count]), [[BUILD, 1]], "By agent counts no team notice");
  const n = await get("list?view=needs-you");
  assert.deepEqual(ids(n.items), [PERM_OPEN.qitemId], "Work's Needs you view keeps the ask: it's the person's to answer");
  assert.deepEqual(n.bookkeeping, []);
});

test("Done lists the result and the lookalikes; the permission ask, your answer row and the stream intake are folded", async () => {
  const d = await get("list?view=done");
  assert.deepEqual(ids(d.items), ids([RESULT, LOOKALIKE, TAGGED].map((r) => ({ id: r.qitemId }))));
  assert.deepEqual(ids(d.bookkeeping), ids([PERM_DONE, ANSWER, STREAM].map((r) => ({ id: r.qitemId }))));
  const titles = d.bookkeeping.map((i) => i.title);
  assert.ok(titles.includes("You answered: Ship the --top flag as planned?"), titles.join(" | "));
  assert.ok(titles.includes("1 new stream observation(s) from you"), titles.join(" | "));
  // A tag or agent view folds the same way (Core's answer row carries the ask's project tag).
  const p = await get("list?project=demo");
  assert.ok(p.items.every((i) => i.id !== ANSWER.qitemId) && p.bookkeeping.some((i) => i.id === ANSWER.qitemId));
  const a = await get(`list?agent=${encodeURIComponent(BUILD)}`);
  assert.ok(!a.items.some((i) => i.id === roster[1].qitemId) && a.bookkeeping.some((i) => i.id === roster[1].qitemId));
});

test("the page: the summary counts the work; one closed 'N bookkeeping entries · Show' line opens the rest; an empty In flight still says so", async () => {
  globalThis.document = { querySelector: () => ({}), createElement: () => ({}), head: { appendChild() {} } };
  try {
    const ctx = { href: (t) => JSON.stringify(t), lead: LEAD, me: { name: "Maya" } };
    const page = async (r, listBody) => { const el = fakeEl({ innerHTML: "" });
      await workPlace.main(el, r, { ...ctx, api: async (p) => (p.startsWith("/api/places/work/list") ? listBody : p === "/api/studio/agents" ? { agents: [] } : { ok: false, status: 404 }) }, new AbortController().signal);
      return el.innerHTML; };
    const flight = await get("list?view=in-flight");
    let H = await page({ view: "in-flight" }, flight);
    assert.match(H, /data-work-summary>1 item<\/p>/, "In flight's count is the work");
    assert.match(H, /<details class="wk-more wk-bookkeeping" data-work-bookkeeping><summary class="lnk">5 behind-the-scenes updates<span class="wk-showfold"> · Show<\/span><\/summary>/, "closed: no open attribute");
    assert.ok(H.indexOf("Add a --top N flag") < H.indexOf("data-work-bookkeeping"), "the work first");
    assert.ok(H.indexOf("Team seats and edges recorded") > H.indexOf("data-work-bookkeeping"), "the notices only inside the fold");
    assert.match(H, /<button class="or-chip" type="button" data-show="all" aria-pressed="true">All <span class="or-chip-count">1<\/span>/, "the chips count the work");
    const done = await get("list?view=done");
    H = await page({ view: "done" }, done);
    assert.match(H, /data-work-summary>3 items<\/p>/);
    assert.match(H, /<summary class="lnk">3 behind-the-scenes updates<span class="wk-showfold"> · Show<\/span><\/summary>/);
    assert.ok(H.indexOf("--top N committed as 2ccd961") < H.indexOf("data-work-bookkeeping"));
    // The permission ask reads in plain words (needs-card-plain-words): "dev-build asks to run: <command>".
    for (const t of ["dev-build asks to run: git commit", "You answered: Ship the --top flag", "1 new stream observation(s) from you"])
      assert.ok(H.indexOf(t) > H.indexOf("data-work-bookkeeping"), t);
    // In flight: nothing but the team notices.
    H = await page({ view: "in-flight" }, { ...flight, items: [], bookkeeping: flight.bookkeeping.filter((i) => i.id.startsWith("qitem-roster-ready-")) });
    assert.ok(H.includes(IN_FLIGHT_EMPTY)); assert.doesNotMatch(H, /wk-chips|data-work-summary/);
    assert.match(H, /<summary class="lnk">4 behind-the-scenes updates<span class="wk-showfold"> · Show<\/span><\/summary>/);
    H = await page({ view: "done" }, { ...done, bookkeeping: done.bookkeeping.slice(0, 1) });
    assert.match(H, /<summary class="lnk">1 behind-the-scenes update<span/);
    H = await page({ view: "done" }, { ...done, bookkeeping: [] });
    assert.doesNotMatch(H, /data-work-bookkeeping/, "none: no line");
    H = await page({ view: "done" }, { ok: true, items: done.items });
    assert.doesNotMatch(H, /data-work-bookkeeping/, "an older server's answer (no bookkeeping field) draws as before");
  } finally { delete globalThis.document; }
});

// The person's own "Not right?" request would list on the mission page as an item ("Not right: Already done ·
// The opening hours go… · DONE · to operator-agent"). It folds with the other behind-the-scenes rows; Home's Today still reads it (in
// words) as the confirmation it was filed, so /latest keeps it.
test("a 'Not right?' correction row folds out of Work's lists; Home's latest keeps it", () => {
  const row = { qitemId: "qitem-20261215230844-0b0a0e0d", tags: ["studio-correction", "mission:corner-bakery-site"], summary: "Not right: Already done · The opening hours go on the home page first", destinationSession: "operator-agent@kernel", sourceSession: "owner@external" };
  assert.equal(workBookkeeping(row), "correction");
  assert.equal(workBookkeeping({ ...row, tags: ["mission:corner-bakery-site"] }), null, "the tag is what marks it");
  assert.equal(workBookkeeping({ ...row, summary: "Fix the contact page" }), null, "and the summary Studio writes");
  const src = fs.readFileSync(new URL("../server/places/work.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('.filter((r) => !isOpenRigHousekeeping(r) && [null, "correction"].includes(workBookkeeping(r, c.who))).map((r) => c.item(r))'), "latest keeps corrections for Today");
});
