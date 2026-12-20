// A newer Core opens its own notice when a scheduled reminder misses its seat (tagged watchdog-missed-duty, watchdog-job:<id>,
// watchdog-occurrence:<hash>; addressed to the person; "A scheduled reminder for <seat> didn't reach it (due <at>)"). For the Press's own
// duties Home already says the miss in one line, so that notice isn't also a Needs you card while Home says it (never zero times, never
// twice). Other duties' notices stay. Core's shapes, from Core's own notice records; the duty and history shapes are press-missed's.
import test from "node:test";
import assert from "node:assert/strict";
import { systemRow, PRESS_DUTY_JOBS } from "../server/places/lib/items.mjs";
import { pressDuties } from "../server/press-duties.mjs";

const NOW = Date.parse("2026-12-12T08:00:00Z");
const FRONT = 'policy: periodic-reminder\nmessage: "Write today\'s front page in the Press (digests skill). Run node /x/digests.mjs draft front-page --tz UTC"';
const POST = 'policy: periodic-reminder\nmessage: "Write your team\'s post. Run node /x/digests.mjs draft post --pod starter"';
const OTHER = 'policy: periodic-reminder\nmessage: "Check the invoices before Friday."';
const PROMPT = "Refused: 'dev-build@starter' is at an interactive prompt (selection_prompt). A message must not select or approve it. No text was sent.";
const job = (/** @type {any} */ o = {}) => ({ jobId: "wd-front", policy: "periodic-reminder", state: "active", specYaml: FRONT, targetSession: "dev-build@starter",
  registeredBySession: "openrig-studio", registeredAt: "2026-12-09T23:52:54Z", intervalSeconds: 86398,
  lastEvaluationAt: "2026-12-12T07:00:04.026Z", lastActionableAt: "2026-12-10T06:30:02.267Z", ...o });
const ev = (/** @type {string} */ at, /** @type {any} */ notes, outcome = "refused") => ({ evaluatedAt: at, outcome, deliveryStatus: "failed", deliveryTargetSession: "dev-build@starter", evaluationNotes: notes });
const MISSED = [
  ev("2026-12-12T07:00:04.026Z", { deliveryFact: "not-delivered", nextAction: "Inspect outbox x: retry budget exhausted. This occurrence ends; the next regular cycle is a new occurrence.", deliveryReason: PROMPT }),
  ev("2026-12-12T06:45:01.186Z", { deliveryFact: "not-delivered", retryAt: "2026-12-12T06:50:01.341Z", nextAction: "Occurrence remains owed", deliveryReason: PROMPT })];
const DELIVERED = [{ ...ev("2026-12-11T22:00:00Z", { deliveryFact: "delivered" }, "fired"), deliveryStatus: "delivered" }];
const notice = (/** @type {string} */ id, extra = {}) => ({ qitemId: "qitem-20261212073000-aaaaaaaaaaaaaaaa", sourceSession: "dev-build@starter", destinationSession: "owner@external",
  state: "pending", summary: "A scheduled reminder for dev-build@starter didn't reach it (due 2026-12-12T06:30:00Z)",
  tags: ["watchdog-missed-duty", `watchdog-job:${id}`, "watchdog-occurrence:1f2e3d4c"], ...extra });
function duties(/** @type {Record<string, any[]>} */ histories) {
  const jobs = [job(), job({ jobId: "wd-post", specYaml: POST, lastEvaluationAt: "2026-12-11T22:00:00Z", lastActionableAt: "2026-12-11T22:00:00Z" }),
    { jobId: "wd-invoices", policy: "periodic-reminder", state: "active", specYaml: OTHER, targetSession: "dev-build@starter", registeredBySession: "openrig-studio" }];
  const rig = async (/** @type {string[]} */ args) => args[1] === "list" ? { code: 0, out: JSON.stringify({ jobs }), err: "" }
    : args[1] === "status" ? { code: 0, out: JSON.stringify({ job: jobs.find((j) => j.jobId === args[2]), quiet: 0, recentHistory: histories[args[2]] ?? [] }), err: "" } : { code: 2, out: "", err: "" };
  return pressDuties({ readRoster: async () => null, rig, skill: async () => ({ code: 1, out: "", err: "" }), cfg: {}, log: () => {}, now: () => NOW, findSkill: () => null });
}

test("folded exactly while Home's line says that miss; another duty's, or one Home isn't showing, stays a card; none read yet: shown", async () => {
  PRESS_DUTY_JOBS.clear();
  assert.equal(systemRow(notice("wd-front")), false, "Home hasn't read the duties yet: never hidden on a guess");
  const lines = await duties({ "wd-front": MISSED, "wd-post": DELIVERED }).missed();
  assert.deepEqual(lines?.map((/** @type {any} */ l) => l.piece), ["front"], "Home says the front page was missed");
  assert.deepEqual([...PRESS_DUTY_JOBS], ["wd-front"], "exactly the duty Home's line is saying");
  assert.equal(systemRow(notice("wd-front")), true, "the front page's notice: Home says it, so no second card");
  assert.equal(systemRow(notice("wd-post")), false, "the post: Home isn't showing a miss for it, so Core's notice is the one place it reads");
  assert.equal(systemRow(notice("wd-invoices")), false, "another duty's miss stays in Needs you");
  assert.equal(systemRow(notice("wd-front", { summary: "Please look at the front page" })), false, "only Core's own title");
  assert.equal(systemRow(notice("wd-front", { tags: ["watchdog-job:wd-front"] })), false, "only Core's missed-duty notice");
  // Core's notice: one open notice carrying two occurrences of one duty.
  const two = { tags: ["watchdog-missed-duty", "watchdog-job:wd-front", "watchdog-occurrence:fa8bceb66bab76c22157", "watchdog-occurrence:5612c83fbf5d1b5cd87e"] };
  assert.equal(systemRow(notice("wd-front", two)), true, "two misses of the duty Home is saying: folded, never said twice");
  assert.equal(systemRow(notice("wd-post", { tags: ["watchdog-missed-duty", "watchdog-job:wd-post", "watchdog-occurrence:a", "watchdog-occurrence:b"] })), false,
    "two misses of a duty Home ISN'T saying (delivered since): a card, with all its misses");
  assert.equal(systemRow(notice("wd-front", { tags: ["watchdog-missed-duty", "watchdog-job:wd-front"] })), false, "no occurrence at all isn't Core's notice shape: a card");
  await duties({ "wd-front": DELIVERED, "wd-post": DELIVERED }).missed();
  assert.deepEqual([...PRESS_DUTY_JOBS], [], "Home's line went (delivered since): the notice shows again");
  assert.equal(systemRow(notice("wd-front", two)), false, "and the two-miss notice is a card again, every miss on it");
  PRESS_DUTY_JOBS.clear();
});
