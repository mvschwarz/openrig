// Offline only: do not import this from Vitest or from the production jobs.
import { createHash } from "node:crypto";

export interface TrainingRun {
  runId: number;
  fingerprint: string;
  workers: number;
  completedAt: string;
  costs: readonly (readonly [file: string, milliseconds: number])[];
}

export interface HistoricalRun extends TrainingRun {
  createdAt: string;
  wallSeconds: readonly number[];
}

interface PlanningOptions {
  cutoff: string;
  fingerprint: string;
  workers: number;
  minRuns?: number;
  maxAgeDays?: number;
}

const metricNames = ["max", "spread", "runnerMinutes", "roundedRunnerMinutes"] as const;
type MetricName = (typeof metricNames)[number];

interface MetricSummary {
  actualMedian: number;
  actualP90: number;
  projectedMedian: number;
  projectedP90: number;
  medianPairedReduction: number;
}

export const shardCount = 6;
export const serialProjects = new Set(["timing-ps", "timing-beat"]);
export const timingFiles = new Map([
  ["test/ps-summary-stall-red.test.ts", "timing-ps"],
  ["test/runner-conformance-beat.test.ts", "timing-beat"],
]);
export const tmuxFiles = new Set([
  "test/seat-launch-dir.test.ts", "test/terminal-linked-window-cleanup-native.test.ts", "test/tmux-server-two-instances.test.ts",
]);
export const daemonProject = (file: string) => timingFiles.get(file) ?? (tmuxFiles.has(file) ? "tmux-load" : "parallel");
const day = 86400_000;
const compare = <T extends string | number>(a: T, b: T) => a < b ? -1 : a > b ? 1 : 0;
const add = (items: readonly number[]) => items.reduce((a, b) => a + b, 0);
const finiteCost = (n: number | undefined): n is number => Number.isFinite(n) && n! >= 0;
const shardList = <T,>(fn: (index: number) => T) => Array.from({ length: shardCount }, (_, i) => fn(i));

export function nativeShards(paths: readonly string[]) {
  if (paths.length < shardCount || new Set(paths).size !== paths.length) throw Error("invalid six-way inventory");
  const ranked = paths.map((file) => [createHash("sha1").update(`/${file}`).digest("hex"), file] as const);
  ranked.sort((a, b) => compare(a[0], b[0]));
  if (ranked.some(([hash], i) => i > 0 && hash === ranked[i - 1]![0])) throw Error("ambiguous native hash order");
  const size = Math.floor(paths.length / shardCount);
  const extra = paths.length % shardCount;
  return shardList((i) => {
    const start = i * size + Math.min(i, extra);
    return ranked.slice(start, start + size + Number(i < extra)).map(([, file]) => file);
  });
}

export function percentile(values: readonly number[], q: number) {
  if (!values.length || q <= 0 || q > 1) throw Error("invalid percentile");
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1]!;
}

export function median(values: readonly number[]) {
  if (!values.length) throw Error("empty median");
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2;
}

// Each project is a separate phase. Cost is a work estimate, not a duration
// guarantee; the longest file is a lower bound even with idle other workers.
export function estimatedSeconds(files: readonly string[], costs: ReadonlyMap<string, number>, workers: number) {
  const phases = new Map<string, number[]>();
  for (const file of files) {
    const project = daemonProject(file);
    const cost = costs.get(file);
    if (!finiteCost(cost)) throw Error(`missing/invalid cost for ${file}`);
    if (!phases.has(project)) phases.set(project, []);
    phases.get(project)!.push(cost);
  }
  return add([...phases].map(([project, times]) => serialProjects.has(project)
    ? add(times) : Math.max(add(times) / workers, ...times))) / 1000;
}

export function weightedPlan(
  paths: readonly string[],
  history: readonly TrainingRun[],
  { cutoff, fingerprint, workers, minRuns = 3, maxAgeDays = 30 }: PlanningOptions,
) {
  const native = nativeShards(paths);
  if (!Number.isSafeInteger(workers) || workers < 1 || !Number.isFinite(Date.parse(cutoff)) || !fingerprint) {
    throw Error("invalid planning environment");
  }
  for (const file of timingFiles.keys()) if (!paths.includes(file)) throw Error(`missing designated timing file: ${file}`);
  const before = Date.parse(cutoff);
  const fresh = history.filter((run) => run.fingerprint === fingerprint && run.workers === workers &&
    Date.parse(run.completedAt) < before && Date.parse(run.completedAt) >= before - maxAgeDays * day);
  if (new Set(fresh.map((run) => run.runId)).size !== fresh.length) throw Error("duplicate training run");
  const fallback = (reason: string) => ({ mode: "native" as const, reason, shards: native, trainingRuns: fresh.length });
  if (fresh.length < minRuns) return fallback("insufficient-compatible-history");
  const costs = new Map(paths.map((file) => [file, [] as number[]]));
  for (const run of fresh) for (const [file, ms] of run.costs) if (costs.has(file)) {
    if (!finiteCost(ms)) throw Error(`invalid historical cost for ${file}`);
    costs.get(file)!.push(ms);
  }
  const weights = new Map([...costs].filter(([, values]) => values.length).map(([file, values]) => [file, Math.max(1, median(values))]));
  if ([...timingFiles.keys()].some((file) => !weights.has(file))) return fallback("timing-history-missing");
  const ordinary = [...weights].filter(([file]) => daemonProject(file) === "parallel").map(([, weight]) => weight);
  if (!ordinary.length) return fallback("ordinary-history-missing");
  const estimate = percentile(ordinary, 0.75);
  const shards = native.map((files) => files.filter((file) => daemonProject(file) !== "parallel"));
  const missing = paths.filter((file) => !weights.has(file));
  if (missing.some((file) => daemonProject(file) !== "parallel")) return fallback("isolated-project-history-missing");
  for (const file of missing) weights.set(file, estimate);
  const cost = (file: string) => weights.get(file)!;
  const load = shards.map((files) => estimatedSeconds(files, weights, workers) * 1000);
  const ordinaryFiles = paths.filter((file) => daemonProject(file) === "parallel");
  ordinaryFiles.sort((a, b) => cost(b) - cost(a) || compare(a, b));
  for (const file of ordinaryFiles) {
    const i = shardList((n) => n).sort((a, b) => load[a]! - load[b]! || shards[a]!.length - shards[b]!.length || a - b)[0]!;
    shards[i]!.push(file);
    load[i] = load[i]! + cost(file) / workers;
  }
  if (shards.some((rows) => !rows.length) || shards.flat().length !== paths.length ||
    new Set(shards.flat()).size !== paths.length) throw Error("invalid weighted partition");
  return { mode: "weighted" as const, shards, trainingRuns: fresh.length, trainingRunIds: fresh.map((r) => r.runId).sort((a, b) => a - b),
    missingWeights: missing.length, p75Ms: estimate, weights: [...weights].sort(([a], [b]) => compare(a, b)) };
}

export function evaluateHistory(history: readonly HistoricalRun[]) {
  const scores = [], fallbacks = [];
  for (const run of history.toSorted((a, b) => compare(a.createdAt, b.createdAt) || compare(a.runId, b.runId))) {
    const paths = run.costs.map(([file]) => file);
    const plan = weightedPlan(paths, history, { cutoff: run.createdAt, fingerprint: run.fingerprint, workers: run.workers });
    if (plan.mode !== "weighted") {
      fallbacks.push({ runId: run.runId, reason: plan.reason, trainingRuns: plan.trainingRuns });
      continue;
    }
    const costs = new Map(run.costs);
    const native = nativeShards(paths);
    const weighted = plan.shards.map((files, i) => {
      const shift = estimatedSeconds(files, costs, run.workers) - estimatedSeconds(native[i]!, costs, run.workers);
      const prediction = run.wallSeconds[i]! + shift;
      if (!(prediction > 0)) throw Error(`invalid projected job time for ${run.runId}`);
      return prediction;
    });
    const metrics = (seconds: readonly number[]) => ({ max: Math.max(...seconds), spread: Math.max(...seconds) - Math.min(...seconds),
      runnerMinutes: add(seconds) / 60, roundedRunnerMinutes: add(seconds.map((s) => Math.ceil(s / 60))) });
    scores.push({ runId: run.runId, createdAt: run.createdAt, trainingRuns: plan.trainingRuns,
      missingWeights: plan.missingWeights, actual: metrics(run.wallSeconds), projected: metrics(weighted) });
  }
  const summary: Partial<Record<MetricName, MetricSummary>> = {};
  if (scores.length) for (const key of metricNames) {
    const a = scores.map((s) => s.actual[key]), b = scores.map((s) => s.projected[key]);
    const improvement = scores.map((s) => s.actual[key] - s.projected[key]);
    summary[key] = { actualMedian: median(a), actualP90: percentile(a, 0.9), projectedMedian: median(b),
      projectedP90: percentile(b, 0.9), medianPairedReduction: median(improvement) };
  }
  return { scores, fallbacks, summary };
}
