// #5016: what Codex 0.178.0 and later restore when a conversation resumes, read the way Codex reads it, and the plain
// words for what a resume or fork can't keep.
//
// Codex restores a resumed conversation's workspace folders from the newest settings record that conversation owns
// (an `event_msg` whose payload is `thread_settings_applied` with its own `thread_id`); only when it has none does it use
// the first line's `session_meta`. An owned record without a folder list means the working folder only; it never falls
// back to older metadata, and a fork's copies of its parent's records aren't the fork's own. The saved working folder is
// re-pointed at the resume's `-C` (codex-rs history/src/lib.rs `resumed_thread_settings`; app-server thread_processor.rs,
// thread/resume; utils/path-utils `replace_path_and_deduplicate`, all at rust-v0.178.0).

import fs from "node:fs";
import nodePath from "node:path";
import Database from "better-sqlite3";
import { parse as parseToml } from "smol-toml";
import { shellWords } from "../adapters/shell-quote.js";
import { scanRolloutTail, type CodexPermissionEnvelope } from "./codex-rebuild-permissions.js";
import { resolveCodexDbPaths } from "./codex-thread-id.js";
import { isPathInsideRoot } from "./cwd-resolution.js";
import { findNativeRecord } from "./native-session-history.js";

/** How far back from a rollout's end the reader looks for the conversation's newest settings record. */
const MAX_SETTINGS_SCAN_BYTES = 128 * 1024 * 1024;
const SETTINGS_MARKER = '"thread_settings_applied"';

/** The permissions a conversation's own settings record says it last ran with. A field is absent when the record
 *  doesn't hold it in a shape this reads. `sandbox` is read-only, workspace-write, danger-full-access, or a named
 *  permission profile as `permissions:<id>`. */
export interface CodexPolicySelection {
  approval?: string;
  sandbox?: string;
  network?: boolean;
}

/** The workspace folders Codex will restore for a resumed conversation. */
export type CodexThreadSavedRoots =
  /** A saved folder list, from the conversation's newest own settings record or else its startup metadata, with the
   *  saved working folder already re-pointed at the resume's. */
  | { state: "explicit"; source: "settings" | "session_meta"; roots: string[]; cwd?: string; policy?: CodexPolicySelection }
  /** No saved folder list (an own settings record without one, or none at all): Codex restores the working folder only. */
  | { state: "missing_metadata"; source: "settings" | "none"; cwd?: string; policy?: CodexPolicySelection }
  | { state: "unavailable"; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parseStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((item) => typeof item === "string") ? [...value] : undefined;
}

function canonicalRoot(root: string): string {
  const resolved = nodePath.resolve(root);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // A folder that isn't there: its nearest existing parent's real path, so it still compares with one that is.
    const parent = nodePath.dirname(resolved);
    return parent === resolved ? resolved : nodePath.join(canonicalRoot(parent), nodePath.basename(resolved));
  }
}

function firstLine(error: unknown): string {
  return String(error instanceof Error ? error.message : error).split("\n")[0] ?? "unknown error";
}

/** Where a Codex home keeps a conversation's rollout: its state database's `rollout_path` when that file is there, else the
 *  `sessions/` file named for it. `lookup` says why there is none: "absent" only when the filesystem says so. */
export function findCodexRollout(codexHome: string, threadId: string): { path: string } | { path?: undefined; lookup: "absent" | "unknown" } {
  for (const dbPath of resolveCodexDbPaths("", "state", undefined, codexHome)) {
    let db: Database.Database | undefined;
    try {
      db = new Database(dbPath, { readonly: true });
      const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1").get(threadId) as { rollout_path?: unknown } | undefined;
      if (typeof row?.rollout_path === "string" && row.rollout_path.trim() && fs.existsSync(row.rollout_path)) return { path: row.rollout_path };
    } catch {
      // No native state in this file: try the next one, then the sessions folder.
    } finally {
      db?.close();
    }
  }
  const record = findNativeRecord(codexHome, "codex", threadId);
  return record === "absent" || record === "unknown" ? { lookup: record } : { path: record };
}

const BUILT_IN_PROFILES: Record<string, string> = {
  ":read-only": "read-only",
  ":workspace": "workspace-write",
  ":danger-full-access": "danger-full-access",
};

function profileSelection(id: string): string {
  return BUILT_IN_PROFILES[id] ?? `permissions:${id}`;
}

/** The selection an owned settings record holds (`ThreadSettingsSnapshot`): its named profile when one is active, else what
 *  its compiled permission profile is (Disabled is full access; a managed one that lets anything be written is
 *  workspace-write, one that doesn't is read-only). Anything else stays unread. */
function settingsPolicy(settings: Record<string, unknown>): CodexPolicySelection {
  const policy: CodexPolicySelection = {};
  if (typeof settings.approval_policy === "string") policy.approval = settings.approval_policy;
  const active = isRecord(settings.active_permission_profile) && typeof settings.active_permission_profile.id === "string"
    ? settings.active_permission_profile.id : undefined;
  const profile = isRecord(settings.permission_profile) ? settings.permission_profile : undefined;
  if (active) policy.sandbox = profileSelection(active);
  else if (profile?.type === "disabled") policy.sandbox = "danger-full-access";
  else if (profile?.type === "managed" && isRecord(profile.file_system) && profile.file_system.type === "restricted"
    && Array.isArray(profile.file_system.entries)) {
    policy.sandbox = profile.file_system.entries.some((entry) => isRecord(entry) && entry.access === "write") ? "workspace-write" : "read-only";
  }
  if (profile?.network === "enabled") policy.network = true;
  else if (profile?.network === "restricted") policy.network = false;
  return policy;
}

/** Codex's own re-pointing: each saved root equal to the saved working folder becomes the resume's, then duplicates go. */
function repointRoots(roots: readonly string[], savedCwd: string | undefined, resumeCwd: string): string[] {
  const moved = savedCwd === undefined ? [...roots] : roots.map((root) => (root === savedCwd ? resumeCwd : root));
  return [...new Set(moved)];
}

/**
 * The workspace folders Codex 0.178.0 or later will restore when `threadId` in `codexHome` resumes in `resumeCwd`, read as
 * Codex reads them (see the top of this file). Only the rollout's first line is its own metadata; any later `session_meta`
 * is a parent's, copied into a fork, and is never read. Unavailable, with the reason, when the record can't be read or the
 * settings record could lie beyond the bounded scan.
 */
export function inspectCodexThreadSavedRoots(
  threadId: string | undefined,
  codexHome: string | undefined,
  resumeCwd: string,
): CodexThreadSavedRoots {
  const id = threadId?.trim();
  if (!id) return { state: "unavailable", reason: "no conversation id was given" };
  if (!codexHome?.trim()) return { state: "unavailable", reason: "the seat's Codex home is unknown" };
  const rollout = findCodexRollout(codexHome, id);
  if ("lookup" in rollout) {
    return { state: "unavailable", reason: rollout.lookup === "unknown" ? "its sessions folder couldn't be read" : "its saved record wasn't found" };
  }

  type Found = { settings: Record<string, unknown> } | { error: string };
  let scan: { header: Record<string, unknown>; found: Found | undefined; reachedStart: boolean } | null;
  try {
    scan = scanRolloutTail<Found>(rollout.path, id, SETTINGS_MARKER, MAX_SETTINGS_SCAN_BYTES, (line, terminated) => {
      let entry: { type?: unknown; payload?: unknown };
      try {
        entry = JSON.parse(line) as typeof entry;
      } catch (error) {
        // A last line a running Codex is still writing isn't a record yet; any other unreadable one could be the newest.
        return terminated ? { error: `a settings record in its rollout couldn't be read (${firstLine(error)})` } : undefined;
      }
      const payload = isRecord(entry.payload) ? entry.payload : undefined;
      if (entry.type !== "event_msg" || payload?.type !== "thread_settings_applied" || payload.thread_id !== id) return undefined;
      return isRecord(payload.thread_settings) ? { settings: payload.thread_settings } : { error: "its newest settings record has no settings" };
    });
  } catch (error) {
    return { state: "unavailable", reason: `its rollout couldn't be read (${firstLine(error)})` };
  }
  if (!scan) return { state: "unavailable", reason: "its rollout doesn't start with this conversation's own metadata" };
  const found = scan.found;
  if (found && "error" in found) return { state: "unavailable", reason: found.error };
  if (found) {
    const { settings } = found;
    const savedCwd = typeof settings.cwd === "string" && settings.cwd.trim() ? settings.cwd : undefined;
    const policy = settingsPolicy(settings);
    if (settings.runtime_workspace_roots === undefined || settings.runtime_workspace_roots === null) {
      return { state: "missing_metadata", source: "settings", cwd: resumeCwd, policy };
    }
    const roots = parseStringArray(settings.runtime_workspace_roots);
    if (!roots) return { state: "unavailable", reason: "its newest settings record has a folder list in a shape OpenRig doesn't read" };
    return { state: "explicit", source: "settings", roots: repointRoots(roots, savedCwd, resumeCwd), cwd: resumeCwd, policy };
  }
  if (!scan.reachedStart) {
    return { state: "unavailable", reason: `no settings record was found in the newest ${MAX_SETTINGS_SCAN_BYTES / (1024 * 1024)} MiB of its rollout, which is larger` };
  }
  const header = scan.header;
  const savedCwd = typeof header.cwd === "string" && header.cwd.trim() ? header.cwd : undefined;
  const roots = parseStringArray(header.runtime_workspace_roots);
  if (roots) return { state: "explicit", source: "session_meta", roots: repointRoots(roots, savedCwd, resumeCwd), cwd: resumeCwd };
  return { state: "missing_metadata", source: "none", cwd: resumeCwd };
}

/** The permissions a launch's own arguments select, read from those arguments (its posture and network segment). A field
 *  is absent when they leave it to Codex's configuration or a named Codex profile. */
export function codexRequestedPolicy(args: string): CodexPolicySelection {
  const words = shellWords(args);
  const policy: CodexPolicySelection = {};
  let defaultPermissions: string | undefined;
  let permissionsConfig: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const value = words[index + 1];
    if (value === undefined) break;
    if (word === "-s" || word === "--sandbox") { policy.sandbox = value; index += 1; }
    else if (word === "-a" || word === "--ask-for-approval") { policy.approval = value; index += 1; }
    else if (word === "-c" || word === "--config") {
      index += 1;
      if (value === "sandbox_workspace_write.network_access=true") policy.network = true;
      else if (value === "sandbox_workspace_write.network_access=false") policy.network = false;
      else if (value.startsWith("default_permissions=")) {
        try { const parsed = JSON.parse(value.slice("default_permissions=".length)); if (typeof parsed === "string") defaultPermissions = parsed; } catch { /* unread */ }
      } else if (value.startsWith("permissions=")) permissionsConfig = value;
    }
  }
  if (!policy.sandbox && defaultPermissions) {
    policy.sandbox = profileSelection(defaultPermissions);
    if (permissionsConfig) {
      try {
        const named = (parseToml(permissionsConfig) as { permissions?: Record<string, unknown> }).permissions?.[defaultPermissions];
        const enabled = isRecord(named) && isRecord(named.network) ? named.network.enabled : undefined;
        if (typeof enabled === "boolean") policy.network = enabled;
      } catch { /* unread */ }
    }
  }
  // The legacy read-only sandbox never has network; full access has no network rule to compare.
  if (policy.sandbox === "read-only") policy.network = false;
  if (policy.sandbox === "danger-full-access") delete policy.network;
  return policy;
}

function selectionValue(field: keyof CodexPolicySelection, value: string | boolean): string {
  if (field === "network") return value ? "on" : "off";
  const text = String(value);
  return field === "sandbox" && text.startsWith("permissions:") ? `permission profile ${text.slice("permissions:".length)}` : text;
}

function selectionLabel(field: keyof CodexPolicySelection, value: string | boolean): string {
  const text = selectionValue(field, value);
  return text.startsWith("permission profile ") ? text : `${field} ${text}`;
}

/** The launch note for a resume whose own permission arguments replace a different selection the conversation saved.
 *  Codex 0.178.0 and later apply an explicit -s, -a, network or permissions choice over the saved one; nothing is removed
 *  here. Only fields both sides state are compared, and a conversation without its own settings record gets no note. */
export function codexResumePolicyWarning(opts: {
  codexVersion: string;
  threadId: string;
  saved: CodexThreadSavedRoots;
  requested: CodexPolicySelection;
}): string | undefined {
  if (opts.saved.state === "unavailable" || opts.saved.source !== "settings" || !opts.saved.policy) return undefined;
  const saved = opts.saved.policy;
  const changes: string[] = [];
  for (const field of ["sandbox", "approval", "network"] as const) {
    const want = opts.requested[field];
    const had = saved[field];
    if (want === undefined || had === undefined || want === had) continue;
    changes.push(`${selectionLabel(field, want)} (it last ran with ${selectionValue(field, had)})`);
  }
  if (changes.length === 0) return undefined;
  return `Codex ${opts.codexVersion} resumes conversation ${opts.threadId} with this seat's permissions, which replace the ones it last ran with: ${changes.join("; ")}. To keep the conversation's own choice, set the seat's permissions to match (rig seat set-permissions).`;
}

/** Unique `expectedRoots` that are absent from `restoredRoots` (comparing canonical paths). */
export function findMissingCodexRoots(expectedRoots: readonly string[], restoredRoots: readonly string[]): string[] {
  const uniqueExpected: string[] = [];
  const seen = new Set<string>();
  for (const root of expectedRoots) {
    if (!root) continue;
    const key = canonicalRoot(root);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueExpected.push(root);
  }
  const restoredSet = new Set(restoredRoots.map(canonicalRoot));
  return uniqueExpected.filter((root) => !restoredSet.has(canonicalRoot(root)));
}

/** What is at `path`, read the way Codex's Rust `is_dir`, `is_file` and `exists` read it: a path whose metadata can't be
 *  read counts as absent. Codex runs as the same user, so it sees the same. */
function pathKind(path: string): "dir" | "file" | "other" | "none" {
  try {
    const stat = fs.statSync(path);
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other";
  } catch {
    return "none";
  }
}

/** The existing folder a root's `.git` file names with `gitdir: <path>` (relative to the root), read as Codex 0.179.0 reads
 *  it (codex-rs protocol/src/permissions.rs read_gitdir_pointer and resolve_gitdir_from_file :3096-3158): a `.git` file
 *  that can't be read names none. */
function codexGitdirTarget(root: string): string | undefined {
  const dotGit = nodePath.join(root, ".git");
  if (pathKind(dotGit) !== "file") return undefined;
  let text: string;
  try {
    text = fs.readFileSync(dotGit, "utf8").trim();
  } catch {
    return undefined;
  }
  const colon = text.indexOf(":");
  const gitdir = colon >= 0 && text.slice(0, colon).trim() === "gitdir" ? text.slice(colon + 1).trim() : "";
  const target = gitdir ? nodePath.resolve(root, gitdir) : undefined;
  return target && pathKind(target) !== "none" ? canonicalRoot(target) : undefined;
}

/**
 * Whether `folder` is writable through one of these writable roots: inside one (canonical paths, whole path parts, so
 * /a/bc isn't inside /a/b) and not in a folder Codex 0.179.0 keeps read-only there (codex-rs protocol/src/permissions.rs):
 * - `.git`, here always, and `.agents` and `.aws` when they're folders, and `.codex` when it's a folder or the root is
 *   the working folder (default_read_only_subpaths_for_writable_root :2799-2842);
 * - the folder any root's `.git` file points to, inside every broader root, unless the list names it exactly (:1824-1875
 *   collects them from every writable entry; :1994-2052 carves them out of broader roots).
 */
function codexRootsCover(roots: readonly string[], cwd: string): (folder: string) => boolean {
  const cwdKey = canonicalRoot(cwd);
  const bases = [...new Set(roots.map(canonicalRoot))];
  const gitdirs = bases.map(codexGitdirTarget).filter((target): target is string => !!target && !bases.includes(target));
  const readOnly = new Map<string, string[]>();
  const readOnlyIn = (base: string): string[] => {
    let paths = readOnly.get(base);
    if (!paths) {
      const named = [".git", ".agents", ".aws", ".codex"].filter((name) => name === ".git"
        || (name === ".codex" && base === cwdKey) || pathKind(nodePath.join(base, name)) === "dir");
      paths = [...named.map((name) => canonicalRoot(nodePath.join(base, name))),
        ...gitdirs.filter((target) => isPathInsideRoot(target, base))];
      readOnly.set(base, paths);
    }
    return paths;
  };
  return (folder) => {
    const path = canonicalRoot(folder);
    return bases.some((base) => isPathInsideRoot(path, base) && !readOnlyIn(base).some((inside) => isPathInsideRoot(path, inside)));
  };
}

/**
 * The launch note for a resume on Codex 0.178.0 or later, which leaves out --add-dir: the folders OpenRig would have added
 * that Codex won't restore. `replacedBy` is a nonempty writable_roots list this launch sets, which replaces the saved
 * folders (Codex adds the working folder to it): the note names every folder the conversation saved or OpenRig expects
 * that the list leaves out, and says to add them to that list, which a resume uses as given. A saved list is restored
 * exactly as it is: Codex adds the working folder only when there is no saved list (core config/mod.rs at rust-v0.178.0
 * uses a given list as supplied). So a saved list without the working folder loses it, and an empty one leaves the seat
 * no workspace folder at all (Codex 0.179.0 wrote write access to its temporary folders only, and /status showed "custom
 * permissions"). With no saved list Codex restores the working folder alone.
 */
export function codexOmittedRootsWarning(opts: {
  codexVersion: string;
  threadId?: string;
  cwd: string;
  expectedRoots: readonly string[];
  saved: CodexThreadSavedRoots;
  replacedBy?: readonly string[];
}): string | undefined {
  const conversation = opts.threadId?.trim() ? `conversation ${opts.threadId.trim()}` : "the latest conversation (--last)";
  const refused = `Codex ${opts.codexVersion} refuses --add-dir on resume, so OpenRig left it out`;
  if (opts.replacedBy?.length) {
    // The list replaces what the conversation saved, so a saved folder OpenRig doesn't expect is lost too (#4925: Codex
    // 0.179.0 dropped all four saved extra folders, and a note from OpenRig's own list named three).
    // A folder inside the working folder or a listed root is still writable, except where Codex keeps it read-only.
    const known = opts.saved.state === "explicit" ? [...opts.expectedRoots, ...opts.saved.roots] : opts.expectedRoots;
    const retained = [opts.cwd, ...opts.replacedBy];
    const covered = codexRootsCover(retained, opts.cwd);
    const lost = findMissingCodexRoots(known, retained).filter((folder) => !covered(folder));
    const replaced = `${refused}. This seat's codex_permissions set writable_roots to ${JSON.stringify(opts.replacedBy)}, which replaces the folders ${conversation} saved`;
    const keep = "To keep them on this same conversation, add them to writable_roots in this seat's codex_permissions (rig seat set-permissions --codex-permissions), then stop the seat with rig seat stop and launch it with rig launch (for a seat outside a pod, with --snapshot-id), which resumes this conversation with that list in place of the saved one.";
    if (opts.saved.state === "unavailable") {
      const cant = lost.length ? `can't write in ${lost.join(", ")}, and may not be able to write in other folders it saved`
        : "may not be able to write in some of them";
      return `${replaced}. OpenRig couldn't check which ones (${opts.saved.reason}), so the resumed seat ${cant}. ${keep}`;
    }
    if (lost.length === 0) return undefined;
    return `${replaced}, so the resumed seat can't write in ${lost.join(", ")}. ${keep}`;
  }
  const expected = findMissingCodexRoots(opts.expectedRoots, [opts.cwd]);
  // A saved list without the working folder, an empty one included, loses the working folder too. Only a seat that
  // expects writable folders is told so (full access writes anywhere and read-only writes nowhere; both are called with
  // no expected roots).
  const cwdLost = opts.expectedRoots.length > 0 && opts.saved.state === "explicit"
    && findMissingCodexRoots([opts.cwd], opts.saved.roots).length > 0;
  if (expected.length === 0 && !cwdLost) return undefined;
  const lead = `${refused}; Codex restores the folders ${conversation} saved instead.`;
  const fix = "Starting the seat fresh adds them again; resuming this conversation can't.";
  if (opts.saved.state === "unavailable") {
    return `${lead} OpenRig couldn't check which ones (${opts.saved.reason}), so the resumed seat may not be able to write in ${expected.join(", ")}.`;
  }
  if (opts.saved.state === "explicit") {
    const restored = opts.saved.roots;
    const others = findMissingCodexRoots(expected, restored);
    const lost = [...(cwdLost ? [opts.cwd] : []), ...others];
    if (lost.length === 0) return undefined;
    if (restored.length === 0) {
      return `${lead} Its saved folder list is empty, so Codex restores no workspace folder, not even its working folder, and the resumed seat can't write in ${lost.join(", ")}. ${fix}`;
    }
    if (cwdLost) {
      const also = others.length ? ` or ${others.join(", ")}` : "";
      return `${lead} They don't include its working folder (${opts.cwd})${also}, so the resumed seat can't write there: Codex adds the working folder only when a conversation saved no folder list. ${fix}`;
    }
    return `${lead} They don't include ${lost.join(", ")}, so the resumed seat can't write there. ${fix}`;
  }
  const missing = findMissingCodexRoots(expected, []);
  if (missing.length === 0) return undefined;
  const why = opts.saved.source === "settings" ? "Its saved settings name no folders" : "It has no saved folder list";
  return `${lead} ${why}, so Codex restores only its working folder (${opts.cwd}) and the resumed seat can't write in ${missing.join(", ")}. ${fix}`;
}

/** The launch note for a fork on Codex 0.178.0 or later, which refuses --add-dir: the forked conversation's workspace
 *  folder is its working folder only (the fork request carries `-C` and no additions). */
export function codexForkRootsWarning(opts: { codexVersion: string; cwd: string; expectedRoots: readonly string[] }): string | undefined {
  const left = findMissingCodexRoots(opts.expectedRoots, [opts.cwd]);
  if (left.length === 0) return undefined;
  return `Codex ${opts.codexVersion} refuses --add-dir on fork, so OpenRig left it out: the forked seat can write only in its working folder (${opts.cwd}), not in: ${left.join(", ")}.`;
}

/** The launch note for a plain-floor fork whose network-on override Codex 0.178.0 or later refuses: the child's network
 *  follows Codex's own configuration (`codex fork -s workspace-write` takes the configured workspace-write policy, tui
 *  resume_permissions.rs ForkPermissions at rust-v0.178.0). OpenRig adds the override only when that configuration sets no
 *  network choice, so here it is off. */
export function codexForkNetworkWarning(codexVersion: string): string {
  return `Codex ${codexVersion} refuses -c sandbox_workspace_write.network_access=true on fork, so OpenRig left it out: the forked seat's network access follows Codex's own configuration, which leaves it off here, instead of OpenRig's network-on default. With network off, rig in the seat can't reach the OpenRig daemon over 127.0.0.1, so the agent can't read or close its queued tasks or send a message through rig; messages typed into its terminal still arrive. To turn it on, set network_access = true under [sandbox_workspace_write] in this seat's Codex config.toml.`;
}

/** The workspace-write values Codex's own configuration gives a fork that selects `-s workspace-write`. */
export interface CodexConfiguredWorkspaceWrite {
  network_access: boolean;
  exclude_tmpdir_env_var: boolean;
  exclude_slash_tmp: boolean;
}

type WorkspaceWritePolicy = Extract<CodexPermissionEnvelope["sandboxPolicy"], { type: "workspace-write" }>;

/**
 * The launch note for a workspace-write envelope fork on Codex 0.178.0 or later. Codex refuses sandbox_workspace_write
 * overrides on fork, so the launch leaves them out and the child gets the configured workspace-write policy with its
 * writable roots cleared (tui resume_permissions.rs ForkPermissions at rust-v0.178.0). This names each envelope field the
 * child won't have, or, when the configuration couldn't be read, every field that was left out.
 */
export function codexForkEnvelopeWarning(opts: {
  codexVersion: string;
  policy: WorkspaceWritePolicy;
  configured: { ok: true; values: CodexConfiguredWorkspaceWrite } | { ok: false; reason: string };
}): string | undefined {
  const { policy } = opts;
  const lead = `Codex ${opts.codexVersion} refuses sandbox_workspace_write overrides on fork, so OpenRig left them out`;
  const roots = policy.writable_roots ?? [];
  if (!opts.configured.ok) {
    const left = [`network_access=${policy.network_access}`, `exclude_tmpdir_env_var=${policy.exclude_tmpdir_env_var}`,
      `exclude_slash_tmp=${policy.exclude_slash_tmp}`, ...(roots.length ? [`writable_roots=${JSON.stringify(roots)}`] : [])];
    return `${lead} (${left.join(", ")}): the forked seat takes these from Codex's own configuration, which OpenRig couldn't read (${opts.configured.reason}).`;
  }
  const values = opts.configured.values;
  const changes: string[] = [];
  for (const key of ["network_access", "exclude_tmpdir_env_var", "exclude_slash_tmp"] as const) {
    if (policy[key] !== values[key]) changes.push(`${key} ${values[key]} instead of ${policy[key]}`);
  }
  const configurable = changes.length > 0;
  if (roots.length) changes.push(`writable_roots [] instead of ${JSON.stringify(roots)}`);
  if (changes.length === 0) return undefined;
  const steps = [
    ...(configurable ? ["To change the configured values, set them under [sandbox_workspace_write] in this seat's Codex config.toml."] : []),
    ...(roots.length ? ["Codex doesn't carry extra writable roots into a fork."] : []),
  ];
  return `${lead}, and the forked seat runs with Codex's own configuration for them: ${changes.join(", ")}. ${steps.join(" ")}`;
}

/** What Codex stops a fork on in a selected profile (tui resume_permissions.rs ForkPermissions::from_overrides at
 *  rust-v0.178.0): the profile sets sandbox_workspace_write (unless the launch is read-only) or network, or it sets
 *  permissions while the fork selects a custom permission profile. `sets` says what the profile does, `take` what to take
 *  out of it, and `says` Codex's own message. */
function codexForkProfileStop(profileConfig: Record<string, unknown>, launchArgs: string): { sets: string; take: string; says: string } | undefined {
  const requested = codexRequestedPolicy(launchArgs);
  const keys: string[] = [];
  if (profileConfig.sandbox_workspace_write !== undefined && requested.sandbox !== "read-only") keys.push("sandbox_workspace_write");
  if (profileConfig.network !== undefined) keys.push("network");
  if (keys.length > 0) return { sets: `sets ${keys.join(" and ")}`, take: keys.join(" and "), says: "Cannot verify custom rules or additional directories when forking a saved thread." };
  const profileSelector = typeof profileConfig.default_permissions === "string" ? profileConfig.default_permissions : undefined;
  const custom = requested.sandbox?.startsWith("permissions:") || (requested.sandbox === undefined && profileSelector !== undefined && !profileSelector.startsWith(":"));
  if (profileConfig.permissions !== undefined && custom) {
    return { sets: "sets permissions for the custom permission profile this fork selects", take: "permissions", says: "Cannot verify local permission rules when forking." };
  }
  return undefined;
}

/** Codex's own fork lines for a profile it stops (codexForkProfileStop), to find one on the pane. */
export const CODEX_FORK_PROFILE_STOP = /Cannot verify (custom rules or additional directories when forking a saved thread|local permission rules when forking)/;

/** Codex's own fork refusals for a selected profile file (codexForkProfileStop), checked before launch so nothing starts
 *  that Codex would stop. `profileConfig` is the parsed `<profile>.config.toml`. */
export function codexForkProfileRefusal(opts: {
  codexVersion: string;
  profile: string;
  profileConfig: Record<string, unknown>;
  launchArgs: string;
}): string | undefined {
  const stop = codexForkProfileStop(opts.profileConfig, opts.launchArgs);
  if (!stop) return undefined;
  const elsewhere = stop.take === "permissions" ? "" : " (the top level of config.toml, outside any profile, can hold them)";
  return `Codex ${opts.codexVersion} won't fork a saved conversation with profile ${opts.profile}, because the profile ${stop.sets}: it stops with "${stop.says}" No agent was started. To fork this seat, take ${stop.take} out of ${opts.profile}.config.toml${elsewhere} or fork without that profile.`;
}

/** A fork that started no conversation, with a profile from a [profiles.<name>] table in config.toml that sets what Codex
 *  stops a fork on for a selected profile file (codexForkProfileStop). The fork was sent, since Codex selecting that table
 *  the same way isn't verified; this names the table as the likely cause, with Codex's own line (`shown`) when the pane
 *  showed it. */
export function codexForkProfileTableNote(opts: {
  codexVersion: string;
  profile: string;
  profileConfig: Record<string, unknown>;
  launchArgs: string;
  configPath: string;
  shown?: string;
}): string | undefined {
  const stop = codexForkProfileStop(opts.profileConfig, opts.launchArgs);
  if (!stop) return undefined;
  const lead = opts.shown ? `Codex ${opts.codexVersion} stopped this fork: "${opts.shown}"` : `The fork didn't start a conversation that OpenRig could read`;
  return `${lead}. The likely cause: profile ${opts.profile} comes from the [profiles.${opts.profile}] table in ${opts.configPath}, which ${stop.sets}, and Codex stops a fork when a selected profile file does ("${stop.says}"). OpenRig hasn't verified that Codex treats a profile table the same way, so it sent the fork. To fork this seat, take ${stop.take} out of that table or fork without that profile.`;
}
