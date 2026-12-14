// Read-only GitHub Actions replay. Does not start CI or change a workflow.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stripVTControlCharacters, promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { verifyShardCompleteness } from "../ci-shard-completeness.mjs";
import { daemonProject, evaluateHistory, nativeShards, shardCount, timingFiles } from "./model.mjs";
import { fingerprintFor } from "./pilot-contract.mjs";

import type { HistoricalRun } from "./model.mjs";

interface Artifact {
  id: number;
  name: string;
  digest: string;
  expired: boolean;
  workflow_run?: { id: number };
}

interface Job {
  id: number;
  name: string;
  conclusion: string;
  run_attempt: number;
  runner_group_name: string;
  labels: string[];
  started_at: string;
  completed_at: string;
}

interface WorkflowRun {
  id: number;
  run_attempt: number;
  event: string;
  created_at: string;
}

interface Page {
  total_count: number;
}

export interface CachedRun extends HistoricalRun {
  schema: number;
  commit: string;
  localConfig: string;
  artifacts: Pick<Artifact, "id" | "digest">[];
}

interface BlobFile {
  filepath: unknown;
  projectName: unknown;
  pool: unknown;
  concurrencyId: number;
  result: unknown;
  collectDuration: unknown;
  setupDuration: unknown;
  prepareDuration: unknown;
  environmentLoad: unknown;
}

interface BlobResult {
  state: unknown;
  duration?: unknown;
}

interface VitestReport {
  testResults: { name: unknown }[];
}

const repository = "mvschwarz/openrig";
const upstream = `https://github.com/${repository}.git`;
const pkgRoot = "/home/runner/work/openrig/openrig/packages/daemon";
const vitest = "5.1.2";
const workers = 3;
const exec = promisify(execFile);
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const versioned = (row: Artifact) => /^sha256:[a-f\d]{64}$/.test(row.digest ?? "");
const sort = <T,>(rows: readonly T[]) => rows.toSorted();
const equal = <T,>(a: readonly T[], b: readonly T[]) => JSON.stringify(sort(a)) === JSON.stringify(sort(b));
const range = <T,>(fn: (index: number) => T) => Array.from({ length: shardCount }, (_, i) => fn(i + 1));
function need(condition: unknown, reason: string): asserts condition {
  if (!condition) throw Error(reason);
}
async function io(bin: string, args: string[]): Promise<string>;
async function io(bin: string, args: string[], options: { encoding: "buffer" }): Promise<Buffer>;
async function io(bin: string, args: string[], options?: { encoding: "buffer" }): Promise<string | Buffer> {
  const maxBuffer = 48 << 20;
  if (options) return (await exec(bin, args, { maxBuffer, encoding: null })).stdout;
  return (await exec(bin, args, { maxBuffer, encoding: "utf8" })).stdout;
}
const get = async <T,>(suffix: string): Promise<T> => JSON.parse(await io("gh", ["api", `repos/${repository}/${suffix}`]));
function filePath(name: unknown) {
  need(typeof name === "string" && name.startsWith(`${pkgRoot}/test/`) && name.endsWith(".test.ts") &&
    name.slice(pkgRoot.length + 1).split("/").every((part) => part && part !== "." && part !== ".."), "noncanonical artifact file path");
  return name.slice(pkgRoot.length + 1);
}

// Vitest 5.1.2 flatted blobs serialize strings and objects as table refs.
// Only dereference the known fields; do not deserialize the cyclic task graph.
export function extractBlob(json: string, wanted: readonly string[]) {
  const table: unknown[] = JSON.parse(json);
  const deref = (value: unknown) => {
    need(typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) && Number(value) < table.length, "invalid blob reference");
    return table[Number(value)];
  };
  const root = table[0];
  need(Array.isArray(root) && root.length === 6 && deref(root[0]) === vitest, "unsupported Vitest blob version/schema");
  const errors = deref(root[2]);
  need(Array.isArray(errors) && errors.length === 0, "unhandled errors in blob");
  const fileRefs = deref(root[1]);
  need(Array.isArray(fileRefs), "invalid blob file list");
  const costs: [string, number][] = [];
  const slots = new Set<number>();
  for (const ref of fileRefs) {
    const row = deref(ref) as BlobFile;
    const file = filePath(deref(row.filepath));
    const project = deref(row.projectName);
    need(project === daemonProject(file) && deref(row.pool) === "forks", `wrong project or pool for ${file}`);
    if (project === "parallel") {
      need(Number.isInteger(row.concurrencyId) && row.concurrencyId > 0, `missing worker slot for ${file}`);
      slots.add(row.concurrencyId);
    }
    const result = deref(row.result) as BlobResult;
    const state = deref(result.state);
    need(state === "pass" || state === "skip", `non-passing blob file ${file}`);
    const phases = [result.duration ?? (state === "skip" ? 0 : undefined), row.collectDuration,
      row.setupDuration, row.prepareDuration, row.environmentLoad];
    need(phases.every((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0), `missing/invalid phase timing for ${file}`);
    const total = phases.reduce((a, b) => a + b, 0);
    need(Number.isFinite(total), `invalid phase sum for ${file}`);
    costs.push([file, total]);
  }
  need(equal(costs.map(([file]) => file), wanted), "blob membership differs from native shard");
  need(equal([...slots], [1, 2, 3]), "blob did not observe exactly three parallel worker slots");
  return costs;
}

function logFingerprint(raw: string, index: number) {
  const text = stripVTControlCharacters(raw);
  // The checkouts are the PR merge commit, not the workflow run API's head SHA.
  const commit = text.match(/git log -1 --format=%H\r?\n[^ ]+ ([a-f\d]{40})\r?\n/)?.[1];
  const image = text.match(/Image: (ubuntu-\d+\.\d+)\r?\n[^ ]+ Version: (\d+\.\d+\.\d+)\r?\n/);
  const node = text.match(/^[^ ]+ node: v(22\.\d+\.\d+)\s*$/m)?.[1];
  need(commit && image && node, "missing checkout/runner/Node metadata in job log");
  need(text.includes(`> vitest run --shard=${index}/${shardCount} --reporter=default --reporter=blob `), "job did not use the supported native shard command");
  return { commit, runner: `${image[1]}@${image[2]}`, node };
}

// Drain siblings before propagating an error so the audit's finally block
// cannot remove the scratch tree while a download or extraction still uses it.
export async function waitForAll<T>(operations: readonly Promise<T>[]) {
  const settled = await Promise.allSettled(operations);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return settled.filter((result) => result.status === "fulfilled").map((result) => result.value);
}

async function zipMembers<T extends readonly string[]>(work: string, artifact: Artifact, requested: T) {
  const filename = path.join(work, `${artifact.id}.zip`);
  const bytes = await io("gh", ["api", `repos/${repository}/actions/artifacts/${artifact.id}/zip`], { encoding: "buffer" });
  need(`sha256:${sha256(bytes)}` === artifact.digest, `artifact ${artifact.id} SHA-256 mismatch`);
  await writeFile(filename, bytes, { flag: "wx" });
  const members = (await io("unzip", ["-Z1", filename])).trimEnd().split("\n");
  return await waitForAll(requested.map(async (member) => {
    need(members.filter((m) => m === member).length === 1, `artifact ${artifact.id} missing/ambiguous ${member}`);
    return io("unzip", ["-p", filename, member]);
  })) as { [K in keyof T]: string };
}

const configPaths = ["packages/daemon/vitest.config.ts", "test/hermetic-env.setup.ts", "packages/daemon/package.json"];
export async function hashedConfig(getFile: (path: string) => string | Promise<string>) {
  const workflow = await getFile(".github/workflows/tests.yml");
  // Pin the exact checkout/build/shard invocation and ignore upload-only
  // changes. The deciding inputs for this filter are read from Git, not logs
  // printed by a running test.
  const runner = workflow.split(/^  daemon-ubuntu-shard:\r?$/m)[1]?.split(/^      - uses: actions\/upload-artifact@/m)[0];
  need(runner?.includes("sudo unshare --net") && runner.includes("env -i HOME=") &&
    !/VITEST_MAX_WORKERS|--maxWorkers|--pool/.test(runner), "different worker/sandbox configuration");
  return sha256(JSON.stringify([runner, ...await waitForAll(configPaths.map(async (file) => getFile(file)))]));
}

async function verifyRun(run: WorkflowRun, cache: string, localConfig: string): Promise<CachedRun> {
  const runBase = `actions/runs/${run.id}`;
  const [jobData, artData] = await Promise.all([
    get<Page & { jobs: Job[] }>(`${runBase}/attempts/1/jobs?per_page=100`),
    get<Page & { artifacts: Artifact[] }>(`${runBase}/artifacts?per_page=100`),
  ]);
  need(jobData.total_count === jobData.jobs.length && artData.total_count === artData.artifacts.length, "incomplete jobs or artifacts API page");
  const unique = <T extends { name: string }>(items: T[], name: string) => {
    const matches = items.filter((item) => item.name === name);
    need(matches.length === 1, `missing or ambiguous ${name}`);
    return matches[0]!;
  };
  const shardJobs = range((i) => unique(jobData.jobs, `daemon-ubuntu (shard ${i}/${shardCount})`));
  const agg = unique(jobData.jobs, "daemon-ubuntu");
  need([...shardJobs, agg].every((j) => j.conclusion === "success" && j.run_attempt === 1 &&
    j.runner_group_name === "GitHub Actions" && equal(j.labels, ["ubuntu-latest"])), "not a successful standard hosted Ubuntu attempt");
  const artifacts = [...range((i) => unique(artData.artifacts, `daemon-ubuntu-shard-${i}`)), unique(artData.artifacts, "daemon-ubuntu-results")];
  need(artifacts.every((a) => !a.expired && versioned(a) && a.workflow_run?.id === run.id), "expired or unbound artifact");
  const artifactKey = artifacts.map(({ id, digest }) => ({ id, digest }));
  const file = path.join(cache, `${run.id}.json`);
  if (existsSync(file)) {
    const data: CachedRun = JSON.parse(await readFile(file, "utf8"));
    if (data.schema === 1 && data.localConfig === localConfig && JSON.stringify(data.artifacts) === JSON.stringify(artifactKey)) return data;
  }
  const meta = await Promise.all(shardJobs.map(async (job, i) => logFingerprint(await io("gh", ["api",
    "--allow-escape-sequences", `repos/${repository}/actions/jobs/${job.id}/logs`]), i + 1)));
  const { commit, runner, node } = meta[0]!;
  need(meta.every((item) => item.commit === commit && item.runner === runner && item.node === node), "shards disagree on checkout/runner/Node");
  const work = await mkdtemp(path.join(tmpdir(), "openrig-shard-audit-"));
  try {
    // Fetch but do not check out or execute PR source. Pin runtime config to the
    // local Git tree and get an independent file inventory from the tested tree.
    const git = (...args: string[]) => io("git", ["-C", work, ...args]);
    await git("init", "--bare", "-q");
    await git("fetch", "-q", "--depth=1", "--no-tags", upstream, commit);
    const source = (p: string) => git("show", `${commit}:${p}`);
    need(await hashedConfig(source) === localConfig, "different daemon Vitest/hermetic configuration");
    const lock = JSON.parse(await source("package-lock.json"));
    need(lock.packages?.["node_modules/vitest"]?.version === vitest, "different locked Vitest version");
    const inventory = (await git("ls-tree", "-rz", "--name-only", commit, "--", "packages/daemon/test")).split("\0")
      .filter((p) => p.endsWith(".test.ts")).map((p) => p.slice("packages/daemon/".length));
    const native = nativeShards(inventory);
    const shards = await waitForAll(range(async (i) => {
      const [json, blob] = await zipMembers(work, artifacts[i - 1]!, [`json/shard-${i}.json`, `blobs/shard-${i}.blob`] as const);
      const report: VitestReport = JSON.parse(json);
      need(equal(report.testResults.map((r) => filePath(r.name)), native[i - 1]!), "JSON membership differs from native shard");
      return { report, costs: extractBlob(blob, native[i - 1]!) };
    }));
    const [merged, receipt] = await zipMembers(work, artifacts.at(-1)!, ["vitest.json", "completeness.json"] as const);
    need(JSON.parse(receipt).ok === true, "original completeness receipt did not pass");
    const verdict = verifyShardCompleteness({ expectedFiles: inventory, mergedReport: JSON.parse(merged),
      shardReports: shards.map(({ report }, i) => ({ report, label: `shard-${i + 1}` })),
      expectedShardCount: shardCount, packageDir: pkgRoot, isolatedFiles: [...timingFiles.keys()] });
    need(verdict.ok, `recomputed completeness failed: ${verdict.errors[0]}`);
    const wallSeconds = shardJobs.map((j) => (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 1000);
    need(wallSeconds.every((n) => n > 0) && Date.parse(agg.completed_at) > Date.parse(run.created_at), "invalid job times");
    const [version, image] = runner.slice("ubuntu-".length).split("@");
    const fingerprint = fingerprintFor({ version: version!, image: image!, node, vitest, workers, config: localConfig });
    const data = { schema: 1, runId: run.id, createdAt: run.created_at, completedAt: agg.completed_at, commit,
      fingerprint, localConfig, workers, artifacts: artifactKey, wallSeconds, costs: shards.flatMap((s) => s.costs) };
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(data));
    await rename(temp, file);
    return data;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main([from, through, cacheDir, reference = "HEAD", ...extra]: string[]) {
  need(extra.length === 0 && cacheDir && from && through && /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(from ?? "") &&
    /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(through ?? "") && from < through,
  "usage (from repo root): node scripts/shard-balancing/history.mjs FROM_UTC THROUGH_UTC CACHE_DIR [REFERENCE_COMMIT]");
  const referenceCommit = (await io("git", ["rev-parse", "--verify", "--end-of-options", `${reference}^{commit}`])).trim();
  const localConfig = await hashedConfig((p) => io("git", ["show", `${referenceCommit}:${p}`]));
  const cache = path.resolve(cacheDir);
  await mkdir(cache, { recursive: true });
  const pages: (Page & { workflow_runs: WorkflowRun[] })[] = JSON.parse(await io("gh", ["api", "--paginate", "--slurp", `repos/${repository}/actions/workflows/tests.yml/runs?status=success&created=${from}..${through}&per_page=100`]));
  const all = pages.flatMap((page) => page.workflow_runs);
  need(new Set(all.map((r) => r.id)).size === all.length && all.length === pages[0]!.total_count, "incomplete history API window");
  const candidates = all.filter((r) => r.run_attempt === 1 && ["pull_request", "workflow_dispatch"].includes(r.event));
  const good: CachedRun[] = [];
  const rejected: { runId: number; message: string }[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (next < candidates.length) {
      const run = candidates[next++]!;
      try {
        const row = await verifyRun(run, cache, localConfig);
        good.push(row);
        console.error(`${run.id}: verified ${row.costs.length} files (${row.fingerprint})`);
      } catch (error) {
        const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
        const detail = stderr?.toString().trim() || (error instanceof Error ? error.message : String(error));
        const message = stripVTControlCharacters(detail).slice(0, 220);
        rejected.push({ runId: run.id, message });
        console.error(`${run.id}: rejected: ${message}`);
      }
    }
  }));
  const result = evaluateHistory(good);
  console.log(JSON.stringify({ from, through, referenceCommit, successfulWorkflowRuns: all.length, candidates: candidates.length,
    accepted: good.map(({ runId, commit, fingerprint }) => ({ runId, commit, fingerprint })).sort((a, b) => a.runId - b.runId),
    rejected: rejected.sort((a, b) => a.runId - b.runId), ...result }, null, 2));
  if (!good.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
