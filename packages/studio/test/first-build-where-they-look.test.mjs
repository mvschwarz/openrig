// A new team's first build reads as theirs where they look: Home's Today and Work show no internal rows, a mission reads by its
// own name, and Home's one teaching line names the lead they actually ask. Invented data only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { workBookkeeping } from "../server/places/lib/housekeeping.mjs";
import { todayTpl, TWORDS } from "../web/places/home/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const wait = { qitemId: "qitem-netwait-0123456789abcdef0123", sourceSession: "daemon@kernel", destinationSession: "ada-lead@my-team",
  summary: "Resume network request qitem-20261120090000-0a1b2c3d4e5f6a7b", tags: ["network-request:qitem-20261120090000-0a1b2c3d4e5f6a7b", "network-request-hub:qitem-netout-abc12345", "network-request-body:0f"] };

test("Core's continuation of a seat's own network request is bookkeeping, by its exact marks; a look-alike is work", () => {
  assert.equal(workBookkeeping(wait), "network-wait");
  assert.equal(workBookkeeping({ ...wait, sourceSession: "ada-lead@my-team" }), null, "not from OpenRig: a seat's own row");
  assert.equal(workBookkeeping({ ...wait, qitemId: "qitem-netwait-short" }), null, "not Core's id");
  assert.equal(workBookkeeping({ ...wait, tags: ["network-request:qitem-x"] }), null, "without its hub tag");
  assert.equal(workBookkeeping({ ...wait, qitemId: "qitem-20261225190000-0123456789abcdef", summary: "Resume network request qitem-x" }), null, "the words alone never decide");
});

test("a mission's page names it by its own name, never the scaffold's 'Mission — '", () => {
  const src = fs.readFileSync(new URL("../web/places/work/plan.mjs", import.meta.url), "utf8");
  assert.equal((src.match(/\$\{plainTitle\(m\.title\) \|\| m\.id\}<\/h2>/g) || []).length, 4, "every mission header");
  assert.ok(!src.includes("${m.title ?? m.id}</h2>"));
});

test("an empty Home's workstream line names the lead the person asks: their Advisor on a kernel team, else that lead by name", () => {
  const ctx = { href: () => "#" };
  const base = { name: "Machine 1", talk: "#", apps: [], done: [], needs: 0, foot: "", ctx, streamsNone: true };
  assert.ok(toHtml(todayTpl({ ...base, lead: "advisor-lead@kernel", streamsWho: "Advisor" })).includes("Ask your Advisor to start one."));
  // A general lead with the kernel's Advisor running: Home's Ask goes to the Advisor, so the line names the Advisor, not the lead.
  assert.ok(toHtml(todayTpl({ ...base, lead: "ada-lead@my-team", askTo: "advisor-lead@kernel", streamsWho: "Advisor" })).includes("Ask your Advisor to start one."));
  const general = toHtml(todayTpl({ ...base, lead: "ada-lead@my-team", streamsWho: "ada-lead" }));
  assert.ok(general.includes("Ask ada-lead to start one."), general.slice(0, 300));
  assert.ok(!general.includes("your Advisor"), "a general team has no Advisor");
  assert.equal(TWORDS.streamsTeach("ada-lead"), "A workstream gathers the posts about one line of work into a daily journal. Ask ada-lead to start one.");
});

test("an earlier session from before Claude was signed in folds whole behind one line; one where the agent answered folds as the thread does", async () => {
  const { earlierView, EARLIER_WORDS } = await import("../web/places/agents/index.mjs");
  const banner = { from: "agent", text: "Not logged in · Please run /login", at: "2026-12-25T18:41:00Z" };
  const identity = { from: "other", sender: "OpenRig", handoff: false, text: "OpenRig-generated identity context (not a project task):", at: "2026-12-25T18:41:00Z" };
  const handoff = { from: "other", sender: "OpenRig", handoff: true, text: "OpenRig: your standing instructions for the network OpenRig network (net1)", at: "2026-12-25T18:43:00Z" };
  assert.equal(earlierView([identity, banner, handoff, banner], "claude-code").preSignin, true);
  assert.equal(EARLIER_WORDS.beforeSignin("claude-code"), "Before Claude was signed in");
  const answered = earlierView([identity, { from: "me", text: "Build my site" }, { from: "agent", text: "On it." }], "claude-code");
  assert.equal(answered.preSignin, false, "a real answer: shown as the thread shows it");
  assert.ok(answered.entries.some((e) => e.m?.text === "Build my site") && answered.entries.some((e) => e.m?.text === "On it."), "the person's words and the answer stay");
  assert.equal(earlierView([{ from: "me", text: "hi" }], "claude-code").preSignin, false, "no agent turn: nothing to fold whole");
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("${earlierTpl(got)}") && !src.includes("${got.map(row)}"), "the earlier session goes through the fold");
});

// Only a session read whole is called one from before the agent was signed in: a banner-only latest page may sit on older answers.
test("an earlier session folds whole as before sign-in only once every page of it is read", async () => {
  const { earlierView, beforeSigninWhole } = await import("../web/places/agents/index.mjs");
  const banner = { from: "agent", text: "Not logged in · Please run /login", at: "2026-12-25T18:41:00Z" };
  const page = [banner, { from: "other", sender: "OpenRig", handoff: true, text: "OpenRig: your standing instructions", at: "2026-12-25T18:43:00Z" }, banner];
  const latest = earlierView(page, "claude-code");
  assert.equal(latest.preSignin, true, "the page read so far is all banners");
  assert.equal(beforeSigninWhole(latest, 4200), false, "older pages unread: shown as the thread shows them, with Show earlier messages");
  assert.ok(latest.entries.length > 0, "its messages are there to read");
  assert.equal(beforeSigninWhole(latest, undefined), true, "every page read and all banners: one line");
  // The older page read in: a real answer, so the session is shown as it is.
  const whole = earlierView([{ from: "me", text: "Build my site" }, { from: "agent", text: "On it." }, ...page], "claude-code");
  assert.equal(beforeSigninWhole(whole, undefined), false);
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('return beforeSigninWhole(v, olderFrom) ? quiet(EARLIER_WORDS.beforeSignin(a.app), list, "before-signin")'), "the earlier session asks with its own cursor");
});

test("the kernel's own members read by their names in a conversation (From Operator), never as OpenRig; daemon@kernel stays OpenRig", async () => {
  const { deliveredBlocks } = await import("../server/host.mjs");
  const env = (from, body) => `[from ${from}]\nFrom: ${from}\nTo: ada-lead@my-team\n---\n${body}\n---\n↩ Reply: rig send ${from} "..."`;
  const block = (bs) => bs.find((b) => !b.person);
  const op = block(deliveredBlocks(env("operator-agent@kernel", "Queue handoff: qitem-20261120090000-aaaaaaaaaaaaaaaa - check your queue. Summary: Builder team is up")));
  assert.equal(op.sender, "Operator"); assert.equal(op.address, "operator-agent@kernel");
  const core = block(deliveredBlocks(env("daemon@kernel", "Queue handoff: qitem-20261120090000-bbbbbbbbbbbbbbbb - check your queue. Summary: OpenRig: your standing instructions")));
  assert.equal(core.sender, "OpenRig", "OpenRig itself");
  const unknown = block(deliveredBlocks(env("helper-x@kernel", "A note from an unnamed kernel seat")));
  assert.equal(unknown.sender, "OpenRig", "a kernel seat Studio has no name for stays OpenRig's");
  const wake = block(deliveredBlocks(env("operator-agent@kernel", "Wake timer fired for parked qitem qitem-20261120090000-cccccccccccccccc. Resume the recorded continuation and update the row.")));
  assert.equal(wake.sender, "OpenRig", "a Core wake a kernel member caused is still OpenRig's own and names no one");
  // One blocker releasing several parked rows: Core groups them into one wake (queue-repository), still OpenRig's own.
  const grouped = block(deliveredBlocks(env("operator-agent@kernel", "Blocker qitem-20261120090000-dddddddddddddddd resolved; 2 parked qitems are pending:\n- qitem-20261120090000-eeeeeeeeeeeeeeee\n- qitem-20261120090000-ffffffffffffffff\nResume each row's recorded continuation and update the row.")));
  assert.equal(grouped.sender, "OpenRig", "a grouped Core wake is OpenRig's too");
  assert.equal(grouped.event, true, "and one quiet event line, as the one-row wake is, never a bubble with raw row ids");
  assert.equal(grouped.summary, "OpenRig let it know something it was waiting on is done.");
  const added = block(deliveredBlocks(env("operator-agent@kernel", "Blocker qitem-20261120090000-dddddddddddddddd resolved; 2 parked qitems are pending:\n- qitem-20261120090000-eeeeeeeeeeeeeeee\n- qitem-20261120090000-ffffffffffffffff\nResume each row's recorded continuation and update the row.\nAlso, the seat's own words.")));
  assert.equal(added.sender, "Operator", "words after Core's grouped wake are the seat's");
});
