import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);
const workspace = z.object({ workspaceRoot: z.string(), repos: z.array(z.object({ path: z.string().min(1) })),
  knowledgeRoot: z.string().optional() });
export type WorkspaceProbe = "clean" | "dirty-workspace" | "defer-probe-failed";

export function reapWorkspacePaths(raw: string | null, cwds: readonly string[]): readonly string[] {
  if (raw === null) return [...new Set(cwds)];
  const parsed = workspace.parse(JSON.parse(raw));
  return [...new Set([...parsed.repos.map(repo => repo.path), ...(parsed.knowledgeRoot ? [parsed.knowledgeRoot] : []), ...cwds])];
}

// #3836 review: inherited repo-location variables can point the probe at another clean
// repository and report a dirty workspace as clean. Strip them before spawning git.
// GIT_CEILING_DIRECTORIES is a discovery limit: an inherited ceiling can stop git
// finding the real parent repository of a seat subdirectory and make it look like
// a non-repository (CodeRabbit major on #5127).
const REPO_LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"];

// #5092: a seat cwd that is not a git repository at all (e.g. a read-only helper
// folder) has no git state for this probe to protect. Git reports the discovery
// failure with the "(or any … parent …)" wording, but a damaged or unreadable
// `.git` can emit the same wording. Only treat it as a missing repository when no
// `.git` metadata exists anywhere up the ancestry; an existing but invalid `.git`
// must stay uncertain and defer.
function isMissingRepositoryError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as { stderr?: unknown; message?: unknown };
  const stderr = typeof e.stderr === "string" ? e.stderr
    : e.stderr instanceof Uint8Array ? Buffer.from(e.stderr).toString("utf8")
    : typeof e.message === "string" ? e.message : "";
  return /not a git repository \(or any (?:of the )?parent/i.test(stderr);
}

function hasGitMetadataInAncestry(start: string): boolean {
  // Canonicalize first: a symlinked cwd must be walked along its physical
  // ancestry, matching where Git looks for the repository (CodeRabbit major).
  let dir: string;
  try {
    dir = realpathSync(start);
  } catch {
    // Cannot resolve the physical path; stay uncertain rather than skip.
    return true;
  }
  for (;;) {
    try {
      // lstat keeps a broken `.git` symlink visible as metadata that cannot be
      // validated (existsSync would report it missing).
      lstatSync(`${dir}/.git`);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return true;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

export async function probeReapWorkspace(paths: readonly string[]): Promise<WorkspaceProbe> {
  if (paths.length === 0) return "defer-probe-failed";
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !REPO_LOCATION_VARS.includes(key)));
    for (const cwd of paths) {
      const options = { cwd, timeout: 10_000, maxBuffer: 1024 * 1024, env: { ...env, GIT_OPTIONAL_LOCKS: "0" } };
      // --ignore-submodules=none: repository config (submodule.<name>.ignore=all) must not
      // be able to hide dirty-submodule evidence from the safety probe.
      let statusStdout = "";
      try {
        const status = await exec("git", ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], options);
        statusStdout = typeof status.stdout === "string" ? status.stdout : Buffer.from(status.stdout).toString("utf8");
      } catch (error) {
        // A path with no repository anywhere in its ancestry is not a probe
        // failure: skip it and keep judging the remaining paths. If `.git`
        // exists but is damaged/unreadable (same wording), stay uncertain and
        // defer. Any other git error also defers.
        if (isMissingRepositoryError(error) && !hasGitMetadataInAncestry(cwd)) continue;
        throw error;
      }
      if (statusStdout.trim()) return "dirty-workspace";
      // Missing upstream, detached HEAD or unreadable history is uncertainty, not proof of a pushed tree.
      const ahead = await exec("git", ["rev-list", "--count", "@{upstream}..HEAD"], options);
      if (!/^\d+\s*$/.test(ahead.stdout)) return "defer-probe-failed";
      if (Number(ahead.stdout) > 0) return "dirty-workspace";
    }
    return "clean";
  } catch (error) {
    if (error instanceof Error) return "defer-probe-failed";
    throw error;
  }
}
