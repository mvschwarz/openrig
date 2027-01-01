import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { checkpointFileName } from "./seat-checkpoint-path.js";
import { declaredSeatOf } from "./compaction-instruction-seat.js";
import { contextUsageDirectory, legacyContextUsageDirectory, providerUsageDirectory, legacyProviderUsageDirectory, telemetrySidecarPath } from "./telemetry-state-paths.js";
import { previewSeatRenamePaths, type SeatRenamePath } from "./seat-rename-paths.js";

export const compactionSeatKey = (session: string): string => session.replace(/[^a-zA-Z0-9_.@-]/g, "_");
function present(file: string): boolean {
  try { lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** Old attempts and markers for another known conversation are history, not delivery owed to this stopped seat. */
export function assertNoPendingSeatCompaction(input: { home: string; session: string; conversationId?: string | null }): void {
  const key = compactionSeatKey(input.session);
  const refuse = (file: string): never => { throw new Error(`Pending or unreadable compaction at ${file}; start it once and let it finish, then stop and rename.`); };
  for (const suffix of [".expected.json", ".json"]) {
    const pending = join(input.home, "compaction", "restore-pending", `${key}${suffix}`);
    if (!present(pending)) continue;
    if (!lstatSync(pending).isFile() || lstatSync(pending).isSymbolicLink()) refuse(pending);
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(pending, "utf8")); } catch { refuse(pending); }
    if (raw && typeof raw === "object") {
      if ("deliveredAt" in raw && typeof raw.deliveredAt === "string" && Number.isFinite(Date.parse(raw.deliveredAt))) continue;
      const recorded = "sessionId" in raw && typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
      if (recorded && input.conversationId && recorded !== input.conversationId) continue;
    }
    refuse(pending);
  }
}

/** OpenRig-owned name-keyed files only. Native provider files and authored external paths are never rewritten. */
export function previewSeatOwnedFiles(input: {
  home: string; transcriptsRoot: string; from: string; to: string; rig: string; cwd: string | null;
}): SeatRenamePath[] {
  const { home, transcriptsRoot, from, to, rig, cwd } = input;
  if (!isAbsolute(home) || !isAbsolute(transcriptsRoot) || (cwd !== null && !isAbsolute(cwd))) throw new Error("Seat rename needs absolute instance and working-directory paths");
  const pairs: Array<Pick<SeatRenamePath, "from" | "to" | "kind" | "root">> = [];
  const pair = (parent: string, before: string, after: string, kind: SeatRenamePath["kind"] = "file", root = home) =>
    pairs.push({ from: join(parent, before), to: join(parent, after), kind, root });
  pair(join(transcriptsRoot, rig), `${from}.log`, `${to}.log`, "file", transcriptsRoot);
  for (const directory of [contextUsageDirectory(home), legacyContextUsageDirectory(home), providerUsageDirectory(home), legacyProviderUsageDirectory(home)])
    pairs.push({ from: telemetrySidecarPath(directory, from), to: telemetrySidecarPath(directory, to), kind: "file", root: home });
  pair(join(home, "compaction", "preparation"), compactionSeatKey(from), compactionSeatKey(to), "directory");
  pair(join(home, "compaction", "restore-pending"), `${compactionSeatKey(from)}.json`, `${compactionSeatKey(to)}.json`);
  pair(join(home, "compaction", "restore-pending"), `${compactionSeatKey(from)}.expected.json`, `${compactionSeatKey(to)}.expected.json`);
  pair(join(home, "compaction", "post-compact-extra"), `${compactionSeatKey(from)}.md`, `${compactionSeatKey(to)}.md`);
  if (cwd) {
    pair(join(cwd, ".openrig", "compaction", "preparation"), compactionSeatKey(from), compactionSeatKey(to), "directory", cwd);
    pair(cwd, checkpointFileName(from), checkpointFileName(to), "file", cwd);
  }
  const paths = previewSeatRenamePaths(pairs);
  const extra = paths.find(pair => pair.from === join(home, "compaction", "post-compact-extra", `${compactionSeatKey(from)}.md`));
  if (extra?.source) {
    const declaration = declaredSeatOf(readFileSync(extra.from, "utf8"));
    if (declaration && compactionSeatKey(declaration) === compactionSeatKey(from)) throw new Error(
      `${extra.from}: its leading seat declaration must name ${to} before this stopped seat can be renamed. ` +
      `If you abandon the rename, put ${from} back: that seat ignores the instruction meanwhile. Nothing renamed.`);
  }
  return paths;
}
