// Another host pins a packed tarball of this package, and each case-table run names the version it ran, so one version
// must mean one source. src-hashes.json records the source hash of each version: a change under src that keeps the
// version fails here, until the version is bumped and its hash recorded.
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

const root = path.join(import.meta.dirname, "..");
const src = path.join(root, "src");

/** sha256 over every file under `dir`, in path order: its path from `dir` (with /), a NUL, its bytes, a NUL. */
function sourceHash(dir: string): string {
  const hash = createHash("sha256");
  const files = (readdirSync(dir, { recursive: true }) as string[])
    .filter((file) => statSync(path.join(dir, file)).isFile())
    .map((file) => file.split(path.sep).join("/"))
    .sort();
  for (const file of files) hash.update(`${file}\0`).update(readFileSync(path.join(dir, file))).update("\0");
  return hash.digest("hex");
}

it("its source is the one recorded for its version: a change under src needs a version bump and the new hash", () => {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string };
  const recorded = JSON.parse(readFileSync(path.join(root, "src-hashes.json"), "utf8")) as Record<string, string>;
  expect(recorded[version], `src-hashes.json has no hash for ${version}`).toBeTypeOf("string");
  expect(sourceHash(src), `packages/work-rules/src changed, but its version (${version}) didn't: bump the version in package.json and src/version.ts, then record the new version's hash in src-hashes.json`).toBe(recorded[version]);
});

it("a one-byte change anywhere under src changes the hash", () => {
  const copy = mkdtempSync(path.join(tmpdir(), "work-rules-src-"));
  try {
    cpSync(src, copy, { recursive: true });
    expect(sourceHash(copy)).toBe(sourceHash(src));
    const file = path.join(copy, "queue-decisions.ts");
    writeFileSync(file, readFileSync(file, "utf8") + " ");
    expect(sourceHash(copy)).not.toBe(sourceHash(src));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
