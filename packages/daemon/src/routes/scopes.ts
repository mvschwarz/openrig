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
import { resolveProjectRoot } from "../domain/proof/judgments.js";
import { readSdlcSelection, type SdlcSelectionRead } from "../domain/workflow-guidance.js";
import type { ContextPackLibraryService } from "../domain/context-packs/context-pack-library-service.js";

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
function countsRow(sliceName: string, sliceDir: string, selected: ReturnType<typeof selectedProject>): Record<string, unknown> | null {
  let sourcePath: string | undefined;
  try {
    if (selected) sourcePath = workSource(selected.root, sliceDir, false);
    if (selected) workSource(selected.root, sliceDir);
    const header = projectSliceHeader(realFs, sliceDir);
    if (!header) return null;
    const { content: _content, fm: _fm, ...row } = header;
    return { ...row, ...(sourcePath ? { sourcePath } : {}) };
  } catch (err) {
    return { dirName: sliceName, id: null, displayName: sliceName, error: (err as Error).message, ...(sourcePath ? { sourcePath } : {}),
      status: null, stage: null, locks: { spec: null, delivery: null } };
  }
}

/** The authored SDLC selection for a mission, or one of its slices, through the resolver workflow guidance uses. The chain is
 *  the selected project's own project.yaml (never an ancestor's; without a selected project, the nearest one above the
 *  mission, as readiness finds it), then mission.yaml, then the slice's slice.yaml. A manifest absent at its level declares
 *  nothing there. Read-only: no workflow, queue or file state. */
function selectionRead(library: ContextPackLibraryService | undefined, selected: ProjectRead | null, missionDir: string, sliceDir?: string): SdlcSelectionRead {
  const gaps: string[] = [], contextRefs: string[] = [];
  let projectRoot = selected?.root;
  if (!projectRoot) {
    try { projectRoot = resolveProjectRoot(missionDir); } catch { gaps.push(`Project unresolved: no project.yaml at or above ${missionDir}`); }
  }
  const present = (file: string) => { try { fs.lstatSync(file); return true; } catch { return false; } };
  for (const file of [projectRoot && path.join(projectRoot, "project.yaml"), path.join(missionDir, "mission.yaml"), sliceDir && path.join(sliceDir, "slice.yaml")]) {
    if (!file || !present(file)) continue;
    try { if (selected) insideProject(selected.root, file); contextRefs.push(file); } catch (err) { gaps.push((err as Error).message); }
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
    const mission = c.req.query("mission");
    if (selected && mission) projectMission(selected, mission);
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
      let sourcePath: string | undefined;
      try {
        if (selected) sourcePath = workSource(selected.root, path.join(r.root, missionName, "slices", dirName), false);
        if (selected) workSource(selected.root, path.join(r.root, missionName, "slices", dirName));
        const d = projectSliceScope(realFs, path.join(r.root, missionName, "slices", dirName), readPolicy, bound);
        if (!d) return null;
        // The TUI one-read hydrate: narrative CONTENT rides inline for the `n` DISPLAY —
        // still never a data source (the projection never reads it for counts). Read only when detail is asked for.
        const narrative = wantDetail && d.progressPath ? realFs.readFile(d.progressPath) : null;
        return { ...d, narrative, ...(sourcePath ? { sourcePath } : {}) };
      } catch (err) {
        return { dirName, id: null, displayName: dirName, error: (err as Error).message, ...(sourcePath ? { sourcePath } : {}),
          status: null, stage: null, locks: { spec: null, delivery: null }, proof: { paired: 0, total: 0 },
          intent: "", miniRequirements: [], proofContract: [], progressPath: null, specShaShort: null, prdExists: false, narrative: null };
      }
    };
    const countsFor = (missionName: string, dirName: string) => countsRow(dirName, path.join(r.root, missionName, "slices", dirName), selected);
    const missionFor = (name: string) => {
      if (selected) projectMission(selected, name);
      const dir = path.join(r.root, name);
      const dirs = realFs.listDir(path.join(dir, "slices")).filter(s => realFs.isDirectory(path.join(dir, "slices", s)));
      const own = wantSelection ? { selection: selectionRead(library, selected, dir) } : {};
      // A row that failed its own read still carries the selection: missing data never erases what is readable.
      const withSelection = <T extends object>(row: T | null, s: string) => row && wantSelection ? { ...row, selection: selectionRead(library, selected, dir, path.join(dir, "slices", s)) } : row;
      if (wantCounts) return { mission: name, ...own, slices: dirs.map(s => withSelection(countsFor(name, s), s)).filter((s): s is NonNullable<typeof s> => s !== null) };
      const slices = dirs.map(s => withSelection(detailFor(name, s), s)).filter((s): s is NonNullable<typeof s> => s !== null);
      return { mission: name, ...own, slices: wantDetail ? slices : slices.map(({ intent, miniRequirements, proofContract, progressPath, specShaShort, prdExists, narrative, ...summary }) => summary), readiness: readMissionReadiness(dir, readPolicy, bound) };
    };
    if (mission) {
      if (!realFs.isDirectory(path.join(r.root, mission))) return c.json({ error: "mission_not_found", mission }, 404);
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
    const slice = c.req.query("slice");
    if (selected && slice && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!mission || !slice) return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    if (selected && slice) workSource(selected.root, path.join(r.root, mission!, "slices", slice));
    const detail = projectSliceScope(realFs, path.join(r.root, mission, "slices", slice), undefined, selected?.root);
    if (!detail) return c.json({ error: "slice_not_found", mission, slice }, 404);
    if (c.req.query("selection") !== "1") return c.json(detail);
    const library = c.get("contextPackLibrary" as never) as ContextPackLibraryService | undefined;
    return c.json({ ...detail, selection: selectionRead(library, selected, path.join(r.root, mission), path.join(r.root, mission, "slices", slice)) });
  });

  app.get("/narrative", (c) => {
    const r = rootOf(c);
    if ("error" in r) return r.error;
    const selected = selectedProject(c);
    const mission = c.req.query("mission");
    if (selected && mission) projectMission(selected, mission);
    const slice = c.req.query("slice");
    if (selected && slice && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slice)) return c.json({ error: "invalid_slice" }, 400);
    if (!mission || !slice) return c.json({ error: "missing_params", hint: "?mission=&slice=" }, 400);
    const p = path.join(r.root, mission, "slices", slice, "PROGRESS.md");
    if (selected) insideProject(selected.root, p);
    const content = realFs.readFile(p);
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
          const dir = path.join(root.root, name);
          const rows: Record<string, unknown>[] = [];
          for (const s of realFs.listDir(path.join(dir, "slices")).filter((e) => realFs.isDirectory(path.join(dir, "slices", e)))) {
            const row = countsRow(s, path.join(dir, "slices", s), selected);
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
