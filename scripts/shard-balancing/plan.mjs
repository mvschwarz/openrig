// Generated from plan.mts by npm run generate:script-entries.
// Create an offline candidate for review; not used to run CI tests.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { hashedConfig } from "./history.mjs";
import { daemonProject, weightedPlan } from "./model.mjs";
const [inventoryJson, cache, cutoff, fingerprint] = process.argv.slice(2);
if (!inventoryJson || !cache || !cutoff || !fingerprint)
    throw Error("usage (from repo root): node scripts/shard-balancing/plan.mjs DISCOVERY_JSON CACHE_DIR CUTOFF_UTC FINGERPRINT");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const pkg = `${process.cwd()}/packages/daemon/`;
const discovery = JSON.parse(readFileSync(inventoryJson, "utf8"));
const inventory = discovery.map(({ file, projectName }) => {
    if (typeof file !== "string" || !file.startsWith(`${pkg}test/`) || !file.endsWith(".test.ts"))
        throw Error(`invalid discovery path ${file}`);
    const rel = file.slice(pkg.length);
    if (projectName !== daemonProject(rel))
        throw Error(`unexpected project for ${rel}: ${projectName}`);
    return rel;
});
const tracked = git("ls-tree", "-rz", "--name-only", "HEAD", "--", "packages/daemon/test").split("\0")
    .filter((p) => p.endsWith(".test.ts")).map((p) => p.slice("packages/daemon/".length));
if (JSON.stringify(inventory.toSorted()) !== JSON.stringify(tracked.toSorted()))
    throw Error("discovery and tracked tests differ");
const config = await hashedConfig((p) => git("show", `HEAD:${p}`));
let names;
try {
    names = readdirSync(cache);
}
catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
        throw error;
    names = [];
}
const history = [];
for (const name of names.filter((file) => /^\d+\.json$/.test(file))) {
    const run = JSON.parse(readFileSync(path.join(cache, name), "utf8"));
    if (run.schema === 1 && run.localConfig === config)
        history.push(run);
}
const plan = weightedPlan(inventory, history, { cutoff, fingerprint, workers: 3 });
console.log(JSON.stringify({ schema: 1, commit: git("rev-parse", "HEAD").trim(), cutoff, fingerprint, ...plan }, null, 2));
