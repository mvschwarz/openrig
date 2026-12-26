// A lead's Talk showed the Press's scheduled reminder raw: "From OpenRig · Write today's post … node /home/…/digests.mjs …". Core's watchdog
// types a periodic reminder as its header line and then the reminder's own text (the agent's instruction). A person reads one plain line,
// with no command or path, and no Show details holding them. The texts follow Core's recorded shapes, with invented homes, ids and seats.
import test from "node:test";
import assert from "node:assert/strict";
import { deliveredBlocks, scheduledLine, runsSomething, SCHEDULED_WORDS } from "../server/host.mjs";

const HEAD = (job = "01ABCDEFGHJKMNPQRSTVWXYZ11") => `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${job}]\n`;
const SKILL = "/home/sam/.openrig/plugins/openrig-core/skills/digests/scripts/digests.mjs";
const HOSTED = "/home/workspace/.openrig/state/seats/01ABCDEFGHJKMNPQRSTVWXYZ00/workshop.lead/claude-code/plugin/skills/digests/scripts/digests.mjs";
const FRONT = `Write today's front page in the Press (digests skill). Run node ${SKILL} draft front-page --tz UTC, then write the page in your own words from the draft: the 24 hours since yesterday morning, 06:30 to 06:30 GMT+00:00. If the draft says nothing happened, write nothing today. Then node ${SKILL} write front-page <your page>.`;
const POST = (skill = SKILL) => `Write today's post for workshop in the Press (digests skill): node ${skill} draft post --pod workshop, write each line's sentence from its facts and a title, then node ${skill} write post <your draft>.`;

const raw = (/** @type {any[] | null} */ blocks) => JSON.stringify(blocks);

test("the Press's front page and post read as one plain line from OpenRig, with nothing to open", () => {
  for (const [text, line] of [[HEAD() + FRONT, SCHEDULED_WORDS.front], [HEAD() + POST(), SCHEDULED_WORDS.post], [HEAD() + POST(HOSTED), SCHEDULED_WORDS.post]]) {
    const b = deliveredBlocks(text);
    assert.deepEqual(b, [{ sender: "OpenRig", handoff: false, summary: line }]);
    assert.doesNotMatch(raw(b), /digests\.mjs|\/home\/|node /, "no command or path anywhere in what the page gets");
  }
  assert.equal(SCHEDULED_WORDS.front, "Writing today's front page");
  assert.equal(SCHEDULED_WORDS.post, "Writing today's post");
});

test("Core's digest form (several reminders in one) and any other periodic reminder read as one line too", () => {
  const digest = `[OpenRig watchdog scheduler · policy: periodic-reminder · 2 jobs · digest: 01ABCDEFGHJKMNPQRSTVWXYZ11]\n${FRONT}\n\n${POST()}`;
  assert.equal(deliveredBlocks(digest)?.[0]?.summary, SCHEDULED_WORDS.front);
  const other = HEAD() + "Run node /home/x/.openrig/skills/weekly/report.mjs and send the result to the lead.";
  assert.deepEqual(deliveredBlocks(other), [{ sender: "OpenRig", handoff: false, summary: SCHEDULED_WORDS.other }]);
  assert.equal(scheduledLine("anything"), "A scheduled reminder from OpenRig");
});

test("a reminder in plain words (a person's own) reads as itself, its original one click away; anything that runs something never shows", () => {
  const plain = deliveredBlocks(HEAD() + "Check the invoices before Friday.");
  assert.equal(plain?.[0]?.summary, "Check the invoices before Friday.");
  assert.ok(plain?.[0]?.original, "its Show details stay, as OpenRig's other notices'");
  for (const body of ["Run node ./tools/report.mjs.", "rig queue list --mine, then answer the oldest.", "Read ~/notes/today.md and summarise it.", "Run `make report` in the project.", "Open /srv/app/logs/today.log."])
    assert.equal(runsSomething(body), true, body);
  for (const body of ["Check the invoices before Friday.", "Ask Sam how the class packs page is going.", "Send the weekly note to the team.", "Check the rig is still up.", "The node is slow today; tell me if it gets worse."])
    assert.equal(runsSomething(body), false, body);
});

test("OpenRig's other watchdog lines are as they were (a plain sentence, its original one click away)", () => {
  const other = deliveredBlocks("[OpenRig watchdog scheduler · policy: x]\nThree messages were held for this seat.");
  assert.equal(other?.[0]?.summary, "Three messages were held for this seat.");
  assert.ok(other?.[0]?.original, "a notice that isn't a duty or a nudge keeps its Show details");
});

test("a reminder followed by a real delivery: the delivery still folds as itself", () => {
  const env = "From: builder@team\nTo: reviewer@team\nSent: 01-02 06:31Z\n---\nThe draft is ready.\n---\n↩ Reply: rig send builder@team \"...\"";
  const b = deliveredBlocks(HEAD() + FRONT + "\n" + env);
  assert.equal(b?.[0]?.summary, SCHEDULED_WORDS.front);
  assert.equal(b?.at(-1)?.sender, "builder");
});
