import { listProjects, selectedProject, projectReadResponse, projectMission, workSource, insideProject, type ProjectRead } from "../domain/workspace/project-read.js";
// SCOPES VIEW (sealed plan d64d2f5c) — the store-direct read routes behind the scopes TUI.
// GET /api/scopes?mission=X          -> mission slice summaries (cards/counts/locks)
// GET /api/scopes?counts=1           -> each slice's own node file only (id/name/status/stage/locks): no readiness, proof or narrative
// GET /api/scopes/slice?mission=&slice= -> the full detail (intent/mini-reqs/contract+drops)
// GET /api/scopes/narrative?mission=&slice= -> PROGRESS.md RAW for the `n` DISPLAY only
// &selection=1 on the mission, list and slice reads -> Core's resolved SDLC selection on the mission and each slice row
// Data path: README frontmatter locks + proof/ C1 drops — never PROGRESS.md for counts.
import { Hono } from "hono";
import { proofSourceObservation } from "../domain/proof/source-watch.js";
import { createProofPolicyRead, proofFs, readMissionReadiness } from "../domain/proof/judgments.js";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SliceIndexer } from "../domain/slices/slice-indexer.js";
import { projectSliceHeader, projectSliceScope, type ScopeFsDeps, type SliceScopeDetail } from "../domain/scope/scope-view-projection.js";
import { aggregateFleetScopes, type LocalScopesCounts } from "../domain/hosts/fleet-scopes.js";
import { loadHostRegistry } from "../domain/hosts/hosts-registry-reader.js";
import { readSdlcSelection, type SdlcSelectionRead } from "../domain/workflow-guidance.js";
import type { ContextPackLibraryService } from "../domain/context-packs/context-pack-library-service.js";

const SCOPED_SLICE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ANCESTOR_MANIFEST_NAMES = new Set(["project.yaml", "mission.yaml", "slice.yaml"]);

class ScopePathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScopePathEscapeError";
  }
}

/** Single path-segment check for unscoped mission/slice query parameters.
 *  Blocks traversal (`..`, `.`, separators, null bytes, drive/absolute forms) without
 *  rejecting valid >128-char or non-ASCII directory names advertised by the list/fleet views. */
function isSafeScopeSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[/\\\0]/.test(value) &&
    !/^[A-Za-z]:/.test(value) &&
    !path.isAbsolute(value) &&
    path.basename(value) === value
  );
}

function isWithinCanonical(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  return !(path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`));
}

type CanonicalCheck =
  | { status: "ok"; realPath: string; openPath: string }
  | { status: "missing" }
  | { status: "escape" };

/** Canonicalize `target` with kernel `realpathSync.native` and verify it stays inside `canonicalRoot`.
 *  `openPath` preserves `displayRoot`'s prefix with all internal symlinks and `..` eliminated. */
function resolveInsideCanonical(displayRoot: string, canonicalRoot: string, target: string): CanonicalCheck {
  let realTarget: string;
  try {
    realTarget = fs.realpathSync.native(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : { status: "escape" };
  }
  if (!isWithinCanonical(canonicalRoot, realTarget)) return { status: "escape" };
  const rel = path.relative(canonicalRoot, realTarget);
  return { status: "ok", realPath: realTarget, openPath: rel ? path.join(displayRoot, rel) : displayRoot };
}

/** Nearest directory at or above `startDir` containing a `project.yaml` that canonically stays
 *  within the allowed ceiling (`canonicalMissionsRoot` while inside it, or that ancestor directory once above it). */
function findAncestorProjectRoot(
  startDir: string,
  canonicalMissionsRoot: string,
): { root: string; manifestPath: string } | null {
  let canonicalStart: string;
  try {
    canonicalStart = fs.realpathSync.native(startDir);
  } catch {
    return null;
  }
  for (let dir = canonicalStart; ; dir = path.dirname(dir)) {
    const manifestPath = path.join(dir, "project.yaml");
    try {
      const realManifest = fs.realpathSync.native(manifestPath);
      const ceiling = isWithinCanonical(canonicalMissionsRoot, dir) ? canonicalMissionsRoot : dir;
      if (!isWithinCanonical(ceiling, realManifest)) return null;
      return { root: dir, manifestPath };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
  }
}

interface UnscopedScopeBoundary {
  /** Slice-projection I/O provider: preserves `realFs` null-on-read-failure for non-escape errors. */
  sliceIo: ScopeFsDeps;
  /** Mission-readiness I/O provider: distinct object preserving `proofFs` throw-on-non-ENOENT errors. */
  missionIo: ScopeFsDeps;
  canonicalRoot: string | null;
  findProject: (startDir: string) => { root: string; manifestPath: string } | null;
  resolveInRoot: (target: string) => CanonicalCheck;
}

/** Root-bounded filesystem view for unscoped (`?project=` omitted) reads.
 *  Every scope artifact inside `missionsRoot` must canonically resolve inside `missionsRoot`;
 *  only ancestor manifest discovery and project-relative proof evidence/subject hashing may reach
 *  the verified enclosing project root. Every underlying read opens the checked canonical path. */
function createUnscopedScopeBoundary(missionsRoot: string): UnscopedScopeBoundary {
  const displayRoot = path.resolve(missionsRoot);
  let canonicalRoot: string | null = null;
  try {
    canonicalRoot = fs.realpathSync.native(displayRoot);
  } catch {
    canonicalRoot = null;
  }
  const ancestorProject = canonicalRoot ? findAncestorProjectRoot(canonicalRoot, canonicalRoot) : null;

  const findProject = (startDir: string): { root: string; manifestPath: string } | null =>
    canonicalRoot ? findAncestorProjectRoot(startDir, canonicalRoot) : null;

  const resolveInRoot = (target: string): CanonicalCheck => {
    if (!canonicalRoot) return { status: "missing" };
    return resolveInsideCanonical(displayRoot, canonicalRoot, target);
  };

  const resolveForIo = (target: string, kind: "read" | "exists" | "bytes" | "dir"): CanonicalCheck => {
    if (!canonicalRoot) return { status: "missing" };
    // Proof evidence/subject hashes are project-relative, including links starting inside missionsRoot
    // that target another file within the same verified ancestor project root.
    if (kind === "bytes" && ancestorProject) {
      return resolveInsideCanonical(ancestorProject.root, ancestorProject.root, target);
    }
    const resolved = path.resolve(target);
    if (isWithinCanonical(displayRoot, resolved) || isWithinCanonical(canonicalRoot, resolved)) {
      return resolveInsideCanonical(displayRoot, canonicalRoot, target);
    }
    const base = path.basename(resolved);
    if ((kind === "exists" || kind === "read") && ANCESTOR_MANIFEST_NAMES.has(base)) {
      let realDir: string;
      try {
        realDir = fs.realpathSync.native(path.dirname(resolved));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR" ? { status: "missing" } : { status: "escape" };
      }
      if (realDir !== canonicalRoot && isWithinCanonical(realDir, canonicalRoot)) {
        if (base === "project.yaml") {
          if (ancestorProject && realDir === ancestorProject.root) {
            return resolveInsideCanonical(ancestorProject.root, ancestorProject.root, target);
          }
          return { status: "missing" };
        }
        if (ancestorProject && isWithinCanonical(ancestorProject.root, realDir)) {
          return resolveInsideCanonical(ancestorProject.root, ancestorProject.root, target);
        }
        return { status: "missing" };
      }
    }
    return { status: "escape" };
  };

  const makeIo = (rethrowReadErrors: boolean): ScopeFsDeps => ({
    hashFile: (p) => {
      const res = resolveForIo(p, "bytes");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      if (res.status === "missing") return null;
      return proofFs.hashFile!(res.openPath);
    },
    readBytes: (p) => {
      const res = resolveForIo(p, "bytes");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      if (res.status === "missing") return null;
      try { return fs.readFileSync(res.openPath); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    exists: (p) => {
      const res = resolveForIo(p, "exists");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      return res.status === "ok";
    },
    readFile: (p) => {
      const res = resolveForIo(p, "read");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      if (res.status === "missing") return null;
      try { return fs.readFileSync(res.openPath, "utf-8"); } catch (e) {
        if (rethrowReadErrors && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        return null;
      }
    },
    listDir: (p) => {
      const res = resolveForIo(p, "dir");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      if (res.status === "missing") return [];
      try { return fs.readdirSync(res.openPath); } catch (e) {
        if (rethrowReadErrors) throw e;
        return [];
      }
    },
    isDirectory: (p) => {
      const res = resolveForIo(p, "dir");
      if (res.status === "escape") throw new ScopePathEscapeError(`Path is outside missions root: ${p}`);
      if (res.status === "missing") return false;
      try { return fs.statSync(res.openPath).isDirectory(); } catch { return false; }
    },
  });

  return { sliceIo: makeIo(false), missionIo: makeIo(true), canonicalRoot, findProject, resolveInRoot };
}

const realFs: ScopeFsDeps = {
  hashFile: proofFs.hashFile,
  readBytes: p => { try { return fs.readFileSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } },
  exists: (p) => fs.existsSync(p),
  readFile: (p) => { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } },
  listDir: (p) => { try { return fs.readdirSync(p); } catch { return []; } },
  isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
};

function rootOf(c: Parameters<typeof selectedProject>[0]): { root: string } | { error: Response } {
  const selected = selectedProject(c);
  if (selected) return { root: selected.missionsRoot };
  const indexer = c.get("sliceIndexer" as never) as SliceIndexer | undefined;
  if (!indexer) return { error: Response.json({ error: "slices_indexer_unavailable" }, { status: 503 }) };
  if (!indexer.isReady()) return { error: Response.json({ error: "slices_root_not_configured" }, { status: 503 }) };
  return { root: indexer.slicesRoot };
}

/** One counts row per slice directory — the cheap Projects-list projection.
 *  Shared by the local list route (`?counts=1`) and the fleet view's local leg,
 *  so both serve the same row for the same slice. */
function countsRow(
  sliceName: string,
  sliceDir: string,
  selected: ReturnType<typeof selectedProject>,
  unscoped: UnscopedScopeBoundary | null,
): Record<string, unknown> | null {
  let sourcePath: string | undefined;
  try {
    if (selected) sourcePath = workSource(selected.root, sliceDir, false);
    if (selected) workSource(selected.root, sliceDir);
    let readDir = sliceDir;
    if (!selected && unscoped) {
      const checked = unscoped.resolveInRoot(sliceDir);
      if (checked.status === "escape") throw new ScopePathEscapeError(`Slice is outside missions root: ${sliceDir}`);
      if (checked.status === "missing") return null;
      readDir = checked.openPath;
    }
    const header = projectSliceHeader(selected ? realFs : unscoped!.sliceIo, readDir);
    if (!header) return null;
    const { content: _content, fm: _fm, ...row } = header;
    return { ...row, dirName: sliceName, ...(sourcePath ? { sourcePath } : {}) };
  } catch (err) {
    return { dirName: sliceName, id: null, displayName: sliceName, error: (err as Error).message, ...(sourcePath ? { sourcePath } : {}),
      status: null, stage: null, locks: { spec: null, delivery: null } };
  }
}

/** The authored SDLC selection for a mission, or one of its slices, through the resolver workflow guidance uses. The chain is
 *  the selected project's own project.yaml (never an ancestor's; without a selected project, the nearest one above the
 *  mission, as readiness finds it), then mission.yaml, then the slice's slice.yaml. A manifest absent at its level declares
 *  nothing there. Read-only: no workflow, queue or file state. */
function selectionRead(
  library: ContextPackLibraryService | undefined,
  selected: ProjectRead | null,
  missionDir: string,
  sliceDir?: string,
  unscoped?: UnscopedScopeBoundary | null,
): SdlcSelectionRead {
  const gaps: string[] = [], contextRefs: string[] = [];
  const present = (file: string) => { try { fs.lstatSync(file); return true; } catch { return false; } };
  if (selected) {
    for (const file of [path.join(selected.root, "project.yaml"), path.join(missionDir, "mission.yaml"), sliceDir && path.join(sliceDir, "slice.yaml")]) {
      if (!file || !present(file)) continue;
      try { insideProject(selected.root, file); contextRefs.push(file); } catch (err) { gaps.push((err as Error).message); }
    }
    return readSdlcSelection({ contextRefs, library, gaps });
  }
  const project = unscoped?.findProject(missionDir) ?? null;
  if (project) {
    contextRefs.push(project.manifestPath);
  } else {
    gaps.push(`Project unresolved: no project.yaml at or above ${missionDir}`);
  }
  for (const file of [path.join(missionDir, "mission.yaml"), sliceDir && path.join(sliceDir, "slice.yaml")]) {
    if (!file || !present(file)) continue;
    const checked = unscoped!.resolveInRoot(file);
    // Keep the logical manifest filename (`.../mission.yaml` / `.../slice.yaml`) after containment checks
    // so `resolveSdlcSelection` still classifies valid in-root manifest symlinks by kind.
    if (checked.status === "ok") contextRefs.push(file);
    else if (checked.status === "escape") gaps.push(`Manifest is outside missions root: ${file}`);
    else gaps.push(`Manifest is unavailable: ${file}`);
  }
  return readSdlcSelection({ contextRefs, library, gaps });
}

export function scopesRoutes(): Hono {
  const app = new Hono();
  app.get("/projects", c => { try { return c.json(listProjects(c)); } catch (err) { return projectReadResponse(err); } });
  app.onError(err => projectReadResponse(err));

  app.get("/", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selected = selectedProject(c);
    const unscoped = selected ? null : createUnscopedScopeBoundary(r.root);
    const sliceIo = selected ? realFs : unscoped!.sliceIo;
    const missionIo = selected ? proofFs : unscoped!.missionIo;
    const mission = c.req.query("mission");
    if (selected && mission) projectMission(selected, mission);
    if (!selected && mission && !isSafeScopeSegment(mission)) return c.json({ error: "invalid_mission" }, 400);
    const wantDetail = c.req.query("detail") === "1";
    // A list that needs only names and statuses (Studio's Projects list) skips readiness and proof pairing, the bulk of the work.
    const wantCounts = !wantDetail && c.req.query("counts") === "1";
    // Opt-in, so the plain and counts reads stay as cheap as before.
    const wantSelection = c.req.query("selection") === "1";
    const library = c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined;
    const readPolicy = createProofPolicyRead();
    // A selected catalog project's own root bounds readiness, as in `rig proof` (never an ancestor's project.yaml).
    const bound = selected?.root;
    const detailFor = (missionName: string, dirName: string): (SliceScopeDetail & { narrative: string | null; error?: string }) | null => {
      const sliceDir = path.join(r.root, missionName, "slices", dirName);
      let sourcePath: string | undefined;
      try {
        if (selected) sourcePath = workSource(selected.root, sliceDir, false);
        if (selected) workSource(selected.root, sliceDir);
        let readDir = sliceDir;
        if (!selected) {
          const checked = unscoped!.resolveInRoot(sliceDir);
          if (checked.status === "escape") throw new ScopePathEscapeError(`Slice is outside missions root: ${sliceDir}`);
          if (checked.status === "missing") return null;
          readDir = checked.openPath;
        }
        const d = projectSliceScope(sliceIo, readDir, readPolicy, bound);
        if (!d) return null;
        // The TUI one-read hydrate: narrative CONTENT rides inline for the `n` DISPLAY —
        // still never a data source (the projection never reads it for counts). Read only when detail is asked for.
        const narrative = wantDetail && d.progressPath ? sliceIo.readFile(d.progressPath) : null;
        return { ...d, dirName, narrative, ...(sourcePath ? { sourcePath } : {}) };
      } catch (err) {
        return { dirName, id: null, displayName: dirName, error: (err as Error).message, ...(sourcePath ? { sourcePath } : {}),
          status: null, stage: null, locks: { spec: null, delivery: null }, proof: { paired: 0, total: 0 },
          intent: "", miniRequirements: [], proofContract: [], progressPath: null, specShaShort: null, prdExists: false, narrative: null };
      }
    };
    const countsFor = (missionName: string, dirName: string) => countsRow(dirName, path.join(r.root, missionName, "slices", dirName), selected, unscoped);
    const missionFor = (name: string) => {
      if (selected) projectMission(selected, name);
      const rawDir = path.join(r.root, name);
      let dir = rawDir;
      if (!selected) {
        const checkedDir = unscoped!.resolveInRoot(rawDir);
        if (checkedDir.status === "escape") throw new ScopePathEscapeError(`Mission is outside missions root: ${rawDir}`);
        if (checkedDir.status === "ok") dir = checkedDir.openPath;
      }
      const rawSlicesDir = path.join(dir, "slices");
      let slicesDir = rawSlicesDir;
      if (!selected) {
        const checkedSlices = unscoped!.resolveInRoot(rawSlicesDir);
        if (checkedSlices.status === "escape") {
          throw new ScopePathEscapeError(`Mission slices directory is outside missions root: ${rawSlicesDir}`);
        }
        if (checkedSlices.status === "ok") slicesDir = checkedSlices.openPath;
      }
      const dirs = realFs.listDir(slicesDir).filter(s => realFs.isDirectory(path.join(slicesDir, s)));
      const own = wantSelection ? { selection: selectionRead(library, selected, dir, undefined, unscoped) } : {};
      // A row that failed its own read still carries the selection: missing data never erases what is readable.
      const withSelection = <T extends object>(row: T | null, s: string) => row && wantSelection ? { ...row, selection: selectionRead(library, selected, dir, path.join(slicesDir, s), unscoped) } : row;
      if (wantCounts) return { mission: name, ...own, slices: dirs.map(s => withSelection(countsFor(name, s), s)).filter((s): s is NonNullable<typeof s> => s !== null) };
      const slices = dirs.map(s => withSelection(detailFor(name, s), s)).filter((s): s is NonNullable<typeof s> => s !== null);
      return { mission: name, ...own, slices: wantDetail ? slices : slices.map(({ intent, miniRequirements, proofContract, progressPath, specShaShort, prdExists, narrative, ...summary }) => summary), readiness: readMissionReadiness(dir, readPolicy, bound, missionIo) };
    };
    if (mission) {
      const missionDir = path.join(r.root, mission);
      if (!selected) {
        const checkedMission = unscoped!.resolveInRoot(missionDir);
        if (checkedMission.status === "escape") return c.json({ error: "invalid_mission" }, 400);
        if (checkedMission.status === "missing") return c.json({ error: "mission_not_found", mission }, 404);
        if (unscoped!.resolveInRoot(path.join(checkedMission.openPath, "slices")).status === "escape") {
          return c.json({ error: "invalid_mission" }, 400);
        }
        if (!sliceIo.isDirectory(checkedMission.openPath)) return c.json({ error: "mission_not_found", mission }, 404);
      } else if (!realFs.isDirectory(missionDir)) {
        return c.json({ error: "mission_not_found", mission }, 404);
      }
      return c.json(missionFor(mission));
    }
    // No mission param: list every mission (the explorer tree); ?detail=1 upgrades rows to details.
    const missionNames = realFs.listDir(r.root).filter((e) => realFs.isDirectory(path.join(r.root, e)));
    const readErrors: string[] = [];
    const sources: Record<string, string> = {};
    const missions = missionNames.map(name => {
      try {
        if (selected) sources[name] = workSource(selected.root, path.join(r.root, name), false);
        return missionFor(name);
      } catch (err) { return { mission: name, slices: [], error: (err as Error).message }; }
    });
    return c.json({ missions, sources, readErrors, project: selected, sourceObservation: proofSourceObservation(c) });
  });

  app.get("/slice", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selected = selectedProject(c);
    const mission = c.req.query("mission");
    if (selected && mission) projectMission(selected, mission);
    if (!selected && mission && !isSafeScopeSegment(mission)) return c.json({ error: "invalid_mission" }, 400);
    const slice = c.req.query("slice");
    if (selected && slice && !SCOPED_SLICE_RE.test(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!selected && slice && !isSafeScopeSegment(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!mission || !slice) return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    const rawMissionDir = path.join(r.root, mission);
    const rawSlicesDir = path.join(rawMissionDir, "slices");
    const rawSliceDir = path.join(rawSlicesDir, slice);
    if (selected) {
      workSource(selected.root, rawSliceDir);
      const detail = projectSliceScope(realFs, rawSliceDir, undefined, selected.root);
      if (!detail) return c.json({ error: "slice_not_found", mission, slice }, 404);
      if (c.req.query("selection") !== "1") return c.json(detail);
      const library = c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined;
      return c.json({ ...detail, selection: selectionRead(library, selected, rawMissionDir, rawSliceDir) });
    }
    const unscoped = createUnscopedScopeBoundary(r.root);
    const checkedMission = unscoped.resolveInRoot(rawMissionDir);
    if (checkedMission.status === "escape") return c.json({ error: "invalid_mission" }, 400);
    if (checkedMission.status === "missing") return c.json({ error: "slice_not_found", mission, slice }, 404);
    const checkedSlices = unscoped.resolveInRoot(path.join(checkedMission.openPath, "slices"));
    if (checkedSlices.status === "escape") return c.json({ error: "invalid_slice" }, 400);
    if (checkedSlices.status === "missing") return c.json({ error: "slice_not_found", mission, slice }, 404);
    const checkedSlice = unscoped.resolveInRoot(path.join(checkedSlices.openPath, slice));
    if (checkedSlice.status === "escape") return c.json({ error: "invalid_slice" }, 400);
    if (checkedSlice.status === "missing") return c.json({ error: "slice_not_found", mission, slice }, 404);
    let detail: SliceScopeDetail | null;
    try {
      detail = projectSliceScope(unscoped.sliceIo, checkedSlice.openPath);
    } catch (err) {
      if (err instanceof ScopePathEscapeError) return c.json({ error: "invalid_slice" }, 400);
      throw err;
    }
    if (!detail) return c.json({ error: "slice_not_found", mission, slice }, 404);
    const payload = { ...detail, dirName: slice };
    if (c.req.query("selection") !== "1") return c.json(payload);
    const library = c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined;
    return c.json({ ...payload, selection: selectionRead(library, null, checkedMission.openPath, checkedSlice.openPath, unscoped) });
  });

  app.get("/narrative", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selected = selectedProject(c);
    const mission = c.req.query("mission");
    if (selected && mission) projectMission(selected, mission);
    if (!selected && mission && !isSafeScopeSegment(mission)) return c.json({ error: "invalid_mission" }, 400);
    const slice = c.req.query("slice");
    if (selected && slice && !SCOPED_SLICE_RE.test(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!selected && slice && !isSafeScopeSegment(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!mission || !slice) return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    const rawMissionDir = path.join(r.root, mission);
    const rawSlicesDir = path.join(rawMissionDir, "slices");
    const rawSliceDir = path.join(rawSlicesDir, slice);
    const p = path.join(rawSliceDir, "PROGRESS.md");
    if (selected) {
      insideProject(selected.root, p);
      const content = realFs.readFile(p);
      // The narrative DISPLAY (plan atom 3): raw artifact bytes; explicitly not a data source.
      return content !== null ? c.json({ path: p, content }) : c.json({ error: "narrative_not_found" }, 404);
    }
    const unscoped = createUnscopedScopeBoundary(r.root);
    const checkedMission = unscoped.resolveInRoot(rawMissionDir);
    if (checkedMission.status === "escape") return c.json({ error: "invalid_mission" }, 400);
    if (checkedMission.status === "missing") return c.json({ error: "narrative_not_found" }, 404);
    const checkedSlices = unscoped.resolveInRoot(path.join(checkedMission.openPath, "slices"));
    if (checkedSlices.status === "escape") return c.json({ error: "invalid_slice" }, 400);
    if (checkedSlices.status === "missing") return c.json({ error: "narrative_not_found" }, 404);
    const checkedSlice = unscoped.resolveInRoot(path.join(checkedSlices.openPath, slice));
    if (checkedSlice.status === "escape") return c.json({ error: "invalid_slice" }, 400);
    if (checkedSlice.status === "missing") return c.json({ error: "narrative_not_found" }, 404);
    const checkedFile = unscoped.resolveInRoot(path.join(checkedSlice.openPath, "PROGRESS.md"));
    if (checkedFile.status === "escape") return c.json({ error: "invalid_slice" }, 400);
    if (checkedFile.status === "missing") return c.json({ error: "narrative_not_found" }, 404);
    const content = realFs.readFile(checkedFile.openPath);
    // The narrative DISPLAY (plan atom 3): raw artifact bytes; explicitly not a data source.
    return content !== null ? c.json({ path: p, content }) : c.json({ error: "narrative_not_found" }, 404);
  });


  // #3093 first increment — the FLEET PROJECTS READ-VIEW (read-only, additive).
  // The local leg is the SAME counts projection `?counts=1` serves; each registered
  // HTTP host contributes its own rows, host-attributed, beside per-host status.
  // The local routes above are untouched.
  app.get("/fleet", async (c) => {
    const selected = selectedProject(c);
    // The local root is resolved WITHOUT failing the route: an operator-only
    // machine (no missions root configured) still sees every remote host, with
    // the local leg labelled unavailable instead of a 503 hiding the fleet.
    const localRoot = (): { root: string } | { reason: string } => {
      if (selected) return { root: selected.missionsRoot };
      const indexer = c.get("sliceIndexer" as never) as SliceIndexer | undefined;
      if (!indexer) return { reason: "slices indexer unavailable on this daemon" };
      if (!indexer.isReady()) return { reason: "no local missions root configured" };
      return { root: indexer.slicesRoot };
    };
    const listLocalScopes = (): LocalScopesCounts => {
      const root = localRoot();
      if ("reason" in root) return { project: selected?.id ?? null, missions: [], error: root.reason };
      const unscoped = selected ? null : createUnscopedScopeBoundary(root.root);
      // The ROOT listing has its own handler: a missing root (ENOENT) is an
      // empty-but-honest workspace; any other root failure (EACCES, EIO…) is
      // the local leg's own error state, never an empty list stamped ok.
      let entries: string[];
      try {
        entries = fs.readdirSync(root.root);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return { project: selected?.id ?? null, missions: [] };
        return { project: selected?.id ?? null, missions: [], error: `local missions read failed: ${(err as Error).message}` };
      }
      // Each ENTRY is checked in its own handler: one vanished entry (a dangling
      // symlink, a folder removed between listing and checking) is skipped, and
      // any other per-entry failure reports on the leg — one bad entry must not
      // hide every local mission behind a healthy-looking empty list.
      const missionNames: string[] = [];
      for (const e of entries) {
        try {
          if (fs.statSync(path.join(root.root, e)).isDirectory()) missionNames.push(e);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          return { project: selected?.id ?? null, missions: [], error: `local missions read failed at '${e}': ${(err as Error).message}` };
        }
      }
      const missions = missionNames.map((name) => {
        try {
          if (selected) projectMission(selected, name);
          const rawDir = path.join(root.root, name);
          let dir = rawDir;
          if (!selected) {
            const checkedDir = unscoped!.resolveInRoot(rawDir);
            if (checkedDir.status === "escape") throw new ScopePathEscapeError(`Mission is outside missions root: ${rawDir}`);
            if (checkedDir.status === "ok") dir = checkedDir.openPath;
          }
          const rawSlicesDir = path.join(dir, "slices");
          let slicesDir = rawSlicesDir;
          if (!selected) {
            const checkedSlices = unscoped!.resolveInRoot(rawSlicesDir);
            if (checkedSlices.status === "escape") {
              throw new ScopePathEscapeError(`Mission slices directory is outside missions root: ${rawSlicesDir}`);
            }
            if (checkedSlices.status === "ok") slicesDir = checkedSlices.openPath;
          }
          const rows: Record<string, unknown>[] = [];
          for (const s of realFs.listDir(slicesDir).filter((e) => realFs.isDirectory(path.join(slicesDir, e)))) {
            const row = countsRow(s, path.join(slicesDir, s), selected, unscoped);
            if (row) rows.push(row);
          }
          return { mission: name, slices: rows };
        } catch (err) { return { mission: name, slices: [], error: (err as Error).message }; }
      });
      return { project: selected?.id ?? null, missions };
    };
    const registryLoader = (c.get("hostRegistryLoader" as never) as (() => ReturnType<typeof loadHostRegistry>) | undefined) ?? loadHostRegistry;
    const payload = await aggregateFleetScopes({
      listLocalScopes,
      loadRegistry: registryLoader,
      fetchImpl: c.get("remoteFetchImpl" as never) as typeof fetch | undefined,
    });
    return c.json(payload);
  });

  return app;
}
