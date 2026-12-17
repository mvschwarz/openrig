import fs from "node:fs";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { resolveCodexDbPaths } from "./codex-thread-id.js";
import { findNativeRecord } from "./native-session-history.js";

const MAX_SCAN_BYTES = 1024 * 1024;

export type CodexThreadSavedRoots =
  | { state: "explicit"; roots: string[]; cwd?: string }
  | { state: "missing_metadata"; roots: string[]; cwd?: string }
  | { state: "unavailable"; reason: string };

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string") ? [...value] : undefined;
}

function canonicalRoot(root: string): string {
  const resolved = nodePath.resolve(root);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function readRolloutSavedRoots(
  rolloutPath: string,
  threadId: string,
): { found: true; roots?: string[]; cwd?: string } | { found: false; error?: string } {
  let fd: number;
  try {
    fd = fs.openSync(rolloutPath, "r");
  } catch (error) {
    return { found: false, error: (error as Error).message.split("\n")[0] };
  }
  try {
    const size = fs.fstatSync(fd).size;
    const headBuf = Buffer.alloc(Math.min(size, MAX_SCAN_BYTES));
    if (headBuf.length > 0) fs.readSync(fd, headBuf, 0, headBuf.length, 0);
    const headLines = headBuf.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
    let metaFound = false;
    let metaCwd: string | undefined;
    let metaRoots: string[] | undefined;
    if (headLines.length > 0) {
      try {
        const first = JSON.parse(headLines[0]!) as { type?: unknown; payload?: Record<string, unknown> };
        if (first?.type === "session_meta") {
          const payloadId = typeof first.payload?.id === "string" ? first.payload.id : undefined;
          if (payloadId && payloadId !== threadId) {
            return { found: false, error: `rollout metadata belongs to thread ${payloadId}, not ${threadId}` };
          }
          metaFound = true;
          if (typeof first.payload?.cwd === "string" && first.payload.cwd.trim()) metaCwd = first.payload.cwd;
          metaRoots = parseStringArray(first.payload?.runtime_workspace_roots);
        }
      } catch (error) {
        return { found: false, error: (error as Error).message.split("\n")[0] };
      }
    }

    let tailLines = headLines;
    if (size > MAX_SCAN_BYTES) {
      const start = Math.max(0, size - MAX_SCAN_BYTES);
      const tailBuf = Buffer.alloc(size - start);
      fs.readSync(fd, tailBuf, 0, tailBuf.length, start);
      const lines = tailBuf.toString("utf8").split("\n");
      if (start > 0) lines.shift();
      tailLines = lines.filter((line) => line.trim().length > 0);
    }

    let latestRoots: string[] | undefined;
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const line = tailLines[i]!;
      if (!line.includes('"runtime_workspace_roots"')) continue;
      try {
        const entry = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
        const parsed = parseStringArray(entry?.payload?.runtime_workspace_roots);
        if (parsed !== undefined) {
          latestRoots = parsed;
          break;
        }
      } catch {
        // Ignore truncated or non-JSON line at tail boundary.
      }
    }

    if (!metaFound) return { found: false };
    return { found: true, roots: latestRoots ?? metaRoots, cwd: metaCwd };
  } catch (error) {
    return { found: false, error: (error as Error).message.split("\n")[0] };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Inspect what workspace roots Codex >= 0.178.0 will restore for `threadId` from its saved state/rollout
 * in `codexHome`. Explicit arrays (including `[]`) are preserved; missing root metadata falls back to `cwd`.
 */
export function inspectCodexThreadSavedRoots(
  threadId: string | undefined,
  codexHome: string | undefined,
  fallbackCwd: string,
): CodexThreadSavedRoots {
  const id = threadId?.trim();
  if (!id) return { state: "unavailable", reason: "no thread id was given" };
  if (!codexHome?.trim()) return { state: "unavailable", reason: "Codex home is unknown" };

  let dbRowFound = false;
  let dbRolloutPath: string | undefined;
  let dbCwd: string | undefined;
  let dbRoots: string[] | undefined;

  for (const dbPath of resolveCodexDbPaths("", "state", undefined, codexHome)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      const cols = new Set((db.pragma("table_info(threads)") as Array<{ name: string }>).map((c) => c.name));
      if (!cols.has("id")) continue;
      const selectCols = ["rollout_path", "cwd", "runtime_workspace_roots"].filter((c) => cols.has(c));
      const row = db
        .prepare(`SELECT ${selectCols.length ? selectCols.join(", ") : "id"} FROM threads WHERE id = ? LIMIT 1`)
        .get(id) as Record<string, unknown> | undefined;
      if (!row) continue;
      dbRowFound = true;
      if (typeof row.rollout_path === "string" && row.rollout_path.trim()) dbRolloutPath = row.rollout_path;
      if (typeof row.cwd === "string" && row.cwd.trim()) dbCwd = row.cwd;
      if (typeof row.runtime_workspace_roots === "string") {
        try {
          dbRoots = parseStringArray(JSON.parse(row.runtime_workspace_roots));
        } catch {
          // Leave malformed SQLite JSON as missing so rollout or fallback handles it.
        }
      } else {
        dbRoots = parseStringArray(row.runtime_workspace_roots);
      }
      break;
    } catch {
      // Try next state database if present.
    } finally {
      db?.close();
    }
  }

  let rolloutPath: string | undefined;
  let recordLookup: string | "absent" | "unknown" = "absent";
  if (dbRolloutPath && fs.existsSync(dbRolloutPath)) {
    rolloutPath = dbRolloutPath;
  } else {
    recordLookup = findNativeRecord(codexHome, "codex", id);
    if (recordLookup !== "absent" && recordLookup !== "unknown") rolloutPath = recordLookup;
  }

  let metaFound = false;
  let metaCwd: string | undefined;
  let rolloutRoots: string[] | undefined;
  let rolloutError: string | undefined;

  if (rolloutPath) {
    const read = readRolloutSavedRoots(rolloutPath, id);
    if (read.found) {
      metaFound = true;
      metaCwd = read.cwd;
      rolloutRoots = read.roots;
    } else if (read.error) {
      rolloutError = read.error;
    }
  }

  const explicitRoots = rolloutRoots ?? dbRoots;
  if (explicitRoots !== undefined) {
    return { state: "explicit", roots: explicitRoots, cwd: metaCwd ?? dbCwd };
  }
  if (metaFound || dbRowFound) {
    const effectiveCwd = metaCwd ?? dbCwd ?? fallbackCwd;
    return {
      state: "missing_metadata",
      roots: effectiveCwd ? [effectiveCwd] : [],
      cwd: effectiveCwd,
    };
  }
  return {
    state: "unavailable",
    reason: rolloutError ?? (recordLookup === "unknown" ? "sessions directory could not be read" : "saved thread record was not found"),
  };
}

/** Return unique `expectedRoots` that are absent from `restoredRoots` (comparing canonical paths). */
export function findMissingCodexRoots(expectedRoots: readonly string[], restoredRoots: readonly string[]): string[] {
  const uniqueExpected: string[] = [];
  const seen = new Set<string>();
  for (const root of expectedRoots) {
    if (!root) continue;
    const key = canonicalRoot(root);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueExpected.push(root);
  }
  const restoredSet = new Set(restoredRoots.map(canonicalRoot));
  return uniqueExpected.filter((root) => !restoredSet.has(canonicalRoot(root)));
}

/** Build a launch warning when `--add-dir` is omitted on Codex >= 0.178.0 and expected roots will not be restored. */
export function codexOmittedRootsWarning(opts: {
  action: "resume" | "fork";
  codexVersion: string;
  threadId?: string;
  expectedRoots: readonly string[];
  saved: CodexThreadSavedRoots;
}): string | undefined {
  const uniqueExpected = findMissingCodexRoots(opts.expectedRoots, []);
  if (uniqueExpected.length === 0) return undefined;
  const threadLabel = opts.threadId?.trim() || "(latest)";
  if (opts.saved.state === "unavailable") {
    return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and OpenRig couldn't verify whether thread ${threadLabel} will restore expected roots (${uniqueExpected.join(", ")}): ${opts.saved.reason}.`;
  }
  const missing = findMissingCodexRoots(uniqueExpected, opts.saved.roots);
  if (missing.length === 0) return undefined;
  if (opts.saved.state === "explicit") {
    if (opts.saved.roots.length === 0) {
      return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel} has an empty saved runtime_workspace_roots list ([]), so Codex will restore no roots instead of: ${missing.join(", ")}.`;
    }
    return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel}'s saved runtime_workspace_roots does not include: ${missing.join(", ")}.`;
  }
  const fallbackLabel = opts.saved.cwd || "the working directory";
  return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel} has no saved runtime_workspace_roots metadata (Codex falls back to ${fallbackLabel}), omitting: ${missing.join(", ")}.`;
}
