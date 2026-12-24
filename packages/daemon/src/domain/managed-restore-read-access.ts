import fs from "node:fs";
import path from "node:path";
import { runningShippedContextPacksRoot, runningShippedSpecsRoot } from "./builtin-startup-files.js";
import { seatMissionsRoot } from "./workspace/project-read.js";
import { homedir, tmpdir } from "node:os";

export interface RestoreReadContext {
  openrigHome: string | null | undefined;
  session: string;
  cwd: string;
  nativeSessionId: string;
  /** `policies.claude_compaction.message_file_path`: the extra the restore request names when the seat has no per-seat one. */
  extraInstructionFile?: string | null;
  /** `policies.claude_compaction.preparation_root`: where restore maps go instead of the home's, when set. */
  preparationRoot?: string | null;
  /** #3245: a seat with launch.claude_sideload off reads its skills by path: these files, and everything under these
   *  folders (`sideloadOffSkillReads`). */
  skillReads?: { files: string[]; trees: string[] };
  /** `workspace.root`: the work tree whose chain files (SPEC, NOTES, PROGRESS) the restore reads. */
  workspaceRoot?: string | null;
  /** `workspace.catalog_path`: the project catalog that names the project this seat works on (seatMissionsRoot). */
  catalogPath?: string | null;
  /** `topology.root`: the topology tree whose chain files (LEARNED, and the seat's recap and maps) the restore reads. */
  topologyRoot?: string | null;
  /** `context.root`: the context library (with its `system` folder) whose packs the restore's world profile serves. */
  contextRoot?: string | null;
  /** User home of the selected pane, distinct from provider account/config homes. */
  userHome?: string;
}

/** The settings a launch passes so the restore can read the files they name. */
export type RestoreReadPolicy = Pick<RestoreReadContext, "extraInstructionFile" | "preparationRoot" | "workspaceRoot" | "catalogPath" | "topologyRoot" | "contextRoot">;

/** The context packs a managed restore re-enters the world from: the restore skill runs `rig context profile … --situation
 *  post-compaction` and `rig context get onboarding-width`, and a seat then opens the pack files the output names (or that
 *  output too long to show). Their Markdown, wherever the daemon serves packs from: the running install's own, the context
 *  library (context.root, its `system` folder included) and the workspace's `.openrig/context-packs`. */
function contextPackReads(context: RestoreReadContext): string[] {
  const roots = [runningShippedContextPacksRoot(), context.contextRoot,
    context.workspaceRoot ? path.join(context.workspaceRoot, ".openrig", "context-packs") : null];
  return roots.filter((root): root is string => !!root).flatMap(root => spellings(root).map(packs => `${packs}/**/*.md`));
}

/** The chain files a managed restore reads (its skill's own reading list, and the refocus trace it consumes), at the
 *  places they live: the work chain from the workspace root down to a slice, and the topology chain from its root to
 *  this seat's folder. Only these names, in these places, and only this seat's topology folder. Also the workspace's
 *  project declarations (`project.yaml` at its root and in its projects folder), which a restore opens to find its project. */
function chainFileReads(context: RestoreReadContext): string[] {
  const work = ["SPEC.md", "NOTES.md", "PROGRESS.md"];
  const reads = context.workspaceRoot
    ? spellings(context.workspaceRoot).flatMap(ws => [...work.flatMap(name => [`${ws}/${name}`, `${ws}/missions/*/${name}`,
      `${ws}/missions/*/slices/*/${name}`]), `${ws}/project.yaml`, `${ws}/projects/*/project.yaml`])
    : [];
  if (!context.topologyRoot) return reads;
  // A session `<seat>@<rig>` has its folder at rigs/<rig>/seats/<seat>.
  const at = context.session.lastIndexOf("@");
  const name = (part: string) => part.replace(/[^a-zA-Z0-9_.-]/g, "_");
  for (const topo of spellings(context.topologyRoot)) {
    reads.push(`${topo}/LEARNED.md`);
    if (at <= 0 || at === context.session.length - 1) continue;
    const rig = `${topo}/rigs/${name(context.session.slice(at + 1))}`, folder = `${rig}/seats/${name(context.session.slice(0, at))}`;
    reads.push(`${rig}/LEARNED.md`, ...["LEARNED.md", "RECAP.md", "RESTORE-MAP-*.md", "RESTORED-*.md"].map(file => `${folder}/${file}`));
  }
  return reads;
}

/** The mission files of the project this seat works on, read only: everything under that project's missions root
 *  (seatMissionsRoot), so a seat working elsewhere reads its missions' SPEC, notes and evidence without a native prompt.
 *  Only that project's missions: not the rest of the workspace, and not another project's. None when no project is chosen. */
function projectMissionReads(context: RestoreReadContext): string[] {
  if (!context.workspaceRoot) return [];
  const root = seatMissionsRoot({ workspaceRoot: context.workspaceRoot, catalogPath: context.catalogPath, session: context.session, cwd: context.cwd });
  return root ? spellings(root).map(missions => `${missions}/**`) : [];
}

/** A preparation attempt's map, and the RESTORED note a restore writes beside it, which the next restore reads. */
const attemptFiles = (folder: string) => [`${folder}/*/RESTORE-MAP.md`, `${folder}/*/RESTORED-*.md`];

/** The configured extra instruction file as the restore request names it: home prefixes expanded, or none when blank. The enforcer's
 *  resolver reads the setting through this too, so the grant and the request name the same file. */
export function postCompactExtraSetting(value: string | null | undefined, openrigHome?: string | null, userHome = homedir()): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  for (const [prefix, base] of [["~", userHome], ["${OPENRIG_HOME}", openrigHome], ["$OPENRIG_HOME", openrigHome]] as const) {
    if (base && (trimmed.startsWith(`${prefix}/`) || (process.platform === "win32" && trimmed.startsWith(`${prefix}\\`)))) {
      return path.join(base, trimmed.slice(prefix.length + 1));
    }
  }
  return trimmed;
}

/** Read only the selected session's OS user-home variable. Old transports or
 * unavailable/invalid observations retain the caller's ordinary home default. */
export async function restoreSessionUserHome(terminal: { getSessionEnv?: (session: string, key: string) => Promise<string | undefined> }, session: string): Promise<string | undefined> {
  try {
    const value = await terminal.getSessionEnv?.(session, process.platform === "win32" ? "USERPROFILE" : "HOME");
    if (value && !/[\0\r\n]/.test(value) && path.isAbsolute(value)
      && (process.platform !== "win32" || /^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+(?:\\|$))/.test(value))) return value;
  } catch { /* The observation is optional on legacy transports. */ }
  return undefined;
}

/** Where Claude's PreCompact hook writes restore packets: the OpenRig home's runtime folder, created owner-only.
 *  OPENRIG_COMPACTION_OUT_ROOT overrides it. The read grant and the enforcer's restore request name it through this, and a
 *  launch whose grant covers it hands it to the seat's hooks in OPENRIG_COMPACTION_PACKET_ROOT. */
export function compactionPacketRoot(openrigHome: string): string {
  return path.resolve(process.env.OPENRIG_COMPACTION_OUT_ROOT || path.join(openrigHome, "run", "compaction-restore"));
}

/** The launch variable that names the packet folder a seat's launch grants it reads in. `restore-from-jsonl.mjs` writes
 *  the seat's packets there. A seat without it (launched before packets moved into the OpenRig home, or with no packet
 *  grant) gets them beside its restore maps in its launch project, which it reads without a grant. It's set by the
 *  launch, not a setting, and its value is absolute, so the seat writes where the grant names whatever its working
 *  directory. */
export const COMPACTION_PACKET_ROOT_ENV = "OPENRIG_COMPACTION_PACKET_ROOT";

/** The packet variable for a launch whose one --settings value, as sent, grants this conversation's packet files in the
 *  packet folder at every spelling; otherwise none. Read from the arguments actually sent: a relaunch that keeps the
 *  running Claude's arguments keeps that Claude's grant, which may predate the folder. A --settings file reads as no
 *  grant, so that seat gets its packets in its launch project, which needs none. */
export function compactionPacketLaunchEnv(args: readonly string[], context: { openrigHome: string | null | undefined; nativeSessionId: string }): Record<string, string> {
  if (!context.openrigHome) return {};
  const at = args.findIndex(arg => arg === "--settings" || arg.startsWith("--settings="));
  const value = at < 0 ? undefined : args[at] === "--settings" ? args[at + 1] : args[at]!.slice("--settings=".length);
  let allow: unknown;
  try { allow = (JSON.parse(value ?? "") as { permissions?: { allow?: unknown } }).permissions?.allow; } catch { return {}; }
  if (!Array.isArray(allow)) return {};
  const root = compactionPacketRoot(context.openrigHome);
  const granted = spellings(root)
    .every(packets => allow.includes(`Read(/${packets}/${context.nativeSessionId}-*/restore-instructions.md)`));
  return granted ? { [COMPACTION_PACKET_ROOT_ENV]: root } : {};
}

/** Where restore packets went by default before they moved into the OpenRig home. With no OPENRIG_COMPACTION_OUT_ROOT, a
 *  seat whose restore marker still names a packet there keeps reading its own packet's files without a new approval; an
 *  explicit root was used before as it is now. */
const PREVIOUS_PACKET_ROOT = process.platform === "win32" ? path.join(tmpdir(), "claude-compaction-restore") : "/tmp/claude-compaction-restore";

// These are permission patterns, not shell arguments. Keep literal path components
// literal; the attempt/timestamp segment and the packaged Markdown subtree below are wildcards.
export function literalPath(value: string): string {
  return value.replaceAll(path.sep, "/").replace(/[\\*?\[\]()!{}]/g, "\\$&");
}

/** A path as resolved and as it really is. Claude Code applies an allow rule to a read through a symlink only when
 *  the requested path and the file it resolves to both match, so a seat whose restore files sit under a symlink (macOS's
 *  /tmp is /private/tmp) needs both. A part that doesn't exist yet keeps its name under its nearest real parent. */
function spellings(value: string): string[] {
  const resolved = path.resolve(value);
  let real = resolved;
  const rest: string[] = [];
  for (;;) {
    try { real = path.join(fs.realpathSync.native(real), ...rest); break; }
    catch {
      const parent = path.dirname(real);
      if (parent === real) { real = resolved; break; }
      rest.unshift(path.basename(real));
      real = parent;
    }
  }
  return [...new Set([resolved, real])].map(literalPath);
}

/** Merge seat-local restore reads into the launch's ONE settings value. Native
 * deny/ask rules still win; nothing is written to shared project/user settings.
 * Arbitrary operator-selected sources keep their ordinary permission checks. */
export function withManagedRestoreReads(args: string[], context: RestoreReadContext): string[] {
  if (!context.openrigHome) return args;
  const at = args.indexOf("--settings");
  const settings = at < 0 ? {} : JSON.parse(args[at + 1]!);
  const permissions = settings.permissions ?? {};
  const allow = [...new Set([...(permissions.allow ?? []), ...managedRestoreReadRules(context)])];
  const value = JSON.stringify({ ...settings, permissions: { ...permissions, allow } });
  return at < 0 ? [...args, "--settings", value]
    : [...args.slice(0, at + 1), value, ...args.slice(at + 2)];
}

/** OpenRig's own Read grants for a managed restore, as permission rules: the files the restore reads and this conversation's
 *  packet files, and the mission files of the project the seat works on. A launch merges them into its one settings value (above). A continuation, which keeps the running Claude's
 *  own arguments, adds them with --allowedTools instead (resumedClaudeArguments), so a seat whose Claude started before a
 *  grant existed gets it too. None without an OpenRig home. */
export function managedRestoreReadRules(context: RestoreReadContext): string[] {
  if (!context.openrigHome) return [];
  const seat = context.session.replace(/[^a-zA-Z0-9_.@-]/g, "_");
  const extra = postCompactExtraSetting(context.extraInstructionFile, context.openrigHome, context.userHome);
  const files = [
    // A restore map may name its original installed role file, else the restore stops at a native Read prompt. Read the
    // package's own Markdown specs, the root seats' role paths are re-anchored to (runningShippedSpecsRoot), without moving
    // that file or changing saved maps; native deny/ask still wins, and no other install files or writes are granted.
    ...spellings(runningShippedSpecsRoot()).map(root => `${root}/**/*.md`),
    ...contextPackReads(context),
    ...spellings(context.openrigHome).flatMap(home => [
      `${home}/compaction/restore-pending/${seat}.json`,
      // The complete text this seat's Claude hooks saved when their context was too long for the hook field
      // (hooks/scripts/context-output.cjs): the restore bridge's beside its marker, the refocus's beside its state file.
      // Each notice asks the seat to read it, so without these an ordinary-mode seat stops at a native Read prompt.
      `${home}/compaction/restore-pending/${seat}.json.*.context.txt`,
      `${home}/refocus/${seat}__*.context.txt`,
      `${home}/plugins/openrig-core/skills/refocusing/SKILL.md`,
      `${home}/plugins/openrig-core/skills/claude-compaction-restore/SKILL.md`,
      `${home}/compaction/post-compact-extra/${seat}.md`,
      // The generic extra the restore falls back to without a per-seat one; named even before it exists, so granted always.
      `${home}/compaction/post-compact-extra.md`,
      ...attemptFiles(`${home}/compaction/preparation/${seat}`),
    ]),
    ...spellings(context.cwd).flatMap(cwd => attemptFiles(`${cwd}/.openrig/compaction/preparation/${seat}`)),
    // The exact file, where it's named and where it resolves (a symlink at the file itself included).
    ...(extra ? spellings(extra) : []),
    ...(context.preparationRoot ? spellings(context.preparationRoot).flatMap(root => attemptFiles(`${root}/${seat}`)) : []),
    ...chainFileReads(context),
    ...projectMissionReads(context),
    ...(context.skillReads?.files ?? []).flatMap(file => spellings(file)),
    ...(context.skillReads?.trees ?? []).flatMap(tree => spellings(tree).map(dir => `${dir}/**`)),
  ];
  // Fresh/fork launches know their own UUID. Never grant the fork parent's or
  // another seat's packet directory; a legacy name is not a packet identity.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(context.nativeSessionId)) {
    const previous = process.env.OPENRIG_COMPACTION_OUT_ROOT ? [] : spellings(PREVIOUS_PACKET_ROOT);
    for (const packets of [...spellings(compactionPacketRoot(context.openrigHome)), ...previous]) {
      for (const file of ["restore-instructions.md", "restore-summary.json", "transcript.txt", "transcript-narrative.txt", "touched-files.md"]) {
        files.push(`${packets}/${context.nativeSessionId}-*/${file}`);
      }
    }
  }
  return [...new Set(files.map(file => `Read(/${file})`))];
}

/** #3245: only the skill reads of a seat with launch.claude_sideload off (`sideloadOffSkillReads`), as Read rules: what an
 *  in-place restart, which keeps the running Claude's other arguments, adds with --allowedTools. */
export function sideloadOffSkillReadRules(reads: { files: string[]; trees: string[] }): string[] {
  return [...new Set([...reads.files.flatMap(file => spellings(file)), ...reads.trees.flatMap(tree => spellings(tree).map(dir => `${dir}/**`))]
    .map(file => `Read(/${file})`))];
}
