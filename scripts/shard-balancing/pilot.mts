// Dedicated pilot jobs only. Public CI reports remain untrusted data.
import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { version } from "vitest/node";
import { hashedConfig, type CachedRun } from "./history.mjs";
import type { PilotJob, PilotPlan, PilotRun, Snapshot } from "./pilot-contract.mjs";
import { compareReports, coordinates, fingerprintFor, inventoryOf, loadPlan, measurePilotRun,
  pilotVitestVersion, preparePlan, requirePilot, sameFiles, sha256, shardEvidence, verifyEvidence } from "./pilot-contract.mjs";

const root = realpathSync("packages/daemon");
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
const json = <T,>(filename: string): T => JSON.parse(readFileSync(filename, "utf8"));
const format = (data: unknown) => `${JSON.stringify(data)}\n`;

async function runner() {
  requirePilot(process.platform === "linux" && process.arch === "x64" && version === pilotVitestVersion,
    "unsupported pilot runner or Vitest version");
  const os = readFileSync("/etc/os-release", "utf8");
  const release = os.match(/^VERSION_ID="?(\d+\.\d+)"?$/m)?.[1];
  const image = process.env.ImageVersion;
  const workers = availableParallelism() - 1; // Vitest 5.1.2 non-watch default.
  requirePilot(/^ID=ubuntu$/m.test(os) && release && image && /^\d+\.\d+\.\d+$/.test(image) && workers === 3,
    "expected a standard Ubuntu runner with image telemetry and three default Vitest workers");
  return { workers, fingerprint: fingerprintFor({ version: release, image, node: process.versions.node, vitest: version, workers,
    config: await hashedConfig((p) => git("show", `HEAD:${p}`)) }) };
}

function localIdentity() {
  const ids = coordinates(process.env);
  requirePilot(ids.commit === git("rev-parse", "HEAD").trim(), "workflow checkout differs from the tested commit");
  return ids;
}

async function boundPlan() {
  const plan = loadPlan(process.env.PILOT_PLAN_PATH, process.env.PILOT_PLAN_SHA256, localIdentity());
  requirePilot(plan.fingerprint === (await runner()).fingerprint, "pilot runner no longer matches the plan fingerprint");
  return plan;
}

function snapshots(cache: string, fingerprint: string, cutoff: string) {
  requirePilot(Number.isFinite(Date.parse(cutoff)) && Date.parse(cutoff) <= Date.now(), "invalid snapshot cutoff");
  const rows = readdirSync(cache).filter((f) => /^\d+\.json$/.test(f)).map((name) => json<CachedRun>(path.join(cache, name)));
  const runs = rows.filter((r) => r.schema === 1 && r.fingerprint === fingerprint &&
    Date.parse(r.completedAt) < Date.parse(cutoff) && Date.parse(r.completedAt) >= Date.parse(cutoff) - 30 * 86400_000);
  requirePilot(runs.length >= 3, "expected at least three compatible completed records for a weighted snapshot");
  return { schema: 1, cutoff, fingerprint, runs: runs.sort((a, b) => a.runId - b.runId).map(
    ({ runId, completedAt, fingerprint, commit, artifacts, workers, costs }) => ({ runId, completedAt, fingerprint, commit, artifacts, workers, costs })) };
}

function compare(nativeDir: string, weightedDir: string, repository?: string) {
  const a = json<PilotPlan>(path.join(nativeDir, "plan.json"));
  const b = json<PilotPlan>(path.join(weightedDir, "plan.json"));
  requirePilot(a.schema === 1 && b.schema === 1 && a.requested === "native" && a.effective === "native" &&
    b.requested === "weighted" && b.effective === "weighted", "expected a control and a truly weighted result, not a fallback");
  requirePilot(a.commit === b.commit && a.fingerprint === b.fingerprint && a.runId !== b.runId &&
    a.attempt === "1" && b.attempt === "1" && a.historyDigest && a.historyDigest === b.historyDigest &&
    sameFiles(a.inventory, b.inventory), "runs do not share a checkout, inventory, environment, and frozen snapshot");
  requirePilot([nativeDir, weightedDir].every((dir) => json<{ ok: boolean }>(path.join(dir, "completeness.json")).ok === true), "paired completeness did not pass");
  const ubuntuRoot = "/home/runner/work/openrig/openrig/packages/daemon";
  // GitHub names the checkout path after the fork repository, which may be renamed.
  const arm = (dir: string, plan: PilotPlan): Parameters<typeof compareReports>[0] => ({
    report: json(path.join(dir, "vitest.json")),
    root: json<{ packageRoot?: string }>(path.join(dir, "runner.json")).packageRoot ?? ubuntuRoot,
    inventory: plan.inventory,
  });
  const count = compareReports(arm(nativeDir, a), arm(weightedDir, b));
  const result: { commit: PilotPlan["commit"]; native: PilotPlan["runId"]; weighted: PilotPlan["runId"]; files: number; sameAssertionRows: boolean; measured?: Record<"native" | "weighted", ReturnType<typeof measurePilotRun>> } = { commit: a.commit, native: a.runId, weighted: b.runId, files: count, sameAssertionRows: true };
  if (repository) {
    requirePilot(/^[\w.-]+\/[\w.-]+$/.test(repository), "expected a GitHub OWNER/REPO");
    const get = <T,>(endpoint: string): T => JSON.parse(execFileSync("gh", ["api", `repos/${repository}/${endpoint}`], { encoding: "utf8" }));
    const timing = (plan: PilotPlan) => {
      const run = `actions/runs/${plan.runId}`;
      const { jobs } = get<{ jobs: PilotJob[] }>(`${run}/attempts/1/jobs?per_page=100`);
      return measurePilotRun(plan, get<PilotRun>(run), jobs);
    };
    result.measured = { native: timing(a), weighted: timing(b) };
  }
  console.log(format(result).trimEnd());
}

async function main([command, ...args]: string[]) {
  if (command === "snapshot" && args.length === 3) {
    console.log(format(snapshots(args[0]!, args[1]!, args[2]!)).trimEnd());
  } else if (command === "prepare" && args.length === 2) {
    const [inventoryJson, snapshotPath] = args;
    const ids = localIdentity();
    const files = inventoryOf(json(inventoryJson!), root);
    let snapshot: Snapshot | null = null;
    let historyDigest: string | null = null;
    try {
      const bytes = readFileSync(snapshotPath!);
      snapshot = JSON.parse(bytes.toString("utf8"));
      historyDigest = sha256(bytes);
    } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
    const plan = preparePlan({ ids, requested: process.env.PILOT_MODE, files, ...(await runner()), snapshot, historyDigest });
    console.log(format(plan).trimEnd());
  } else if (command === "mode" && !args.length) {
    console.log((await boundPlan()).effective);
  } else if (command === "attest" && args.length === 2) {
    const [index, dir] = args;
    const plan = await boundPlan();
    const evidence = shardEvidence(plan, process.env.PILOT_PLAN_SHA256, Number(index), dir!, root);
    writeFileSync(path.join(dir!, `meta/shard-${Number(index)}.json`), format(evidence), { flag: "wx" });
  } else if (command === "verify" && args.length === 2) {
    const [dir, resultDir] = args;
    const plan = await boundPlan();
    verifyEvidence(plan, process.env.PILOT_PLAN_SHA256, dir!, root);
    writeFileSync(path.join(resultDir!, "runner.json"), format({ packageRoot: root }));
    console.log(`Verified six same-attempt artifacts for ${plan.requested} -> ${plan.effective}${plan.reason ? ` (${plan.reason})` : ""}`);
  } else if (command === "compare" && [2, 3].includes(args.length)) {
    compare(args[0]!, args[1]!, args[2]);
  } else {
    throw Error("usage: pilot.mjs snapshot CACHE FINGERPRINT CUTOFF | prepare INVENTORY SNAPSHOT | mode | attest INDEX DIR | verify DIR RESULTS | compare CONTROL WEIGHTED [OWNER/REPO]");
  }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(`Shard pilot: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
