// The Press's standing duties on a self-hosted install (server/press-duties.mjs): a stubbed rig/watchdog and a stubbed skill, never the
// real CLI or daemon.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reminder as skillReminder, shellWord, WHOLE_RIG } from "../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs";
import { pressDuties, teamsOf, frontLeadOf, frontWriterOf, findSkill, coreRoster, envAs, REGISTRAR, APP_AGENT_ROLE } from "../server/press-duties.mjs";

const SKILL = "/core/plugins/openrig-core/skills/digests/scripts/digests.mjs";
const SRC = 'const x = flags["registered-by"]; export function ensureFrontPage() {}';
const T0 = Date.parse("2026-12-07T12:00:00Z");
const node = (rigId, rigName, lid, extra = {}) => ({ rigId, rigName, logicalId: lid, canonicalSessionName: `${lid.replace(".", "-")}@${rigName}`, nodeKind: "agent", ...extra });
const KERNEL = [node("01KERNEL", "kernel", "advisor.lead"), node("01KERNEL", "kernel", "operator.agent")];
const SHOP = [node("01SHOP", "shop", "booking.lead"), node("01SHOP", "shop", "booking.dev")];

/** An in-memory watchdog behind a stub rig, and a stub skill that does what the digests skill's setup does. */
function world({ jobs = [], listFails = 0, fullLacks = false } = {}) {
  const w = { jobs: jobs.map((j) => ({ policy: "periodic-reminder", state: "active", intervalSeconds: 86400, registeredByGeneration: null, ...j })),
    calls: [], skillCalls: [], listFails, next: 100, verifyAs: null, stopFails: new Set() };
  const add = (j) => { const job = { jobId: `wd-${w.next++}`, policy: "periodic-reminder", state: "active", registeredAt: new Date(T0).toISOString(), registeredByGeneration: null, ...j }; w.jobs.push(job); return job; };
  w.rig = async (args, { env } = {}) => {
    w.calls.push({ args, env });
    const ok = (v) => ({ code: 0, out: JSON.stringify(v), err: "" });
    if (args[1] === "list") {
      if (w.listFails > 0) { w.listFails--; return { code: 1, out: "", err: "daemon down" }; }
      return ok({ jobs: w.jobs.filter((j) => args.includes("--all") || j.state === "active").map((j) => (fullLacks ? { jobId: j.jobId, policy: j.policy, state: j.state, targetSession: j.targetSession } : { ...j })) });
    }
    if (args[1] === "show") { const j = w.jobs.find((x) => x.jobId === args[2]); return j ? ok({ job: { ...j, ...(w.verifyAs && j.fresh ? { registeredBySession: w.verifyAs } : {}) } }) : { code: 1, out: "", err: "no job" }; }
    if (args[1] === "register") {
      const at = (f) => args[args.indexOf(f) + 1];
      const j = add({ specYaml: fs.readFileSync(at("--spec"), "utf8"), targetSession: at("--target-session"), intervalSeconds: Number(at("--interval-seconds")),
        registeredBySession: env?.OPENRIG_SESSION_NAME === at("--registered-by") ? at("--registered-by") : env?.OPENRIG_SESSION_NAME, fresh: true });
      return ok({ jobId: j.jobId });
    }
    if (args[1] === "stop") { if (w.stopFails.has(args[2])) return { code: 1, out: "", err: "refused" }; const j = w.jobs.find((x) => x.jobId === args[2]); if (j) { j.state = "stopped"; j.terminalReason = args.includes("--reason") ? args[args.indexOf("--reason") + 1] : "operator_stopped"; } return ok({ ok: true }); }
    return { code: 2, out: "", err: "unknown" };
  };
  w.skill = async (file, args, { env }) => {
    w.skillCalls.push({ file, args, env });
    const at = (f) => args[args.indexOf(f) + 1], by = at("--registered-by");
    const named = args.includes("--lead"), lead = named ? at("--lead") : (w.skillLeadOf?.(at("--pod")) ?? env.OPENRIG_SESSION_NAME);
    if (env.OPENRIG_NODE_ID || env.RIGGED_NODE_ID || (named && env.OPENRIG_SESSION_NAME !== lead)) return { code: 1, out: "", err: "wrong identity" };
    if (args.includes("--front-page")) {
      if (!w.jobs.some((j) => j.state === "active" && /draft front-page/.test(j.specYaml ?? ""))) add({ specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: lead, intervalSeconds: 3600, registeredBySession: by });
    } else if (args.includes("--workstream")) {
      const ws = at("--workstream");
      if (!w.jobs.some((j) => j.state === "active" && j.targetSession === lead && j.specYaml?.includes(`draft journal ${ws} `))) add({ specYaml: `message: "node ${SKILL} draft journal ${ws} --config ${at("--config")}"`, targetSession: lead, intervalSeconds: 3600, registeredBySession: by });
    } else {
      const pod = at("--pod");
      if (!w.jobs.some((j) => j.state === "active" && j.targetSession === lead && j.specYaml?.includes(`draft post --pod ${pod}`))) add({ specYaml: `message: "node ${SKILL} draft post --pod ${pod}"`, targetSession: lead, intervalSeconds: 3600, registeredBySession: by });
    }
    return { code: 0, out: "ok", err: "" };
  };
  w.active = () => w.jobs.filter((j) => j.state === "active");
  return w;
}
const make = (w, { configFile = "/studio-ui.json", roster = [...KERNEL, ...SHOP], cfg = {}, src = SRC, skillAt = SKILL, env = { PATH: "/bin", OPENRIG_NODE_ID: "n1", RIGGED_NODE_ID: "n2" }, streams = null } = {}) => {
  const r = { nodes: roster, streams };
  const logs = [];
  const d = pressDuties({ readRoster: async () => r.nodes, rig: w.rig, skill: w.skill, cfg, studioDir: "/studio-ui", configFile, env,
    log: (l) => logs.push(l), now: () => T0, readFile: () => src, findSkill: () => skillAt, tmpdir: () => os.tmpdir(),
    ...(streams ? { readStreams: () => (r.unread ? { ok: false } : { ok: true, data: { streams: r.streams } }) } : {}) });
  return { d, r, logs };
};

test("a fresh team gets one post duty and the location one front page, both owned by openrig-studio, run as the lead without seat identity", async () => {
  const w = world(), { d } = make(w);
  await d.check();
  const a = w.active();
  assert.equal(a.length, 2);
  assert.ok(a.every((j) => j.registeredBySession === REGISTRAR && j.targetSession === "booking-lead@shop"));
  assert.equal(a.filter((j) => /draft post --pod booking/.test(j.specYaml)).length, 1);
  assert.equal(a.filter((j) => /draft front-page/.test(j.specYaml)).length, 1);
  assert.deepEqual(w.skillCalls.map((c) => c.args), [
    ["setup", "--pod", "booking", "--lead", "booking-lead@shop", "--studio", "/studio-ui", "--config", "/studio-ui.json", "--registered-by", REGISTRAR, "--register"],
    ["setup", "--front-page", "--lead", "booking-lead@shop", "--studio", "/studio-ui", "--config", "/studio-ui.json", "--registered-by", REGISTRAR, "--register"]]);
  assert.ok(w.skillCalls.every((c) => c.file === SKILL && !("OPENRIG_NODE_ID" in c.env) && !("RIGGED_NODE_ID" in c.env)));
  assert.equal(d.status()["front"].state, "registered");
});

test("a second check, and a restarted host, register nothing", async () => {
  const w = world(), { d } = make(w);
  await d.check();
  const calls = w.calls.length;
  await d.check();
  assert.equal(w.calls.length, calls, "nothing new: not even the watchdog is read");
  const again = make(w).d;   // a host restart: it reads the watchdog and keeps what's there
  await again.check();
  assert.equal(w.skillCalls.length, 2, "the skill never ran again");
  assert.equal(w.active().length, 2);
  assert.equal(again.status()["front"].state, "present");
});

test("a team created after startup gets its post duty at the next check; the front page isn't doubled", async () => {
  const w = world(), { d, r } = make(w);
  await d.check();
  r.nodes = [...r.nodes, node("01TOYS", "toys", "studio.lead")];
  await d.check();
  const a = w.active();
  assert.equal(a.length, 3);
  assert.equal(a.filter((j) => /draft post --pod studio/.test(j.specYaml) && j.targetSession === "studio-lead@toys").length, 1);
  assert.equal(a.filter((j) => /draft front-page/.test(j.specYaml)).length, 1);
});

test("a roster with only the kernel does nothing at all", async () => {
  const w = world(), { d } = make(w, { roster: KERNEL });
  await d.check();
  assert.equal(w.calls.length, 0);
  assert.equal(w.skillCalls.length, 0);
});

test("an unreadable roster does nothing and tries again", async () => {
  const w = world(), r = { nodes: null };
  const d = pressDuties({ readRoster: async () => r.nodes, rig: w.rig, skill: w.skill, cfg: {}, log: () => {}, readFile: () => SRC, findSkill: () => SKILL });
  await d.check();
  assert.equal(w.calls.length, 0);
  r.nodes = SHOP; await d.check();
  assert.equal(w.active().length, 2);
});

test("an unreadable watchdog list registers nothing, and the next check does", async () => {
  const w = world({ listFails: 1 }), { d, logs } = make(w);
  await d.check();
  assert.equal(w.skillCalls.length, 0);
  assert.equal(w.active().length, 0);
  assert.match(logs.join("\n"), /watchdog list couldn't be read/);
  await d.check();
  assert.equal(w.active().length, 2);
});

test("a Core whose full list leaves out spec and registrar: each job is read on its own", async () => {
  const w = world({ fullLacks: true, jobs: [{ jobId: "wd-1", targetSession: "booking-lead@shop", specYaml: `message: "node ${SKILL} draft post --pod booking"`, registeredBySession: REGISTRAR }] });
  const { d } = make(w);
  await d.check();
  assert.ok(w.calls.some((c) => c.args[1] === "show" && c.args[2] === "wd-1"));
  assert.equal(w.skillCalls.filter((c) => c.args.includes("--pod")).length, 0, "the post duty was found through show");
});

test("a seat-owned post duty moves to openrig-studio: same spec and target, the time left, verified, then the old one stopped", async () => {
  const spec = `message: "node ${SKILL} draft post --pod booking"`;
  const w = world({ jobs: [{ jobId: "wd-1", targetSession: "booking-lead@shop", specYaml: spec, registeredBySession: "booking-lead@shop", registeredByGeneration: 3,
    intervalSeconds: 86400, lastEvaluationAt: new Date(T0 - 3600_000).toISOString(), registeredAt: new Date(T0 - 86400_000 * 3).toISOString() }] });
  const { d } = make(w);
  await d.check();
  const old = w.jobs.find((j) => j.jobId === "wd-1"), moved = w.active().find((j) => j.specYaml === spec);
  assert.equal(old.state, "stopped");
  assert.equal(moved.registeredBySession, REGISTRAR);
  assert.equal(moved.targetSession, "booking-lead@shop");
  assert.equal(moved.intervalSeconds, 86400 - 3600, "due when the old one was");
  assert.equal(w.skillCalls.filter((c) => c.args.includes("--pod")).length, 0, "the moved duty is the duty: no setup");
  const reg = w.calls.find((c) => c.args[1] === "register");
  assert.equal(reg.env.OPENRIG_SESSION_NAME, REGISTRAR);
  assert.ok(!("OPENRIG_NODE_ID" in reg.env));
});

test("a move whose replacement isn't verified keeps the original and stops the replacement", async () => {
  const spec = `message: "node ${SKILL} draft post --pod booking"`;
  const w = world({ jobs: [{ jobId: "wd-1", targetSession: "booking-lead@shop", specYaml: spec, registeredBySession: "booking-lead@shop", registeredByGeneration: 3, registeredAt: new Date(T0).toISOString() }] });
  w.verifyAs = "booking-lead@shop";   // Core recorded the caller, not the registrar
  const { d } = make(w);
  await d.check();
  const posts = w.active().filter((j) => /draft post/.test(j.specYaml));
  assert.deepEqual(posts.map((j) => j.jobId), ["wd-1"], "the original stays, alone");
  assert.equal(w.skillCalls.filter((c) => c.args.includes("--pod")).length, 0, "no setup over a kept duty");
  assert.notEqual(d.status()["post:01SHOP\nbooking"].state, "present");
});

test("a move that can't stop the original stops the replacement instead", async () => {
  const spec = `message: "node ${SKILL} draft post --pod booking"`;
  const w = world({ jobs: [{ jobId: "wd-1", targetSession: "booking-lead@shop", specYaml: spec, registeredBySession: "booking-lead@shop", registeredByGeneration: 3, registeredAt: new Date(T0).toISOString() }] });
  w.stopFails.add("wd-1");
  const { d } = make(w);
  await d.check();
  assert.deepEqual(w.active().filter((j) => /draft post/.test(j.specYaml)).map((j) => j.jobId), ["wd-1"]);
});

test("a seat-owned front page moves too; a duty another non-seat owns is kept as it is", async () => {
  const front = `message: "node ${SKILL} draft front-page --tz UTC"`, post = `message: "node ${SKILL} draft post --pod booking"`;
  const w = world({ jobs: [
    { jobId: "wd-1", targetSession: "booking-lead@shop", specYaml: front, registeredBySession: "booking-lead@shop", registeredByGeneration: 2, registeredAt: new Date(T0 - 600_000).toISOString() },
    { jobId: "wd-2", targetSession: "booking-lead@shop", specYaml: post, registeredBySession: "sam", registeredByGeneration: null }] });
  const { d } = make(w);
  await d.check();
  assert.equal(w.jobs.find((j) => j.jobId === "wd-1").state, "stopped");
  assert.equal(w.active().filter((j) => /draft front-page/.test(j.specYaml) && j.registeredBySession === REGISTRAR).length, 1);
  assert.equal(w.jobs.find((j) => j.jobId === "wd-2").state, "active");
  assert.equal(w.skillCalls.length, 0);
});

test("a team whose lead seat changed keeps one daily post: Studio's duty for the former lead stops once the new lead has its own", async () => {
  const w = world(), { d, r } = make(w);
  await d.check();
  const first = w.active().find((j) => /draft post --pod booking/.test(j.specYaml));
  w.jobs.push({ jobId: "wd-seat", policy: "periodic-reminder", state: "active", intervalSeconds: 86400, specYaml: `message: "node ${SKILL} draft post --pod booking"`,
    targetSession: "booking-old@shop", registeredBySession: "booking-old@shop", registeredByGeneration: "g1" });
  w.stopFails.add(first.jobId);
  r.nodes = [...KERNEL, node("01SHOP", "shop", "booking.dev")];   // the lead seat is gone: the pod's one seat leads it now
  await d.check();
  const posts = () => w.active().filter((j) => /draft post --pod booking/.test(j.specYaml) && j.registeredBySession === REGISTRAR);
  assert.deepEqual(posts().map((j) => j.targetSession).sort(), ["booking-dev@shop", "booking-lead@shop"], "the stop was refused, so both stay for now");
  assert.equal(d.status()["post:01SHOP\nbooking"].state, "registered");
  w.stopFails.delete(first.jobId);
  await d.check();   // not settled, so the next check tries the stop again
  assert.deepEqual(posts().map((j) => j.targetSession), ["booking-dev@shop"]);
  r.nodes = [...KERNEL, ...SHOP];   // and back: the lead seat returns
  await d.check();
  assert.deepEqual(posts().map((j) => j.targetSession), ["booking-lead@shop"], "a lead that changes back gets the post back");
  assert.equal(d.status()["post:01SHOP\nbooking"].lead, "booking-lead@shop");
  assert.equal(w.skillCalls.filter((c) => c.args.includes("--pod")).length, 3, "each new lead's duty was registered once");
  assert.ok(w.active().some((j) => j.jobId === "wd-seat"), "a seat's own duty is never stopped for this");
  assert.equal(w.active().filter((j) => /draft front-page/.test(j.specYaml)).length, 1, "the front page stays one");
});

test("a post goes only to the seat the skill settles: the pod's lead seat, never the config's lead when that's another member", async () => {
  const w = world(), { d } = make(w, { cfg: { lead: "booking-dev@shop" } });
  await d.check();
  assert.deepEqual(w.active().map((j) => j.targetSession), ["booking-lead@shop", "booking-lead@shop"]);
  assert.ok(!w.skillCalls.some((c) => c.args.includes("booking-dev@shop")));
});

test("a pod with no lead seat (every starter team) gets its post: the skill names the writer it settles, and Studio adopts it; none when the first node isn't an agent", async () => {
  const roster = [...KERNEL, ...SHOP, node("01SHOP", "shop", "review.reviewer2"), node("01SHOP", "shop", "review.reviewer1"),
    node("01SHOP", "shop", "ops.watch", { nodeKind: "infrastructure" }), node("01SHOP", "shop", "ops.impl")];
  const review = (w) => w.active().filter((j) => /--pod review/.test(j.specYaml)).map((j) => j.targetSession);
  // The skill's own read of the pod can order it differently from Studio's read of Core: whichever seat it names is the writer.
  const w = world(); w.skillLeadOf = (pod) => (pod === "review" ? "review-reviewer1@shop" : null);
  const { d } = make(w, { roster });
  await d.check();
  const setup = w.skillCalls.find((c) => c.args.includes("--pod") && c.args.includes("review"));
  assert.ok(setup && !setup.args.includes("--lead"), "registered without --lead: the skill names the seat whose post it settles");
  assert.deepEqual(review(w), ["review-reviewer1@shop"], "the skill's pick, adopted");
  assert.equal(d.status()["post:01SHOP\nreview"].state, "registered");
  assert.equal(w.active().filter((j) => /draft post --pod booking/.test(j.specYaml)).length, 1, "a lead-seat pod is unaffected");
  // Next checks: the adopted duty is the duty. Never retired as a 'former lead', never registered again.
  const calls = w.skillCalls.length;
  await d.check(); await d.check();
  assert.deepEqual(review(w), ["review-reviewer1@shop"], "kept, never stopped as another seat's");
  assert.equal(w.skillCalls.length, calls, "no second setup");
  // A restarted Studio (nothing remembered) finds the skill's duty as the pod's own: present, no setup, nothing stopped.
  const again = make(w, { roster });
  await again.d.check();
  assert.equal(w.skillCalls.length, calls, "a restarted Studio adopts the duty: no setup");
  assert.equal(again.d.status()["post:01SHOP\nreview"].state, "present");
  assert.deepEqual(review(w), ["review-reviewer1@shop"]);
  assert.ok(!w.active().some((j) => /--pod ops/.test(j.specYaml)));
  assert.equal(d.status()["post:01SHOP\nops"].state, "no-lead");
});

test("a pod with no lead seat adopts only a duty for a seat still in the pod: a duty left for a removed seat, listed first, is retired, never adopted over the current one", async () => {
  const roster = [...KERNEL, ...SHOP, node("01SHOP", "shop", "review.reviewer2"), node("01SHOP", "shop", "review.reviewer1")];
  const post = (target, at) => ({ jobId: `wd-${target}`, specYaml: `message: "node ${SKILL} draft post --pod review"`, targetSession: target, registeredBySession: REGISTRAR, registeredAt: at });
  const w = world({ jobs: [post("review-lead@shop", "2026-12-01T00:00:00Z"), post("review-reviewer1@shop", "2026-12-06T00:00:00Z")] });
  w.skillLeadOf = (pod) => (pod === "review" ? "review-reviewer1@shop" : null);
  const { d } = make(w, { roster });
  await d.check();
  const review = () => w.active().filter((j) => /--pod review/.test(j.specYaml)).map((j) => j.targetSession);
  assert.deepEqual(review(), ["review-reviewer1@shop"], "the current writer's duty kept; the removed seat's stopped");
  assert.equal(w.jobs.find((j) => j.jobId === "wd-review-lead@shop").state, "stopped");
  assert.ok(!w.skillCalls.some((c) => c.args.includes("review")), "no setup: the pod already has its writer's duty");
  assert.equal(d.status()["post:01SHOP\nreview"].state, "present");
  // A person's own duty for a seat in the pod comes before Studio's: adopted, and Studio's for the other seat is the one retired.
  const p = world({ jobs: [post("review-reviewer1@shop", "2026-12-06T00:00:00Z"), { ...post("review-reviewer2@shop", "2026-12-01T00:00:00Z"), registeredBySession: "avery" }] });
  const m = make(p, { roster });
  await m.d.check();
  assert.deepEqual(p.active().filter((j) => /--pod review/.test(j.specYaml)).map((j) => j.targetSession), ["review-reviewer2@shop"]);
});

test("a pre-Press team reminder is never moved to Studio; the post is registered beside it for the skill to retire", async () => {
  const team = { jobId: "wd-team", targetSession: "booking-lead@shop", specYaml: `message: "node ${SKILL} draft team --pod booking"`, registeredBySession: "booking-lead@shop", registeredByGeneration: 2, registeredAt: new Date(T0).toISOString() };
  const w = world({ jobs: [team] }), { d } = make(w);
  await d.check();
  assert.equal(w.jobs.find((j) => j.jobId === "wd-team").registeredBySession, "booking-lead@shop");
  assert.ok(!w.jobs.some((j) => /draft team/.test(j.specYaml) && j.registeredBySession === REGISTRAR), "no Studio copy of the team reminder");
  assert.equal(w.active().filter((j) => /draft post --pod booking/.test(j.specYaml)).length, 1);
});

test("a duty a person stopped stays off, across a restart; one Studio stopped (with its reason) doesn't count", async () => {
  const stoppedBy = (jobId, spec, terminalReason) => ({ jobId, state: "stopped", terminalReason, targetSession: "booking-lead@shop", specYaml: `message: "node ${SKILL} ${spec}"`,
    registeredBySession: REGISTRAR, registeredAt: new Date(T0 - 86400_000).toISOString() });
  const w = world({ jobs: [stoppedBy("wd-p", "draft post --pod booking", "operator_stopped"), stoppedBy("wd-f", "draft front-page --tz UTC", "operator_stopped")] });
  const { d } = make(w);
  await d.check();
  assert.equal(w.active().length, 0);
  assert.equal(d.status()["post:01SHOP\nbooking"].state, "opted-out");
  assert.equal(d.status()["front"].state, "opted-out");
  await make(w).d.check();   // a restart
  assert.equal(w.active().length, 0);
  assert.equal(w.skillCalls.length, 0);
  const w2 = world({ jobs: [stoppedBy("wd-p", "draft post --pod booking", "the booking team's lead is now booking-dev@shop")] });
  await make(w2).d.check();
  assert.equal(w2.active().filter((j) => /draft post --pod booking/.test(j.specYaml)).length, 1, "Studio's own stop isn't an opt-out");
});

test("unreadable stopped duties register nothing; the next check does", async () => {
  const w = world();
  const rig0 = w.rig; let fail = true;
  w.rig = async (args, o) => (fail && args.includes("--all") ? { code: 1, out: "", err: "too big" } : rig0(args, o));
  const d2 = pressDuties({ readRoster: async () => [...KERNEL, ...SHOP], rig: (a, o) => w.rig(a, o), skill: w.skill, cfg: {}, env: { PATH: "/bin" }, log: () => {}, now: () => T0,
    readFile: () => SRC, findSkill: () => SKILL, tmpdir: () => os.tmpdir() });
  await d2.check();
  assert.equal(w.active().length, 0);
  assert.equal(d2.status()["post:01SHOP\nbooking"].state, "unread");
  fail = false;
  await d2.check();
  assert.equal(w.active().length, 2);
});

test("two triggers at once run one check", async () => {
  const w = world(), { d } = make(w);
  const [a, b] = [d.check(), d.check()];
  assert.equal(a, b);
  await a;
  assert.equal(w.skillCalls.length, 2);
  assert.equal(w.active().length, 2);
});

test("no skill, or one without --registered-by: nothing registered, and a later check registers once it arrives", async () => {
  const w = world();
  let at = null;
  const d = pressDuties({ readRoster: async () => SHOP, rig: w.rig, skill: w.skill, cfg: {}, log: () => {}, readFile: () => SRC, findSkill: () => at, now: () => T0 });
  await d.check();
  assert.equal(w.skillCalls.length, 0);
  assert.equal(d.status()["front"].state, "no-skill");
  const old = world(), d2 = make(old, { src: "an older skill" }).d;
  await d2.check();
  assert.equal(old.skillCalls.length, 0);
  at = SKILL; await d.check();
  assert.equal(w.active().length, 2);
});

test("pressDuties: false in the config turns it off", async () => {
  const w = world(), { d } = make(w, { cfg: { pressDuties: false } });
  await d.check(); d.start(); d.stop();
  assert.ok(w.calls.every((c) => c.args[1] === "list"), "nothing registered or stopped: there was nothing of Studio's");
  assert.equal(w.skillCalls.length, 0);
});

test("the front page's lead: the config's lead when it leads a team here, else the oldest rig's first pod lead", () => {
  const teams = teamsOf([...KERNEL, node("01B", "beta", "zeta.lead"), node("01A", "alpha", "web.lead"), node("01A", "alpha", "api.lead"), node("01A", "alpha", "api.dev")]);
  assert.deepEqual(teams.map((t) => t.lead).sort(), ["api-lead@alpha", "web-lead@alpha", "zeta-lead@beta"]);
  assert.equal(frontLeadOf(teams), "api-lead@alpha");
  assert.equal(frontLeadOf(teams, "zeta-lead@beta"), "zeta-lead@beta");
  assert.equal(frontLeadOf(teams, "advisor-lead@kernel"), "api-lead@alpha", "a kernel seat never leads");
  assert.deepEqual(teamsOf([node("01A", "alpha", "ops.lead", { nodeKind: "infrastructure" }), node("01A", "alpha", "ops.impl"), node("01A", "alpha", "ops.qa")]), [], "a lead seat that isn't an agent: no team (the skill would pick it)");
  assert.deepEqual(teamsOf([node("01A", "alpha", "solo.agent")]), [{ rigId: "01A", pod: "solo", lead: "solo-agent@alpha" }], "a one-seat pod is led by its seat");
});

test("the skill: the override, then Core's plugin folder, then OPENRIG_HOME's plugin copy, then ~/.openrig", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "press-skill-"));
  try {
    const put = (p) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, SRC); return p; };
    const rel = "skills/digests/scripts/digests.mjs";
    const own = put(path.join(dir, "own", "digests.mjs")), core = put(path.join(dir, "core", rel)), home = put(path.join(dir, "home", "plugins/openrig-core", rel));
    const dflt = put(path.join(dir, "user", ".openrig", "plugins/openrig-core", rel));
    assert.equal(findSkill({ STUDIO_DIGESTS_SKILL: own, OPENRIG_CORE_PLUGIN_DIR: path.join(dir, "core") }), own);
    assert.equal(findSkill({ STUDIO_DIGESTS_SKILL: path.join(dir, "missing.mjs"), OPENRIG_CORE_PLUGIN_DIR: path.join(dir, "core") }), null, "a set override is the only answer");
    assert.equal(findSkill({ OPENRIG_CORE_PLUGIN_DIR: path.join(dir, "core"), OPENRIG_HOME: path.join(dir, "home") }), core);
    assert.equal(findSkill({ OPENRIG_CORE_PLUGIN_DIR: path.join(dir, "nothing"), OPENRIG_HOME: path.join(dir, "home") }), home);
    assert.equal(findSkill({}, undefined, path.join(dir, "user")), dflt);
    assert.equal(findSkill({}, undefined, path.join(dir, "nobody")), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("Core's roster: every rig but the kernel in all-rigs mode, the lead's rig otherwise; an unread rig is an unread roster", async () => {
  const rigs = [{ rigId: "01KERNEL", rigName: "kernel" }, { rigId: "01SHOP", rigName: "shop" }, { rigId: "01TOYS", rigName: "toys" }, { rigId: "01OLD", rigName: "old", isArchived: true }];
  const byRig = { "01KERNEL": KERNEL, "01SHOP": SHOP, "01TOYS": [node("01TOYS", "toys", "studio.lead")] };
  let fail = null;
  const asked = [];
  const daemon = async (p) => { asked.push(p); if (p === "/api/ps") return { status: 200, body: rigs }; const id = decodeURIComponent(p.split("/")[3]); return id === fail ? { status: 503, body: null } : { status: 200, body: byRig[id] ?? [] }; };
  const all = await coreRoster(daemon, { agentRigs: "all" });
  assert.deepEqual([...new Set(all.map((n) => n.rigName))], ["shop", "toys"]);
  assert.ok(!asked.some((p) => p.includes("01KERNEL") || p.includes("01OLD")));
  assert.deepEqual([...new Set((await coreRoster(daemon, { lead: "booking-lead@shop" })).map((n) => n.rigName))], ["shop"]);
  assert.deepEqual(await coreRoster(daemon, {}), [], "no lead and not all rigs: no team in scope");
  fail = "01TOYS"; assert.equal(await coreRoster(daemon, { agentRigs: "all" }), null);
});

test("the registrar's environment drops seat identity and names the registrar", () => {
  const e = envAs("openrig-studio", { PATH: "/bin", OPENRIG_NODE_ID: "a", RIGGED_NODE_ID: "b", RIGGED_SESSION_NAME: "c", OPENRIG_OCCUPANT_GENERATION: "4", OPENRIG_SESSION_NAME: "x@y", OPENRIG_RIG_BIN: "/opt/rig" });
  assert.deepEqual(e, { PATH: "/bin", OPENRIG_SESSION_NAME: "openrig-studio", OPENRIG_RIG_BIN: "/opt/rig", RIG_BIN: "/opt/rig" });
});

test("the host carries the duties but a host built for a test never starts them", async () => {
  const { createHost } = await import("../server/host.mjs");
  const fetchImpl = async () => new Response("{}", { status: 404 });
  const h = await createHost({ port: 0, frontDoor: "desk", daemon: "http://daemon.invalid", owner: { name: "Rosa" }, roots: {}, apps: [], origins: [], people: {} }, { fetchImpl, addHuman: async () => {} });
  assert.equal(typeof h.pressDuties.start, "function");
  assert.deepEqual(h.pressDuties.status(), {});
  h.close();
});

// The Press by default: Home says what a person turned off, and its Turn it on registers those duties again. A stop
// made after that is a new job's and stays off.
test("off() names what a person stopped; turnOn() registers it again, and a later stop stays off", async () => {
  const stoppedBy = (jobId, spec) => ({ jobId, state: "stopped", terminalReason: "operator_stopped", targetSession: "booking-lead@shop", specYaml: `message: "node ${SKILL} ${spec}"`,
    registeredBySession: REGISTRAR, registeredAt: new Date(T0 - 86400_000).toISOString() });
  const w = world({ jobs: [stoppedBy("wd-p", "draft post --pod booking"), stoppedBy("wd-f", "draft front-page --tz UTC")] });
  const { d } = make(w);
  assert.equal(d.off(), null, "nothing known before a check");
  await d.check();
  assert.deepEqual(d.off(), { posts: [{ pod: "booking", lead: "booking-lead@shop" }], front: true });
  const r = await d.turnOn();
  assert.deepEqual(r, { ok: true, on: ["post:01SHOP\nbooking", "front"] });
  assert.equal(w.active().length, 2); assert.deepEqual(d.off(), { posts: [], front: false });
  assert.ok(w.active().every((j) => j.registeredBySession === REGISTRAR));
  // The person stops the post again: it stays off, even on this same Studio (the earlier Turn it on covered only the earlier stop).
  const post = w.active().find((j) => /draft post/.test(j.specYaml));
  await w.rig(["watchdog", "stop", post.jobId]);
  post.registeredAt = new Date(T0).toISOString();
  await d.check(); await make(w).d.check();
  assert.equal(w.active().filter((j) => /draft post/.test(j.specYaml)).length, 0, "a later stop is kept");
  assert.equal(await d.turnOn().then((x) => x.ok), true, "and Turn it on works again");
});

test("turnOn() with nothing off does nothing; with pressDuties off it says no", async () => {
  const w = world(), { d } = make(w);
  await d.check();
  const calls = w.skillCalls.length;
  assert.deepEqual(await d.turnOn(), { ok: true, on: [] }); assert.equal(w.skillCalls.length, calls);
  assert.deepEqual(await make(world(), { cfg: { pressDuties: false } }).d.turnOn(), { ok: false, on: [] });
});

test("after Turn it on, a later stop stays off even when this same Studio checks the team again (its lead changed)", async () => {
  const stoppedBy = (jobId, spec) => ({ jobId, state: "stopped", terminalReason: "operator_stopped", targetSession: "booking-lead@shop", specYaml: `message: "node ${SKILL} ${spec}"`,
    registeredBySession: REGISTRAR, registeredAt: new Date(T0 - 86400_000).toISOString() });
  const w = world({ jobs: [stoppedBy("wd-p", "draft post --pod booking")] });
  const { d, r } = make(w, { src: SRC + " settleWriterPost" });
  await d.check(); await d.turnOn();
  const post = w.active().find((j) => /draft post/.test(j.specYaml));
  assert.ok(post, "on again");
  await w.rig(["watchdog", "stop", post.jobId]); post.registeredAt = new Date(T0).toISOString();
  r.nodes = [...KERNEL, node("01SHOP", "shop", "booking.dev"), node("01SHOP", "shop", "booking.ops")];   // no booking-lead seat now
  await d.check();
  assert.equal(w.active().filter((j) => /draft post/.test(j.specYaml)).length, 0, "the person's later stop holds");
  assert.equal(d.status()["post:01SHOP\nbooking"].state, "opted-out");
});

// The operator started an adapted team with `rig up` itself, and its duties waited for the next
// 10-minute check while the operator had already said the Press was on. The host passes each roster read's rigs: a new one checks now.
test("a rig the roster lists for the first time runs a check at once; only while checks run; the first read only remembers", async () => {
  let reads = 0;
  const d = pressDuties({ readRoster: async () => { reads++; return null; }, rig: async () => ({ code: 1, out: "", err: "" }), skill: async () => ({ code: 1, out: "", err: "" }),
    cfg: {}, log: () => {}, everyMs: 3_600_000, findSkill: () => null });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  d.noticeRigs(["kernel", "starter"]); await settle();
  assert.equal(reads, 0, "no checks before start (a test's host, pressDuties: false)");
  d.start(); await settle(); assert.equal(reads, 1, "the start's own check");
  d.noticeRigs(["kernel"]); await settle(); assert.equal(reads, 1, "the first read only remembers");
  d.noticeRigs(["kernel"]); await settle(); assert.equal(reads, 1, "nothing new");
  d.noticeRigs(["kernel", "starter"]); await settle(); assert.equal(reads, 2, "a new rig: a check now");
  d.noticeRigs(["starter", "kernel"]); await settle(); assert.equal(reads, 2, "the same rigs in another order: nothing");
  d.stop();
  d.noticeRigs(["kernel", "starter", "bakery"]); await settle(); assert.equal(reads, 2, "stopped: no checks");
});

// ---- journals: each workstream with a lead here has its daily journal duty ----
const JSRC = `${SRC} export function journalDue() {}`;
const journals = (w) => w.active().filter((j) => /draft journal/.test(j.specYaml ?? ""));

test("a workstream with a lead here gets one journal duty for that lead; a lead who isn't here gets none, and says so", async () => {
  const w = world(), { d } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }, { id: "advice", coordinator: "advisor-lead@kernel" }, { id: "away", coordinator: "someone@elsewhere" }, { id: "nolead" }] });
  await d.check();
  assert.deepEqual(journals(w).map((j) => [j.targetSession, j.registeredBySession, /draft journal (\S+) /.exec(j.specYaml)[1]]),
    [["booking-lead@shop", REGISTRAR, "launch"], ["advisor-lead@kernel", REGISTRAR, "advice"]]);
  assert.ok(w.skillCalls.some((c) => c.args.join(" ") === `setup --workstream launch --lead booking-lead@shop --studio /studio-ui --config /studio-ui.json --registered-by ${REGISTRAR} --register`));
  assert.deepEqual([d.status()["journal:launch"].state, d.status()["journal:away"].state, d.status()["journal:nolead"].state], ["registered", "no-lead", "no-lead"]);
  const before = w.skillCalls.length;
  await d.check();
  assert.equal(w.skillCalls.length, before, "a second check registers nothing");
  assert.equal(journals(w).length, 2);
});

test("a journal duty that exists is kept, whoever registered it; a skill that doesn't time journals registers none", async () => {
  const w = world({ jobs: [{ jobId: "wd-1", specYaml: `message: "node ${SKILL} draft journal launch"`, targetSession: "booking-lead@shop", registeredBySession: "booking-lead@shop", registeredByGeneration: "g1" }] });
  const { d } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(journals(w).length, 1); assert.equal(d.status()["journal:launch"].state, "present");
  const w2 = world(), { d: d2 } = make(w2, { streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d2.check();
  assert.equal(journals(w2).length, 0); assert.equal(d2.status()["journal:launch"].state, "no-skill");
});

test("a new lead takes the journal over: Studio's own duty for the former lead is stopped once the new one is in", async () => {
  const w = world(), { d, r } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  r.streams = [{ id: "launch", coordinator: "booking-dev@shop" }];
  await d.check();
  assert.deepEqual(journals(w).map((j) => j.targetSession), ["booking-dev@shop"]);
  assert.match(w.jobs.find((j) => j.targetSession === "booking-lead@shop" && /journal/.test(j.specYaml)).terminalReason, /lead is now booking-dev@shop/);
});

test("a retired workstream's own journal duty is stopped; one a person stopped stays off", async () => {
  const w = world(), { d, r } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  r.streams = [];
  await d.check();
  assert.equal(journals(w).length, 0);
  assert.match(w.jobs.find((j) => /journal launch/.test(j.specYaml)).terminalReason, /retired/);
  const w2 = world({ jobs: [{ jobId: "wd-9", state: "stopped", terminalReason: "operator_stopped", registeredAt: "2026-12-06T00:00:00Z", specYaml: `message: "node ${SKILL} draft journal launch"`, targetSession: "booking-lead@shop" }] });
  const { d: d2 } = make(w2, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d2.check();
  assert.equal(journals(w2).length, 0); assert.equal(d2.status()["journal:launch"].state, "opted-out");
});

test("a workstream whose lead is taken off stops Studio's own journal duty: the page says no journal is written, so none is asked for", async () => {
  const w = world(), { d, r } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(journals(w).length, 1);
  r.streams = [{ id: "launch", coordinator: null }];
  await d.check();
  assert.equal(journals(w).length, 0);
  assert.match(w.jobs.find((j) => /journal launch/.test(j.specYaml)).terminalReason, /has no lead now/);
  assert.equal(d.status()["journal:launch"].state, "no-lead");
});

test("a workstream retired while Studio was restarting: the new Studio stops its journal duty, read from the watchdog, not from memory", async () => {
  const w = world(), { d } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(journals(w).length, 1);
  const { d: again } = make(w, { src: JSRC, streams: [] });   // a fresh Studio process: nothing in memory
  await again.check();
  assert.equal(journals(w).length, 0);
  assert.match(w.jobs.find((j) => /journal launch/.test(j.specYaml)).terminalReason, /retired/);
});

test("a registry that can't be read stops no journal duty; a duty someone else registered is never Studio's to stop", async () => {
  const w = world({ jobs: [{ jobId: "wd-2", specYaml: `message: "node ${SKILL} draft journal ops"`, targetSession: "booking-lead@shop", registeredBySession: "booking-lead@shop", registeredByGeneration: "g1" }] });
  const { d, r } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(journals(w).length, 2, "launch's is registered; ops' (a seat's own) is kept though no workstream ops is listed");
  r.unread = true; r.streams = [];
  await d.check();
  assert.equal(journals(w).length, 2, "an unread registry: nothing stopped");
});

test("a journal duty another Studio on this machine set up (its own --config) is never this one's to stop, even for a workstream this one doesn't have", async () => {
  const other = { jobId: "wd-other", specYaml: `message: "node ${SKILL} draft journal night-shift --config /other/studio-ui.json"`, targetSession: "shift-lead@other", registeredBySession: REGISTRAR };
  const w = world({ jobs: [other] }), { d } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(w.jobs.find((j) => j.jobId === "wd-other").state, "active", "another host's duty stays");
  assert.ok(journals(w).some((j) => /draft journal launch --config \/studio-ui\.json/.test(j.specYaml)), "this host's own was registered");
});

test("a lead changed to a person (or a seat on another machine) stops Studio's own journal duty, with that reason", async () => {
  const w = world(), { d, r } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-lead@shop" }] });
  await d.check();
  assert.equal(journals(w).length, 1);
  r.streams = [{ id: "launch", coordinator: "maya@external" }];
  await d.check();
  assert.equal(journals(w).length, 0, "no seat here keeps writing it");
  assert.match(w.jobs.find((j) => /journal launch/.test(j.specYaml)).terminalReason, /lead \(maya@external\) isn't an agent here/);
  assert.equal(d.status()["journal:launch"].state, "no-lead");
});

test("a new lead: another Studio's duty for the same workstream stays; an old lead's own duty isn't 'present' for the new lead", async () => {
  const other = { jobId: "wd-other", specYaml: `message: "node ${SKILL} draft journal launch --config /other/studio-ui.json"`, targetSession: "booking-lead@shop", registeredBySession: REGISTRAR };
  const own = { jobId: "wd-own", specYaml: `message: "node ${SKILL} draft journal launch"`, targetSession: "booking-lead@shop", registeredBySession: "booking-lead@shop", registeredByGeneration: "g1" };
  const w = world({ jobs: [other, own] }), { d } = make(w, { src: JSRC, streams: [{ id: "launch", coordinator: "booking-dev@shop" }] });
  await d.check();
  assert.ok(journals(w).some((j) => j.targetSession === "booking-dev@shop" && j.registeredBySession === REGISTRAR), "the new lead gets Studio's duty");
  assert.equal(w.jobs.find((j) => j.jobId === "wd-other").state, "active", "another Studio's duty is that Studio's");
  assert.equal(w.jobs.find((j) => j.jobId === "wd-own").state, "active", "a seat's own duty is the seat's to stop");
});

test("a location with only its kernel still gets the journal duty of a workstream its Advisor leads", async () => {
  const w = world(), { d } = make(w, { roster: [...KERNEL], src: JSRC, streams: [{ id: "advice", coordinator: "advisor-lead@kernel" }] });
  await d.check();
  assert.deepEqual(journals(w).map((j) => j.targetSession), ["advisor-lead@kernel"]);
  assert.equal(w.active().filter((j) => /draft (post|front-page)/.test(j.specYaml ?? "")).length, 0, "no team: no post or front page");
});

// press.enabled false reaches this host as pressDuties: false. A new pressDuties() over the same watchdog is a daemon restart.
const reminder = (jobId, registeredBySession, extra = {}) => ({ jobId, targetSession: "booking-lead@shop",
  specYaml: `message: "node ${SKILL} draft post --pod booking"`, registeredBySession, registeredAt: new Date(T0 - 1000).toISOString(), ...extra });
const OFF = { pressDuties: false };

test("off after a restart stops only Studio's own active reminders, with a reason, and keeps their history", async () => {
  const w = world(), on = make(w);
  await on.d.check();
  w.jobs.push({ policy: "periodic-reminder", state: "active", registeredByGeneration: null, intervalSeconds: 3600, ...reminder("wd-person", "human@external") },
    { policy: "periodic-reminder", state: "active", registeredByGeneration: "g1", intervalSeconds: 3600, ...reminder("wd-seat", "booking-lead@shop") },
    { policy: "periodic-reminder", state: "active", registeredByGeneration: null, intervalSeconds: 3600, ...reminder("wd-other-studio", REGISTRAR,
      { specYaml: `message: "node ${SKILL} draft post --pod booking --config /elsewhere/studio-ui.json"` }) });
  const before = w.jobs.length;
  await make(w, { cfg: OFF }).d.check();
  assert.deepEqual(w.active().map((j) => j.jobId).sort(), ["wd-other-studio", "wd-person", "wd-seat"]);
  const stoppedNow = w.jobs.filter((j) => j.state === "stopped");
  assert.equal(stoppedNow.length, 2);
  assert.ok(stoppedNow.every((j) => /press\.enabled/.test(j.terminalReason)));
  assert.equal(w.jobs.length, before, "nothing removed, nothing registered");
  assert.equal(w.skillCalls.length, 2);
});

test("on again after a restart sets the duties up once, without duplicates", async () => {
  const w = world();
  await make(w).d.check();
  await make(w, { cfg: OFF }).d.check();
  assert.equal(w.active().length, 0);
  await make(w).d.check();
  await make(w).d.check();
  assert.equal(w.active().length, 2);
  assert.equal(w.skillCalls.length, 4);
});

test("a reminder a person stopped stays off through off, on and restarts", async () => {
  const w = world();
  await make(w).d.check();
  const post = w.active().find((j) => /draft post/.test(j.specYaml));
  await w.rig(["watchdog", "stop", post.jobId]);
  await make(w, { cfg: OFF }).d.check();
  await make(w).d.check();
  assert.deepEqual(w.active().map((j) => /draft front-page/.test(j.specYaml)), [true]);
});

test("off: a stop the watchdog refuses is tried again at the next check", async () => {
  const w = world({ jobs: [reminder("wd-1", REGISTRAR)] });
  w.stopFails.add("wd-1");
  const { d, logs } = make(w, { cfg: OFF });
  await d.check();
  assert.equal(w.active().length, 1);
  assert.match(logs.join("\n"), /couldn't be stopped/);
  w.stopFails.clear();
  await d.check();
  assert.equal(w.active().length, 0);
});

// The reminder's stored message names the Studio it belongs to the way the digests skill writes it: --config <shellWord(path)>, then "," or ".".
const forConfig = (jobId, path, registeredBySession = REGISTRAR) => ({ policy: "periodic-reminder", state: "active", registeredByGeneration: null, intervalSeconds: 3600,
  jobId, targetSession: "booking-lead@shop", registeredBySession, registeredAt: new Date(T0 - 1000).toISOString(),
  specYaml: `policy: periodic-reminder\nmessage: ${JSON.stringify(`Write today's post (digests skill): node ${SKILL} draft post --pod booking --config ${shellWord(path)}, then node ${SKILL} write post <draft> --config ${shellWord(path)}.`)}\n` });

for (const [name, mine, other] of [
  ["a path that is only a prefix of another Studio's", "/srv/studio.json", "/srv/studio.json.other"],
  ["a path with an apostrophe", "/srv/o'brien/studio.json", "/srv/o'brien/studio.json2"],
  ["a path with a backslash", "C:\\srv\\studio.json", "C:\\srv\\studio.json.bak"],
  ["a path with spaces", "/srv/my studio/studio.json", "/srv/my studio/studio.json x"],
  ["a plain path", "/srv/studio-ui.json", "/srv/other.json"],
  ["a path quoting this one's --config inside it", "/srv/s.json", "/x --config /srv/s.json gives "],
  ["a path quoting it with an apostrophe", "/srv/s.json", "/o'x --config /srv/s.json, then "],
]) {
  test(`off stops this Studio's reminder and not another's: ${name}`, async () => {
    const w = world({ jobs: [forConfig("wd-mine", mine), forConfig("wd-other", other)] });
    await make(w, { cfg: OFF, configFile: mine }).d.check();
    assert.deepEqual(w.active().map((j) => j.jobId), ["wd-other"]);
  });
}

test("off: a reminder naming no --config is this Studio's, one naming this Studio's own is stopped", async () => {
  const w = world({ jobs: [reminder("wd-bare", REGISTRAR), forConfig("wd-mine", "/srv/my studio/s.json")] });
  await make(w, { cfg: OFF, configFile: "/srv/my studio/s.json" }).d.check();
  assert.equal(w.active().length, 0);
});

test("off: after a refused stop and a good retry, status() no longer says the reminder was kept", async () => {
  const w = world({ jobs: [reminder("wd-1", REGISTRAR)] });
  w.stopFails.add("wd-1");
  const { d } = make(w, { cfg: OFF });
  await d.check();
  assert.equal(d.status().off?.state, "kept");
  w.stopFails.clear();
  await d.check();
  assert.equal(w.active().length, 0);
  assert.equal("off" in d.status(), false);
});

// The journal's sentence is "<cmd> --config <path> gives your notes; ..., then <S> write journal <page> --config <path>." (digests.mjs reminder()):
// a "." or "," right after the path belongs to another Studio's path, never to the sentence, except the final "." and ", write" / ", then".
const journalFor = (jobId, path) => ({ ...forConfig(jobId, path),
  specYaml: `policy: periodic-reminder\nmessage: ${JSON.stringify(`Write today's ops journal in the Press (digests skill): node ${SKILL} draft journal ops --config ${shellWord(path)} gives your notes; write the page, then node ${SKILL} write journal <your page> --config ${shellWord(path)}.`)}\n` });
for (const [name, other] of [["ending in a period", "/srv/studio.json."], ["ending in a comma", "/srv/studio.json,"]]) {
  for (const [kind, make_] of [["journal", journalFor], ["post", forConfig]]) {
    test(`off keeps another Studio's ${kind} reminder whose config path is ${name}`, async () => {
      const w = world({ jobs: [make_("wd-mine", "/srv/studio.json"), make_("wd-other", other)] });
      await make(w, { cfg: OFF, configFile: "/srv/studio.json" }).d.check();
      assert.deepEqual(w.active().map((j) => j.jobId), ["wd-other"]);
    });
  }
}

test("off: after an unreadable watchdog list and a good retry, status() no longer says the watchdog is unread", async () => {
  const w = world({ jobs: [reminder("wd-1", REGISTRAR)], listFails: 1 });
  const { d } = make(w, { cfg: OFF });
  await d.check();
  assert.equal(d.status().watchdog?.state, "unread");
  assert.equal(w.active().length, 1);
  await d.check();
  assert.equal(w.active().length, 0);
  assert.notEqual(d.status().watchdog?.state, "unread");
});

// Every Press reminder as the skill itself words it (digests.mjs reminder()): a wording change there that "off" can't read fails here.
for (const [name, template] of [
  ["post", { kind: "post", name: "booking" }],
  ["post with --folder", { kind: "post", name: "booking", folder: "/srv/editions" }],
  ["another rig's post", { kind: "post", name: "crew", team: { pod: "crew", rig: "far", host: "vm1" } }],
  ["whole rig's post", { kind: "post", name: WHOLE_RIG, team: { pod: WHOLE_RIG, rig: "yard", host: null } }],
  ["team digest", { kind: "team", name: "booking" }],
  ["journal", { kind: "journal", name: "ops" }],
  ["front page", { kind: "front-page", name: "UTC" }],
]) {
  test(`off reads the skill's own ${name} reminder`, async () => {
    const mine = "/srv/my studio/o'brien.json";
    const job = (jobId, config) => ({ ...forConfig(jobId, config), specYaml: skillReminder({ ...template, lead: "booking-lead@shop", me: REGISTRAR, specDir: os.tmpdir(), config }).yaml });
    const w = world({ jobs: [job("wd-mine", mine), job("wd-other", `${mine}.other`)] });
    await make(w, { cfg: OFF, configFile: mine }).d.check();
    assert.deepEqual(w.active().map((j) => j.jobId), ["wd-other"]);
  });
}

test("off: \"--config\" written in the skill's own path doesn't hide this Studio's reminder", async () => {
  const job = forConfig("wd-mine", "/srv/my studio/s.json");
  job.specYaml = job.specYaml.replaceAll(SKILL, "/tmp/--config 'bogus/digests/scripts/digests.mjs");
  const w = world({ jobs: [job] });
  await make(w, { cfg: OFF, configFile: "/srv/my studio/s.json" }).d.check();
  assert.equal(w.active().length, 0);
});

// A Studio app's own rig (Rig Architect's architect: pod architect, member lead, declared role studio-app in its spec) is none of the
// person's teams, like the kernel: no post duty, and never the front page's writer, even though its seat is a <pod>-lead.
test("a rig that declares itself a Studio app's own gets no post and never takes the front page", async () => {
  const ARCH = [node("01AAARCH", "rig-architect", "architect.lead", { role: APP_AGENT_ROLE })];
  // The starter shape: no <pod>-lead seat, so without the marker the architect's lead seat would win the front page.
  const STARTER = [node("01STARTER", "starter", "dev.build"), node("01STARTER", "starter", "dev.review")];
  assert.deepEqual(teamsOf([...KERNEL, ...ARCH, ...STARTER]).map((t) => t.pod), ["dev"]);
  const w = world(), { d } = make(w, { roster: [...KERNEL, ...ARCH, ...STARTER] });
  await d.check();
  const front = w.skillCalls.find((c) => c.args.includes("--front-page"));
  assert.equal(front?.args[front.args.indexOf("--lead") + 1], "dev-review@starter");
  assert.ok(!w.skillCalls.some((c) => c.env?.OPENRIG_SESSION_NAME === "architect-lead@rig-architect"), "nothing set up for the architect");
  assert.ok(!w.active().some((j) => j.targetSession === "architect-lead@rig-architect"));
  // The role is read from the spec, never from the name: the same rig without it is a team as before.
  assert.deepEqual(teamsOf([node("01AAARCH", "rig-architect", "architect.lead")]).map((t) => t.lead), ["architect-lead@rig-architect"]);
});

// The marker is per seat: a person's own team rig that also runs one app seat keeps its pods; only the app seat is left out.
test("a team rig with one app seat stays a team; only the app seat is no team's", () => {
  const MIXED = [node("01MIXED", "shop", "booking.lead"), node("01MIXED", "shop", "booking.dev"), node("01MIXED", "shop", "helper.lead", { role: APP_AGENT_ROLE })];
  assert.deepEqual(teamsOf(MIXED).map((t) => [t.pod, t.lead]), [["booking", "booking-lead@shop"]]);
});

test("Studio's own post and front-page duties for an app's own seat, registered before the Press left it out, are stopped; a person's own reminder for it stays", async () => {
  const MIXED = [node("01MIXED", "shop", "booking.lead"), node("01MIXED", "shop", "booking.dev"), node("01MIXED", "shop", "helper.lead", { role: APP_AGENT_ROLE })];
  const w = world({ jobs: [
    { jobId: "wd-old-post", specYaml: `message: "node ${SKILL} draft post --pod helper"`, targetSession: "helper-lead@shop", registeredBySession: REGISTRAR },
    { jobId: "wd-old-front", specYaml: `message: "node ${SKILL} draft front-page --tz UTC"`, targetSession: "helper-lead@shop", registeredBySession: REGISTRAR },
    { jobId: "wd-person", specYaml: `message: "node ${SKILL} draft post --pod helper"`, targetSession: "helper-lead@shop", registeredBySession: "human-ada@kernel" },
  ] });
  w.stopFails.add("wd-old-front");
  const { d } = make(w, { roster: [...KERNEL, ...MIXED] });
  await d.check();
  const active = () => w.active().map((j) => j.jobId);
  assert.ok(!active().includes("wd-old-post"), "Studio's old post duty for the app seat is stopped");
  assert.ok(active().includes("wd-old-front"), "a refused stop stays for now");
  assert.ok(active().includes("wd-person"), "a person's own reminder is never Studio's to stop");
  assert.match(w.jobs.find((j) => j.jobId === "wd-old-post").terminalReason, /helper-lead@shop is a Studio app's own agent/);
  w.stopFails.delete("wd-old-front");
  await d.check();   // not settled, so the next check tries again
  assert.ok(!active().includes("wd-old-front"));
  assert.ok(active().includes("wd-person"));
  assert.ok(w.active().some((j) => j.registeredBySession === REGISTRAR && /draft post --pod booking/.test(j.specYaml)), "the rest of the rig is still a team with its post");
  assert.ok(!w.active().some((j) => j.registeredBySession === REGISTRAR && j.targetSession === "helper-lead@shop"), "and nothing new for the app seat");
});

// The post, the front page and the stopping of old duties agree on app seats, so no duty is stopped and registered again on every check.
const APP = { role: APP_AGENT_ROLE };
test("the front page never goes to an app's own seat: a marked reviewer is passed over for the pod's own seat", () => {
  const TEAM = [node("01TEAM", "team", "dev.build"), node("01TEAM", "team", "dev.review", APP)];
  assert.equal(frontWriterOf(TEAM), "dev-build@team");
  assert.equal(frontWriterOf([...KERNEL, ...TEAM]), "operator-agent@kernel", "with a kernel, its operator, as for any team with no reviewer");
});

test("a pod whose lead seat is an app's own agent has no post duty: the digests skill would register it for that seat, not another", async () => {
  const TEAM = [node("01TEAM", "team", "dev.lead", APP), node("01TEAM", "team", "dev.build"), node("01TEAM", "team", "dev.review")];
  assert.deepEqual(teamsOf(TEAM), [], "no team picks dev-build while the skill would pick dev-lead");
  const FIRST = [node("01TEAM", "team", "dev.helper", APP), node("01TEAM", "team", "dev.build")];
  assert.deepEqual(teamsOf(FIRST), [], "no lead seat: the skill's first seat is the app's, so no post either");
  const w = world(), { d, logs } = make(w, { roster: [...KERNEL, ...SHOP, ...TEAM] });
  w.skillLeadOf = (pod) => (pod === "dev" ? "dev-lead@team" : undefined);
  await d.check();
  assert.ok(!w.skillCalls.some((c) => c.args.includes("--pod") && c.args[c.args.indexOf("--pod") + 1] === "dev"), "setup never runs for that pod");
  assert.ok(!w.active().some((j) => /draft post --pod dev(?![\w.-])/.test(j.specYaml)), "and no post duty exists for it");
  assert.equal(d.status()["post:01TEAM\ndev"].state, "no-lead");
  assert.ok(logs.some((l) => /dev: the seat that would write its post, dev-lead@team, is a Studio app's own agent, so no post duty/.test(l)));
  assert.ok(w.active().some((j) => /draft post --pod booking/.test(j.specYaml)), "another team's post is untouched");
});

test("two checks in a row stop nothing and register nothing again, with app seats as a pod's lead and as their own rig", async () => {
  const TEAM = [node("01TEAM", "team", "dev.lead", APP), node("01TEAM", "team", "dev.build"), node("01TEAM", "team", "dev.review")];
  const ARCH = [node("01AAARCH", "rig-architect", "architect.lead", APP)];
  const w = world(), { d } = make(w, { roster: [...KERNEL, ...SHOP, ...TEAM, ...ARCH] });
  w.skillLeadOf = (pod) => (pod === "dev" ? "dev-lead@team" : undefined);   // the real skill's leadOf: the pod's dev-lead seat, role unread
  await d.check();
  const stops = () => w.calls.filter((c) => c.args[1] === "stop").length, regs = () => w.skillCalls.length + w.calls.filter((c) => c.args[1] === "register").length;
  const [s1, r1] = [stops(), regs()];
  await d.check(); await d.check();
  assert.equal(stops(), s1, "no stop on a later check");
  assert.equal(regs(), r1, "no registration on a later check");
  assert.ok(!w.active().some((j) => ["dev-lead@team", "architect-lead@rig-architect"].includes(j.targetSession)), "no duty for any app seat");
});

test("a seat that stops being an app's own agent gets its team's post and front page back at the next check, with no restart", async () => {
  const w = world(), { d, r } = make(w);
  await d.check();
  const forLead = () => w.active().filter((j) => j.registeredBySession === REGISTRAR && j.targetSession === "booking-lead@shop").map((j) => (/front-page/.test(j.specYaml) ? "front" : "post")).sort();
  assert.deepEqual(forLead(), ["front", "post"]);
  r.nodes = [...KERNEL, node("01SHOP", "shop", "booking.lead", APP), node("01SHOP", "shop", "booking.dev")];
  await d.check();
  assert.deepEqual(forLead(), [], "marked: both stop");
  r.nodes = [...KERNEL, ...SHOP];
  await d.check();
  assert.deepEqual(forLead(), ["front", "post"], "unmarked: both come back");
});
