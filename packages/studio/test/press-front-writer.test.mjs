// Who writes the location's front page: never a builder by default, no question to the person.
// The order, and Studio moving its own front-page duty when the writer changes (a team gets its lead) while never touching anyone else's.
// Invented rigs and seats; the watchdog and the digests skill are in-memory stubs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { pressDuties, frontWriterOf, roleOf, REGISTRAR } from "../server/press-duties.mjs";

const T0 = Date.parse("2026-12-12T09:00:00Z");
const SKILL = "/plugins/openrig-core/skills/digests/scripts/digests.mjs";
const SRC = 'flags["registered-by"] ensureFrontPage settleWriterPost';
const node = (/** @type {string} */ rigId, /** @type {string} */ rigName, /** @type {string} */ lid, extra = {}) => ({ rigId, rigName, logicalId: lid, canonicalSessionName: `${lid.replace(".", "-")}@${rigName}`, nodeKind: "agent", ...extra });
const KERNEL = [node("01KERNEL", "kernel", "advisor.lead"), node("01KERNEL", "kernel", "operator.agent")];

test("roles come from the seat's member name", () => {
  assert.deepEqual(["orch", "planner", "review", "qa", "build", "dev", "impl", "web"].map(roleOf), ["orchestrator", "planner", "reviewer", "builder", "builder", "builder", "builder", "other"]);
});

test("the order: config lead, a team's own lead, then an orchestrator, planner or reviewer, then the kernel's operator, then the first seat", () => {
  const starter = [node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review")];
  assert.equal(frontWriterOf([...KERNEL, ...starter]), "dev-review@starter", "a starter rig: the reviewer, never the builder");
  assert.equal(frontWriterOf([...KERNEL, ...starter, node("01S", "starter", "dev.lead")]), "dev-lead@starter", "once the team has its lead, the lead");
  assert.equal(frontWriterOf([...KERNEL, ...starter], "dev-build@starter"), "dev-build@starter", "the config's lead, when it leads a team here, wins");
  assert.equal(frontWriterOf([...KERNEL, ...starter], "advisor-lead@kernel"), "dev-review@starter", "a kernel seat is never a config lead here");
  const mixed = [node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review"), node("01S", "starter", "dev.planner"), node("01S", "starter", "dev.orch")];
  assert.equal(frontWriterOf([...KERNEL, ...mixed]), "dev-orch@starter", "orchestrator before planner before reviewer");
  assert.equal(frontWriterOf([...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.impl")]), "operator-agent@kernel", "only builders: the kernel's operator");
  assert.equal(frontWriterOf([node("01S", "starter", "dev.build")]), "dev-build@starter", "no operator either: the first seat, last");
  assert.equal(frontWriterOf([...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.qa")]), "operator-agent@kernel", "a qa seat waits at menus like a builder: the operator writes");
  assert.equal(frontWriterOf([...KERNEL, node("01B", "beta", "zeta.lead"), node("01A", "alpha", "api.build"), node("01A", "alpha", "api.review")]), "zeta-lead@beta", "a team with its own lead before another team's reviewer");
  assert.equal(frontWriterOf([...KERNEL, node("01A", "alpha", "api.web"), node("01A", "alpha", "api.review", { nodeKind: "infrastructure" })]), "operator-agent@kernel", "a reviewer that isn't an agent seat never writes");
  assert.equal(frontWriterOf(KERNEL), null, "no team: nobody");
});

/** An in-memory watchdog and a digests skill that keeps one front page, as the real one does. */
function world(/** @type {any[]} */ jobs = []) {
  const w = { jobs: jobs.map((j) => ({ policy: "periodic-reminder", state: "active", intervalSeconds: 86400, registeredByGeneration: null, ...j })), next: 100, skillCalls: /** @type {any[]} */ ([]), stops: /** @type {any[]} */ ([]) };
  const add = (/** @type {any} */ j) => { const job = { jobId: `wd-${w.next++}`, policy: "periodic-reminder", state: "active", registeredAt: new Date(T0).toISOString(), registeredByGeneration: null, ...j }; w.jobs.push(job); return job; };
  const ok = (/** @type {any} */ v) => ({ code: 0, out: JSON.stringify(v), err: "" });
  const rig = async (/** @type {string[]} */ args) => {
    if (args[1] === "list") return ok({ jobs: w.jobs.filter((j) => args.includes("--all") || j.state === "active") });
    if (args[1] === "stop") { w.stops.push(args); const j = w.jobs.find((x) => x.jobId === args[2]); if (j) { j.state = "stopped"; j.terminalReason = args[args.indexOf("--reason") + 1]; } return ok({ ok: true }); }
    return { code: 2, out: "", err: "unknown" };
  };
  const skill = async (/** @type {string} */ _f, /** @type {string[]} */ args, /** @type {any} */ { env }) => {
    w.skillCalls.push(args);
    const at = (/** @type {string} */ f) => args[args.indexOf(f) + 1], lead = at("--lead"), by = at("--registered-by");
    if (env.OPENRIG_SESSION_NAME !== lead) return { code: 1, out: "", err: "wrong identity" };
    if (args.includes("--front-page")) { if (!w.jobs.some((j) => j.state === "active" && /draft front-page/.test(j.specYaml ?? ""))) add({ specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: lead, registeredBySession: by }); }
    else { const pod = at("--pod"); if (!w.jobs.some((j) => j.state === "active" && j.targetSession === lead && j.specYaml?.includes(`draft post --pod ${pod}`))) add({ specYaml: `message: "node ${SKILL} draft post --pod ${pod}"`, targetSession: lead, registeredBySession: by }); }
    return { code: 0, out: "ok", err: "" };
  };
  return { w, rig, skill, active: () => w.jobs.filter((j) => j.state === "active") };
}
const make = (/** @type {any} */ x, /** @type {any} */ roster) => {
  const r = { nodes: roster };
  return { r, d: pressDuties({ readRoster: async () => r.nodes, rig: x.rig, skill: x.skill, cfg: {}, env: { PATH: "/bin" }, log: () => {}, now: () => T0, readFile: () => SRC, findSkill: () => SKILL, tmpdir: () => os.tmpdir() }) };
};
const fronts = (/** @type {any[]} */ js) => js.filter((j) => /draft front-page/.test(j.specYaml ?? ""));

test("a team with no lead gets its front page written by its reviewer, not its builder", async () => {
  const x = world(), { d } = make(x, [...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review")]);
  await d.check();
  assert.deepEqual(fronts(x.active()).map((j) => j.targetSession), ["dev-review@starter"]);
});

test("Studio moves its own front page when the writer changes (a team gets its lead), in the same host run, and only once", async () => {
  const builderFront = { jobId: "wd-1", specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: "dev-build@starter", registeredBySession: REGISTRAR };
  const x = world([builderFront]), { d, r } = make(x, [...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review")]);
  await d.check();
  assert.deepEqual(fronts(x.active()).map((j) => j.targetSession), ["dev-review@starter"], "the builder's duty (an older rule's pick) moves to the reviewer");
  assert.equal(x.w.jobs.find((j) => j.jobId === "wd-1").terminalReason, "the front page's writer is now dev-review@starter");
  assert.equal(d.status().front.state, "registered");
  r.nodes = [...r.nodes, node("01S", "starter", "dev.lead")];
  await d.check();
  assert.deepEqual(fronts(x.active()).map((j) => j.targetSession), ["dev-lead@starter"], "a lead declared later takes it, without a restart");
  const stops = x.w.stops.length;
  await d.check();
  assert.equal(x.w.stops.length, stops, "settled: nothing moves again");
  assert.equal(fronts(x.active()).length, 1, "always one front page");
});

test("a front page Studio doesn't own is never moved: one registered by another tool stays whoever it names", async () => {
  // (A seat-registered duty is first adopted as Studio's own by an existing move; that's older behaviour, not this one.)
  for (const by of ["openrig-operator", "setup-tool"]) {
    const theirs = { jobId: "wd-1", specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: "dev-build@starter", registeredBySession: by };
    const x = world([theirs]), { d } = make(x, [...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review")]);
    await d.check();
    assert.equal(x.w.stops.filter((a) => a[2] === "wd-1").length, 0, `${by}'s duty isn't stopped`);
  }
});

test("a stop that fails leaves the old duty and says so; the next check tries again", async () => {
  const builderFront = { jobId: "wd-1", specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: "dev-build@starter", registeredBySession: REGISTRAR };
  const x = world([builderFront]);
  const rig = x.rig; let fail = true;
  x.rig = async (/** @type {string[]} */ a) => (a[1] === "stop" && fail ? { code: 1, out: "", err: "refused" } : rig(a));
  const { d } = make(x, [...KERNEL, node("01S", "starter", "dev.build"), node("01S", "starter", "dev.review")]);
  await d.check();
  assert.equal(d.status().front.state, "kept"); assert.deepEqual(fronts(x.active()).map((j) => j.targetSession), ["dev-build@starter"]);
  fail = false; await d.check();
  assert.deepEqual(fronts(x.active()).map((j) => j.targetSession), ["dev-review@starter"]);
});
