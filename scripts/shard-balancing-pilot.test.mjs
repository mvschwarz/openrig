import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { compareReports, inventoryOf, loadPlan, measurePilotRun, preparePlan, sameFiles, sha256, shardEvidence,
  validatePlan, verifyEvidence } from "./shard-balancing/pilot-contract.mjs";
import { daemonProject, nativeShards, timingFiles, tmuxFiles } from "./shard-balancing/model.mjs";

const repo = path.resolve(import.meta.dirname, "..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, value) => writeFileSync(file, JSON.stringify(value));
const pinned = [...timingFiles.keys(), ...tmuxFiles];
const files = [...pinned, ...Array.from({ length: 12 }, (_, i) => `test/worker-${i}.test.ts`)];
const ids = { commit: "a".repeat(40), runId: "12", attempt: "1" };
const fingerprint = "fixture";

function sampleSnapshot() {
  const cutoff = new Date(Date.now() - 3_600_000).toISOString();
  return { schema: 1, cutoff, fingerprint, runs: [1, 2, 3].map((runId) => ({ runId, fingerprint, workers: 3,
    completedAt: new Date(Date.parse(cutoff) - runId * 60_000).toISOString(),
    costs: files.map((f, i) => [f, 100 + i * i]) })) };
}

test("weighted pilot is a single bound plan; absent/incompatible history falls back and reruns fail closed", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "openrig-pilot-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snapshot = sampleSnapshot();
  const historyDigest = sha256(JSON.stringify(snapshot));
  const args = { files, fingerprint, workers: 3, snapshot, historyDigest, ids, requested: "weighted" };
  const plan = preparePlan(args);
  assert.equal(plan.effective, "weighted");
  assert.notDeepEqual(plan.shards, nativeShards(files));
  assert.deepEqual(preparePlan({ ...args, snapshot: null, historyDigest: null }).shards, nativeShards(files));
  assert.equal(preparePlan({ ...args, fingerprint: "different" }).reason, "incompatible-history-snapshot");
  assert.throws(() => preparePlan({ ...args, ids: { ...ids, attempt: "2" } }), /cannot be rerun/);
  assert.throws(() => validatePlan(plan, { ...ids, runId: "13" }), /run\/attempt mismatch/);
  assert.throws(() => validatePlan(plan, ids, [...files, "test/new.test.ts"]), /discovery mismatch/);
  const swapped = structuredClone(plan);
  const source = swapped.shards.find((rows) => rows.includes(pinned[0]));
  const other = swapped.shards.find((rows) => rows !== source);
  other.push(source.splice(source.indexOf(pinned[0]), 1)[0]);
  assert.throws(() => validatePlan(swapped, ids), /native assignment moved/);
  const target = path.join(dir, "plan.json");
  write(target, plan);
  assert.deepEqual(loadPlan(target, sha256(readFileSync(target)), ids), plan);
  assert.throws(() => loadPlan(target, "f".repeat(64), ids), /digest mismatch/);
});

test("separate pilot is explicitly triggered and the normal workflow does not call it", () => {
  const pilot = YAML.parse(readFileSync(path.join(repo, ".github/workflows/daemon-shard-pilot.yml"), "utf8"));
  assert.deepEqual(pilot.on.push.branches, ["ci/daemon-shard-pilot/control-*", "ci/daemon-shard-pilot/weighted-*"]);
  assert.ok(pilot.on.pull_request.paths.includes("scripts/shard-balancing/**"));
  assert.doesNotMatch(pilot.on.pull_request.paths.join(" "), /packages\/daemon\/test/);
  assert.equal(pilot.jobs.smoke.if, "${{ github.event_name == 'pull_request' }}");
  const smoke = pilot.jobs.smoke.steps.map((step) => step.run ?? "").join("\n");
  assert.match(smoke, /node --test scripts\/shard-balancing-pilot\.test\.mjs/);
  assert.doesNotMatch(smoke, /pilot\.mjs prepare/);
  assert.equal(pilot.jobs.plan.if, "${{ github.event_name != 'pull_request' }}");
  assert.equal(pilot.jobs.plan.name, "daemon-shard-pilot-plan");
  assert.match(pilot.jobs.plan.steps.find((step) => step.id === "plan").run, /pilot\.mjs prepare/);
  assert.deepEqual(pilot.on.workflow_dispatch.inputs.mode.options, ["native", "weighted"]);
  assert.deepEqual(pilot.permissions, { contents: "read" });
  assert.deepEqual(pilot.jobs.shards.needs, "plan");
  assert.deepEqual(pilot.jobs.result.needs, ["plan", "shards"]);
  const result = pilot.jobs.result.steps.map((step) => step.run ?? "").join("\n");
  assert.match(result, /pilot\.mjs verify/);
  assert.match(result, /ci-shard-completeness\.mjs/);
  const current = readFileSync(path.join(repo, ".github/workflows/tests.yml"), "utf8");
  assert.doesNotMatch(current, /shard-pilot/);
  const sandbox = readFileSync(path.join(repo, "scripts/shard-balancing/run-pilot-shard.sh"), "utf8");
  assert.match(sandbox, /sudo unshare --net/);
  assert.match(sandbox, /runuser -u .* -- env -i /);
});

test("measured times include planning, queueing and aggregation without accepting unrelated jobs", () => {
  const origin = Date.parse("2026-12-08T12:00:00Z");
  const at = (seconds) => new Date(origin + seconds * 1000).toISOString();
  const run = { id: 12, head_sha: ids.commit, run_attempt: 1, name: "Daemon shard pilot", conclusion: "success", created_at: at(0) };
  const job = (name, start, end) => ({ name, started_at: at(start), completed_at: at(end), conclusion: "success", run_attempt: 1 });
  const jobs = [job("plan", 10, 20), ...[50, 72, 60, 61, 62, 55].map((s, i) => job(`daemon-shard-pilot (shard ${i + 1}/6)`, 25, 25 + s)),
    job("daemon-shard-pilot-results", 110, 120)];
  const result = measurePilotRun(ids, run, jobs);
  assert.equal(result.laneSeconds, 120);
  assert.equal(result.slowestShardSeconds, 72);
  assert.equal(result.spreadSeconds, 22);
  assert.equal(result.runnerMinutes, 380 / 60);
  assert.equal(result.roundedRunnerMinutes, 11);
  const renamed = { ...jobs[0], name: "daemon-shard-pilot-plan" };
  assert.deepEqual(measurePilotRun(ids, run, [renamed, ...jobs.slice(1)]), result);
  assert.throws(() => measurePilotRun(ids, run, [renamed, ...jobs]), /missing or unsuccessful/);
  const smoke = { ...job("daemon-shard-pilot-smoke", 1, 1), status: "completed", conclusion: "skipped" };
  assert.deepEqual(measurePilotRun(ids, run, [smoke, ...jobs]), result);
  assert.throws(() => measurePilotRun(ids, run, [smoke, ...jobs, smoke]), /unexpected PR-only smoke/);
  assert.throws(() => measurePilotRun(ids, run, [{ ...smoke, conclusion: "success" }, ...jobs]), /unexpected PR-only smoke/);
  assert.throws(() => measurePilotRun(ids, run, jobs.slice(1)), /missing or unsuccessful/);
});

function execBefore(deadline, args, options = {}) {
  // A synchronous child blocks the test runner's timer. Pass the remaining
  // shared deadline to the child and don't depend on it handling SIGTERM.
  const timeout = Math.floor(deadline - performance.now());
  assert.ok(timeout > 0, "Vitest fixture exceeded its deadline");
  return execFileSync(process.execPath, args, { ...options, timeout, killSignal: "SIGKILL" });
}

test("the fixture subprocess deadline stops a stalled child", () => {
  assert.throws(() => execBefore(performance.now() + 250, ["-e", "setInterval(() => {}, 1000)"]), { code: "ETIMEDOUT" });
});

test("real daemon discovery falls back without a timed runner or GitHub run identity", () => {
  const root = realpathSync(path.join(repo, "packages/daemon"));
  const vitest = path.join(repo, "node_modules/vitest/vitest.mjs");
  const discovered = inventoryOf(JSON.parse(execBefore(performance.now() + 30_000, [vitest, "list", "--filesOnly", "--json"], {
    cwd: root, encoding: "utf8", env: { ...process.env, CI: "true", GITHUB_RUN_ATTEMPT: "2", VITEST_MAX_WORKERS: "2" },
  })), root);
  // These are fixture values, not production worker or Actions metadata.
  const plan = preparePlan({ ids, requested: "weighted", files: discovered, fingerprint, workers: 2, snapshot: null, historyDigest: null });
  assert.equal(plan.requested, "weighted");
  assert.equal(plan.effective, "native");
  assert.equal(plan.reason, "missing-history-snapshot");
  assert.deepEqual(plan.shards, nativeShards(discovered));
});

const fixtureTimeout = 60_000;
test("real Vitest: native and weighted execute the identical fixture exactly as planned", { timeout: fixtureTimeout }, (t) => {
  const deadline = performance.now() + fixtureTimeout;
  const dir = mkdtempSync(path.join(tmpdir(), "openrig-pilot-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = realpathSync(dir);
  symlinkSync(path.join(repo, "node_modules"), path.join(root, "node_modules"));
  const testDir = path.join(root, "test");
  mkdirSync(testDir);
  for (const file of files) {
    writeFileSync(path.join(root, file), 'import { expect, test } from "vitest"; test("retains this test", () => expect(1).toBe(1));\n');
  }
  const projects = ["parallel", "tmux-load", "timing-ps", "timing-beat"].map((name, groupOrder) => ({
    extends: true, test: { name, include: files.filter((file) => daemonProject(file) === name), sequence: { groupOrder } },
  }));
  const base = { test: { maxWorkers: 2, projects } };
  writeFileSync(path.join(root, "vitest.config.mjs"), `export default ${JSON.stringify(base)};\n`);
  const sequencer = path.join(repo, "scripts/shard-balancing/sequencer.mjs");
  writeFileSync(path.join(root, "weighted.config.mjs"), `import base from './vitest.config.mjs';\nimport { PilotSequencer } from ${JSON.stringify(sequencer)};\n` +
    "export default { ...base, test: { ...base.test, sequence: { sequencer: PilotSequencer } } };\n");
  const vitest = path.join(repo, "node_modules/vitest/vitest.mjs");
  const exec = (args, env = {}) => execBefore(deadline, [vitest, ...args], {
    cwd: root, encoding: "utf8", env: { ...process.env, CI: "true", ...env },
  });
  const discovered = inventoryOf(JSON.parse(exec(["list", "--filesOnly", "--json"])), root);
  assert.ok(sameFiles(discovered, files));
  const snapshot = sampleSnapshot();
  const reports = {};
  for (const requested of ["native", "weighted"]) {
    const arm = path.join(root, requested);
    mkdirSync(arm);
    const plan = preparePlan({ ids, requested, files: discovered, fingerprint, workers: 3, snapshot, historyDigest: sha256(JSON.stringify(snapshot)) });
    assert.equal(plan.effective, requested);
    const filename = path.join(arm, "plan.json");
    write(filename, plan);
    const env = { GITHUB_SHA: ids.commit, GITHUB_RUN_ID: ids.runId, GITHUB_RUN_ATTEMPT: ids.attempt,
      PILOT_PLAN_PATH: filename, PILOT_PLAN_SHA256: sha256(readFileSync(filename)) };
    const config = requested === "weighted" ? ["--config", "weighted.config.mjs"] : [];
    const blobs = path.join(arm, "blobs");
    for (const folder of ["blobs", "json", "meta"]) mkdirSync(path.join(arm, folder));
    for (let i = 1; i <= 6; i++) {
      const report = path.join(arm, `json/shard-${i}.json`);
      exec(["run", ...config, `--shard=${i}/6`, "--includeTaskLocation", "--reporter=blob", "--reporter=json",
        `--outputFile.blob=${blobs}/shard-${i}.blob`, `--outputFile.json=${report}`], env);
      const actual = read(report);
      assert.equal(actual.success, true);
      assert.ok(sameFiles(actual.testResults.map((row) => path.relative(root, row.name)), plan.shards[i - 1]), `${requested} shard ${i}`);
      write(path.join(arm, `meta/shard-${i}.json`), shardEvidence(plan, env.PILOT_PLAN_SHA256, i, arm, root));
    }
    verifyEvidence(plan, env.PILOT_PLAN_SHA256, arm, root);
    assert.throws(() => verifyEvidence(plan, "f".repeat(64), arm, root), /metadata does not match/);
    for (const relative of ["json/shard-1.json", "blobs/shard-1.blob"]) {
      const artifact = path.join(arm, relative);
      const original = readFileSync(artifact);
      writeFileSync(artifact, Buffer.concat([original, Buffer.from("\n")]));
      assert.throws(() => verifyEvidence(plan, env.PILOT_PLAN_SHA256, arm, root), /metadata does not match/, relative);
      writeFileSync(artifact, original);
    }
    const changed = read(path.join(arm, "json/shard-1.json"));
    changed.testResults[0].name = path.join(root, plan.shards[1][0]);
    write(path.join(arm, "json/shard-1.json"), changed);
    assert.throws(() => verifyEvidence(plan, env.PILOT_PLAN_SHA256, arm, root), /report does not match/);
    const merged = path.join(arm, "merged.json");
    exec(["run", `--mergeReports=${blobs}`, "--reporter=json", `--outputFile.json=${merged}`]);
    reports[requested] = read(merged);
  }
  const evidence = (report) => ({ report, root, inventory: discovered });
  assert.equal(compareReports(evidence(reports.native), evidence(reports.weighted)), files.length);
  const omit = (report, name) => ({ ...report, testResults: report.testResults.filter((row) => row.name !== name) });
  const omitted = reports.native.testResults[0].name;
  const staleNative = evidence(omit(reports.native, omitted));
  const staleWeighted = evidence(omit(reports.weighted, omitted));
  assert.throws(() => compareReports(staleNative, staleWeighted), /native merged report does not match its plan/);
  assert.throws(() => compareReports(evidence(reports.native), staleWeighted), /weighted merged report does not match its plan/);
  reports.weighted.testResults[0].assertionResults[0].title = "replacement";
  assert.throws(() => compareReports(evidence(reports.native), evidence(reports.weighted)), /identities\/statuses differ/);
});
