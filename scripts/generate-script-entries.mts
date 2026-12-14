import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// These public JavaScript paths also run on a fresh checkout with Node 22.14.
const entries = [
  "npm-command.mts",
  "npm-pack-json.mts",
  "prepare-workspace-build.mts",
  "run-package-build.mts",
  "shard-balancing/model.mts",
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
  const output = `// Generated from ${path.basename(entry)} by npm run generate:script-entries.\n${outputText}`;
  if (check) {
    if (readFileSync(destination, "utf8").replaceAll("\r\n", "\n") !== output) {
      console.error(`Stale generated entry: ${entry}. Run npm run generate:script-entries.`);
      process.exitCode = 1;
    }
  } else {
    writeFileSync(destination, output);
  }
}
