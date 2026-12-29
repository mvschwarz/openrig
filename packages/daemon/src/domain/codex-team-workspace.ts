import fs from "node:fs";
import path from "node:path";
import { parseSessionName } from "./session-name.js";
import { CodexDiscoveryUnavailable } from "./codex-git-add-dirs.js";

/** The existing pod state scope; malformed and legacy names do not invent a pod. */
export function codexQueueStateRoot(sessionName: string, sharedDocsRoot: string): string | undefined {
  const parsed = parseSessionName(sessionName.trim());
  if (parsed.kind !== "canonical") return undefined;
  const separator = parsed.member.indexOf("-");
  if (separator <= 0 || separator === parsed.member.length - 1) return undefined;
  const pod = parsed.member.slice(0, separator), member = parsed.member.slice(separator + 1);
  if (![pod, member, parsed.rig].every(s => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) return undefined;
  return path.join(sharedDocsRoot, "rigs", parsed.rig, "state", pod);
}

/** The seat's own topology folder (`<topology root>/rigs/<rig>/seats/<seat>`), where its LEARNED.md and recap live, made
 *  ready as a Codex writable root: created when missing, since Codex can't create a folder outside its writable roots.
 *  Only that folder. A malformed name, an unsafe segment, or a symlinked rigs/seats segment gives none, with a warning. */
export function prepareCodexSeatFolder(sessionName: string, topologyRoot: string, reportUnavailable = false): string | undefined {
  const parsed = parseSessionName(sessionName.trim());
  if (parsed.kind !== "canonical") return undefined;
  if (![parsed.rig, parsed.member].every(s => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))) return undefined;
  const folder = path.join(topologyRoot, "rigs", parsed.rig, "seats", parsed.member);
  try {
    if (!path.isAbsolute(topologyRoot)) throw new Error("topology root must be absolute");
    // Checked before creating anything: a symlink in rigs/<rig>/seats/<seat> could point the writable root anywhere.
    let at = topologyRoot;
    for (const segment of ["rigs", parsed.rig, "seats", parsed.member]) {
      at = path.join(at, segment);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(at); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
        throw error;
      }
      if (stat.isSymbolicLink()) throw new Error(`${at} is a symlink`);
    }
    fs.mkdirSync(folder, { recursive: true });
    return folder;
  } catch (error) {
    console.warn(`[openrig] Codex seat folder not added (${folder}): ${(error as Error).message}`);
    if (reportUnavailable) throw new CodexDiscoveryUnavailable(`seat folder ${folder} couldn't be prepared: ${(error as Error).message}`);
    return undefined;
  }
}

export type PrepareCodexSeatFolder = (sessionName: string, reportUnavailable?: boolean) => string | undefined;

/** Only called for the derived team default. No permission/config files are written. */
export function prepareCodexTeamWorkspace(
  sessionName: string, workspaceRoot: string, sharedDocsRoot: string, home: string, createDirs = true, reportUnavailable = false,
): string[] {
  const roots = [workspaceRoot, codexQueueStateRoot(sessionName, sharedDocsRoot)].filter((p): p is string => !!p);
  const homePath = fs.realpathSync(home);
  const failed: string[] = [];
  const prepared = [...new Set(roots)].flatMap(root => {
    try {
      if (!path.isAbsolute(root)) throw new Error("workspace path must be absolute");
      if (!createDirs && !fs.existsSync(root)) return [root];
      // Codex cannot create missing ancestors outside its writable roots. Prepare exactly
      // the selected roots before it starts, including the previously missing pod state leaf.
      if (createDirs) fs.mkdirSync(root, { recursive: true });
      const resolved = fs.realpathSync(root);
      const relativeHome = path.relative(resolved, homePath);
      if (!relativeHome || (!relativeHome.startsWith(`..${path.sep}`) && relativeHome !== ".." && !path.isAbsolute(relativeHome))) {
        throw new Error("team default does not grant the home directory or its ancestors");
      }
      return [root];
    } catch (error) {
      console.warn(`[openrig] Codex team workspace not added (${root}): ${(error as Error).message}`);
      failed.push(root);
      return [];
    }
  });
  // A launch goes on with the roots that were prepared. A caller that asks learns that this answer is partial.
  if (reportUnavailable && failed.length > 0) throw new CodexDiscoveryUnavailable(`team workspace not fully prepared: ${failed.join(", ")}`);
  return prepared;
}

export type PrepareCodexTeamWorkspace = (sessionName: string, createDirs?: boolean, reportUnavailable?: boolean) => string[];

/** The team default's prepared roots for a launch. A failed optional scope preparation leaves the existing launch
 *  available, with a warning, and says it failed (a restart then keeps the roots it knew). */
export function codexTeamWorkspaceRoots(prepare: PrepareCodexTeamWorkspace | undefined, sessionName: string, createDirs = true, reportUnavailable = false): { roots: string[]; failed: boolean } {
  if (!prepare) return { roots: [], failed: false };
  try { return { roots: reportUnavailable ? prepare(sessionName, createDirs, true) : prepare(sessionName, createDirs), failed: false }; }
  catch (error) {
    console.warn(`[openrig] Codex team workspace unavailable: ${(error as Error).message}`);
    return { roots: [], failed: true };
  }
}
