import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseSequencer } from "vitest/node";
import { extractBlob, waitForAll } from "./shard-balancing/history.mjs";
import { daemonProject, evaluateHistory, median, nativeShards, percentile, timingFiles, tmuxFiles,
  weightedPlan } from "./shard-balancing/model.mjs";

const pins = [...timingFiles.keys(), ...tmuxFiles];
const ordinary = Array.from({ length: 17 }, (_, i) => `test/ordinary-${i}.test.ts`);
const paths = [...pins, ...ordinary];
const cutoff = "2026-12-08T12:00:00Z";
const env = { fingerprint: "same", workers: 3, cutoff };
const sample = (runId, completedAt, changes = {}) => ({ runId, completedAt, createdAt: completedAt,
  fingerprint: "same", workers: 3, costs: paths.map((p, i) => [p, 100 + i]), wallSeconds: [60, 65, 63, 61, 63, 65], ...changes });
const training = [1, 2, 3].map((id) => sample(id, `2026-12-07T12:0${id}:00Z`));

test("the six balanced native slices match Vitest itself even when the count is not divisible by six", async () => {
  const root = "/some/daemon";
  const specs = paths.map((p) => ({ moduleId: `${root}/${p}` }));
  const actual = [];
  for (let index = 1; index <= 6; index++) {
    const split = await new BaseSequencer({ config: { root, shard: { index, count: 6 } } }).shard(specs);
    actual.push(split.map((spec) => spec.moduleId.slice(root.length + 1)));
  }
  assert.deepEqual(nativeShards(paths), actual);
  assert.throws(() => nativeShards([...paths, paths[0]]), /invalid/);
});

test("weighted replay is deterministic, holds out the future and pins all nonparallel files", () => {
  const added = "test/new.test.ts";
  const universe = [...paths, added];
  const plan = weightedPlan(universe, training, env);
  const future = sample(99, cutoff, { costs: [[ordinary[0], 1e9], [added, 1e9]] });
  assert.deepEqual(weightedPlan(universe.toReversed(), [future, ...training.toReversed()], env), plan);
  assert.equal(plan.mode, "weighted");
  assert.equal(plan.trainingRuns, 3);
  assert.equal(new Map(plan.weights).get(added), percentile(ordinary.map((file) => new Map(training[0].costs).get(file)), 0.75));
  assert.deepEqual(plan.shards.flat().sort(), universe.toSorted());
  const native = nativeShards(universe);
  for (let i = 0; i < 6; i++) assert.deepEqual(plan.shards[i].filter((f) => daemonProject(f) !== "parallel"),
    native[i].filter((f) => daemonProject(f) !== "parallel"));
  assert.equal(median([6, 2, 5, 1]), 3.5);
});

test("fallback is whole-plan native when history is stale, incompatible, or lacks a timing file", () => {
  const incompatible = sample(2, "2026-12-06T12:00:00Z", { workers: 4 });
  const stale = sample(3, "2026-10-06T12:00:00Z");
  let plan = weightedPlan(paths, [training[0], incompatible, stale], env);
  assert.equal(plan.reason, "insufficient-compatible-history");
  assert.deepEqual(plan.shards, nativeShards(paths));
  plan = weightedPlan(paths, training.map((r) => ({ ...r, costs: r.costs.filter(([file]) => file !== pins[0]) })), env);
  assert.equal(plan.reason, "timing-history-missing");
  assert.deepEqual(plan.shards, nativeShards(paths));
});

test("history scores only a chronological holdout with enough completed training runs", () => {
  const later = sample(4, "2026-12-08T12:05:00Z", { createdAt: cutoff });
  const { scores, fallbacks, summary } = evaluateHistory([later, ...training]);
  assert.deepEqual(scores.map(({ runId, trainingRuns }) => [runId, trainingRuns]), [[4, 3]]);
  assert.equal(fallbacks.length, 3);
  assert.equal(summary.max.actualMedian, 65);
});

test("archive batches preserve order and drain pending operations before rejecting", async () => {
  const slow = Promise.withResolvers();
  const failure = new Error("invalid archive digest");
  let rejected = false;
  const batch = waitForAll([Promise.reject(failure), slow.promise]);
  void batch.catch(() => { rejected = true; });
  await new Promise(setImmediate);
  assert.equal(rejected, false);
  slow.resolve("download complete");
  await assert.rejects(batch, failure);
  assert.deepEqual(await waitForAll([Promise.resolve("report"), Promise.resolve("blob")]), ["report", "blob"]);
});

// Minimal reference table in the pinned Vitest/blob shape.
function fakeBlob(edit) {
  const table = [null];
  const ref = (v) => String(table.push(v) - 1);
  const rows = [1, 2, 3].map((i) => {
    const file = `test/file-${i}.test.ts`;
    const row = { filepath: ref(`/home/runner/work/openrig/openrig/packages/daemon/${file}`), projectName: ref("parallel"),
      pool: ref("forks"), result: ref({ state: ref("pass"), duration: 50 }), concurrencyId: i,
      collectDuration: 11, setupDuration: 3, prepareDuration: 2, environmentLoad: 4 };
    return ref(edit && i === 3 ? edit(row) : row);
  });
  table[0] = [ref("5.1.2"), ref(rows), ref([]), null, 100, ref({})];
  return JSON.stringify(table);
}

test("blob extraction keeps per-file phase costs, rejects missing telemetry and cross-shard evidence", () => {
  const expected = [1, 2, 3].map((i) => `test/file-${i}.test.ts`);
  assert.deepEqual(extractBlob(fakeBlob(), expected), expected.map((file) => [file, 70]));
  assert.throws(() => extractBlob(fakeBlob((row) => ({ ...row, concurrencyId: 2 })), expected), /worker slots/);
  assert.throws(() => extractBlob(fakeBlob((row) => ({ ...row, prepareDuration: -1 })), expected), /phase timing/);
  assert.throws(() => extractBlob(fakeBlob(), expected.slice(1)), /membership/);
});
