import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { daemonProject, nativeShards, shardCount, weightedPlan } from "./model.mjs";

import type { TrainingRun } from "./model.mjs";

interface Coordinates {
  commit: string | undefined;
  runId: string | undefined;
  attempt: string | undefined;
}

type Identity = { [K in keyof Coordinates]: string };

interface Fingerprint {
  version: string;
  image: string;
  node: string;
  vitest: string;
  workers: number;
  config: string;
}

export interface Snapshot {
  schema: number;
  cutoff: string;
  fingerprint: string;
  runs: readonly TrainingRun[];
}

interface PlanOptions {
  ids: Coordinates;
  requested: string | undefined;
  files: string[];
  fingerprint: string;
  workers: number;
  snapshot: Snapshot | null;
  historyDigest: string | null;
}

export interface PilotPlan extends Identity {
  schema: number;
  requested: string;
  effective: string;
  reason: string | null;
  fingerprint: string;
  historyDigest: string | null;
  cutoff: string | null;
  trainingRuns: number;
  inventory: string[];
  shards: string[][];
}

interface Assertion {
  ancestorTitles: string[];
  title: string;
  location?: { line: number; column: number };
  status: string;
}

interface Report {
  success: boolean;
  testResults: { name: unknown; status: string; assertionResults: Assertion[] }[];
}

interface Arm {
  report: Report;
  root: string;
  inventory: string[];
}

export interface PilotRun {
  id: number;
  head_sha: string;
  run_attempt: number;
  name: string;
  conclusion: string;
  created_at: string;
}

export interface PilotJob {
  name: string;
  status: string;
  conclusion: string;
  run_attempt: number;
  started_at: string;
  completed_at: string;
}

export const pilotVitestVersion = "5.1.2";
export function requirePilot(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}
export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const sameFiles = (a: readonly string[], b: readonly string[]) => JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted());
const filePattern = /^test\/(?:[^/]+\/)*[^/]+\.test\.ts$/;
const modes = ["native", "weighted"];
const hex256 = /^[a-f\d]{64}$/;

export function inventoryOf(rows: readonly { file: string; projectName: string }[], root: string) {
  requirePilot(Array.isArray(rows), "expected Vitest discovery array");
  const files = rows.map(({ file, projectName }) => {
    const relative = path.relative(root, file);
    requirePilot(filePattern.test(relative) && !relative.includes("\\") && projectName === daemonProject(relative),
      `unexpected test path/project: ${file} (${projectName})`);
    return relative;
  });
  requirePilot(files.length >= shardCount && new Set(files).size === files.length, "too few or duplicate discovered files");
  return files.toSorted();
}

export function fingerprintFor({ version, image, node, vitest, workers, config }: Fingerprint) {
  return ["ubuntu-latest-x64", `ubuntu-${version}@${image}`, node, vitest, "forks", workers, config, "phase-sum-v1"].join("/");
}

export function coordinates(env: NodeJS.ProcessEnv): Coordinates {
  return { commit: env.GITHUB_SHA, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
}

function checkCoordinates(ids: Coordinates): asserts ids is Identity {
  const { commit, runId, attempt } = ids;
  requirePilot(/^[a-f\d]{40}$/.test(commit ?? "") && /^[1-9]\d*$/.test(runId ?? ""), "missing pilot checkout/run identity");
  // Do not let a partial rerun pick up a stale plan or another shard's result.
  requirePilot(attempt === "1", "pilot jobs cannot be rerun within an attempt; start a new pilot run");
}

export function preparePlan({ ids, requested, files, fingerprint, workers, snapshot, historyDigest }: PlanOptions): PilotPlan {
  checkCoordinates(ids);
  requirePilot(requested !== undefined && modes.includes(requested), "invalid pilot mode");
  let result: { mode: string; shards: string[][]; reason?: string | null; trainingRuns: number } = { mode: "native", shards: nativeShards(files), reason: null, trainingRuns: 0 };
  if (requested === "weighted") {
    if (snapshot && snapshot.fingerprint === fingerprint) {
      requirePilot(snapshot.schema === 1 && Array.isArray(snapshot.runs) &&
        Number.isFinite(Date.parse(snapshot.cutoff)) && Date.parse(snapshot.cutoff) <= Date.now(), "invalid pilot history snapshot");
      result = weightedPlan(files, snapshot.runs, { cutoff: snapshot.cutoff, fingerprint, workers });
    } else {
      result.reason = snapshot ? "incompatible-history-snapshot" : "missing-history-snapshot";
    }
  }
  const plan = { schema: 1, ...ids, requested, effective: result.mode, reason: result.reason ?? null,
    fingerprint, historyDigest, cutoff: snapshot?.cutoff ?? null, trainingRuns: result.trainingRuns,
    inventory: files, shards: result.shards };
  validatePlan(plan, ids);
  return plan;
}

export function validatePlan(plan: PilotPlan, ids: Coordinates, expectedFiles = plan.inventory) {
  checkCoordinates(ids);
  requirePilot(plan.schema === 1 && plan.commit === ids.commit && plan.runId === ids.runId && plan.attempt === ids.attempt,
    "plan checkout/run/attempt mismatch");
  requirePilot(modes.includes(plan.requested) && modes.includes(plan.effective) &&
    (plan.requested === "weighted" || plan.effective === "native") &&
    typeof plan.fingerprint === "string" && plan.fingerprint.length > 0, "invalid plan mode or fingerprint");
  requirePilot(plan.historyDigest === null || hex256.test(plan.historyDigest), "invalid plan history digest");
  requirePilot(Array.isArray(plan.inventory) && plan.inventory.every((f) => typeof f === "string" && filePattern.test(f) &&
    f.split("/").every((p) => p !== "." && p !== "..")) && sameFiles(plan.inventory, expectedFiles), "plan discovery mismatch");
  const native = nativeShards(plan.inventory);
  requirePilot(Array.isArray(plan.shards) && plan.shards.length === shardCount &&
    plan.shards.every((shard) => Array.isArray(shard) && shard.length > 0) &&
    sameFiles(plan.shards.flat(), expectedFiles), "plan is not an exact six-shard partition");
  for (const [i, files] of plan.shards.entries()) {
    const relevant = (f: string) => plan.effective === "native" || daemonProject(f) !== "parallel";
    requirePilot(sameFiles(files.filter(relevant), native[i]!.filter(relevant)), `native assignment moved in shard ${i + 1}`);
  }
  return plan;
}

export function loadPlan(filename: string | undefined, digest: string | undefined, ids: Coordinates) {
  requirePilot(typeof filename === "string" && hex256.test(digest ?? ""), "missing pilot plan path/digest");
  const bytes = readFileSync(filename);
  requirePilot(sha256(bytes) === digest, "pilot plan digest mismatch");
  return validatePlan(JSON.parse(bytes.toString("utf8")), ids);
}

export function fileForEvidence(name: unknown, root: string) {
  requirePilot(typeof name === "string", "missing reported file name");
  const file = path.relative(root, name);
  requirePilot(filePattern.test(file) && !file.includes("\\") && !file.split("/").includes(".."), `non-daemon result: ${name}`);
  return file;
}

export function shardEvidence(plan: PilotPlan, planDigest: string | undefined, index: number, dir: string, root: string) {
  requirePilot(Number.isSafeInteger(index) && index >= 1 && index <= shardCount, "invalid pilot shard index");
  const report = readFileSync(path.join(dir, `json/shard-${index}.json`));
  const blob = readFileSync(path.join(dir, `blobs/shard-${index}.blob`));
  const data: Report = JSON.parse(report.toString("utf8"));
  requirePilot(blob.length > 0 && data.success === true && Array.isArray(data.testResults) &&
    sameFiles(data.testResults.map(({ name }) => fileForEvidence(name, root)), plan.shards[index - 1]!),
  `shard ${index} report does not match its plan or did not pass`);
  const { commit, runId, attempt } = plan;
  return { schema: 1, commit, runId, attempt, index, planDigest, reportDigest: sha256(report), blobDigest: sha256(blob) };
}

export function verifyEvidence(plan: PilotPlan, digest: string | undefined, dir: string, root: string) {
  for (const [folder, extension] of [["json", "json"], ["blobs", "blob"], ["meta", "json"]] as const) {
    const expected = Array.from({ length: shardCount }, (_, i) => `shard-${i + 1}.${extension}`);
    requirePilot(sameFiles(readdirSync(path.join(dir, folder)), expected), `incomplete or extra ${folder} evidence`);
  }
  for (let i = 1; i <= shardCount; i++) {
    const recorded = JSON.parse(readFileSync(path.join(dir, `meta/shard-${i}.json`), "utf8"));
    requirePilot(JSON.stringify(recorded) === JSON.stringify(shardEvidence(plan, digest, i, dir, root)),
      `shard ${i} metadata does not match this plan, attempt, and report`);
  }
}

const assertKey = ({ ancestorTitles, title, location, status }: Assertion) => [ancestorTitles, title, location?.line, location?.column, status];
export function compareReports(native: Arm, weighted: Arm) {
  function keys({ report, root, inventory }: Arm, arm: string) {
    requirePilot(report?.success === true && Array.isArray(report.testResults), "paired run is not successful");
    const files = report.testResults.map(({ name }) => fileForEvidence(name, root));
    requirePilot(new Set(files).size === files.length, "duplicate merged report file");
    requirePilot(Array.isArray(inventory) && sameFiles(files, inventory), `${arm} merged report does not match its plan inventory`);
    return report.testResults.flatMap((row, i) => {
      requirePilot(row.status === "passed" && Array.isArray(row.assertionResults), `non-passing result: ${files[i]}`);
      const fileRow = JSON.stringify([files[i], row.status]);
      return [fileRow, ...row.assertionResults.map((assertion) => JSON.stringify([files[i], assertKey(assertion)]))];
    });
  }
  const before = keys(native, "native");
  requirePilot(sameFiles(before, keys(weighted, "weighted")), "paired report identities/statuses differ");
  return native.report.testResults.length;
}

export function measurePilotRun(plan: PilotPlan, run: PilotRun, jobs: readonly PilotJob[]) {
  requirePilot(String(run.id) === plan.runId && run.head_sha === plan.commit && run.run_attempt === 1 &&
    run.name === "Daemon shard pilot" && run.conclusion === "success", "not a matching successful pilot run");
  const shardNames = Array.from({ length: shardCount }, (_, i) => `daemon-shard-pilot (shard ${i + 1}/${shardCount})`);
  // The first hosted pair used the old display name, so keep it replayable.
  const planner = jobs.some((j) => j.name === "daemon-shard-pilot-plan") ? "daemon-shard-pilot-plan" : "plan";
  const expected = [planner, ...shardNames, "daemon-shard-pilot-results"];
  const smoke = jobs.filter((j) => j.name === "daemon-shard-pilot-smoke");
  requirePilot(smoke.length <= 1 && smoke.every((j) => j.status === "completed" && j.conclusion === "skipped" && j.run_attempt === 1),
    "unexpected PR-only smoke execution during timed pilot");
  const timed = jobs.filter((j) => j.name !== "daemon-shard-pilot-smoke");
  requirePilot(sameFiles(timed.map((j) => j.name), expected) && timed.every((j) => j.conclusion === "success" && j.run_attempt === 1),
    "missing or unsuccessful pilot jobs");
  const byName = new Map(timed.map((j) => [j.name, j]));
  const duration = (j: PilotJob) => (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000;
  const jobSeconds = timed.map(duration);
  const shardSeconds = shardNames.map((name) => duration(byName.get(name)!));
  const laneSeconds = (Date.parse(byName.get("daemon-shard-pilot-results")!.completed_at) - Date.parse(run.created_at)) / 1000;
  requirePilot(jobSeconds.every((s) => Number.isFinite(s) && s > 0) && Number.isFinite(laneSeconds) && laneSeconds > 0,
    "invalid pilot job timestamps");
  return { shardSeconds, slowestShardSeconds: Math.max(...shardSeconds), spreadSeconds: Math.max(...shardSeconds) - Math.min(...shardSeconds),
    laneSeconds, runnerMinutes: jobSeconds.reduce((a, b) => a + b, 0) / 60,
    roundedRunnerMinutes: jobSeconds.reduce((a, b) => a + Math.ceil(b / 60), 0) };
}
