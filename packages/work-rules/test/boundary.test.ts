import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.join(import.meta.dirname, "..", "src");

/** Every module specifier in a source text: `import … from`, `export … from`, a side-effect `import "…"`, and `import()`. */
function specifiersOf(text: string): string[] {
  const patterns = [
    /(?:^|\n)\s*(?:import|export)\s[^'"]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*(?:import|export)\s*\{[^}]*\}\s*from\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g,
    /import\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  return [...new Set(patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((m) => m[1]!)))];
}

/** Why `specifier`, imported from `file`, leaves the package's own source; null when it stays inside `src`. */
function escapes(file: string, specifier: string): string | null {
  if (!/^\.\.?\//.test(specifier)) return "it isn't a relative path, so it names a package or a Node module";
  const target = path.resolve(path.dirname(file), specifier);
  return target.startsWith(src + path.sep) ? null : `it resolves to ${path.relative(src, target)}, outside src`;
}

describe("work-rules boundary", () => {
  it("imports only its own source: no Node, runtime, storage or daemon module, and nothing outside src", () => {
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const full = path.join(src, file);
      for (const specifier of specifiersOf(readFileSync(full, "utf8"))) {
        expect(escapes(full, specifier), `${file} imports ${specifier}`).toBeNull();
      }
    }
  });

  it("would catch a side-effect import, a package, a Node module and a relative path out of src", () => {
    const file = path.join(src, "queue-decisions.ts");
    const text = [
      'import "./polyfill.js";',
      'import "node:fs";',
      'import { x } from "@openrig/daemon/queue";',
      'import type { Y } from "../../daemon/src/domain/queue-repository.js";',
      'export * from "../test/fixture.js";',
      'const lazy = await import("better-sqlite3");',
    ].join("\n");
    const found = specifiersOf(text);
    expect(found).toEqual(expect.arrayContaining(["./polyfill.js", "node:fs", "@openrig/daemon/queue",
      "../../daemon/src/domain/queue-repository.js", "../test/fixture.js", "better-sqlite3"]));
    expect(found.filter((specifier) => escapes(file, specifier) === null)).toEqual(["./polyfill.js"]);
  });
});
