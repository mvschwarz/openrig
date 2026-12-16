#!/usr/bin/env node
// Packaging step (build-package.sh): point the CLI's and TUI's compiled imports and declarations of
// `@openrig/daemon/<subpath>` at the daemon copy the CLI package already ships in
// `daemon/dist`, so the published package has no dependency on the unpublished
// `@openrig/daemon` and any package manager can install it (#66). The same is done for the unpublished
// `@openrig/work-rules`, shipped in `work-rules/dist`, whose importers include the shipped daemon.
//
// Files are parsed with the TypeScript compiler the build already uses, and only real
// module specifiers are rewritten: import and export declarations, and `import()` or
// `require()` calls with a literal argument. Comments and strings are left alone.
// Targets come from packages/daemon/package.json `exports`. The step fails on a parse
// error, on a specifier with no exports entry, on a target that was not staged, on a
// non-literal `import()`/`require()` argument naming the package, and on any daemon
// import left afterwards. Running it twice is a no-op. Source imports and development
// resolution are unchanged.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGE = "@openrig/daemon";
const isPackageSpecifier = (value: string, pkg: string) => value === pkg || value.startsWith(`${pkg}/`);

// One package's module specifiers in one file, from its syntax tree.
function daemonSpecifiers(text: string, file: string, pkg = PACKAGE) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".d.ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  // The compiler attaches parser diagnostics to SourceFile at runtime.
  const diagnostic = (source as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics[0];
  if (diagnostic) throw new Error(`${file}: cannot parse (${diagnostic.messageText})`);
  const found: { value: string; start: number; end: number }[] = [];
  const visit = (node: ts.Node) => {
    let literal: ts.Node | undefined;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      literal = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal;
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) literal = argument;
      else if (argument && argument.getText(source).includes(pkg)) {
        throw new Error(`${file}: cannot rewrite non-literal module argument ${argument.getText(source)}`);
      }
    }
    if (literal && ts.isStringLiteralLike(literal) && isPackageSpecifier(literal.text, pkg)) {
      found.push({ value: literal.text, start: literal.getStart(source), end: literal.getEnd() });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export function loadSubpathTargets(daemonPackageJsonPath: string) {
  const manifest: { exports?: Record<string, string | { import?: unknown } | null> } = JSON.parse(readFileSync(daemonPackageJsonPath, "utf8"));
  const exportsMap = manifest.exports ?? {};
  const targets = new Map<string, string>();
  for (const [key, value] of Object.entries(exportsMap)) {
    const target = typeof value === "string" ? value : value?.import;
    if (typeof target === "string") targets.set(key, target);
  }
  return targets;
}

// Rewrites one file's text. `targetFor(subpath)` returns the absolute target path or throws.
export function rewriteSource(text: string, file: string, targetFor: (subpath: string, file: string) => string, pkg = PACKAGE) {
  const found = daemonSpecifiers(text, file, pkg);
  let output = text;
  // Replace from the end so earlier offsets stay valid; keep each literal's own quotes.
  for (const { value, start, end } of [...found].reverse()) {
    const target = targetFor(value.slice(pkg.length), file);
    let specifier = relative(dirname(file), target).split(sep).join("/");
    if (!specifier.startsWith(".")) specifier = `./${specifier}`;
    output = `${output.slice(0, start + 1)}${specifier}${output.slice(end - 1)}`;
  }
  return { output, count: found.length };
}

export function remainingDaemonImports(text: string, file = "<input>", pkg = PACKAGE) {
  return daemonSpecifiers(text, file, pkg).map(({ value }) => value);
}

function moduleFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const files = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) files.push(...moduleFiles(path));
    else if (path.endsWith(".js") || path.endsWith(".d.ts")) files.push(path);
  }
  return files;
}

// Rewrites one unpublished package's imports in the staged roots to the copy staged in `stagedDir`.
export function rewritePackageImports({ pkg, label, stagedDir, packageJsonPath, roots }: {
  pkg: string;
  label: string;
  stagedDir: string;
  packageJsonPath: string;
  roots: string[];
}) {
  const targets = loadSubpathTargets(packageJsonPath);
  const targetFor = (subpath: string, file: string) => {
    const target = targets.get(`.${subpath}`);
    if (!target) {
      throw new Error(`${file}: ${pkg}${subpath} has no entry in the ${label} exports map`);
    }
    const absolute = resolve(stagedDir, target);
    if (!existsSync(absolute)) {
      throw new Error(`${file}: ${pkg}${subpath} maps to ${target}, which is not staged at ${absolute}`);
    }
    return absolute;
  };

  let rewritten = 0;
  let files = 0;
  for (const file of roots.flatMap(moduleFiles)) {
    const text = readFileSync(file, "utf8");
    const { output, count } = rewriteSource(text, file, targetFor, pkg);
    if (count === 0) continue;
    writeFileSync(file, output);
    rewritten += count;
    files += 1;
  }

  const left = roots.flatMap(moduleFiles).flatMap((file) =>
    remainingDaemonImports(readFileSync(file, "utf8"), file, pkg).map((found) => `${file}: ${found}`));
  if (left.length > 0) throw new Error(`${label} imports left after rewrite:\n${left.join("\n")}`);
  return { rewritten, files };
}

export function rewriteDaemonImports({ cliDir, daemonPackageJsonPath }: { cliDir: string; daemonPackageJsonPath: string }) {
  return rewritePackageImports({
    pkg: PACKAGE, label: "daemon", stagedDir: join(cliDir, "daemon"), packageJsonPath: daemonPackageJsonPath,
    roots: [join(cliDir, "dist"), join(cliDir, "tui", "dist")],
  });
}

// The shipped daemon imports @openrig/work-rules too, so its staged copy is one of the roots.
export function rewriteWorkRulesImports({ cliDir, workRulesPackageJsonPath }: { cliDir: string; workRulesPackageJsonPath: string }) {
  return rewritePackageImports({
    pkg: "@openrig/work-rules", label: "work-rules", stagedDir: join(cliDir, "work-rules"), packageJsonPath: workRulesPackageJsonPath,
    roots: [join(cliDir, "dist"), join(cliDir, "tui", "dist"), join(cliDir, "daemon", "dist")],
  });
}

// Run only when executed directly. Compare real file paths, not a hand-built URL:
// import.meta.url is percent-encoded (spaces, "#") and names the symlink-resolved file.
function invokedDirectly() {
  try {
    return process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false; // argv[1] is not an existing file, so this module was imported, not run
  }
}

if (invokedDirectly()) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const { rewritten, files } = rewriteDaemonImports({
      cliDir: join(repoRoot, "packages", "cli"),
      daemonPackageJsonPath: join(repoRoot, "packages", "daemon", "package.json"),
    });
    console.log(`Rewrote ${rewritten} @openrig/daemon import(s) in ${files} file(s) to the shipped daemon/dist.`);
    const rules = rewriteWorkRulesImports({
      cliDir: join(repoRoot, "packages", "cli"),
      workRulesPackageJsonPath: join(repoRoot, "packages", "work-rules", "package.json"),
    });
    console.log(`Rewrote ${rules.rewritten} @openrig/work-rules import(s) in ${rules.files} file(s) to the shipped work-rules/dist.`);
  } catch (error) {
    console.error(`rewrite-daemon-imports: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
