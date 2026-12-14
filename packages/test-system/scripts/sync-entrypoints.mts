import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const root = join(import.meta.dirname, "..");
const check = process.argv.includes("--check");
const header = "// Generated from the adjacent .mts source by scripts/sync-entrypoints.mts.\n";

for (const folder of ["ci", "delivery", "evals"]) {
  const dir = join(root, folder);
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:mts|mjs)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    if (entry.name.endsWith(".mjs")) {
      if (!existsSync(path.replace(/\.mjs$/, ".mts"))) {
        console.error(`Missing TypeScript source for ${relative(root, path)}`);
        process.exitCode = 1;
      }
      continue;
    }
    const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
      fileName: path,
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.NodeNext,
        rewriteRelativeImportExtensions: true,
        newLine: ts.NewLineKind.LineFeed,
      },
    });
    const generated = outputText.replace(/^(#![^\n]*\n)?/, (_, shebang = "") => shebang + header);
    const output = path.replace(/\.mts$/, ".mjs");
    if (!check) {
      writeFileSync(output, generated);
    } else if (!existsSync(output) || readFileSync(output, "utf8").replaceAll("\r\n", "\n") !== generated) {
      console.error(`Regenerate ${relative(root, output)}`);
      process.exitCode = 1;
    }
  }
}
