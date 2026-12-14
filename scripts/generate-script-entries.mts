import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const testEntries = readdirSync(new URL(".", import.meta.url), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".test.mts"))
  .map((entry) => entry.name)
  .sort();

// These public JavaScript paths also run on a fresh checkout with Node 22.14.
const entries = [
  "build-codex-plugin.mts",
  "check-packaged-plugin-versions.mts",
  "ci-vitest-summary.mts",
  "npm-command.mts",
  "npm-pack-json.mts",
  "prepare-workspace-build.mts",
  "rewrite-daemon-imports.mts",
  "run-package-build.mts",
  "shard-balancing/history.mts",
  "shard-balancing/model.mts",
  "shard-balancing/pilot-contract.mts",
  "shard-balancing/pilot.mts",
  "shard-balancing/plan.mts",
  "shard-balancing/sequencer.mts",
  "testbed-build-inputs.mts",
  "testbed-emit-manifest.mts",
  "testbed-manifest.mts",
  ...testEntries,
];
const check = process.argv.includes("--check");

for (const entry of entries) {
  const source = new URL(entry, import.meta.url);
  const destination = new URL(entry.replace(/\.mts$/, ".mjs"), import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
    fileName: path.basename(entry),
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      newLine: ts.NewLineKind.LineFeed,
    },
  });
  const banner = `// Generated from ${path.basename(entry)} by npm run generate:script-entries.\n`;
  const output = outputText.startsWith("#!")
    ? outputText.replace(/^#![^\n]*\n/, (shebang) => shebang + banner)
    : banner + outputText;
  if (check) {
    if (readFileSync(destination, "utf8").replaceAll("\r\n", "\n") !== output) {
      console.error(`Stale generated entry: ${entry}. Run npm run generate:script-entries.`);
      process.exitCode = 1;
    }
  } else {
    writeFileSync(destination, output);
  }
}
