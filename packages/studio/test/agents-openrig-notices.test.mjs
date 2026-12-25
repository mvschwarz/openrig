// The lead's conversation opened on a stack of OpenRig maintenance notices. A run of OpenRig's own
// maintenance notices folds into one closed line; a network request the hub delivers (also labelled OpenRig) never does.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {isOpenRigNotice} from '../web/places/agents/index.mjs';
const WEB=fs.readFileSync(new URL('../web/places/agents/index.mjs',import.meta.url),'utf8');
const FOLD=fs.readFileSync(new URL('../web/places/agents/fold.mjs',import.meta.url),'utf8');
const o=(text,x={})=>({from:'other',sender:'OpenRig',handoff:false,text,...x});
test('only OpenRig maintenance shapes fold; a network request, an agent, a handoff never do',()=>{
  for(const t of ["OpenRig: your hosted-team-notes skill has just changed. What you read of it before is out of date: read /home/workspace/x","OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list","OpenRig-generated identity context (not a project task): …","OpenRig startup file: agents/operator/agent/startup/context.md","OpenRig startup file (not a project task): agents/operator/agent/startup/context.md","OpenRig post-compaction turn boundary. Please acknowledge","OpenRig automatic compaction preparation is now required.","2 held messages were kept for this seat and not delivered: read them with rig seat held-messages"])
    assert.equal(isOpenRigNotice(o(t)),true,t);
  assert.equal(isOpenRigNotice(o('Please add a dark mode toggle to the settings page')),false,'a hub-delivered member request stays its own message');
  assert.equal(isOpenRigNotice(o('Hello, shop-lead! The network owner asks: say hello')),false);
  assert.equal(isOpenRigNotice(o("OpenRig: your skill has just changed.",{handoff:true})),false,'a handoff');
  assert.equal(isOpenRigNotice({from:'other',sender:'workshop-build',text:"OpenRig: your x skill has just changed."}),false,'another sender');
  assert.equal(isOpenRigNotice({from:'me',text:'x'}),false);
});
test('the conversation folds runs of those notices only',()=>{
  // A run of notices is one keyed entry, drawn closed; test/browser/conversation-live.html draws it (closed, grows in place, stays open).
  // The fold's rules live in fold.mjs (the Agents board's card line reads them too); the place draws its entries.
  assert.ok(FOLD.includes('let j = i; while (j + 1 < messages.length && isOpenRigNotice(messages[j + 1]) && !isOpenRigGuidance(messages[j + 1])) j++;'), "a run of OpenRig's notices, up to its guidance (its own line)");
  assert.ok(FOLD.includes('entries.push({ key: `notices:${keys[i]}`, run, ...(replies.length ? { replies } : {}) }); i = j + replies.length;'));
  assert.ok(WEB.includes('<div class="msg other" data-sys-notes=${run.length}><details class="orig"><summary>${run.length} ${run.length === 1 ? "notice" : "notices"} from OpenRig'));
});

test("the installer's new-skill notice from OpenRig folds; the same words from a named seat, or a person, don't", () => {
  const t = "OpenRig: a skill, digests, is now installed for you at /home/hosted/.openrig/state/seats/x/workshop.lead/codex/skills/digests/SKILL.md. Read it now, before your next reply, and";
  assert.equal(isOpenRigNotice(o(t)), true);
  assert.equal(isOpenRigNotice({ from: "other", sender: "workshop-build", text: t }), false, "a named seat is never OpenRig");
  assert.equal(isOpenRigNotice(o(t, { handoff: true })), false, "a handoff");
  assert.equal(isOpenRigNotice(o("Please tell me: is a skill, digests, now installed for you?")), false, "not the notice's own first line");
});

test("Core's watchdog nudge and wake notices from OpenRig fold; the same words from a named seat don't", () => {
  for (const t of ["You are parked (arbitrated: idle at prompt) while holding 1 open obligation: qitem-20261205123000-0123456789abcdef. Resume the work or update each row honestly",
    "Blocker qitem-20261205-blocker-a resolved; parked qitem qitem-20261205-parked-b is pending. Resume the recorded continuation and update the row.",
    "Wake timer fired for parked qitem qitem-20261205-parked-c. Resume the recorded continuation and update the row."]) {
    assert.equal(isOpenRigNotice(o(t)), true, t.slice(0, 30));
    assert.equal(isOpenRigNotice({ from: "other", sender: "workshop-build", text: t }), false, "a named seat is never OpenRig");
  }
  assert.equal(isOpenRigNotice(o("You are parked in the wrong spot, move the car")), false, "not Core's shape");
});

// Before the person said anything, the lead's answer to Core's roster notice opened the conversation, with the
// seat's address and the row's id. The notice and the lead's turns about it fold into "1 notice from OpenRig"; anything for the person shows.
test("Core's roster notice and the lead's answer to it fold; a turn with a question or link, or about something else, shows", async () => {
  const { foldEntries } = await import('../web/places/agents/fold.mjs');
  const notice = o('Team seats and edges recorded (information only)', { handoff: true });
  assert.equal(isOpenRigNotice(notice), true, 'the roster notice is OpenRig\'s');
  assert.equal(isOpenRigNotice(o('Team seats and edges recorded (information only) — and please deploy', { handoff: true })), false, 'its exact line only');
  const reply = { from: 'agent', text: "I'm workshop-lead@hosted, the orchestrator seat in the \"Your team\" pod of the hosted rig. The only other seat is host-operator@hosted. My queue has one row, qitem-roster-ready-0a1b2c3d4e5f60718293. It's an information-only notice, so I left the row open and claimed nothing. I'm idle and waiting for the owner's first request." };
  const person = { from: 'me', text: 'Can you make a classes page?' };
  const keys = (ms) => ms.map((_, i) => `k${i}`);
  const e = foldEntries([notice, reply, person], keys([notice, reply, person]));
  assert.equal(e.length, 2, 'the notice and its answer are one fold, then the person');
  assert.deepEqual(e[0].run, [notice]); assert.deepEqual(e[0].replies, [reply]);
  assert.equal(e[1].m, person);
  const asks = { from: 'agent', text: 'The roster is recorded. What should I build first?' };
  assert.equal(foldEntries([notice, asks], keys([notice, asks]))[1]?.m, asks, 'a question to the person shows');
  const other = { from: 'agent', text: 'Hello! I can build apps, write the Press and run your team.' };
  assert.equal(foldEntries([notice, other], keys([notice, other]))[1]?.m, other, 'a turn not about the notice shows');
  // A welcome that mentions the roster, and a tell-them-once line, are for the person.
  const welcome = { from: 'agent', text: "Welcome! Your team roster is set: a researcher, a writer and a designer. Tell me what you'd like first and we'll start." };
  assert.equal(foldEntries([notice, welcome], keys([notice, welcome]))[1]?.m, welcome, 'a welcome that says "roster" shows');
  const lost = { from: 'agent', text: "The roster notice is recorded, but Claude's sign-in has expired, so the team can't work yet. Sign in again from Sign-ins." };
  assert.equal(foldEntries([notice, lost], keys([notice, lost]))[1]?.m, lost, 'news (a lost sign-in) shows, even beside the notice');
});

test("a roster acknowledgement never hides a result, instruction or other unrecognised sentence", async () => {
  const { foldEntries } = await import('../web/places/agents/fold.mjs');
  const notice = o('Team seats and edges recorded (information only)', { handoff: true });
  for (const text of [
    'I noted the information-only roster notice. The classes page is ready in Apps.',
    'The information-only notice is recorded. Please approve the import in Needs you.',
    'I noted the roster notice. Choose the blue or green theme.',
    'I noted the roster notice. The copy uses your new title.',
    'I noted the roster notice. Your answer can go in the message box.',
  ]) {
    const reply = { from: 'agent', text };
    assert.equal(foldEntries([notice, reply], ['notice', 'reply'])[1]?.m, reply, text);
  }
  const quiet = { from: 'agent', text: "I've acknowledged the information-only notice. I'm idle and waiting for the owner's next request." };
  assert.deepEqual(foldEntries([notice, quiet], ['notice', 'reply'])[0].replies, [quiet], 'a plain acknowledgement still folds');
});
