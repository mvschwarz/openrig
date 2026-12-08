/**
 * Bundle plugins router (Item 6 / slice-05 Checkpoint 7.3c).
 *
 * Pure function. Copies plugin trees declared in a bundle manifest's
 * plugins[] block from the bundle's extracted tree to the operator plugins
 * library (per-id subdir). Mirrors the bundle-skills-router pattern: FsOps
 * injection; both-sides path containment (banked
 * feedback_pre_existing_trust_boundary_reuse_canonical_helper addendum:
 * contain BOTH source AND target when handling untrusted path input);
 * missing source surfaces as status=missing; unsafe paths rejected with
 * status=unsafe.
 *
 * Per orch-ratified HYBRID decision: v0 source.kind is local only (path
 * under the bundle's extracted tree). Other kinds (external operator-host
 * paths, remote fetch) reserved for future.
 *
 * /install handler integration lands at Checkpoint 7.3d.
 */

import nodePath from "node:path";

/** Filesystem injection point — real impl wraps node:fs. Tests substitute in-memory. */
export interface PluginsRouterFsOps {
  exists: (path: string) => boolean;
  isDirectory: (path: string) => boolean;
  mkdirp: (path: string) => void;
  copyDir: (src: string, dest: string) => void;
  /** Relative paths under a directory, recursively (used to compare an installed copy). */
  listFiles: (dir: string) => string[];
  readFileBuffer: (path: string) => Buffer;
  /** A file's permission bits, compared before a copy is skipped. */
  statMode: (path: string) => number;
}

/** Whether an installed file matches the bundle's copy in both content and permission bits. An
 *  unreadable destination cannot be compared, so it reads as different and the copy replaces it. */
function matchesCopy(fs: PluginsRouterFsOps, sourceAbs: string, installedAbs: string): boolean {
  try {
    return (fs.statMode(installedAbs) & 0o777) === (fs.statMode(sourceAbs) & 0o777)
      && fs.readFileBuffer(installedAbs).equals(fs.readFileBuffer(sourceAbs));
  } catch {
    return false;
  }
}

/** A plugin reference in the bundle manifest. Matches the daemon's BundlePluginReference shape. */
export interface PluginRoutingInput {
  id: string;
  source: { kind: "local"; path: string };
}

/** Inputs to routePlugins. */
export interface RoutePluginsInput {
  /** Absolute path to the bundle's extracted root (tmp dir from unpack). */
  bundleRoot: string;
  /** Plugin references declared in the manifest. */
  declaredPlugins: PluginRoutingInput[];
  /** Absolute path to the operator plugins library (default ~/.openrig/plugins). */
  targetPluginsDir: string;
}

/** One routed plugin (or one rejection). */
export interface RoutedPluginRecord {
  /** Plugin id from manifest.plugins[].id. */
  id: string;
  /** "routed" = the plugin's files were merged into the target; "missing" =
   * source not in bundle; "unsafe" = source or target escapes its bounding
   * directory; "not_directory" = source path is not a directory;
   * "already_installed" = every file the bundle declares already matches the
   * installed copy, so nothing was written. */
  status: "routed" | "missing" | "unsafe" | "not_directory" | "already_installed";
  /** For a routed plugin, the files this install's copy wrote, relative to the
   * plugin's target directory (every file of the bundle's plugin tree, since the
   * directory copy rewrites each one). Empty when the copy wrote nothing. */
  changedFiles?: string[];
  /** Where the plugin landed in the target library (absolute path), if routed. */
  installedAt?: string;
  /** Human-readable detail. */
  detail?: string;
}

/** Aggregate routing result. */
export interface RoutePluginsResult {
  records: RoutedPluginRecord[];
  routedCount: number;
  rejectedCount: number;
}

/**
 * Route each declared plugin from the bundle tree to the operator plugins
 * library as <targetPluginsDir>/<id>/. Per-plugin safety: BOTH source path
 * (under bundleRoot) AND target path (under targetPluginsDir) are
 * containment-checked. Banked both-sides-of-trust-boundary lesson applied.
 */
export function routePlugins(input: RoutePluginsInput, fs: PluginsRouterFsOps): RoutePluginsResult {
  const records: RoutedPluginRecord[] = [];
  const bundleRootResolved = nodePath.resolve(input.bundleRoot);
  const targetRootResolved = nodePath.resolve(input.targetPluginsDir);
  fs.mkdirp(input.targetPluginsDir);

  for (const plugin of input.declaredPlugins) {
    if (!plugin.id || plugin.source.kind !== "local") {
      records.push({
        id: plugin.id || "(unknown)",
        status: "unsafe",
        detail: `plugin reference invalid: id required and source.kind must be 'local' (other kinds reserved for future)`,
      });
      continue;
    }
    // Source containment: source.path must resolve inside bundleRoot
    const sourceAbs = nodePath.resolve(input.bundleRoot, plugin.source.path);
    if (sourceAbs !== bundleRootResolved && !sourceAbs.startsWith(bundleRootResolved + nodePath.sep)) {
      records.push({
        id: plugin.id,
        status: "unsafe",
        detail: `plugin source path '${plugin.source.path}' escapes bundle workspace; rejected`,
      });
      continue;
    }
    if (!fs.exists(sourceAbs)) {
      records.push({
        id: plugin.id,
        status: "missing",
        detail: `plugin source '${plugin.source.path}' not present in bundle; skipped`,
      });
      continue;
    }
    if (!fs.isDirectory(sourceAbs)) {
      records.push({
        id: plugin.id,
        status: "not_directory",
        detail: `plugin source '${plugin.source.path}' is not a directory; skipped`,
      });
      continue;
    }
    // Target containment: id must produce a path inside targetPluginsDir
    const targetAbs = nodePath.resolve(input.targetPluginsDir, plugin.id);
    if (targetAbs !== targetRootResolved && !targetAbs.startsWith(targetRootResolved + nodePath.sep)) {
      records.push({
        id: plugin.id,
        status: "unsafe",
        detail: `plugin id '${plugin.id}' would resolve outside target plugins library; rejected`,
      });
      continue;
    }
    // An install merges into a plugin the library already holds: same-named files are replaced, files
    // only the installed copy has stay. A copy where every declared file already matches writes nothing
    // and is reported as already_installed. Otherwise the directory copy rewrites the whole source
    // tree, so the record names every source file rather than only the ones whose bytes differed.
    const sourceFiles = fs.listFiles(sourceAbs);
    // Skip the copy only when a file matches in content AND permissions: an installed script with the
    // bundle's bytes but without its execute bit still needs the copy, which restores the mode.
    const unchanged = fs.exists(targetAbs) && sourceFiles.every((relativePath) =>
      fs.exists(nodePath.join(targetAbs, relativePath))
      && matchesCopy(fs, nodePath.join(sourceAbs, relativePath), nodePath.join(targetAbs, relativePath)));
    if (unchanged) {
      records.push({
        id: plugin.id,
        status: "already_installed",
        installedAt: targetAbs,
        changedFiles: [],
      });
      continue;
    }
    fs.copyDir(sourceAbs, targetAbs);
    records.push({
      id: plugin.id,
      status: "routed",
      installedAt: targetAbs,
      changedFiles: sourceFiles,
    });
  }

  const routedCount = records.filter((r) => r.status === "routed").length;
  const rejectedCount = records.length - routedCount;
  return { records, routedCount, rejectedCount };
}
