import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";
import {
  discoverVitestFiles,
  formatCompletenessMarkdown,
  verifyShardCompleteness,
} from "./ci-shard-completeness.mjs";

const script = fileURLToPath(new URL("ci-shard-completeness.mjs", import.meta.url));
const repoRoot = path.resolve(path.dirname(script), "..");
const pkgDir = "/repo/packages/daemon";

const makeReport = (entries, { success = true, extra = {} } = {}) => {
  const testResults = entries.map((entry) => {
    const {
      rel,
      status = "passed",
      startTime = 1000,
      endTime = 1100,
      assertions = ["passed", "passed"],
    } = entry;
    return {
      name: `${pkgDir}/${rel}`,
      status,
      startTime,
      endTime,
      assertionResults: assertions.map((st, idx) => ({
        fullName: `${rel}#${idx}`,
        status: st,
      })),
    };
  });
  return { success, testResults, ...extra };
};

test("passes when every expected file ran once, all passed, merged cleanly, and timing files ran in isolation", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts", "test/timing.test.ts"];
  const shard1 = makeReport([
    { rel: "test/a.test.ts", startTime: 1000, endTime: 1200, assertions: ["passed", "skipped"] },
    { rel: "test/timing.test.ts", startTime: 1250, endTime: 1500, assertions: ["passed"] },
  ], { extra: { numTotalTests: 3, numPendingTests: 1 } });
  const shard2 = makeReport([
    { rel: "test/b.test.ts", startTime: 1010, endTime: 1300, assertions: ["passed", "todo"] },
  ], { extra: { numTotalTests: 2, numTodoTests: 1 } });
  const merged = makeReport([
    { rel: "test/a.test.ts", startTime: 1000, endTime: 1200, assertions: ["passed", "skipped"] },
    { rel: "test/b.test.ts", startTime: 1010, endTime: 1300, assertions: ["passed", "todo"] },
    { rel: "test/timing.test.ts", startTime: 1250, endTime: 1500, assertions: ["passed"] },
  ], { extra: { numTotalTests: 5, numPendingTests: 1, numTodoTests: 1 } });

  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
    isolatedFiles: ["test/timing.test.ts"],
  });

  assert.equal(verdict.ok, true, verdict.errors.join("; "));
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.extra, []);
  assert.deepEqual(verdict.duplicates, []);
  assert.equal(verdict.mergedFileCount, 3);
  assert.equal(verdict.mergedTestSum, 5);
  assert.deepEqual(verdict.mergedCounts, { passed: 3, failed: 0, skipped: 1, todo: 1 });
  assert.equal(verdict.isolation.length, 1);
  assert.equal(verdict.isolation[0].ok, true);
  assert.equal(verdict.isolation[0].shard, "shard-1");
  assert.deepEqual(verdict.isolation[0].overlappingFiles, []);
  assert.equal(verdict.isolation[0].minGapBeforeMs, 50);
  const md = formatCompletenessMarkdown(verdict);
  assert.match(md, /Shard completeness & pass integrity \(PASSED\)/);
  assert.match(md, /`test\/timing\.test\.ts`: no test-interval overlap in `shard-1` \(0 overlapping files/);
});

test("fails loudly when a test failed even if file sets and total counts match", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts"];
  const shard1 = makeReport([{ rel: "test/a.test.ts", status: "failed", assertions: ["passed", "failed"] }], { success: false });
  const shard2 = makeReport([{ rel: "test/b.test.ts", assertions: ["passed"] }]);
  const merged = makeReport([
    { rel: "test/a.test.ts", status: "failed", assertions: ["passed", "failed"] },
    { rel: "test/b.test.ts", assertions: ["passed"] },
  ], { success: false });

  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => /shard-1 reported success=false/.test(e)));
  assert.ok(verdict.errors.some((e) => /Merged report reported success=false/.test(e)));
  assert.ok(verdict.errors.some((e) => /1 failed assertion\(s\) in shard reports/.test(e)));
});

test("fails loudly when a file failed in afterAll/load even if every assertion passed", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts"];
  const shard1 = makeReport([{ rel: "test/a.test.ts", status: "failed", assertions: ["passed"] }], { success: true });
  const shard2 = makeReport([{ rel: "test/b.test.ts", assertions: ["passed"] }]);
  const merged = makeReport([
    { rel: "test/a.test.ts", status: "failed", assertions: ["passed"] },
    { rel: "test/b.test.ts", assertions: ["passed"] },
  ], { success: true });

  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => /non-passing test file\(s\) in shard reports/.test(e)));
  assert.ok(verdict.errors.some((e) => /non-passing test file\(s\) in merged report/.test(e)));
});

test("fails loudly on per-status mismatch even when total assertion count matches", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts"];
  const shard1 = makeReport([{ rel: "test/a.test.ts", assertions: ["passed", "skipped"] }]);
  const shard2 = makeReport([{ rel: "test/b.test.ts", assertions: ["passed"] }]);
  const merged = makeReport([
    { rel: "test/a.test.ts", assertions: ["passed", "passed"] },
    { rel: "test/b.test.ts", assertions: ["passed"] },
  ]);

  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => /Assertion status 'passed' mismatch/.test(e)));
  assert.ok(verdict.errors.some((e) => /Assertion status 'skipped' mismatch/.test(e)));
});

test("fails loudly on per-file status misattribution even when global status totals match", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts"];
  const shard1 = makeReport([{ rel: "test/a.test.ts", assertions: ["passed", "skipped"] }]);
  const shard2 = makeReport([{ rel: "test/b.test.ts", assertions: ["passed", "passed"] }]);
  const merged = makeReport([
    { rel: "test/a.test.ts", assertions: ["passed", "passed"] },
    { rel: "test/b.test.ts", assertions: ["passed", "skipped"] },
  ]);

  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => /Per-file assertion status 'skipped' mismatch for test\/a\.test\.ts/.test(e)));
  assert.ok(verdict.errors.some((e) => /Per-file assertion status 'skipped' mismatch for test\/b\.test\.ts/.test(e)));
});

test("rejects reports declaring more numTotalTests than recorded assertion results", () => {
  const expected = ["test/a.test.ts"];
  const truncated = makeReport([{ rel: "test/a.test.ts", assertions: ["passed"] }], { extra: { numTotalTests: 2 } });
  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: truncated,
    shardReports: [{ label: "shard-1", report: truncated }],
    expectedShardCount: 1,
    packageDir: pkgDir,
  });

  assert.equal(verdict.ok, false);
  assert.ok(verdict.errors.some((e) => /declared numTotalTests=2 does not match recorded assertion count=1/.test(e)));
});

test("rejects incomplete ('pending') and unknown assertion statuses even when shard and merged totals match", () => {
  for (const badStatus of ["pending", "disabled", "bogus_status"]) {
    const expected = ["test/a.test.ts", "test/b.test.ts"];
    const shard1 = makeReport([{ rel: "test/a.test.ts", assertions: ["passed", badStatus] }], { extra: { numTotalTests: 2 } });
    const shard2 = makeReport([{ rel: "test/b.test.ts", assertions: ["passed"] }], { extra: { numTotalTests: 1 } });
    const merged = makeReport([
      { rel: "test/a.test.ts", assertions: ["passed", badStatus] },
      { rel: "test/b.test.ts", assertions: ["passed"] },
    ], { extra: { numTotalTests: 3 } });

    const verdict = verifyShardCompleteness({
      expectedFiles: expected,
      mergedReport: merged,
      shardReports: [
        { label: "shard-1", report: shard1 },
        { label: "shard-2", report: shard2 },
      ],
      expectedShardCount: 2,
      packageDir: pkgDir,
    });

    assert.equal(verdict.ok, false, `must reject status '${badStatus}'`);
    assert.ok(
      verdict.errors.some((e) => e.includes("(shard-1)") && e.includes("test/a.test.ts") && e.includes(`'${badStatus}'`)),
      `shard error must name report, file, and status '${badStatus}': ${verdict.errors.join("; ")}`,
    );
    assert.ok(
      verdict.errors.some((e) => e.includes("(merged)") && e.includes("test/a.test.ts") && e.includes(`'${badStatus}'`)),
      `merged error must name report, file, and status '${badStatus}': ${verdict.errors.join("; ")}`,
    );
  }
});

test("fails loudly when an expected file is missing, duplicated, or a shard/report is missing or malformed", () => {
  const expected = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
  const shard1 = makeReport([{ rel: "test/a.test.ts" }]);
  const shard2 = makeReport([{ rel: "test/b.test.ts" }]);
  const merged = makeReport([{ rel: "test/a.test.ts" }, { rel: "test/b.test.ts" }]);

  const missing = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: shard1 },
      { label: "shard-2", report: shard2 },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missing, ["test/c.test.ts"]);

  const dup = verifyShardCompleteness({
    expectedFiles: ["test/a.test.ts", "test/b.test.ts"],
    mergedReport: merged,
    shardReports: [
      { label: "shard-1", report: makeReport([{ rel: "test/a.test.ts" }, { rel: "test/b.test.ts" }]) },
      { label: "shard-2", report: makeReport([{ rel: "test/b.test.ts" }]) },
    ],
    expectedShardCount: 2,
    packageDir: pkgDir,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicates.length, 1);
  assert.equal(dup.duplicates[0].file, "test/b.test.ts");

  const malformed = verifyShardCompleteness({
    expectedFiles: ["test/a.test.ts"],
    mergedReport: { testResults: [] }, // missing boolean `success`
    shardReports: [{ label: "shard-1", report: { testResults: [] } }],
    expectedShardCount: 1,
    packageDir: pkgDir,
  });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some((e) => /missing boolean success field/.test(e)));
});

test("fails loudly when a timing-isolated file overlaps in wall-clock time with another file in its shard", () => {
  const expected = ["test/a.test.ts", "test/timing.test.ts"];
  const shard1 = makeReport([
    { rel: "test/a.test.ts", startTime: 1000, endTime: 1400 },
    { rel: "test/timing.test.ts", startTime: 1300, endTime: 1600 },
  ]);
  const verdict = verifyShardCompleteness({
    expectedFiles: expected,
    mergedReport: shard1,
    shardReports: [{ label: "shard-1", report: shard1 }],
    expectedShardCount: 1,
    packageDir: pkgDir,
    isolatedFiles: ["test/timing.test.ts"],
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.isolation[0].ok, false);
  assert.deepEqual(verdict.isolation[0].overlappingFiles, ["test/a.test.ts"]);
  assert.ok(verdict.errors.some((e) => /overlapped test intervals with 1 other file/.test(e)));
});

test("CLI rejects non-integer or non-positive --shard-count immediately before enumerating files", () => {
  for (const bad of ["Infinity", "0", "-1", "1.5", "NaN"]) {
    const res = spawnSync(process.execPath, [
      script,
      "--package-dir", pkgDir,
      "--shard-count", bad,
      "--merged", "/nonexistent/merged.json",
      "--shards-dir", "/nonexistent/json",
    ], { encoding: "utf8" });
    assert.equal(res.status, 1, `expected exit 1 for --shard-count ${bad}`);
    assert.match(res.stderr, /usage: ci-shard-completeness\.mjs/, `bad=${bad}`);
  }
});

test("CLI fails loudly on missing or empty shard blob files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ci-shard-missing-blob-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const shardsDir = path.join(dir, "json");
  const blobsDir = path.join(dir, "blobs");
  mkdirSync(shardsDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  const expectedPath = path.join(dir, "expected.json");
  writeFileSync(expectedPath, JSON.stringify(["test/a.test.ts", "test/b.test.ts"]));
  const s1 = makeReport([{ rel: "test/a.test.ts" }]);
  const s2 = makeReport([{ rel: "test/b.test.ts" }]);
  const merged = makeReport([{ rel: "test/a.test.ts" }, { rel: "test/b.test.ts" }]);
  writeFileSync(path.join(shardsDir, "shard-1.json"), JSON.stringify(s1));
  writeFileSync(path.join(shardsDir, "shard-2.json"), JSON.stringify(s2));
  writeFileSync(path.join(dir, "merged.json"), JSON.stringify(merged));
  writeFileSync(path.join(blobsDir, "shard-1.blob"), "non-empty");
  // shard-2.blob intentionally missing

  const res = spawnSync(process.execPath, [
    script,
    "--package-dir", pkgDir,
    "--shard-count", "2",
    "--merged", path.join(dir, "merged.json"),
    "--shards-dir", shardsDir,
    "--blobs-dir", blobsDir,
    "--expected-files", expectedPath,
  ], { encoding: "utf8" });

  assert.equal(res.status, 1);
  assert.match(res.stdout, /Missing shard blob file: shard-2\.blob/);
});

test("discoverVitestFiles returns normalized package-relative paths across all daemon Vitest projects", () => {
  const daemonDir = path.join(repoRoot, "packages", "daemon");
  const discovered = discoverVitestFiles(daemonDir);
  assert.ok(discovered.length > 1000, `expected >1000 daemon test files, got ${discovered.length}`);
  assert.ok(discovered.every((f) => f.startsWith("test/") && f.endsWith(".test.ts")), "all paths must be normalized without project prefixes");
  assert.ok(discovered.includes("test/ps-summary-stall-red.test.ts"), "includes timing-ps project file");
  assert.ok(discovered.includes("test/runner-conformance-beat.test.ts"), "includes timing-beat project file");
});

test("CLI verifies real Vitest 2-shard blob + mergeReports + groupOrder timing-isolation end-to-end", (t) => {
  // Uses a fast self-contained Vitest project config mirroring packages/daemon/vitest.config.ts
  // (parallel groupOrder: 0, timing-a groupOrder: 1, timing-b groupOrder: 2) so we prove
  // observationally via recorded [startTime, endTime] that sharded Vitest keeps groupOrder>0
  // files isolated from parallel workers while merging into one verified report.
  const dir = mkdtempSync(path.join(tmpdir(), "ci-shard-vitest-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fixturePkg = path.join(dir, "pkg");
  const testDir = path.join(fixturePkg, "test");
  const shardsDir = path.join(dir, "json");
  const blobsDir = path.join(dir, "blobs");
  mkdirSync(testDir, { recursive: true });
  mkdirSync(shardsDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  const vitestBin = path.join(repoRoot, "node_modules", ".bin", "vitest");
  const vitestConfigUrl = pathToFileURL(path.join(repoRoot, "node_modules", "vitest", "dist", "config.js")).href;
  const vitestApiUrl = pathToFileURL(path.join(repoRoot, "node_modules", "vitest", "dist", "index.js")).href;

  writeFileSync(
    path.join(fixturePkg, "vitest.config.mjs"),
    `import { defineConfig } from ${JSON.stringify(vitestConfigUrl)};
const timing = ["test/timing-a.test.mjs", "test/timing-b.test.mjs"];
export default defineConfig({
  test: {
    projects: [
      { extends: true, test: { name: "parallel", include: ["test/**/*.test.mjs"], exclude: timing, sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: "timing-a", include: [timing[0]], sequence: { groupOrder: 1 } } },
      { extends: true, test: { name: "timing-b", include: [timing[1]], sequence: { groupOrder: 2 } } },
    ],
  },
});
`,
  );

  const testFiles = [
    "test/p1.test.mjs",
    "test/p2.test.mjs",
    "test/p3.test.mjs",
    "test/p4.test.mjs",
    "test/timing-a.test.mjs",
    "test/timing-b.test.mjs",
  ];
  for (const rel of testFiles) {
    writeFileSync(
      path.join(fixturePkg, rel),
      `import { expect, it } from ${JSON.stringify(vitestApiUrl)};
it(${JSON.stringify(rel)}, async () => {
  await new Promise((r) => setTimeout(r, 80));
  expect(1 + 1).toBe(2);
});
`,
    );
  }

  for (const shard of [1, 2]) {
    execFileSync(vitestBin, [
      "run",
      `--shard=${shard}/2`,
      "--maxWorkers=2",
      "--reporter=blob",
      `--outputFile.blob=${path.join(blobsDir, `shard-${shard}.blob`)}`,
      "--reporter=json",
      `--outputFile.json=${path.join(shardsDir, `shard-${shard}.json`)}`,
      "--includeTaskLocation",
    ], { cwd: fixturePkg, stdio: "pipe" });
  }

  const mergedJson = path.join(dir, "merged.json");
  execFileSync(vitestBin, [
    "run",
    `--mergeReports=${blobsDir}`,
    "--reporter=json",
    `--outputFile.json=${mergedJson}`,
  ], { cwd: fixturePkg, stdio: "pipe" });

  const expectedPath = path.join(dir, "expected.json");
  writeFileSync(expectedPath, JSON.stringify(testFiles));
  const outJson = path.join(dir, "verdict.json");

  const res = spawnSync(process.execPath, [
    script,
    "--package-dir", fixturePkg,
    "--shard-count", "2",
    "--merged", mergedJson,
    "--shards-dir", shardsDir,
    "--blobs-dir", blobsDir,
    "--expected-files", expectedPath,
    "--isolated-file", "test/timing-a.test.mjs",
    "--isolated-file", "test/timing-b.test.mjs",
    "--out", outJson,
  ], { encoding: "utf8" });

  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /Shard completeness & pass integrity \(PASSED\)/);
  assert.match(res.stdout, /no test-interval overlap/);
  const verdict = JSON.parse(readFileSync(outJson, "utf8"));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.mergedFileCount, 6);
  assert.deepEqual(verdict.missing, []);
  assert.deepEqual(verdict.duplicates, []);
  assert.equal(verdict.isolation.length, 2);
  for (const item of verdict.isolation) {
    assert.equal(item.ok, true, `${item.file} must be isolated`);
    assert.deepEqual(item.overlappingFiles, [], `${item.file} had overlapping files`);
  }
});

test("CLI rejects a real Vitest 2-shard run when one shard has a failing test even though file counts match", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ci-shard-vitest-fail-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fixturePkg = path.join(dir, "pkg");
  const testDir = path.join(fixturePkg, "test");
  const shardsDir = path.join(dir, "json");
  const blobsDir = path.join(dir, "blobs");
  mkdirSync(testDir, { recursive: true });
  mkdirSync(shardsDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  const vitestBin = path.join(repoRoot, "node_modules", ".bin", "vitest");
  const vitestApiUrl = pathToFileURL(path.join(repoRoot, "node_modules", "vitest", "dist", "index.js")).href;
  const testFiles = ["test/pass.test.mjs", "test/fail.test.mjs"];

  writeFileSync(
    path.join(fixturePkg, "test/pass.test.mjs"),
    `import { expect, it } from ${JSON.stringify(vitestApiUrl)}; it("passes", () => expect(1).toBe(1));\n`,
  );
  writeFileSync(
    path.join(fixturePkg, "test/fail.test.mjs"),
    `import { expect, it } from ${JSON.stringify(vitestApiUrl)}; it("fails", () => expect(1).toBe(2));\n`,
  );

  for (const shard of [1, 2]) {
    spawnSync(vitestBin, [
      "run",
      `--shard=${shard}/2`,
      "--reporter=blob",
      `--outputFile.blob=${path.join(blobsDir, `shard-${shard}.blob`)}`,
      "--reporter=json",
      `--outputFile.json=${path.join(shardsDir, `shard-${shard}.json`)}`,
    ], { cwd: fixturePkg, stdio: "pipe" });
  }

  const mergedJson = path.join(dir, "merged.json");
  const mergeRun = spawnSync(vitestBin, [
    "run",
    `--mergeReports=${blobsDir}`,
    "--reporter=json",
    `--outputFile.json=${mergedJson}`,
  ], { cwd: fixturePkg, encoding: "utf8", stdio: "pipe" });
  assert.equal(
    mergeRun.error,
    undefined,
    `vitest --mergeReports failed to spawn: ${mergeRun.error?.message}`,
  );
  assert.equal(
    mergeRun.signal,
    null,
    `vitest --mergeReports terminated by signal ${mergeRun.signal}; stderr:\n${mergeRun.stderr}`,
  );
  assert.equal(
    mergeRun.status,
    1,
    `vitest --mergeReports must exit 1 on test failure (got ${mergeRun.status}); stderr:\n${mergeRun.stderr}`,
  );

  const expectedPath = path.join(dir, "expected.json");
  writeFileSync(expectedPath, JSON.stringify(testFiles));
  const outJson = path.join(dir, "verdict.json");

  const res = spawnSync(process.execPath, [
    script,
    "--package-dir", fixturePkg,
    "--shard-count", "2",
    "--merged", mergedJson,
    "--shards-dir", shardsDir,
    "--blobs-dir", blobsDir,
    "--expected-files", expectedPath,
    "--out", outJson,
  ], { encoding: "utf8" });

  assert.equal(res.status, 1, "completeness verifier must exit 1 when any test failed");
  const verdict = JSON.parse(readFileSync(outJson, "utf8"));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.mergedFileCount, 2);
  assert.equal(verdict.mergedCounts.failed, 1);
  assert.ok(verdict.errors.some((e) => /reported success=false/.test(e)));
});

test("tests.yml shards daemon-ubuntu into 6 confined shards, keeps triggers unchanged, and enforces fail-closed aggregation", () => {
  const doc = YAML.parse(readFileSync(path.join(repoRoot, ".github", "workflows", "tests.yml"), "utf8"));
  assert.deepEqual(Object.keys(doc.on).sort(), ["pull_request", "push", "workflow_dispatch"]);
  // A push runs these jobs only on a release branch (release-<version>), on exactly the commit it's cut at; an ordinary main
  // push still doesn't.
  assert.deepEqual(doc.on.push.branches, ["main", "release-*"]);
  const releasePush = "github.event_name != 'push' || startsWith(github.ref, 'refs/heads/release-')";

  const shardJob = doc.jobs?.["daemon-ubuntu-shard"];
  assert.ok(shardJob, "daemon-ubuntu-shard exists");
  assert.equal(shardJob.if, `\${{ ${releasePush} }}`);
  assert.equal(shardJob["runs-on"], "ubuntu-latest");
  assert.equal(shardJob["timeout-minutes"], 90);
  assert.equal(shardJob.strategy?.["fail-fast"], false);
  assert.deepEqual(shardJob.strategy?.matrix?.shard, [1, 2, 3, 4, 5, 6]);
  const shardRun = shardJob.steps.map((s) => String(s?.run ?? "")).join("\n");
  assert.match(shardRun, /sudo unshare --net/);
  assert.match(shardRun, /--shard="\$6\/6"/);
  assert.match(shardRun, /--includeTaskLocation/);

  const aggJob = doc.jobs?.["daemon-ubuntu"];
  assert.ok(aggJob, "daemon-ubuntu aggregator preserves exact job id/check name");
  assert.equal(aggJob.if, `\${{ !cancelled() && (${releasePush}) }}`);
  assert.equal(doc.jobs?.["package-tests"]?.if, `\${{ ${releasePush} }}`);
  assert.equal(aggJob["timeout-minutes"], 15);
  assert.equal(aggJob.needs, "daemon-ubuntu-shard");
  const aggRun = aggJob.steps.map((s) => String(s?.run ?? "")).join("\n");
  assert.match(aggRun, /--mergeReports=/);
  assert.match(aggRun, /node scripts\/ci-shard-completeness\.mjs/);
  assert.match(aggRun, /--isolated-file test\/ps-summary-stall-red\.test\.ts/);
  assert.match(aggRun, /--isolated-file test\/runner-conformance-beat\.test\.ts/);
  assert.match(aggRun, /node scripts\/ci-vitest-summary\.mjs/);
  assert.match(aggRun, /SHARDS_RESULT.*!=.*"success"/);
});
