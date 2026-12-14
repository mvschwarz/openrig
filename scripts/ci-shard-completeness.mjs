// Generated from ci-shard-completeness.mts by npm run generate:script-entries.
// Verifies that a sharded Vitest run executed EVERY expected test file exactly once, passed
// cleanly, merged faithfully (both globally and per file), and showed no test-interval overlap
// for timing-isolated files within their shard.
//
// Fail-closed: any missing/empty shard blob or JSON, unreadable or malformed report, declared vs
// recorded `numTotalTests` mismatch, non-passing shard/merged verdict, failed file or assertion,
// missing/extra/duplicate test file, global or per-file status count mismatch between shards and
// merged report, or overlapping recorded `[startTime, endTime]` test intervals on a timing-isolated
// file sets exit code 1 so the aggregator check cannot falsely report success.
// Note: Vitest's JSON reporter derives each file's `startTime`/`endTime` from its individual test
// results (excluding module collection and suite hooks such as `afterAll`), so the overlap check
// covers recorded test intervals only, not full worker-hold spans.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const STATUS_KEYS = ["passed", "failed", "skipped", "todo"];
const SUPPORTED_ASSERTION_STATUSES = new Set(STATUS_KEYS);
function isObject(value) {
    return value !== null && typeof value === "object";
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export function normalizeTestPath(filePath, packageDir) {
    const normFile = String(filePath).replace(/\\/g, "/");
    const normPkg = String(packageDir).replace(/\\/g, "/").replace(/\/+$/, "");
    if (normFile.startsWith(`${normPkg}/`)) {
        return normFile.slice(normPkg.length + 1);
    }
    const pkgParts = normPkg.split("/").filter(Boolean);
    if (pkgParts.length >= 2) {
        const suffix = `/${pkgParts.slice(-2).join("/")}/`;
        const idx = normFile.lastIndexOf(suffix);
        if (idx !== -1)
            return normFile.slice(idx + suffix.length);
    }
    const rel = path.isAbsolute(filePath)
        ? path.relative(packageDir, filePath)
        : filePath;
    return rel.split(path.sep).join("/").replace(/^\.\//, "");
}
export function discoverVitestFiles(packageDir, exec = execFileSync) {
    const vitestBin = path.resolve(packageDir, "..", "..", "node_modules", ".bin", "vitest");
    const cmd = existsSync(vitestBin) ? vitestBin : "npx";
    const args = existsSync(vitestBin)
        ? ["list", "--filesOnly", "--json"]
        : ["vitest", "list", "--filesOnly", "--json"];
    const stdout = exec(cmd, args, {
        cwd: packageDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) {
        throw new Error("Unexpected vitest list --filesOnly --json output: expected array");
    }
    return [...new Set(parsed
            .map((entry) => typeof entry === "string" ? entry : isObject(entry) ? entry.file : undefined)
            .filter(Boolean)
            .map((filePath) => {
            if (typeof filePath !== "string") {
                throw new Error("Unexpected vitest list --filesOnly --json output: expected a file path");
            }
            return normalizeTestPath(filePath, packageDir);
        }))].sort();
}
export function validateVitestReport(parsed, label) {
    if (!isObject(parsed) || Array.isArray(parsed)) {
        throw new Error(`Invalid Vitest JSON report (${label}): expected JSON object`);
    }
    if (typeof parsed.success !== "boolean") {
        throw new Error(`Invalid Vitest JSON report (${label}): missing boolean success field`);
    }
    if (!Array.isArray(parsed.testResults)) {
        throw new Error(`Invalid Vitest JSON report (${label}): missing testResults array`);
    }
    for (let i = 0; i < parsed.testResults.length; i++) {
        const file = parsed.testResults[i];
        if (!isObject(file) || typeof file.name !== "string" || file.name.length === 0) {
            throw new Error(`Invalid Vitest JSON report (${label}): testResults[${i}] missing file name`);
        }
        if (typeof file.status !== "string" || file.status.length === 0) {
            throw new Error(`Invalid Vitest JSON report (${label}): testResults[${i}] (${file.name}) missing status`);
        }
        if (!Array.isArray(file.assertionResults)) {
            throw new Error(`Invalid Vitest JSON report (${label}): testResults[${i}] (${file.name}) missing assertionResults array`);
        }
        for (let j = 0; j < file.assertionResults.length; j++) {
            const assertion = file.assertionResults[j];
            if (!isObject(assertion) || typeof assertion.status !== "string") {
                throw new Error(`Invalid Vitest JSON report (${label}): testResults[${i}].assertionResults[${j}] missing status`);
            }
            if (!SUPPORTED_ASSERTION_STATUSES.has(assertion.status)) {
                throw new Error(`Invalid Vitest JSON report (${label}): unsupported assertion status '${assertion.status}' in ${file.name} (assertionResults[${j}])`);
            }
        }
    }
    if (parsed.numTotalTests !== undefined) {
        if (typeof parsed.numTotalTests !== "number" || !Number.isSafeInteger(parsed.numTotalTests) || parsed.numTotalTests < 0) {
            throw new Error(`Invalid Vitest JSON report (${label}): invalid numTotalTests=${String(parsed.numTotalTests)}`);
        }
        const recordedAssertions = parsed.testResults.reduce((sum, file) => sum + file.assertionResults.length, 0);
        if (parsed.numTotalTests !== recordedAssertions) {
            throw new Error(`Invalid Vitest JSON report (${label}): declared numTotalTests=${parsed.numTotalTests} does not match recorded assertion count=${recordedAssertions}`);
        }
    }
    return parsed;
}
function readJsonReport(filePath, label) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(filePath, "utf8"));
    }
    catch (error) {
        throw new Error(`Unreadable Vitest JSON report (${label}) at ${filePath}: ${errorMessage(error)}`);
    }
    return validateVitestReport(parsed, label);
}
function emptyCounts() {
    return { passed: 0, failed: 0, skipped: 0, todo: 0 };
}
function tallyFileAssertions(file, counts) {
    const fileCounts = emptyCounts();
    let total = 0;
    for (const assertion of file.assertionResults) {
        const st = assertion.status;
        if (!SUPPORTED_ASSERTION_STATUSES.has(st)) {
            throw new Error(`Unsupported assertion status '${st}' in ${file.name}`);
        }
        total++;
        counts[st]++;
        fileCounts[st]++;
    }
    return { total, fileCounts };
}
function validInterval(file) {
    return (typeof file.startTime === "number" &&
        Number.isFinite(file.startTime) &&
        typeof file.endTime === "number" &&
        Number.isFinite(file.endTime) &&
        file.endTime >= file.startTime);
}
export function verifyShardCompleteness({ expectedFiles, mergedReport: mergedInput, shardReports, expectedShardCount, packageDir, isolatedFiles = [], }) {
    const errors = [];
    const expected = [...new Set(expectedFiles.map((f) => normalizeTestPath(f, packageDir)))].sort();
    const expectedSet = new Set(expected);
    const isolatedList = [...new Set(isolatedFiles.map((f) => normalizeTestPath(f, packageDir)))].sort();
    if (!Number.isInteger(expectedShardCount) || expectedShardCount < 1) {
        errors.push(`Invalid expectedShardCount: ${expectedShardCount}`);
    }
    if (expected.length === 0) {
        errors.push("Expected test file universe is empty");
    }
    if (shardReports.length !== expectedShardCount) {
        errors.push(`Expected ${expectedShardCount} shard report(s), found ${shardReports.length}`);
    }
    // Validate report schemas up front so partial/corrupted objects cannot sneak through.
    let mergedReport;
    try {
        mergedReport = validateVitestReport(mergedInput, "merged");
    }
    catch (error) {
        errors.push(errorMessage(error));
    }
    const validShards = [];
    for (const shard of shardReports) {
        try {
            validShards.push({ label: shard.label, report: validateVitestReport(shard.report, shard.label) });
        }
        catch (error) {
            errors.push(errorMessage(error));
        }
    }
    const fileOwners = new Map();
    const shardFileCounts = new Map();
    const shardCounts = emptyCounts();
    const failedShardFiles = [];
    let shardFileSum = 0;
    let shardTestSum = 0;
    for (const shard of validShards) {
        const results = shard.report.testResults;
        if (shard.report.success !== true) {
            errors.push(`${shard.label} reported success=${String(shard.report.success)}`);
        }
        if (typeof shard.report.numFailedTests === "number" && shard.report.numFailedTests > 0) {
            errors.push(`${shard.label} reported numFailedTests=${shard.report.numFailedTests}`);
        }
        if (typeof shard.report.numFailedTestSuites === "number" && shard.report.numFailedTestSuites > 0) {
            errors.push(`${shard.label} reported numFailedTestSuites=${shard.report.numFailedTestSuites}`);
        }
        if (results.length === 0 && expected.length >= expectedShardCount) {
            errors.push(`${shard.label} executed 0 test files`);
        }
        const shardSeen = new Set();
        for (const file of results) {
            const rel = normalizeTestPath(file.name, packageDir);
            shardFileSum++;
            if (shardSeen.has(rel)) {
                errors.push(`${shard.label} contains duplicate entry for ${rel}`);
            }
            shardSeen.add(rel);
            const owners = fileOwners.get(rel) ?? [];
            owners.push(shard.label);
            fileOwners.set(rel, owners);
            if (file.status !== "passed") {
                failedShardFiles.push(`${shard.label}:${rel} (${file.status})`);
            }
            const { total, fileCounts } = tallyFileAssertions(file, shardCounts);
            shardTestSum += total;
            if (!shardFileCounts.has(rel))
                shardFileCounts.set(rel, fileCounts);
        }
    }
    if (failedShardFiles.length > 0) {
        errors.push(`${failedShardFiles.length} non-passing test file(s) in shard reports (first: ${failedShardFiles[0]})`);
    }
    if (shardCounts.failed > 0) {
        errors.push(`${shardCounts.failed} failed assertion(s) in shard reports`);
    }
    const duplicates = [];
    for (const [file, owners] of fileOwners.entries()) {
        if (owners.length > 1) {
            duplicates.push({ file, shards: owners });
        }
    }
    duplicates.sort((a, b) => a.file.localeCompare(b.file));
    if (duplicates.length > 0) {
        errors.push(`${duplicates.length} test file(s) ran in multiple shards (first: ${duplicates[0].file} in ${duplicates[0].shards.join(", ")})`);
    }
    const mergedCounts = emptyCounts();
    const mergedFileCounts = new Map();
    const mergedFiles = [];
    const mergedSeen = new Set();
    const failedMergedFiles = [];
    let mergedTestSum = 0;
    if (mergedReport) {
        if (mergedReport.success !== true) {
            errors.push(`Merged report reported success=${String(mergedReport.success)}`);
        }
        if (typeof mergedReport.numFailedTests === "number" && mergedReport.numFailedTests > 0) {
            errors.push(`Merged report reported numFailedTests=${mergedReport.numFailedTests}`);
        }
        if (typeof mergedReport.numFailedTestSuites === "number" && mergedReport.numFailedTestSuites > 0) {
            errors.push(`Merged report reported numFailedTestSuites=${mergedReport.numFailedTestSuites}`);
        }
        for (const file of mergedReport.testResults) {
            const rel = normalizeTestPath(file.name, packageDir);
            mergedFiles.push(rel);
            mergedSeen.add(rel);
            if (file.status !== "passed") {
                failedMergedFiles.push(`${rel} (${file.status})`);
            }
            const { total, fileCounts } = tallyFileAssertions(file, mergedCounts);
            mergedTestSum += total;
            if (!mergedFileCounts.has(rel))
                mergedFileCounts.set(rel, fileCounts);
        }
    }
    if (failedMergedFiles.length > 0) {
        errors.push(`${failedMergedFiles.length} non-passing test file(s) in merged report (first: ${failedMergedFiles[0]})`);
    }
    if (mergedCounts.failed > 0) {
        errors.push(`${mergedCounts.failed} failed assertion(s) in merged report`);
    }
    if (mergedFiles.length !== mergedSeen.size) {
        errors.push(`Merged report contains duplicate file entries (${mergedFiles.length} entries for ${mergedSeen.size} unique files)`);
    }
    const missing = expected.filter((f) => !mergedSeen.has(f));
    const extra = [...mergedSeen].filter((f) => !expectedSet.has(f)).sort();
    if (missing.length > 0) {
        errors.push(`Missing ${missing.length} expected test file(s) from merged report (first: ${missing[0]})`);
    }
    if (extra.length > 0) {
        errors.push(`Unexpected ${extra.length} extra test file(s) in merged report (first: ${extra[0]})`);
    }
    const shardSet = new Set(fileOwners.keys());
    const inShardNotMerged = [...shardSet].filter((f) => !mergedSeen.has(f)).sort();
    const inMergedNotShard = [...mergedSeen].filter((f) => !shardSet.has(f)).sort();
    if (inShardNotMerged.length > 0) {
        errors.push(`${inShardNotMerged.length} file(s) present in shard reports are missing from merged report (first: ${inShardNotMerged[0]})`);
    }
    if (inMergedNotShard.length > 0) {
        errors.push(`${inMergedNotShard.length} file(s) present in merged report are missing from shard reports (first: ${inMergedNotShard[0]})`);
    }
    if (duplicates.length === 0 && mergedReport && validShards.length === expectedShardCount) {
        if (shardTestSum !== mergedTestSum) {
            errors.push(`Total assertion count mismatch between shards (${shardTestSum}) and merged report (${mergedTestSum})`);
        }
        for (const key of STATUS_KEYS) {
            if (shardCounts[key] !== mergedCounts[key]) {
                errors.push(`Assertion status '${key}' mismatch between shards (${shardCounts[key]}) and merged report (${mergedCounts[key]})`);
            }
        }
        for (const [rel, sCounts] of shardFileCounts.entries()) {
            const mCounts = mergedFileCounts.get(rel);
            if (!mCounts)
                continue;
            for (const key of STATUS_KEYS) {
                if (sCounts[key] !== mCounts[key]) {
                    errors.push(`Per-file assertion status '${key}' mismatch for ${rel}: shard=${sCounts[key]}, merged=${mCounts[key]}`);
                }
            }
        }
    }
    // Recorded test-interval non-overlap check: Vitest's JSON reporter computes each file's
    // [startTime, endTime] from its individual test results (not file collection or suite hooks
    // such as afterAll), so this checks that each isolated file's recorded test interval did not
    // overlap any other file's recorded test interval in the same shard.
    const isolation = [];
    for (const targetRel of isolatedList) {
        const owners = validShards.filter((shard) => shard.report.testResults.some((file) => normalizeTestPath(file.name, packageDir) === targetRel));
        if (owners.length !== 1) {
            errors.push(`Isolated file ${targetRel} ran in ${owners.length} shard(s); expected exactly 1`);
            isolation.push({ file: targetRel, ok: false, shard: null, overlappingFiles: [] });
            continue;
        }
        const owner = owners[0];
        const results = owner.report.testResults;
        const targetEntry = results.find((file) => normalizeTestPath(file.name, packageDir) === targetRel);
        if (!validInterval(targetEntry)) {
            errors.push(`Isolated file ${targetRel} in ${owner.label} has invalid timestamps (startTime=${targetEntry.startTime}, endTime=${targetEntry.endTime})`);
            isolation.push({ file: targetRel, ok: false, shard: owner.label, overlappingFiles: [] });
            continue;
        }
        const overlappingFiles = [];
        let invalidPeerCount = 0;
        let minGapBeforeMs = null;
        let minGapAfterMs = null;
        for (const peer of results) {
            if (peer === targetEntry)
                continue;
            if (!validInterval(peer)) {
                invalidPeerCount++;
                continue;
            }
            if (peer.startTime < targetEntry.endTime && peer.endTime > targetEntry.startTime) {
                overlappingFiles.push(normalizeTestPath(peer.name, packageDir));
            }
            else if (peer.endTime <= targetEntry.startTime) {
                const gap = targetEntry.startTime - peer.endTime;
                if (minGapBeforeMs === null || gap < minGapBeforeMs)
                    minGapBeforeMs = gap;
            }
            else if (peer.startTime >= targetEntry.endTime) {
                const gap = peer.startTime - targetEntry.endTime;
                if (minGapAfterMs === null || gap < minGapAfterMs)
                    minGapAfterMs = gap;
            }
        }
        overlappingFiles.sort();
        if (invalidPeerCount > 0) {
            errors.push(`${owner.label} has ${invalidPeerCount} file(s) with missing/invalid timestamps; cannot check test-interval overlap for ${targetRel}`);
        }
        if (overlappingFiles.length > 0) {
            errors.push(`Timing-isolated file ${targetRel} in ${owner.label} overlapped test intervals with ${overlappingFiles.length} other file(s) (first: ${overlappingFiles[0]})`);
        }
        isolation.push({
            file: targetRel,
            ok: invalidPeerCount === 0 && overlappingFiles.length === 0,
            shard: owner.label,
            shardFileCount: results.length,
            startTime: targetEntry.startTime,
            endTime: targetEntry.endTime,
            durationMs: Math.round(targetEntry.endTime - targetEntry.startTime),
            overlappingFiles,
            minGapBeforeMs: minGapBeforeMs === null ? null : Math.round(minGapBeforeMs),
            minGapAfterMs: minGapAfterMs === null ? null : Math.round(minGapAfterMs),
        });
    }
    return {
        ok: errors.length === 0,
        expectedShardCount,
        observedShardCount: shardReports.length,
        expectedFileCount: expected.length,
        mergedFileCount: mergedSeen.size,
        shardFileSum,
        shardTestSum,
        mergedTestSum,
        shardCounts,
        mergedCounts,
        missing,
        extra,
        duplicates,
        isolation,
        errors,
    };
}
export function formatCompletenessMarkdown(verdict) {
    const status = verdict.ok ? "PASSED" : "FAILED";
    const lines = [
        `### Shard completeness & pass integrity (${status})`,
        "",
        `- Shards: ${verdict.observedShardCount}/${verdict.expectedShardCount}`,
        `- Files executed: ${verdict.mergedFileCount}/${verdict.expectedFileCount} expected (${verdict.missing.length} missing, ${verdict.extra.length} unexpected, ${verdict.duplicates.length} duplicate across shards)`,
        `- Assertions: ${verdict.mergedTestSum} merged (${verdict.mergedCounts.passed} passed, ${verdict.mergedCounts.failed} failed, ${verdict.mergedCounts.skipped} skipped, ${verdict.mergedCounts.todo} todo) — shard sum ${verdict.shardTestSum}`,
    ];
    if (verdict.isolation.length > 0) {
        lines.push("", "Timing-isolated files (recorded test intervals `[startTime, endTime]` within each shard; excludes file collection and suite hooks):");
        for (const item of verdict.isolation) {
            const gap = item.minGapBeforeMs === null ? "first recorded test interval in shard" : `gap before: ${item.minGapBeforeMs}ms`;
            lines.push(`- \`${item.file}\`: ${item.ok ? "no test-interval overlap" : "OVERLAP/ERROR"} in \`${item.shard ?? "missing"}\` (${item.overlappingFiles.length} overlapping files, ${item.durationMs ?? "?"}ms, ${gap})`);
        }
    }
    if (verdict.errors.length > 0) {
        lines.push("", "Errors:");
        for (const err of verdict.errors)
            lines.push(`- ${err}`);
    }
    if (verdict.missing.length > 0) {
        lines.push("", `Missing files (showing up to 20 of ${verdict.missing.length}):`);
        for (const file of verdict.missing.slice(0, 20))
            lines.push(`- \`${file}\``);
    }
    return `${lines.join("\n")}\n`;
}
function parseArgs(argv) {
    const opts = {
        packageDir: "",
        mergedJson: "",
        shardsDir: "",
        blobsDir: "",
        shardCount: 0,
        isolatedFiles: [],
        expectedFilesList: null,
        outJson: "",
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length)
                throw new Error(`Missing value for ${arg}`);
            return argv[++i];
        };
        if (arg === "--package-dir")
            opts.packageDir = path.resolve(next());
        else if (arg === "--merged")
            opts.mergedJson = path.resolve(next());
        else if (arg === "--shards-dir")
            opts.shardsDir = path.resolve(next());
        else if (arg === "--blobs-dir")
            opts.blobsDir = path.resolve(next());
        else if (arg === "--shard-count")
            opts.shardCount = Number(next());
        else if (arg === "--isolated-file")
            opts.isolatedFiles.push(next());
        else if (arg === "--expected-files")
            opts.expectedFilesList = path.resolve(next());
        else if (arg === "--out")
            opts.outJson = path.resolve(next());
        else
            throw new Error(`Unknown argument: ${arg}`);
    }
    return opts;
}
export function runCli(argv = process.argv.slice(2), exec = execFileSync) {
    const opts = parseArgs(argv);
    if (!opts.packageDir || !opts.mergedJson || !opts.shardsDir || !Number.isSafeInteger(opts.shardCount) || opts.shardCount < 1) {
        throw new Error("usage: ci-shard-completeness.mjs --package-dir <dir> --shard-count <positive-integer> --merged <vitest.json> --shards-dir <dir> [--blobs-dir <dir>] [--isolated-file <relPath> ...] [--expected-files <json>] [--out <verdict.json>]");
    }
    const expectedFiles = opts.expectedFilesList
        ? JSON.parse(readFileSync(opts.expectedFilesList, "utf8"))
        : discoverVitestFiles(opts.packageDir, exec);
    if (!Array.isArray(expectedFiles) || !expectedFiles.every((file) => typeof file === "string")) {
        throw new Error("Expected files JSON must be an array of paths");
    }
    const preErrors = [];
    const shardReports = [];
    for (let i = 1; i <= opts.shardCount; i++) {
        if (opts.blobsDir) {
            const blobPath = path.join(opts.blobsDir, `shard-${i}.blob`);
            if (!existsSync(blobPath)) {
                preErrors.push(`Missing shard blob file: shard-${i}.blob`);
            }
            else if (statSync(blobPath).size === 0) {
                preErrors.push(`Empty shard blob file: shard-${i}.blob`);
            }
        }
        const shardPath = path.join(opts.shardsDir, `shard-${i}.json`);
        if (!existsSync(shardPath)) {
            preErrors.push(`Missing shard report file: shard-${i}.json`);
            continue;
        }
        try {
            shardReports.push({ label: `shard-${i}`, report: readJsonReport(shardPath, `shard-${i}`) });
        }
        catch (error) {
            preErrors.push(errorMessage(error));
        }
    }
    let mergedReport = null;
    if (!existsSync(opts.mergedJson)) {
        preErrors.push(`Missing merged report file: ${opts.mergedJson}`);
    }
    else {
        try {
            mergedReport = readJsonReport(opts.mergedJson, "merged");
        }
        catch (error) {
            preErrors.push(errorMessage(error));
        }
    }
    const verdict = verifyShardCompleteness({
        expectedFiles,
        mergedReport,
        shardReports,
        expectedShardCount: opts.shardCount,
        packageDir: opts.packageDir,
        isolatedFiles: opts.isolatedFiles,
    });
    if (preErrors.length > 0) {
        verdict.ok = false;
        verdict.errors = [...preErrors, ...verdict.errors];
    }
    if (opts.outJson)
        writeFileSync(opts.outJson, `${JSON.stringify(verdict, null, 2)}\n`);
    return verdict;
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    try {
        const verdict = runCli();
        process.stdout.write(formatCompletenessMarkdown(verdict));
        if (!verdict.ok)
            process.exitCode = 1;
    }
    catch (error) {
        console.error(`ci-shard-completeness failed: ${errorMessage(error)}`);
        process.exitCode = 1;
    }
}
