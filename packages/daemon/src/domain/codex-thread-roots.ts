import fs from "node:fs";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { shellQuote } from "../adapters/shell-quote.js";
import {
  codexEnvelopeArgs,
  parseCodexPermissionEnvelope,
  type CodexPermissionEnvelope,
} from "./codex-rebuild-permissions.js";
import { resolveCodexDbPaths } from "./codex-thread-id.js";
import { findNativeRecord } from "./native-session-history.js";

const MAX_SCAN_BYTES = 1024 * 1024;

export type CodexThreadSavedRoots =
  | { state: "explicit"; roots: string[]; cwd?: string; fromOverride?: boolean }
  | { state: "missing_metadata"; roots: string[]; cwd?: string }
  | { state: "unavailable"; reason: string };

export type CodexThreadSavedPolicy =
  | { state: "observed"; envelope: CodexPermissionEnvelope }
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

function locateCodexThreadRecord(
  id: string,
  codexHome: string,
): {
  dbRowFound: boolean;
  dbCwd?: string;
  dbRoots?: string[];
  rolloutPath?: string;
  recordLookup: string | "absent" | "unknown";
} {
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
  return { dbRowFound, dbCwd, dbRoots, rolloutPath, recordLookup };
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

  const { dbRowFound, dbCwd, dbRoots, rolloutPath, recordLookup } = locateCodexThreadRecord(id, codexHome);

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
  if (rolloutError || (!metaFound && recordLookup === "unknown")) {
    return {
      state: "unavailable",
      reason: rolloutError ?? "sessions directory could not be read",
    };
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
    reason: "saved thread record was not found",
  };
}

function readFullySync(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

function readRolloutSavedPolicy(rolloutPath: string, threadId: string): CodexThreadSavedPolicy {
  let fd: number;
  try {
    fd = fs.openSync(rolloutPath, "r");
  } catch (error) {
    return { state: "unavailable", reason: (error as Error).message.split("\n")[0] ?? "rollout could not be opened" };
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) {
      return { state: "unavailable", reason: "parent thread has no saved turn_context permission policy" };
    }

    const validateHeader = (firstLine: string | undefined): CodexThreadSavedPolicy | undefined => {
      if (!firstLine) return { state: "unavailable", reason: "rollout header could not be parsed" };
      try {
        const first = JSON.parse(firstLine) as { type?: unknown; payload?: Record<string, unknown> };
        const payloadId = first?.type === "session_meta" && typeof first.payload?.id === "string"
          ? first.payload.id
          : undefined;
        if (!payloadId) {
          return { state: "unavailable", reason: `rollout header does not identify thread ${threadId}` };
        }
        if (payloadId !== threadId) {
          return { state: "unavailable", reason: `rollout metadata belongs to thread ${payloadId}, not ${threadId}` };
        }
      } catch (error) {
        return { state: "unavailable", reason: (error as Error).message.split("\n")[0] ?? "rollout header could not be parsed" };
      }
      return undefined;
    };

    const scanTurnContext = (lines: readonly string[]): CodexThreadSavedPolicy | undefined => {
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!line.includes('"turn_context"')) continue;
        let entry: { type?: unknown; payload?: unknown };
        try {
          entry = JSON.parse(line) as { type?: unknown; payload?: unknown };
        } catch (error) {
          return {
            state: "unavailable",
            reason: (error as Error).message.split("\n")[0] ?? "rollout turn_context line could not be parsed",
          };
        }
        if (entry?.type !== "turn_context") continue;
        const envelope = parseCodexPermissionEnvelope(entry.payload);
        if (!envelope) {
          return { state: "unavailable", reason: "parent thread turn_context uses an unsupported or incomplete permission policy" };
        }
        return { state: "observed", envelope };
      }
      return undefined;
    };

    if (size <= MAX_SCAN_BYTES * 2) {
      const lines = readFullySync(fd, size, 0).toString("utf8").split("\n").filter((line) => line.trim().length > 0);
      const headerFailure = validateHeader(lines[0]);
      if (headerFailure) return headerFailure;
      return scanTurnContext(lines)
        ?? { state: "unavailable", reason: "parent thread has no saved turn_context permission policy" };
    }

    // For files larger than 2 * MAX_SCAN_BYTES, only inspect the 1 MiB header (for session_meta) and
    // 1 MiB tail (for latest turn_context); never fall back to headLines across an unscanned middle gap.
    const rawHeadLines = readFullySync(fd, MAX_SCAN_BYTES, 0).toString("utf8").split("\n");
    if (rawHeadLines.length > 1) rawHeadLines.pop();
    const headLines = rawHeadLines.filter((line) => line.trim().length > 0);
    const headerFailure = validateHeader(headLines[0]);
    if (headerFailure) return headerFailure;

    const tailStart = size - MAX_SCAN_BYTES;
    const tailStartsAtLineBoundary = tailStart === 0 || readFullySync(fd, 1, tailStart - 1)[0] === 0x0a;
    const tailLines = readFullySync(fd, MAX_SCAN_BYTES, tailStart).toString("utf8").split("\n");
    if (!tailStartsAtLineBoundary) tailLines.shift();
    const tailResult = scanTurnContext(tailLines.filter((line) => line.trim().length > 0));
    if (tailResult) return tailResult;
    return { state: "unavailable", reason: "parent thread has no saved turn_context permission policy within the bounded rollout tail" };
  } catch (error) {
    return { state: "unavailable", reason: (error as Error).message.split("\n")[0] ?? "rollout could not be read" };
  } finally {
    fs.closeSync(fd);
  }
}

/** Inspect the saved `turn_context` permission policy of `threadId` in `codexHome`. */
export function inspectCodexThreadSavedPolicy(
  threadId: string | undefined,
  codexHome: string | undefined,
): CodexThreadSavedPolicy {
  const id = threadId?.trim();
  if (!id) return { state: "unavailable", reason: "no parent thread id was given" };
  if (!codexHome?.trim()) return { state: "unavailable", reason: "Codex home is unknown" };
  const { rolloutPath, recordLookup } = locateCodexThreadRecord(id, codexHome);
  if (!rolloutPath) {
    return {
      state: "unavailable",
      reason: recordLookup === "unknown" ? "sessions directory could not be read" : "saved thread record was not found",
    };
  }
  return readRolloutSavedPolicy(rolloutPath, id);
}

type WorkspaceWritePolicy = Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>;

/** Return the `sandbox_workspace_write` fields that differ between `saved` and `requested`. */
export function codexWorkspaceWritePolicyMismatches(
  saved: WorkspaceWritePolicy,
  requested: WorkspaceWritePolicy,
): string[] {
  const mismatches: string[] = [];
  if (saved.network_access !== requested.network_access) mismatches.push("network_access");
  if (saved.exclude_tmpdir_env_var !== requested.exclude_tmpdir_env_var) mismatches.push("exclude_tmpdir_env_var");
  if (saved.exclude_slash_tmp !== requested.exclude_slash_tmp) mismatches.push("exclude_slash_tmp");
  const savedSet = new Set((saved.writable_roots ?? []).map(canonicalRoot));
  const reqSet = new Set((requested.writable_roots ?? []).map(canonicalRoot));
  if (savedSet.size !== reqSet.size || [...reqSet].some((root) => !savedSet.has(root))) {
    mismatches.push("writable_roots");
  }
  return mismatches;
}

/** Format envelope arguments, optionally omitting `writable_roots` or the entire `sandbox_workspace_write` table on Codex >= 0.178.0. */
export function codexEnvelopeArgsForPolicy(
  envelope: CodexPermissionEnvelope,
  workspaceTable: "all" | "without_writable_roots" | "none",
): string {
  if (workspaceTable === "all") return codexEnvelopeArgs(envelope);
  const policy = envelope.sandboxPolicy;
  let args = ` -s ${policy.type} -a ${envelope.approvalPolicy}`;
  if (policy.type === "workspace-write" && workspaceTable === "without_writable_roots") {
    const fields = {
      network_access: policy.network_access,
      exclude_tmpdir_env_var: policy.exclude_tmpdir_env_var,
      exclude_slash_tmp: policy.exclude_slash_tmp,
    };
    for (const [key, value] of Object.entries(fields)) {
      args += ` -c ${shellQuote(`sandbox_workspace_write.${key}=${JSON.stringify(value)}`)}`;
    }
  }
  return args;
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
    if (opts.saved.fromOverride) {
      if (opts.saved.roots.length === 0) {
        return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and this launch sets sandbox_workspace_write.writable_roots=[], so Codex will restore no extra writable roots instead of: ${missing.join(", ")}.`;
      }
      return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and this launch sets sandbox_workspace_write.writable_roots=${JSON.stringify(opts.saved.roots)}, which does not include: ${missing.join(", ")}.`;
    }
    if (opts.saved.roots.length === 0) {
      return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel} has an empty saved runtime_workspace_roots list ([]), so Codex will restore no roots instead of: ${missing.join(", ")}.`;
    }
    return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel}'s saved runtime_workspace_roots does not include: ${missing.join(", ")}.`;
  }
  const fallbackLabel = opts.saved.cwd || "the working directory";
  return `Codex ${opts.codexVersion} omits --add-dir on ${opts.action}, and thread ${threadLabel} has no saved runtime_workspace_roots metadata (Codex falls back to ${fallbackLabel}), omitting: ${missing.join(", ")}.`;
}
