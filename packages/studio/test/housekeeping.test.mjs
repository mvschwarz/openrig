// OpenRig's own housekeeping rows by Core's own markers only:
// every marker agreeing, never a tag, a title prefix or a daemon@ source alone.
import test from "node:test"; import assert from "node:assert/strict";
import { isOpenRigHousekeeping } from "../server/places/lib/housekeeping.mjs";
import { systemRow, toItem } from "../server/places/lib/items.mjs";
import { STUCK_WORK, isStuckWorkCheck, stuckWorkWords } from "../web/places/agents/index.mjs";

const ID = "qitem-20261124230000-0123456789abcdef";
// Core's rows, as queue-stuck-sweep.ts, queue-wake-ladder.ts and queue-recovery.ts write them.
const sweep = { qitemId: "qitem-20261124231000-0123456789abcdef", sourceSession: "owner@nwx", tags: ["stuck-sweep-finding", `stuck-sweep:unclaimed-obligation:${ID}`, "project:northwind"],
  summary: `Checked on ${ID}: nobody has picked it up in 40 minutes` };
const backlog = { qitemId: "qitem-20261124231100-0123456789abcdef", sourceSession: "daemon@kernel", tags: ["stuck-sweep-finding", "stuck-sweep:unclaimed-backlog:workshop-review@nwx"],
  summary: "Stuck sweep: unclaimed-backlog on workshop-review@nwx (3 rows)" };
const wake = { qitemId: "qitem-20261124231200-0123456789abcdef", sourceSession: "daemon@kernel", tags: ["wake-escalation", "wake-escalation:workshop-review@nwx", `recovery:${ID}`],
  summary: "Wake escalation: 1 baton(s) stuck — no answer at its prompt" };
const recovery = { qitemId: "qitem-recovery-0f3a9b2c41d5e6f7", sourceSession: "daemon@kernel", summary: "Recover the stuck baton" };

test("Core's stuck sweep, wake escalation and recovery rows are OpenRig's; each needs all its markers", () => {
  for (const r of [sweep, backlog, wake, recovery]) assert.equal(isOpenRigHousekeeping(r), true, r.summary);
  for (const r of [sweep, backlog, wake]) assert.equal(toItem(r), null, "no list shows them: " + r.summary);
  // A lone marker isn't enough (a person's 'Watchdog camera', a tag someone typed, a title someone wrote).
  for (const r of [{ ...wake, tags: ["wake-escalation"] }, { ...wake, summary: "Wake the reviewer up" }, { qitemId: "q3", tags: ["watchdog"], summary: "Watchdog camera: order a spare" },
    { qitemId: "q5", summary: "Stuck sweep: unclaimed-backlog on workshop-review@nwx" }, { qitemId: "qitem-recovery-notours" }]) {
    assert.equal(isOpenRigHousekeeping(r), false, JSON.stringify(r)); assert.equal(systemRow(r), false, JSON.stringify(r)); }
  for (const r of [{ qitemId: "q7", summary: "Fix the stuck sweep page", sourceSession: "owner@nwx", tags: ["project:northwind"] }, null, {}])
    assert.equal(isOpenRigHousekeeping(r), false, JSON.stringify(r));
});

test("a network request (Core's connector files it as daemon@kernel) is the person's work, not housekeeping", () => {
  const net = { qitemId: "qitem-net-00000000000000000002", sourceSession: "daemon@kernel", destinationSession: "workshop-lead@nwx", state: "pending", summary: "From a-lead@team@host-1a2b3c4d via network hub: Status?" };
  assert.equal(isOpenRigHousekeeping(net), false);
  assert.ok(toItem(net));
});

test("the Conversation folds Core's exact titles, and only handoffs", () => {
  const h = (text) => isStuckWorkCheck({ from: "other", sender: "OpenRig", handoff: true, text });
  for (const t of ["Stuck sweep: unclaimed-backlog on workshop-review@bakery (3 rows)", `Checked on ${ID}: nobody has picked it up in 40 minutes`,
    "Checked on workshop-review@nwx's work: 3 items nobody has picked up", "Checked on dev-qa@lab's work, for its delegation parent dev-orch@lab: 2 items nobody has picked up",
    `Custody not checked: no successor of ${ID} in this store (12 min)`, `Custody not checked on host station-a for ${ID} (12 min)`, "Wake escalation: 1 baton(s) stuck — no answer",
    "Waiting on the person: builder4@team-rig is at a permission prompt; no input was sent"])
    assert.equal(h(t), true, t);
  for (const t of ["Watchdog camera: order a spare", "Checked on the printer: it's fine", "Stuck sweep page is broken", "Wake escalation policy: please review"])
    assert.equal(h(t), false, t);
  assert.equal(STUCK_WORK.flags, "", "case matters: Core's titles are exact");
  assert.equal(isStuckWorkCheck({ from: "other", sender: "OpenRig", handoff: false, text: "Wake escalation: 1 baton(s) stuck" }), false, "a plain message isn't folded");
  assert.equal(isStuckWorkCheck({ from: "me", text: "Stuck sweep: unclaimed-backlog on x@y" }), false, "the person's own words never fold");
  // "Waiting on the person: " is ordinary wording: from a teammate it's their note, shown; only OpenRig's own (daemon@kernel) folds.
  assert.equal(isStuckWorkCheck({ from: "other", sender: "dev-build", handoff: true, text: "Waiting on the person: Nadia to confirm the price" }), false, "a teammate's note stays");
  assert.equal(isStuckWorkCheck({ from: "other", handoff: true, text: "Waiting on the person: builder4@team-rig is at a permission prompt" }), false, "no sender: not OpenRig's");
  assert.equal(isStuckWorkCheck({ from: "other", sender: "workshop-review", handoff: true, text: "Stuck sweep: unclaimed-backlog on workshop-review@bakery (3 rows)" }), true, "the older titles fold from any sender: a sweep finding carries the seat");
  assert.equal(stuckWorkWords(1), "OpenRig checked on the team's work · Show", "never \"stuck\": a seat waiting on the person isn't stuck");
  assert.equal(stuckWorkWords(3), "OpenRig checked on the team's work 3 times · Show");
});

test("a link to one of OpenRig's own checks says what it is, not 'couldn't be read'", async () => {
  const { handle, OWN_CHECK_WHY } = await import("../server/places/work.mjs");
  const { _closeStores, _resetAgents } = await import("../server/places/lib/context.mjs");
  const read = async (r) => { let body, status;
    await handle({ method: "GET", url: `http://x/api/places/work/item/${r.qitemId}` }, {}, { path: `/item/${r.qitemId}`, viewer: { owner: true, entityId: "maya" },
      cfg: { daemon: "http://invented", daemonId: "invented-s4", roots: {} }, json: (_r, s, b) => { status = s; body = b; return true; },
      daemon: async (p) => (p.startsWith(`/api/queue/${r.qitemId}`) && !p.includes("/transitions") ? { status: 200, body: r } : { status: 404, body: null }) });
    _closeStores(); _resetAgents(); return { status, body }; };
  const w = await read({ ...wake, state: "pending", destinationSession: "orch@nwx" });
  assert.equal(w.status, 200); assert.deepEqual(w.body, { ok: false, own: true, why: OWN_CHECK_WHY });
  const bad = await read({ qitemId: "qitem-20261124231300-0123456789abcdef", state: "pending", destinationSession: 42 });
  assert.equal(bad.body.own, undefined, "anything else unreadable is still 'couldn't be read'");
});

test("a kept bubble clears when its copy arrives even after the window slid an old copy out", async () => {
  const { echoArrived, echoSlide } = await import("../web/places/agents/index.mjs");
  const me = (t) => ({ from: "me", text: t });
  const echo = { text: "yes", before: 3 };   // three 'yes' in the window when it was sent
  const slid = [me("yes"), me("yes")];        // the oldest slid out; the new one hasn't arrived
  assert.equal(echoSlide(slid, echo), true); assert.equal(echo.before, 2); assert.equal(echoArrived(slid, echo), false);
  assert.equal(echoArrived([...slid, me("yes")], echo), true, "the new copy counts");
  assert.equal(echoSlide([...slid, me("yes")], echo), false, "before never rises");
});

test("a prompt-refusal wake escalation and an old delegation-parent backlog notice are OpenRig's too", () => {
  // As Core 0.7.18's wake ladder writes it for a seat stopped at a prompt (keyed prompt-destination).
  const promptWake = { qitemId: "qitem-20261123144645-0000aaaa", sourceSession: "daemon@kernel", destinationSession: "orchestrator@team-rig", state: "done",
    tags: ["wake-escalation", "prompt-destination:builder4@team-rig", "wake-prompt-refusal", "prompt-kind:choice", `recovery-for:${ID}`],
    summary: "Wake escalation: 3 baton(s) stuck at builder4@team-rig — interactive prompt blocks outstanding work; no input was sent" };
  // The sweep's older title for a notice to a seat's delegation parent (keyed '<seat>=><parent>').
  const parentBacklog = { qitemId: "qitem-20261119192613-0000bbbb", sourceSession: "daemon@kernel", destinationSession: "lead@ops", state: "done",
    tags: ["stuck-sweep-finding", "stuck-sweep:unclaimed-backlog:agent-a@ops=>lead@ops"],
    summary: "Stuck sweep: unclaimed-backlog on agent-a@ops, for its delegation parent lead@ops (1 row)" };
  // Core's title for the same prompt escalation (queue-wake-ladder.ts at 2929f2bbc): same tags, "Waiting on the person: …".
  const promptWaiting = { ...promptWake, summary: "Waiting on the person: builder4@team-rig is at a permission prompt; no input was sent" };
  for (const r of [promptWake, promptWaiting, parentBacklog]) { assert.equal(isOpenRigHousekeeping(r), true, r.summary); assert.equal(toItem(r), null, r.summary); }
  // Still every marker: without the title, or with another seat or parent in the title, it's not ours.
  for (const r of [{ ...promptWake, summary: "Reconcile the stuck review returns" }, { ...promptWake, tags: ["wake-escalation", "wake-prompt-refusal"] },
    { ...parentBacklog, summary: "Stuck sweep: unclaimed-backlog on builder1@team-rig, for its delegation parent lead@ops (1 row)" },
    // The new title only with the prompt markers: on a plain wake escalation (no prompt key or prompt-alert tag) it's not ours.
    { ...promptWaiting, tags: ["wake-escalation", "wake-escalation:builder4@team-rig"] }, { ...promptWaiting, tags: ["wake-escalation", "prompt-destination:builder4@team-rig"] },
    { ...promptWaiting, tags: ["wake-escalation", "wake-escalation:builder4@team-rig", "wake-prompt-refusal", "prompt-destination:"] },
    { ...promptWaiting, tags: ["wake-escalation", "wake-escalation:builder4@team-rig", "wake-prompt-refusal", "prompt-destination:bad destination"] },
    { ...promptWaiting, tags: ["wake-escalation", "wake-escalation:builder4@team-rig", "wake-prompt-refusal"] },
    { ...parentBacklog, summary: "Stuck sweep: unclaimed-backlog on agent-a@ops, for its delegation parent orchestrator@team-rig (1 row)" }])
    assert.equal(systemRow(r), false, JSON.stringify(r.summary));
});

test("Core's unclaimed-reminder notice is OpenRig's, only with every marker", () => {
  // As Core's parked-owner-escalation.ts writes it: its tag, an episode id, the reminded seat as source and the start of its title.
  const notice = { qitemId: "qitem-parked-unclaimed-0123456789abcdef0123", sourceSession: "workshop-lead@hosted", destinationSession: "maya@external", state: "pending",
    tags: ["parked-owner-escalation"], summary: `workshop-lead@hosted was reminded of ${ID}, qitem-net-00000000000000000003 at 2026-12-03T10:00:00.000Z; they are still unclaimed` };
  assert.equal(systemRow(notice), true); assert.equal(isOpenRigHousekeeping(notice), true); assert.equal(toItem(notice), null);
  for (const r of [{ ...notice, tags: [] }, { ...notice, qitemId: "qitem-20261203100000-0123456789abcdef" }, { ...notice, sourceSession: "lead@team" },
    { ...notice, summary: "Please sign in Claude on the Research machine" }, { ...notice, summary: `workshop-lead@hosted was reminded of ${ID}; it is done` }])
    assert.equal(systemRow(r), false, JSON.stringify(r));
});
