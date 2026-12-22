// The typed boundaries stay typed. Each file below opts into // @ts-check, and each place's default export is
// checked against web/types.d.ts's Place. `npm run typecheck` (tsc --noEmit, jsconfig.json) does the checking; this keeps the opt-ins
// from quietly falling away, with no dependency in the suite.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const places = readdirSync(new URL("web/places/", root), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

test("every place file, the template layer and the host's item mapping opt into @ts-check", () => {
  const files = ["web/shell/tpl.mjs", "server/places/lib/items.mjs",
    ...places.flatMap((p) => readdirSync(new URL(`web/places/${p}/`, root)).filter((f) => f.endsWith(".mjs")).map((f) => `web/places/${p}/${f}`))];
  const missing = files.filter((f) => !read(f).startsWith("// @ts-check"));
  assert.deepEqual(missing, [], "these files no longer start with // @ts-check");
});

test("each place's default export is typed against Place, and the typecheck script is pinned", () => {
  for (const p of places) assert.match(read(`web/places/${p}/index.mjs`), /import\("\.\.\/\.\.\/types"\)\.Place\}/, `${p}/index.mjs`);
  assert.match(read("web/types.d.ts"), /export interface Place \{/);
  assert.equal(JSON.parse(read("package.json")).scripts.typecheck, "npx --yes -p typescript@5.9.3 tsc -p jsconfig.json");
  assert.equal(JSON.parse(read("jsconfig.json")).compilerOptions.noEmit, true);
});
