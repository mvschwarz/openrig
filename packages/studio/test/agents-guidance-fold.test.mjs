// Staff guidance updates sent from an OpenRig seat ("From ops-agent · OpenRig: your <name> skill has just
// changed. …") fold in the owner's conversation into one closed line naming that seat. Never "from OpenRig": the shown sender is always the
// seat's own, so no seat can pass its words off as OpenRig's.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isGuidanceNotice, guidanceWords, isOpenRigNotice, isOpenRigGuidance, foldEntries, skillOf, threadFlow } from "../web/places/agents/index.mjs";

const WEB = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
const CHANGED = "OpenRig: your hosted-team-notes skill has just changed. What you read of it before is out of date: read all of it again.";
const from = (sender, text = CHANGED, x = {}) => ({ from: "other", sender, handoff: false, text, at: "2026-12-05T07:00:00Z", ...x });

test("a seat's skill-changed notice is a guidance update; OpenRig's own stays its notice; nothing else folds", () => {
  assert.equal(isGuidanceNotice(from("ops-agent")), true);
  assert.equal(isOpenRigNotice(from("ops-agent")), false, "never counted as OpenRig's own");
  assert.equal(isGuidanceNotice(from("OpenRig")), false, "OpenRig's own notice keeps its own fold");
  assert.equal(isOpenRigNotice(from("OpenRig")), true);
  assert.equal(isGuidanceNotice(from("ops-agent", "Please restart the build when you can.")), false, "a seat's ordinary message");
  assert.equal(isGuidanceNotice(from("ops-agent", `Before you start: ${CHANGED}`)), false, "only the notice's own first line");
  assert.equal(isGuidanceNotice(from("ops-agent", CHANGED, { handoff: true })), false, "a handoff is work, not a notice");
  assert.equal(isGuidanceNotice({ from: "me", text: CHANGED }), false);
  assert.equal(isGuidanceNotice(from("", CHANGED)), false, "no sender: not folded");
});

test("the line names the seat and the agent, quietly: never a count (a team's housekeeping, not news for the person)", () => {
  assert.equal(guidanceWords("ops-agent", "workshop-lead"), "ops-agent updated workshop-lead's guidance");
  assert.ok(WEB.includes('<div class="msg other event" data-guidance=${e.guidance.length}'), "muted like an OpenRig event");
  assert.ok(WEB.includes('<details class="orig"><summary class="sub">${e.instructions ? instructionsWords(a.name) : guidanceWords(e.by, a.name)}'), "still opens: the lead's replies stay readable");
});

test("the conversation folds a run from ONE seat, closed, and dates it by its newest", () => {
  const two = foldEntries([from("ops-agent"), from("ops-agent", CHANGED, { at: "2026-12-05T07:05:00Z" }), from("builder4")], ["a", "b", "c"]);
  assert.deepEqual(two.map((e) => [e.key, e.by, e.guidance.length]), [["guidance:a", "ops-agent", 2], ["guidance:c", "builder4", 1]], "another seat starts its own line");
    const flow = threadFlow([{ key: "g", guidance: [from("ops-agent"), from("ops-agent", CHANGED, { at: "2026-12-05T07:05:00Z" })] }], [], new Date("2026-12-05T08:00:00Z"));
  assert.equal(flow.at(-1).key, "g");
  assert.ok(flow.some((e) => e.day), "dated: the day separator comes from the run's time");
});

// OpenRig's own guidance notices read "OpenRig updated <agent>'s guidance",
// new or changed, and the lead's FIRST turn straight after them folds into the same line; its later work never does.
const NEW = "OpenRig: a skill, hosted-team-changes, is now installed for you. Read /home/x/SKILL.md now, on its own, in one read; your skill list won't show it until a new session. This needs no reply, and don't mention it to the person.";
const said = (text, at = "2026-12-07T23:17:10Z") => ({ from: "agent", text, at });
const person = (text) => ({ from: "me", by: "you", text, at: "2026-12-07T23:19:18Z" });

test("OpenRig's own new and changed skill notices are its guidance; its other notices aren't", () => {
  assert.equal(isOpenRigGuidance(from("OpenRig", NEW)), true);
  assert.equal(isOpenRigGuidance(from("OpenRig")), true);
  assert.equal(isOpenRigGuidance(from("OpenRig", "OpenRig post-compaction turn boundary. Please acknowledge.")), false);
  assert.equal(isOpenRigGuidance(from("ops-agent", NEW)), false, "a seat can't send as OpenRig's guidance");
  assert.equal(isOpenRigGuidance(from("OpenRig", `Note: ${NEW}`)), false, "only the first line");
});

test("the lead's turns that answer the notices fold with them; progress, a question or a long uptake for the person stays", () => {
  // The sequence after OpenRig installed hosted-team-changes on the running lead.
  const msgs = [from("OpenRig", NEW), from("OpenRig"),
    said("The new hosted-team-changes skill it points to isn't installed here, so I couldn't load it."),
    said("I've loaded hosted-team-changes. The skill list hadn't picked it up, so I read it straight from the skill folder."),
    said("Order log and Bread stock are finished; the texts are finished. The Copy-ready button isn't started, waiting for your go-ahead."),
    said("When I paused the bread work earlier, I left the unfinished version in the app's source folder; a reinstall could have shipped it. From now on, a paused job's unfinished work goes in its own held/ folder."),
    person("We'd like a weekly report.")];
  const e = foldEntries(msgs, ["n1", "n2", "r1", "r2", "r3", "r4", "p1"]);
  assert.deepEqual(e.map((x) => x.key), ["guidance:n1", "r3", "r4", "p1"]);
  assert.equal(e[0].by, "OpenRig"); assert.equal(e[0].guidance.length, 2); assert.deepEqual(e[0].replies, [msgs[2], msgs[3]]);
  assert.equal(e[0].guidance.length, 2); assert.equal(guidanceWords(e[0].by, "workshop-lead"), "OpenRig updated workshop-lead's guidance");
  assert.equal(e[1].m, msgs[4], "progress meant for the person shows");
  assert.equal(e[2].m, msgs[5], "useful uptake for the person shows");
});

test("a first turn that's progress, a question, or long uptake naming the skill is never folded", () => {
  const progress = foldEntries([from("OpenRig", NEW), said("The weekly report is done: [Weekly report](/apps/shop).")], ["n", "s"]);
  assert.deepEqual(progress.map((x) => x.key), ["guidance:n", "s"]); assert.equal(progress[0].replies, undefined);
  const question = foldEntries([from("OpenRig", NEW), said("Should the customer list include bikes sold, or only repairs?")], ["n", "s"]);
  assert.deepEqual(question.map((x) => x.key), ["guidance:n", "s"]);
  const long = said(`Loaded hosted-team-changes. ${"Here is where every job stands for you: the repair log is finished and live; ".repeat(6)}`);
  assert.ok(long.text.length > 400);
  assert.deepEqual(foldEntries([from("OpenRig", NEW), long], ["n", "s"]).map((x) => x.key), ["guidance:n", "s"], "long: it carries content for the person");
});

test("a short turn naming the skill still shows when it's a result with a link or a question to the person", () => {
  const DIGESTS = "OpenRig: your digests skill has just changed.\nWhat you read of it before is out of date. This needs no reply, and don't mention it to the person.";
  const DECISIONS = "OpenRig: a skill, decisions, is now installed for you. Read /x/SKILL.md now, on its own, in one read.";
  const result = foldEntries([person("Write today's front page please"), from("OpenRig", DIGESTS), said("Done: today's front page is up, written with the digests skill: [Front page](/home/2026-12-08/front-page).")], ["p", "n", "s"]);
  assert.deepEqual(result.map((x) => x.key), ["p", "guidance:n", "s"], "a result with its link shows");
  const ask = foldEntries([from("OpenRig", DECISIONS), said("Before I record decisions for the booking app, which deposit rule do you want?")], ["n", "s"]);
  assert.deepEqual(ask.map((x) => x.key), ["guidance:n", "s"], "a question shows");
  for (const text of ["It's live at https://shop.example/report, made with the decisions skill.", "Saved it in /files/work/report.md (decisions skill loaded)."])
    assert.deepEqual(foldEntries([from("OpenRig", DECISIONS), said(text)], ["n", "s"]).map((x) => x.key), ["guidance:n", "s"], text);
  const prose = foldEntries([from("OpenRig", DECISIONS), said("Noted. I'll keep the owner's decisions-log tidy.")], ["n", "s"]);
  assert.deepEqual(prose.map((x) => x.key), ["guidance:n", "s"], "a word that only contains the name doesn't name the skill");
  const ack = foldEntries([from("OpenRig", DECISIONS), said("Loaded the decisions skill.")], ["n", "s"]);
  assert.deepEqual(ack.map((x) => [x.key, x.replies?.length]), [["guidance:n", 1]], "a plain acknowledgement still folds");
});

test("no reply folds when the person or another notice comes first, and a seat's run folds its answers the same way", () => {
  const a = foldEntries([from("OpenRig", NEW), person("Hi"), said("Loaded hosted-team-changes.")], ["n", "p", "s"]);
  assert.deepEqual(a.map((x) => x.key), ["guidance:n", "p", "s"]); assert.equal(a[0].replies, undefined);
  const b = foldEntries([from("OpenRig", NEW), from("OpenRig", "OpenRig post-compaction turn boundary. Please acknowledge."), said("Loaded hosted-team-changes.")], ["n", "c", "s"]);
  assert.deepEqual(b.map((x) => x.key), ["guidance:n", "notices:c", "s"], "after another notice, it isn't the guidance's answer");
  const c = foldEntries([from("ops-agent"), said("Re-read hosted-team-notes; following the new version.")], ["g", "s"]);
  assert.deepEqual(c.map((x) => [x.key, x.by, x.replies?.length]), [["guidance:g", "ops-agent", 1]]);
  assert.equal(skillOf(from("OpenRig", NEW)), "hosted-team-changes"); assert.equal(skillOf(from("ops-agent")), "hosted-team-notes");
});

test("the fold shows the notices and the answers as they came, the answers as the lead's own rows, dated by the last answer", () => {
  assert.ok(WEB.includes('${(e.order ?? [...e.guidance, ...(e.replies ?? [])]).map((n) => (e.guidance.includes(n) ? html`<div class="bub" data-mid=${typeof n.id === "string" ? n.id : nothing}>${body(n)}</div>` : row(n)))}</details></div>'));
  assert.ok(WEB.includes("e.replies?.at(-1)?.at ?? e.guidance?.at(-1)?.at"));
  const f = threadFlow(foldEntries([from("OpenRig", NEW, { at: "2026-12-07T23:17:00Z" }), said("Loaded hosted-team-changes.", "2026-12-08T00:01:00Z")], ["n", "s"]), [], new Date("2026-12-08T08:00:00Z"));
  assert.equal(f.filter((x) => x.day).length, 1, "dated once, by the answer's day");
});

// After an upgrade, the daemon tells the kernel operator to re-read its guidance in a fixed first line. It folds
// with OpenRig's guidance notices; the operator's answer is for the person (the Press statement, a pointer to Needs you) and shows.
const REREAD = "OpenRig: your guidance has just changed. Re-read /opt/openrig/kernel/operator/role.md and follow it from now on; your earlier choices with the person still stand.";
test("the operator's re-read notice after an upgrade is OpenRig's guidance and folds; the operator's Press statement after it shows", () => {
  assert.equal(isOpenRigGuidance(from("OpenRig", REREAD)), true);
  assert.equal(isOpenRigGuidance(from("tester1", REREAD)), false, "a seat can't send as OpenRig's guidance");
  assert.equal(isOpenRigGuidance(from("OpenRig", `Note: ${REREAD}`)), false, "only the first line");
  const statement = said("Your team writes the Press. Each evening at 10 PM, dev-build posts what the team did that day. Each morning at 6:30 AM, a front page sums up the last 24 hours.");
  const e = foldEntries([from("OpenRig", REREAD), statement], ["n", "s"]);
  assert.equal(e.length, 2, "the notice folds; the statement stays its own row");
  assert.ok(e[0].guidance?.length === 1 && !(e[0].replies ?? []).length, "the statement is not folded as an answer");
});

// Core delivers the re-read notice through the queue's own wake: it lands as a hand-off from OpenRig whose Summary is
// the notice's first line. It folds the same way; any other OpenRig hand-off stays the agent's input.
test("the re-read notice as a queue hand-off from OpenRig folds; another OpenRig hand-off doesn't", () => {
  const hand = (text) => ({ from: "other", sender: "OpenRig", handoff: true, text, at: "2026-12-08T10:00:00Z" });
  assert.equal(isOpenRigGuidance(hand("OpenRig: your guidance has just changed.")), true);
  assert.equal(isOpenRigGuidance(hand("Put the checked Print repair into the existing local preview")), false);
  assert.equal(isOpenRigGuidance({ ...hand("OpenRig: your guidance has just changed."), sender: "operator" }), false, "only from OpenRig");
  const e = foldEntries([hand("OpenRig: your guidance has just changed."), said("Your team writes the Press. Each evening at 10 PM, dev-build posts what the team did that day.")], ["n", "s"]);
  assert.equal(e.length, 2); assert.ok(e[0].guidance?.length === 1, "folded"); assert.equal(e[1].m?.text?.startsWith("Your team writes the Press"), true, "the statement shows");
});

test("end to end: the queue's wake envelope from daemon@kernel parses to an OpenRig hand-off whose text is the notice, and folds", async () => {
  const { deliveredBlocks } = await import("../server/host.mjs");
  const pane = "From: daemon@kernel\nTo: operator-agent@kernel\nSent: 12-08 10:20Z · gen 1a2b3c4d\n---\nQueue handoff: qitem-20261208102000-abcdef12 - check your queue. Summary: OpenRig: your guidance has just changed.\n---\n↩ Reply: rig send daemon@kernel \"...\"";
  const [b] = /** @type {any[]} */ (deliveredBlocks(pane));
  assert.deepEqual([b.sender, b.handoff, b.summary], ["OpenRig", true, "OpenRig: your guidance has just changed."]);
  assert.equal(isOpenRigGuidance({ from: "other", sender: b.sender, handoff: b.handoff, text: b.summary, at: "2026-12-08T10:20:00Z" }), true);
});

test("the exact envelope Core types into the operator parses as OpenRig's hand-off and folds", async () => {
  const { deliveredBlocks } = await import("../server/host.mjs");
  const landed = "From: daemon@kernel\nTo: operator-agent@kernel\nSent: 12-08 10:18Z\n---\nQueue handoff: qitem-20261208101847-0000beef - check your queue. Summary: OpenRig: your guidance has just changed.\n---\n↩ Sent by OpenRig itself, not by a seat. Act on the row it names.";
  const [b] = /** @type {any[]} */ (deliveredBlocks(landed));
  assert.deepEqual([b.sender, b.handoff, b.summary], ["OpenRig", true, "OpenRig: your guidance has just changed."]);
  assert.equal(isOpenRigGuidance({ from: "other", sender: b.sender, handoff: b.handoff, text: b.summary, at: "2026-12-08T10:18:00Z" }), true);
});

// Before acting, the operator told the person "I'll inspect the guidance-change row …"; another run: "I read
// the updated operator guidance and closed the queue item." Those turns about the notice fold with it; what changed for the person shows.
test("after the re-read notice, the operator's own talk about it folds; the Press line and a question still show", () => {
  const hand = { from: "other", sender: "OpenRig", handoff: true, text: "OpenRig: your guidance has just changed.", at: "2026-12-08T10:46:00Z" };
  const before = said("I'll inspect the guidance-change row, then read the exact file and follow the updated instructions.");
  const after = said("I read the updated operator guidance and closed the queue item. I'll follow the updated guidance and honor your earlier choices.");
  const press = said("OpenRig was updated. One change for you: your team now writes the Press. Each evening at 10 PM, dev-build posts what the team did that day.");
  const e = foldEntries([hand, before, after, press], ["n", "a", "b", "p"]);
  assert.equal(e.length, 2, "the notice and both turns about it fold into one line; the Press line is its own row");
  assert.equal(e[0].replies?.length, 2); assert.equal(e[1].m, press);
  const q = said("Your guidance changed: do you still want the morning front page?");
  assert.equal(foldEntries([hand, q], ["n", "q"]).length, 2, "a question about it is for the person");
  // Owner-facing results right after the notice show, never fold.
  for (const line of ["I have updated the guidance for the team: the Press starts tonight at 10 PM.", "Done: I finished the item you asked about and posted the result in Files.", "Following your guidance, I will start the build."])
    assert.equal(foldEntries([hand, said(line)], ["n", "r"]).length, 2, line);
  const plain = said("Updated the roadmap row in the plan.");
  assert.equal(foldEntries([{ ...hand, text: "OpenRig: your hosted-team-notes skill has just changed." , handoff: false }, plain], ["n", "x"]).length, 2, "a skill notice keeps its own rule");
});

// Studio moved off a taken saved address (Core's noticeStudioMoved). OpenRig hands the operator the same envelope, Summary
// "OpenRig: Studio has moved.", and tells it to TELL the person the new address once. The hand-off folds (and the operator's
// short talk about it) as "1 notice from OpenRig"; the operator's line to the person shows.
test("Studio has moved: OpenRig's hand-off folds as a notice, the operator's talk about it folds, its line to the person shows", async () => {
  const { deliveredBlocks } = await import("../server/host.mjs");
  const landed = "From: daemon@kernel\nTo: operator-agent@kernel\nSent: 12-08 15:02Z\n---\nQueue handoff: qitem-20261208150201-1a2b3c4d - check your queue. Summary: OpenRig: Studio has moved.\n---\n↩ Sent by OpenRig itself, not by a seat. Act on the row it names.";
  const [b] = /** @type {any[]} */ (deliveredBlocks(landed));
  assert.deepEqual([b.sender, b.handoff, b.summary], ["OpenRig", true, "OpenRig: Studio has moved."]);
  const hand = { from: "other", sender: b.sender, handoff: b.handoff, text: b.summary, at: "2026-12-08T15:02:00Z" };
  assert.equal(isOpenRigNotice(hand), true, "a notice from OpenRig");
  assert.equal(isOpenRigGuidance(hand), false, "not a guidance update: it never reads 'updated … guidance'");
  const said = (text) => ({ from: "agent", text, at: "2026-12-08T15:02:30Z" });
  const talk = said("Noted the notice; I'll pass it on and close the queue item.");
  const tell = said("Studio has moved to http://127.0.0.1:24871: its old address was taken by something else on this computer. Use the new address from now on.");
  const e = foldEntries([hand, talk, tell], ["n", "t", "p"]);
  assert.equal(e.length, 2, "the hand-off and the operator's talk fold; the line to the person is its own row");
  assert.deepEqual([e[0].run?.length, e[0].replies?.length, e[1].m], [1, 1, tell]);
  assert.equal(foldEntries([hand, tell], ["n", "p"])[1].m, tell, "straight after the hand-off, the person's line still shows");
  // A paraphrase that gives the new address, without http://, is still the person's news and shows.
  for (const line of ["Heads up: Studio has moved to 127.0.0.1:9451 - this notice says its old address was taken. Use that from now on.",
    "Studio is now at 127.0.0.1:9451 (the hand-off says the old port was taken by something else).", "The notice says Studio moved; open localhost:9451."]) {
    const f = foldEntries([hand, said(line)], ["n", "p"]);
    assert.deepEqual([f.length, f[0].replies, f[1].m?.text], [2, undefined, line], line);
  }
  assert.equal(foldEntries([hand, said("I'll read the queue item first.")], ["n", "t"]).length, 1, "talk about the row still folds");
  // Only OpenRig's own: the same words from a seat, or as a line inside another message, are that sender's.
  assert.equal(isOpenRigNotice({ ...hand, sender: "ops-agent" }), false);
  assert.equal(isOpenRigNotice({ ...hand, text: `FYI: ${hand.text}` }), false);
  // The Conversation draws it as "1 notice from OpenRig" with the talk inside.
  assert.match(WEB, /e\.run \? fold\(e\.run, e\.replies\)/);
});

// A lead that gets several skill notices in a row after the person's first task may answer each one in the person's conversation, re-asking
// the question it had already asked. The answers below are of that kind: those that only re-ask and say the skill changes nothing fold into one
// line; an answer that adds anything else (an offer, a reason) shows, and so does a new question or news.
const SKILL = (n) => `OpenRig: your ${n} skill has just changed.\nWhat you read of it before is out of date. This needs no reply, and don't mention it to the person.`;
const PLAN = "Here's a one-paragraph plan for your bike shop's landing page: a hero photo, three short sections and a practical footer. To tailor it, I'd need to know whether the main goal is repair bookings, online sales, or walk-in visits. That would change which button comes first, so tell me and I'll adjust the plan.";
const ANSWERS = [
  ["hosted-decisions", "I've read the new decisions skill. It doesn't change anything for the landing page plan, which didn't need a decision from you.\n\nMy last message already has the plan. I only need one thing from you to sharpen it: is the page's main goal repair bookings, online sales, or walk-in visits?"],
  ["hosted-digests", "I've read the digests skill. It covers the daily Press post, and nothing in it applies to your request. The landing page plan is already in my earlier reply, and I'm still waiting on one answer from you. Is the page's main goal repair bookings, online sales, or walk-in visits?"],
  ["hosted-hand-over", "I've read the hand-over skill. It covers building and delivering apps, previews, Briefings and file links. Your request was only a written plan, so none of it applies, and I haven't built or saved anything.\n\nThe plan is in my first reply. One answer from you would sharpen it: is the page's main goal repair bookings, online sales, or walk-in visits?"],
  ["hosted-team-changes", "I've read the changes-and-holds skill. It covers several jobs at once, changed requirements, and holds. You haven't changed or held anything, so I took no action.\n\nThe landing page plan stays as written in my first reply. I'd still like to know whether its main goal is repair bookings, online sales, or walk-in visits. Your answer decides which button comes first."],
];
test("a lead's answers to skill notices: those that only re-ask and say nothing changed fold into one line, in order; one that adds a reason shows", () => {
  const msgs = [person("Can you write a one-paragraph plan for a landing page for my bike shop?"), said(PLAN)];
  for (const [n, a] of ANSWERS) msgs.push(from("OpenRig", SKILL(n)), said(a));
  msgs.push(person("Repair bookings."));
  const e = foldEntries(msgs, msgs.map((_, k) => `k${k}`));
  assert.deepEqual(e.map((x) => x.key), ["k0", "k1", "guidance:k2", "k9", "k10"], "four notices and three answers: one line; the fourth answer adds a reason, so it shows");
  assert.equal(e[2].guidance.length, 4); assert.equal(e[2].replies.length, 3);
  assert.deepEqual(e[2].order, msgs.slice(2, 9), "opened, in the order they came");
  assert.equal(e[2].guidance.length, 4); assert.equal(guidanceWords(e[2].by, "workshop-lead"), "OpenRig updated workshop-lead's guidance");
  assert.equal(e[3].m, msgs[9]);
});

test("never folded: a new question or news after 'I've read the … skill', even in words the lead used before", () => {
  const earlier = said("I'll build the class page and deploy it once the bookings form works.");
  for (const text of ["I've read the digests skill. Should I deploy the class page now, before the bookings form works?",
    "I've read the digests skill. The deploy failed: the database password expired and you need to rotate it today.",
    "I've read the digests skill. It doesn't change anything. Should I also add a gallery page?",
    "I've read the digests skill. Nothing in it applies. The class page is live for 3 days only."]) {
    const e = foldEntries([earlier, from("ops-agent", SKILL("digests")), said(text)], ["p", "n", "s"]);
    assert.deepEqual(e.map((x) => x.key), ["p", "guidance:n", "s"], text);
  }
  // With an open question asked before: a different question in some of its words is new; news beside a repeat still shows.
  const asked = said("Should the page lead with repair bookings or online sales?");
  for (const text of ["I've read the digests skill. It doesn't change anything. Should the page show online prices for repair bookings?",
    "I've read the digests skill. It doesn't change anything, but the bookings form failed. Should the page lead with repair bookings or online sales?"]) {
    const e = foldEntries([asked, from("OpenRig", SKILL("hosted-digests")), said(text)], ["p", "n", "s"]);
    assert.deepEqual(e.map((x) => x.key), ["p", "guidance:n", "s"], text);
  }
  const same = foldEntries([asked, from("OpenRig", SKILL("hosted-digests")), said("I've read the digests skill. It doesn't change anything. Should the page lead with repair bookings or online sales?")], ["p", "n", "s"]);
  assert.deepEqual(same.map((x) => [x.key, x.replies?.length]), [["p", undefined], ["guidance:n", 1]], "the same question again: folded");
  // An ask without a "?" is still an ask: the plain answer path doesn't fold it either.
  const ask = foldEntries([from("OpenRig", SKILL("digests")), said("Loaded digests. I'd like to know whether the Press should skip weekends.")], ["n", "s"]);
  assert.deepEqual(ask.map((x) => x.key), ["guidance:n", "s"]);
  // A run that stops being answered ends the line there; the next notice starts its own.
  const q = "Is the page's main goal repair bookings, online sales, or walk-in visits?";
  const broke = foldEntries([said(PLAN), from("OpenRig", SKILL("hosted-decisions")), said(`I've read the decisions skill. It doesn't change anything. ${q}`), said("Also, I started a draft page."), from("OpenRig", SKILL("hosted-digests"))], ["p", "n1", "s1", "s2", "n2"]);
  assert.deepEqual(broke.map((x) => x.key), ["p", "guidance:n1", "s2", "guidance:n2"]);
});
