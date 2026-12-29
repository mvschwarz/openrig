import * as fs from "node:fs";
import * as path from "node:path";
import { parse, YAMLParseError } from "yaml";
import type { SettingsStore } from "../user-settings/settings-store.js";
import { NODE_FILE_PRECEDENCE } from "../scope/node-file.js";
import { type CatalogReadOptions, inferCatalogProject, readProjectCatalog, readProjectCatalogWithRigs, readCatalogAliasReport, readRegularText, rigFromSession, selectCatalogProject, workspaceAliases, yamlObject, ProjectReadError, type IgnoredAlias } from "./project-catalog.js";

/** `aliases` are the former ids the project declares in its project.yaml; rows tagged with one are still this project's.
 *  `aliasWarnings` name the ones it declares that can't apply, and why (#3261). */
export interface ProjectRead { id: string; root: string; name: string; sourcePath: string | null; missionsRoot: string; rigs?: string[] | null; rigsError?: string; aliases?: string[]; aliasWarnings?: string[]; error?: string;
  /** Set when the read failed before the project's identity and missions root were established: missionsRoot is then only the default. */
  missionsRootUnknown?: true }
/** Every id a project's rows can carry: its current id, then its declared former ids. */
export function projectIds(p: Pick<ProjectRead, "id" | "aliases">): string[] { return [p.id, ...(p.aliases ?? [])]; }
/** Whether an id is a project's current id or one of its declared former ids. */
export function namesProject(p: Pick<ProjectRead, "id" | "aliases">, id: string | null | undefined): boolean { return !!id && projectIds(p).includes(id); }
type ReadContext = { get: (key: never) => unknown; req: { query: (key: string) => string | undefined } };
export function projectCatalogPaths(c: Pick<ReadContext, "get">) {
  const store = c.get("settingsStore" as never) as SettingsStore | undefined;
  const workspace = store?.resolveOne("workspace.root").value;
  if (typeof workspace !== "string" || !workspace) throw new ProjectReadError("workspace_root_missing", "Workspace root is not configured");
  const configured = store?.resolveOne("workspace.catalog_path").value;
  return { workspace, catalog: typeof configured === "string" && configured ? configured : path.join(workspace, "workspace.yaml") };
}
export function insideProject(root: string, target: string): string {
  const actual = fs.realpathSync(target);
  const rel = path.relative(root, actual);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) throw new ProjectReadError("project_path_escape", `Source is outside selected project: ${target}`);
  return actual;
}
export function workSource(root: string, dir: string, validate = true): string {
  insideProject(root, dir);
  const source = NODE_FILE_PRECEDENCE.map(name => path.join(dir, name)).find(file => fs.existsSync(file));
  if (!source) throw new ProjectReadError("source_unavailable", `No work source at ${dir}`);
  insideProject(root, source);
  if (!validate) return source;
  let text: string;
  try { text = readRegularText(source); }
  catch (err) {
    // A FIFO or a device would hold the read: it's a source that can't be read, never one to wait on.
    if ((err as Error).message === "not a regular file") throw new ProjectReadError("source_unavailable", `The work source isn't a regular file: ${source}`);
    throw err;
  }
  if (text.startsWith("---")) {
    const end = text.indexOf("\n---", 3);
    if (end < 0) throw new ProjectReadError("source_invalid", `Unterminated frontmatter: ${source}`);
    let value: unknown;
    try { value = parse(text.slice(3, end)); }
    catch (err) {
      if (!(err instanceof YAMLParseError)) throw err;
      const at = err.linePos?.[0];
      throw new ProjectReadError("source_invalid", `Invalid frontmatter: ${source} (${err.code}${at ? `, line ${at.line}, column ${at.col}` : ""}). Read the source to correct it.`);
    }
    if (value !== null && (typeof value !== "object" || Array.isArray(value))) throw new ProjectReadError("source_invalid", `Invalid frontmatter: ${source}`);
  }
  return source;
}
/** A project's missions root: its project.yaml `missions.root`, inside the project, else `missions`. */
function declaredMissionsRoot(root: string, value: Record<string, any>): string {
  const missions = value.missions?.root ?? "missions";
  if (typeof missions !== "string" || path.isAbsolute(missions) || missions.split(/[\\/]/).includes("..")) throw new ProjectReadError("missions_root_escape", "Invalid project missions.root");
  return path.resolve(root, missions);
}
/** Whether anything is at `file`: only ENOENT from lstat means absent. A link to nothing, or anything but a regular file
 *  (a FIFO would hold the read), is a project.yaml that can't be read, never a missing project, so catalog readers name
 *  the project unavailable. Any other failure is thrown. */
function present(file: string): boolean {
  try { fs.lstatSync(file); }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false; throw err; }
  try {
    if (!fs.statSync(file).isFile()) throw new ProjectReadError("manifest_unreadable", `project.yaml isn't a regular file: ${file}`);
    return true;
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") throw new ProjectReadError("manifest_unreadable", `project.yaml links to a file that isn't there (ENOENT): ${file}`);
    throw err;
  }
}
function projectEntry(id: string, root: string, aliases: string[] = [], aliasWarnings: string[] = [], onError?: (err: unknown) => void): ProjectRead {
  let p: ProjectRead = { id, root, name: id, sourcePath: null, missionsRoot: path.join(root, "missions"), aliases, ...(aliasWarnings.length ? { aliasWarnings } : {}) };
  let established = false;
  try {
    p.root = fs.realpathSync(root);
    const manifest = path.join(p.root, "project.yaml");
    // Absent only when nothing is there: a dangling project.yaml link is a manifest that can't be read, never the defaults.
    const value = present(manifest) ? yamlObject(insideProject(p.root, manifest)) : {};
    const declared = value.id ?? value.metadata?.id;
    if (declared && declared !== id) throw new ProjectReadError("project_identity_conflict", `Catalog ${id} conflicts with project identity ${declared}`);
    p.name = typeof value.metadata?.name === "string" ? value.metadata.name : id;
    p.missionsRoot = declaredMissionsRoot(p.root, value);
    // A missions folder outside the project stops the inference, as an unreadable project.yaml does.
    if (fs.existsSync(p.missionsRoot)) insideProject(p.root, p.missionsRoot);
    established = true;
    p.sourcePath = workSource(p.root, p.root);
  } catch (err) { p.error = (err as Error).message; if (!established) p.missionsRootUnknown = true; onError?.(err); }
  return p;
}
function aliasesOf(aliases: Map<string, string>, id: string): string[] {
  return [...aliases].filter(([, owner]) => owner === id).map(([alias]) => alias);
}
/** One plain advisory for each former id this project declares that can't apply. A collision is reported, never refused. */
function aliasWarningsOf(ignored: IgnoredAlias[], id: string): string[] {
  return ignored.filter(i => i.declaredBy.includes(id)).map(i => {
    if (i.currentOwner) return `aliases: '${i.alias}' is ignored: it's project ${i.currentOwner}'s current id, so rows tagged project:${i.alias} stay ${i.currentOwner}'s`;
    const others = i.declaredBy.filter(d => d !== id);
    return `aliases: '${i.alias}' is ignored: ${others.join(", ")} also declare${others.length === 1 ? "s" : ""} it, so rows tagged project:${i.alias} belong to no project`;
  });
}
/** `roots`: healthy catalogued projects' missions roots. `unavailable`: what couldn't be read, so a scope that may live
 *  there reads as unavailable rather than gone: an existing catalog that can't be read, or a project whose own read
 *  fails (an unreadable root, a bad project.yaml, a failing work source). */
export interface CatalogMissionsRoots { roots: readonly string[]; unavailable: readonly string[] }
/** A project read failure that holds no scope OpenRig would read: a missing root, or a missions root or source that
 *  escapes the project. Those stay out of both lists, as a missing optional index root does. */
function holdsNoScopes(err: unknown): boolean {
  if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return true;
  return err instanceof ProjectReadError && (err.code === "missions_root_escape" || err.code === "project_path_escape");
}
/** The catalog's roots for readers that resolve scopes through the project catalog (terminal mission/slice views, #3553).
 *  An unavailable project is named, never walked. No catalog yields no roots. */
export function catalogMissionsRoots(catalogPath: string): CatalogMissionsRoots {
  let entries: Array<{ id: string; root: string }> | null;
  try {
    entries = readProjectCatalog(catalogPath);
  } catch {
    return { roots: [], unavailable: [catalogPath] };
  }
  if (!entries) return { roots: [], unavailable: [] };
  const report = readCatalogAliasReport(catalogPath);
  const roots: string[] = [], unavailable: string[] = [];
  for (const entry of entries) {
    let failure: unknown;
    const project = projectEntry(entry.id, path.resolve(path.dirname(catalogPath), entry.root),
      aliasesOf(report.aliases, entry.id), aliasWarningsOf(report.ignored, entry.id), err => { failure = err; });
    if (!project.error) roots.push(project.missionsRoot);
    else if (!holdsNoScopes(failure)) unavailable.push(project.root);
  }
  return { roots, unavailable };
}
/** Whether a path lies inside a real root once resolved, also when it doesn't exist yet: its nearest present ancestor is
 *  resolved and the rest of the path is kept, the way a grant on it would be read. Only a part that isn't there at all is
 *  walked past; a link that doesn't resolve, or any other lookup error, isn't inside. */
function resolvesInside(realRoot: string, target: string): boolean {
  let present = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try { fs.lstatSync(present); break; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
      const parent = path.dirname(present);
      if (parent === present) return false;
      rest.unshift(path.basename(present));
      present = parent;
    }
  }
  let real: string;
  try { real = fs.realpathSync(present); } catch { return false; }
  const rel = path.relative(realRoot, path.join(real, ...rest));
  return !(path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`));
}
/** The missions root of the project a seat works on, chosen as `rig whoami` chooses its work project: the catalog's only
 *  project, else the one that claims the seat's rig, else the deepest one whose root holds its working directory, else the
 *  only one no rig claims. An uncatalogued workspace is its own single project. It's returned as the catalog (or the
 *  workspace setting) names it, so a reader can grant that spelling and the real one; it must resolve inside the project's
 *  real root, created or not. Null when no single project is chosen, that project can't be read, or its missions root
 *  resolves outside it: then a seat is granted no project's missions. */
export function seatMissionsRoot(input: { workspaceRoot: string; catalogPath?: string | null; session: string; cwd: string }): string | null {
  const catalog = input.catalogPath || path.join(input.workspaceRoot, "workspace.yaml");
  let project: { id: string; root: string } | null;
  try {
    try { project = selectCatalogProject(catalog); }
    catch (err) {
      if (!(err instanceof ProjectReadError) || err.code !== "project_required") return null;
      project = inferCatalogProject(catalog, err, { rigName: rigFromSession(input.session), cwd: input.cwd }, []);
    }
    let named: string;
    if (project) {
      // The chosen project as its catalog entry names it; selection returns the real root.
      const entry = readProjectCatalog(catalog)?.find((e) => e.id === project!.id);
      if (!entry) return null;
      named = path.resolve(path.dirname(catalog), entry.root);
    } else {
      named = path.resolve(input.workspaceRoot);
      const manifest = path.join(named, "project.yaml");
      const value = fs.existsSync(manifest) ? yamlObject(manifest) : {};
      project = { id: value.id ?? value.metadata?.id ?? "workspace", root: named };
    }
    // Only its identity and missions root are needed here, not a readable work source at its root.
    const real = fs.realpathSync(named);
    const manifest = path.join(real, "project.yaml");
    const value = fs.existsSync(manifest) ? yamlObject(insideProject(real, manifest)) : {};
    const declared = value.id ?? value.metadata?.id;
    if (declared && declared !== project.id) return null;
    const missionsRoot = declaredMissionsRoot(named, value);
    return resolvesInside(real, missionsRoot) ? missionsRoot : null;
  } catch { return null; }
}
/** The workspace's projects: its catalog's, or with no catalog at all, the workspace itself. A strict read refuses a catalog
 *  that's there but can't be read as a file, instead of falling back (CatalogReadOptions). */
export function listProjects(c: Pick<ReadContext, "get">, options?: CatalogReadOptions): { catalogPath: string; projects: ProjectRead[] } {
  const { workspace, catalog } = projectCatalogPaths(c);
  const entries = readProjectCatalogWithRigs(catalog, options);
  if (entries) {
    const report = readCatalogAliasReport(catalog);
    return { catalogPath: catalog, projects: entries.map(e => ({ ...projectEntry(e.id, path.resolve(path.dirname(catalog), e.root), aliasesOf(report.aliases, e.id), aliasWarningsOf(report.ignored, e.id)), rigs: e.rigs, ...(e.rigsError ? { rigsError: e.rigsError } : {}) })) };
  }
  // Uncatalogued workspaces keep their existing single-project authority.
  const manifest = path.join(workspace, "project.yaml");
  const value = fs.existsSync(manifest) ? yamlObject(manifest) : {};
  const id = value.id ?? value.metadata?.id ?? "workspace";
  return { catalogPath: catalog, projects: [{ ...projectEntry(id, workspace, workspaceAliases(workspace, id)), rigs: [] }] };
}
function lookupProject(c: Pick<ReadContext, "get">, id: string): ProjectRead {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new ProjectReadError("invalid_project", "Invalid project ID");
  const { catalog } = projectCatalogPaths(c);
  const selected = selectCatalogProject(catalog, id);
  const report = selected ? readCatalogAliasReport(catalog) : null;
  const p = selected && report ? projectEntry(selected.id, selected.root, aliasesOf(report.aliases, selected.id), aliasWarningsOf(report.ignored, selected.id))
    : listProjects(c).projects.find(p => p.id === id);
  if (!p) throw new ProjectReadError("project_not_found", `Project ${id} is unavailable`);
  return p;
}
function usableProject(p: ProjectRead): ProjectRead {
  if (p.error) throw new ProjectReadError("project_unavailable", `${p.id}: ${p.error}`);
  if (!fs.existsSync(p.missionsRoot)) throw new ProjectReadError("missions_unavailable", `${p.id}: missions root is unavailable: ${p.missionsRoot}`);
  return p;
}
/** One catalog project by id, resolved as `?project=` selection resolves it, without requiring its sources to be readable. */
export function declaredProject(c: Pick<ReadContext, "get">, id: string): ProjectRead {
  return lookupProject(c, id);
}
/** One catalog project by id, with the same resolution and checks as `?project=` selection. */
export function projectById(c: Pick<ReadContext, "get">, id: string): ProjectRead {
  return usableProject(lookupProject(c, id));
}
/** Prepared roots may spell the same directory through a symlink or dot segments. */
export function sameProjectRoot(expected: string, actual: string): boolean {
  try { return expected === actual || fs.realpathSync(expected) === fs.realpathSync(actual); }
  catch { return false; } // Distinct unavailable paths cannot confirm project identity.
}
export function selectedProject(c: ReadContext): ProjectRead | null {
  const id = c.req.query("project");
  if (id === undefined) return null;
  const p = lookupProject(c, id);
  if (c.req.query("projectRoot") && !sameProjectRoot(c.req.query("projectRoot")!, p.root)) throw new ProjectReadError("project_changed", `Project ${id} root changed; choose it again`);
  return usableProject(p);
}
export function projectReadResponse(err: unknown): Response {
  return Response.json({ error: err instanceof ProjectReadError ? err.code : "project_source_unavailable", message: (err as Error).message }, { status: 409 });
}
export function projectMission(p: ProjectRead, mission: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(mission)) throw new ProjectReadError("invalid_mission", "Invalid mission directory");
  const dir = path.join(p.missionsRoot, mission);
  workSource(p.root, dir);
  const slices = path.join(dir, "slices");
  if (fs.existsSync(slices)) {
    insideProject(p.root, slices);
    for (const child of fs.readdirSync(slices, { withFileTypes: true })) {
      // Keep containment checks for every source consumed by mission readers.
      // A child's syntax belongs to that child's read, not its healthy siblings.
      if (child.isDirectory() || child.isSymbolicLink()) {
        const childDir = insideProject(p.root, path.join(slices, child.name));
        const source = NODE_FILE_PRECEDENCE.map(name => path.join(childDir, name)).find(file => fs.existsSync(file));
        if (source) insideProject(p.root, source);
      }
    }
  }
  return dir;
}
