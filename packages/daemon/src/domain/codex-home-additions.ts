// What OpenRig wrote into a Codex home, for a person who wants to see it or take it out (`rig runtime-config`). The
// report reads; the removal changes only what is OpenRig's and unchanged since it wrote it, shows that exact change first,
// and keeps a copy of each file before it writes. Nothing here runs by itself.
import { createHash } from "node:crypto";

/** One thing in a Codex home: what it is, and the file it's in. */
export interface CodexHomeItem { what: string; file: string }

/** The report on one Codex home, with the removal's exact change. */
export interface CodexHomeAdditions {
  home: string;
  /** The seats whose Codex home this is, and any it can't tell about (each says what couldn't be read). While any uses it,
   *  or may, what OpenRig wrote here stays. */
  seats: string[];
  /** OpenRig's own additions, unchanged since it wrote them: what the removal takes out. */
  removable: CodexHomeItem[];
  /** What stays, and why: edited since OpenRig wrote it, not provably OpenRig's, or still used by a seat, or maybe used. */
  kept: Array<CodexHomeItem & { why: string }>;
  /** The removal's exact change: each file's lines out (-) and in (+), and the Codex commands it runs. Its id names
   *  exactly this change of exactly these files; an apply with another id changes nothing. */
  preview: { id: string; files: Array<{ file: string; lines: string[] }>; commands: string[] };
  /** After an apply with the preview's id: where the copies are, what was written, and each command's outcome. */
  applied?: { backup: string | null; written: string[]; commands: Array<{ command: string; ok: boolean; detail?: string }> };
  /** The apply's id isn't this preview's: the home changed since, and nothing was changed. */
  previewChanged?: true;
}

/** The lines `after` takes out of `before` (-) and puts in (+), in order, from a longest common run of lines. */
export function lineChanges(before: string, after: string): string[] {
  const a = before.split("\n"), b = after.split("\n");
  const n = a.length, m = b.length;
  const keep: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    keep[i]![j] = a[i] === b[j] ? keep[i + 1]![j + 1]! + 1 : Math.max(keep[i + 1]![j]!, keep[i]![j + 1]!);
  }
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { i++; j++; }
    else if (j < m && (i === n || keep[i]![j + 1]! >= keep[i + 1]![j]!)) out.push(`+${b[j++]}`);
    else out.push(`-${a[i++]}`);
  }
  return out;
}

/** The id of one exact change: the home, every file's bytes before and after, and the commands. */
export function codexHomeChangeId(home: string, files: Array<{ file: string; before: string | null; after: string | null }>, commands: string[]): string {
  return createHash("sha256").update(JSON.stringify({ home, files, commands })).digest("hex").slice(0, 20);
}
