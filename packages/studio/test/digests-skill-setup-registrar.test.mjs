import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../daemon/assets/plugins/openrig-core/skills/digests/scripts/digests.mjs", import.meta.url));
const lead = "workshop-lead@team";
function fixture(t, jobs = [], configName = "studio.json") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "press-registrar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, "jobs.json"), rig = path.join(dir, "rig"), config = path.join(dir, configName);
  // jobs(config): jobs whose specs name the --config this fixture's setup runs with.
  fs.writeFileSync(data, JSON.stringify(typeof jobs === "function" ? jobs(config) : jobs));
  fs.writeFileSync(rig, `#!${process.execPath}
import fs from "node:fs";
const a = process.argv.slice(2), file = process.env.TEST_JOBS;
const jobs = JSON.parse(fs.readFileSync(file, "utf8")), val = k => a[a.indexOf(k) + 1];
let out;
if (a[0] === "whoami") out = {identity: {sessionName: "${lead}", podNamespace: "workshop"}};
else if (a[0] === "ps") out = [{logicalId: "workshop.lead", canonicalSessionName: "${lead}"}];
else if (a[0] === "watchdog" && a[1] === "list") out = jobs;
else if (a[0] === "watchdog" && a[1] === "register") {
  out = {jobId: "new-" + jobs.length, policy: val("--policy"), state: "active",
    targetSession: val("--target-session"), registeredBySession: process.env.OPENRIG_SESSION_NAME || val("--registered-by"),
    registeredByGeneration: process.env.OPENRIG_SESSION_NAME === "${lead}" ? "lead-generation" : null,
    callerNodeContext: [process.env.OPENRIG_NODE_ID, process.env.RIGGED_NODE_ID, process.env.OPENRIG_OCCUPANT_GENERATION].filter(Boolean),
    intervalSeconds: Number(val("--interval-seconds")), registeredAt: new Date().toISOString(),
    specYaml: fs.readFileSync(val("--spec"), "utf8")};
  jobs.push(out); fs.writeFileSync(file, JSON.stringify(jobs));
} else if (a[0] === "watchdog" && a[1] === "update") {
  out = jobs.find(j => j.jobId === a[2]); if (!out) throw Error("Unknown job");
  out.intervalSeconds = Number(val("--interval-seconds"));
  if (a.includes("--spec")) out.specYaml = fs.readFileSync(val("--spec"), "utf8");
  fs.writeFileSync(file, JSON.stringify(jobs));
} else throw Error("Unexpected command " + a.join(" "));
console.log(JSON.stringify(out));
`, { mode: 0o700 });
  // A .mjs entry makes the adapter independent of the caller's package type.
  fs.renameSync(rig, rig + ".mjs");
  fs.writeFileSync(config, "{}");
  return {
    config,
    jobs: () => JSON.parse(fs.readFileSync(data, "utf8")),
    setup: (...args) => execFileSync(process.execPath, [script, "setup", "--studio", dir,
      "--config", config, "--spec-dir", path.join(dir, "specs"), "--folder", path.join(dir, "editions"),
      "--register", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, OPENRIG_SESSION_NAME: lead, OPENRIG_NODE_ID: "lead-node", RIGGED_NODE_ID: "lead-node", OPENRIG_OCCUPANT_GENERATION: "lead-generation", RIG_BIN: rig + ".mjs", TEST_JOBS: data } }),
  };
}

test("setup can register the post and front page for an installer, without changing their target", t => {
  const f = fixture(t);
  f.setup("--pod", "workshop", "--registered-by", "openrig-studio");
  f.setup("--front-page", "--tz", "UTC", "--registered-by", "openrig-studio");
  assert.equal(f.jobs().length, 2);
  for (const j of f.jobs()) {
    assert.equal(j.registeredBySession, "openrig-studio");
    assert.equal(j.registeredByGeneration, null);
    assert.deepEqual(j.callerNodeContext, [], "the registering subprocess carries no retiring occupant context");
    assert.equal(j.targetSession, lead, "whoami still selects the writer, never the registrar");
  }
});

test("setup without a registrar keeps the registering person's identity", t => {
  const f = fixture(t);
  f.setup("--front-page", "--tz", "UTC");
  assert.equal(f.jobs()[0].registeredBySession, lead);
});

test("setup --workstream keeps an existing journal reminder for that workstream and lead, never doubled", t => {
  const journal = (jobId, o = {}) => ({ jobId, policy: "periodic-reminder", state: "active", targetSession: lead,
    registeredBySession: "openrig-studio", specYaml: 'message: "node /s/digests.mjs draft journal payments --config /c.json"', ...o });
  const f = fixture(t, (config) => [journal("studio-journal", { specYaml: `message: "node /s/digests.mjs draft journal payments --config ${config}, then write journal <your page> --config ${config}."` }),
    journal("other-ws", { specYaml: 'message: "node /s/digests.mjs draft journal payments-2"' }),
    journal("other-lead", { targetSession: "x@yard" }), journal("stopped", { state: "stopped" }),
    journal("other-studio"), journal("longer-config", { specYaml: `message: "node /s/digests.mjs draft journal payments --config ${config}.bak"` })]);
  const out = f.setup("--workstream", "payments", "--lead", lead);
  assert.match(out, /already exists \(studio-journal\); nothing registered/, "another Studio's (another --config) isn't counted");
  assert.equal(f.jobs().length, 6, "nothing registered beside Studio's reminder");
  f.setup("--workstream", "payments-3", "--lead", lead);
  f.setup("--workstream", "payments-3", "--lead", lead);
  assert.equal(f.jobs().filter(j => j.specYaml.includes("draft journal payments-3")).length, 1, "a rerun keeps the reminder it registered");
});

test("setup --workstream registers this Studio's journal beside another Studio's; a seat's own (no --config) is kept", t => {
  const journal = (jobId, specYaml) => ({ jobId, policy: "periodic-reminder", state: "active", targetSession: lead, registeredBySession: "openrig-studio", specYaml });
  const f = fixture(t, [journal("other-studio", 'message: "node /s/digests.mjs draft journal payments --config /other/studio-ui.json"'),
    journal("seat-own", 'message: "node /s/digests.mjs draft journal launch"')]);
  f.setup("--workstream", "payments", "--lead", lead);
  const mine = f.jobs().filter(j => j.specYaml.includes(`draft journal payments --config ${f.config}`));
  assert.equal(mine.length, 1, "this Studio gets its own reminder");
  assert.match(f.setup("--workstream", "launch", "--lead", lead), /already exists \(seat-own\); nothing registered/);
  assert.equal(f.jobs().length, 3);
});

// The Studio setup acts for is the effective one, from --config or, without it, the one the environment names: another Studio's
// journal reminder on this machine isn't this one's, however the Studio was chosen.
test("setup --workstream without --config registers the effective Studio's journal beside another Studio's", t => {
  const journal = (jobId, specYaml) => ({ jobId, policy: "periodic-reminder", state: "active", targetSession: lead, registeredBySession: "openrig-studio", specYaml });
  const f = fixture(t, [journal("other-studio", 'message: "node /s/digests.mjs draft journal payments --config /other/studio-ui.json"')]);
  const dir = path.dirname(f.config);
  execFileSync(process.execPath, [script, "setup", "--studio", dir, "--spec-dir", path.join(dir, "specs"), "--folder", path.join(dir, "editions"),
    "--register", "--workstream", "payments", "--lead", lead], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    // The fixture's Studio in both settings, so a developer's own OPENRIG_STUDIO_UI_DIR can't name another one.
    env: { ...process.env, OPENRIG_STUDIO_UI_CONFIG: f.config, OPENRIG_STUDIO_UI_DIR: dir, OPENRIG_SESSION_NAME: lead, OPENRIG_NODE_ID: "lead-node", RIGGED_NODE_ID: "lead-node",
      OPENRIG_OCCUPANT_GENERATION: "lead-generation", RIG_BIN: path.join(dir, "rig.mjs"), TEST_JOBS: path.join(dir, "jobs.json") } });
  const mine = f.jobs().filter(j => j.jobId !== "other-studio" && /draft journal payments/.test(j.specYaml));
  assert.equal(mine.length, 1, "the effective Studio gets its own reminder");
});

test("setup --workstream keeps the journal reminder it registered when the --config path needs quoting", t => {
  const f = fixture(t, [], `Sam's "Studio".json`);
  f.setup("--workstream", "payments", "--lead", lead);
  assert.match(f.setup("--workstream", "payments", "--lead", lead), /already exists \(new-0\); nothing registered/);
  assert.equal(f.jobs().length, 1, "a rerun keeps the reminder it registered");
  const quoted = (p) => `'${p.replace(/'/g, "'\\''")}'`;
  const bak = fixture(t, (config) => [{ jobId: "bak", policy: "periodic-reminder", state: "active", targetSession: lead,
    specYaml: `message: ${JSON.stringify(`node /s/digests.mjs draft journal payments --config ${quoted(config + ".bak")}.`)}\n` }], `Sam's "Studio".json`);
  bak.setup("--workstream", "payments", "--lead", lead);
  assert.equal(bak.jobs().length, 2, "another config's reminder (a .bak beside it) isn't counted");
  const block = fixture(t, (config) => [{ jobId: "block", policy: "periodic-reminder", state: "active", targetSession: lead,
    specYaml: `message: |\n  node /s/digests.mjs draft journal payments --config ${quoted(config)}\n` }], `Sam's Studio.json`);
  assert.match(block.setup("--workstream", "payments", "--lead", lead), /already exists \(block\); nothing registered/, "a block-scalar spec holds the path as written");
  assert.equal(block.jobs().length, 1);
  const commented = fixture(t, (config) => [{ jobId: "commented", policy: "periodic-reminder", state: "active", targetSession: lead,
    specYaml: `message: ${JSON.stringify(`node /s/digests.mjs draft journal payments --config ${quoted(config)}.`)} # journal\n` }], `Sam's Studio.json`);
  assert.match(commented.setup("--workstream", "payments", "--lead", lead), /already exists \(commented\); nothing registered/, "a trailing YAML comment after the quoted message");
  assert.equal(commented.jobs().length, 1);
});

test("setup --workstream reads a quoted journal reminder's --config decoded: a path with one backslash isn't one with two", t => {
  const quoted = (p) => `'${p.replace(/'/g, "'\\''")}'`;
  const f = fixture(t, (config) => [{ jobId: "one-backslash", policy: "periodic-reminder", state: "active", targetSession: lead,
    specYaml: `message: ${JSON.stringify(`node /s/digests.mjs draft journal payments --config ${quoted(config.replace(/\\\\/, "\\"))}.`)}\n` }], "Studio\\\\files.json");
  f.setup("--workstream", "payments", "--lead", lead);
  assert.equal(f.jobs().length, 2, "another config's reminder (Studio\\files.json) isn't counted for Studio\\\\files.json");
  assert.match(f.setup("--workstream", "payments", "--lead", lead), /already exists \(new-1\); nothing registered/, "a rerun keeps the reminder it registered");
  assert.equal(f.jobs().length, 2);
});

test("stopped handover duties are replaced once; a live duty and its registrar survive reruns and a zone change", t => {
  const stopped = (jobId, command) => ({ jobId, policy: "periodic-reminder", state: "stopped",
    targetSession: lead, registeredBySession: lead, registeredByGeneration: "old-generation",
    terminalReason: "registering generation retired (seat handover)", specYaml: command });
  const f = fixture(t, [stopped("old-post", "digests.mjs draft post --pod workshop"),
    stopped("old-front", "digests.mjs draft front-page --tz UTC")]);
  const post = () => f.setup("--pod", "workshop", "--registered-by", "openrig-studio");
  const front = tz => f.setup("--front-page", "--tz", tz, "--registered-by", "openrig-studio");
  post(); front("UTC");
  const ids = f.jobs().filter(j => j.state === "active").map(j => j.jobId);
  assert.equal(ids.length, 2);
  post(); front("UTC"); front("America/Los_Angeles");
  const jobs = f.jobs(), active = jobs.filter(j => j.state === "active");
  assert.deepEqual(active.map(j => j.jobId), ids);
  assert.equal(jobs.length, 4, "kept history plus one live post and front page");
  assert.ok(active.every(j => j.registeredBySession === "openrig-studio"));
  assert.match(active.find(j => j.specYaml.includes("draft front-page")).specYaml, /--tz America\/Los_Angeles/);
});

// #5194: a team's post id (and so its spec file's name) now names its rig. A reminder registered before that, for the writer's own pod
// (its spec names only --pod, as every earlier install's does), is still that team's: re-running setup --register after the upgrade
// matches it and registers nothing beside it. (The case sk91 worked through and proved on #5206.)
test("setup --register after the upgrade keeps an own-rig post reminder from before it: nothing registered beside it", t => {
  const before = { jobId: "post-before", policy: "periodic-reminder", state: "active", targetSession: lead, registeredBySession: lead, intervalSeconds: 86400,
    specYaml: "message: \"Write today's post for workshop: node /s/digests.mjs draft post --pod workshop, write each line's sentence.\"" };
  const f = fixture(t, [before]);
  const out = f.setup("--pod", "workshop");
  assert.equal(f.jobs().length, 1, `nothing registered beside the earlier reminder: ${out}`);
  assert.equal(f.jobs()[0].jobId, "post-before");
  f.setup("--pod", "workshop");
  assert.equal(f.jobs().length, 1, "and a rerun keeps it so");
});

test("setup --register after the upgrade: an earlier post reminder for another pod isn't this team's, so this team's is registered", t => {
  const other = { jobId: "post-other", policy: "periodic-reminder", state: "active", targetSession: lead, registeredBySession: lead, intervalSeconds: 86400,
    specYaml: "message: \"Write today's post for workshop-x: node /s/digests.mjs draft post --pod workshop-x, write each line's sentence.\"" };
  const f = fixture(t, [other]);
  f.setup("--pod", "workshop");
  assert.equal(f.jobs().length, 2, "this team's reminder registered beside the other pod's");
  assert.match(f.jobs()[1].specYaml, /draft post --pod workshop\b(?!-)/);
});
