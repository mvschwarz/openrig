#!/usr/bin/env node
// Generated from check-internal-leak-guard.mts by npm run generate:script-entries.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { buildInternalLeakMessage, scanInternalLeaks, } from "./internal-leak-scanner.mjs";
import { LEAK_GUARD_RULES_ENV, leakGuardRulesPath, readTermRules } from "./leak-guard-rules.mjs";
export function main(argv = process.argv.slice(2)) {
    const options = parseArguments(argv);
    if (!options.rules) {
        if (options.requireRules) {
            process.stderr.write(`No leak-guard rules file (--rules or ${LEAK_GUARD_RULES_ENV}): refusing to report a clean scan ` +
                `whose term checks never ran.\n`);
            return 1;
        }
        process.stderr.write(`No leak-guard rules file (--rules or ${LEAK_GUARD_RULES_ENV}): the term checks are skipped.\n`);
    }
    const rules = readTermRules(options.rules);
    const files = selectFiles(options);
    const findings = files.flatMap(({ path, bytes }) => scanInternalLeaks({ path, bytes, rules }));
    if (options.report) {
        mkdirSync(dirname(options.report), { recursive: true });
        writeFileSync(options.report, `${JSON.stringify({
            mode: options.mode,
            scannedFiles: files.map(({ path }) => path),
            findingCount: findings.length,
        }, null, 2)}\n`);
    }
    if (findings.length > 0) {
        process.stderr.write(`${buildInternalLeakMessage(findings)}\n`);
        return 1;
    }
    return 0;
}
/** Flags that carry no value of their own; every other `--name` is followed by one. */
const VALUELESS_FLAGS = new Set(["require-rules"]);
function parseArguments(argv) {
    const values = {};
    for (let index = 0; index < argv.length; index++) {
        const key = argv[index];
        if (!key?.startsWith("--"))
            throw new Error(`Invalid argument near ${key ?? "<end>"}`);
        const name = key.slice(2);
        if (VALUELESS_FLAGS.has(name)) {
            values[name] = "true";
            continue;
        }
        const value = argv[++index];
        if (value === undefined)
            throw new Error(`Invalid argument near ${key}: it needs a value`);
        values[name] = value;
    }
    if (!values.repo || !values.mode) {
        throw new Error("--repo and --mode are required");
    }
    if (!["full", "staged", "range", "tree"].includes(values.mode)) {
        throw new Error(`Unknown mode: ${values.mode}`);
    }
    if (values.mode === "range" && (!values.from || !values.to)) {
        throw new Error("--from and --to are required for range mode");
    }
    if (values.mode === "tree" && !values.tree) {
        throw new Error("--tree is required for tree mode");
    }
    if (values["files-manifest"] && (values.mode !== "full" || !values.tree)) {
        throw new Error("--files-manifest requires --mode full and --tree");
    }
    return {
        ...values,
        mode: values.mode,
        from: values.from,
        to: values.to,
        repo: resolve(values.repo),
        rules: values.rules ? resolve(values.rules) : leakGuardRulesPath(),
        requireRules: values["require-rules"] === "true",
        ...(values.tree ? { tree: resolve(values.tree) } : {}),
        ...(values["files-manifest"] ? { filesManifest: resolve(values["files-manifest"]) } : {}),
        ...(values.report ? { report: resolve(values.report) } : {}),
    };
}
function selectFiles(options) {
    if (options.mode === "tree") {
        if (!existsSync(options.tree)) {
            throw new Error(`Tree not found: ${options.tree}`);
        }
        return walkTree(options.tree).map((path) => ({
            path: relative(options.repo, path).replaceAll("\\", "/"),
            bytes: readFileSync(path),
        }));
    }
    if (options.mode === "full") {
        if (options.filesManifest) {
            return readFilesManifest(options.filesManifest).map((path) => {
                const absolutePath = resolve(options.tree, path);
                if (absolutePath !== options.tree && !absolutePath.startsWith(`${options.tree}/`)) {
                    throw new Error(`Artifact path escapes scan tree: ${path}`);
                }
                if (!existsSync(absolutePath))
                    throw new Error(`Artifact file not found under scan tree: ${path}`);
                return { path, bytes: readFileSync(absolutePath) };
            });
        }
        return splitNul(git(options.repo, ["ls-files", "-z"]))
            .filter((path) => existsSync(resolve(options.repo, path)))
            .map((path) => ({
            path,
            bytes: readFileSync(resolve(options.repo, path)),
        }));
    }
    if (options.mode === "staged") {
        return splitNul(git(options.repo, [
            "diff",
            "--cached",
            "--name-only",
            "--diff-filter=ACMR",
            "-z",
        ])).map((path) => ({
            path,
            bytes: git(options.repo, ["show", `:${path}`]),
        }));
    }
    const commits = git(options.repo, [
        "rev-list",
        "--reverse",
        `${options.from}..${options.to}`,
    ])
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
    return commits.flatMap((commit) => changedPathsAtCommit(options.repo, commit).map((path) => ({
        path,
        bytes: git(options.repo, ["show", `${commit}:${path}`]),
    })));
}
function readFilesManifest(path) {
    if (!existsSync(path))
        throw new Error(`Files manifest not found: ${path}`);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const files = Array.isArray(parsed) ? parsed : parsed?.files;
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string" || file === "")) {
        throw new Error(`Files manifest ${path} must be a JSON array or an object with a string files array`);
    }
    return [...new Set(files.map((file) => file.replaceAll("\\", "/")))].sort().map((file) => {
        if (isAbsolute(file) || file.split("/").includes("..")) {
            throw new Error(`Files manifest ${path} contains unsafe path: ${file}`);
        }
        return file;
    });
}
function walkTree(root) {
    const files = [];
    const visit = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const path = resolve(dir, entry.name);
            if (entry.isDirectory())
                visit(path);
            else if (entry.isFile() || entry.isSymbolicLink())
                files.push(path);
        }
    };
    visit(root);
    return files;
}
function changedPathsAtCommit(repo, commit) {
    const ancestry = git(repo, ["rev-list", "--parents", "-n", "1", commit])
        .toString("utf8")
        .trim()
        .split(/\s+/);
    const parents = ancestry.slice(1);
    if (parents.length === 0) {
        return splitNul(git(repo, ["ls-tree", "-r", "--name-only", "-z", commit]));
    }
    return [
        ...new Set(parents.flatMap((parent) => splitNul(git(repo, [
            "diff",
            "--name-only",
            "--diff-filter=ACMR",
            "-z",
            parent,
            commit,
        ])))),
    ].sort();
}
function git(repo, args) {
    return execFileSync("git", args, { cwd: repo });
}
function splitNul(bytes) {
    return bytes
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .sort();
}
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    try {
        process.exitCode = main();
    }
    catch (error) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    }
}
