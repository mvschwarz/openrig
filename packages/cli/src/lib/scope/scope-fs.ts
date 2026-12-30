// release-0.3.2 slice 12 — filesystem + git helpers shared across
// `rig scope` verbs. Mission/slice discovery, frontmatter parse/write,
// auto-numbering, git mv wrapper. Keeps slice/mission command files
// thin.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { inferCatalogProject, readProjectCatalog, selectRigProject, rigFromSession, ProjectReadError } from "@openrig/daemon/project-catalog";
import { ConfigStore } from "../../config-store.js";

import type {
  MissionInfo,
  SliceInfo,
  SliceState,
} from "./types.js";
import { ScopeCliError } from "./types.js";
import {
  DEFAULT_PROJECT_PREFIX,
  inferMissionDotId,
  nextEscapeBandOrdinal,
} from "./dot-id.js";
import { deriveMissionDependencyGraph, type MissionDependencyGraph } from "./scope-audit.js";

const SLICE_DIRNAME_RE = /^(\d+)-(.+)$/;

// ---------------------------------------------------------------------
// Frontmatter parse + write
// ---------------------------------------------------------------------

/** Split a markdown file into [frontmatter, body]. Returns `[{}, content]`
 *  when no frontmatter delimiter is present. */
export function splitFrontmatter(content: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const opening = /^---[ \t]*\r?\n/.exec(content);
  if (!opening) return { frontmatter: {}, body: content };
  const rest = content.slice(opening[0].length);
  const closing = /(?<=^|\n)---[ \t]*(?:\r?\n|(?![\s\S]))/.exec(rest);
  if (!closing) return { frontmatter: {}, body: content };
  return {
    frontmatter: parseYamlSafely(rest.slice(0, closing.index)),
    body: rest.slice(closing.index + closing[0].length),
  };
}

function parseYamlSafely(raw: string): Record<string, unknown> {
  try {
    const parsed = YAML.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Re-stitch frontmatter + body into a single markdown string. */
export function joinFrontmatter(
  frontmatter: Record<string, unknown>,
  body: string,
): string {
  const yaml = YAML.stringify(frontmatter, { lineWidth: 0 }).trim();
  const trailing = body.startsWith("\n") ? "" : "\n";
  return `---\n${yaml}\n---\n${trailing}${body}`;
}

/** Read + parse frontmatter from a markdown file. Returns `{}` if the
 *  file is missing OR has no frontmatter (graceful for placeholder
 *  missions that pre-date the convention). */
export function readFrontmatter(absPath: string): Record<string, unknown> {
  try {
    return splitFrontmatter(fs.readFileSync(absPath, "utf8")).frontmatter;
  } catch {
    return {};
  }
}

/** The line-based frontmatter reader the daemon's slice indexer applies to a
 *  slice's files (`parseFrontmatter` in packages/daemon/src/domain/slices/slice-indexer.ts):
 *  every line is trimmed at any indentation, `#` lines are skipped, wrapping quotes are
 *  stripped, an inline `#` stays in the value, and the last `status:` line wins. */
function parseIndexerFrontmatter(content: string): Record<string, string> {
  if (!content.startsWith("---")) return {};
  const rest = content.slice(3);
  const endIdx = rest.indexOf("\n---");
  if (endIdx === -1) return {};
  const out: Record<string, string> = {};
  for (const line of rest.slice(0, endIdx).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    let value = trimmed.slice(colonIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** The files the slice indexer merges for a slice's frontmatter, in its merge order:
 *  later files win, so `PROGRESS.md` overrides the node file (`SPEC.md` / `README.md`). */
function indexerFrontmatterFiles(sliceAbsPath: string): string[] {
  const node = resolveNodeFile(sliceAbsPath);
  return [
    path.join(sliceAbsPath, "IMPLEMENTATION-PRD.md"),
    ...(node ? [path.join(sliceAbsPath, path.basename(node))] : []),
    path.join(sliceAbsPath, "PROGRESS.md"),
  ];
}

/** Whether the slice indexer would read a `status` out of this file on its own. */
export function indexerReadsStatusIn(content: string): boolean {
  return Object.prototype.hasOwnProperty.call(parseIndexerFrontmatter(content), "status");
}

/** Read a slice's status back the way the slice indexer does, and name the file that
 *  supplies it. `status` is `null` when no file gives the indexer one. This follows the
 *  indexer's merge (later files win) rather than listing frontmatter shapes up front, so it
 *  reads what every shape actually becomes; a parity test holds it to the real indexer. */
export function readIndexerSliceStatus(sliceAbsPath: string): { status: string | null; file: string | null } {
  let status: string | null = null;
  let file: string | null = null;
  for (const candidate of indexerFrontmatterFiles(sliceAbsPath)) {
    if (!fs.existsSync(candidate)) continue;
    const frontmatter = parseIndexerFrontmatter(fs.readFileSync(candidate, "utf8"));
    if (Object.prototype.hasOwnProperty.call(frontmatter, "status")) {
      status = frontmatter["status"]!;
      file = candidate;
    }
  }
  return { status, file };
}

/** Update specific keys in a markdown file's frontmatter. The writer owns only
 *  those keys in valid mappings, preserving inline comments and unowned bytes.
 *  Invalid mappings retain the legacy line-based update with a warning. Valid
 *  mappings are matched by decoded YAML key identity and spliced by source range;
 *  re-serializing the whole block destroys author quoting, folded scalars,
 *  ordering, and therefore any hash derived before a repair. */
export function updateFrontmatter(
  absPath: string,
  updates: Record<string, unknown>,
): void {
  const original = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf8") : "";
  fs.writeFileSync(absPath, editFrontmatter(original, updates, absPath), "utf8");
}

export function editFrontmatter(original: string, updates: Record<string, unknown>, absPath: string, strict = false): string {
  const opening = /^---[ \t]*\r?\n/.exec(original);
  const rest = original.slice(opening?.[0].length ?? 0);
  const closing = opening && /(?<=^|\n)---[ \t]*(?=\r?\n|(?![\s\S]))/.exec(rest);
  if (!opening || !closing) {
    if (strict && opening) throw new ScopeCliError({ fact: "Frontmatter is not terminated.", consequence: "No progress update was made.", action: "Fix the frontmatter and retry." });
    const yaml = YAML.stringify(updates, { lineWidth: 0 }).trimEnd();
    const newline = original.includes("\r\n") ? "\r\n" : "\n";
    const separator = original.startsWith(newline) ? "" : newline;
    return `---${newline}${yaml}${newline}---${newline}${separator}${original}`;
  }

  const capturedBlock = rest.slice(0, closing.index);
  const originalBlock = capturedBlock.replace(/\r?\n$/, "");
  const blockStart = opening[0].length;
  const blockEnd = blockStart + originalBlock.length;
  const newline = (capturedBlock || opening[0]).endsWith("\r\n") ? "\r\n" : "\n";
  let block: string;
  try {
    block = updateMappedFrontmatter(original.slice(blockStart, blockEnd), updates, newline, absPath);
  } catch (error) {
    if (!(error instanceof ScopeCliError)) throw error;
    if (strict) throw error;
    console.warn(`[warn] ${absPath}: frontmatter isn't valid YAML; using line-based updates. Listing cannot read its fields until the YAML is fixed.`);
    // Start again from the original block, including when a splice removed a used anchor.
    block = updateFrontmatterLines(originalBlock, updates);
    return `---\n${block}\n---` + rest.slice(closing.index + closing[0].length);
  }
  const separator = capturedBlock === "" && block !== "" ? newline : "";
  return original.slice(0, blockStart) + block + separator + original.slice(blockEnd);
}

/** Keep main's line-based update for YAML that cannot use source-range splicing. */
function updateFrontmatterLines(block: string, updates: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const rendered = YAML.stringify({ [key]: value }, { lineWidth: 0 }).trimEnd();
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const keyRe = new RegExp(
      `^${escaped}:[^\\n]*(?:\\n[ \\t]+[^\\n]*|\\n(?=(?:\\n)*[ \\t]+))*`,
      "m",
    );
    const existing = keyRe.exec(block);
    if (existing) {
      block = block.slice(0, existing.index) + rendered + block.slice(existing.index + existing[0].length);
    } else {
      block = block.length > 0 ? `${block}\n${rendered}` : rendered;
    }
  }
  return block;
}

function updateMappedFrontmatter(
  block: string,
  updates: Record<string, unknown>,
  newline: string,
  absPath: string,
): string {
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) continue;
    const mapping = frontmatterMapping(block, absPath);
    const flow = mapping?.flow === true;
    let rendered = YAML.stringify({ [key]: value }, { lineWidth: 0, collectionStyle: flow ? "flow" : "block" }).trimEnd();
    if (flow) rendered = rendered.slice(1, -1).trim();
    const existing = mapping?.items.find((pair) => YAML.isScalar(pair.key) && pair.key.value === key);
    if (existing && YAML.isScalar(existing.key)) {
      const start = existing.srcToken?.start.find((token) => token.type === "explicit-key-ind")?.offset ?? existing.key.range?.[0];
      const end = YAML.isNode(existing.value) ? existing.value.range?.[1] : undefined;
      if (start === undefined || end === undefined) refuseFrontmatterUpdate(absPath);
      const ending = block.slice(start, end).endsWith("\n") ? newline : "";
      block = block.slice(0, start) + rendered + ending + block.slice(end);
    } else if (flow && mapping) {
      const closing = mapping.range?.[1];
      if (closing === undefined || block[closing - 1] !== "}") refuseFrontmatterUpdate(absPath);
      const token = mapping.srcToken;
      const last = token?.type === "flow-collection" ? token.items.at(-1) : undefined;
      const trailingComma = last?.key === undefined && last?.start.some((entry) => entry.type === "comma");
      const separator = mapping.items.length === 0 || trailingComma ? "" : ", ";
      block = block.slice(0, closing - 1) + separator + rendered + block.slice(closing - 1);
    } else {
      block = block.length > 0 ? `${block}${newline}${rendered}` : rendered;
    }
  }
  // Validate before writing; the caller falls back if a replaced anchor is still used.
  frontmatterMapping(block, absPath);
  return block;
}

function frontmatterMapping(block: string, absPath: string) {
  const document = YAML.parseDocument(block, { keepSourceTokens: true });
  if (document.errors.length > 0 || (document.contents !== null && !YAML.isMap(document.contents))) refuseFrontmatterUpdate(absPath);
  try {
    document.toJS();
  } catch {
    refuseFrontmatterUpdate(absPath);
  }
  return document.contents;
}

function refuseFrontmatterUpdate(absPath: string): never {
  throw new ScopeCliError({
    fact: `Frontmatter in ${absPath} cannot be updated as a valid YAML mapping.`,
    consequence: "Authored file bytes were not changed.",
    action: "Correct invalid YAML, duplicate keys, or unresolved aliases before retrying.",
  });
}

// ---------------------------------------------------------------------
// Mission discovery
// ---------------------------------------------------------------------

/**
 * The typed `workspace.slices_root` setting, when it is a readable directory;
 * null when it is unset or unreadable. The fallback every command resolves to
 * when the caller names no workspace of its own.
 */
export function configuredMissionsRoot(configPath?: string): string | null {
  const configured = new ConfigStore(configPath).get("workspace.slices_root") as string;
  if (configured && fs.existsSync(configured) && fs.statSync(configured).isDirectory()) return configured;
  return null;
}

/**
 * The project's missions root: project.yaml's optional `missions.root` when it is a relative path inside the
 * project, else the conventional `missions`. Null when it resolves outside the project. Work positions and
 * mission creation both use it, so they agree on where a project's missions live.
 */
export function projectMissionsRoot(
  projectRoot: string,
  projectManifest: Record<string, unknown> | null,
  warnings: string[],
): string | null {
  let missionsRel = "missions";
  const missions = projectManifest?.["missions"];
  const root = missions !== null && typeof missions === "object" && !Array.isArray(missions)
    ? (missions as Record<string, unknown>)["root"]
    : undefined;
  if (root !== undefined) {
    if (typeof root === "string" && !path.isAbsolute(root) && !root.split(/[\\/]/).includes("..")) {
      missionsRel = root;
    } else {
      warnings.push("project.yaml: optional missions.root must be a relative path inside the project; kept the conventional missions root");
    }
  }
  const missionsRoot = path.resolve(projectRoot, missionsRel);
  const rel = path.relative(projectRoot, missionsRoot);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`)) ? missionsRoot : null;
}

/** {@link projectMissionsRoot} for the project.yaml at `projectRoot`, when there is one. */
export function readProjectMissionsRoot(projectRoot: string, warnings: string[]): string | null {
  const projectManifestPath = path.join(projectRoot, "project.yaml");
  let projectManifest: Record<string, unknown> | null = null;
  if (fs.existsSync(projectManifestPath)) {
    try {
      const value = YAML.parse(fs.readFileSync(projectManifestPath, "utf8")) as unknown;
      if (value !== null && typeof value === "object" && !Array.isArray(value)) projectManifest = value as Record<string, unknown>;
      else warnings.push(`${projectManifestPath} must contain a YAML object; kept the conventional missions root`);
    } catch (err) {
      warnings.push(`${projectManifestPath} is not valid YAML: ${(err as Error).message}; kept the conventional missions root`);
    }
  }
  return projectMissionsRoot(projectRoot, projectManifest, warnings);
}

/** The project.yaml at `dir` as an object, or null when there's none or it doesn't parse. */
function readProjectManifest(dir: string): Record<string, unknown> | null {
  try {
    const value = YAML.parse(fs.readFileSync(path.join(dir, "project.yaml"), "utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** The nearest project.yaml at or above `from`, as its folder, or null. */
function nearestProjectRoot(from: string): string | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "project.yaml"))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** The project that declares `missionsRoot`: the nearest project.yaml at or above it, when its missions root is that
 *  folder. */
function owningProject(missionsRoot: string): { root: string; manifest: Record<string, unknown> | null } | null {
  const target = path.resolve(missionsRoot);
  const root = nearestProjectRoot(target);
  if (!root) return null;
  const manifest = readProjectManifest(root);
  return projectMissionsRoot(root, manifest, []) === target ? { root, manifest } : null;
}

const PROJECT_ID_PREFIX_RE = /^[A-Z]{2,3}$/;

/** The dot-ID prefix for missions minted in `missionsRoot`: its project.yaml's optional `scope.idPrefix` (2-3 uppercase
 *  letters, such as OPS), so a project nested in another workspace doesn't repeat that workspace's ids. Absent, or
 *  invalid (with a warning): OPR, as before. */
export function projectIdPrefix(missionsRoot: string, warnings: string[] = []): string {
  const owner = owningProject(missionsRoot);
  const scope = owner?.manifest?.["scope"];
  const value = scope !== null && typeof scope === "object" && !Array.isArray(scope)
    ? (scope as Record<string, unknown>)["idPrefix"]
    : undefined;
  if (value === undefined) return DEFAULT_PROJECT_PREFIX;
  if (typeof value === "string" && PROJECT_ID_PREFIX_RE.test(value)) return value;
  warnings.push(`${path.join(owner!.root, "project.yaml")}: optional scope.idPrefix must be 2-3 uppercase letters (such as OPS); kept ${DEFAULT_PROJECT_PREFIX}`);
  return DEFAULT_PROJECT_PREFIX;
}

/** The missions root of the project that encloses the one declaring `missionsRoot` (the next project.yaml above it), or
 *  null when there's none. */
export function enclosingMissionsRoot(missionsRoot: string): string | null {
  const owner = owningProject(missionsRoot);
  if (!owner || path.dirname(owner.root) === owner.root) return null;
  const root = nearestProjectRoot(path.dirname(owner.root));
  if (!root) return null;
  const missions = projectMissionsRoot(root, readProjectManifest(root), []);
  return missions && missions !== path.resolve(missionsRoot) ? missions : null;
}

/** Locate the missions root from an explicit workspace override or the typed
 * `workspace.slices_root` setting. No cwd walk: discovery may enumerate
 * candidates, but selection comes from configuration. */
export function resolveMissionsRoot(opts: {
  override?: string | null;
  cwd?: string;
  configPath?: string;
  /** An absolute slice is an explicit target, so it keeps the previous workspace resolution. */
  targetPath?: string;
  /** Mission creation may create a new missions tree within an existing project. */
  allowMissingProjectMissions?: boolean;
  /**
   * Fail instead of falling back to the configured root when an explicit
   * override (`--workspace` or OPENRIG_WORK_ROOT) names no missions tree.
   * A caller that writes to the root it resolved wants the refusal: the silent
   * fallback would operate on a tree the caller never named (#995).
   */
  strictOverride?: boolean;
  /** A mission named by its absolute path is an explicit target: no other-project lines, selection unchanged. */
  quietOtherProjects?: boolean;
} = {}): string {
  const cwd = opts.cwd ?? process.cwd();
  // Which one named it matters for the refusal below: dropping --workspace does
  // not clear OPENRIG_WORK_ROOT, so the two need different remedies.
  const fromFlag = opts.override ?? null;
  const fromOverride = fromFlag ?? process.env.OPENRIG_WORK_ROOT;
  if (fromOverride) {
    const candidate = path.isAbsolute(fromOverride) ? fromOverride : path.resolve(cwd, fromOverride);
    const missions = path.join(candidate, "missions");
    const hasMissionsChild = fs.existsSync(missions) && fs.statSync(missions).isDirectory();
    // A named workspace reads the missions.root its project.yaml declares, where mission creation writes;
    // a named missions folder is read as is. A project root that happens to be called missions is still a project.
    if (hasMissionsChild || path.basename(candidate) !== "missions" || fs.existsSync(path.join(candidate, "project.yaml"))) {
      const declared = readProjectMissionsRoot(candidate, []);
      if (declared && fs.existsSync(declared) && fs.statSync(declared).isDirectory()) return declared;
    }
    if (hasMissionsChild) return missions;
    if (path.basename(candidate) === "missions" && fs.existsSync(candidate)) return candidate;
    if (opts.strictOverride) {
      const source = fromFlag === null ? "OPENRIG_WORK_ROOT" : "--workspace";
      throw new ScopeCliError({
        fact: `The workspace named by ${source} has no missions tree: neither ${missions} nor ${candidate} is a readable directory.`,
        consequence: "Nothing was written; the configured workspace was NOT used as a fallback.",
        action: fromFlag === null
          ? "Correct OPENRIG_WORK_ROOT to a workspace whose missions/ directory exists, or unset it to use the configured workspace."
          : "Point --workspace at a workspace whose missions/ directory exists, or drop the flag — note that an OPENRIG_WORK_ROOT in the environment still applies once the flag is gone.",
      });
    }
  }
  if (!fromOverride && !(opts.targetPath && path.isAbsolute(opts.targetPath))) {
    const rig = rigFromSession(process.env.OPENRIG_SESSION_NAME);
    if (rig) {
      try {
        const config = new ConfigStore(opts.configPath);
        const selected = selectRigProject(String(config.get("workspace.catalog_path")), rig);
        if (selected) {
          const manifestPath = path.join(selected.root, "project.yaml");
          if (fs.existsSync(manifestPath)) {
            let manifest: unknown;
            try { manifest = YAML.parse(fs.readFileSync(manifestPath, "utf8")); }
            catch (error) {
              throw new ScopeCliError({ fact: `Cannot read ${manifestPath}: ${(error as Error).message}`, consequence: "No project was selected.", action: "Correct the project manifest or select a workspace explicitly." });
            }
            const fields = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest as Record<string, any> : null;
            if (!fields) throw new ScopeCliError({ fact: `${manifestPath} must be a YAML object.`, consequence: "No project was selected.", action: "Correct the project manifest or select a workspace explicitly." });
            const declared = fields.id ?? fields.metadata?.id;
            if (declared && declared !== selected.id) throw new ScopeCliError({ fact: `Catalog project '${selected.id}' conflicts with project identity '${declared}'.`, consequence: "No project was selected.", action: "Correct the project identity or select a workspace explicitly." });
          }
          const warnings: string[] = [];
          const root = readProjectMissionsRoot(selected.root, warnings);
          for (const warning of warnings) console.error(`warning: ${warning}`);
          if (!root || (fs.existsSync(root) ? !fs.statSync(root).isDirectory() : !opts.allowMissingProjectMissions)) throw new ScopeCliError({
            fact: `Project '${selected.id}' selected by rig '${rig}' has no readable missions root.`,
            consequence: "The command did not use the shared workspace.",
            action: "Create its missions tree or select a workspace explicitly.",
          });
          console.error(`Project ${selected.id}: ${selected.root} (selected by rig ${rig})`);
          return root;
        }
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        console.error(`warning: rig project selection failed: ${problem}; using configured workspace. Fix the catalog or select a workspace explicitly with --workspace or OPENRIG_WORK_ROOT.`);
      }
    }
  }
  const configured = configuredMissionsRoot(opts.configPath);
  if (configured) {
    if (!fromOverride && !(opts.targetPath && path.isAbsolute(opts.targetPath))) {
      console.error(`Project unbound: ${configured} (configured missions root)`);
      if (!opts.quietOtherProjects) for (const line of otherProjectLines(configured, cwd, opts.configPath)) console.error(line);
    }
    return configured;
  }
  throw new ScopeCliError({
    fact: `Configured workspace.slices_root is not a readable directory: ${(new ConfigStore(opts.configPath).get("workspace.slices_root") as string) || "(unset)"}.`,
    consequence: "No mission tree to operate on.",
    action: "Set workspace.slices_root with `rig config set`, or pass --workspace /path/to/your/workspace.",
  });
}

// ---------------------------------------------------------------------
// Other catalogued projects
// ---------------------------------------------------------------------

/** A project in the workspace catalog, with the missions root its project.yaml declares. `unreadable`: its root is
 *  there but can't be reached, so its missions root is unknown (""). */
interface CatalogProject { id: string; root: string; missionsRoot: string; unreadable?: true }

/** Whether `file` exists: false only when it's really not there; any other failure (no access, an I/O error) throws,
 *  so an unreachable file never reads as an absent one. */
function presentOrThrow(file: string): boolean {
  try { fs.statSync(file); return true; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function samePath(a: string, b: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/**
 * The projects in the workspace catalog (`workspace.catalog_path`, the catalog work-install and rig selection read)
 * other than the one whose missions root is `selectedRoot`, each with its missions root. Nothing else is scanned.
 * `problem` says why the catalog couldn't be read, so an unread catalog never reads as one with nothing else in it.
 */
function otherCatalogProjects(selectedRoot: string, configPath?: string): { catalogPath: string; projects: CatalogProject[]; problem: string | null } {
  const configured = String(new ConfigStore(configPath).get("workspace.catalog_path") ?? "");
  const catalogPath = configured ? path.resolve(configured) : "";
  let entries: Array<{ id: string; root: string }> | null;
  try {
    entries = catalogPath ? readProjectCatalog(catalogPath) : null;
    // The reader takes a catalog it can't reach for an absent one: only a catalog that's really not there lists nothing.
    if (entries === null && catalogPath) fs.statSync(catalogPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return { catalogPath, projects: [], problem: (error as Error).message };
    entries = null;
  }
  const projects: CatalogProject[] = [];
  for (const entry of entries ?? []) {
    const root = path.resolve(path.dirname(catalogPath), entry.root);
    let isDirectory = false;
    try { isDirectory = fs.statSync(root).isDirectory(); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      // There, but not reachable: kept as unreadable, never dropped as if it weren't catalogued.
      projects.push({ id: entry.id, root, missionsRoot: "", unreadable: true });
      continue;
    }
    if (!isDirectory) continue;
    const missionsRoot = readProjectMissionsRoot(root, []);
    if (!missionsRoot || samePath(missionsRoot, selectedRoot)) continue;
    projects.push({ id: entry.id, root, missionsRoot });
  }
  return { catalogPath, projects, problem: null };
}

/** The other catalogued projects that have a mission named `name` (a bare name, as a `<mission>` argument is), and the
 *  ids of those that couldn't be checked (their root or missions can't be read), so a partial answer says it's partial. */
export function missionsNamedElsewhere(missionsRoot: string, name: string, configPath?: string): {
  catalogPath: string;
  found: Array<CatalogProject & { missionPath: string }>;
  unchecked: string[];
  problem: string | null;
} {
  if (!name || name === "." || name === ".." || path.basename(name) !== name) return { catalogPath: "", found: [], unchecked: [], problem: null };
  const { catalogPath, projects, problem } = otherCatalogProjects(missionsRoot, configPath);
  const found: Array<CatalogProject & { missionPath: string }> = [];
  const unchecked: string[] = [];
  for (const project of projects) {
    if (project.unreadable) { unchecked.push(project.id); continue; }
    const missionPath = path.join(project.missionsRoot, name);
    try {
      if (NODE_FILE_PRECEDENCE.some((file) => presentOrThrow(path.join(missionPath, file)))) found.push({ ...project, missionPath });
    } catch {
      unchecked.push(project.id);
    }
  }
  return { catalogPath, found, unchecked, problem };
}

/** The sentence for catalogued projects whose missions couldn't be checked, or "" when there are none. */
export function uncheckedProjectsSentence(unchecked: string[]): string {
  if (unchecked.length === 0) return "";
  return unchecked.length === 1
    ? `Project ${unchecked[0]} couldn't be checked: its missions aren't readable.`
    : `Projects ${listWords(unchecked)} couldn't be checked: their missions aren't readable.`;
}

/** The command that shows mission `name` in `project`. A name that starts with "-" follows "--", so it isn't read as an option. */
export function showMissionIn(project: { root: string }, name: string): string {
  return `rig scope --workspace ${shellWord(project.root)} mission show ${name.startsWith("-") ? "-- " : ""}${shellWord(name)}`;
}

/** "a", "a and b", "a, b and c". */
function listWords(words: string[]): string {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * What to add to a refusal for mission `name`, which isn't under `missionsRoot`: where other catalogued projects have
 * it (a sentence for the fact, which `lead` starts) and the --workspace option that selects each (the action); or, when
 * the catalog couldn't be read, a sentence for the action saying so. Null when there is nothing to add. It never
 * picks a project.
 */
function missionElsewhere(missionsRoot: string, name: string, lead: string): { fact?: string; action: string } | null {
  const { catalogPath, found, unchecked, problem } = missionsNamedElsewhere(missionsRoot, name);
  const partial = uncheckedProjectsSentence(unchecked);
  if (found.length === 1) {
    return {
      fact: `${lead} in catalogued project ${found[0]!.id}: ${found[0]!.missionPath}.${partial ? ` ${partial}` : ""}`,
      action: `Select that project with the parent --workspace option and run the command again, for example: ${showMissionIn(found[0]!, name)}`,
    };
  }
  if (found.length > 1) {
    return {
      fact: `Catalogued projects ${listWords(found.map((project) => project.id))} each have a mission named ${name}: ${found.map((project) => project.missionPath).join("; ")}.${partial ? ` ${partial}` : ""}`,
      action: `Select the one you mean with the parent --workspace option and run the command again: ${found.map((project) => `${showMissionIn(project, name)} (${project.id})`).join(", or ")}`,
    };
  }
  if (problem) return { action: `The project catalog (${catalogPath}) could not be read, so other projects were not checked: ${problem}` };
  return partial ? { action: partial } : null;
}

/** The refusal for mission `name` not found under `missionsRoot`, naming any other catalogued project that has it. */
export function missionNotFoundError(
  missionsRoot: string, name: string, base: { fact: string; consequence: string; action: string }, lead = "It is",
): ScopeCliError {
  const elsewhere = missionElsewhere(missionsRoot, name, lead);
  if (!elsewhere) return new ScopeCliError(base);
  return new ScopeCliError({
    fact: elsewhere.fact ? `${base.fact} ${elsewhere.fact}` : base.fact,
    consequence: base.consequence,
    action: elsewhere.fact ? elsewhere.action : `${base.action} ${elsewhere.action}`,
  });
}

/** Mission folders (with a node file) directly under `missionsRoot`: 0 when there's no such folder, null when the folder
 *  is there but can't be read, so an unknown count never reads as none. */
function countMissions(missionsRoot: string): number | null {
  // A folder that can be listed but not entered throws here, rather than reading as a folder with no node file.
  try {
    return fs.readdirSync(missionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && NODE_FILE_PRECEDENCE.some((name) => presentOrThrow(path.join(missionsRoot, entry.name, name)))).length;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

/** The catalogued project work-install would pick for `cwd` by its working directory (the deepest root holding it). */
function projectHoldingCwd(catalogPath: string, cwd: string): string | null {
  try {
    const found = inferCatalogProject(catalogPath, new ProjectReadError("project_required", "no project holds the working directory"), { cwd }, []);
    return found.selectedBy === "cwd" ? found.id : null;
  } catch {
    return null;
  }
}

/** For a command that used the configured default root: one line for each other catalogued project, with the option
 *  that selects it, so work filed there isn't mistaken for absent. */
function otherProjectLines(selectedRoot: string, cwd: string, configPath?: string): string[] {
  const { catalogPath, projects, problem } = otherCatalogProjects(selectedRoot, configPath);
  if (problem) return [`warning: the project catalog (${catalogPath}) could not be read, so other catalogued projects are not listed: ${problem}`];
  if (projects.length === 0) return [];
  const here = projectHoldingCwd(catalogPath, cwd);
  return projects.map((project) => {
    const where = project.id === here ? ["the working directory is inside it"] : [];
    // A project whose root or missions tree can't be reached, or that has no missions tree yet, gets no select command: the
    // listing command falls back to the configured root when it can't see the tree, so it would list another project's missions.
    let tree: boolean | null;
    try { tree = project.unreadable ? null : presentOrThrow(project.missionsRoot); } catch { tree = null; }
    if (tree !== true) {
      const state = tree === false ? "no missions tree yet" : "missions not readable";
      return `Also catalogued, not used here: project ${project.id} at ${project.root} (${[state, ...where].join("; ")}).`;
    }
    const count = countMissions(project.missionsRoot);
    const missions = count === null ? "missions not readable" : `${count === 0 ? "no" : count} mission${count === 1 ? "" : "s"}`;
    return `Also catalogued, not used here: project ${project.id} at ${project.root} (${[missions, ...where].join("; ")}). Select it with: rig scope --workspace ${shellWord(project.root)} mission ls`;
  });
}

/**
 * The authored contract file at a work node, most-preferred first.
 *
 * `SPEC.md` is the current name; `README.md` is the legacy one and stays valid indefinitely. There
 * is no migration: dormant missions and historical proof receipts are README-backed and must keep
 * resolving untouched. A node carrying both is not an error here — SPEC.md wins and `scope audit`
 * advises about the second file.
 */
export const NODE_FILE_PRECEDENCE = ["SPEC.md", "README.md"] as const;

/** Current mission notes name followed by the indefinitely-readable legacy name. */
export const NOTES_FILE_PRECEDENCE = ["NOTES.md", "MISSION_NOTES.md"] as const;

export interface NotesFileResolution {
  path: string;
  name: (typeof NOTES_FILE_PRECEDENCE)[number];
}

/** Resolve the first readable mission notes file, preferring the current name. */
export function resolveNotesFile(absPath: string): NotesFileResolution | null {
  for (const name of NOTES_FILE_PRECEDENCE) {
    const candidate = path.join(absPath, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.R_OK);
      return { path: candidate, name };
    } catch {
      // Missing, unreadable, and non-file candidates all fall through to the next name.
    }
  }
  return null;
}

/**
 * Resolve a work node's authored contract file, or null when the directory declares no node.
 *
 * Null is the "not a declared mission/slice" signal every caller already keys on — this changes
 * WHICH filenames count, never what absence means.
 */
export function resolveNodeFile(absPath: string): string | null {
  for (const name of NODE_FILE_PRECEDENCE) {
    const candidate = path.join(absPath, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** List mission folders under the missions root. A mission is any
 *  top-level folder containing an authored node file (SPEC.md, or legacy
 *  README.md). Directories with
 *  neither are skipped — they represent scratch/junk, not declared missions. */
export function listMissions(missionsRoot: string): MissionInfo[] {
  if (!fs.existsSync(missionsRoot)) return [];
  const entries = fs.readdirSync(missionsRoot, { withFileTypes: true });
  const out: MissionInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const absPath = path.join(missionsRoot, entry.name);
    const readmePath = resolveNodeFile(absPath);
    const hasReadme = readmePath !== null;
    if (!hasReadme) continue;
    const frontmatter = readFrontmatter(readmePath);
    const id = pickIdFromFrontmatter(frontmatter);
    out.push(withSliceCounts({ name: entry.name, absPath, readmePath, frontmatter, id }));
  }
  // Stable order: by mission name.
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** The mission with each of its slices counted once, by its standing (the same one `slice ls` filters on). */
function withSliceCounts(base: Omit<MissionInfo, "activeSliceCount" | "shippedSliceCount" | "closedSliceCount">): MissionInfo {
  const mission: MissionInfo = { ...base, activeSliceCount: 0, shippedSliceCount: 0, closedSliceCount: 0 };
  for (const { standing } of slicesWithStanding(mission)) {
    if (standing === "active") mission.activeSliceCount++;
    else if (standing === "shipped") mission.shippedSliceCount++;
    else mission.closedSliceCount++;
  }
  return mission;
}

function pickIdFromFrontmatter(fm: Record<string, unknown>): string | null {
  const candidate = fm.id ?? fm.dotId;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

/** Resolve a mission by name OR path relative to the missions root.
 *  Throws ScopeCliError on miss OR when the directory exists but lacks an
 *  authored node file. Node-less dirs are scratch/junk, not declared missions,
 *  so mutation commands must not silently target them. */
export function findMission(missionsRoot: string, identifier: string): MissionInfo {
  const candidates = [
    path.join(missionsRoot, identifier),
    path.isAbsolute(identifier) ? identifier : path.resolve(missionsRoot, identifier),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      if (resolveNodeFile(candidate) === null) {
        throw new ScopeCliError({
          fact: `Directory "${identifier}" exists at ${candidate} but contains no ${NODE_FILE_PRECEDENCE.join(" or ")}.`,
          consequence: "It is not a declared mission. Command did not run.",
          action: "Create it as a mission with: rig scope mission create " + identifier + ". Or add a SPEC.md if the folder is intended to be a mission.",
        });
      }
      return buildMissionInfo(missionsRoot, candidate);
    }
  }
  throw missionNotFoundError(missionsRoot, identifier, {
    fact: `Mission "${identifier}" not found under ${missionsRoot}.`,
    consequence: "Command did not run.",
    action: "List available missions with: rig scope mission ls. "
      + "For a mission in another workspace, such as a catalog project, select its tree with the parent option: rig scope --workspace <project root> mission <verb> <mission>",
  });
}

function buildMissionInfo(missionsRoot: string, absPath: string): MissionInfo {
  const readmePath = resolveNodeFile(absPath);
  const frontmatter = readmePath ? readFrontmatter(readmePath) : {};
  return withSliceCounts({ name: path.basename(absPath), absPath, readmePath, frontmatter, id: pickIdFromFrontmatter(frontmatter) });
}

// ---------------------------------------------------------------------
// Slice discovery
// ---------------------------------------------------------------------

/** What listing a mission's slices needs, so a folder can be listed before it has a node file. */
type MissionLocation = Pick<MissionInfo, "name" | "absPath">;

export function listSlices(
  mission: MissionLocation,
  state: SliceState,
): SliceInfo[] {
  return slicesWithStanding(mission)
    .filter(({ standing }) => state === "all" || standing === state)
    .map(({ slice }) => slice);
}

/** Where a slice stands. In closed/, it's closed. In place: shipped (or done) is delivered; a closed or superseded
 *  status, or a superseded or retired stage, is an exit, so closed; anything else, blocked work included, is active. */
export function sliceStanding(slice: SliceInfo, inClosedFolder: boolean): Exclude<SliceState, "all"> {
  if (inClosedFolder) return "closed";
  const status = (slice.status ?? "").toLowerCase();
  const stage = typeof slice.frontmatter.stage === "string" ? slice.frontmatter.stage.toLowerCase() : "";
  if (status === "done" || status.startsWith("shipped")) return "shipped";
  if (status.startsWith("closed") || status === "superseded" || stage === "superseded" || stage === "retired") return "closed";
  return "active";
}

/** Every slice in the mission (slices/ and closed/), in order, each with its standing. */
function slicesWithStanding(mission: MissionLocation): Array<{ slice: SliceInfo; standing: Exclude<SliceState, "all"> }> {
  const out: Array<{ slice: SliceInfo; standing: Exclude<SliceState, "all"> }> = [];
  for (const [folder, inClosedFolder] of [["slices", false], ["closed", true]] as const) {
    const root = path.join(mission.absPath, folder);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SLICE_DIRNAME_RE.test(entry.name)) continue;
      const slice = buildSliceInfo(mission, root, entry.name);
      out.push({ slice, standing: sliceStanding(slice, inClosedFolder) });
    }
  }
  out.sort((a, b) => (a.slice.nn ?? Number.MAX_SAFE_INTEGER) - (b.slice.nn ?? Number.MAX_SAFE_INTEGER) || a.slice.name.localeCompare(b.slice.name));
  return out;
}

/** Read the advisory sibling-ordering graph for one mission. Unknown, stale,
 * malformed, or cross-parent edges are reported and ignored: the graph is a
 * sequencing hint, never a gate or a traversal pointer. */
export function buildMissionDependencyGraph(mission: MissionInfo): MissionDependencyGraph {
  const all = listSlices(mission, "all");
  const activePaths = new Set(listSlices(mission, "active").map((slice) => slice.absPath));
  return deriveMissionDependencyGraph({
    mission: { id: mission.id, name: mission.name, dependsOn: mission.frontmatter.depends_on },
    slices: all.map((slice) => ({
      id: slice.id,
      name: slice.name,
      dependsOn: slice.frontmatter.depends_on,
      active: activePaths.has(slice.absPath),
    })),
  });
}

function buildSliceInfo(mission: MissionLocation, sliceRoot: string, dirName: string): SliceInfo {
  const m = SLICE_DIRNAME_RE.exec(dirName);
  const nn = m ? Number(m[1]) : null;
  const slug = m ? m[2]! : null;
  const absPath = path.join(sliceRoot, dirName);
  const readmePath = resolveNodeFile(absPath);
  const frontmatter = readmePath ? readFrontmatter(readmePath) : {};
  const id = pickIdFromFrontmatter(frontmatter);
  const status = typeof frontmatter.status === "string" ? (frontmatter.status as string).toLowerCase() : null;
  return {
    name: dirName,
    absPath,
    readmePath,
    frontmatter,
    nn,
    slug,
    missionName: mission.name,
    id,
    status,
  };
}

/** Resolve a slice path (absolute, relative-to-substrate, or
 *  relative-to-mission) into a SliceInfo. */
export function findSlice(
  missionsRoot: string,
  slicePath: string,
  hintMission?: string | null,
): SliceInfo {
  // Only a bare name with a mission hint can fall through an unrelated
  // directory. Explicit paths keep their existing refusal and precedence.
  const hintedName = Boolean(hintMission) && slicePath !== "" &&
    slicePath !== "." && slicePath !== ".." &&
    !path.isAbsolute(slicePath) && path.basename(slicePath) === slicePath;
  let firstContextError: ScopeCliError | null = null;
  const candidates: string[] = [];
  if (path.isAbsolute(slicePath)) {
    candidates.push(slicePath);
  } else {
    candidates.push(path.resolve(missionsRoot, "..", slicePath));
    candidates.push(path.resolve(missionsRoot, slicePath));
    if (hintMission) {
      candidates.push(path.join(missionsRoot, hintMission, "slices", slicePath));
      candidates.push(path.join(missionsRoot, hintMission, "closed", slicePath));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      // Walk up to find the owning mission.
      const owningMissionPath = findOwningMission(missionsRoot, candidate);
      if (!owningMissionPath) {
        const workspace = workspaceHoldingSlice(missionsRoot, candidate);
        const error = new ScopeCliError({
          fact: `Slice path "${slicePath}" resolved to ${candidate} but no parent mission was found.`,
          consequence: "Cannot determine mission context for this slice.",
          action: workspace
            ? `The slice is in another workspace's missions tree (${workspace.missionsRoot}), not under ${missionsRoot}. `
              + `Select that tree with the parent --workspace option, for example: rig scope --workspace ${quoteArg(workspace.option)} slice <verb> ${quoteArg(slicePath)}`
            : "Ensure the slice lives under <missionsRoot>/<mission>/{slices,closed}/. "
              + "For a slice in another workspace, such as a catalog project, select its tree with the parent option: rig scope --workspace <project root> slice <verb> <slice-path>",
        });
        if (!hintedName) throw error;
        firstContextError ??= error;
        continue;
      }
      const mission = buildMissionInfo(missionsRoot, owningMissionPath);
      // The directory and the name both come from the resolved path, so `<slice>/.` and `<slice>/sub/..` select the slice.
      const resolved = path.resolve(candidate);
      return buildSliceInfo(mission, path.dirname(resolved), path.basename(resolved));
    }
  }
  if (firstContextError) throw firstContextError;
  const base = {
    fact: `Slice "${slicePath}" not found.`,
    consequence: "Command did not run.",
    action: "Check the path. List slices in a mission with: rig scope slice ls --mission <name>",
  };
  // A hinted mission this tree doesn't have may be another catalogued project's.
  if (hintMission && resolveNodeFile(path.join(missionsRoot, hintMission)) === null) {
    throw missionNotFoundError(missionsRoot, hintMission, base, `Mission ${hintMission} is`);
  }
  throw new ScopeCliError(base);
}

/** POSIX single-quoting for a path shown in a command. */
function quoteArg(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** A command word as typed: bare when the shell reads it as is, else single-quoted. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : quoteArg(value);
}

/**
 * For a slice directory the selected missions root does not hold, the --workspace value that
 * selects the nearest missions tree that does: the project root when that resolves to the tree,
 * else the missions folder itself. Each value is checked with resolveMissionsRoot, so the named
 * option is one that works. Null when no ancestor is a readable missions tree.
 */
function workspaceHoldingSlice(selectedRoot: string, sliceDir: string): { option: string; missionsRoot: string } | null {
  const selected = path.resolve(selectedRoot);
  const target = path.resolve(sliceDir);
  for (let root = path.dirname(target); root !== path.dirname(root); root = path.dirname(root)) {
    if (root === selected || !walkToMission(root, target)) continue;
    for (const option of [path.dirname(root), root]) {
      try {
        if (path.resolve(resolveMissionsRoot({ override: option, strictOverride: true })) === root) return { option, missionsRoot: root };
      } catch {
        // Not a workspace for this tree; try the next form.
      }
    }
  }
  return null;
}

function findOwningMission(missionsRoot: string, slicePath: string): string | null {
  // path.dirname never ends in a separator, so compare against the normalized root
  // (a configured or --workspace root may be written as `/w/missions/`); resolve the
  // slice the same way so a relative root and a relative candidate stay comparable.
  // A path that leaves the root, such as `<root>/../other/m1/slices/x`, then falls back
  // to the walk as written, where it reads as before.
  return walkToMission(path.resolve(missionsRoot), path.resolve(slicePath)) ?? walkToMission(missionsRoot, slicePath);
}

function walkToMission(root: string, slicePath: string): string | null {
  let dir = path.dirname(slicePath);
  while (dir.startsWith(root) && dir !== root) {
    if (path.dirname(dir) === root) return dir;
    dir = path.dirname(dir);
  }
  return null;
}

// ---------------------------------------------------------------------
// Auto-numbering
// ---------------------------------------------------------------------

export { tryClaimSliceNN } from "./slice-claims.js";

/** Find the next available NN for a mission's slices/ folder. Scans
 *  BOTH slices/ AND closed/, including ordinal claims, so numbers are never reused (§3.2).
 *  A sibling's recorded ID need not end in its folder number, and the new slice's ID ends in
 *  the number returned here, so the number at the end of each recorded ID counts too.
 *  An ID ending in ten or more digits is not counted, as a long enough one cannot be incremented,
 *  but the number returned is never one that a recorded ID already ends in. When there is no safe
 *  integer left to return, it throws. */
export function nextSliceNN(missionAbsPath: string): number {
  const { recorded, folders, claims } = sliceNumbers(missionAbsPath);
  let max = 0;
  for (const tail of recorded) {
    if (tail.length <= 9) max = Math.max(max, Number(tail));
  }
  for (const n of [...folders, ...claims]) {
    if (Number.isFinite(n) && n > max) max = n;
  }
  let next = max + 1;
  // Past the safe integers next++ can stop advancing, so neither the loop nor the result may go there.
  while (Number.isSafeInteger(next) && recorded.has(String(next))) next++;
  if (!Number.isSafeInteger(next)) {
    throw new ScopeCliError({
      fact: `No safe slice number is left in mission "${path.basename(missionAbsPath)}".`,
      consequence: "Nothing was changed.",
      action: "Renumber the slice folder, claim or ID that ends in a very long number.",
    });
  }
  return next;
}

/** Whether a slice folder or a recorded ID already has this number. A create asks while it holds
 *  the claim, so a number taken since its count (by hand, or by a move) is not used. */
export function isSliceNNTaken(missionAbsPath: string, nn: number): boolean {
  const { recorded, folders } = sliceNumbers(missionAbsPath);
  return folders.has(nn) || recorded.has(String(nn));
}

/** What a mission's slices hold now: the number ending each recorded ID, the number of each
 *  folder under slices/ and closed/, and the number of each ordinal claim. */
function sliceNumbers(missionAbsPath: string): { recorded: Set<string>; folders: Set<number>; claims: Set<number> } {
  const recorded = new Set<string>();
  const folders = new Set<number>();
  const claims = new Set<number>();
  for (const { id } of listSlices({ name: path.basename(missionAbsPath), absPath: missionAbsPath }, "all")) {
    const tail = id === null ? null : /\.(\d+)$/.exec(id);
    if (tail) recorded.add(tail[1]!);
  }
  for (const subdir of ["slices", "closed"]) {
    const root = path.join(missionAbsPath, subdir);
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      const marker = subdir === "slices" ? /^\.nn-(\d+)$/.exec(entry.name) : null;
      if (marker) claims.add(Number(marker[1]));
      const folder = !marker && entry.isDirectory() ? SLICE_DIRNAME_RE.exec(entry.name) : null;
      if (folder) folders.add(Number(folder[1]));
    }
  }
  return { recorded, folders, claims };
}

/** Mint or read the dot-ID for a mission. If the mission's README has
 *  an `id:` field, return it. Otherwise infer from the folder name
 *  (release-X.Y.Z → <PFX>.X.Y.Z; otherwise escape band), with the
 *  project's prefix (projectIdPrefix; OPR unless declared). */
export function ensureMissionId(
  mission: MissionInfo,
  missionsRoot: string,
): string {
  if (mission.id) return mission.id;
  const prefix = projectIdPrefix(missionsRoot);
  // Try release-pattern first; if it matches, no peer scan needed.
  try {
    const id = inferMissionDotId(mission.name, null, prefix);
    return id;
  } catch {
    // Fall through to escape-band path.
  }
  const peers = listMissions(missionsRoot).filter((m) => m.name !== mission.name);
  const ordinal = nextEscapeBandOrdinal(peers.map((p) => p.id), prefix);
  return inferMissionDotId(mission.name, ordinal, prefix);
}

/** Same as ensureMissionId, but ALSO writes the inferred id back into
 *  the mission's README frontmatter when it was absent. Use this at
 *  every site that mints a child id (slice create / ship / move target)
 *  — per the convention's lazy-adoption rule: when a child is created
 *  under a pre-existing parent with no id, assign the parent's id
 *  on-demand at the same time. Narrow, single-parent, create-triggered;
 *  never mass-migration. */
export function ensureMissionIdPersisted(
  mission: MissionInfo,
  missionsRoot: string,
): string {
  const id = ensureMissionId(mission, missionsRoot);
  if (!mission.id && mission.readmePath) {
    updateFrontmatter(mission.readmePath, { id });
    // Reflect the write on the in-memory MissionInfo so subsequent
    // callers in the same command don't re-mint a different ordinal.
    mission.id = id;
  }
  return id;
}

// ---------------------------------------------------------------------
// Git move
// ---------------------------------------------------------------------

/** Return the git toplevel for a path, or null if not inside a repo. */
export function gitTopLevel(absPath: string): string | null {
  const dir = fs.existsSync(absPath) && fs.statSync(absPath).isDirectory() ? absPath : path.dirname(absPath);
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Refuse to move a path with uncommitted local changes. Catches the
 *  "dirty working tree" risk in §11.1 / §3.4 — `git mv` would silently
 *  carry along the user's in-progress edits. */
export function assertCleanWorkingTree(repoRoot: string, relPath: string): void {
  let status: string;
  try {
    status = execFileSync(
      "git",
      ["-C", repoRoot, "--literal-pathspecs", "status", "--porcelain", "--", relPath],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    throw new ScopeCliError({
      fact: `git status failed for ${relPath} in ${repoRoot}: ${(err as Error).message}`,
      consequence: "Could not verify the slice's working-tree state. Move aborted.",
      action: "Check the repository at " + repoRoot + " and retry.",
    });
  }
  if (status.trim().length > 0) {
    throw new ScopeCliError({
      fact: `Working tree under ${relPath} has uncommitted changes:\n${status.trimEnd()}`,
      consequence: "Refusing to git mv — your local edits would silently move with the slice.",
      action: "Commit (git commit -m '...') or stash (git stash) and retry.",
    });
  }
}

/** Move a directory using `git mv` when inside a repo; fall back to
 *  `fs.renameSync` with a warning when not. Returns true if git was
 *  used. */
export function moveSlice(srcAbs: string, destAbs: string, opts: {
  /** Stage the move (default true). git mv stages by default; we
   *  preserve that semantic. */
  commit?: boolean;
} = {}): { usedGit: boolean; repoRoot: string | null } {
  if (!fs.existsSync(srcAbs)) {
    throw new ScopeCliError({
      fact: `Source path ${srcAbs} does not exist.`,
      consequence: "Move did not run.",
      action: "Verify the slice path and retry.",
    });
  }
  if (fs.existsSync(destAbs)) {
    throw new ScopeCliError({
      fact: `Destination path ${destAbs} already exists.`,
      consequence: "Refusing to overwrite an existing slice.",
      action: "Pick a different destination, or remove the existing folder first.",
    });
  }
  const destParent = path.dirname(destAbs);
  const destParentExisted = fs.existsSync(destParent);
  const removeEmptyCreatedParent = (): void => {
    if (!destParentExisted && fs.existsSync(destParent) && fs.readdirSync(destParent).length === 0) {
      fs.rmdirSync(destParent);
    }
  };
  const repoRoot = gitTopLevel(srcAbs);
  if (!repoRoot) {
    fs.mkdirSync(destParent, { recursive: true });
    try {
      fs.renameSync(srcAbs, destAbs);
    } catch (error) {
      removeEmptyCreatedParent();
      throw error;
    }
    return { usedGit: false, repoRoot: null };
  }
  // Normalize symlinks (macOS /var/folders → /private/var/folders) so
  // path.relative produces a path INSIDE the repo, not a ../../escape.
  const realSrcAbs = fs.realpathSync(srcAbs);
  const srcRel = path.relative(repoRoot, realSrcAbs);
  assertCleanWorkingTree(repoRoot, srcRel);
  fs.mkdirSync(destParent, { recursive: true });
  const realDestParent = fs.realpathSync(destParent);
  const realDestAbs = path.join(realDestParent, path.basename(destAbs));
  const destRel = path.relative(repoRoot, realDestAbs);
  try {
    execFileSync("git", ["-C", repoRoot, "mv", "--", srcRel, destRel], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    removeEmptyCreatedParent();
    throw new ScopeCliError({
      fact: `git mv ${srcRel} ${destRel} failed: ${(err as Error).message}`,
      consequence: "Move aborted; source unchanged.",
      action: "Inspect the repo state and retry.",
    });
  }
  if (opts.commit) {
    // Future hook; v0 doesn't auto-commit.
  }
  return { usedGit: true, repoRoot };
}

/** Best-effort inverse used only inside a failed scope composition command. */
export function rollbackMovedSlice(
  srcAbs: string,
  destAbs: string,
  move: { usedGit: boolean; repoRoot: string | null },
): void {
  if (!fs.existsSync(destAbs) || fs.existsSync(srcAbs)) return;
  if (!move.usedGit || !move.repoRoot) {
    fs.renameSync(destAbs, srcAbs);
    return;
  }
  const srcRel = path.relative(move.repoRoot, fs.realpathSync(path.dirname(srcAbs)) + path.sep + path.basename(srcAbs));
  const destRel = path.relative(move.repoRoot, fs.realpathSync(destAbs));
  execFileSync("git", ["-C", move.repoRoot, "mv", "--", destRel, srcRel], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// ---------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------

export function todayDateISO(): string {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export { DEFAULT_PROJECT_PREFIX };
