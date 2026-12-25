// A service page shows its schedule: each standing duty's clock from the reminder whose watchdog id the
// running-a-service skill writes beside it in SPEC.md, read from Core's own job; and what the service handled in the last day.
import test from "node:test";
import assert from "node:assert/strict";
import { dutyLines, everyWords, clockOf, dutiesOf, handledOf, _resetDuties, MAX_DUTIES } from "../server/places/lib/duties.mjs";

const ID1 = "01AAAAAAAAAAAAAAAAAAAAAAAA", ID2 = "01BBBBBBBBBBBBBBBBBBBBBBBB", ID3 = "01CCCCCCCCCCCCCCCCCCCCCCCC";
const SPEC = `---
workshape: service
---
# Backups

## Standing duties
- Backup restore test, weekly (watchdog \`${ID1}\`)
- Nightly backup check: ${ID2}
- Answer restore requests within a day
1. Rotate the old copies — reminder ${ID3}

## Areas
- Not a duty ${"01DDDDDDDDDDDDDDDDDDDDDDDD"}
`;

test("the duties are the Standing duties list lines, in their own words, a line with no reminder kept without one, nothing past the section", () => {
  assert.deepEqual(dutyLines(SPEC), { duties: [
    { words: "Backup restore test, weekly", jobId: ID1 },
    { words: "Nightly backup check", jobId: ID2 },
    { words: "Answer restore requests within a day", jobId: null },
    { words: "Rotate the old copies", jobId: ID3 },
  ], more: 0 });
  assert.deepEqual(dutyLines("# A service\n\nNo duties here."), { duties: [], more: 0 });
  // Past MAX_DUTIES, the rest are counted, never dropped silently.
  const many = `## Standing duties\n${Array.from({ length: 20 }, (_, i) => `- duty ${i} 01${String(i).padStart(24, "A").replace(/[ILOU]/g, "A")}`).join("\n")}`;
  assert.deepEqual([dutyLines(many).duties.length, dutyLines(many).more], [MAX_DUTIES, 20 - MAX_DUTIES]);
});

test("a duty in the template's pipe form (duty | trigger | its reminder's id | output) is named by its first field", () => {
  const spec = `## Standing duties\n- Daily digest | trigger: 9:00 Europe/Lisbon, skipped Saturday and Sunday | watchdog id: ${ID1} | output: a queue row to the lead\n- Weekly report | trigger: Monday | the script reports.sh | output: a post\n`;
  assert.deepEqual(dutyLines(spec), { duties: [{ words: "Daily digest", jobId: ID1 }, { words: "Weekly report", jobId: null }], more: 0 });
});

test("the clock follows Core's own rule: anchored on the last evaluation, on the scan cadence when set, and a wake window paces it", () => {
  const t = Date.parse("2026-12-25T12:00:00.000Z");
  // A daily run due at 09:00 that was delivered on retry at 11:00: Core keeps 09:00 in lastEvaluationAt and schedules 09:00 tomorrow.
  const retried = { state: "active", intervalSeconds: 86_400, lastEvaluationAt: "2026-12-25T09:00:00.000Z", lastFireAt: "2026-12-25T11:00:00.000Z", registeredAt: "2026-12-20T09:00:00.000Z" };
  assert.equal(clockOf(retried, t).next, "2026-12-26T09:00:00.000Z");
  // A scan interval is the cadence Core evaluates on.
  const scanned = { ...retried, scanIntervalSeconds: 3_600, lastEvaluationAt: "2026-12-25T11:30:00.000Z" };
  assert.deepEqual([clockOf(scanned, t).every, clockOf(scanned, t).next], ["Hourly", "2026-12-25T12:30:00.000Z"]);
  // The epoch is Core's wake-now marker: due now, not 1970.
  assert.deepEqual([clockOf({ ...retried, lastEvaluationAt: "1970-01-01T00:00:00.000Z" }, t).state, clockOf({ ...retried, lastEvaluationAt: "1970-01-01T00:00:00.000Z" }, t).next], ["on-schedule", new Date(t).toISOString()]);
  // A wake window shorter than the cadence never skips the next send: a daily reminder with a 6-hour window keeps its normal clock.
  assert.deepEqual(clockOf({ ...retried, activeWakeIntervalSeconds: 21_600 }, t), { every: "Daily", next: "2026-12-26T09:00:00.000Z", state: "on-schedule" });
  // A window reaching past the next due time can skip that send, so no time is promised.
  const hourly = { ...retried, intervalSeconds: 3_600, lastEvaluationAt: "2026-12-25T11:30:00.000Z", lastFireAt: "2026-12-25T11:30:00.000Z" };
  assert.deepEqual(clockOf({ ...hourly, activeWakeIntervalSeconds: 21_600 }, t), { every: "Hourly", next: null, state: "paced", pacedBy: "every 6 hours" });
});

test("an underscore inside a duty's name stays; Markdown marks go", () => {
  assert.equal(dutyLines(`## Standing duties\n- Run backup_check weekly (watchdog ${ID1})\n- **Rotate** _old_ \`keys\`\n`).duties.map((d) => d.words).join(" / "), "Run backup_check weekly / Rotate old keys");
});

test("a SPEC.md that couldn't be read leaves the schedule unknown, never an empty list", async () => {
  _resetDuties();
  assert.deepEqual(await dutiesOf(null, async () => ({ status: 200 })), { list: [], more: 0, unread: true });
});

test("how often, in words", () => {
  assert.deepEqual([86_400, 604_800, 172_800, 3_600, 21_600, 1_800, 0].map(everyWords), ["Daily", "Weekly", "Every 2 days", "Hourly", "Every 6 hours", "Every 30 minutes", "Repeating"]);
});

test("a duty's clock: next is the last reminder plus the interval; late only past a grace; a stopped job says so", () => {
  const t = Date.parse("2026-12-25T09:00:00.000Z");
  const job = { state: "active", intervalSeconds: 86_400, lastEvaluationAt: "2026-12-25T08:00:00.000Z", lastFireAt: "2026-12-25T08:00:00.000Z", registeredAt: "2026-12-20T08:00:00.000Z" };
  assert.deepEqual(clockOf(job, t), { every: "Daily", next: "2026-12-26T08:00:00.000Z", state: "on-schedule" });
  // Before its first reminder: from the registration.
  assert.equal(clockOf({ ...job, lastEvaluationAt: null, lastFireAt: null, registeredAt: "2026-12-25T08:30:00.000Z" }, t).next, "2026-12-26T08:30:00.000Z");
  // A daily clock's grace is 5% of a day (72 minutes): an hour past next is still on schedule, two hours is late.
  const due = Date.parse("2026-12-26T08:00:00.000Z");
  assert.equal(clockOf(job, due + 3_600_000).state, "on-schedule");
  assert.deepEqual(clockOf(job, due + 7_200_000), { every: "Daily", next: "2026-12-26T08:00:00.000Z", state: "late", lateSince: "2026-12-26T08:00:00.000Z" });
  // A short clock's grace is at least 10 minutes.
  const quick = { ...job, intervalSeconds: 300, lastEvaluationAt: "2026-12-25T09:00:00.000Z" };
  assert.equal(clockOf(quick, Date.parse("2026-12-25T09:14:00.000Z")).state, "on-schedule");
  assert.equal(clockOf(quick, Date.parse("2026-12-25T09:16:00.000Z")).state, "late");
  assert.deepEqual(clockOf({ ...job, state: "stopped" }, t), { every: "Daily", next: null, state: "stopped" });
  assert.equal(clockOf({ ...job, state: "terminal" }, t).state, "stopped", "an ended job is stopped too");
  // Times or an interval it can't read: unknown, never on schedule.
  for (const odd of [{ lastEvaluationAt: "not a time", registeredAt: null }, { intervalSeconds: 0 }, { intervalSeconds: "x" }])
    assert.deepEqual([clockOf({ ...job, ...odd }, t).state, clockOf({ ...job, ...odd }, t).next], ["unknown", null], JSON.stringify(odd));
});

test("duties read Core's jobs once each, kept a minute; a missing job and an unreadable one are said apart", async () => {
  _resetDuties();
  const asked = [];
  let clock = Date.parse("2026-12-25T09:00:00.000Z");
  const daemon = async (p) => {
    asked.push(p);
    if (p.endsWith(ID1)) return { status: 200, body: { jobId: ID1, state: "active", intervalSeconds: 604_800, lastEvaluationAt: "2026-12-21T04:00:00.000Z", lastFireAt: "2026-12-21T04:00:00.000Z" } };
    if (p.endsWith(ID2)) return { status: 404, body: { error: "job_not_found" } };
    return { status: 503 };
  };
  const { list: d, more } = await dutiesOf(SPEC, daemon, { now: () => clock });
  assert.equal(more, 0);
  assert.deepEqual(d.map((x) => [x.words, x.known, x.state ?? null, x.next ?? null]), [
    ["Backup restore test, weekly", true, "on-schedule", "2026-12-28T04:00:00.000Z"],
    ["Nightly backup check", true, "missing", null],
    ["Answer restore requests within a day", true, "unnamed", null],
    ["Rotate the old copies", false, null, null],
  ]);
  assert.deepEqual(asked, [`/api/watchdog/${ID1}`, `/api/watchdog/${ID2}`, `/api/watchdog/${ID3}`]);
  await dutiesOf(SPEC, daemon, { now: () => clock + 30_000 });
  assert.equal(asked.length, 3, "kept for a minute");
  await dutiesOf(SPEC, daemon, { now: () => clock + 61_000 });
  assert.equal(asked.length, 6, "read again after it");
});

test("two pages asking at once share one read of each reminder", async () => {
  _resetDuties();
  let calls = 0, release;
  const gate = new Promise((ok) => { release = ok; });
  const daemon = async () => { calls++; await gate; return { status: 200, body: { jobId: ID1, state: "active", intervalSeconds: 86_400, lastEvaluationAt: "2026-12-25T08:00:00.000Z" } }; };
  const spec = `## Standing duties\n- Check (watchdog ${ID1})\n`;
  const both = Promise.all([dutiesOf(spec, daemon), dutiesOf(spec, daemon)]);
  release();
  const [a, b] = await both;
  assert.equal(calls, 1);
  assert.equal(a.list[0].state, b.list[0].state);
});

test("handled overnight: the agents' finished work in the last day, beside what waits on the person", () => {
  const now = Date.parse("2026-12-25T09:00:00.000Z");
  const items = [
    { state: "done", assignee: { kind: "agent" }, updatedAt: "2026-12-25T02:00:00.000Z" },
    { state: "done", assignee: { kind: "agent" }, updatedAt: "2026-12-24T10:00:00.000Z" },
    { state: "done", assignee: { kind: "agent" }, updatedAt: "2026-12-24T08:00:00.000Z" },   // more than a day ago
    { state: "done", assignee: { kind: "you" }, updatedAt: "2026-12-25T03:00:00.000Z" },     // the person's own, not handled for them
    { state: "pending", open: true, assignee: { kind: "you" } },
    { state: "pending", open: true, assignee: { kind: "you" }, fyi: true },
  ];
  assert.deepEqual(handledOf(items, now), { day: 2, forYou: 1 });
});
