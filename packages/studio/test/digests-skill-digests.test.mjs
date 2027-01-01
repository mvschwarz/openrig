// The digests skill's script against a fake `rig` that answers as Core does, and Studio's own validator (OPENRIG_STUDIO_UI_DIR, else
// skipped without it). Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { notFoundWhy } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";
import { podSeatsWithRetries, seatRetryDelaysFrom, draftTeam, studioLink, draftEdition, writeNext, finish, reminder, podSeats, podLabel, findStudio, coreStudioConfig, STUDIO_NOT_RUNNING, loadStudio, foldersOf, urlLink, changeLink, previousOf, registryOf } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";

const STUDIO_DIR = process.env.OPENRIG_STUDIO_UI_DIR || fileURLToPath(new URL("..", import.meta.url));
const studio = await loadStudio(STUDIO_DIR);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "digests-"));
const DAY = "2030-01-14";
const REV = "a".repeat(40), BASE = "b".repeat(40);

function fakeRig({ lists = {}, shows = {}, artifacts = {}, stream = {}, transitions = {}, calls = [], batch = false }) {
  return (args) => {
    calls.push(args.join(" "));
    // The read of a window across every rig (-A): only when the fixture offers it (batch), else refused (the reads per seat follow).
    if (args[0] === "queue" && args[1] === "list" && args.includes("-A")) {
      if (!batch) throw new Error("no cross-rig read here");
      const all = Object.values(lists).filter(Array.isArray).flat();
      return [...new Map(all.map((r) => [r.qitemId, r])).values()];
    }
    if (args[0] === "queue" && args[1] === "list" && args.includes("--tag")) {
      const t = lists[`tag:${args[args.indexOf("--tag") + 1]}${args.includes("--source") ? `:${args[args.indexOf("--source") + 1]}` : ""}`];
      if (t instanceof Error) throw t; return t ?? [];
    }
    if (args[0] === "queue" && args[1] === "list") return lists[args[args.indexOf("--destination") + 1]] ?? [];
    if (args[0] === "queue" && args[1] === "show") return shows[args[2]] ?? {};   // called with --full, for the closing note
    if (args[0] === "queue" && args[1] === "transitions") {
      if (transitions[args[2]] instanceof Error) throw transitions[args[2]];
      return transitions[args[2]] ?? [];
    }
    if (args[0] === "queue" && args[1] === "artifact") { if (artifacts[args[2]]) return artifacts[args[2]]; throw new Error("no artifact"); }
    if (args[0] === "stream" && args[1] === "show") { if (stream[args[2]]) return stream[args[2]]; throw new Error("no item"); }
    if (args[0] === "whoami") return { identity: { podNamespace: "app-team", logicalId: "app-team.builder", sessionName: "builder@demo" } };
    if (args[0] === "ps") return { entries: [{ logicalId: "site-team.writer", canonicalSessionName: "writer@demo" }, { logicalId: "app-team.builder", canonicalSessionName: "builder@demo" }, { logicalId: "app-team.checker", canonicalSessionName: "checker@demo" }] };
    throw new Error("unexpected " + args.join(" "));
  };
}
const row = (o) => ({ qitemId: "row-" + o.n, destinationSession: "builder@demo", state: "done", summary: "Checkout", tags: ["slice:checkout", "workstream:launch"], tsUpdated: `${DAY}T03:20:00.000Z`, ...o });

test("a blocked draft retains its recorded outputs and latest progress for the author", () => {
  const run = fakeRig({
    lists: { "builder@demo": [row({ n: 1, state: "blocked", summary: "Plan a local event" })] },
    transitions: { "row-1": [
      { ts: `${DAY}T03:00:00Z`, state: "pending", transitionNote: "created" },
      { ts: `${DAY}T03:10:00Z`, state: "in-progress", transitionNote: "Preparing the organizer plan." },
      { ts: `${DAY}T03:20:00Z`, state: "blocked", transitionNote: "Drafts prepared in project/event/organizer-plan.md and volunteer-checklist.md. Waiting for the venue choice." },
    ] },
  });
  const draft = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", places: { roots: { work: "/srv/work" } } });
  const line = draft.lines[0];
  assert.equal(line.facts.state, "blocked");
  assert.equal(line.what, "", "the agent still authors the sentence");
  assert.deepEqual(line.facts.progress.map((p) => p.note), ["Preparing the organizer plan.", "Drafts prepared in project/event/organizer-plan.md and volunteer-checklist.md. Waiting for the venue choice."]);
  assert.deepEqual(line.links.map((l) => l.target), ["/work/item/row-1"], "a recorded filename is context to verify, not an invented result link");
});

test("the team's day follows the owner zone on both sides of UTC midnight", () => {
  const run = fakeRig({ lists: { "builder@demo": [
    row({ n: 1, state: "blocked", tsUpdated: "2030-01-15T07:30:00Z" }),
    row({ n: 2, state: "blocked", tsUpdated: "2030-01-14T07:30:00Z" }),
    row({ n: 3, state: "in-progress", tsUpdated: "2030-01-14T08:30:00Z" }),
  ] } });
  const draft = draftTeam(run, { pod: "app-team", date: DAY, timeZone: "America/Los_Angeles", seats: ["builder@demo"], author: "builder@demo", places: { roots: {} } });
  assert.deepEqual(draft.lines.map((l) => l.links[0].target), ["/work/item/row-3", "/work/item/row-1"]);
});

test("an unreadable progress history stays unknown while the recorded work remains in the draft", () => {
  const run = fakeRig({ lists: { "builder@demo": [row({ n: 1, state: "blocked" })] }, transitions: { "row-1": new Error("unavailable") } });
  const draft = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo" });
  assert.equal(draft.lines.length, 1);
  assert.equal(draft.lines[0].facts.progressUnread, true);
  assert.match(draft.notes.join(" "), /progress couldn't be read/i);
  assert.equal(draft.empty, undefined);
});

test("a team's draft has a line only where a record shows the work, with who, when and links from the records", () => {
  const calls = [];
  const run = fakeRig({
    calls,
    lists: {
      "builder@demo": [row({ n: 1 }), row({ n: 2, tsUpdated: "2030-01-13T22:00:00.000Z" }), row({ n: 3, state: "in-progress", tsUpdated: `${DAY}T05:00:00.000Z`, summary: "Receipts" })],
      "checker@demo": [row({ n: 4, destinationSession: "checker@demo", tsUpdated: `${DAY}T04:00:00.000Z`, summary: "Test checkout", tags: ["slice:checkout"] }),
        row({ n: 5, qitemId: "qitem-recovery-1", destinationSession: "checker@demo", sourceSession: "daemon@kernel", tags: ["stuck-sweep-finding"], summary: "Checked on a row" })],
    },
    shows: {
      "row-1": { evidenceRef: "/w/code-results/p/checkout/row-1.json", resolution: "Merged; see https://github.com/demo/app/pull/7 per decision-20300113-0900-checkout-provider", closureReason: "no-follow-on" },
      "row-4": { evidenceRef: "https://ci.example.com/demo/app/actions/runs/42", resolution: "All 40 tests pass.", body: "Test checkout.\nDetails below.",
        closingTransition: { closureReason: "no-follow-on", transitionNote: "Ran the checkout tests; all 40 pass." } },
    },
    artifacts: { "row-1": { codeResult: { repo: "https://github.com/demo/app.git", base: BASE, revision: REV, paths: ["a"] } } },
    stream: { "decision-20300113-0900-checkout-provider": { body: JSON.stringify({ title: "Checkout provider: Example Pay" }) } },
  });
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo", "checker@demo"], author: "builder@demo" });
  assert.deepEqual(d.lines.map((l) => [l.who, l.at.slice(11, 16), l.facts.summary]), [["builder@demo", "03:20", "Checkout"], ["checker@demo", "04:00", "Test checkout"], ["builder@demo", "05:00", "Receipts"]],
    "the day's rows only, oldest first; yesterday's row isn't there");
  assert.ok(d.lines.every((l) => l.what === ""), "the sentence is the agent's to write");
  // The writer gets what was asked and what the agent said at close, so a sentence can come from the record.
  assert.deepEqual([d.lines[1].facts.asked, d.lines[1].facts.said], ["Test checkout.", "Ran the checkout tests; all 40 pass."]);
  assert.ok(calls.includes("queue show row-1 --full --json"), "one full show per closed row");
  assert.deepEqual(d.lines[0].links.map((l) => [l.kind, l.text]), [["change", "The change"], ["url", "The change"], ["decision", "Decision: Checkout provider: Example Pay"]]);
  assert.equal(d.lines[0].links[0].target, `github.com/demo/app@${BASE}..${REV}`);
  assert.deepEqual(d.lines[1].links.map((l) => l.text), ["Test run"]);
  assert.ok(d.lines.every((l) => l.workstream === null), "no registry read: no workstream, and a workstream: tag is never read as one");
  assert.match(d.notes[0], /weren't read/);
  assert.ok(!calls.some((c) => c.startsWith("queue show row-3")), "an open row isn't read again (it was already in the list)");
  assert.ok(!calls.some((c) => c.startsWith("queue artifact row-4")), "a link evidence is read as a link, not as a file");
  assert.equal(calls.filter((c) => c.startsWith("stream show")).length, 1, "one stream read per decision id seen");
  const empty = draftTeam(fakeRig({}), { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo" });
  assert.equal(empty.lines.length, 0); assert.match(empty.empty, /no digest to write/);
  // The same work drafted for a team on another machine marks its change as elsewhere.
  const remote = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo", "checker@demo"], author: "builder@demo", remote: true });
  assert.equal(remote.lines[0].links[0].elsewhere, true);
});

test("a request that came through the network is the team's work, though its rig's daemon relayed it; the daemon's own notices aren't", () => {
  // A night on the kernel: the network's hourly checks reach the Advisor relayed by daemon@kernel, beside the
  // daemon's own notices. Before, every row from daemon@kernel was dropped, so a night of network work drafted as a quiet day.
  const net = (n, hh) => row({ n, destinationSession: "advisor@kernel", sourceSession: "daemon@kernel", tsUpdated: `${DAY}T${hh}:10:40.000Z`, closureReason: "no-follow-on",
    summary: `From network-hub@checks@hub via network hub: Check the release checklist for ${DAY} ${hh}:10 UTC`, tags: ["network-binding:netb-example", `network-hub-item:qitem-check-${n}`] });
  const run = fakeRig({ lists: { "advisor@kernel": [
    net(1, "02"), net(2, "03"), net(3, "04"),
    row({ n: 4, qitemId: "qitem-roster-ready-1", destinationSession: "advisor@kernel", sourceSession: "daemon@kernel", tags: [], summary: "Team seats and edges recorded (information only)", state: "pending", tsUpdated: `${DAY}T01:00:00.000Z` }),
    row({ n: 5, destinationSession: "advisor@kernel", sourceSession: "daemon@yard", tags: [], summary: "1 new stream observation(s) from a seat", tsUpdated: `${DAY}T01:30:00.000Z` }),
    row({ n: 6, qitemId: "qitem-recovery-2", destinationSession: "advisor@kernel", sourceSession: "daemon@kernel", tags: ["stuck-sweep-finding"], summary: "Checked on a row", tsUpdated: `${DAY}T05:00:00.000Z` }),
  ] } });
  const d = draftTeam(run, { pod: "advisor", date: DAY, seats: ["advisor@kernel"], author: "advisor@kernel" });
  // The network's three hourly checks are one line (the latest), with the count; none of the daemon's own notices.
  assert.deepEqual(d.lines.map((l) => [l.facts.item, l.facts.count, l.facts.items]), [["row-3", 3, ["row-1", "row-2", "row-3"]]]);
  assert.deepEqual([d.lines[0].facts.check, d.lines[0].facts.via, d.lines[0].facts.from, d.lines[0].facts.summary], [true, "network", "network-hub@checks@hub", `Check the release checklist for ${DAY} 04:10 UTC`]);
  assert.match(d.notes.join(" "), /3 of these are checks the network scheduled/);
  assert.equal(d.empty, undefined, "a night of network work is never a quiet day");
});

test("what a seat sent out through the network (a request, a question back) is its work, read per seat by source", () => {
  const out = (n, o) => row({ n, sourceSession: "advisor@kernel", destinationSession: "daemon@kernel", closureReason: "no-follow-on", tags: ["network-binding:netb-example", `network-hub-item:qitem-netout-${n}`, "network-direction:outbound"], ...o });
  const T = "tag:network-direction:outbound", calls = [];
  const run = fakeRig({ calls, lists: {
    [`${T}:advisor@kernel`]: [
      out(1, { summary: "To writer@hub via network hub", tsUpdated: `${DAY}T03:50:00.000Z` }),
      out(2, { summary: "To requester of qitem-net-0123456789abcdef via network hub: Command logs or screenshots?", tsUpdated: `${DAY}T04:10:00.000Z` }),
      out(4, { summary: "To reader@hub via network hub", tsUpdated: "2030-01-13T04:00:00.000Z" })],
    [`${T}:operator@kernel`]: [out(5, { sourceSession: "operator@kernel", summary: "To reader@hub via network hub", tsUpdated: `${DAY}T05:00:00.000Z` })],
    // A read naming no seat answers the caller's own rig (Core's default): it must never be the one used.
    [T]: [out(3, { sourceSession: "someone@elsewhere", summary: "To reader@hub via network hub", tsUpdated: `${DAY}T04:20:00.000Z` })],
  }, shows: { "row-1": { resolution: "Kept: release checklist: status (r5)." } } });
  const d = draftTeam(run, { pod: "advisor", date: DAY, seats: ["advisor@kernel", "operator@kernel"], author: "advisor@kernel" });
  assert.deepEqual(d.lines.map((l) => [l.who, l.facts.item, l.facts.sent, l.facts.to, l.facts.summary]),
    [["advisor@kernel", "row-1", true, "writer@hub", null], ["advisor@kernel", "row-2", true, "the asker", "Command logs or screenshots?"], ["operator@kernel", "row-5", true, "reader@hub", null]],
    "each seat's sends in the day, by the seat that sent them; yesterday's aren't");
  assert.equal(d.lines[0].facts.resolution, "Kept: release checklist: status (r5).");
  const tagged = calls.filter((c) => c.includes("--tag network-direction:outbound"));
  assert.deepEqual(tagged.map((c) => c.match(/--source (\S+)/)?.[1] ?? null), ["advisor@kernel", "operator@kernel"], "one read per seat, by source; never a read that names no seat");
  // A daemon that ignores --tag answers every row the seat sent: only the network's are its sends.
  const old = draftTeam(fakeRig({ lists: { [`${T}:advisor@kernel`]: [out(1, { summary: "To writer@hub via network hub" }), row({ n: 6, sourceSession: "advisor@kernel", destinationSession: "operator@kernel", summary: "Run the first pass", tags: [] })] } }),
    { pod: "advisor", date: DAY, seats: ["advisor@kernel"], author: "advisor@kernel" });
  assert.deepEqual(old.lines.map((l) => l.facts.item), ["row-1"]);
  // The sends unread: said, and never a quiet day.
  const unread = draftTeam(fakeRig({ lists: { [`${T}:advisor@kernel`]: new Error("timed out") } }), { pod: "advisor", date: DAY, seats: ["advisor@kernel"], author: "advisor@kernel" });
  assert.equal(unread.empty, undefined); assert.match(unread.notes.join(" "), /sent through the network .* couldn't be read/);
});

test("like checks are one line, and a check that found something keeps its words there", () => {
  const net = (n, hh, said) => row({ n, destinationSession: "advisor@kernel", sourceSession: "daemon@kernel", tsUpdated: `${DAY}T${hh}:10:40.000Z`, closureReason: "no-follow-on",
    summary: `From network-hub@checks@hub via network hub: Check the release checklist for ${DAY} ${hh}:10 UTC`, tags: ["network-binding:netb-example", `network-hub-item:qitem-check-${n}`] });
  const shows = { "row-1": { resolution: "No new changes at 02:10." }, "row-2": { resolution: "Asked whether to lead with command logs." }, "row-3": { resolution: "No new changes at 04:10." } };
  const d = draftTeam(fakeRig({ lists: { "advisor@kernel": [net(1, "02"), net(2, "03"), net(3, "04")] }, shows }), { pod: "advisor", date: DAY, seats: ["advisor@kernel"], author: "advisor@kernel" });
  assert.equal(d.lines.length, 1);
  assert.deepEqual(d.lines[0].facts.outcomes, ["No new changes at 04:10.", "Asked whether to lead with command logs."], "each different finding once (times aside), the latest's words for the alike ones");
  // All alike: no outcomes list, the latest close speaks for them.
  const same = draftTeam(fakeRig({ lists: { "advisor@kernel": [net(1, "02"), net(3, "04")] }, shows }), { pod: "advisor", date: DAY, seats: ["advisor@kernel"], author: "advisor@kernel" });
  assert.equal(same.lines[0].facts.outcomes, undefined); assert.equal(same.lines[0].facts.count, 2);
});

test("one read of the window across every rig gives each seat its work and its sends; a full page falls back to the reads per seat", async () => {
  const { BATCH_LIMIT } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const out = (n, o) => row({ n, sourceSession: "advisor@kernel", destinationSession: "daemon@kernel", tags: ["network-binding:netb-example", "network-direction:outbound"], ...o });
  const lists = {
    "advisor@kernel": [row({ n: 1, destinationSession: "advisor@kernel" })],
    "operator@kernel": [row({ n: 2, destinationSession: "operator@kernel", tsUpdated: `${DAY}T04:00:00.000Z` })],
    "someone@elsewhere": [row({ n: 3, destinationSession: "someone@elsewhere" })],
    "daemon@kernel": [out(4, { summary: "To writer@hub via network hub", tsUpdated: `${DAY}T05:00:00.000Z` }), out(5, { sourceSession: "someone@elsewhere", summary: "To reader@hub via network hub" }),
      row({ n: 6, sourceSession: "advisor@kernel", destinationSession: "operator@kernel", tags: [], summary: "Run the first pass", tsUpdated: `${DAY}T06:00:00.000Z` })],
  };
  const calls = [];
  const d = draftTeam(fakeRig({ calls, lists, batch: true }), { pod: "kernel", date: DAY, seats: ["advisor@kernel", "operator@kernel"], author: "advisor@kernel" });
  assert.deepEqual(d.lines.map((l) => [l.who, l.facts.item]), [["advisor@kernel", "row-1"], ["operator@kernel", "row-2"], ["advisor@kernel", "row-4"], ["operator@kernel", "row-6"]],
    "each seat's work (the advisor's ask to the operator is the operator's), and the advisor's network send; never another team's work or send");
  const lists_ = calls.filter((c) => c.startsWith("queue list"));
  assert.equal(lists_.length, 1, lists_.join("\n")); assert.match(lists_[0], /-a -A --updated-since \S+ --limit 5000 --json/);
  // A page as long as its limit may not be every row: the reads per seat follow, and the draft is the same.
  const fullPage = Array.from({ length: BATCH_LIMIT }, (_, i) => row({ n: 1000 + i, destinationSession: "busy@elsewhere" }));
  const calls2 = [];
  const run2 = fakeRig({ calls: calls2, lists: { ...lists, "busy@elsewhere": fullPage, "tag:network-direction:outbound:advisor@kernel": [lists["daemon@kernel"][0]] }, batch: true });
  const d2 = draftTeam(run2, { pod: "kernel", date: DAY, seats: ["advisor@kernel", "operator@kernel"], author: "advisor@kernel" });
  assert.deepEqual(d2.lines.map((l) => l.facts.item), ["row-1", "row-2", "row-4"]);
  assert.ok(calls2.some((c) => c.includes("--destination advisor@kernel")) && calls2.some((c) => c.includes("--source operator@kernel")), "per seat after a full page");
});

test("a row withdrawn before any work isn't a line; a commit given as evidence is kept for the writer", () => {
  const run = fakeRig({
    lists: { "builder@demo": [row({ n: 1 }), row({ n: 2, tsUpdated: `${DAY}T04:00:00.000Z` }), row({ n: 3, state: "canceled", tsUpdated: `${DAY}T05:00:00.000Z` })] },
    shows: {
      "row-1": { evidenceRef: "0a1b2c3", closingTransition: { closureReason: "no-follow-on", transitionNote: "Added giftCard with tests." } },
      "row-2": { closureReason: "canceled", closingTransition: { closureReason: "canceled", transitionNote: "Opened by mistake." } },
    },
  });
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo" });
  assert.equal(d.lines.length, 1);
  assert.deepEqual([d.lines[0].facts.evidence, d.lines[0].facts.said], ["0a1b2c3", "Added giftCard with tests."]);
});

test("on a Studio with the Press, every line links down to the work: a file in Files, a decision's page, else its own Work item (even a post whose records hold no link)", () => {
  const roots = { work: "/srv/team/work" };
  const run = fakeRig({
    lists: { "builder@demo": [row({ n: 1 }), row({ n: 2, tsUpdated: `${DAY}T04:00:00.000Z` }), row({ n: 3, tsUpdated: `${DAY}T05:00:00.000Z` }), row({ n: 4, tsUpdated: `${DAY}T06:00:00.000Z` })] },
    shows: {
      "row-1": { evidenceRef: "/srv/team/work/zine/pages/page 1.html", closingTransition: { closureReason: "no-follow-on", transitionNote: "Every page reads full-window." } },
      "row-2": { resolution: "Done, per decision-20300113-0900-checkout-provider" },
      "row-3": { closingTransition: { closureReason: "no-follow-on", transitionNote: "Answered four questions." } },
      "row-4": { evidenceRef: "0a1b2c3" },
    },
    stream: { "decision-20300113-0900-checkout-provider": { body: JSON.stringify({ title: "Checkout provider: Example Pay" }) } },
  });
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", places: { roots } });
  assert.deepEqual(d.lines.map((l) => l.links.map((x) => [x.kind, x.target])), [
    [["file", "/files/work/zine/pages/page%201.html"]],
    [["decision", "/work/decision/decision-20300113-0900-checkout-provider"]],
    [["work", "/work/item/row-3"]],
    [["work", "/work/item/row-4"]],
  ]);
  assert.equal(d.lines[3].facts.evidence, "0a1b2c3", "evidence that isn't a link stays in the facts beside the Work item link");
  assert.equal(studioLink.file("/elsewhere/a.txt", roots), null, "outside every Files root: no Studio link");
  assert.equal(studioLink.file("zine/a.txt", roots), null, "a relative path has no Studio link");
  assert.equal(studioLink.file("/srv/team/work", roots), null, "the root itself isn't a file");
  // The old team digest (a Studio before the Press) keeps the links it had: no Studio places.
  const old = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo" });
  assert.deepEqual(old.lines.map((l) => l.links.length), [0, 1, 0, 0]); assert.equal(old.lines[1].links[0].target, "decision-20300113-0900-checkout-provider");
});

test("write refuses a line or story whose link its words don't mark, since Studio would show no link", () => {
  const dir = tmp();
  const draft = { kind: "team", date: DAY, team: "app-team", author: "builder@demo",
    lines: [{ who: "builder@demo", at: `${DAY}T03:20:00Z`, what: "Merged the gift cards.", links: [{ kind: "change", target: `github.com/demo/app@${BASE}..${REV}`, text: "The change" }] }] };
  const r = writeNext(dir, draft, { studio: null });
  assert.ok(r.invalid && /Line 1 \(builder@demo\) doesn't mark The change \(mention:1\)/.test(r.invalid[0]), JSON.stringify(r));
  assert.deepEqual(fs.readdirSync(dir), [], "nothing written");
  draft.lines[0].what = "Merged [the gift cards](mention:1).";
  assert.ok(writeNext(dir, draft, { studio: null }).file);
});

test("link labels name the kind of work; a code result becomes <repo>@<base>..<revision>", () => {
  assert.equal(urlLink("https://github.com/demo/app/pull/7").text, "The change");
  assert.equal(urlLink("https://demo-launch.pages.dev/").text, "Preview");
  assert.equal(urlLink("https://ci.example.com/x/actions/runs/1").text, "Test run");
  assert.equal(urlLink("https://numbers.example.com/q3.").target, "https://numbers.example.com/q3");
  assert.equal(changeLink({ repo: "/home/me/app", base: BASE, revision: REV }).target, `app@${BASE}..${REV}`);
  // A team on another machine: the link says so, so its page is the forge's (or none), never this Studio's Change page.
  assert.equal(changeLink({ repo: "/home/me/app", base: BASE, revision: REV }).elsewhere, undefined);
  assert.equal(changeLink({ repo: "/home/me/app", base: BASE, revision: REV }, { remote: true }).elsewhere, true);
  // A hosted repo keeps its host, so Studio can open the change there.
  for (const repo of ["https://github.com/demo/app.git", "git@github.com:demo/app.git", "ssh://git@GitHub.com/demo/app", "https://github.com/demo/app/"])
    assert.equal(changeLink({ repo, base: BASE, revision: REV }).target, `github.com/demo/app@${BASE}..${REV}`, repo);
});

test("write: the next revision, checked with Studio's own rules, never over a published file; draft notes never reach the file", { skip: !studio && "no Studio UI folder" }, () => {
  const dir = path.join(tmp(), "teams", "app-team");
  const draft = { schema: "openrig.studio-briefing.v1", kind: "team", date: DAY, team: "app-team", author: "builder@demo", rules: ["x"], previous: { date: "2030-01-13", lines: [] },
    lines: [{ who: "builder@demo", at: `${DAY}T03:20:00.000Z`, what: "Built checkout and merged [the change](mention:1).", workstream: "launch",
      links: [{ kind: "change", target: `github.com/demo/app@${BASE}..${REV}`, text: "The change" }], facts: { summary: "row-1 handoff" } }] };
  const now = () => new Date(`${DAY}T06:00:00.000Z`);
  const a = writeNext(dir, draft, { studio, now });
  assert.equal(path.basename(a.file), `${DAY}-r1.json`); assert.equal(a.checked, true);
  const b = writeNext(dir, draft, { studio, now });
  assert.equal(path.basename(b.file), `${DAY}-r2.json`, "a correction is a new revision");
  const raw = fs.readFileSync(a.file, "utf8");
  assert.doesNotMatch(raw, /facts|rules|previous|row-1|handoff/, "no draft note, row id or agent-speak in the published file");
  assert.ok(studio.parseEdition(raw, `${DAY}-r1.json`).edition, "Studio reads it");
  fs.writeFileSync(path.join(dir, `${DAY}-r3.json`), "taken");
  assert.throws(() => fs.writeFileSync(path.join(dir, `${DAY}-r3.json`), "x", { flag: "wx" }));
  const c = writeNext(dir, draft, { studio, now });
  assert.equal(path.basename(c.file), `${DAY}-r4.json`, "never over an existing file");
  assert.equal(fs.readFileSync(path.join(dir, `${DAY}-r3.json`), "utf8"), "taken");
});

test("write refuses what Studio would refuse, and writes nothing", { skip: !studio && "no Studio UI folder" }, () => {
  const dir = path.join(tmp(), "teams", "app-team");
  const got = writeNext(dir, { kind: "team", date: DAY, team: "app-team", author: "builder@demo", lines: [{ who: "builder@demo", at: `${DAY}T03:20:00.000Z`, what: "", links: [] }] }, { studio });
  assert.ok(got.invalid.some((w) => /what must be one line/.test(w)), got.invalid.join("; "));
  assert.equal(fs.existsSync(dir) ? fs.readdirSync(dir).length : 0, 0);
});

test("an edition's draft collects that day's lines naming the workstream, by team, and names teams not in yet", { skip: !studio && "no Studio UI folder" }, () => {
  const root = tmp(), teams = path.join(root, "teams");
  const team = (t, lines) => writeNext(path.join(teams, t), { kind: "team", date: DAY, team: t, author: `${lines[0].who}`, lines }, { studio, now: () => new Date(`${DAY}T06:00:00Z`) });
  const L = (who, ws, what, links = []) => ({ who, at: `${DAY}T03:00:00.000Z`, what, workstream: ws, links });
  team("app-team", [L("builder@demo", "launch", "Merged [the change](mention:1).", [{ kind: "change", target: `github.com/demo/app@${BASE}..${REV}`, text: "The change" }]), L("checker@demo", "growth", "Checked the pricing page.")]);
  team("site-team", [L("writer@demo", "growth", "Wrote the launch page.")]);
  fs.mkdirSync(path.join(teams, "ops-team"));
  writeNext(path.join(teams, "ops-team"), { kind: "team", date: "2030-01-13", team: "ops-team", author: "op@demo", lines: [L("op@demo", "launch", "Rotated the logs.")].map((l) => ({ ...l, at: "2030-01-13T03:00:00.000Z" })) }, { studio });
  const d = draftEdition({ teamsDir: teams, workstream: "launch", date: DAY, author: "lead@demo", studio });
  assert.deepEqual(d.digests, [{ team: "app-team", date: DAY, revision: 1 }]);
  assert.deepEqual(d.sections.map((s) => [s.id, s.digest.team, s.mentions.length, s.facts.lines.length]), [["app-team", "app-team", 1, 1]]);
  assert.match(d.missing, /ops-team/, "a team that wrote before but not today is named");
  const g = draftEdition({ teamsDir: teams, workstream: "growth", date: DAY, author: "lead@demo", studio });
  assert.deepEqual(g.digests.map((x) => x.team), ["app-team", "site-team"]);
  const filled = { ...d, title: "Checkout merged overnight", sections: d.sections.map((s) => ({ ...s, headline: "Checkout is merged",
    done: `Merged and checked${(s.mentions ?? []).map((m, i) => ` [${m.text}](mention:${i + 1})`).join("")}.` })) };   // every link marked in the words
  const w = writeNext(path.join(root, "workstreams", "launch"), filled, { studio });
  assert.ok(w.file, JSON.stringify(w.invalid));
  assert.equal(previousOf(path.join(teams, "ops-team"), DAY, studio).date, "2030-01-13");
});

test("finish drops empty optional fields and keeps the schema, id and revision Studio expects", () => {
  const f = finish({ kind: "workstream", date: DAY, workstream: "launch", title: "", standfirst: "", author: "a@b", digests: [], sections: [{ id: "x", headline: "h", done: "", facts: {} }], rules: [] }, { revision: 3, writtenAt: `${DAY}T07:00:00Z` });
  assert.equal(f.id, `${DAY}-r3`); assert.equal(f.revision, 3); assert.equal(f.schema, "openrig.studio-briefing.v1");
  assert.equal("title" in f, false); assert.equal("done" in f.sections[0], false); assert.equal("facts" in f.sections[0], false); assert.equal("rules" in f, false);
});

test("setup: the pod's first seat writes unless one is named; the reminder is a daily periodic-reminder naming the skill", () => {
  const run = fakeRig({});
  const p = podSeats(run, undefined);
  assert.deepEqual({ ...p, rigId: undefined }, { pod: "app-team", seats: ["builder@demo", "checker@demo"], me: "builder@demo", rigId: undefined });
  const r = reminder({ kind: "team", name: "app-team", lead: p.seats[0], me: "lead@demo", folder: "/srv/briefings", specDir: "/tmp/specs" });
  assert.deepEqual(r.args.slice(0, 11), ["watchdog", "register", "--spec", "/tmp/specs/team-app-team.yaml", "--policy", "periodic-reminder", "--target-session", "builder@demo", "--interval-seconds", "86400", "--registered-by"]);
  assert.match(r.yaml, /^policy: periodic-reminder\ntarget:\n  session: builder@demo\nmessage: ".*digests\.mjs draft team --pod app-team --folder \/srv\/briefings.*"\n$/s);
  const e = reminder({ kind: "edition", name: "launch", lead: "lead@demo", me: "lead@demo", specDir: "/tmp/specs" });
  assert.match(e.yaml, /draft edition launch/);
});

test("finding Studio: flags, then the environment, then the UI host running here; its folder rule names the editions folder", () => {
  assert.deepEqual(findStudio({ flags: { studio: "/a", config: "/a/c.json" }, env: {}, ps: () => "" }), { dir: "/a", config: "/a/c.json" });
  assert.deepEqual(findStudio({ env: {}, uid: 1, ps: () => "  12 x\n  40 /usr/bin/node /opt/studio-ui/server/host.mjs --config /etc/studio-ui.json\n" }), { dir: "/opt/studio-ui", config: "/etc/studio-ui.json", pid: "40" });
  // Started with relative paths: resolved against that process's working folder.
  assert.deepEqual(findStudio({ env: {}, uid: 1, cwdOf: (pid) => (pid === "77" ? "/home/me/studio-ui" : null), ps: () => " 77 node server/host.mjs --config studio-ui.json\n" }),
    { dir: "/home/me/studio-ui", config: "/home/me/studio-ui/studio-ui.json", pid: "77" });
  // Relative, and where it runs can't be read: not picked.
  assert.deepEqual(findStudio({ env: {}, uid: 1, cwdOf: () => null, ps: () => " 77 node server/host.mjs --config studio-ui.json\n" }), { dir: null, config: null });
  // No Studio running at all (e.g. at 06:30, mid-update): "try again shortly", never a setup question. A running one
  // whose folder can't be read isn't "not running" (above); nor is a machine whose process list can't be read.
  assert.deepEqual(findStudio({ env: {}, uid: 1, ps: () => "  12 /usr/bin/node /home/u/other/bin/other-app.mjs serve\n" }), { dir: null, config: null, notRunning: true });
  // A process list that can't be read is said (ENOBUFS past execFileSync's default 1 MiB), never "not found" in silence.
  const noPs = findStudio({ env: {}, uid: 1, ps: () => { throw Object.assign(new Error("spawnSync ps ENOBUFS"), { code: "ENOBUFS" }); } });
  assert.equal(noPs.dir, null); assert.match(noPs.why, /running processes couldn't be read \(ENOBUFS\)/); assert.match(noPs.why, /--studio and --config/);
  assert.match(STUDIO_NOT_RUNNING, /restarting after an update\. Wait two minutes, then run this same command again, up to three times/);
  // A lookup miss is said as one, never "the validator is missing".
  assert.match(notFoundWhy({ dir: "/some/ui" }), /^\/some\/ui doesn't hold Studio's code \(no server\/places\/lib\/briefing\.mjs\)/);
  assert.match(notFoundWhy({ dir: null }), /^No Studio was found here; pass --studio/);
  for (const w of [notFoundWhy({ dir: "/x" }), notFoundWhy({ dir: null })]) assert.doesNotMatch(w, /validator/);
  // The default process list has room for a busy machine's.
  assert.match(fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8"), /execFileSync\("ps", \["-U", String\(uid\), "-o", "pid=,args="\], \{ encoding: "utf8", maxBuffer: 64 \* 1024 \* 1024 \}\)/);
  assert.match(STUDIO_NOT_RUNNING, /Don't ask the person, and don't write a page by hand instead\./);
  // A seat started before an update keeps the old Studio's path in its environment: a setting that names a folder
  // that's gone is ignored, and the running Studio is found. An explicit flag is the caller's choice and stays as given.
  const RUN = "  40 /usr/bin/node --import /x/lifecycle.mjs /new/ui/server/host.mjs --config /rt/studio-ui.json\n";
  const gone = (p) => !String(p).startsWith("/old/");
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_UI_DIR: "/old/ui", OPENRIG_STUDIO_UI_CONFIG: "/rt/studio-ui.json" }, uid: 1, exists: gone, ps: () => RUN }), { dir: "/new/ui", config: "/rt/studio-ui.json", pid: "40" });
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_UI_DIR: "/new/ui" }, uid: 1, exists: () => true, ps: () => RUN }), { dir: "/new/ui", config: "/rt/studio-ui.json", pid: "40" }, "a live setting is used");
  assert.deepEqual(findStudio({ flags: { studio: "/old/ui", config: "/old/c.json" }, env: {}, exists: gone, ps: () => "" }), { dir: "/old/ui", config: "/old/c.json" }, "a flag is kept as given");
  // A seat Core started names Core's own Studio; a reminder's --config names another Studio (a second Studio beside Core's). Its folder is
  // that running host's, never Core's Studio's code with the second Studio's records.
  const CORE = { OPENRIG_STUDIO_UI_DIR: "/core/ui", OPENRIG_STUDIO_UI_CONFIG: "/core/rt/studio-ui.json" };
  const SECOND = " 5 node /core/ui/server/host.mjs --config /core/rt/studio-ui.json\n 6 node /second/ui/server/host.mjs --config /second/studio-ui.json\n";
  assert.deepEqual(findStudio({ flags: { config: "/second/studio-ui.json" }, env: CORE, uid: 1, exists: () => true, ps: () => SECOND }), { dir: "/second/ui", config: "/second/studio-ui.json", pid: "6" }, "another Studio's config finds its own folder");
  assert.deepEqual(findStudio({ flags: { config: "/core/rt/studio-ui.json" }, env: CORE, uid: 1, exists: () => true, ps: () => SECOND }), { dir: "/core/ui", config: "/core/rt/studio-ui.json" }, "the environment's own config keeps its folder");
  assert.deepEqual(findStudio({ flags: { studio: "/second/ui" }, env: CORE, uid: 1, exists: () => true, ps: () => SECOND }), { dir: "/second/ui", config: "/second/studio-ui.json", pid: "6" }, "another Studio's folder finds its own config");
  // The chosen config resolves to the code that's RUNNING it, across an update that moves the code.
  const MOVED = (v) => ` 9 node /home/u/studio-${v}/server/host.mjs --config /second/studio-ui.json\n 5 node /core/ui/server/host.mjs --config /core/rt/studio-ui.json\n`;
  assert.deepEqual(findStudio({ flags: { config: "/second/studio-ui.json" }, env: {}, uid: 1, exists: () => true, ps: () => MOVED("a") }), { dir: "/home/u/studio-a", config: "/second/studio-ui.json", pid: "9" });
  assert.equal(findStudio({ flags: { config: "/second/studio-ui.json" }, env: {}, uid: 1, exists: () => true, ps: () => MOVED("b") }).dir, "/home/u/studio-b", "a moved export is followed");
  assert.equal(findStudio({ flags: { config: "/second/studio-ui.json" }, env: { OPENRIG_STUDIO_UI_DIR: "/home/u/studio-old" }, uid: 1, exists: (q) => !String(q).includes("studio-old"), ps: () => MOVED("b") }).dir,
    "/home/u/studio-b", "a stale env folder beside the chosen config");
  // A chosen config no running host uses: said, and never another instance's code with it.
  const lone = findStudio({ flags: { config: "/second/studio-ui.json" }, env: {}, uid: 1, exists: () => true, ps: () => " 5 node /core/ui/server/host.mjs --config /core/rt/studio-ui.json\n" });
  assert.equal(lone.dir, null); assert.match(lone.why, /no Studio running here uses \/second\/studio-ui\.json/);
  const failed = findStudio({ flags: { config: "/second/studio-ui.json" }, env: {}, uid: 1, ps: () => { throw Object.assign(new Error("x"), { code: "ENOBUFS" }); } });
  assert.match(failed.why, /no Studio running here uses \/second\/studio-ui\.json \(this user's running processes couldn't be read \(ENOBUFS\)\)/);
  // Half a choice while no Studio runs at all: the restart wait.
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_UI_CONFIG: "/second/studio-ui.json" }, uid: 1, exists: () => true, ps: () => "  12 /usr/bin/node /x/other.mjs\n" }),
    { dir: null, config: "/second/studio-ui.json", notRunning: true });
  // Two of this user's Studios: no guess.
  const two = findStudio({ env: {}, uid: 1, ps: () => " 1 node /a/server/host.mjs --config /a/c.json\n 2 node /b/server/host.mjs --config /b/c.json\n" });
  assert.equal(two.dir, null); assert.match(two.why, /2 Studios/);
  // Two Studios, one of them the one OpenRig itself runs (its config in OpenRig's own Studio folder): that one is this machine's Studio, so
  // a hand run with nothing named works; any other is chosen only by name.
  const beside = " 1 node /opt/cli/studio/server/host.mjs --config /h/.openrig/studio/.runtime/core/studio-ui.json\n 2 node /trial/studio-ui/server/host.mjs --config /trial/studio-ui.json\n";
  assert.deepEqual(findStudio({ env: { OPENRIG_HOME: "/h/.openrig" }, uid: 1, ps: () => beside }), { dir: "/opt/cli/studio", config: "/h/.openrig/studio/.runtime/core/studio-ui.json", pid: "1" });
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_DIR: "/trial" }, uid: 1, ps: () => beside }).dir, null, "a Studio folder set elsewhere: neither is OpenRig's, no guess");
  assert.equal(coreStudioConfig({}, "/home/me"), "/home/me/.openrig/studio/.runtime/core/studio-ui.json");
  // The process list asked for is this user's only (ps -U <uid>), so another user's Studio never appears in it.
  let asked = null; findStudio({ env: {}, uid: 1234, ps: () => { asked = true; return ""; } }); assert.equal(asked, true);
  const d = tmp(), cfg = path.join(d, "studio-ui.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: "~/work" }, studioDir: "~/studio" }));
  const f = foldersOf(studio, cfg, {}, "/home/demo");
  if (studio) assert.equal(f.editions, "/home/demo/work/project/briefings");
  assert.equal(f.data, "/home/demo/studio/data/studio-ui");
  assert.equal(foldersOf(studio, cfg, { folder: "/x/b" }, "/home/demo").editions, "/x/b");
});

test("finding Studio: a chosen config or folder finds its running host however the path is written (relative, trailing slash)", () => {
  const ONE = " 6 node /second/ui/server/host.mjs --config /second/studio-ui.json\n";
  const rel = path.relative(process.cwd(), "/second/studio-ui.json");
  assert.deepEqual(findStudio({ flags: { config: rel }, env: {}, uid: 1, exists: () => true, ps: () => ONE }), { dir: "/second/ui", config: rel, pid: "6" }, "a relative --config");
  assert.deepEqual(findStudio({ flags: { studio: "/second/ui/" }, env: {}, uid: 1, exists: () => true, ps: () => ONE }), { dir: "/second/ui/", config: "/second/studio-ui.json", pid: "6" }, "a --studio folder with a trailing slash");
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_UI_DIR: "/second/ui/" }, uid: 1, exists: () => true, ps: () => ONE }), { dir: "/second/ui/", config: "/second/studio-ui.json", pid: "6" }, "the environment's folder with a trailing slash");
  // Still strict: a relative config naming another file isn't this host's.
  const other = findStudio({ flags: { config: path.relative(process.cwd(), "/other/studio-ui.json") }, env: {}, uid: 1, exists: () => true, ps: () => ONE });
  assert.equal(other.dir, null); assert.match(other.why, /no Studio running here uses /);
});

test("finding Studio: a --config path with spaces is read whole (ps joins a host's arguments with spaces)", () => {
  const SPACED = " 7 node /opt/ui/server/host.mjs --config /tmp/Team Space/studio.json\n";
  const want = { dir: "/opt/ui", config: "/tmp/Team Space/studio.json", pid: "7" };
  assert.deepEqual(findStudio({ flags: { config: "/tmp/Team Space/studio.json" }, env: {}, uid: 1, exists: () => true, ps: () => SPACED }), want, "a chosen config with a space");
  assert.deepEqual(findStudio({ env: {}, uid: 1, ps: () => SPACED }), want, "the one running Studio's config, nothing chosen");
  // A busy machine: the chosen config takes its own host, never the other one; a path that's only the start of it is no host's.
  const BUSY = SPACED + " 5 node /core/ui/server/host.mjs --config /core/rt/studio-ui.json\n";
  assert.deepEqual(findStudio({ flags: { config: "/tmp/Team Space/studio.json" }, env: {}, uid: 1, exists: () => true, ps: () => BUSY }), want);
  assert.match(findStudio({ flags: { config: "/tmp/Team" }, env: {}, uid: 1, exists: () => true, ps: () => BUSY }).why ?? "", /no Studio running here uses \/tmp\/Team;/);
});

test("finding Studio: a host started with no --config (npm start) is a running Studio, reading studio-ui.json in its working folder", () => {
  const PLAIN = " 8 node server/host.mjs\n", at = (pid) => (pid === "8" ? "/home/me/studio-ui" : null);
  const want = { dir: "/home/me/studio-ui", config: "/home/me/studio-ui/studio-ui.json", pid: "8" };
  assert.deepEqual(findStudio({ flags: { studio: "/home/me/studio-ui" }, env: {}, uid: 1, cwdOf: at, exists: () => true, ps: () => PLAIN }), want, "--studio alone");
  assert.deepEqual(findStudio({ env: { OPENRIG_STUDIO_UI_DIR: "/home/me/studio-ui" }, uid: 1, cwdOf: at, exists: () => true, ps: () => PLAIN }), want, "the environment's folder alone");
  assert.deepEqual(findStudio({ env: {}, uid: 1, cwdOf: at, ps: () => PLAIN }), want, "nothing chosen");
  // Where it runs can't be read: it's still running, so never the restart wait, and the choice it can't complete is said.
  const unread = findStudio({ flags: { studio: "/home/me/studio-ui" }, env: {}, uid: 1, cwdOf: () => null, exists: () => true, ps: () => PLAIN });
  assert.equal(unread.notRunning, undefined); assert.match(unread.why ?? "", /no Studio running here uses \/home\/me\/studio-ui;/);
  // A chosen config that isn't this host's still never takes it.
  assert.match(findStudio({ flags: { config: "/second/studio-ui.json" }, env: {}, uid: 1, cwdOf: at, exists: () => true, ps: () => PLAIN }).why ?? "", /no Studio running here uses \/second\/studio-ui\.json;/);
});

test("finding Studio: a --config path ends at the next --flag, as host.mjs reads it, and keeps its spaces", () => {
  const FLAGGED = " 10 node /opt/ui/server/host.mjs --config /tmp/studio.json --port 9440\n";
  const want = { dir: "/opt/ui", config: "/tmp/studio.json", pid: "10" };
  assert.deepEqual(findStudio({ flags: { config: "/tmp/studio.json" }, env: {}, uid: 1, exists: () => true, ps: () => FLAGGED }), want, "a chosen config with a flag after it");
  assert.deepEqual(findStudio({ env: {}, uid: 1, ps: () => FLAGGED }), want, "nothing chosen");
  const SPACED = " 11 node /opt/ui/server/host.mjs --config /tmp/Team Space/studio.json --port 9440\n";
  assert.deepEqual(findStudio({ flags: { config: "/tmp/Team Space/studio.json" }, env: {}, uid: 1, exists: () => true, ps: () => SPACED }),
    { dir: "/opt/ui", config: "/tmp/Team Space/studio.json", pid: "11" }, "a spaced config, then a flag");
});

test("finding Studio: a code folder with a space in it is the one the person named, or the one that holds the host; never a guess", () => {
  const LINE = " 12 node /opt/Team Space/ui/server/host.mjs --config /opt/Team Space/studio-ui.json\n";
  const held = (p) => p === "/opt/Team Space/ui/server/host.mjs", at = () => "/home/me";
  const want = { dir: "/opt/Team Space/ui", config: "/opt/Team Space/studio-ui.json", pid: "12" };
  assert.deepEqual(findStudio({ flags: { studio: "/opt/Team Space/ui" }, env: {}, uid: 1, cwdOf: at, exists: held, ps: () => LINE }), want, "--studio with a spaced folder");
  assert.deepEqual(findStudio({ flags: { studio: "/opt/Team Space/ui" }, env: {}, uid: 1, cwdOf: at, exists: () => false, ps: () => LINE }), want, "the named folder, even when the files can't tell");
  assert.deepEqual(findStudio({ env: {}, uid: 1, cwdOf: at, exists: held, ps: () => LINE }), want, "nothing chosen: the reading that holds the host");
  assert.deepEqual(findStudio({ env: {}, uid: 1, cwdOf: at, exists: () => false, ps: () => LINE }), { dir: null, config: "/opt/Team Space/studio-ui.json", pid: "12" }, "nothing chosen and nothing tells: unknown, not Space/ui");
  // Core's own launch form, with a spaced folder, a spaced config and a flag after it.
  const CORE = " 13 /usr/bin/node --import /opt/Team Space/ui/lifecycle.mjs /opt/Team Space/ui/server/host.mjs --config /opt/Team Space/rt/studio-ui.json --port 9440\n";
  assert.deepEqual(findStudio({ flags: { config: "/opt/Team Space/rt/studio-ui.json" }, env: {}, uid: 1, cwdOf: at, exists: held, ps: () => CORE }),
    { dir: "/opt/Team Space/ui", config: "/opt/Team Space/rt/studio-ui.json", pid: "13" }, "Core's launch, chosen by its config");
  // Still strict: a folder that's only part of the path, or another one, is no host's.
  for (const other of ["/opt/Team", "/opt/Other Space/ui"]) assert.match(findStudio({ flags: { studio: other }, env: {}, uid: 1, cwdOf: at, exists: held, ps: () => LINE }).why ?? "", /no Studio running here uses /, other);
});

test("finding Studio: a node option's value is never read as part of the code folder, and no reading folds across ..", () => {
  // The first host runs ../../ui from /home/me/a/b (so its folder is /home/me/ui); the second runs /opt/other/ui. Both folders exist.
  const TWO = " 12 node --import /opt/other/lifecycle.mjs ../../ui/server/host.mjs --config /first/config.json\n 13 node /opt/other/ui/server/host.mjs --config /second/config.json\n";
  const at = (pid) => (pid === "12" ? "/home/me/a/b" : null), both = (p) => p === "/home/me/ui/server/host.mjs" || p === "/opt/other/ui/server/host.mjs";
  assert.deepEqual(findStudio({ flags: { studio: "/opt/other/ui" }, env: {}, uid: 1, cwdOf: at, exists: both, ps: () => TWO }),
    { dir: "/opt/other/ui", config: "/second/config.json", pid: "13" }, "--studio /opt/other/ui is the second host, not the first");
  assert.deepEqual(findStudio({ flags: { studio: "/home/me/ui" }, env: {}, uid: 1, cwdOf: at, exists: both, ps: () => TWO }),
    { dir: "/home/me/ui", config: "/first/config.json", pid: "12" }, "the first host's own folder");
  // The first host alone: /opt/other/ui isn't it.
  const ONE = TWO.split("\n")[0] + "\n";
  assert.match(findStudio({ flags: { studio: "/opt/other/ui" }, env: {}, uid: 1, cwdOf: at, exists: both, ps: () => ONE }).why ?? "", /no Studio running here uses \/opt\/other\/ui;/);
  // --require's value, with no .. at all: still not a folder reading.
  const REQ = " 14 node --require /opt/other Space/ui/server/host.mjs --config /c.json\n";
  assert.match(findStudio({ flags: { studio: "/opt/other Space/ui" }, env: {}, uid: 1, cwdOf: () => "/home/me", exists: () => true, ps: () => REQ }).why ?? "", /no Studio running here uses /);
  assert.deepEqual(findStudio({ flags: { studio: "/home/me/Space/ui" }, env: {}, uid: 1, cwdOf: () => "/home/me", exists: () => true, ps: () => REQ }),
    { dir: "/home/me/Space/ui", config: "/c.json", pid: "14" }, "the script's own relative folder");
});

// Studio's workstream registry as Studio writes it: each workstream lists its slices.
function registryDir(streams, raw) {
  const d = tmp();
  fs.writeFileSync(path.join(d, "workstreams.json"), raw ?? JSON.stringify({ schema: "openrig.studio-workstreams.v1", streams }));
  return d;
}

// Studio's rule, as the tests' stand-in when no Studio is given: a workstream: tag first, then each workstream covering the row's slice or rig.
const RULE = { factsOf: (row) => ({ tags: row.tags ?? [], workstreams: (row.tags ?? []).filter((t) => t.startsWith("workstream:")).map((t) => t.slice(11)),
  slice: (row.tags ?? []).find((t) => t.startsWith("slice:"))?.slice(6) ?? null, rig: String(/@external$/.test(row.destinationSession ?? "") ? row.sourceSession : row.destinationSession ?? "").split("@")[1] ?? null }),
  streamsOf: (f, streams) => { const out = [...f.workstreams]; for (const s of streams) if (!out.includes(s.id) && ((s.slices ?? []).includes(f.slice) || (s.rigs ?? []).includes(f.rig))) out.push(s.id); return { workstream: out[0] ?? null, alsoIn: out.slice(1) }; } };

test("a line's workstream is the row's by Studio's rule: its workstream: tag, else what covers its slice or its rig; nothing covering it gives none", () => {
  const run = fakeRig({ lists: { "builder@demo": [
    row({ n: 1, tags: ["slice:checkout"] }),
    row({ n: 2, tags: ["slice:receipts"], tsUpdated: `${DAY}T04:00:00.000Z` }),
    row({ n: 3, tags: ["workstream:launch"], tsUpdated: `${DAY}T05:00:00.000Z` }),
    row({ n: 4, tags: [], tsUpdated: `${DAY}T06:00:00.000Z` }),
  ] } });
  const registry = registryOf(registryDir([{ id: "launch", name: "Launch", code: "LCH", slices: ["checkout"] }, { id: "growth", name: "Growth", code: "GRO", rigs: ["nowhere"] }]), RULE);
  assert.equal(registry.why, null);
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", registry });
  assert.deepEqual(d.lines.map((l) => [l.facts.slice, l.workstream]), [["checkout", "launch"], ["receipts", null], [null, "launch"], [null, null]],
    "covered slice: its workstream; unlisted slice: none; a workstream: tag: that one; nothing: none");
  assert.equal(d.notes, undefined, "the registry was read: nothing to say");
  const byRig = registryOf(registryDir([{ id: "demo-work", name: "Demo work", code: "DW", rigs: ["demo"] }]), RULE);
  assert.deepEqual(draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", registry: byRig }).lines.map((l) => l.workstream), ["demo-work", "demo-work", "launch", "demo-work"], "a rig covers its seats' work");
});

test("a registry that can't be read, or a Studio without the rule, gives no workstream, and the draft says so; the note never reaches the file", () => {
  const run = fakeRig({ lists: { "builder@demo": [row({ n: 1, tags: ["slice:checkout"] })] } });
  for (const registry of [registryOf(registryDir(null, "{not json"), RULE), registryOf(registryDir(null, JSON.stringify({ schema: "something.else.v1", streams: [] })), RULE), registryOf(null, RULE),
    registryOf(registryDir([{ id: "launch", slices: ["checkout"] }]))]) {
    assert.equal(registry.place, null);
    const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", registry });
    assert.equal(d.lines[0].workstream, null);
    assert.equal(d.notes.length, 1); assert.match(d.notes[0], /no line has a workstream/);
    const f = finish({ ...d, lines: d.lines.map((l) => ({ ...l, what: "Built checkout." })) }, { revision: 1, writtenAt: `${DAY}T07:00:00Z` });
    assert.equal("notes" in f, false);
  }
  const none = registryOf(tmp(), RULE);
  assert.deepEqual([none.why, none.streams], [null, []], "no file yet: no workstreams registered, which is readable");
});

test("an edition collects the lines whose slice maps to its workstream", { skip: !studio && "no Studio UI folder" }, () => {
  const root = tmp(), teams = path.join(root, "teams");
  const registry = registryOf(registryDir([{ id: "launch", name: "Launch", code: "LCH", slices: ["checkout"] }]), RULE);
  const run = fakeRig({ lists: { "builder@demo": [row({ n: 1, tags: ["slice:checkout"] }), row({ n: 2, tags: ["slice:other"], tsUpdated: `${DAY}T04:00:00.000Z` }), row({ n: 3, tags: [], tsUpdated: `${DAY}T05:00:00.000Z` })] } });
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo", registry });
  const w = writeNext(path.join(teams, "app-team"), { ...d, lines: d.lines.map((l, i) => ({ ...l, what: `Line ${i + 1}.` })) }, { studio, now: () => new Date(`${DAY}T06:00:00Z`) });
  assert.ok(w.file, JSON.stringify(w.invalid));
  const e = draftEdition({ teamsDir: teams, workstream: "launch", date: DAY, author: "lead@demo", studio });
  assert.deepEqual(e.sections.map((s) => [s.id, s.facts.lines.length]), [["app-team", 1]]);
  assert.match(e.sections[0].facts.lines[0], /Line 1\./);
});

test("the team's name comes from Core's pod label (the rig graph's pod group), read once; anything unreadable leaves it out", async () => {
  const graph = { nodes: [{ type: "podGroup", data: { podNamespace: "app", podLabel: "App team" } }, { type: "podGroup", data: { podNamespace: "web", podLabel: "" } }, { type: "agent", data: {} }] };
  const calls = [];
  const get = async (p) => { calls.push(p); return graph; };
  assert.equal(await podLabel(get, "R1", "app"), "App team");
  assert.deepEqual(calls, ["/api/rigs/R1/graph"]);
  assert.equal(await podLabel(get, "R1", "web"), null);
  assert.equal(await podLabel(get, "R1", "nope"), null);
  assert.equal(await podLabel(get, null, "app"), null);
  assert.equal(await podLabel(async () => { throw new Error("down"); }, "R1", "app"), null);
  assert.equal(await podLabel(async () => ({ nodes: [{ type: "podGroup", data: { podNamespace: "app", podLabel: "x".repeat(81) } }] }), "R1", "app"), null);
  // The written file keeps it, and Studio's own rules accept it.
  assert.equal(finish({ kind: "team", date: "2030-01-14", team: "app", label: "App team", author: "a@b", lines: [], rules: [] }, { revision: 1, writtenAt: "2030-01-14T06:00Z" }).label, "App team");
});

test("a decision id named in a record becomes a link only when the decision is on record; otherwise the draft notes it", () => {
  const ghost = "decision-20300113-1000-never-recorded";
  const run = fakeRig({ lists: { "builder@demo": [row({ n: 1 })] }, shows: { "row-1": { resolution: `Done per ${ghost}`, closureReason: "no-follow-on" } } });
  const d = draftTeam(run, { pod: "app-team", date: DAY, seats: ["builder@demo"], author: "builder@demo" });
  assert.equal(d.lines.flatMap((l) => l.links).some((l) => l.kind === "decision"), false);
  assert.ok((d.notes ?? []).some((n) => n.includes(ghost)), JSON.stringify(d.notes));
});

test("write: a Studio older than team digests gets one plain line, and nothing is written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-old-studio-"));
  const old = { parseEdition: () => ({ invalid: ["kind must be daily or welcome", "sections must list 1 to 24"] }) };   // no EDITION_KINDS
  const got = writeNext(dir, { kind: "team", date: "2030-01-14", team: "app", author: "a@b", lines: [{ who: "a@b", at: "2030-01-14T01:00Z", what: "Did it.", links: [] }], rules: [] }, { studio: old });
  assert.equal(got.invalid.length, 1); assert.match(got.invalid[0], /older than team digests/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("Needs you is read on the Studio's own local socket when its config names one", async () => {
  const { configOf } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-sock-")), cfg = path.join(dir, "studio-ui.json");
  try {
    fs.writeFileSync(cfg, JSON.stringify({ port: 9440, localSocket: "~/.openrig-studio/second/local.sock" }));
    assert.equal(configOf(cfg, "/home/x").localSocket, "/home/x/.openrig-studio/second/local.sock");
    fs.writeFileSync(cfg, JSON.stringify({ port: 9440 }));
    assert.equal(configOf(cfg, "/home/x").localSocket, undefined, "none named: the default socket, then the port, as before");
    const src = fs.readFileSync(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url), "utf8");
    assert.match(src, /readNeeds\(press, \{ port: cfg\.port, \.\.\.\(cfg\.localSocket \? \{ socket: cfg\.localSocket \} : \{\}\), alone: studioHostsRunning\(\) === 1 \}\)/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a post with Studio's discovery unavailable is still saved as today's team digest, said as unchecked and not on the Press, and doesn't fail", async () => {
  const { execFile } = await import("node:child_process");
  const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-miss-")), cfg = path.join(dir, "studio.json"), draft = path.join(dir, "post.json");
  try {
    fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
    fs.writeFileSync(draft, JSON.stringify({ title: "The launch notes", summary: "Ready to use.", team: "app-team", author: "lead@demo",
      lines: [{ what: "Prepared the launch notes.", links: [] }] }));
    // --studio names a folder with no Studio code in it: the lookup misses, as it does when the running Studio can't be found.
    const nocode = path.join(dir, "nocode"); fs.mkdirSync(nocode);
    const got = await new Promise((resolve) => execFile(process.execPath, [script, "write", "post", draft, "--studio", nocode, "--config", cfg, "--folder", path.join(dir, "editions"), "--tz", "UTC"],
      { env: { ...process.env, OPENRIG_STUDIO_UI_DIR: "", OPENRIG_STUDIO_UI_CONFIG: "", OPENRIG_HOME: path.join(dir, "home") } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    assert.equal(got.code, 0, got.stderr);
    assert.match(got.stdout, /^Written: .+teams[\\/]app-team[\\/].+ \(unchecked\)\. It's a team digest, not a Press post: Studio wasn't found, so the Press wasn't reached\./m, got.stdout);
    assert.match(got.stderr, /doesn't hold Studio's code/); assert.match(got.stderr, /--studio/);
    assert.doesNotMatch(got.stderr + got.stdout, /from before the Press/);
    assert.equal(fs.readdirSync(path.join(dir, "editions", "teams", "app-team")).length > 0, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a manual post that names no team, on a lookup miss, is saved under the id its title gives, and the line says so", async () => {
  const { execFile } = await import("node:child_process");
  const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-miss-")), cfg = path.join(dir, "studio.json"), draft = path.join(dir, "post.json");
  try {
    fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
    // A manual post (no daily): a title and lines, no team.
    fs.writeFileSync(draft, JSON.stringify({ title: "The launch notes", summary: "Ready to use.", author: "lead@demo", lines: [{ what: "Prepared the launch notes.", links: [] }] }));
    const nocode = path.join(dir, "nocode"); fs.mkdirSync(nocode);
    const got = await new Promise((resolve) => execFile(process.execPath, [script, "write", "post", draft, "--studio", nocode, "--config", cfg, "--folder", path.join(dir, "editions"), "--tz", "UTC"],
      { env: { ...process.env, OPENRIG_STUDIO_UI_DIR: "", OPENRIG_STUDIO_UI_CONFIG: "", OPENRIG_HOME: path.join(dir, "home") } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    assert.equal(got.code, 0, got.stderr);
    assert.match(got.stdout, /^Written: .+teams[\\/]the-launch-notes[\\/].+ \(unchecked\)\..*The post names no team, so it's filed as team "the-launch-notes"\./m, got.stdout);
    const home = path.join(dir, "editions", "teams", "the-launch-notes"), files = fs.readdirSync(home);
    assert.equal(files.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, files[0]), "utf8")).team, "the-launch-notes");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("without --folder, a post on a lookup miss is saved where Studio's own folder rule puts it, from the config's roots", async () => {
  const { execFile } = await import("node:child_process");
  const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-miss-")), cfg = path.join(dir, "studio.json"), draft = path.join(dir, "post.json");
  try {
    fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") }));
    fs.writeFileSync(draft, JSON.stringify({ title: "The launch notes", summary: "Ready to use.", team: "app-team", author: "lead@demo", lines: [{ what: "Prepared the launch notes.", links: [] }] }));
    const nocode = path.join(dir, "nocode"); fs.mkdirSync(nocode);
    // The skill's own command: no --folder.
    const got = await new Promise((resolve) => execFile(process.execPath, [script, "write", "post", draft, "--studio", nocode, "--config", cfg, "--tz", "UTC"],
      { env: { ...process.env, OPENRIG_STUDIO_UI_DIR: "", OPENRIG_STUDIO_UI_CONFIG: "", OPENRIG_HOME: path.join(dir, "home") } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    assert.equal(got.code, 0, got.stderr);
    const home = path.join(dir, "project", "briefings", "teams", "app-team");
    assert.match(got.stdout, /^Written: .+ \(unchecked\)\. It's a team digest, not a Press post/m, got.stdout);
    assert.equal(got.stdout.includes(home), true, got.stdout);
    assert.equal(fs.readdirSync(home).length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("without Studio's code, the editions folder follows Studio's own rule, and says what to pass when no config is known", async () => {
  const d = tmp(), cfg = path.join(d, "studio-ui.json");
  fs.writeFileSync(cfg, JSON.stringify({ roots: { work: "/srv/work" } }));
  assert.equal(foldersOf(null, cfg, {}, "/home/demo").editions, "/srv/work/project/briefings");
  assert.match(foldersOf(null, null, {}, "/home/demo").why, /pass --folder, or --studio and --config/);
  // The copy of Studio's rule gives what Studio's own gives.
  const { editionsDirOf } = await import("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs");
  const cfgs = [{ roots: { work: "/w" } }, { roots: { a: "/a", b: "/b" }, home: { editions: { root: "b", path: "team/notes" } } }, { roots: {} }, { roots: { w: "/w" }, home: { editions: { path: "../out" } } }];
  assert.ok(studio?.editionsDir, "Studio's own rule is loaded here");
  for (const c of cfgs) assert.deepEqual(editionsDirOf(c), studio.editionsDir(c), JSON.stringify(c));
});

test("a journal or front page with Studio's discovery unavailable says what was looked for, never that the Studio is from before the Press", async () => {
  const { execFile } = await import("node:child_process");
  const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "digests-miss-")), cfg = path.join(dir, "studio.json"), nocode = path.join(dir, "nocode");
  try {
    fs.writeFileSync(cfg, JSON.stringify({ roots: { work: dir }, dataDir: path.join(dir, "data") })); fs.mkdirSync(nocode);
    // A rig with no network binding, so the front page is this machine's own to write (never the test machine's real network).
    const rig = path.join(dir, "rig");
    fs.writeFileSync(rig, `#!${process.execPath}\nconst a = process.argv.slice(2);\nif (a[0] === "network" && a[1] === "status") { console.log(JSON.stringify({ bindings: [] })); } else { process.exit(1); }\n`, { mode: 0o755 });
    const run = (args) => new Promise((resolve) => execFile(process.execPath, [script, ...args, "--studio", nocode, "--config", cfg, "--folder", path.join(dir, "editions"), "--tz", "UTC"],
      { env: { ...process.env, OPENRIG_STUDIO_UI_DIR: "", OPENRIG_STUDIO_UI_CONFIG: "", OPENRIG_HOME: path.join(dir, "home"), RIG_BIN: rig } }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
    const cases = [["draft", "journal", "app"], ["draft", "front-page"]];
    assert.ok(cases.length > 0);
    for (const args of cases) {
      const got = await run(args);
      assert.equal(got.code, 1, `${args.join(" ")}: ${got.stdout}`);
      assert.match(got.stderr, /doesn't hold Studio's code/, args.join(" ")); assert.match(got.stderr, /--studio/); assert.match(got.stderr, /Nothing was written\./);
      assert.doesNotMatch(got.stderr + got.stdout, /from before the Press/, args.join(" "));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// At the 05:00 reminder every team drafts at once, and a seat read that times out works a minute or two later: the read is tried
// again after short, jittered waits, and only the last failure is given up on.
test("the team's seat read is tried again after a jittered wait, and the last failure still comes through", async () => {
  const waits = [];
  let calls = 0;
  const flaky = () => { calls++; if (calls < 3) throw new Error("rig ps timed out"); return { pod: "crew", seats: ["crew-lead@x"] }; };
  assert.deepEqual(await podSeatsWithRetries(flaky, { delaysMs: [100, 200], sleep: async (ms) => { waits.push(ms); }, random: () => 0.5 }), { pod: "crew", seats: ["crew-lead@x"] });
  assert.deepEqual(waits, [100, 200]);
  const always = () => { throw new Error("rig ps timed out"); };
  calls = 0;
  await assert.rejects(podSeatsWithRetries(() => { calls++; return always(); }, { delaysMs: [1, 1], sleep: async () => {}, random: () => 0 }), /timed out/);
  assert.equal(calls, 3);
  // The jitter keeps each wait within 75-125% of its delay.
  const one = [];
  await podSeatsWithRetries((() => { let n = 0; return () => { if (n++ === 0) throw new Error("x"); return 1; }; })(), { delaysMs: [1000], sleep: async (ms) => { one.push(ms); }, random: () => 0.999 });
  assert.ok(one[0] >= 750 && one[0] <= 1250, String(one[0]));
});

// Node runs a timer longer than 2,147,483,647 ms after 1 ms, so a wait is capped there: a configured huge delay, or one
// jitter pushes over, still waits (the longest a timer can), never retries at once.
test("a retry wait is never longer than Node's longest timer, whatever the delay or its jitter", async () => {
  const waits = [];
  const failing = () => { throw new Error("timed out"); };
  await assert.rejects(podSeatsWithRetries(failing, { delaysMs: [3_000_000_000, 2_000_000_000, 1000], sleep: async (ms) => { waits.push(ms); }, random: () => 1 }));
  assert.deepEqual(waits, [2_147_483_647, 2_147_483_647, 1250]);
});

// The retry waits from the environment: a blank value (or only spaces and commas) is the default backoff, never a single
// zero wait; real values are kept, and anything else dropped.
test("a blank DIGESTS_SEAT_RETRY_DELAYS_MS is the default backoff, not one zero wait", () => {
  for (const blank of [undefined, "", "   ", ",", " , "]) assert.equal(seatRetryDelaysFrom(blank), undefined, JSON.stringify(blank));
  assert.deepEqual(seatRetryDelaysFrom("0,0"), [0, 0]);
  assert.deepEqual(seatRetryDelaysFrom(" 100 , 250 "), [100, 250]);
  assert.deepEqual(seatRetryDelaysFrom("100,soon,-5"), [100]);
});
