import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const require = createRequire(import.meta.url);
const output = mkdtempSync(join(tmpdir(), "openrig-assets-"));
const assets = join(import.meta.dirname, "../assets");
const check = process.argv.includes("--check");

function* files(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else yield path;
  }
}

function generatedFile(body: string) {
  const marker = "// Generated from packages/daemon/asset-sources. Do not edit.\n";
  if (!body.startsWith("#!")) return marker + body;
  const end = body.indexOf("\n") + 1;
  return body.slice(0, end) + marker + body.slice(end);
}

try {
  execFileSync(process.execPath, [
    require.resolve("typescript/bin/tsc"), "-p", join(import.meta.dirname, "tsconfig.json"),
    "--outDir", output,
  ], { stdio: "inherit" });

  for (const file of files(output)) {
    const path = relative(output, file);
    const compiled = readFileSync(file, "utf8");
    // The existing CommonJS entries use Node's native module wrapper and module.exports.
    // Drop the compiler's interop prelude so strictness and the export shape stay as authored.
    let source = compiled;
    if (path.endsWith(".cjs")) {
      const authored = readFileSync(join(import.meta.dirname, path.replace(/\.cjs$/, ".cts")), "utf8");
      const strict = /^["']use strict["'];/m.test(authored) ? '"use strict";\n' : "";
      source = compiled.replace(/^(#![^\n]*\n)?"use strict";\nObject\.defineProperty\(exports, "__esModule", \{ value: true \}\);\n/, `$1${strict}`);
    }
    const body = generatedFile(source);
    // The plugin can run independently of the daemon. Ship the same bridge at both entry points.
    const destinations = path === "claude-hook-bridge.cjs"
      ? [path, "plugins/openrig/hooks/scripts/claude-hook-bridge.cjs"]
      : [path];
    for (const destination of destinations) {
      const target = join(assets, destination);
      if (check) {
        if (readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== body) {
          console.error(`Stale daemon asset: ${destination}`);
          process.exitCode = 1;
        }
      } else {
        writeFileSync(target, body);
      }
    }
  }
} finally {
  rmSync(output, { recursive: true, force: true });
}
