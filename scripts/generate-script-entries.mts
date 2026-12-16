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
  "check-docs-guard.mts",
  "check-first-run-references.mts",
  "check-internal-leak-guard.mts",
  "check-packaged-plugin-versions.mts",
  "check-substance-gate.mts",
  "ci-macos-process-probe.mts",
  "ci-macos-ready-plan.mts",
  "ci-shard-completeness.mts",
  "ci-vitest-summary.mts",
  "gate-lane-consume.mts",
  "gate-lane-hermeticity.mts",
  "gate-lane-ledger.mts",
  "gate-lane-lock.mts",
  "gate-lane-run.mts",
  "gate-lane.mts",
  "generate-context-packs.mts",
  "install-windows.mts",
  "internal-leak-scanner.mts",
  "leak-guard-rules.mts",
  "mirror-skills.mts",
  "npm-command.mts",
  "npm-exact-publish.mts",
  "npm-pack-json.mts",
  "owned-test-fixtures.mts",
  "pack-release.mts",
  "portability-report.mts",
  "prepare-workspace-build.mts",
  "regen-edge-digests.mts",
  "rewrite-daemon-imports.mts",
  "run-package-build.mts",
  "scenario-executor.mts",
  "shard-balancing/history.mts",
  "shard-balancing/model.mts",
  "shard-balancing/pilot-contract.mts",
  "shard-balancing/pilot.mts",
  "shard-balancing/plan.mts",
  "shard-balancing/sequencer.mts",
  "static-pack-content.mts",
  "sync-scope-lineage.mts",
  "test-mcp-package.mts",
  "test-tui-package.mts",
  "testbed-build-inputs.mts",
  "testbed-emit-manifest.mts",
  "testbed-manifest.mts",
  "verify-packaged-builtins.mts",
  ...testEntries,
];
const check = process.argv.includes("--check");

for (const entry of entries) {
  const source = new URL(entry, import.meta.url);
  const destination = new URL(entry.replace(/\.mts$/, ".mjs"), import.meta.url);
  // TypeScript preserves source line endings inside multiline template literals.
  const input = readFileSync(source, "utf8").replaceAll("\r\n", "\n");
  const { outputText } = ts.transpileModule(input, {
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
