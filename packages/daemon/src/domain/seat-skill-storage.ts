import { seatStorageKey } from "./seat-storage-key.js";
import { createHash, randomUUID } from "node:crypto";
import { resourceDirectoryPath, resourceIdFromDirectoryName } from "./resource-directory-name.js";
import { isGitMetadataPath } from "./resource-file-path.js";
import fs from "node:fs";
import nodePath from "node:path";
import { getOpenRigHome } from "../openrig-compat.js";
import { findDirectPluginCopies, inspectSkillDirectory, retireDirectPluginCopies, skillTreeDigest, type CatalogSkill, type ReconcileSkillLoadoutResult, type SkillLoadout, type SkillLoadoutLocation, type SkillRuntime } from "./skill-catalog.js";
import { selectedCorePluginDir } from "./claude-core-plugin-env.js";
import { parseSkillFrontmatter, type SkillRejection } from "./skill-discovery.js";
import { MANAGED_BLOCK_APPEND_SEPARATOR, hasEditedManagedBlock, managedBlockText } from "./managed-blocks.js";
import { createWindowsPrivateDirectory } from "./private-text-file.js";
import { replaceWindowsFilePreservingMetadata } from "./windows-owned-text.js";
import { appOfOwner } from "./studio-app-skills.js";

// OPR.0.7.0.13 — where a team seat's skills live: storage OpenRig owns, outside the person's project and their own
// skill folders, so a person's own agent opened in the project sees none of the team's skills.
//
//   <openrig home>/state/seats/<rig id>/<logical seat>/<runtime>/
//     plugin/.claude-plugin/plugin.json   the generated plugin "openrig" (Claude shows its skills as openrig:<id>)
//     plugin/skills/<id>/                 the seat's complete skill trees, helpers included
//     skill-loadout.json                  the loadout OpenRig wrote here: each skill's source, files and their hashes
//     skill-projections.json              every other skill file OpenRig wrote here: its hash and its source
//
// The key is the rig and the logical seat, never a session name: a native resume, a restore, a handover successor and
// an in-place restart are the same seat and find the same storage, while a fork is a new seat in a new rig with its own.
// Two seats never share one manifest (a rig's logical seats are unique). Every launch path derives the pointer to this
// storage from the node record, so a path that doesn't re-project skills still hands the seat its storage.
//
// Adapted from #1008's claude-seat-material.ts (Adam Dmitruczuk): the generated plugin, its name and manifest, and the
// skills-under-the-plugin layout. That design keyed the directory by session name and also moved settings, MCP and
// guidance; this keeps skills only, keyed by seat.

/** The generated plugin's name. Claude Code shows its skills as `openrig:<id>`. */
export const SEAT_SKILL_PLUGIN_NAME = "openrig";

export interface SeatSkillKey {
  storageKey?: string;
  rigId: string;
  logicalId: string;
  runtime: string;
}

export interface SeatSkillPaths {
  root: string;
  pluginDir: string;
  pluginManifestPath: string;
  skillsRoot: string;
  manifestPath: string;
  projectionsPath: string;
  /** Codex: the seat's derived skill catalog, delivered to the seat through its per-seat startup text. */
  catalogPath: string;
}

const segment = (value: string): string => value.replace(/[^A-Za-z0-9@._-]/g, "_");

export function seatSkillPaths(key: SeatSkillKey, openrigHome: string = getOpenRigHome()): SeatSkillPaths {
  const root = nodePath.join(nodePath.resolve(openrigHome), "state", "seats", segment(key.rigId), segment(key.storageKey ?? key.logicalId), segment(key.runtime));
  const pluginDir = nodePath.join(root, "plugin");
  return {
    root,
    pluginDir,
    pluginManifestPath: nodePath.join(pluginDir, ".claude-plugin", "plugin.json"),
    // Claude reads skills through the generated plugin; a Codex seat's trees sit beside its catalog (no plugin).
    skillsRoot: (key.runtime === "codex" || key.runtime === "omp-tui") ? nodePath.join(root, "skills") : nodePath.join(pluginDir, "skills"),
    manifestPath: nodePath.join(root, "skill-loadout.json"),
    projectionsPath: nodePath.join(root, "skill-projections.json"),
    catalogPath: nodePath.join(root, "catalog.md"),
  };
}

/** The name Claude Code gives a skill delivered through the seat plugin. */
export function seatSkillName(skillId: string): string {
  return `${SEAT_SKILL_PLUGIN_NAME}:${skillId}`;
}

/** Where the skill loadout reconciler keeps this seat's skills, and the name each is recorded with. */
export function seatSkillLocation(paths: SeatSkillPaths, runtime: string = "claude-code"): SkillLoadoutLocation {
  // A Codex seat reads its skills by path from its catalog, so they keep their own names.
  return { targetRoot: paths.skillsRoot, manifestPath: paths.manifestPath, qualifiedName: (runtime === "codex" || runtime === "omp-tui") ? (id) => id : seatSkillName,
    // The reconciler stages beside the skills folder and writes its manifest at the seat's root, both on the skills
    // folder's anchored path, so this one check covers every write and removal it makes there.
    refuseMutation: () => anchored(seatsAnchor(paths.root), paths.skillsRoot, "folder") && anchored(seatsAnchor(paths.root), paths.manifestPath, "file")
      ? undefined
      : `${paths.skillsRoot} is not inside this seat's storage (a link on the way from ${seatsAnchor(paths.root)}); the loadout changed nothing there` };
}

const PLUGIN_MANIFEST = `${JSON.stringify({
  name: SEAT_SKILL_PLUGIN_NAME,
  version: "0.0.0",
  description: "Skills OpenRig keeps for this seat only.",
}, null, 2)}\n`;

/**
 * Write the generated plugin's manifest, unless it's already there as written. A manifest that differs from the one
 * OpenRig generates is someone's edit: it is kept and named (returned), never overwritten.
 */
export function ensureSeatSkillPlugin(paths: SeatSkillPaths): string[] {
  const file = paths.pluginManifestPath;
  if (!insideSeatStorage(paths.root, file)) return [`seat_plugin_kept: ${file} is not inside this seat's storage (a link on the way); not written`];
  if (lexists(file)) {
    let current: string | undefined;
    try { current = fs.readFileSync(file, "utf8"); } catch {}
    return current === PLUGIN_MANIFEST ? [] : [`seat_plugin_kept: ${file} differs from the manifest OpenRig generates; kept as it is`];
  }
  writeInsideSeatStorage(paths.root, file, PLUGIN_MANIFEST);
  return [];
}

// --- Where OpenRig may write or remove in a seat's storage --------------------------------------------------------
// What these checks establish: just before cleanup or repair acts on a path, every component from the anchor down was
// a real folder (no link), and a file, if present, a regular file. The anchor is `<home>/state/seats`, the folder
// OpenRig makes for every seat; it is checked too. (The OpenRig home and its `state` folder above the anchor are the
// operator's layout, and may be links.) The check and the filesystem call are separate operations (Node has no
// openat), so a namespace entry replaced by another process between them is outside what is established here; that
// window hasn't been measured.

const lexists = (file: string): boolean => { try { fs.lstatSync(file); return true; } catch { return false; } };

/** `<home>/state/seats` for a seat root `<home>/state/seats/<rig>/<seat>/<runtime>`. */
const seatsAnchor = (root: string): string => nodePath.dirname(nodePath.dirname(nodePath.dirname(nodePath.resolve(root))));

/** Whether a `path.relative` result escapes its base directory (parent traversal or different root). */
function isOutsideRelative(relative: string, path: Pick<typeof nodePath, "isAbsolute" | "sep"> = nodePath): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * Whether `target` is the anchor or below it with no link anywhere from the anchor down, the anchor included. A missing
 * component ends the walk as contained (nothing below it exists to follow). `kind` is what the target must be if present.
 */
function anchored(anchor: string, target: string, kind: "file" | "folder"): boolean {
  const base = nodePath.resolve(anchor);
  const resolved = nodePath.resolve(target);
  const relative = nodePath.relative(base, resolved);
  if (isOutsideRelative(relative)) return false;
  const parts = relative === "" ? [] : relative.split(nodePath.sep);
  const chain = [base, ...parts.map((_, i) => nodePath.join(base, ...parts.slice(0, i + 1)))];
  for (let i = 0; i < chain.length; i++) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(chain[i]!); } catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT"; }
    if (stat.isSymbolicLink()) return false;
    const last = i === chain.length - 1;
    if (!last || kind === "folder" ? !stat.isDirectory() : !stat.isFile()) return false;
  }
  return true;
}

/** Native strict containment; the root itself is not a seat-owned child entry. */
function seatDescendant(root: string, target: string): boolean {
  const relative = nodePath.relative(nodePath.resolve(root), nodePath.resolve(target));
  return relative !== "" && !isOutsideRelative(relative);
}

/** Whether folder `dir` is inside seat storage, with no link on the way, the folder included. */
export function insideSeatStorageFolder(root: string, dir: string): boolean {
  const seatRoot = nodePath.resolve(root);
  if (!seatDescendant(seatRoot, dir)) return false;
  return anchored(seatsAnchor(seatRoot), dir, "folder");
}

/** Whether `file` is inside the seat storage at `root`, with no link on the way from the anchor all seats share. */
export function insideSeatStorage(root: string, file: string): boolean {
  const seatRoot = nodePath.resolve(root);
  if (!seatDescendant(seatRoot, file)) return false;
  return anchored(seatsAnchor(seatRoot), file, "file");
}

/**
 * Write a file inside the seat's storage without following a link: folders are made one at a time, a new file is
 * created exclusively, and an existing one is replaced by a rename (which replaces the entry itself). Throws when the
 * path isn't inside the seat's storage.
 */
export function writeInsideSeatStorage(root: string, file: string, bytes: string | Buffer, mode?: number): void {
  if (!insideSeatStorage(root, file)) throw new Error(`${file} is not inside this seat's storage`);
  const base = seatsAnchor(root);
  fs.mkdirSync(base, { recursive: true }); // the folder every seat shares, in the OpenRig home
  if (!anchored(base, base, "folder")) throw new Error(`${base} is not a folder OpenRig can write seat storage in`);
  let current = base;
  for (const part of nodePath.relative(base, nodePath.dirname(nodePath.resolve(file))).split(nodePath.sep)) {
    current = nodePath.join(current, part);
    try { fs.mkdirSync(current); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    if (!fs.lstatSync(current).isDirectory()) throw new Error(`${current} is not a folder inside this seat's storage`);
  }
  if (process.platform === "win32" && lexists(file)) {
    const stagingDirectory = createWindowsPrivateDirectory(nodePath.dirname(file));
    const temp = nodePath.join(stagingDirectory, "skill.tmp");
    try {
      fs.writeFileSync(temp, bytes, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
      if (mode !== undefined) fs.chmodSync(temp, mode);
      replaceWindowsFilePreservingMetadata(file, temp);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
      try { fs.rmdirSync(stagingDirectory); } catch { /* Retain owned staging if cleanup is unavailable. */ }
    }
    return;
  }
  const temp = process.platform === "win32"
    ? nodePath.join(nodePath.dirname(file), `.openrig-skill-${randomUUID()}.tmp`)
    : `${file}.openrig-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, bytes, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
  try {
    if (mode !== undefined) fs.chmodSync(temp, mode);
    if (lexists(file)) fs.renameSync(temp, file);
    else fs.linkSync(temp, file); // fails rather than replace anything that appeared since the check
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

/** Remove a file inside the seat's storage, only while it's still there with no link on the way. */
function removeInsideSeatStorage(root: string, file: string): boolean {
  if (!insideSeatStorage(root, file)) return false;
  fs.unlinkSync(file);
  return true;
}

/** The seat's root, from the skills root an adapter is handed: `<root>/plugin/skills` (Claude) or `<root>/skills`. */
export function seatRootOfSkills(skillsRoot: string): string {
  const parent = nodePath.dirname(nodePath.resolve(skillsRoot));
  return nodePath.basename(parent) === "plugin" ? nodePath.dirname(parent) : parent;
}

/**
 * After an adapter copied a skill into a seat's storage: true when every file went in. When any destination was
 * refused, the skill is reported incomplete (the caller lists it as skipped, not projected) and the files not delivered
 * are named; those files were neither written nor recorded, and whatever was at them is left as it was.
 */
export function seatProjectionComplete(id: string, notProjected: readonly string[], warnings: string[]): boolean {
  if (notProjected.length === 0) return true;
  warnings.push(`${id}: incomplete in this seat's storage: ${notProjected.length} file(s) not projected (${notProjected.join(", ")}); the skill is not fully delivered`);
  return false;
}

/** Whether an adapter may write this file into a seat's skills: only inside the seat's storage, with no link on the way. */
export function seatSkillWriteRefusal(skillsRoot: string, dest: string): string | undefined {
  return insideSeatStorage(seatRootOfSkills(skillsRoot), dest) ? undefined : `${dest} is not inside this seat's storage (a link on the way); not written`;
}

/**
 * A selected plugin's bundled skills, left out of the project's copy because a seat with storage gets them there: when
 * that storage is refused (`refusal`, the reason the seat's storage was refused), they reach neither, so the loss is named.
 */
export function seatPluginSkillsLossNote(pluginId: string, skippedFiles: number, refusal: string): string | undefined {
  if (skippedFiles === 0) return undefined;
  return `${pluginId}: plugin_skills_not_delivered: its bundled skills (${skippedFiles} file(s)) are not copied to the project, and this seat's skill storage is refused (${refusal}); the plugin's other files are copied as before`;
}

/**
 * The seat plugin to load into this node's Claude process, or undefined: not a Claude seat, or OpenRig has kept no
 * skills for it. Derived from the node record alone, so every launch and continuation path finds the same storage.
 */
export function seatSkillPluginDir(
  node: { rig_id: string; logical_id: string; runtime: string | null; seat_storage_key?: string | null },
  openrigHome?: string,
): string | undefined {
  if (node.runtime !== "claude-code") return undefined;
  const paths = seatSkillPaths({ rigId: node.rig_id, logicalId: node.logical_id, runtime: node.runtime, storageKey: node.seat_storage_key ?? undefined }, openrigHome);
  return fs.existsSync(paths.pluginManifestPath) ? paths.pluginDir : undefined;
}

/** The seat plugin for a node, read from its record: what every launch and continuation path calls. Seat storage is
 *  always under the OpenRig home, so launch, teardown and restore all find the same place. */
export function seatSkillPluginDirForNode(
  db: { prepare(sql: string): { get(...params: unknown[]): unknown } },
  nodeId: string,
): string | undefined {
  try {
    const row = db.prepare("SELECT rig_id, logical_id, runtime FROM nodes WHERE id = ?").get(nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null } | undefined;
    return row ? seatSkillPluginDir({ ...row, seat_storage_key: seatStorageKey(db, nodeId) }) : undefined;
  } catch {
    return undefined;
  }
}

export interface SeatSkillRehydration {
  /** Files that were missing and were put back from their recorded source, with their saved mode. */
  restored: string[];
  /** Files that differ from what OpenRig recorded writing: kept as they are. */
  kept: string[];
  /** Files that are missing and whose recorded source is gone or has changed: named, not substituted. */
  missing: string[];
  /** Recorded files no longer inside the seat's storage (a link on the way): nothing written there. */
  refused: string[];
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** Compare bytes and, when recorded, permissions before treating a seat file as unchanged. */
function matchesRecordedFile(file: string, entry: { sha256: string; mode?: number }): boolean {
  return sha256(fs.readFileSync(file)) === entry.sha256
    && (entry.mode === undefined || (fs.statSync(file).mode & 0o777) === entry.mode);
}

/** Whether a recorded copy's source still has the bytes OpenRig wrote from it, so a restore can rebuild that copy. */
const sourceHasRecordedBytes = (entry: { sha256: string; source: string }): boolean => {
  try { return sha256(fs.readFileSync(entry.source)) === entry.sha256; } catch { return false; }
};

/** Whether a recorded copy's source can now be run by someone the mode OpenRig recorded writing didn't let run it, or the
 *  other way round (its execute bits changed): a script made executable since it was copied. Only for a file in a folder
 *  OpenRig copied whole, whose copies keep their source's permissions; a file installed on its own is written without them,
 *  so its recorded mode says nothing about its source's. Only the execute bits, which a copy keeps whatever the umask. An
 *  older record without a mode can't tell, and Windows has no such bits. */
const sourceRunBitsChanged = (entry: { source: string; mode?: number }): boolean => {
  if (entry.mode === undefined || process.platform === "win32") return false;
  try { return (fs.statSync(entry.source).mode & 0o111) !== (entry.mode & 0o111); } catch { return false; }
};

/**
 * Put back the seat's selected skills from what its manifest recorded, before a restore relaunches it. The saved
 * selection is kept (nothing is re-resolved). A missing file comes back only from its recorded source, and only when
 * that source still has the recorded bytes. A file that differs from the record is someone's edit: it is kept. Anything
 * that can't be put back is named. Nothing is replayed into a conversation; this only repairs the seat's storage.
 */
export function rehydrateSeatSkills(paths: SeatSkillPaths): SeatSkillRehydration {
  const out: SeatSkillRehydration = { restored: [], kept: [], missing: [], refused: [] };
  for (const [file, entry] of recordedSeatSkillFiles(paths)) {
    if (!insideSeatStorage(paths.root, file)) { out.refused.push(file); continue; }
    if (lexists(file)) {
      try { if (!matchesRecordedFile(file, entry)) out.kept.push(file); } catch { out.kept.push(file); }
      continue;
    }
    let bytes: Buffer;
    let mode: number;
    try {
      bytes = fs.readFileSync(entry.source);
      mode = entry.mode ?? (fs.statSync(entry.source).mode & 0o777);
    } catch { out.missing.push(file); continue; }
    if (sha256(bytes) !== entry.sha256) { out.missing.push(file); continue; }
    try {
      // Older records lack a mode; new records restore exactly the permissions OpenRig wrote.
      writeInsideSeatStorage(paths.root, file, bytes, mode);
      out.restored.push(file);
    } catch {
      out.refused.push(file);
    }
  }
  return out;
}

/** #3245: where this seat's Claude storage is, whatever runtime its row names now: a switch's staged Claude successor
 *  launches while the row still names the runtime it leaves. Undefined for a node that isn't there. */
export function claudeSeatSkillPathsForNode(db: { prepare(sql: string): { get(...params: unknown[]): unknown } }, nodeId: string): SeatSkillPaths | undefined {
  try {
    const row = db.prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?").get(nodeId) as { rig_id: string; logical_id: string } | undefined;
    return row ? seatSkillPaths({ rigId: row.rig_id, logicalId: row.logical_id, runtime: "claude-code", storageKey: seatStorageKey(db, nodeId) }) : undefined;
  } catch {
    return undefined;
  }
}

/** The storage of a seat that uses it (a Claude seat with its plugin, a Codex seat with its catalog), from its node
 *  record, or undefined (no storage: the project, as before). */
export function seatSkillPathsForNode(
  db: { prepare(sql: string): { get(...params: unknown[]): unknown } },
  nodeId: string,
): SeatSkillPaths | undefined {
  try {
    const row = db.prepare("SELECT rig_id, logical_id, runtime FROM nodes WHERE id = ?").get(nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null } | undefined;
    if (!row || (row.runtime !== "claude-code" && row.runtime !== "codex" && row.runtime !== "omp-tui")) return undefined;
    const paths = seatSkillPaths({ rigId: row.rig_id, logicalId: row.logical_id, runtime: row.runtime, storageKey: seatStorageKey(db, nodeId) });
    if (row.runtime === "omp-tui") return paths;
    // A Claude seat uses its storage once its plugin exists; a Codex seat once its catalog does.
    return fs.existsSync(row.runtime === "codex" ? paths.catalogPath : paths.pluginManifestPath) ? paths : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A Claude or Codex seat whose storage was refused by a link: its plugin manifest (Claude) or catalog (Codex) is missing
 * because a link on the way out of its storage refused it, or (Codex) its projection record is a link, which the catalog
 * writer refuses too. Gives the skills root its skills were meant for and the reason, so each is refused there and named
 * rather than written into the project or where nothing reads it. Undefined for a seat whose storage is found the
 * ordinary way, and for one with no storage and no link (one that never had it), which keeps the project, as before.
 */
export function refusedSeatSkillsRootForNode(
  db: { prepare(sql: string): { get(...params: unknown[]): unknown } },
  nodeId: string,
): { skillsRoot: string; reason: string } | undefined {
  try {
    const row = db.prepare("SELECT rig_id, logical_id, runtime FROM nodes WHERE id = ?").get(nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null } | undefined;
    if (!row || (row.runtime !== "claude-code" && row.runtime !== "codex" && row.runtime !== "omp-tui")) return undefined;
    const paths = seatSkillPaths({ rigId: row.rig_id, logicalId: row.logical_id, runtime: row.runtime, storageKey: seatStorageKey(db, nodeId) });
    if (row.runtime === "omp-tui") {
      const reason = seatSkillLocation(paths, "omp-tui").refuseMutation?.();
      return reason ? { skillsRoot: paths.skillsRoot, reason } : undefined;
    }
    const marker = row.runtime === "codex" ? paths.catalogPath : paths.pluginManifestPath;
    if (fs.existsSync(marker)) return undefined; // the storage is found the ordinary way
    // The same paths the writers refuse: the Claude manifest; the Codex catalog and its projection record.
    const checked = row.runtime === "codex" ? [paths.catalogPath, paths.projectionsPath] : [paths.pluginManifestPath];
    const linked = checked.find((file) => !insideSeatStorage(paths.root, file));
    return linked
      ? { skillsRoot: paths.skillsRoot, reason: `${linked} is not inside this seat's storage (a link on the way); this seat's skills are not written` }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a seat's copy of a skill differs from its source (a file, or a whole skill folder compared file by file). */
export function seatSkillDiffers(source: string, target: string): boolean {
  const files = (root: string): Map<string, string> => {
    const out = new Map<string, string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = nodePath.join(dir, entry.name);
        if (isGitMetadataPath(nodePath.relative(root, full))) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) out.set(nodePath.relative(root, full), sha256(fs.readFileSync(full)));
      }
    };
    walk(root);
    return out;
  };
  try {
    if (!fs.statSync(source).isDirectory()) {
      const copy = nodePath.join(target, nodePath.basename(source));
      return !fs.existsSync(copy) || sha256(fs.readFileSync(copy)) !== sha256(fs.readFileSync(source));
    }
    const a = files(source);
    const b = files(target);
    return a.size !== b.size || [...a].some(([path, hash]) => b.get(path) !== hash);
  } catch {
    return true;
  }
}

/** Every Claude (or Codex) seat's skill folder under this OpenRig home, for the skills audit. They are seat output, never
 *  a source. */
export function listSeatSkillRoots(openrigHome: string = getOpenRigHome(), runtime: "claude-code" | "codex" = "claude-code"): string[] {
  const seats = nodePath.join(nodePath.resolve(openrigHome), "state", "seats");
  const dirs = (dir: string): string[] => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
  };
  const skills = runtime === "codex" ? ["codex", "skills"] : ["claude-code", "plugin", "skills"];
  return dirs(seats).flatMap((rig) => dirs(nodePath.join(seats, rig)).map((seat) => nodePath.join(seats, rig, seat, ...skills)))
    .filter((root) => fs.existsSync(root));
}

/**
 * For a fresh relaunch of a Claude seat with storage: which replayed skill entries to leave alone. A skill already in
 * the seat's storage is kept as it is; only a missing one is projected again from its saved source. A kept copy that
 * differs from its source is named: as someone's edit when OpenRig's record of writing it says it changed, or as OpenRig's
 * saved copy whose source has moved on when the record says it is still as written (judged by the record, not the source).
 */
export function seatSkillsToKeep(
  entries: ReadonlyArray<{ category: string; effectiveId: string; absolutePath: string }>,
  paths: SeatSkillPaths,
): { keep: Set<string>; warnings: string[] } {
  const keep = new Set<string>();
  const warnings: string[] = [];
  let recorded: Record<string, { sha256: string; source: string; mode?: number }> | undefined;
  for (const entry of entries) {
    if (entry.category !== "skill") continue;
    const target = folderOf(paths.skillsRoot, entry.effectiveId);
    if (!target) {
      // The target can't be resolved (a regular file in its place, or two spellings of its name): leave it alone and
      // restore the other skills.
      warnings.push(`Restore: kept ${entry.effectiveId}: its skill folder can't be resolved in ${paths.skillsRoot}; nothing was written`);
      keep.add(entry.effectiveId);
      continue;
    }
    if (!fs.existsSync(target)) continue;
    if (seatSkillDiffers(entry.absolutePath, target)) {
      recorded ??= Object.fromEntries(recordedSeatSkillFiles(paths));
      warnings.push(keptSeatSkillCopyNote(paths, target, entry.absolutePath, recorded));
    }
    keep.add(entry.effectiveId);
  }
  return { keep, warnings };
}

/** The restore note for a seat skill copy kept although it differs from its source: someone's edit, or OpenRig's saved
 *  copy of a source that has moved on, by OpenRig's record of writing it (`seatSkillCopyNotOurs`). `target` is the copy's
 *  folder, or a single file. */
function keptSeatSkillCopyNote(paths: SeatSkillPaths, target: string, source: string,
  recorded: Readonly<Record<string, { sha256: string; mode?: number }>>): string {
  let why: string | undefined;
  try {
    why = fs.statSync(target).isDirectory() ? seatSkillCopyNotOurs(paths, nodePath.resolve(target), recorded)
      : !recorded[nodePath.resolve(target)] ? `${target} is not a file OpenRig wrote`
        : !matchesRecordedFile(target, recorded[nodePath.resolve(target)]!) ? `${target} was edited` : undefined;
  } catch { why = `${target} can't be read`; }
  return why
    ? `Restore: kept ${target}: ${why}, so it differs from its source ${source} (an edit is never overwritten)`
    : `Restore: kept OpenRig's saved copy ${target}: it is as OpenRig wrote it, and its source ${source} has changed since (a saved skill stays saved: on_restore keep_saved)`;
}

/**
 * For a fresh relaunch's replay, after rehydration: which saved skill entries and startup skill files not to write
 * again. A skill already in the seat's storage is left as it is (an edit is named), and so is a startup skill file whose
 * target is there. A missing file whose recorded source is gone or has changed is not put back by projection or install
 * either: that would substitute today's bytes for the saved selection. Everything else is projected or installed.
 */
export function seatSkillReplay(input: {
  entries: ReadonlyArray<{ category: string; effectiveId: string; absolutePath: string }>;
  files: ReadonlyArray<{ path: string; absolutePath: string; deliveryHint: string }>;
  paths: SeatSkillPaths;
  rehydration: Pick<SeatSkillRehydration, "missing" | "refused">;
  readFile?: (path: string) => string;
}): { skipEntryIds: Set<string>; skipFiles: Set<string>; warnings: string[] } {
  const { paths } = input;
  const notPutBack = [...input.rehydration.missing, ...input.rehydration.refused].map((f) => nodePath.resolve(f));
  const blocked = (target: string) => notPutBack.some((f) => nodePath.relative(target, f) === "" || seatDescendant(target, f));
  const kept = seatSkillsToKeep(input.entries, paths);
  const skipEntryIds = new Set(kept.keep);
  const following = readProjections(paths.projectionsPath).following ?? {};
  const warnings = [...kept.warnings];
  for (const entry of input.entries) {
    if (entry.category !== "skill" || skipEntryIds.has(entry.effectiveId)) continue;
    const target = folderOf(paths.skillsRoot, entry.effectiveId);
    if (!target) {
      skipEntryIds.add(entry.effectiveId);
      warnings.push(`Restore: kept ${entry.effectiveId}: its skill folder can't be resolved in ${paths.skillsRoot}; nothing was written`);
      continue;
    }
    // A missing legacy directory no longer exists for the live path resolver
    // to find. Its recorded spelling still identifies the saved resource;
    // do not replay today's source into a newly encoded canonical directory.
    const recordedIdentityBlocked = notPutBack.some(file => {
      const relative = nodePath.relative(paths.skillsRoot, file);
      if (isOutsideRelative(relative)) return false;
      const parts = relative.split(nodePath.sep);
      return parts.length > 1 && resourceIdFromDirectoryName(parts[0]!) === entry.effectiveId;
    });
    // Reconciliation already decided a following skill's contents, including its absence. An older startup plan
    // must not recreate it, even if today's spec becomes unavailable on a later restore.
    if (following[entry.effectiveId] && !lexists(target)) {
      skipEntryIds.add(entry.effectiveId);
      if (blocked(target)) warnings.push(`Restore: ${entry.effectiveId} not projected again: its following copy is missing and could not be restored`);
      continue;
    }
    if (blocked(target) || recordedIdentityBlocked) {
      skipEntryIds.add(entry.effectiveId);
      warnings.push(`Restore: ${target} not projected again: its recorded source is gone or has changed`);
    }
  }
  const skipFiles = new Set<string>();
  const read = input.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  for (const file of input.files) {
    let hint = file.deliveryHint;
    if (hint === "auto") { try { hint = file.path.endsWith("SKILL.md") || read(file.absolutePath).startsWith("# SKILL") ? "skill_install" : "other"; } catch { hint = "other"; } }
    if (hint !== "skill_install") continue;
    // The adapters' skill_install target: <skills root>/<the source's folder name>/<file name>.
    const target = nodePath.resolve(paths.skillsRoot, nodePath.basename(nodePath.dirname(file.absolutePath)), nodePath.basename(file.path));
    if (lexists(target)) {
      skipFiles.add(file.absolutePath);
      let differs = true;
      try { differs = !fs.readFileSync(target).equals(fs.readFileSync(file.absolutePath)); } catch {}
      if (differs) warnings.push(keptSeatSkillCopyNote(paths, target, file.absolutePath, Object.fromEntries(recordedSeatSkillFiles(paths))));
    } else if (blocked(target)) {
      skipFiles.add(file.absolutePath);
      warnings.push(`Restore: ${target} not installed again: its recorded source is gone or has changed`);
    }
  }
  return { skipEntryIds, skipFiles, warnings };
}

interface ProjectionRecord {
  files: Record<string, { sha256: string; source: string; mode?: number }>;
  /** What OpenRig last wrote as the seat's generated files (the Codex catalog), so an edit there is told apart. */
  generated?: Record<string, string>;
  /** Skills whose resource says `on_restore: follow_source`, by id (their folder under the skills root): the source
   *  folder each was copied from. A restore brings these up to their source, and removes one no longer selected. */
  following?: Record<string, { source: string }>;
  /** Skill folders OpenRig copied whole from a source folder (every file but git's own), by folder: that source folder. A
   *  file the source gains later makes such a copy behind; a single file OpenRig installed isn't listed here. */
  whole?: Record<string, string>;
  /** Skill folders a file was recorded in one at a time since their last complete copy (a single SKILL.md installed there,
   *  or a folder copy that didn't finish), by folder. Such a folder isn't counted as copied whole, even when a launch
   *  manifest lists it; its next complete copy drops it from here. */
  partial?: Record<string, true>;
}

/** The seat's projection record, and why it can't be used when it can't (missing, unreadable, or not a projection record).
 *  Every writer and reader but the comparison (`seatSkillsHeld`) takes such a record as empty, as before. */
const readProjectionRecord = (path: string): { record: ProjectionRecord; problem?: string } => {
  let text: string;
  try { text = fs.readFileSync(path, "utf8"); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { record: { files: {} }, problem: code === "ENOENT" ? `${path} is missing` : `${path} can't be read (${code ?? (error as Error).message})` };
  }
  try {
    const value = JSON.parse(text) as ProjectionRecord;
    return value && typeof value.files === "object" && value.files ? { record: value } : { record: { files: {} }, problem: `${path} isn't a projection record` };
  } catch (error) { return { record: { files: {} }, problem: `${path} can't be parsed (${(error as Error).message})` }; }
};
const readProjections = (path: string): ProjectionRecord => readProjectionRecord(path).record;

/** Persist ownership and following-policy metadata within the seat storage boundary. */
function writeProjections(root: string, record: ProjectionRecord): void {
  writeInsideSeatStorage(root, nodePath.join(root, "skill-projections.json"),
    `${JSON.stringify({ schema: "openrig.seat-skill-projections/v1", files: record.files, ...(record.generated ? { generated: record.generated } : {}),
      ...(record.following && Object.keys(record.following).length > 0 ? { following: record.following } : {}),
      ...(record.whole && Object.keys(record.whole).length > 0 ? { whole: record.whole } : {}),
      ...(record.partial && Object.keys(record.partial).length > 0 ? { partial: record.partial } : {}) }, null, 2)}\n`);
}

/** Record that OpenRig copied the skill folder `folder` whole from `source` (an adapter's folder copy), so a file the source
 *  gains later reads as the copy being behind it. */
export function recordSeatSkillFolderCopied(skillsRoot: string, folder: string, source: string): void {
  const root = seatRootOfSkills(skillsRoot);
  const record = readProjections(nodePath.join(root, "skill-projections.json"));
  const partial = { ...(record.partial ?? {}) };
  delete partial[nodePath.resolve(folder)];
  writeProjections(root, { ...record, whole: { ...(record.whole ?? {}), [nodePath.resolve(folder)]: nodePath.resolve(source) }, partial });
}

/** Record a skill file the Claude adapter wrote (or found already identical) in a seat's storage, so cleanup can tell
 *  it from an edit and a restore can put it back. `skillsRoot` is the binding's `seatSkillsRoot`. */
export function recordSeatSkillWrite(skillsRoot: string, dest: string, source: string, bytes: string | Buffer): void {
  // `<root>/plugin/skills` (Claude) or `<root>/skills` (Codex): the record sits at the seat's root.
  const root = seatRootOfSkills(skillsRoot);
  const record = readProjections(nodePath.join(root, "skill-projections.json"));
  // Mock filesystem adapters may not have a physical destination; older records also lack a mode.
  let mode: number | undefined;
  try { mode = fs.statSync(dest).mode & 0o777; } catch {}
  record.files[nodePath.resolve(dest)] = { sha256: sha256(Buffer.from(bytes)), source: nodePath.resolve(source), ...(mode === undefined ? {} : { mode }) };
  // A file recorded one at a time ends a whole-copy mark on its skill folder: a single SKILL.md installed there now, or a
  // folder copy that didn't finish. A complete folder copy marks the folder again afterwards (recordSeatSkillFolderCopied).
  // The mark is kept as `partial` too, so a launch manifest that lists the folder doesn't count it whole again.
  const relative = nodePath.relative(nodePath.resolve(skillsRoot), nodePath.resolve(dest));
  if (!isOutsideRelative(relative) && relative.includes(nodePath.sep)) {
    const folder = nodePath.resolve(skillsRoot, relative.split(nodePath.sep)[0]!);
    if (record.whole) delete record.whole[folder];
    record.partial = { ...(record.partial ?? {}), [folder]: true };
  }
  writeProjections(root, record);
}

/** OPR.0.7.0.9: the seat's launch additions' locations, beside its skills: `additions/` (the prompt file and plugin
 *  folders) and, for Claude, its generated plugin's `agents/`. The same record, restore and cleanup route covers them. */
export function seatAdditionLocations(paths: Pick<SeatSkillPaths, "root" | "skillsRoot" | "pluginDir">): string[] {
  return [nodePath.join(paths.root, "additions"), ...(paths.skillsRoot === nodePath.join(paths.pluginDir, "skills") ? [nodePath.join(paths.pluginDir, "agents")] : [])];
}

/** Record that a skill copied into a seat's storage follows its source (`on_restore: follow_source`), or no longer does
 *  (`source` undefined). `skillsRoot` is the binding's `seatSkillsRoot`. */
export function recordSeatSkillFollowing(skillsRoot: string, id: string, source: string | undefined): void {
  const root = seatRootOfSkills(skillsRoot);
  const record = readProjections(nodePath.join(root, "skill-projections.json"));
  const following = { ...(record.following ?? {}) };
  if (source === undefined) {
    if (!(id in following)) return;
    delete following[id];
  } else {
    following[id] = { source: nodePath.resolve(source) };
  }
  writeProjections(root, { ...record, following });
}

/**
 * #2426: before a Claude seat that loads the vendored openrig-core itself starts, retire the copies of that plugin's
 * skills its storage still holds from launches before #2433, so the seat loads each skill once. Only OpenRig's own
 * unchanged copies go, with their loadout records, and only when no projection record here also names them (a restore
 * replays those records, so such a copy isn't the loadout's alone). Everything else stays and is named. Never refuses a
 * launch: a failure is named and the seat starts as it is. `namesKept: false` leaves the kept copies unnamed, for a caller
 * whose own reconciliation decides what becomes of them next and names what it keeps.
 */
export function retireSeatCoreSkillCopies(paths: SeatSkillPaths, coreDir: string, opts: { namesKept?: boolean } = {}): string[] {
  let result: ReturnType<typeof retireDirectPluginCopies>;
  try {
    result = retireDirectPluginCopies({ runtime: "claude-code", location: seatSkillLocation(paths), pluginRoot: coreDir,
      otherRecord: projectionRecordOf(paths) });
  } catch (err) {
    return [`Seat skills: openrig-core's copies were left as they are: ${(err as Error).message}`];
  }
  const notes: string[] = [];
  if (result.removed.length > 0) {
    notes.push(`Seat skills: removed ${result.removed.length === 1 ? "OpenRig's copy" : `${result.removed.length} OpenRig copies`} of openrig-core's ${result.removed.join(", ")}, which this seat now loads from the plugin itself`);
  }
  if (opts.namesKept !== false) {
    for (const copy of result.kept) notes.push(`Seat skills: kept ${copy.target}, though openrig-core also supplies ${copy.id}: ${copy.reason}`);
  }
  for (const error of result.errors) notes.push(`Seat skills: openrig-core's copies were left as they are: ${error.message}`);
  return notes;
}

/** #2426: whether the seat's projection record also names a skill folder: a file OpenRig recorded writing under it, or the
 *  skill following its source. Read strictly, unlike readProjections: a record that exists but can't be read names
 *  every folder, since what it holds is unknown. */
function projectionRecordOf(paths: SeatSkillPaths): (id: string, target: string) => string | undefined {
  let record: ProjectionRecord;
  try {
    record = JSON.parse(fs.readFileSync(paths.projectionsPath, "utf8")) as ProjectionRecord;
    if (!record || typeof record.files !== "object" || !record.files) throw new Error("it holds no file record");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return () => undefined;
    const unknown = `${paths.projectionsPath} can't be read (${(err as Error).message}), so OpenRig can't tell whether it also records this copy`;
    return () => unknown;
  }
  const files = Object.keys(record.files).map((file) => nodePath.resolve(file));
  const following = record.following && typeof record.following === "object" ? record.following : {};
  return (id, target) => {
    const folder = nodePath.resolve(target);
    if (Object.hasOwn(following, id)) return `it's also recorded as following its source in ${paths.projectionsPath}`;
    return files.some((file) => file === folder || file.startsWith(folder + nodePath.sep))
      ? `it's also recorded as a projection in ${paths.projectionsPath}` : undefined;
  };
}

/** retireSeatCoreSkillCopies for a node's own storage, when it has one. */
export function retireSeatCoreSkillCopiesForNode(
  db: { prepare(sql: string): { get(...params: unknown[]): unknown } },
  nodeId: string,
  coreDir: string,
): string[] {
  try {
    const paths = seatSkillPathsForNode(db, nodeId);
    return paths && paths.skillsRoot === nodePath.join(paths.pluginDir, "skills") ? retireSeatCoreSkillCopies(paths, coreDir) : [];
  } catch (err) {
    return [`Seat skills: openrig-core's copies were left as they are: ${(err as Error).message}`];
  }
}

/** The incumbent and staged successor share this storage. Report pending cleanup without changing either process's skills. */
export function deferredCoreSkillCopyNoteForNode(
  db: Parameters<typeof seatSkillPathsForNode>[0], nodeId: string, coreDir: string,
): string | undefined {
  const paths = seatSkillPathsForNode(db, nodeId);
  if (!paths || paths.skillsRoot !== nodePath.join(paths.pluginDir, "skills")) return undefined;
  try {
    const copies = findDirectPluginCopies({ runtime: "claude-code", location: seatSkillLocation(paths), pluginRoot: coreDir,
      otherRecord: projectionRecordOf(paths) });
    if (copies.some(copy => copy.disposition === "retire")) {
      return "Seat skills: OpenRig kept its openrig-core skill copies during the staged fork. A launch that stops the previous process before starting Claude can remove the duplicates.";
    }
  } catch (error) {
    return `Seat skills: OpenRig left openrig-core's copies in place during the staged fork because it could not inspect them: ${(error as Error).message}`;
  }
  return undefined;
}

/** Best-effort policy bookkeeping for a no-op skill; never make an unchanged copy fail launch. */
export function recordUnchangedSeatSkillFollowing(skillsRoot: string, id: string, source: string | undefined): void {
  try {
    if (source === undefined) {
      recordSeatSkillFollowing(skillsRoot, id, undefined);
      return;
    }
    const root = seatRootOfSkills(skillsRoot);
    const dir = nodePath.resolve(skillsRoot, id);
    if (!insideSeatStorageFolder(root, dir)) return;
    const files = filesBelow(dir);
    if (!files.includes("SKILL.md")) return;
    const owned = recordedSeatSkillFiles({ root, skillsRoot, pluginDir: nodePath.join(root, "plugin"),
      manifestPath: nodePath.join(root, "skill-loadout.json"), projectionsPath: nodePath.join(root, "skill-projections.json") });
    for (const rel of files) {
      const file = nodePath.join(dir, rel);
      const entry = owned.get(file);
      if (!entry || !insideSeatStorage(root, file) || !matchesRecordedFile(file, entry)) return;
    }
    recordSeatSkillFollowing(skillsRoot, id, source);
  } catch {
    // An unreadable copy or unwritable record must leave the existing skill usable.
  }
}

/** Today's skill selection for a seat, resolved from its spec as it is now. */
export interface SeatSkillSelection {
  /** Every skill id the seat's profile selects today. */
  selected: ReadonlySet<string>;
  /** The selected skills whose resource says `on_restore: follow_source`, with their source folders. */
  following: ReadonlyArray<{ id: string; source: string }>;
  /** OpenRig's own packaged plugin skills in the seat's loadout today (`packagedSeatSkills`): they follow the packaged
   *  source by default, under the loadout's own record. */
  packaged?: ReadonlyArray<PackagedSeatSkill>;
  /** What resolving today's selection said about its skills (a packaged skill it had to leave out, for one). */
  warnings?: ReadonlyArray<string>;
  /** Every agent-spec skill the seat's profile selects today with its source, whatever its restore policy, for
   *  `rig skill loadout --seat <seat> --apply` (discussion #5420). A restore doesn't read it. */
  declared?: ReadonlyArray<{ id: string; source: string }>;
  /** Today's managed skill loadout for the seat (catalog and plugin skills), as a launch resolves it, for the same apply. */
  loadout?: SkillLoadout;
  /** The skill files the seat's startup installs today (a startup file read as a skill), each by the folder it goes to and
   *  its source file, for `seatSkillStates`. A startup file whose content decides whether it's a skill, and that couldn't be
   *  read, is listed with `unread`: `skill` when its name alone makes it one (a SKILL.md), `maybe` when only its content
   *  could. A restore doesn't read it. */
  startupSkills?: ReadonlyArray<{ id: string; source: string; unread?: "skill" | "maybe" }>;
}

/** One of OpenRig's own packaged skills in a seat's loadout today. */
export interface PackagedSeatSkill { id: string; sourceDir: string; sourceRoot: string; revision: string }

/** The loadout's skills that are OpenRig's own packaged copies: those of the vendored openrig-core plugin, unless the
 *  seat's profile selects that skill itself (its own resource then keeps its own restore policy). */
export function packagedSeatSkills(entries: ReadonlyArray<Pick<CatalogSkill, "id" | "sourceDir" | "sourceRoot" | "revision" | "pluginId">>,
  ownIds: ReadonlySet<string>, pluginsDir?: string): PackagedSeatSkill[] {
  return entries
    .filter((entry) => entry.pluginId !== undefined && !ownIds.has(entry.id) && selectedCorePluginDir([entry.sourceRoot], pluginsDir) !== undefined)
    .map((entry) => ({ id: entry.id, sourceDir: entry.sourceDir, sourceRoot: entry.sourceRoot, revision: entry.revision }));
}

const realOrResolved = (path: string): string => { try { return fs.realpathSync(path); } catch { return nodePath.resolve(path); } };

/** The common umasks an install runs under. npm applies the installing shell's umask to every file of a package, so the
 *  same packaged file is 0600 (0700 for a script) under 077 and 0644 (0755) under 022. */
const INSTALL_UMASKS = [0o022, 0o002, 0o027, 0o007, 0o077, 0o000];

/**
 * The modes to try for the recorded files `rig down` removed, whose own modes are gone: today's packaged modes first,
 * then those modes as each common install umask would have left them (one umask for the whole install). A removed file's
 * mode only completes the recorded digest; a match proves the present files are as OpenRig wrote them, bytes and modes,
 * so a seat's own mode change on a present file is still found. Without this, an upgrade installed under another umask
 * than the one before reads as a mode OpenRig didn't write, and the old copy is kept.
 */
function removedModeCandidates(removed: readonly string[], packagedMode: ReadonlyMap<string, number>): Array<Record<string, number>> {
  const today = Object.fromEntries(removed.map((rel) => [rel, packagedMode.get(rel)!]));
  if (removed.length === 0) return [today];
  // The package's own mode, before any umask: the owner's read and execute bits given to group and others (0700 -> 0755).
  const unmasked = (mode: number) => mode | ((mode & 0o500) >> 3) | ((mode & 0o500) >> 6);
  return [today, ...INSTALL_UMASKS.map((mask) => Object.fromEntries(removed.map((rel) => [rel, unmasked(packagedMode.get(rel)!) & ~mask & 0o777])))];
}

/**
 * For a restore, before the saved skills are put back: bring OpenRig's own packaged skills in the seat's loadout up to
 * the packaged source as it is now, so an upgrade's changed copy comes back with today's bytes instead of being named
 * missing. Only a copy the loadout recorded from that same packaged source, that no projection record also names, and
 * that is still as OpenRig wrote it (or was removed by `rig down` for being so) is replaced. Every state saved on the way
 * is one rehydration and the reconciler already read: the old files go first under the old record (as `rig down` leaves
 * them), then the new tree is recorded, then written, so an interrupted write leaves recorded files the rehydration that
 * follows tries to put back. Anything else is kept and named; a source that can't be read leaves the saved copy to the usual
 * rehydration. Returns the warnings to report, one per skill not followed.
 */
function followPackagedSeatSkills(paths: SeatSkillPaths, packaged: ReadonlyArray<PackagedSeatSkill>): string[] {
  const warnings: string[] = [];
  if (packaged.length === 0) return warnings;
  let manifest: Record<string, unknown> & { skills: Array<Record<string, unknown>> };
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
    if (!manifest || !Array.isArray(manifest.skills)) return warnings;
  } catch { return warnings; } // no loadout record: no copy of OpenRig's here to follow
  const otherRecord = projectionRecordOf(paths);
  const refreshed: string[] = [];
  for (const { id, sourceDir, sourceRoot, revision } of packaged) {
    const dir = nodePath.resolve(paths.skillsRoot, id);
    const skill = manifest.skills.find((candidate) => typeof candidate?.target === "string" && nodePath.resolve(candidate.target) === dir);
    const recorded = skill?.files && typeof skill.files === "object" ? skill.files as Record<string, string> : undefined;
    if (!skill || !recorded) continue; // the loadout doesn't record this copy: it isn't OpenRig's to replace
    const kept = (why: string) => warnings.push(`Restore: kept ${dir} as it is: ${why}`);
    if (typeof skill.sourceRoot !== "string" || realOrResolved(skill.sourceRoot) !== realOrResolved(sourceRoot)) {
      kept(`it was recorded from ${String(skill.sourceRoot)}, not OpenRig's packaged source`);
      continue;
    }
    const alsoRecorded = otherRecord(id, dir);
    if (alsoRecorded) { kept(alsoRecorded); continue; }
    // Today's packaged tree, every byte and mode read before anything changes, and checked against its inspection.
    let tree: { digest: string; files: Array<{ rel: string; bytes: Buffer; mode: number }> };
    try {
      const inspected = inspectSkillDirectory(sourceDir);
      if (typeof inspected.files["SKILL.md"] !== "string") throw new Error("no SKILL.md");
      const files = Object.keys(inspected.files).map((rel) => {
        const file = nodePath.join(sourceDir, rel);
        const bytes = fs.readFileSync(file);
        if (sha256(bytes) !== inspected.files[rel]) throw new Error(`${file} changed while it was read`);
        return { rel, bytes, mode: fs.statSync(file).mode & 0o777 };
      });
      tree = { digest: inspected.digest, files };
    } catch (error) {
      warnings.push(`Restore: ${id} follows OpenRig's packaged source, but ${sourceDir} can't be read as a skill (${(error as Error).message}); its saved copy is kept`);
      continue;
    }
    // The copy here must be OpenRig's: every present file recorded, at its recorded bytes, and the saved digest (bytes
    // and modes, the reconciler's rule) rebuilt from the present files' modes and, for what `rig down` removed, today's
    // packaged modes, or those modes as another install umask left them (removedModeCandidates): rig down removes a file
    // only while its source still has its bytes, and an upgrade installed under another umask changes its packaged mode.
    let why: string | undefined;
    if (!insideSeatStorageFolder(paths.root, dir)) why = "it is not inside this seat's storage (a link on the way)";
    else {
      try {
        const present = filesBelow(dir);
        for (const rel of present) {
          const file = nodePath.join(dir, rel);
          if (typeof recorded[rel] !== "string") { why = `${file} is not a file OpenRig wrote`; break; }
          if (!insideSeatStorage(paths.root, file)) { why = `${file} is not inside this seat's storage (a link on the way)`; break; }
          if (sha256(fs.readFileSync(file)) !== recorded[rel]) { why = `${file} was edited`; break; }
        }
        if (!why && present.length > 0) {
          const packagedMode = new Map(tree.files.map((file) => [file.rel, file.mode]));
          const presentModes: Record<string, number> = {};
          const removed: string[] = [];
          for (const rel of Object.keys(recorded)) {
            if (present.includes(rel)) presentModes[rel] = fs.lstatSync(nodePath.join(dir, rel)).mode & 0o777;
            else if (packagedMode.has(rel)) removed.push(rel);
            else { why = `${nodePath.join(dir, rel)} is gone, so OpenRig can't tell this copy is as it wrote it`; break; }
          }
          if (!why && !removedModeCandidates(removed, packagedMode)
            .some((removedModes) => skillTreeDigest(recorded, { ...presentModes, ...removedModes }) === skill.digest)) {
            why = `${dir} has file modes OpenRig didn't write`;
          }
        }
      } catch { why = `${dir} can't be read`; }
    }
    if (why) { kept(why); continue; }
    if (tree.digest === skill.digest) continue; // the saved copy is today's; the usual rehydration puts back what rig down removed
    // 1. The old files go, under the old record: what `rig down` leaves, which rehydration reads as recorded and absent.
    let removed = 0;
    try {
      for (const rel of Object.keys(recorded)) {
        const file = nodePath.join(dir, rel);
        if (!lexists(file)) continue;
        if (!removeInsideSeatStorage(paths.root, file)) throw new Error(`${file} is not inside this seat's storage`);
        removed++;
      }
      removeEmptyFolders(paths.root, dir);
    } catch (error) {
      warnings.push(`Restore: ${id} stopped before OpenRig's packaged copy was recorded (${(error as Error).message}): ${removed} saved file(s) removed; its saved record stands`);
      continue;
    }
    // 2. The new tree is recorded, and saved, before any of it is written.
    const before = { files: skill.files, digest: skill.digest, sourceDir: skill.sourceDir, sourceRoot: skill.sourceRoot, revision: skill.revision };
    Object.assign(skill, { files: Object.fromEntries(tree.files.map(({ rel, bytes }) => [rel, sha256(bytes)])), digest: tree.digest, sourceDir, sourceRoot, revision });
    try {
      writeInsideSeatStorage(paths.root, paths.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    } catch (error) {
      Object.assign(skill, before);
      warnings.push(`Restore: ${id}: OpenRig's packaged copy couldn't be recorded in ${paths.manifestPath} (${(error as Error).message}): ${removed} saved file(s) removed and nothing new written; its saved record stands`);
      continue;
    }
    // 3. The files are written. One that isn't stays recorded and absent, for the rehydration that follows to try.
    let written = 0;
    try {
      for (const { rel, bytes, mode } of tree.files) {
        writeInsideSeatStorage(paths.root, nodePath.join(dir, rel), bytes, mode);
        written++;
      }
      refreshed.push(id);
    } catch (error) {
      warnings.push(`Restore: ${id} stopped part way to OpenRig's packaged source (${(error as Error).message}): ${written} of ${tree.files.length} files written; the new copy is recorded, and rehydration tries the rest from the packaged source and reports any it can't restore`);
    }
  }
  if (refreshed.length > 0) warnings.unshift(`Restore: brought OpenRig's packaged skills up to the current packaged source: ${refreshed.join(", ")}`);
  return warnings;
}

export interface SeatSkillFollow {
  /** Following skills whose copy now has its source's bytes, which differed from the saved copy. */
  refreshed: string[];
  /** Following skills newly selected, copied in. */
  added: string[];
  /** Following skills no longer selected, removed while still as OpenRig wrote them. */
  removed: string[];
  /** Copies kept as they are (an edit, an unprovable copy, a missing source), each named. */
  warnings: string[];
}

/** Every file below `dir` (anything not a folder, links included), relative to it with `/` on every platform, as
 *  inspectSkillDirectory records them; empty when it isn't there. */
function filesBelow(dir: string): string[] {
  const out: string[] = [];
  /** Collect relative file paths without descending through directory symlinks. */
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = nodePath.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(nodePath.relative(dir, full).split(nodePath.sep).join("/"));
    }
  };
  if (lexists(dir)) walk(dir);
  return out.sort();
}

/**
 * Why the seat's copy of a skill in `dir` isn't OpenRig's as it wrote it, judged by OpenRig's record of writing it
 * (`files`: each file's recorded bytes and, when recorded, mode), or undefined when every file present there is recorded
 * and still as recorded. A copy whose source has changed since is still OpenRig's while this holds: the source isn't the
 * judge. The one rule a restore that follows a source, a fresh relaunch's replay and `rig down` use for a skill copy.
 */
function seatSkillCopyNotOurs(paths: Pick<SeatSkillPaths, "root">, dir: string,
  files: Readonly<Record<string, { sha256: string; mode?: number }>>): string | undefined {
  if (!insideSeatStorageFolder(paths.root, dir)) return "it is not inside this seat's storage (a link on the way)";
  for (const file of Object.keys(files).filter((file) => file.startsWith(dir + nodePath.sep))) {
    if (!lexists(file)) continue;
    if (!insideSeatStorage(paths.root, file)) return `${file} is not inside this seat's storage (a link on the way)`;
    try { if (!matchesRecordedFile(file, files[file]!)) return `${file} was edited`; } catch { return `${file} can't be read`; }
  }
  try {
    for (const rel of filesBelow(dir)) if (!files[nodePath.join(dir, rel)]) return `${nodePath.join(dir, rel)} is not a file OpenRig wrote`;
  } catch { return `${dir} can't be read`; }
  return undefined;
}

/** Remove the files OpenRig recorded writing below `dir` (already checked as still as written) and their records in
 *  `record` (the caller's working copy, which it writes back), then the folders left empty, inside the seat's storage
 *  only. The one removal a restore's follow step and an apply both use. */
function clearRecordedSeatSkillFolder(paths: Pick<SeatSkillPaths, "root">, dir: string,
  record: { files: ProjectionRecord["files"]; whole: NonNullable<ProjectionRecord["whole"]>; partial: NonNullable<ProjectionRecord["partial"]> }): void {
  for (const file of Object.keys(record.files).filter((file) => file.startsWith(dir + nodePath.sep))) {
    if (lexists(file)) removeInsideSeatStorage(paths.root, file);
    delete record.files[file];
  }
  delete record.whole[nodePath.resolve(dir)];
  delete record.partial[nodePath.resolve(dir)];
  removeEmptyFolders(paths.root, dir);
}

/**
 * Discussion #5420: remove OpenRig's own copies of skills a seat's spec no longer declares (`rig skill loadout --seat <seat>
 * --apply`), each only while every file there is one OpenRig recorded writing and still as it wrote it, judged again here
 * (`seatSkillCopyNotOurs`); any other copy is kept and named. `ids` are folder names under the seat's skills, from
 * `seatSkillStates`, which leaves out the managed loadout's own copies. Only an explicit apply calls this; a fresh launch
 * keeps these copies. Two existing removals are separate and unchanged: the managed loadout's reconcile removes OpenRig's
 * unchanged copy of a loadout skill no longer selected, and a restore of a skill set to `on_restore: follow_source`
 * (`followSeatSkills`) removes OpenRig's unchanged copy of one no longer selected.
 */
export function removeSeatSkillCopies(paths: SeatSkillPaths, ids: readonly string[]): { removed: string[]; kept: Array<{ id: string; why: string }> } {
  const out: { removed: string[]; kept: Array<{ id: string; why: string }> } = { removed: [], kept: [] };
  if (ids.length === 0) return out;
  const record = readProjections(paths.projectionsPath);
  const working = { files: { ...record.files }, whole: { ...(record.whole ?? {}) }, partial: { ...(record.partial ?? {}) } };
  try {
    for (const id of ids) {
      const dir = nodePath.resolve(paths.skillsRoot, id);
      const why = seatSkillCopyNotOurs(paths, dir, working.files);
      if (why) { out.kept.push({ id, why }); continue; }
      if (!Object.keys(working.files).some((file) => file.startsWith(dir + nodePath.sep))) {
        out.kept.push({ id, why: `${dir} holds no file OpenRig recorded writing` });
        continue;
      }
      clearRecordedSeatSkillFolder(paths, dir, working);
      out.removed.push(id);
    }
  } finally {
    // A partial removal stays recorded, so a later apply can finish it.
    writeProjections(paths.root, { ...record, ...working });
  }
  return out;
}

/** Remove the empty folders below `dir`, and `dir` itself if it ends up empty, inside the seat's storage only. */
function removeEmptyFolders(root: string, dir: string): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) if (entry.isDirectory()) removeEmptyFolders(root, nodePath.join(dir, entry.name));
  try { if (fs.readdirSync(dir).length === 0 && insideSeatStorageFolder(root, dir)) fs.rmdirSync(dir); } catch {}
}

/** A seat skill's folder under `skillsRoot`, or null when its name can't be resolved there (see resourceDirectoryPath). */
function folderOf(skillsRoot: string, id: string): string | null {
  try { return nodePath.resolve(resourceDirectoryPath(skillsRoot, id)); }
  catch { return null; }
}

/** Why a seat skill's folder name can't be resolved under `skillsRoot` (resourceDirectoryPath's own reason), or undefined. */
function folderProblem(skillsRoot: string, id: string): string | undefined {
  try { resourceDirectoryPath(skillsRoot, id); return undefined; } catch (error) { return (error as Error).message; }
}

/** Transfer overlapping loadout ownership before following can replace or remove those files.
 * Persist the complete projection record first, so an interrupted transfer never loses ownership. */
function adoptFollowingLoadoutFiles(paths: SeatSkillPaths, ids: string[], record: ProjectionRecord): ProjectionRecord {
  let manifest: Record<string, unknown> & { skills: Array<Record<string, unknown>> };
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8"));
    if (!manifest || !Array.isArray(manifest.skills)) return record;
  } catch { return record; }
  // A skill whose folder can't be resolved gets no ownership transfer here; following reports it per skill.
  const targets = new Set(ids.flatMap((id) => { const folder = folderOf(paths.skillsRoot, id); return folder ? [folder] : []; }));
  const adopted = manifest.skills.filter((skill) => typeof skill?.target === "string" && targets.has(nodePath.resolve(skill.target)));
  if (adopted.length === 0) return record;
  const roots = adopted.map((skill) => nodePath.resolve(skill.target as string) + nodePath.sep);
  const files = { ...record.files };
  for (const [file, entry] of recordedSeatSkillFiles(paths)) {
    if (roots.some((root) => file.startsWith(root))) files[file] = entry;
  }
  const transferred = { ...record, files };
  writeProjections(paths.root, transferred);
  writeInsideSeatStorage(paths.root, paths.manifestPath,
    `${JSON.stringify({ ...manifest, skills: manifest.skills.filter((skill) => !adopted.includes(skill)) }, null, 2)}\n`);
  return transferred;
}

/**
 * For a restore that keeps a seat's conversation, before its saved skills are put back: bring each following skill
 * (`on_restore: follow_source`) up to today's selection. A selected one is copied from its source as it is now; one newly
 * selected is copied in; one recorded as following and no longer selected is removed. Each only while the seat's copy
 * is still what OpenRig wrote (or was removed by `rig down` for being so): an edited, unrecorded or linked copy is kept
 * and named. A source that can't be read leaves the saved copy to the usual rehydration. A skill still selected but no
 * longer following just stops following; its copy stays. Skills that keep their saved copy are not touched here.
 *
 * `declaredOnly` (`rig skill loadout --seat <seat> --apply`, discussion #5420): `today.following` is every skill the spec
 * declares today; each is brought up to its source by the same rule, but none is recorded as following its source (its
 * restore policy stays as its resource says), and nothing no longer listed is removed.
 */
export function followSeatSkills(paths: SeatSkillPaths, today: SeatSkillSelection, opts: { declaredOnly?: boolean } = {}): SeatSkillFollow {
  const step = opts.declaredOnly ? "Apply" : "Restore";
  const follows = opts.declaredOnly ? "it is declared today" : "it follows its source (on_restore: follow_source)";
  const out: SeatSkillFollow = { refreshed: [], added: [], removed: [], warnings: [] };
  out.warnings.push(...(today.warnings ?? []).map((warning) => `Restore: ${warning}`));
  try { out.warnings.push(...followPackagedSeatSkills(paths, today.packaged ?? [])); }
  catch (error) { out.warnings.push(`Restore: following OpenRig's packaged skills stopped: ${(error as Error).message}`); }
  let record = readProjections(paths.projectionsPath);
  if (today.following.length === 0 && Object.keys(record.following ?? {}).length === 0) return out; // nothing follows
  record = adoptFollowingLoadoutFiles(paths, [...Object.keys(record.following ?? {}), ...today.following.map(({ id }) => id)], record);
  const files = { ...record.files };
  const following = { ...(record.following ?? {}) };
  const whole = { ...(record.whole ?? {}) };
  const partial = { ...(record.partial ?? {}) };
  const recordedBelow = (dir: string) => Object.keys(files).filter((file) => file.startsWith(dir + nodePath.sep));
  /** Why the copy cannot be replaced, or undefined when every present file is unchanged and owned. */
  const notOurs = (dir: string): string | undefined => seatSkillCopyNotOurs(paths, dir, files);
  const kept = (dir: string, why: string) =>
    out.warnings.push(`${step}: kept ${dir}: ${why}; ${follows}, but an edit is never overwritten`);
  /** Remove the already-verified files below `dir` and their ownership records. */
  const clear = (dir: string) => clearRecordedSeatSkillFolder(paths, dir, { files, whole, partial });

  try {
    for (const { id, source } of today.following) {
      const sourceDir = nodePath.resolve(source);
      const dir = folderOf(paths.skillsRoot, id);
      if (!dir) {
        // The target can't be resolved (a regular file in its place, or two spellings of its name): keep the copy and
        // the following record, and leave the other skills to follow.
        out.warnings.push(`${step}: kept ${id}: its skill folder can't be resolved in ${paths.skillsRoot}; ${follows}, but nothing was written`);
        if (!opts.declaredOnly) following[id] = { source: sourceDir };
        continue;
      }
      let tree: Array<{ rel: string; bytes: Buffer; mode: number }>;
      try {
        const sourceFiles = filesBelow(sourceDir).filter(rel => !isGitMetadataPath(rel));
        if (!sourceFiles.includes("SKILL.md")) throw new Error("no SKILL.md");
        tree = sourceFiles.map((rel) => {
          const file = nodePath.join(sourceDir, rel);
          return { rel, bytes: fs.readFileSync(file), mode: fs.statSync(file).mode & 0o777 };
        });
      } catch {
        let singleFile = false;
        try { singleFile = fs.statSync(sourceDir).isFile(); } catch { /* not there, or unreadable */ }
        out.warnings.push(`${step}: ${id} ${opts.declaredOnly ? "is declared today" : "follows its source"}, but ${singleFile
          ? `its source ${sourceDir} is a single file, and this step brings up only skill folders` : `${sourceDir} can't be read as a skill`}; its saved copy is kept`);
        if (!opts.declaredOnly) following[id] = { source: sourceDir };
        continue;
      }
      const why = notOurs(dir);
      if (why) { kept(dir, why); continue; }
      const before = recordedBelow(dir);
      if (!opts.declaredOnly) following[id] = { source: sourceDir };
      const same = before.length === tree.length
        && tree.every(({ rel, bytes, mode }) => {
          const file = nodePath.join(dir, rel);
          return files[file]?.sha256 === sha256(bytes)
            && files[file]?.source === nodePath.join(sourceDir, rel)
            && (files[file]?.mode === undefined || files[file]?.mode === mode)
            // A restore's rehydration puts back what rig down removed; an apply has none, so it writes a missing file.
            && (lexists(file) ? (fs.statSync(file).mode & 0o777) === mode : !opts.declaredOnly);
        });
      if (same) { whole[nodePath.resolve(dir)] = sourceDir; delete partial[nodePath.resolve(dir)]; continue; } // the saved copy is today's
      clear(dir);
      for (const { rel, bytes, mode } of tree) {
        const file = nodePath.join(dir, rel);
        writeInsideSeatStorage(paths.root, file, bytes, mode);
        files[file] = { sha256: sha256(bytes), source: nodePath.join(sourceDir, rel), mode };
      }
      whole[nodePath.resolve(dir)] = sourceDir;
      delete partial[nodePath.resolve(dir)];
      (before.length > 0 ? out.refreshed : out.added).push(id);
    }

    const followingToday = new Set(today.following.map((skill) => skill.id));
    // An apply of the declared skills removes nothing here: a skill no longer declared is noLongerDeclaredRemoval's
    // (seat-skill-apply.ts), and a fresh launch keeps its copy.
    for (const id of opts.declaredOnly ? [] : Object.keys(following).sort()) {
      if (followingToday.has(id)) continue;
      if (today.selected.has(id)) { delete following[id]; continue; } // selected, now keeping its saved copy
      const dir = folderOf(paths.skillsRoot, id);
      if (!dir) { out.warnings.push(`Restore: kept ${id}: its skill folder can't be resolved in ${paths.skillsRoot}, and it is no longer selected`); continue; }
      const why = notOurs(dir);
      if (why) { kept(dir, `${why}, and it is no longer selected`); continue; }
      // Keep the following policy after removal: an older saved startup plan must not replay this skill later.
      const hadCopy = recordedBelow(dir).length > 0 || lexists(dir);
      clear(dir);
      if (hadCopy) out.removed.push(id);
    }

  } finally {
    // A partial refresh must remain owned so a later restore can finish it.
    try { writeProjections(paths.root, { ...record, files, following, whole, partial }); }
    catch (error) { out.warnings.push(`Restore: could not record skill ownership in ${paths.root}: ${(error as Error).message}`); }
  }
  return out;
}

/** Whether any of this seat's skills is recorded as following its source. */
export function hasFollowingSeatSkills(paths: SeatSkillPaths): boolean {
  return Object.keys(readProjections(paths.projectionsPath).following ?? {}).length > 0;
}

/** Every file OpenRig recorded writing into this seat's skills or launch additions: its recorded hash and source. */
function recordedSeatSkillFiles(paths: Pick<SeatSkillPaths, "root" | "skillsRoot" | "pluginDir" | "manifestPath" | "projectionsPath">): Map<string, { sha256: string; source: string; mode?: number }> {
  const out = new Map<string, { sha256: string; source: string; mode?: number }>();
  const roots = [paths.skillsRoot, ...seatAdditionLocations(paths)];
  const inside = (file: string) => roots.some((root) => seatDescendant(root, file));
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8")) as { skills?: unknown };
    for (const skill of Array.isArray(manifest.skills) ? manifest.skills as Array<Record<string, unknown>> : []) {
      if (typeof skill["target"] !== "string" || typeof skill["sourceDir"] !== "string" || !skill["files"] || typeof skill["files"] !== "object") continue;
      const target = nodePath.resolve(skill["target"]);
      for (const [relative, digest] of Object.entries(skill["files"] as Record<string, unknown>)) {
        const file = nodePath.resolve(target, relative);
        if (typeof digest === "string" && inside(file)) out.set(file, { sha256: digest, source: nodePath.resolve(skill["sourceDir"], relative) });
      }
    }
  } catch {}
  for (const [file, entry] of Object.entries(readProjections(paths.projectionsPath).files)) {
    if (entry && typeof entry.sha256 === "string" && typeof entry.source === "string" && inside(nodePath.resolve(file))) out.set(nodePath.resolve(file), entry);
  }
  return out;
}

/** The seat's skill folders (by name under its skills root) holding a copy OpenRig wrote that is still as it wrote it
 *  while its source has moved on (a file OpenRig copied now reads otherwise there, or, in a folder it copied whole, became
 *  runnable or not, or the source has a file OpenRig didn't copy): saved copies a restore keeps (on_restore keep_saved), which
 *  `rig skill loadout --seat <seat> --apply` can bring up to today's. An edited or unrecorded copy isn't listed. Reads only,
 *  each folder once. */
export function seatSkillsBehindSource(paths: SeatSkillPaths): string[] {
  const recorded = recordedSeatSkillFiles(paths);
  const files = Object.fromEntries(recorded);
  const folders = new Map<string, Array<{ file: string; rel: string; entry: { sha256: string; source: string; mode?: number } }>>();
  for (const [file, entry] of recorded) {
    const parts = seatSkillFileParts(paths.skillsRoot, file);
    if (!parts) continue;
    folders.set(parts.folder, [...(folders.get(parts.folder) ?? []), { file, rel: parts.rel, entry }]);
  }
  const copiedWhole = wholeSkillFolders(paths);
  const behind: string[] = [];
  for (const [folder, held] of folders) {
    try {
      const asWritten = held.filter(({ file, entry }) => lexists(file) && matchesRecordedFile(file, entry));
      if (asWritten.length === 0) continue;
      const whole = copiedWhole.get(nodePath.resolve(paths.skillsRoot, folder));
      const moved = asWritten.some(({ entry }) => !sourceHasRecordedBytes(entry) || (whole !== undefined && sourceRunBitsChanged(entry)))
        || sourceGainedFile(whole, held);
      // The ownership check reads the whole copy, so it runs once per folder, and only for one whose source moved.
      if (moved && !seatSkillCopyNotOurs(paths, nodePath.join(paths.skillsRoot, folder), files)) behind.push(folder);
    } catch { /* unreadable: not listed */ }
  }
  return behind.sort();
}

/** A file below a seat's skills root as its skill folder and its path inside that folder, `/`-separated on every platform as
 *  `filesBelow` reads a source, so the two compare; null when it isn't inside a folder there. `path` is this platform's own
 *  unless a caller passes another (a test, Windows path rules). */
export function seatSkillFileParts(skillsRoot: string, file: string,
  path: Pick<typeof nodePath, "relative" | "isAbsolute" | "sep"> = nodePath): { folder: string; rel: string } | null {
  const relative = path.relative(skillsRoot, file);
  if (isOutsideRelative(relative, path) || !relative.includes(path.sep)) return null;
  const [folder, ...rest] = relative.split(path.sep);
  return { folder: folder!, rel: rest.join("/") };
}

/** Skill folders OpenRig copied whole, with the source folder each came from: those its record marks (an adapter's folder
 *  copy, a restore's follow step, an apply) and those its launch manifest lists. A single file installed as a skill isn't
 *  among them, nor is a folder recorded before copies were marked. */
function wholeSkillFolders(paths: Pick<SeatSkillPaths, "manifestPath" | "projectionsPath">): Map<string, string> {
  const record = readProjections(paths.projectionsPath);
  const out = new Map<string, string>(Object.entries(record.whole ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([folder, source]) => [nodePath.resolve(folder), nodePath.resolve(source)]));
  // A folder a file was recorded in one at a time since its last complete copy isn't whole, whatever the manifest lists.
  const partial = new Set(Object.keys(record.partial ?? {}).map((folder) => nodePath.resolve(folder)));
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8")) as { skills?: unknown };
    for (const skill of Array.isArray(manifest.skills) ? manifest.skills as Array<Record<string, unknown>> : []) {
      if (typeof skill["target"] !== "string" || typeof skill["sourceDir"] !== "string") continue;
      const folder = nodePath.resolve(skill["target"]);
      if (!partial.has(folder)) out.set(folder, nodePath.resolve(skill["sourceDir"]));
    }
  } catch { /* no manifest */ }
  return out;
}

/** Whether a skill folder OpenRig copied whole from `source` misses a file the source has now (git's own aside). */
function sourceGainedFile(source: string | undefined, held: ReadonlyArray<{ rel: string }>): boolean {
  if (!source) return false;
  const copied = new Set(held.map(({ rel }) => rel));
  return filesBelow(source).some((rel) => !isGitMetadataPath(rel) && !copied.has(rel));
}

/** What the seat holds of `folders` (skill folders behind their source): a digest of OpenRig's recorded copies in them, bytes
 *  and recorded modes, which changes when the seat takes today's copy of one. Keys the notice's skills line (seat-freshness). */
export function seatSkillsHeldDigest(paths: SeatSkillPaths, folders: readonly string[]): string {
  const wanted = new Set(folders);
  const held = [...recordedSeatSkillFiles(paths)].flatMap(([file, entry]) => {
    const relative = nodePath.relative(paths.skillsRoot, file);
    return !isOutsideRelative(relative) && wanted.has(relative.split(nodePath.sep)[0]!)
      ? [`${relative}\0${entry.sha256}\0${entry.mode ?? ""}`] : [];
  });
  return sha256(Buffer.from(held.sort().join("\n")));
}

/** What the seat's storage holds for one skill folder, by OpenRig's record of writing it, never by a file being there. */
export type SeatSkillHeld =
  | { state: "absent" | "current" | "behind_source" }
  | { state: "edited" | "not_openrigs" | "unreadable" | "unknown"; detail: string };

/** Why OpenRig's records of writing a seat's skills can't all be used: its projection record (every file outside the managed
 *  loadout) missing or unreadable, or its loadout record there but unreadable. A seat with no loadout record has none to lose. */
function seatSkillRecordProblems(paths: Pick<SeatSkillPaths, "manifestPath" | "projectionsPath">): string[] {
  const problems = [readProjectionRecord(paths.projectionsPath).problem];
  const stored = readStoredSeatSelection(paths);
  if (stored.state === "unreadable") problems.push(stored.error);
  return problems.filter((problem): problem is string => problem !== undefined);
}

/**
 * A reader of what the seat's storage holds for a skill folder: nothing (`absent`); OpenRig's copy, still as it wrote it, of a
 * source that hasn't changed (`current`) or has changed since (`behind_source`, as `seatSkillsBehindSource` finds it); or a
 * copy that isn't as OpenRig wrote it (`edited`; `not_openrigs`, never recorded as OpenRig's or reached through a link;
 * `unreadable`), with why (`seatSkillCopyNotOurs`, the rule a restore, a relaunch and `rig down` use). When a record that
 * could list the copy's files can't be used (`seatSkillRecordProblems`), a copy no usable record lists is `unknown`, never
 * not OpenRig's: what the managed loadout's own record shows is kept. Reads only.
 */
export function seatSkillsHeld(paths: SeatSkillPaths): (folder: string) => SeatSkillHeld {
  const files = Object.fromEntries(recordedSeatSkillFiles(paths));
  const behind = new Set(seatSkillsBehindSource(paths).map((name) => nodePath.resolve(paths.skillsRoot, name)));
  const problems = seatSkillRecordProblems(paths);
  const unknown = (dir: string): SeatSkillHeld => ({ state: "unknown",
    detail: `whether ${dir} is OpenRig's copy can't be told: a record of the files OpenRig wrote there can't be used (${problems.join("; ")})` });
  return (folder) => {
    const dir = nodePath.resolve(folder);
    if (!lexists(dir)) return { state: "absent" };
    const why = seatSkillCopyNotOurs(paths, dir, files);
    if (why) {
      if (problems.length > 0 && why.endsWith(" is not a file OpenRig wrote")) return unknown(dir);
      return { state: why.endsWith(" was edited") ? "edited" : why.endsWith(" can't be read") ? "unreadable" : "not_openrigs", detail: why };
    }
    if (!Object.keys(files).some((file) => file.startsWith(dir + nodePath.sep))) {
      return problems.length > 0 ? unknown(dir) : { state: "not_openrigs", detail: `${dir} holds no file OpenRig recorded writing` };
    }
    return { state: behind.has(dir) ? "behind_source" : "current" };
  };
}

/** A seat's stored selection, as its loadout record (skill-loadout.json) holds it: the seat's own topology owners and the
 *  skills they select, each app's owner apart (`app:<id>`, reconciled from the app, never folded into the seat's own), the
 *  project selection, and the recorded skills. `none` when the seat has no record; `unreadable`, with why, when it exists but
 *  can't be read, parsed or taken as a selection. An apply's reconcile and the comparison both read it here. */
export type StoredSeatSelection =
  | { state: "none" }
  | { state: "unreadable"; error: string }
  | { state: "read"; selections: Record<string, string[]>; owners: string[]; appOwners: string[]; selected: string[]; project: string[];
    skills: Array<Record<string, unknown>> };

export function readStoredSeatSelection(paths: Pick<SeatSkillPaths, "manifestPath">): StoredSeatSelection {
  let raw: string;
  try { raw = fs.readFileSync(paths.manifestPath, "utf8"); } catch (err) {
    // No record at all: the seat has no stored selection, which is its own outcome. Any other read failure is not.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? { state: "none" } : { state: "unreadable", error: `${paths.manifestPath}: ${(err as Error).message}` };
  }
  let manifest: { topologySelections?: unknown; projectSelection?: unknown; skills?: unknown };
  try {
    manifest = JSON.parse(raw);
    const ids = (value: unknown) => Array.isArray(value) && value.every((id) => typeof id === "string");
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
      || (manifest.topologySelections !== undefined && (!manifest.topologySelections || typeof manifest.topologySelections !== "object"
        || Array.isArray(manifest.topologySelections) || !Object.values(manifest.topologySelections).every(ids)))
      || (manifest.projectSelection !== undefined && !ids(manifest.projectSelection))
      || (manifest.skills !== undefined && !Array.isArray(manifest.skills))) throw new Error("not a selection record");
  } catch (err) {
    return { state: "unreadable", error: `${paths.manifestPath}: ${(err as Error).message}` };
  }
  const selections = (manifest.topologySelections ?? {}) as Record<string, string[]>;
  const owners = Object.keys(selections).filter((owner) => !appOfOwner(owner));
  return { state: "read", selections, owners, appOwners: Object.keys(selections).filter((owner) => !!appOfOwner(owner)),
    selected: [...new Set(owners.flatMap((owner) => selections[owner]!))], project: (manifest.projectSelection ?? []) as string[],
    skills: (manifest.skills ?? []) as Array<Record<string, unknown>> };
}

/** One of a seat's skills, its states kept apart (discussion #5420): what today's spec declares, whether that resolves to a
 *  source, and what the seat's storage holds (`projected`). What the running agent loaded isn't here: no file says so. */
export interface SeatSkillStateRow {
  id: string;
  /** The skill's folder in the seat's storage, where it is or would go; null when its name can't be a folder there. */
  folder: string | null;
  declared: "declared" | "not_declared" | "unknown";
  /** What declares it today: its agent spec's skills, its managed loadout (catalog and plugin skills), or a startup file. */
  declaredBy?: "agent_spec" | "loadout" | "startup_file";
  resolved: "resolved" | "unresolved" | "not_declared" | "unknown";
  source?: string;
  projected: SeatSkillHeld["state"];
  /** Why, for a state that needs saying. */
  notes: string[];
}

export interface SeatSkillStates {
  /** Whether today's spec could be read. When it couldn't, every declared and resolved state is unknown. */
  spec: { read: true } | { read: false; reason: string };
  skills: SeatSkillStateRow[];
  /** Discussion #5420, ask 1: declared today, and nothing of it is in the seat's storage. */
  declaredNotProjected: string[];
  /** Skill folders today's spec no longer declares, outside the seat's managed loadout (whose own reconcile removes an
   *  unchanged copy an apply no longer selects, as it always has): OpenRig's own copies, still as it wrote them, which an
   *  apply removes (`noLongerDeclaredRemoval`, seat-skill-apply.ts), and the copies it keeps, each with why. Empty when
   *  the spec couldn't be read. */
  noLongerDeclared: { openrigs: string[]; kept: Array<{ id: string; why: string }> };
  /** Whether OpenRig's projection record (skill-projections.json: every file it wrote here outside the managed loadout, whose
   *  own record is skill-loadout.json) could be read. When it couldn't, a copy no usable record lists reads projected unknown. */
  projections: { read: true } | { read: false; reason: string };
  /** The seat's stored selection (`readStoredSeatSelection`: the skills its own topology and project selections name, an
   *  app's apart) compared with today's declarations: `notDeclared`, each skill it selects that today's spec doesn't declare,
   *  with a folder in the storage or not (empty when the spec couldn't be read). `none` when the seat has no loadout record and
   *  `unreadable` when it can't be read: neither is an empty selection. */
  storedSelection: { state: "read"; selected: string[]; notDeclared: string[] } | { state: "none" | "unreadable"; reason: string };
}

/**
 * Discussion #5420: each of a seat's skills in its own states: declared by today's spec (`today`, the seat resolution a launch
 * and a restore use, `seatSkillSelection`), resolved to a source, and projected into the seat's storage as OpenRig's record
 * judges it. A skill only in the storage is listed as not declared, unless today's spec may still declare it although its
 * resolution couldn't say so (an automatic startup file that couldn't be read, or a spelling of a declared skill whose folder
 * name can't be resolved): that one is declared unknown, and never no longer declared. With `unavailable` (the spec couldn't
 * be read), only what the storage holds is listed, as declared unknown. The seat's stored selection is compared too: a skill
 * it still selects that today's spec doesn't declare is listed, with no folder in the storage as well. Reads only.
 */
export function seatSkillStates(paths: SeatSkillPaths, today: SeatSkillSelection | { unavailable: string }): SeatSkillStates {
  const held = seatSkillsHeld(paths);
  const projectionProblem = readProjectionRecord(paths.projectionsPath).problem;
  const stored = readStoredSeatSelection(paths);
  // The seat's own stored selection, and the folders an app's owner alone selects (an app's skills follow the app, not the spec).
  const storedOwn = stored.state === "read" ? [...new Set([...stored.selected, ...stored.project])].sort() : [];
  const appFolders = new Map<string, string>();
  if (stored.state === "read") {
    for (const owner of stored.appOwners) {
      for (const id of stored.selections[owner]!) {
        const folder = storedOwn.includes(id) ? null : folderOf(paths.skillsRoot, id);
        if (folder) appFolders.set(folder, owner);
      }
    }
  }
  const rows = new Map<string, SeatSkillStateRow>();
  const keyOf = (row: Pick<SeatSkillStateRow, "id" | "folder">) => row.folder ?? `\0${row.id}`;
  const heldBy = (folder: string | null): Pick<SeatSkillStateRow, "projected" | "notes"> => {
    if (!folder) return { projected: "unreadable", notes: [`its name can't be a folder in ${paths.skillsRoot}`] };
    const h = held(folder);
    return { projected: h.state, notes: "detail" in h ? [h.detail] : [] };
  };
  const unavailable = "unavailable" in today ? today.unavailable : undefined;
  // Folders today's spec may still declare although its resolution couldn't name them, each with why. Never read as no
  // longer declared: a read that failed isn't a deselection.
  const doubtful = new Map<string, string>();
  // Declared skills whose folder name can't be resolved (two spellings of it, say), by id, with why.
  const unresolvedNames = new Map<string, string>();
  if (!("unavailable" in today)) {
    const declare = (id: string, by: NonNullable<SeatSkillStateRow["declaredBy"]>, folder: string | null, source: string, unresolved?: string) => {
      const key = keyOf({ id, folder });
      if (rows.has(key)) return;
      const h = heldBy(folder);
      rows.set(key, { id, folder, declared: "declared", declaredBy: by, resolved: unresolved ? "unresolved" : "resolved", source,
        projected: h.projected, notes: [...(unresolved ? [unresolved] : []), ...h.notes] });
    };
    const unreadableSkill = (source: string): string | undefined => {
      try {
        if (fs.statSync(source).isFile()) return undefined;
        return lexists(nodePath.join(source, "SKILL.md")) ? undefined : `its source ${source} has no SKILL.md`;
      } catch (error) { return `its source ${source} can't be read (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`; }
    };
    for (const { id, source } of today.declared ?? []) declare(id, "agent_spec", folderOf(paths.skillsRoot, id), source, unreadableSkill(source));
    for (const entry of today.loadout?.entries ?? []) declare(entry.id, "loadout", folderOf(paths.skillsRoot, entry.id), entry.sourceDir);
    for (const skip of today.loadout?.skipped ?? []) {
      if (skip.selectedBy.length > 0) declare(skip.id, "loadout", folderOf(paths.skillsRoot, skip.id), skip.sourceDir, skip.message);
    }
    for (const { id, source, unread } of today.startupSkills ?? []) {
      const folder = nodePath.resolve(paths.skillsRoot, id);
      if (unread === "maybe") {
        doubtful.set(folder, `its startup file ${source} can't be read, so OpenRig can't tell whether it installs this skill; an apply keeps this copy`);
        continue;
      }
      declare(id, "startup_file", folder, source, unread || !lexists(source) ? `its source ${source} can't be read` : undefined);
    }
    for (const row of rows.values()) {
      const why = row.folder === null ? folderProblem(paths.skillsRoot, row.id) : undefined;
      if (why) { unresolvedNames.set(row.id, why); row.notes.push(why); }
    }
  }
  // Every other folder in the seat's skills, except the router OpenRig generates there.
  let names: string[] = [];
  try { names = fs.readdirSync(paths.skillsRoot, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name).sort(); }
  catch { /* no skills folder: nothing held */ }
  const routerWritten = names.includes(SEAT_SKILL_ROUTER_ID) && resolveSeatSkillRouter(paths).written;
  const loadoutOwned = loadoutOwnedFolders(paths);
  const noLongerDeclared: SeatSkillStates["noLongerDeclared"] = { openrigs: [], kept: [] };
  for (const name of names) {
    const folder = nodePath.resolve(paths.skillsRoot, name);
    if (rows.has(folder) || (name === SEAT_SKILL_ROUTER_ID && routerWritten)) continue;
    const h = heldBy(folder);
    const owned = loadoutOwned.has(folder);
    const spelled = resourceIdFromDirectoryName(name);
    const doubt = doubtful.get(folder) ?? (unresolvedNames.has(spelled)
      ? `its name is a spelling of ${spelled}, which today's spec declares but whose folder can't be resolved (${unresolvedNames.get(spelled)}); an apply keeps this copy` : undefined);
    const unknown = unavailable !== undefined || doubt !== undefined;
    const app = appFolders.get(folder);
    rows.set(folder, { id: name, folder, declared: unknown ? "unknown" : "not_declared", resolved: unknown ? "unknown" : "not_declared",
      projected: h.projected, notes: [...h.notes, ...(doubt ? [doubt] : []),
        ...(owned && !unavailable ? [app ? `an app's skill (${app} in the seat's stored selection); an apply keeps it`
          : "the seat's managed loadout holds this copy; an apply's loadout step removes it while it's unchanged, as before"] : [])] });
    if (unknown || owned) continue;
    if (h.projected === "current" || h.projected === "behind_source") noLongerDeclared.openrigs.push(name);
    else noLongerDeclared.kept.push({ id: name, why: h.notes[0] ?? h.projected });
  }
  // The seat's stored selection against today's declarations: a skill it still selects that today's spec doesn't declare is
  // listed, and one with no folder left gets its own row, so it's never missed for having nothing on disk.
  const notDeclared: string[] = [];
  if (stored.state === "read" && unavailable === undefined) {
    for (const id of storedOwn) {
      const folder = folderOf(paths.skillsRoot, id);
      const row = rows.get(keyOf({ id, folder }));
      if (row && row.declared !== "not_declared") continue;
      notDeclared.push(id);
      const note = "the seat's stored selection (skill-loadout.json) still selects it; today's spec doesn't declare it";
      if (row) row.notes.push(note);
      else { const h = heldBy(folder); rows.set(keyOf({ id, folder }), { id, folder, declared: "not_declared", resolved: "not_declared", projected: h.projected, notes: [...h.notes, note] }); }
    }
  }
  // A copy the managed loadout's own record vouches for keeps that evidence when the projection record can't be read; say so.
  if (projectionProblem) {
    for (const row of rows.values()) {
      if (row.folder && loadoutOwned.has(row.folder) && (row.projected === "current" || row.projected === "behind_source" || row.projected === "edited")) {
        row.notes.push(`this reads from the managed loadout's own record (skill-loadout.json); the projection record can't be used (${projectionProblem})`);
      }
    }
  }
  const skills = [...rows.values()];
  return {
    spec: unavailable ? { read: false, reason: unavailable } : { read: true },
    skills,
    declaredNotProjected: skills.filter((row) => row.declared === "declared" && row.projected === "absent").map((row) => row.id),
    noLongerDeclared,
    projections: projectionProblem ? { read: false, reason: projectionProblem } : { read: true },
    storedSelection: stored.state === "read" ? { state: "read", selected: storedOwn, notDeclared }
      : stored.state === "none" ? { state: "none", reason: `${paths.manifestPath} is missing` } : { state: "unreadable", reason: stored.error },
  };
}

/** The skill folders the seat's managed loadout record owns (its `skill-loadout.json` targets). */
function loadoutOwnedFolders(paths: Pick<SeatSkillPaths, "manifestPath">): Set<string> {
  try {
    const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, "utf8")) as { skills?: unknown };
    return new Set((Array.isArray(manifest.skills) ? manifest.skills as Array<Record<string, unknown>> : [])
      .flatMap((skill) => typeof skill["target"] === "string" ? [nodePath.resolve(skill["target"])] : []));
  } catch { return new Set(); }
}

/** Whether OpenRig has a record of writing this seat's skills (so a restore can rebuild its storage). */
export function hasSeatSkillRecords(paths: SeatSkillPaths): boolean {
  return fs.existsSync(paths.manifestPath) || fs.existsSync(paths.projectionsPath);
}

export interface SeatSkillCleanup {
  /** Files OpenRig wrote and that were still exactly as written: removed. */
  removed: string[];
  /** Files edited since OpenRig wrote them, or never recorded as OpenRig's (generated ones included): kept. */
  kept: string[];
  /** Files OpenRig wrote, still exactly as written, whose source has changed since (or can't be read): kept as the saved
   *  copy a restore puts back, since the source can no longer rebuild it. OpenRig's, not someone's edit. */
  keptSaved: string[];
  /** Recorded files no longer inside the seat's storage (a link on the way): left alone. */
  refused: string[];
}

/**
 * Remove what OpenRig wrote into a seat's skills once the seat's consumers have stopped. A recorded file goes only
 * while its bytes and recorded mode still match and its source still has those bytes, so a later restore can rebuild it.
 * The generated plugin's manifest goes too, so nothing points at the storage. Edited and unrecorded files are kept
 * and reported (`kept`). A recorded file still as written whose source moved on or can't be read is kept too, and
 * reported apart as OpenRig's saved copy (`keptSaved`): it is the only copy of the saved bytes, and a restore can't put it
 * back from the source. The records themselves stay, unless `dropRecords` (the rig is
 * deleted), so a later restore can rebuild the seat's skills from their sources.
 */
export function cleanSeatSkills(paths: SeatSkillPaths, opts: { dropRecords?: boolean } = {}): SeatSkillCleanup {
  const out: SeatSkillCleanup = { removed: [], kept: [], keptSaved: [], refused: [] };
  if (!lexists(paths.root)) return out;
  // Every file this cleanup removes; only the folders on their paths may be removed afterwards.
  const removedFiles: string[] = [];
  for (const [file, entry] of recordedSeatSkillFiles(paths)) {
    if (!lexists(file)) continue;
    if (!insideSeatStorage(paths.root, file)) { out.refused.push(file); continue; }
    try {
      if (!matchesRecordedFile(file, entry)) { out.kept.push(file); continue; }
      // A copy its source no longer has is the saved selection itself: keep it while a restore can still need it. It is
      // still OpenRig's (the record, not the source, says whether it was edited), so it is reported apart from edits.
      if (!opts.dropRecords && !sourceHasRecordedBytes(entry)) { out.keptSaved.push(file); continue; }
      if (removeInsideSeatStorage(paths.root, file)) { out.removed.push(file); removedFiles.push(file); }
      else out.kept.push(file);
    } catch { out.kept.push(file); }
  }
  const leftovers = (dir: string): string[] => {
    let found: string[] = [];
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = nodePath.join(dir, e.name);
        if (e.isDirectory()) found = found.concat(leftovers(full));
        else found.push(full);
      }
    } catch {}
    return found;
  };
  // The generated router, like the catalog below: removed only while it is exactly what OpenRig recorded writing.
  const router = nodePath.join(paths.skillsRoot, SEAT_SKILL_ROUTER_ID, "SKILL.md");
  if (lexists(router)) {
    const recorded = readProjections(paths.projectionsPath).generated?.[router];
    try {
      if (insideSeatStorage(paths.root, router) && recorded === sha256(fs.readFileSync(router)) && removeInsideSeatStorage(paths.root, router)) removedFiles.push(router);
    } catch {}
  }
  for (const dir of [paths.skillsRoot, ...seatAdditionLocations(paths)]) {
    // A linked location is refused above, file by file; nothing is walked through it.
    if (lexists(dir) && !anchored(seatsAnchor(paths.root), dir, "folder")) continue;
    for (const file of leftovers(dir)) {
      if (![...out.kept, ...out.keptSaved, ...out.refused].some(listed => nodePath.relative(listed, file) === "")) out.kept.push(file);
    }
  }
  // Nothing points at the storage any more: no Claude plugin, no Codex catalog (both are rebuilt on a restore). Each is
  // removed only while it is exactly what OpenRig wrote: the plugin manifest is a constant, and the catalog's digest
  // is recorded when OpenRig writes it. A differing or unrecorded one is someone's: kept and named.
  const generated = readProjections(paths.projectionsPath).generated ?? {};
  const owned = (file: string, expected: (bytes: Buffer) => boolean) => {
    if (!lexists(file)) return;
    try {
      if (insideSeatStorage(paths.root, file) && expected(fs.readFileSync(file)) && removeInsideSeatStorage(paths.root, file)) { removedFiles.push(file); return; }
    } catch {}
    out.kept.push(file);
  };
  owned(paths.pluginManifestPath, (bytes) => bytes.toString("utf8") === PLUGIN_MANIFEST);
  owned(paths.catalogPath, (bytes) => generated[paths.catalogPath] === sha256(bytes));
  if (opts.dropRecords && out.kept.length === 0 && out.refused.length === 0) {
    for (const record of [paths.manifestPath, paths.projectionsPath, nodePath.join(paths.root, "launch-additions.json")]) {
      try { if (removeInsideSeatStorage(paths.root, record)) removedFiles.push(record); } catch {}
    }
  }
  // Remove only the folders this cleanup emptied: those on the path of a file it removed, from the deepest up to the
  // rig's folder, each while it is still an empty real folder under the anchor. An empty folder OpenRig never wrote a
  // file into is not recorded ownership, so it stays; nothing is walked through a refused (linked) path.
  const anchor = seatsAnchor(paths.root);
  const emptied = new Set<string>();
  for (const file of removedFiles) {
    for (let dir = nodePath.dirname(nodePath.resolve(file)); seatDescendant(anchor, dir); dir = nodePath.dirname(dir)) emptied.add(dir);
  }
  for (const dir of [...emptied].sort((a, b) => b.split(nodePath.sep).length - a.split(nodePath.sep).length)) {
    try { if (anchored(anchor, dir, "folder") && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch {}
  }
  out.kept.sort();
  out.refused.sort();
  return out;
}

/**
 * Copies a Claude seat's earlier launches put in the project, once the seat uses its own storage. They go only when the
 * project's loadout record names this seat as the sole owner and they are unchanged: that is the reconciler's own rule
 * for a skill no seat selects any more, run with this seat's selection emptied. A skill the person installed for the
 * project stays selected. While another seat still shares the copies, nothing is removed. Returns launch notes.
 */
export function migrateLegacyProjectSkills(input: {
  reconcile: (input: { loadout: SkillLoadout; runtime: SkillRuntime; cwd: string; apply: true; topologyOwner?: string }) => ReconcileSkillLoadoutResult;
  loadout: SkillLoadout;
  cwd: string;
  owner: string;
}): string[] {
  let owners: string[];
  try {
    const manifest = JSON.parse(fs.readFileSync(nodePath.join(input.cwd, ".openrig", "skill-loadouts", "claude-code.json"), "utf8")) as { topologySelections?: Record<string, unknown> };
    owners = Object.keys(manifest.topologySelections ?? {});
  } catch {
    return [];
  }
  if (owners.length === 0) return [];
  const others = owners.filter((owner) => owner !== input.owner);
  if (others.length > 0) return [`legacy_project_skills_kept: other seats still share the project's copies (${others.join(", ")})`];
  const migrated = input.reconcile({
    loadout: { ...input.loadout, projectSelectionDeclared: false, projectSelection: [], entries: [], skipped: [] },
    runtime: "claude-code", cwd: input.cwd, apply: true, topologyOwner: input.owner,
  });
  if (!migrated.ok) return [`legacy_project_skills_kept: ${migrated.errors.map((e) => `${e.code}: ${e.message}`).join("; ")}`];
  return migrated.removed.length > 0 ? [`legacy_project_skills_removed: ${migrated.removed.join(", ")} (now in this seat's own storage)`] : [];
}

export interface SeatSkillCatalog {
  path: string;
  /** A digest of the catalog's text, so a later apply can tell what the seat received from what is on disk now. */
  digest: string;
  count: number;
  /** Nothing was written: the file there differs from what OpenRig last wrote, or OpenRig never recorded writing it
   *  (`edited`), or the catalog's path isn't inside the seat's storage (`linked`, a link on the way). */
  kept?: boolean;
  reason?: "edited" | "linked";
  /** #3245: the list's text when no file is kept for it (a Claude seat without its plugin that keeps no skills), so an
   *  apply can still send the empty list in place of one the occupant was sent earlier. */
  text?: string;
  /** Each SKILL.md this scan couldn't index, with the parser's reason; none of them is in the catalog it built. */
  rejected: SkillRejection[];
}

/** The launch or restore warning for a catalog that wasn't written, naming why. */
export function seatCatalogKeptNote(catalog: SeatSkillCatalog): string {
  return catalog.reason === "linked"
    ? `seat_catalog_refused: ${catalog.path} is not inside this seat's storage (a link on the way); nothing was written there`
    : `seat_catalog_kept: ${catalog.path} differs from what OpenRig last wrote; kept as it is`;
}

/** A launch, restore or switch warning for each skill file the catalog's scan couldn't index. It's OpenRig's view: the file
 *  is unchanged, and a kept catalog wasn't rewritten, so only the scan of today's files is reported. */
export function seatSkillRejectionNotes(catalog: SeatSkillCatalog): string[] {
  return catalog.rejected.map((rejection) => `seat_skill_not_indexed: ${rejection.path}: ${rejection.reason}. ${catalog.kept
    ? "The current scan couldn't index it; the catalog was kept as it is, not rewritten"
    : "OpenRig's catalog for this seat leaves it out"}; the file is unchanged.`);
}

/** How the scan's rejection for the skills folder itself begins; the catalog gives the reason after it. */
const SKILLS_FOLDER_READ_ERROR = "skills folder read error: ";

/**
 * One seat's skills folder as it reads now: each skill OpenRig indexed, and each SKILL.md it couldn't, with the parser's
 * own reason, in `rig skill audit`'s `{ path, reason }` shape. OpenRig's generated router isn't one of the seat's skills,
 * and a folder without a SKILL.md isn't a skill. The files are only read. `extraSkillsRoots` (#3245) are scanned after the
 * seat's own folder, the same way; a folder whose name the seat already keeps is skipped, so the seat's own skill is listed.
 */
export function scanSeatSkills(paths: SeatSkillPaths, extraSkillsRoots: readonly string[] = []): { skills: Array<{ id: string; description: string; file: string }>; rejected: SkillRejection[] } {
  const skills: Array<{ id: string; description: string; file: string }> = [];
  const rejected: SkillRejection[] = [];
  // Anything else under the router's reserved name (a team skill named so, or an edited router) is listed like any skill.
  const routerGenerated = resolveSeatSkillRouter(paths).written;
  const listed: Array<{ id: string; root: string }> = [];
  for (const root of [paths.skillsRoot, ...extraSkillsRoots]) {
    let ids: string[] = [];
    try {
      ids = fs.readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !(root === paths.skillsRoot && e.name === SEAT_SKILL_ROUTER_ID && routerGenerated)).map((e) => e.name).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") rejected.push({ path: root, reason: `${SKILLS_FOLDER_READ_ERROR}${(err as Error).message}` });
    }
    for (const id of ids) if (!listed.some((entry) => entry.id === id)) listed.push({ id, root });
  }
  for (const { id, root } of listed) {
    const file = nodePath.join(root, id, "SKILL.md");
    let content: string;
    try { content = fs.readFileSync(file, "utf8"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") rejected.push({ path: file, reason: `SKILL.md read error: ${(err as Error).message}` });
      continue;
    }
    const parsed = parseSkillFrontmatter(content);
    if (!parsed.ok) {
      // The parser's first line keeps its location ("at line 2, column 14"); the excerpt after it would break a warning line.
      rejected.push({ path: file, reason: parsed.reason.split("\n")[0]!.trimEnd() });
      continue;
    }
    skills.push({ id: String(parsed.frontmatter.name), description: String(parsed.frontmatter.description).replace(/\s+/g, " ").trim(), file });
  }
  return { skills, rejected };
}

/** How a seat's catalog names each skill's file: written by writeSeatSkillCatalog, read back by seatCatalogSkillFiles. */
const CATALOG_FILE_LINE = "  Read before you use it: ";

/** The SKILL.md files a seat catalog's text lists (writeSeatSkillCatalog's own lines): what a seat sent that text was told. */
export function seatCatalogSkillFiles(text: string): string[] {
  return text.split("\n").flatMap((line) => line.startsWith(`${CATALOG_FILE_LINE}\``) && line.endsWith("`") && line.length > CATALOG_FILE_LINE.length + 1
    ? [line.slice(CATALOG_FILE_LINE.length + 1, -1)] : []);
}

/**
 * OPR.0.7.0.13 (Codex C2): write the seat's skill catalog from what is in its own storage: each skill's original
 * description (its trigger) and the exact SKILL.md to read, never the skill bodies. It is delivered to the seat through
 * its per-seat startup text, so it says plainly that it replaces any earlier list (a fork child carries its parent's).
 */
export function writeSeatSkillCatalog(paths: SeatSkillPaths, opts?: {
  /** #3245: a Claude seat launched with launch.claude_sideload off reads this list instead of loading its skills, so the
   *  list says they are files to read, not skills Claude Code has installed. */
  claudeWithoutPlugin?: boolean;
  /** #3245: further skills folders listed after the seat's own, by where they are: the vendored openrig-core's, for a
   *  seat that selected it and doesn't load it. A skill the seat keeps under the same id is the one listed. */
  extraSkillsRoots?: readonly string[];
  /** #3245: the seat selected openrig-core and its launch doesn't load it, so the list tells the agent that the plugin's
   *  refocus and compaction-restore hooks don't run. */
  coreNotLoaded?: boolean;
}): SeatSkillCatalog {
  const { skills, rejected } = scanSeatSkills(paths, opts?.extraSkillsRoots);
  const lines = skills.flatMap((skill) => [`- **${skill.id}**: ${skill.description}`, `${CATALOG_FILE_LINE}\`${skill.file}\``]);
  // A folder OpenRig couldn't list is unknown, not empty, so the agent isn't told the seat has no skills.
  const folderError = rejected.find((rejection) => rejection.path === paths.skillsRoot)?.reason.slice(SKILLS_FOLDER_READ_ERROR.length);
  const text = [
    "OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list in this conversation.",
    "",
    lines.length > 0
      ? "Each skill says when to use it. When that moment comes, read its current SKILL.md, then follow it; earlier copies read in this conversation may be out of date."
      : folderError !== undefined
        ? `OpenRig couldn't read this seat's skills folder (${folderError}), so this list can't say which skills the seat has.`
        : "No OpenRig skills are kept for this seat.",
    ...(opts?.claudeWithoutPlugin && lines.length > 0
      ? ["", "These are files to read, not Claude Code skills: none is installed in Claude Code, none has a slash command, and none starts on its own."]
      : []),
    ...(opts?.claudeWithoutPlugin && opts.coreNotLoaded
      ? ["", "OpenRig's openrig-core plugin isn't loaded in this session (launch.claude_sideload is off), so its refocus and compaction-restore hooks don't run here."]
      : []),
    "",
    ...lines,
    "",
  ].join("\n");
  const digest = sha256(Buffer.from(text));
  const count = lines.length / 2;
  // A linked catalog or record path anywhere from the anchor down: neither is read or written through it, and the reason
  // is named. (The skills folder listed above is read where it is, link or not; this guards the two files written here.)
  if (!insideSeatStorage(paths.root, paths.catalogPath) || !insideSeatStorage(paths.root, paths.projectionsPath)) {
    return { path: paths.catalogPath, digest, count, kept: true, reason: "linked", rejected };
  }
  const record = readProjections(paths.projectionsPath);
  if (lexists(paths.catalogPath)) {
    let current: Buffer | undefined;
    try { if (insideSeatStorage(paths.root, paths.catalogPath)) current = fs.readFileSync(paths.catalogPath); } catch {}
    const ours = current !== undefined && (sha256(current) === digest || record.generated?.[paths.catalogPath] === sha256(current));
    if (!ours) return { path: paths.catalogPath, digest: current ? sha256(current) : digest, count, kept: true, reason: "edited", rejected };
  }
  // #3245: a Claude seat without its plugin is sent no list when it keeps no skills, so the file isn't there to send; an
  // earlier list OpenRig wrote is removed (an edited one was kept above).
  if (opts?.claudeWithoutPlugin && count === 0) {
    if (lexists(paths.catalogPath)) removeInsideSeatStorage(paths.root, paths.catalogPath);
    return { path: paths.catalogPath, digest, count, text, rejected };
  }
  writeInsideSeatStorage(paths.root, paths.catalogPath, text);
  writeProjections(paths.root, { ...record, generated: { ...record.generated, [paths.catalogPath]: digest } });
  return { path: paths.catalogPath, digest, count, rejected };
}

/** The startup file, and the managed block id, that carry the bootstrap line into a seat's guidance file. */
export const SEAT_SKILLS_BOOTSTRAP_BLOCK_ID = "openrig-seat-skills.md";

/** OPR.0.7.0.13 (router, R1.1): the one constant bootstrap line, verbatim. The guidance asset carries exactly this text. */
export const SEAT_SKILLS_BOOTSTRAP_LINE = "OpenRig seat skills: if `OPENRIG_SESSION_NAME` is set, run `rig skill loadout --seat self` and use the router skill it names; if it isn't set, this line doesn't apply to you.";

/** Whether guidance text holds the seat-skills block with anything but the line: a person edited it. A start leaves such a
 *  block as it is, and down keeps it (both by `managedBlockBodyMatches`). */
export function seatSkillsLineEdited(content: string): boolean {
  return hasEditedManagedBlock(content, SEAT_SKILLS_BOOTSTRAP_BLOCK_ID, SEAT_SKILLS_BOOTSTRAP_LINE);
}

export interface FootprintSeat { seat: string; runtime: string; cwd: string; claudeManagedBlockFile?: string | null }
export interface SkillRouterFootprint {
  line: string;
  /** The exact text written: the line between OpenRig's markers, which let it be removed cleanly. */
  written: string;
  /** Where `written` goes in the file, and what's put before it. */
  placement: string;
  /** The exact bytes added to a file that already has text: `written` after the separator. */
  appended: string;
  files: Array<{ path: string; runtime: "claude-code" | "codex"; seats: string[] }>;
  notCovered: Array<{ seat: string; runtime: string; reason: string }>;
  ifNo: string;
}

/**
 * Slice 20 seam: the exact preview of the bootstrap line's footprint, before any write: the line verbatim, the exact text
 * written (the line between OpenRig's markers) and where it goes, and each file
 * it would go into (a Claude seat's rig file, `CLAUDE.md` or `CLAUDE.local.md`; a Codex seat's `AGENTS.md`), one entry
 * per file with every seat sharing it. Pure: no filesystem or settings read. The file rule is `seatGuidanceFile`'s
 * (restore-guidance.ts) for the two runtimes that get the line, Claude and Codex, repeated here.
 */
export function describeSkillRouterFootprint(seats: FootprintSeat[]): SkillRouterFootprint {
  const byPath = new Map<string, { path: string; runtime: "claude-code" | "codex"; seats: string[] }>();
  const notCovered: SkillRouterFootprint["notCovered"] = [];
  for (const s of seats) {
    const name = s.runtime === "claude-code" ? (s.claudeManagedBlockFile ?? "CLAUDE.md") : s.runtime === "codex" ? "AGENTS.md" : null;
    if (!name) { notCovered.push({ seat: s.seat, runtime: s.runtime, reason: "this runtime has no managed guidance file for the line" }); continue; }
    const path = nodePath.join(s.cwd, name);
    const entry = byPath.get(path) ?? { path, runtime: s.runtime as "claude-code" | "codex", seats: [] };
    entry.seats.push(s.seat);
    byPath.set(path, entry);
  }
  // The guidance asset carries the line and a newline; the managed-block writer puts its markers around that.
  const written = managedBlockText(SEAT_SKILLS_BOOTSTRAP_BLOCK_ID, `${SEAT_SKILLS_BOOTSTRAP_LINE}\n`);
  return {
    line: SEAT_SKILLS_BOOTSTRAP_LINE,
    written,
    placement: "Added at the end of the file after two newlines. A file that doesn't exist yet holds only this, and a file that already has it gets it replaced in place.",
    appended: `${MANAGED_BLOCK_APPEND_SEPARATOR}${written}`,
    files: [...byPath.values()],
    notCovered,
    ifNo: "This line isn't written. Each seat still has its own skills and router; a Codex seat still gets its skill list in its startup text, and the context-entry block OpenRig writes beside its own OpenRig Start pointer names the `openrig-skills` router and `rig skill loadout --seat self` whatever the answer. A seat whose saved startup selection doesn't hold OpenRig's own openrig-start.md (a custom or unrecognised one) may not get that block. A yes adds this line, which sends a seat straight to its own router.",
  };
}

/** OPR.0.7.0.13 (router): the id of the one router skill OpenRig generates for each seat. */
export const SEAT_SKILL_ROUTER_ID = "openrig-seat-router";

export interface SeatSkillRouter {
  id: string;
  path: string;
  /** The router file is there as OpenRig last wrote it. */
  written: boolean;
  /** Why it isn't: a file there that OpenRig didn't write or that was edited since (`edited`, kept as it is), or a
   *  link on the way into the seat's storage (`linked`, nothing read or written through it). Absent when it's written
   *  or simply not there yet. */
  kept?: "edited" | "linked";
}

/** The router's place in the seat's own storage, and whether it is there as OpenRig wrote it. Reads only. */
export function resolveSeatSkillRouter(paths: SeatSkillPaths): SeatSkillRouter {
  const file = nodePath.join(paths.skillsRoot, SEAT_SKILL_ROUTER_ID, "SKILL.md");
  if (!insideSeatStorage(paths.root, file) || !insideSeatStorage(paths.root, paths.projectionsPath)) {
    return { id: SEAT_SKILL_ROUTER_ID, path: file, written: false, kept: "linked" };
  }
  if (!lexists(file)) return { id: SEAT_SKILL_ROUTER_ID, path: file, written: false };
  let written = false;
  try { written = readProjections(paths.projectionsPath).generated?.[file] === sha256(fs.readFileSync(file)); } catch {}
  return { id: SEAT_SKILL_ROUTER_ID, path: file, written, ...(written ? {} : { kept: "edited" as const }) };
}

/**
 * OPR.0.7.0.13 (router, R1.1): write the one router skill OpenRig generates for this seat, in the seat's own storage,
 * with every other skill's trigger and the exact SKILL.md to read in its body. It is a skill like the others (for Claude,
 * `openrig:openrig-seat-router` through the seat plugin), so it is never listed in the Codex catalog, which stays as it
 * was. A router edited since OpenRig wrote it, or on a linked path, is kept and named, never overwritten.
 */
export function writeSeatSkillRouter(paths: SeatSkillPaths, opts?: {
  /** #3245: a Claude seat launched with launch.claude_sideload off loads no plugin, so its router is a file it reads, and
   *  says so (as `writeSeatSkillCatalog`'s option of the same name). */
  claudeWithoutPlugin?: boolean;
  /** #3245: further skills folders listed after the seat's own, as in its catalog (`sideloadOffExtraSkillsRoots`). */
  extraSkillsRoots?: readonly string[];
}): SeatSkillRouter {
  const router = resolveSeatSkillRouter(paths);
  // A link on the way: nothing is read through it, and nothing written.
  if (router.kept === "linked") return { id: router.id, path: router.path, written: false, kept: "linked" };
  const lines: string[] = [];
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(paths.skillsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== SEAT_SKILL_ROUTER_ID).map((e) => e.name).sort();
  } catch {}
  const listed: Array<{ id: string; root: string }> = ids.map((id) => ({ id, root: paths.skillsRoot }));
  for (const root of opts?.extraSkillsRoots ?? []) {
    let extra: string[] = [];
    try { extra = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch {}
    for (const id of extra) if (id !== SEAT_SKILL_ROUTER_ID && !listed.some((entry) => entry.id === id)) listed.push({ id, root });
  }
  for (const { id, root } of listed) {
    const file = nodePath.join(root, id, "SKILL.md");
    let parsed: ReturnType<typeof parseSkillFrontmatter> | undefined;
    try { parsed = parseSkillFrontmatter(fs.readFileSync(file, "utf8")); } catch { continue; }
    if (!parsed.ok) continue;
    const description = String(parsed.frontmatter.description).replace(/\s+/g, " ").trim();
    lines.push(`- **${parsed.frontmatter.name}**: ${description}`, `  Read before you use it: \`${file}\``);
  }
  const text = [
    "---",
    `name: ${SEAT_SKILL_ROUTER_ID}`,
    "description: Use first whenever you might need one of this OpenRig seat's own skills. It lists each skill, when to use it, and the exact file to read.",
    "---",
    "",
    "# This seat's OpenRig skills",
    "",
    lines.length > 0
      ? "Each skill says when to use it. When that moment comes, read its SKILL.md, then follow it."
      : "No other OpenRig skills are kept for this seat.",
    ...(opts?.claudeWithoutPlugin
      ? ["", "This file and the skills it lists are files to read, not Claude Code skills: none is installed in Claude Code, none has a slash command, and none starts on its own."]
      : []),
    "",
    ...lines,
    "",
  ].join("\n");
  const digest = sha256(Buffer.from(text));
  if (!insideSeatStorage(paths.root, router.path) || !insideSeatStorage(paths.root, paths.projectionsPath)) {
    return { ...router, written: false, kept: "linked" };
  }
  const record = readProjections(paths.projectionsPath);
  if (lexists(router.path)) {
    let current: Buffer | undefined;
    try { current = fs.readFileSync(router.path); } catch {}
    const ours = current !== undefined && (sha256(current) === digest || record.generated?.[router.path] === sha256(current));
    if (!ours) return { ...router, written: false, kept: "edited" };
  }
  writeInsideSeatStorage(paths.root, router.path, text);
  writeProjections(paths.root, { ...record, generated: { ...record.generated, [router.path]: digest } });
  return { id: router.id, path: router.path, written: true };
}

/** The launch or restore warning for a router that wasn't written, naming why. */
export function seatRouterKeptNote(router: { path: string; kept?: "edited" | "linked" }): string {
  return router.kept === "linked"
    ? `seat_router_refused: ${router.path} is not inside this seat's storage (a link on the way); nothing was written there`
    : `seat_router_kept: ${router.path} differs from what OpenRig last wrote; kept as it is`;
}

/** Claude Code reads a seat's plugin from CLAUDE_CODE_PLUGIN_DIRS from v2.1.280; OpenRig doesn't check the version. */
export const TEAM_SKILLS_VERSION_NOTE = "team_skills_need_claude_2.1.280: this seat's skills reach Claude Code through CLAUDE_CODE_PLUGIN_DIRS, which Claude Code reads from v2.1.280; OpenRig doesn't check the version, and an older Claude starts without them";

/**
 * The version limit, named for a Claude seat with its own storage whenever any writer puts a skill there: its loadout,
 * a profile skill, or a startup skill file. A seat with no skills gets no note.
 */
export function claudeSeatSkillsNote(input: {
  loadoutReceipts: number;
  planEntries: ReadonlyArray<{ category: string }>;
  startupFiles: ReadonlyArray<{ path: string; deliveryHint: string }>;
}): string | undefined {
  const writesSkills = input.loadoutReceipts > 0
    || input.planEntries.some((e) => e.category === "skill")
    || input.startupFiles.some((f) => f.deliveryHint === "skill_install" || (f.deliveryHint === "auto" && f.path.endsWith("SKILL.md")));
  return writesSkills ? TEAM_SKILLS_VERSION_NOTE : undefined;
}
