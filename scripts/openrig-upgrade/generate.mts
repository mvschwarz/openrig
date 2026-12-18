import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const check = process.argv.includes("--check");
const helpers = [
  "backup-sqlite",
  "inspect-upgrade",
  "migrate-telemetry-state-0.5.9",
  "refresh-managed-plugin",
];

for (const helper of helpers) {
  const source = new URL(`./${helper}.mts`, import.meta.url);
  const output = new URL(
    `../../packages/daemon/specs/agents/shared/skills/core/openrig-upgrade/scripts/${helper}.mjs`,
    import.meta.url,
  );
  const { outputText } = ts.transpileModule(readFileSync(source, "utf8"), {
    fileName: fileURLToPath(source),
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      newLine: ts.NewLineKind.LineFeed,
    },
  });
  const generated = outputText.replace(
    /^(#![^\n]*\n)/,
    `$1// Generated from scripts/openrig-upgrade/${helper}.mts.\n`,
  );
  if (check) {
    if (readFileSync(output, "utf8").replace(/\r\n/g, "\n") !== generated) {
      console.error(`Stale upgrade helper: ${fileURLToPath(output)}. Run npm run generate:upgrade-helpers.`);
      process.exitCode = 1;
    }
  } else {
    writeFileSync(output, generated);
  }
}
