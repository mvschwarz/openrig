// OPR.0.5.3.5 mini-req 7 (Q2 + Q2-Amendment 1) — the seat recap store.
//
// The AUTHORED recap: decisions-with-rationale written by the outgoing occupant
// at the boundary, extending the shipped from-record boot recap's name (the Q2
// unify-what-exists ruling — predecessor-recap-resolver.ts remains the
// transcript-derived sibling). SEAT-HOMED beside LEARNED (Q2-Amendment 1(a):
// the recap is POSITION knowledge, unshareable by construction — a
// library-homed recap would be position knowledge on the portable shelf).
// RETENTION (1(b)): superseded-chain versioning — the newest recap is
// RECAP.md, predecessors stay byte-preserved under recap-superseded/ in the
// seat directory. Optional count retention runs only after publication,
// under the same reservation as writers and rebuild history snapshots.
//
// Two validation altitudes, deliberately different:
// - ADDRESSABILITY is the one HARD gate on write: the recap is composed by
//   address (seat:RECAP.md#...), so an unaddressable recap (duplicate header
//   paths, unterminated fence) would fail every handover profile downstream,
//   silently late. Structural, not prose-shaped.
// - The AUTHORING CONTRACT validates ADVISORY on its CHECKABLE subset only:
//   findings flag for review, never gate the boundary (the D2 pattern). The
//   contract's semantic halves (temporal order, derived-values-as-commands)
//   are not mechanically checkable and are NOT pretended at.

import { accessSync, closeSync, constants, copyFileSync, linkSync, lstatSync, statSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Database from "better-sqlite3";
import { validateMarkdownAddressability, parseMarkdownSections } from "../markdown-address.js";
import { parseSessionName } from "../session-name.js";
import { SettingsStore } from "../user-settings/settings-store.js";

export const RECAP_FILENAME = "RECAP.md";
export const RECAP_RESERVATION_WAIT_MS = 30_000;
const RECAP_RESERVATION_RETRY_MS = 50;
const CHAIN_DIRNAME = "recap-superseded";
const REBUILD_SNAPSHOTS_DIRNAME = ".recap-rebuilds";

export class RecapWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecapWriteError";
  }
}

class RecapReservationBusy extends RecapWriteError {}

export interface RecapChainEntry {
  /** Absolute path of the superseded recap. */
  path: string;
  /** The supersession timestamp encoded in the filename (ms epoch). */
  supersededAtMs: number;
  /** Same-millisecond disambiguator (1 for the bare name, 2+ for -N suffixes). */
  sequence: number;
}

/** Use SQLite's process-owned reservation without storing any data in the database. */
async function withSeatRecapLock<T>(seatDir: string, work: () => T): Promise<T> {
  realDirectory(seatDir);
  const lock = join(seatDir, ".recap-write.sqlite");
  try { closeSync(openSync(lock, "wx", 0o600)); }
  catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = lstatSync(lock);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) {
    throw new RecapWriteError(`${lock} must be an empty regular file with one link; no recap was written`);
  }
  // This store never writes journal data. Don't let SQLite open a pre-existing sidecar in the seat folder.
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    try { lstatSync(lock + suffix); }
    catch (error) { if (hasCode(error, "ENOENT")) continue; throw error; }
    throw new RecapWriteError(`unexpected recap reservation sidecar at ${lock + suffix}; no recap was written`);
  }
  // Preserve the filesystem permission code used by the local CLI's daemon fallback.
  accessSync(lock, constants.R_OK | constants.W_OK);
  const db = new Database(lock, { fileMustExist: true, timeout: 0 });
  try {
    const deadline = performance.now() + RECAP_RESERVATION_WAIT_MS;
    for (;;) {
      try {
        // The reservation never commits to disk. An empty database can start a rollback
        // journal while SQLite initializes its in-memory header, so keep it in memory.
        db.pragma("journal_mode = MEMORY");
        db.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        // Retry acquisition only. A failing publication must never get another write.
        if (!hasCode(error, "SQLITE_BUSY")) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new RecapReservationBusy(`recap reservation at ${seatDir} is still busy after ${RECAP_RESERVATION_WAIT_MS / 1000}s`);
        await sleep(Math.min(RECAP_RESERVATION_RETRY_MS, remaining));
      }
    }
    return work();
  } finally {
    // Closing the connection or exiting the process releases the OS reservation.
    // Never unlink this file, even when it looks idle.
    db.close();
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function realDirectory(path: string): void {
  if (!lstatSync(path).isDirectory()) throw new RecapWriteError(`${path} is not a real directory; no link is followed`);
}

function validateSnapshotGeneration(generation: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(generation)) throw new RecapWriteError("invalid recap snapshot generation");
}

/** Give the successor paths with a lifetime independent of the live archive. */
export async function snapshotRecapHistory(seatDir: string, generation: string): Promise<RecapChainEntry[]> {
  validateSnapshotGeneration(generation);
  const chainDir = join(seatDir, CHAIN_DIRNAME);
  return withSeatRecapLock(seatDir, () => {
    let entries: RecapChainEntry[];
    try {
      realDirectory(chainDir);
      entries = readRecapChain(chainDir).filter(entry => {
        const stat = lstatSync(entry.path);
        return stat.isFile() && stat.nlink === 1;
      });
    } catch (error) {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    }
    if (entries.length === 0) return [];
    const snapshots = join(seatDir, REBUILD_SNAPSHOTS_DIRNAME);
    try { mkdirSync(snapshots, { mode: 0o700 }); }
    catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    realDirectory(snapshots);
    const attempt = join(snapshots, generation);
    // An existing generation may already have a reader. Let the caller name the gap
    // instead of replacing, appending to, or trusting an earlier snapshot.
    mkdirSync(attempt, { mode: 0o700 });
    const snapshot = join(attempt, CHAIN_DIRNAME);
    try {
      mkdirSync(snapshot, { mode: 0o700 });
      return entries.map(entry => {
        const path = join(snapshot, basename(entry.path));
        copyFileSync(entry.path, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        return { ...entry, path };
      });
    } catch (error) {
      try { rmSync(attempt, { recursive: true, force: true }); }
      catch (cleanup) {
        throw new RecapWriteError(`${errorMessage(error)}; could not discard incomplete snapshot at ${attempt}: ${errorMessage(cleanup)}`);
      }
      throw error;
    }
  });
}

/** Call only after physical replacement has proved this generation's reader has exited. */
export function retireRebuildRecapHistory(seatDir: string, generation: string): string[] {
  try {
    validateSnapshotGeneration(generation);
    realDirectory(seatDir);
    const root = join(seatDir, REBUILD_SNAPSHOTS_DIRNAME);
    realDirectory(root);
    const attempt = join(root, generation);
    realDirectory(attempt);
    // Only the proven-ended generation: other readers and unproven copies stay intact.
    // rm unlinks nested links rather than traversing them.
    rmSync(attempt, { recursive: true });
    return [];
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    return [`Rebuild recap history retained for ${generation}: ${errorMessage(error)}`];
  }
}

/** Write a complete new recap, then apply best-effort history retention under the same lock. */
export async function writeSeatRecap(opts: { seatDir: string; content: string; now?: () => number; keepSuperseded?: number }): Promise<{ superseded: number; warnings: string[] }> {
  const findings = validateMarkdownAddressability(opts.content);
  if (findings.length > 0) {
    throw new RecapWriteError(
      `recap is not addressable and could never compose (seat:${RECAP_FILENAME}#... would fail every ` +
        `handover profile): ${findings.map((f) => f.kind === "unterminated-fence" ? `unterminated fence at line ${f.line}` : `${f.kind} '${"headerPath" in f ? f.headerPath : ""}'`).join("; ")}. ` +
        `Fix the structure (duplicate header paths / unterminated fences); prose shape is never gated.`,
    );
  }
  const keep = opts.keepSuperseded ?? 0;
  if (!Number.isSafeInteger(keep) || keep < 0) throw new RecapWriteError("superseded recap limit must be an integer >= 0");
  const warnings: string[] = [];
  let superseded: number;
  try {
    superseded = await withSeatRecapLock(opts.seatDir, () => {
      publishSeatRecap(opts);
      if (keep > 0) {
        // A cleanup failure must never look like a write refusal to the local CLI.
        try { pruneRecapHistory(opts.seatDir, keep, warnings); }
        catch (error) { warnings.push(`Recap written; history cleanup incomplete: ${errorMessage(error)}`); }
      }
      return listRecapChain(opts.seatDir).length;
    });
  } catch (error) {
    if (!(error instanceof RecapReservationBusy)) throw error;
    // Archive publication uses unique staging bytes and exclusive names, so it
    // can preserve current continuity without taking over the live reservation.
    // Defer only pruning; another reader may still be copying the live history.
    publishSeatRecap(opts);
    warnings.push(`Recap written; history cleanup deferred: ${errorMessage(error)}`);
    superseded = listRecapChain(opts.seatDir).length;
  }
  return { superseded, warnings };
}

function publishSeatRecap(opts: { seatDir: string; content: string; now?: () => number }): void {
  // No link is followed inside the seat folder: a seat may write its own folder (a Codex writable root), and the daemon
  // writes here for it through the recap route, so a link at RECAP.md or recap-superseded/ could carry that write out of
  // the folder. Checked before anything is touched (dangling links included); a change between this check and the write
  // isn't covered.
  for (const [name, kind] of [[RECAP_FILENAME, "file"], [CHAIN_DIRNAME, "directory"]] as const) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(join(opts.seatDir, name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
      throw new RecapWriteError(
        `${join(opts.seatDir, name)} is ${stat.isSymbolicLink() ? "a link" : `not a ${kind}`}, so the recap write would ` +
          `follow it out of the seat folder. Nothing was written; replace it with a real ${kind} and retry.`,
      );
    }
  }
  const now = opts.now ?? Date.now;
  const current = join(opts.seatDir, RECAP_FILENAME);
  // Write complete replacement bytes before touching current continuity.
  const staged = join(opts.seatDir, `.RECAP-${randomUUID()}.tmp`);
  let stagedOwned = false;
  let archiveStage: string | undefined;
  let archived: string | undefined;
  let published = false;
  try {
    const stagedFd = openSync(staged, "wx");
    stagedOwned = true;
    closeSync(stagedFd);
    writeFileSync(staged, opts.content);
    if (existsSync(current)) {
      const chainDir = join(opts.seatDir, CHAIN_DIRNAME);
      mkdirSync(chainDir, { recursive: true });
      const candidate = join(chainDir, `.RECAP-${randomUUID()}.tmp`);
      const archiveFd = openSync(candidate, "wx");
      archiveStage = candidate;
      closeSync(archiveFd);
      // The reserved staging file belongs to this attempt even if copying fails.
      // No existing archive is touched until complete bytes can be linked.
      copyFileSync(current, archiveStage);
      // Retention always keeps the newest issued archive. Its identity is the floor even after a prune or clock rollback.
      const last = readRecapChain(chainDir).at(-1);
      const time = now();
      if (!Number.isSafeInteger(time) || time < 0) throw new RecapWriteError("invalid recap archive timestamp");
      const timestamp = Math.max(time, last?.supersededAtMs ?? 0);
      const stamp = String(timestamp).padStart(15, "0");
      for (let counter = last?.supersededAtMs === timestamp ? last.sequence + 1 : 1; ; counter++) {
        if (!Number.isSafeInteger(counter)) throw new RecapWriteError("recap archive sequence exhausted; no identity reused");
        const suffix = counter === 1 ? "" : `-${counter}`;
        const target = join(chainDir, `RECAP-${stamp}${suffix}.md`);
        try {
          // Linking publishes complete archive bytes without replacing a collision.
          try {
            linkSync(archiveStage, target);
          } catch (err) {
            if (!["EOPNOTSUPP", "ENOTSUP", "EPERM", "EXDEV"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
            // Reserve the fallback exclusively: collisions still advance the suffix.
            // Track ownership before copying so a partial copy is also cleaned up.
            const archiveFd = openSync(target, "wx");
            archived = target;
            closeSync(archiveFd);
            copyFileSync(archiveStage, target);
          }
          archived = target;
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw err;
        }
      }
    }
    renameSync(staged, current);
    published = true;
  } finally {
    if (stagedOwned) {
      try { unlinkSync(staged); } catch { /* absent after publication, or best-effort cleanup */ }
    }
    if (archiveStage) {
      try { unlinkSync(archiveStage); } catch { /* preserve the primary error */ }
    }
    if (!published && archived) {
      try { unlinkSync(archived); } catch { /* failed attempts do not supersede the current recap */ }
    }
  }
}

function pruneRecapHistory(seatDir: string, keep: number, warnings: string[]): void {
  const chainDir = join(seatDir, CHAIN_DIRNAME);
  try { realDirectory(chainDir); }
  catch (error) { if (hasCode(error, "ENOENT")) return; throw error; }
  const names = readdirSync(chainDir);
  const chain = readRecapChain(chainDir, names);
  const eligible = chain.filter(entry => {
    try {
      const stat = lstatSync(entry.path);
      if (stat.isFile() && stat.nlink === 1) return true;
      warnings.push(`Recap history retained: ${entry.path} is not eligible (requires a regular file with one link)`);
    } catch (error) {
      warnings.push(`Recap history retained: ${entry.path}: ${errorMessage(error)}`);
    }
    return false;
  });
  for (const entry of eligible.slice(0, Math.max(0, eligible.length - keep))) {
    try {
      unlinkSync(entry.path);
    } catch (error) {
      warnings.push(`Recap history retained: ${entry.path}: ${errorMessage(error)}`);
    }
  }
  const archiveNames = new Set(chain.map(entry => basename(entry.path)));
  for (const name of names) {
    if (!archiveNames.has(name)) warnings.push(`Recap history retained: unrecognized entry ${join(chainDir, name)}`);
  }
}

function parseArchiveName(name: string): Pick<RecapChainEntry, "supersededAtMs" | "sequence"> | null {
  const match = /^RECAP-(\d+)(?:-(\d+))?\.md$/.exec(name);
  if (!match) return null;
  const supersededAtMs = Number(match[1]);
  const sequence = match[2] ? Number(match[2]) : 1;
  return Number.isSafeInteger(supersededAtMs) && supersededAtMs >= 0 && Number.isSafeInteger(sequence) && sequence >= 1
    ? { supersededAtMs, sequence } : null;
}
function compareArchive(a: Pick<RecapChainEntry, "supersededAtMs" | "sequence">, b: Pick<RecapChainEntry, "supersededAtMs" | "sequence">): number {
  return a.supersededAtMs - b.supersededAtMs || a.sequence - b.sequence;
}

const SEAT_ADDRESS_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Check the topology segments before a recap write or a durable rebuild reader registration. */
export function resolveSeatRecapDirectory(opts: { topologyRoot: string; rig: string; seat: string }): string {
  for (const [kind, value] of [["rig", opts.rig], ["seat", opts.seat]] as const) {
    if (value === "." || value === ".." || !SEAT_ADDRESS_SEGMENT.test(value)) {
      throw new RecapWriteError(`unsafe ${kind} segment '${value}' — topology addresses require one bounded path segment`);
    }
  }
  const rigsDir = join(opts.topologyRoot, "rigs");
  const rigDir = join(rigsDir, opts.rig);
  if (!existsSync(rigDir)) {
    throw new RecapWriteError(`rig directory ${rigDir} does not exist — check --rig against the topology tree (topology.root=${opts.topologyRoot}).`);
  }
  let cursor = rigsDir;
  for (const segment of [opts.rig, "seats", opts.seat]) {
    cursor = join(cursor, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new RecapWriteError(`unsafe seat address '${opts.rig}/seats/${opts.seat}' — '${cursor}' is a symlink or not a directory, so the recap would land outside the topology tree.`);
    }
  }
  return join(rigDir, "seats", opts.seat);
}

/** Publish through the same topology address and settings resolver from both the CLI and the daemon. */
export async function writeSeatRecapAt(opts: { topologyRoot: string; rig: string; seat: string; content: string; now?: () => number }): Promise<{ path: string; superseded: number; warnings?: string[] }> {
  const seatDir = resolveSeatRecapDirectory(opts);
  mkdirSync(seatDir, { recursive: true });
  const keepSuperseded = Number(new SettingsStore().resolveOne("retention.recaps_keep").value);
  const { superseded, warnings } = await writeSeatRecap({ seatDir, content: opts.content, now: opts.now, keepSuperseded });
  return { path: join(seatDir, RECAP_FILENAME), superseded, ...(warnings.length ? { warnings } : {}) };
}

/** The superseded chain, oldest first. Empty when no recap was ever superseded. */
export function listRecapChain(seatDir: string): RecapChainEntry[] {
  const chainDir = join(seatDir, CHAIN_DIRNAME);
  try {
    return readRecapChain(chainDir);
  } catch {
    return [];
  }
}

function readRecapChain(chainDir: string, names = readdirSync(chainDir)): RecapChainEntry[] {
  return names
    .map((name) => {
      const identity = parseArchiveName(name);
      return identity
        ? { path: join(chainDir, name), ...identity }
        : null;
    })
    .filter((e): e is RecapChainEntry => e !== null)
    .sort(compareArchive);
}

export type RecapContractFinding =
  | { kind: "no-decisions-section" }
  | { kind: "nonstandard-unverified-marker"; line: number };

/** The authoring contract's CHECKABLE subset (Q2): decisions-with-rationale has
 *  a structural proxy (a decisions-titled section exists); the UNVERIFIED
 *  marker has a canonical grammar (`UNVERIFIED:` uppercase) that must stay
 *  findable — a variant marker hides exactly the fact it exists to flag.
 *  Advisory: findings, never throws. */
export function validateRecapContract(content: string): RecapContractFinding[] {
  const findings: RecapContractFinding[] = [];
  const sections = parseMarkdownSections(content);
  const hasDecisions = sections.some((s) => s.headerPath[s.headerPath.length - 1]!.includes("decision"));
  if (!hasDecisions) findings.push({ kind: "no-decisions-section" });
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/unverified/i.test(line) && !line.includes("UNVERIFIED:")) {
      findings.push({ kind: "nonstandard-unverified-marker", line: i });
    }
  }
  return findings;
}

/** BUILD FOLLOW-UP (r1 verdict bb00e850; row 17015088) — the authored-recap
 *  pointer resolution, ONE-HOMED here beside the store it reads, parsing the
 *  seat ref through the CANONICAL parseSessionName (first-@ split, the
 *  documented greedy-rig ruling) — never a second parser. Safety floor
 *  preserved: an unresolved or non-canonical ref fails with a LABELED reason
 *  carrying what was tried; fuzzy-matching another seat's directory would hand
 *  a successor a DIFFERENT occupant's decisions, which is strictly worse than
 *  honest absence. */
export function resolveAuthoredRecapPointer(
  seatRef: string,
  topologyRoot: string,
): { address: string; chainLength: number } | { absentReason: string } {
  const parsed = parseSessionName(seatRef);
  if (parsed.kind !== "canonical") {
    return { absentReason: `seat ref '${seatRef}' did not parse as canonical <seat>@<rig> (parse verdict: ${parsed.kind}) — authored recap not resolved, never guessed` };
  }
  const seatDir = join(topologyRoot, "rigs", parsed.rig, "seats", parsed.member);
  try {
    statSync(join(seatDir, RECAP_FILENAME));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { absentReason: `could not inspect ${RECAP_FILENAME} at ${seatDir}: ${(error as Error).message}` };
    }
    try {
      const seat = statSync(seatDir);
      if (!seat.isDirectory()) return { absentReason: `seat path ${seatDir} is not a directory; ${RECAP_FILENAME} could not be resolved` };
    } catch (seatError) {
      if ((seatError as NodeJS.ErrnoException).code !== "ENOENT") {
        return { absentReason: `could not inspect seat tree at ${seatDir}: ${(seatError as Error).message}` };
      }
      return { absentReason: `no seat tree at ${seatDir}; no ${RECAP_FILENAME} is available there. You may write a recap with \`rig context recap-write\`, which creates the missing seat folder when permitted` };
    }
    return { absentReason: `seat tree exists at ${seatDir}, but no ${RECAP_FILENAME} is available there. You may write a recap with \`rig context recap-write\`` };
  }
  return { address: `seat:${RECAP_FILENAME}`, chainLength: listRecapChain(seatDir).length };
}
