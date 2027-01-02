import { isSessionIdentityAction } from "./session-identity-action.js";
import type { ProjectionEntry, ProjectionPlan } from "./projection-planner.js";
import type { ResolvedStartupFile } from "./runtime-adapter.js";
import type { StartupAction } from "./types.js";
import { isBuiltinStartupFile, reanchorBuiltinStartupFile, reanchorShippedProjectionEntry, withContextEntryFloor } from "./builtin-startup-files.js";

/** Today's startup selection, resolved through the launch recipe without changing seat choices. */
export type ResolveStartupSelection = (rigId: string, nodeId: string) => Promise<
  { ok: true; files: ResolvedStartupFile[]; guidance: ProjectionEntry[]; actions: StartupAction[] }
  | { ok: false; reason: string }
>;

export interface StartupSelectionInputs {
  plan: ProjectionPlan;
  resolvedStartupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
}

export interface StartupSelectionChange {
  source: "current" | "saved";
  added: string[];
  removed: string[];
}

/** Merge explicit-fresh inputs (also used for read-only comparisons). Skills, native resources and seat settings stay saved. */
export async function refreshStartupSelection(saved: StartupSelectionInputs, resolve: ResolveStartupSelection | undefined,
  rigId: string, nodeId: string, warnings: string[]) {
  const unchanged = { ...saved, selection: { source: "saved", added: [], removed: [] } as StartupSelectionChange,
    deselectedGuidance: [] as string[] };
  if (!resolve) return unchanged;
  const current = await resolve(rigId, nodeId).catch(() => ({ ok: false as const, reason: "resolution failed" }));
  if (!current.ok) {
    warnings.push(`Today's startup selection couldn't be resolved (${current.reason}); using the saved startup files, actions and guidance.`);
    return unchanged;
  }
  const savedFiles = saved.resolvedStartupFiles.map(file => reanchorBuiltinStartupFile(file));
  const savedEntries = saved.plan.entries.map(entry => reanchorShippedProjectionEntry(entry));
  const files = withContextEntryFloor([...current.files]);
  for (const file of savedFiles) {
    if (isBuiltinStartupFile(file) && !files.some(candidate => candidate.absolutePath === file.absolutePath && candidate.deliveryHint === file.deliveryHint)) files.push(file);
  }
  const entries = [...saved.plan.entries.filter(entry => entry.category !== "guidance"), ...current.guidance];
  const actions = [...current.actions.filter(action => !action.builtin), ...saved.startupActions.filter(action => action.builtin || isSessionIdentityAction(action))];
  const paths = (fs: ResolvedStartupFile[], es: ProjectionEntry[]) => [...new Set([
    ...fs.map(file => file.absolutePath), ...es.filter(entry => entry.category === "guidance").map(entry => entry.absolutePath),
  ])];
  const before = paths(savedFiles, savedEntries), after = paths(files, entries);
  const selectedIds = new Set([...files.map(file => file.path), ...current.guidance.map(entry => entry.effectiveId)]);
  const deselectedGuidance = [...new Set([
    ...saved.resolvedStartupFiles.map(file => file.path),
    ...saved.plan.entries.filter(entry => entry.category === "guidance").map(entry => entry.effectiveId),
  ])].filter(id => !selectedIds.has(id));
  return {
    plan: { ...saved.plan, entries, startup: { files, actions } },
    resolvedStartupFiles: files, startupActions: actions, deselectedGuidance,
    selection: { source: "current", added: after.filter(path => !before.includes(path)), removed: before.filter(path => !after.includes(path)) } as StartupSelectionChange,
  };
}

/** A read-only comparison for restore previews and diagnostics. Failure is a warning, never a new launch refusal. */
export async function inspectStartupSelection(resolve: ResolveStartupSelection, rigId: string, nodeId: string,
  files: ResolvedStartupFile[], entries: ProjectionEntry[]) {
  const warnings: string[] = [];
  const result = await refreshStartupSelection({ resolvedStartupFiles: files, startupActions: [],
    plan: { runtime: "inspection", cwd: ".", entries, startup: { files, actions: [] }, conflicts: [], noOps: [], diagnostics: [] } },
    resolve, rigId, nodeId, warnings);
  return { ...result.selection, warnings };
}

export type RefreshedStartupSelection = Awaited<ReturnType<typeof refreshStartupSelection>>;
