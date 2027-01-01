// PluginVendorService — local vendoring and global skill projection for plugin trees.
//
// Per plugin-primitive Phase 3a slice 3.2 (IMPL-PRD §2.5 + DESIGN.md §5.5).
//
// Responsibilities:
//   1. ensureVendored(name): seed packages/daemon/assets/plugins/<name>/ into
//      ~/.openrig/plugins/<name>/ when absent, or advance an older manifest
//      version. Equal/newer installed bytes retain authority.
//   2. ensureSkillGlobally / ensureSkillDirGlobally: project a plugin skill, or a
//      packaged skill folder, into the harness-global skill roots under a version marker.
//
// All fs ops are injectable (testable without the real filesystem). The service makes
// no network requests: an earlier release-download request at daemon start, whose
// status was only logged and whose content installed nothing, was removed.

import fs from "node:fs";
import nodePath from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { platformPluginFile } from "./windows-claude-plugin-hooks.js";

export interface PluginVendorFs {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  /** A file's raw bytes. With `writeBytes`, a plugin's files are copied and compared byte for byte, so a binary file
   *  (an icon) arrives intact. Optional: without them files are read and written as text. */
  readBytes?(path: string): Uint8Array;
  writeBytes?(path: string, content: Uint8Array): void;
  /** Copy raw bytes, failing if the recovery path already exists. */
  copyFileExclusive(source: string, target: string): void;
  exists(path: string): boolean;
  mkdirp(path: string): void;
  listFiles(dir: string): string[];
  rmrf?(path: string): void;
  /** Remove an empty folder (fails if it isn't). Optional: without it, folders a removal empties stay. */
  rmdir?(path: string): void;
  /** Whether the path is a plain file, not a link or anything else (lstat). Optional: without it every listed entry counts as one. */
  isPlainFile?(path: string): boolean;
  /** Whether the path itself is a symbolic link (lstat). Optional: without it the copy's own folder is taken as a folder. */
  isLink?(path: string): boolean;
  /** Move a folder (same filesystem). Optional: without it a left-out skill's folder stays, and the log says so. */
  rename?(from: string, to: string): void;
  /** Source file permission bits (for mode-preserving vendor staging). Optional: no-op if absent. */
  statMode?(path: string): number;
  /** Apply permission bits to a file (for mode-preserving vendor staging). Optional: no-op if absent. */
  chmod?(path: string, mode: number): void;
}

export interface PluginVendorServiceDeps {
  vendoredAssetsDir: string;
  userPluginsDir: string;
  fs: PluginVendorFs;
  logger?: (...args: unknown[]) => void;
  /** Where each bundled plugin's shipped history is (<dir>/<plugin>.shipped.json). Default: plugin-history beside vendoredAssetsDir. */
  shippedHistoryDir?: string;
}

const PLUGIN_MANIFESTS = [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"] as const;
/** A skill folder name: what `skills.core_leave_out` may name, so nothing outside a copy's skills/ is ever moved. */
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
/** The skills `skills.core_leave_out` names, as one list both the vendored copy and Codex's hook trust read: skill folder
 *  names only, so nothing outside a copy's skills/ is ever left out or skipped. */
export function coreLeaveOutSkills(raw: unknown): string[] {
  return String(raw ?? "").split(",").map((id) => id.trim()).filter((id) => SKILL_NAME.test(id));
}
const GLOBAL_VENDOR_VERSION = ".openrig-vendor-version";
/** A bundled plugin's shipped history (<assets>/plugin-history/<plugin>.shipped.json, outside assets/plugins, where every entry is a
 *  plugin folder): { <rel>: [<sha256>, ...] }, every file each published release shipped in it. It lets the first start of a copy made
 *  before its record existed recognise OpenRig's own files there. */
export const SHIPPED_HISTORY_SUFFIX = ".shipped.json";

function parseNumericVersion(raw: string, source: string): number[] {
  const value = raw.trim();
  if (!/^\d+(?:\.\d+){2}$/.test(value)) {
    throw new Error(`[plugin-vendor] invalid version '${value}' at ${source}; expected numeric x.y.z authority`);
  }
  return value.split(".").map(Number);
}

function compareVersions(a: string, b: string): number {
  const left = parseNumericVersion(a, "source version");
  const right = parseNumericVersion(b, "target version");
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i]! < right[i]! ? -1 : 1;
  }
  return 0;
}

export class PluginVendorService {
  private vendoredAssetsDir: string;
  private userPluginsDir: string;
  private fs: PluginVendorFs;
  private logger: (...args: unknown[]) => void;
  private shippedHistoryDir: string;

  constructor(deps: PluginVendorServiceDeps) {
    this.vendoredAssetsDir = deps.vendoredAssetsDir;
    this.shippedHistoryDir = deps.shippedHistoryDir ?? nodePath.join(nodePath.dirname(deps.vendoredAssetsDir), "plugin-history");
    this.userPluginsDir = deps.userPluginsDir;
    this.fs = deps.fs;
    this.logger = deps.logger ?? (() => {});
  }

  /** One plugin version across both harness manifests. Divergence is an
   * authority error: choosing either copy would make the other runtime lie. */
  private pluginVersion(pluginDir: string): string {
    const versions = PLUGIN_MANIFESTS
      .map((rel) => nodePath.join(pluginDir, rel))
      .filter((path) => this.fs.exists(path))
      .map((path) => {
        let parsed: { version?: unknown };
        try {
          parsed = JSON.parse(this.fs.readFile(path)) as { version?: unknown };
        } catch {
          throw new Error(`[plugin-vendor] invalid plugin manifest at ${path}`);
        }
        if (typeof parsed.version !== "string") {
          throw new Error(`[plugin-vendor] plugin manifest at ${path} has no string version`);
        }
        parseNumericVersion(parsed.version, path);
        return parsed.version;
      });
    if (versions.length === 0) {
      throw new Error(`[plugin-vendor] no plugin manifest found under ${pluginDir}`);
    }
    if (versions.some((version) => version !== versions[0])) {
      throw new Error(`[plugin-vendor] plugin manifests disagree under ${pluginDir}: ${versions.join(", ")}`);
    }
    return versions[0]!;
  }

  /**
   * Seed the vendored asset tree at <vendoredAssetsDir>/<pluginName>/ into the
   * user plugin dir <userPluginsDir>/<pluginName> when absent, or advance it
   * only when the bundled manifest version is strictly newer. Equal versions
   * reconcile mode only on byte-identical files.
   * No-op when the vendored asset doesn't exist (e.g. plugin not bundled).
   *
   * `leaveOutSkills` (the `skills.core_leave_out` setting): skills this machine keeps out of its copy, for example a
   * `digests` its own installer provides, so a seat sees one. A copy never writes them, and on every call, whatever the
   * versions, a listed skill's folder already in the copy is moved aside (leaveOut). Only plain skill names act.
   */
  async ensureVendored(pluginName: string, leaveOutSkills: readonly string[] = []): Promise<void> {
    const leftOut = new Set(leaveOutSkills.map((id) => id.trim()).filter((id) => SKILL_NAME.test(id)));
    await this.vendor(pluginName, leftOut);
    if (leftOut.size > 0) this.leaveOut(nodePath.join(this.userPluginsDir, pluginName), leftOut);
  }

  /**
   * Move each listed skill's folder out of a vendored copy into <home>/backups/managed-refresh/<uuid>/skills/<id>: kept,
   * not deleted. Only a copy with version authority (a manifest) is Core's to change. A move that fails leaves that folder
   * and says so.
   */
  private leaveOut(targetDir: string, leftOut: ReadonlySet<string>): void {
    if (!PLUGIN_MANIFESTS.some((rel) => this.fs.exists(nodePath.join(targetDir, rel)))) return;
    const present = [...leftOut].filter((id) => this.fs.exists(nodePath.join(targetDir, "skills", id)));
    if (present.length === 0) return;
    if (!this.fs.rename) {
      this.logger(`[plugin-vendor] can't leave out ${present.join(", ")} here (no move available); left in place`);
      return;
    }
    const backupDir = nodePath.join(nodePath.dirname(this.userPluginsDir), "backups", "managed-refresh", randomUUID(), "skills");
    for (const id of present) {
      const from = nodePath.join(targetDir, "skills", id);
      const to = nodePath.join(backupDir, id);
      try {
        this.fs.mkdirp(backupDir);
        this.fs.rename(from, to);
        this.logger(`[plugin-vendor] left out skill '${id}' (skills.core_leave_out): moved ${from} to ${to}`);
      } catch (error) {
        this.logger(`[plugin-vendor] couldn't leave out skill '${id}' (${(error as Error).message}); it stays at ${from}`);
      }
    }
  }

  private async vendor(pluginName: string, leftOut: ReadonlySet<string>): Promise<void> {
    const sourceDir = nodePath.join(this.vendoredAssetsDir, pluginName);
    const targetDir = nodePath.join(this.userPluginsDir, pluginName);

    if (!this.fs.exists(sourceDir)) {
      this.logger(`[plugin-vendor] no vendored asset for "${pluginName}" at ${sourceDir}; skipping`);
      return;
    }

    const sourceVersion = this.pluginVersion(sourceDir);
    // What this version ships into the copy (a left-out skill never), as the copy holds it. Read only once the copy's own
    // authority and version say this start acts on it: a newer installed copy is left as it is without reading these.
    const readUpdates = (): Array<[string, FileContent]> => this.fs.listFiles(sourceDir)
      .filter((rel) => { const [top, skill] = rel.split(/[\\/]/); return !(top === "skills" && skill !== undefined && leftOut.has(skill)); })
      .map(rel => [rel, platformPluginFile(pluginName, rel, this.read(nodePath.join(sourceDir, rel)))]);
    if (this.fs.exists(targetDir)) {
      const hasTargetManifest = PLUGIN_MANIFESTS.some((rel) => this.fs.exists(nodePath.join(targetDir, rel)));
      if (!hasTargetManifest) {
        this.logger(`[plugin-vendor] existing plugin '${pluginName}' has no version authority at ${targetDir}; leaving it unchanged`);
        return;
      }
      const targetVersion = this.pluginVersion(targetDir);
      const order = compareVersions(sourceVersion, targetVersion);
      if (order < 0) {
        this.logger(`[plugin-vendor] bundled '${pluginName}' ${sourceVersion} is not newer than installed ${targetVersion}; leaving installed bytes unchanged`);
        return;
      }
      if (order === 0) {
        // Equal versions make the installed bytes authoritative. Still repair
        // mode on byte-identical paths: this is metadata reconciliation, not a
        // rollback, and preserves the established executable-helper repair.
        // A file that can't be read gets no mode repair; the rest are repaired (the retirement below says what it couldn't read).
        for (const relPath of this.fs.listFiles(sourceDir)) {
          const srcPath = nodePath.join(sourceDir, relPath);
          const destPath = nodePath.join(targetDir, relPath);
          try {
            if (
              this.fs.exists(destPath) &&
              hashContent(this.read(destPath)) === hashContent(platformPluginFile(pluginName, relPath, this.read(srcPath)))
            ) {
              this.preserveMode(srcPath, destPath);
            }
          } catch { /* unread: no repair for this file */ }
        }
        this.logger(`[plugin-vendor] bundled '${pluginName}' ${sourceVersion} equals installed ${targetVersion}; leaving installed bytes unchanged`);
        // Every start, not only an upgrade: a copy upgraded before this ran still holds files its version dropped. That reads
        // every bundled file; one it can't read keeps the copy and its record as they are, and the start goes on.
        let shippedNow: Array<[string, FileContent]>;
        try { shippedNow = readUpdates(); }
        catch (error) {
          this.logger(`[plugin-vendor] couldn't read the bundled '${pluginName}' files (${(error as Error).message}); nothing removed, the record kept, and a later start tries again`);
          return;
        }
        this.removeRetired(pluginName, sourceVersion, targetDir, shippedNow, leftOut);
        return;
      }
    }

    const updates = readUpdates();
    if (!this.preserveBeforeRefresh(targetDir, updates)) return;
    this.fs.mkdirp(targetDir);

    for (const [relPath, content] of updates) {
      const srcPath = nodePath.join(sourceDir, relPath);
      const destPath = nodePath.join(targetDir, relPath);
      // Hash-skip: only write if content differs (idempotent re-runs). Reconcile mode even on
      // skip — a byte-identical copy staged earlier may still carry the wrong (default) mode.
      if (this.fs.exists(destPath) && hashContent(this.read(destPath)) === hashContent(content)) {
        this.preserveMode(srcPath, destPath);
        continue;
      }
      this.fs.mkdirp(nodePath.dirname(destPath));
      this.write(destPath, content);
      this.preserveMode(srcPath, destPath);
    }
    this.removeRetired(pluginName, sourceVersion, targetDir, updates, leftOut);
  }

  /** <home>/plugin-vendor/<plugin>.files.json (VendorRecord): what this version ships into the copy, and OpenRig's retired files still there. It
   *  sits outside the copy, so the copy holds only the plugin's own files (Codex approves its hooks by hashing the whole folder). */
  private recordPath(pluginName: string): string {
    return nodePath.join(nodePath.dirname(this.userPluginsDir), "plugin-vendor", `${pluginName}.files.json`);
  }

  /**
   * Move out of the copy each file this version no longer ships that is OpenRig's own and unchanged, into
   * <home>/backups/managed-refresh/<uuid>/ like every file a refresh replaces. OpenRig's own means a plain file whose bytes match:
   * - evidence an OLDER version left (its record of what it shipped here, or a retired file a start couldn't move yet). A record this
   *   same version wrote may be a different build's (a packaged build ships a skill a source checkout doesn't), so it isn't evidence;
   * - or what some release shipped at that path (the shipped history), consulted on every start.
   * Anything else is the person's: a changed file, an added one, or a link or other non-plain entry (never followed). A skill folder
   * no longer shipped that holds any of that stays whole, in place, and the log names it; so does a changed file elsewhere. Their own
   * skills and files are left alone and not named. Then the record is written: this version's files, plus the evidence for OpenRig's
   * retired files still here (a move or a read failed), so a later start can finish. Nothing here refuses or stops the start.
   */
  private removeRetired(pluginName: string, version: string, targetDir: string, updates: Array<[string, FileContent]>, leftOut: ReadonlySet<string>): void {
    const slash = (rel: string) => rel.split(nodePath.sep).join("/");
    const recordPath = this.recordPath(pluginName);
    const shipped = new Set(updates.map(([rel]) => slash(rel)));
    const older = (v: unknown): v is string => { try { return typeof v === "string" && compareVersions(v, version) < 0; } catch { return false; } };
    // A copy whose own folder is a link reaches a tree OpenRig didn't make: nothing in it is retired, and its record stays.
    try {
      if (this.fs.isLink?.(targetDir)) {
        this.logger(`[plugin-vendor] '${pluginName}' at ${targetDir} is a link, so files it no longer ships aren't removed there`);
        return;
      }
    } catch (error) {
      this.logger(`[plugin-vendor] couldn't check whether ${targetDir} is a link (${(error as Error).message}); nothing removed, and a later start tries again`);
      return;
    }
    // A record that exists but can't be read is kept as it is, and nothing is retired this start: treating it as absent
    // would rewrite it without the evidence a later start needs.
    let prior: VendorRecord = {};
    if (this.fs.exists(recordPath)) {
      try {
        const parsed: unknown = JSON.parse(this.fs.readFile(recordPath));
        // Valid JSON that isn't a record (null, a list, a number) is as unreadable as broken JSON.
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a record");
        prior = parsed as VendorRecord;
      }
      catch (error) {
        this.logger(`[plugin-vendor] couldn't read ${recordPath} (${(error as Error).message}); kept as it is, nothing removed, and a later start tries again`);
        return;
      }
    }
    const evidence = new Map<string, { sha256: string; version: string }>();
    if (older(prior.version)) {
      for (const [rel, sha256] of Object.entries(prior.files ?? {})) if (typeof sha256 === "string") evidence.set(rel, { sha256, version: prior.version });
    }
    for (const [rel, kept] of Object.entries(prior.unresolved ?? {})) {
      if (typeof kept?.sha256 === "string" && older(kept.version)) evidence.set(rel, { sha256: kept.sha256, version: kept.version });
    }
    const moved = new Set<string>();
    // Whether the copy was read through to the end: a scan that failed proves nothing about what's there.
    let scanned = false;
    try {
      const historyFile = this.readJson<Record<string, unknown>>(nodePath.join(this.shippedHistoryDir, `${pluginName}${SHIPPED_HISTORY_SUFFIX}`)) ?? {};
      // Only the history's own entries that are lists of hashes: a file named like an object property (constructor) isn't one.
      const history: Record<string, string[] | undefined> = Object.create(null);
      for (const [rel, hashes] of Object.entries(historyFile)) if (Array.isArray(hashes)) history[rel] = hashes.filter((h): h is string => typeof h === "string");
      const skillOf = (rel: string) => { const [top, skill, ...rest] = rel.split("/"); return top === "skills" && skill !== undefined && rest.length > 0 ? skill : null; };
      const stillShipped = new Set([...shipped].map(skillOf).filter((id): id is string => id !== null));
      const ours: string[] = [], theirs = new Map<string, string>();   // theirs: rel -> "changed" | "added" | "not a plain file"
      for (const rel of this.fs.listFiles(targetDir).map(slash)) {
        if (shipped.has(rel)) continue;
        const skill = skillOf(rel);
        if (skill !== null && leftOut.has(skill)) continue;   // leaveOut moves the whole folder
        if (!evidence.has(rel) && history[rel] === undefined) { theirs.set(rel, "added"); continue; }
        // A link (or anything else not a plain file) is the person's: what it points to says nothing about the link itself.
        if (this.fs.isPlainFile && !this.fs.isPlainFile(nodePath.join(targetDir, rel))) { theirs.set(rel, "not a plain file"); continue; }
        const hash = hashContent(this.read(nodePath.join(targetDir, rel)));
        if (evidence.get(rel)?.sha256 === hash || (history[rel] ?? []).includes(hash)) ours.push(rel);
        else theirs.set(rel, "changed");
      }
      // A path OpenRig shipped that's now something the file list doesn't show (an empty folder) is the person's too.
      if (this.fs.isPlainFile) {
        for (const rel of new Set([...evidence.keys(), ...Object.keys(history)])) {
          if (shipped.has(rel) || theirs.has(rel) || ours.includes(rel)) continue;
          const skill = skillOf(rel);
          if (skill !== null && leftOut.has(skill)) continue;
          const abs = nodePath.join(targetDir, rel);
          if (this.fs.exists(abs) && !this.fs.isPlainFile(abs)) theirs.set(rel, "not a plain file");
        }
      }
      // A skill is whole or gone: a dropped skill holding anything of the person's stays as it is, all of it.
      const keptSkills = new Map<string, string[]>();
      for (const [rel, how] of theirs) {
        const skill = skillOf(rel);
        // A file the person added counts only in a skill OpenRig also has files in here: otherwise it's the person's own skill.
        if (skill !== null && !stillShipped.has(skill) && (how !== "added" || ours.some((r) => skillOf(r) === skill))) {
          keptSkills.set(skill, [...(keptSkills.get(skill) ?? []), `${rel} ${how}`]);
        }
      }
      for (const [skill, why] of keptSkills) {
        this.logger(`[plugin-vendor] '${pluginName}' ${version} no longer ships skill ${skill}, but it holds a change of the person's (${why.join(", ")}); kept as it is at ${nodePath.join(targetDir, "skills", skill)}`);
      }
      const loose = [...theirs].filter(([rel, how]) => { const skill = skillOf(rel); return how !== "added" && (skill === null || stillShipped.has(skill)); }).map(([rel, how]) => `${rel} (${how})`);
      if (loose.length > 0) {
        this.logger(`[plugin-vendor] '${pluginName}' ${version} no longer ships ${loose.join(", ")}, but what's here isn't what OpenRig shipped there (or is a platform-adjusted copy from before this release); kept in place`);
      }
      const retired = ours.filter((rel) => { const skill = skillOf(rel); return skill === null || !keptSkills.has(skill); });
      if (retired.length > 0 && !this.fs.rename) {
        this.logger(`[plugin-vendor] can't remove ${retired.join(", ")} from '${pluginName}' here (no move available); left in place`);
      } else if (retired.length > 0) {
        const backupDir = nodePath.join(nodePath.dirname(this.userPluginsDir), "backups", "managed-refresh", randomUUID());
        for (const rel of retired) {
          const from = nodePath.join(targetDir, rel), to = nodePath.join(backupDir, rel);
          try { this.fs.mkdirp(nodePath.dirname(to)); this.fs.rename!(from, to); moved.add(rel); }
          catch (error) { this.logger(`[plugin-vendor] couldn't move ${from} (${(error as Error).message}); it stays, and a later start tries again`); }
        }
        // The folders that emptied go too (a whole dropped skill), deepest first; never the copy itself.
        const dirs = new Set([...moved].flatMap((rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
        for (const dir of [...dirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
          const abs = nodePath.join(targetDir, dir);
          try { if (this.fs.rmdir && this.fs.listFiles(abs).length === 0) this.fs.rmdir(abs); }
          catch (error) {
            // Gone already is fine; anything else leaves an empty folder, and says so.
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              this.logger(`[plugin-vendor] couldn't remove the emptied folder ${abs} (${(error as Error).message}); it stays, empty`);
            }
          }
        }
        if (moved.size > 0) this.logger(`[plugin-vendor] '${pluginName}' ${version} no longer ships ${moved.size} file(s) here, unchanged since OpenRig wrote them: moved them to ${backupDir}: ${[...moved].join(", ")}`);
      }
      scanned = true;
    } catch (error) {
      this.logger(`[plugin-vendor] couldn't check '${pluginName}' for files it no longer ships (${(error as Error).message}); left as they are, and a later start tries again`);
    }
    // The record: what this version ships here, and the evidence for OpenRig's retired files still here. Written only when it changes.
    // After a scan that failed, every unmoved file's evidence is kept: a path that then reads as absent may only be unreadable.
    const unresolved: Record<string, { sha256: string; version: string }> = {};
    for (const [rel, kept] of evidence) {
      if (shipped.has(rel) || moved.has(rel)) continue;
      try { if (!scanned || this.fs.exists(nodePath.join(targetDir, rel))) unresolved[rel] = kept; } catch { unresolved[rel] = kept; }
    }
    const record = `${JSON.stringify({ version, files: Object.fromEntries(updates.map(([rel, content]) => [slash(rel), hashContent(content)])),
      ...(Object.keys(unresolved).length > 0 ? { unresolved } : {}) }, null, 1)}\n`;
    try {
      if (!this.fs.exists(recordPath) || this.fs.readFile(recordPath) !== record) {
        this.fs.mkdirp(nodePath.dirname(recordPath));
        // Replaced whole: written beside it, then moved over it, so a failed write leaves the previous record readable.
        if (this.fs.rename) {
          const staged = `${recordPath}.${randomUUID()}.tmp`;
          this.fs.writeFile(staged, record);
          this.fs.rename(staged, recordPath);
        } else {
          this.fs.writeFile(recordPath, record);
        }
      }
    } catch (error) {
      this.logger(`[plugin-vendor] couldn't record what '${pluginName}' ${version} ships at ${recordPath} (${(error as Error).message})`);
    }
  }

  private readJson<T>(path: string): T | null {
    if (!this.fs.exists(path)) return null;
    try { return JSON.parse(this.fs.readFile(path)) as T; } catch { this.logger(`[plugin-vendor] ignoring unreadable ${path}`); return null; }
  }

  /** A plugin file as the fs reads it exactly: bytes when it can, else text. */
  private read(path: string): FileContent {
    return this.fs.readBytes ? this.fs.readBytes(path) : this.fs.readFile(path);
  }

  private write(path: string, content: FileContent): void {
    if (typeof content === "string") this.fs.writeFile(path, content);
    else if (this.fs.writeBytes) this.fs.writeBytes(path, content);
    else this.fs.writeFile(path, Buffer.from(content).toString("utf-8"));
  }

  /** Preserve every replaced file before touching a target, including its version authority. */
  private preserveBeforeRefresh(targetDir: string, updates: Array<[string, FileContent]>): boolean {
    const backupDir = nodePath.join(nodePath.dirname(this.userPluginsDir), "backups", "managed-refresh", randomUUID());
    try {
      for (const [rel, content] of new Map(updates)) {
        const dest = nodePath.join(targetDir, rel);
        if (!this.fs.exists(dest) || hashContent(this.read(dest)) === hashContent(content)) continue;
        const backup = nodePath.join(backupDir, rel);
        this.fs.mkdirp(nodePath.dirname(backup));
        this.fs.copyFileExclusive(dest, backup);
        this.logger(`[plugin-vendor] preserved previous contents of ${dest} at ${backup} before managed refresh`);
      }
      return true;
    } catch (error) {
      this.logger(`[plugin-vendor] preservation failed for ${targetDir}: ${(error as Error).message}; refresh skipped, existing files kept`);
      return false;
    }
  }

  /**
   * Reapply the source file's permission bits to the staged/projected dest. Plain
   * readFile+writeFile (writeFileSync) creates the dest with the process default mode,
   * dropping executable bits on nested plugin helpers (e.g. claude-compaction-restore/
   * scripts/*.mjs, 0755). This vendor-staging hop (assets -> ~/.openrig/plugins) runs
   * UPSTREAM of the adapter CWD projection, so an unfixed mode here strands 0644 in the
   * staged copy that the adapters then faithfully preserve. The owner keeps write
   * permission whatever the source's mode: a read-only install (a Nix store path is
   * 0444) would otherwise leave read-only copies that the next refresh can't write
   * over. No-op when the fs adapter does not expose mode primitives (keeps existing
   * mock-fs callers unaffected).
   */
  private preserveMode(src: string, dest: string): void {
    if (!this.fs.statMode || !this.fs.chmod) return;
    const srcMode = (this.fs.statMode(src) & 0o777) | 0o200;
    if ((this.fs.statMode(dest) & 0o777) !== srcMode) this.fs.chmod(dest, srcMode);
  }

  /** Project one plugin skill into the harness-global skill roots. */
  ensureSkillGlobally(
    pluginName: string,
    skillName: string,
    globalSkillRoots: string[],
  ): void {
    const sourceDir = nodePath.join(
      this.userPluginsDir,
      pluginName,
      "skills",
      skillName,
    );
    if (!this.fs.exists(sourceDir)) {
      throw new Error(
        `Required global seed '${skillName}' is missing from plugin '${pluginName}'`,
      );
    }

    const sourceVersion = this.pluginVersion(nodePath.join(this.userPluginsDir, pluginName));
    this.ensureSkillDirGlobally(sourceDir, skillName, sourceVersion, globalSkillRoots);
  }

  /**
   * Project one skill folder into the harness-global skill roots under `sourceVersion`
   * authority. A target without OpenRig's version marker was installed another way (for
   * example by skills.sh) and is left unchanged, as is one marked equal or newer.
   */
  ensureSkillDirGlobally(
    sourceDir: string,
    skillName: string,
    sourceVersion: string,
    globalSkillRoots: string[],
  ): void {
    if (!this.fs.exists(sourceDir)) {
      throw new Error(`Required global seed '${skillName}' is missing at ${sourceDir}`);
    }
    parseNumericVersion(sourceVersion, `${skillName} source`);
    const files = this.fs.listFiles(sourceDir);
    for (const root of globalSkillRoots) {
      const targetDir = nodePath.join(root, skillName);
      const versionMarker = nodePath.join(targetDir, GLOBAL_VENDOR_VERSION);
      if (this.fs.exists(targetDir)) {
        if (!this.fs.exists(versionMarker)) {
          this.logger(`[plugin-vendor] global skill '${skillName}' at ${targetDir} is unversioned/external authority; leaving it unchanged`);
          continue;
        }
        const targetVersion = this.fs.readFile(versionMarker).trim();
        parseNumericVersion(targetVersion, versionMarker);
        if (compareVersions(sourceVersion, targetVersion) <= 0) {
          this.logger(`[plugin-vendor] global skill '${skillName}' ${targetVersion} is equal/newer than bundled ${sourceVersion}; leaving it unchanged`);
          continue;
        }
      }
      const updates: Array<[string, FileContent]> = files.map(rel => [rel, this.read(nodePath.join(sourceDir, rel))]);
      if (!this.preserveBeforeRefresh(targetDir, [...updates, [GLOBAL_VENDOR_VERSION, `${sourceVersion}\n`]])) continue;
      this.fs.mkdirp(targetDir);
      for (const [relPath, content] of updates) {
        const srcPath = nodePath.join(sourceDir, relPath);
        const destPath = nodePath.join(targetDir, relPath);
        if (
          this.fs.exists(destPath) &&
          hashContent(this.read(destPath)) === hashContent(content)
        ) {
          this.preserveMode(srcPath, destPath);
          continue;
        }
        this.fs.mkdirp(nodePath.dirname(destPath));
        this.write(destPath, content);
        this.preserveMode(srcPath, destPath);
      }
      this.fs.writeFile(versionMarker, `${sourceVersion}\n`);
    }
  }
}

/** <home>/plugin-vendor/<plugin>.files.json: the version that wrote it, what that version ships into the copy (path -> sha256), and the
 *  evidence for OpenRig's retired files a start couldn't move yet (path -> the sha256 and the version that shipped it). */
interface VendorRecord {
  version?: string;
  files?: Record<string, string>;
  unresolved?: Record<string, { sha256: string; version: string }>;
}

/** A plugin file's content: its bytes, or its text from an fs that only reads text. */
type FileContent = string | Uint8Array;

/** The same digest for a text and for its UTF-8 bytes, so a text compare and a byte compare agree. */
function hashContent(content: FileContent): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The daemon's own filesystem for vendoring: files are copied and compared as bytes. */
export function nodePluginVendorFs(): PluginVendorFs {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    writeFile: (p, c) => fs.writeFileSync(p, c, "utf-8"),
    readBytes: (p) => fs.readFileSync(p),
    writeBytes: (p, c) => fs.writeFileSync(p, c),
    copyFileExclusive: (src, dest) => fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL),
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); },
    listFiles: (dir) => {
      const r: string[] = [];
      /** Collect relative file paths recursively. */
      const w = (d: string, pre: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (e.isDirectory()) w(nodePath.join(d, e.name), nodePath.join(pre, e.name));
          else r.push(pre ? nodePath.join(pre, e.name) : e.name);
        }
      };
      w(dir, "");
      return r;
    },
    rename: (from, to) => fs.renameSync(from, to),
    rmdir: (p) => fs.rmdirSync(p),
    isPlainFile: (p) => fs.lstatSync(p).isFile(),
    isLink: (p) => fs.lstatSync(p).isSymbolicLink(),
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, m) => fs.chmodSync(p, m),
  };
}
