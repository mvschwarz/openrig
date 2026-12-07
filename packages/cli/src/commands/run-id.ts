import { join, relative, resolve, sep } from "node:path";
import { existsSync, readdirSync } from "node:fs";

/** The id of the record a lookup selects under `runsDir`: the path of `join(runsDir, `${lookupId}.json`)` relative to
 *  `runsDir`, without `.json`, using the on-disk letter case of each directory entry. `main` selects with a plain
 *  `join`, so a leading `/`, a leading `./`, `..` segments and contained subdirectories keep the same record they find
 *  today. An empty id or one holding a NUL names nothing. */
export function canonicalRunId(lookupId: string, runsDir: string): string | null {
  if (typeof lookupId !== "string" || lookupId.length === 0 || lookupId.includes("\0")) return null;
  const root = resolve(runsDir);
  const target = join(runsDir, `${lookupId}.json`);
  const rel = relative(root, target);
  if (rel.length === 0 || !rel.endsWith(".json")) return null;
  const typed = rel.split(sep).join("/").slice(0, -".json".length);
  // Recover the on-disk letter case only when the selected record exists; a record not written yet keeps the spelling
  // that selected it. A directory that cannot be listed falls back to the typed spelling, never to a failed lookup.
  if (!existsSync(target)) return typed;
  const actual = actualOnDiskSegments(root, rel.split(sep));
  if (actual === null) return typed;
  const last = actual[actual.length - 1]!;
  if (!last.endsWith(".json")) return typed;
  actual[actual.length - 1] = last.slice(0, -".json".length);
  return actual.join("/");
}

/** Each segment with the on-disk letter case of the entry it names; `..` and `.` are kept as segments. */
function actualOnDiskSegments(root: string, segments: string[]): string[] | null {
  let current = root;
  const actual: string[] = [];
  for (const segment of segments) {
    if (segment === ".." || segment === ".") { actual.push(segment); current = resolve(current, segment); continue; }
    let hit = segment;
    try {
      const entries = readdirSync(current);
      hit = entries.find((entry) => entry === segment) ?? entries.find((entry) => entry.toLowerCase() === segment.toLowerCase()) ?? segment;
    } catch { /* keep the typed spelling */ }
    actual.push(hit);
    current = resolve(current, hit);
  }
  return actual;
}