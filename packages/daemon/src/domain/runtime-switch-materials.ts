import { existsSync, readFileSync } from "node:fs";
import { CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE } from "./claude-activity-hooks.js";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { AgentSpec, Node, RigSpec, RigSpecPod, RigSpecPodMember, StartupAction } from "./types.js";
import type { NodeBinding, ResolvedStartupFile, RuntimeAdapter } from "./runtime-adapter.js";
import { resolveConcreteHint } from "./runtime-adapter.js";
import type { ParsedStartupContext } from "./seat-lifecycle-service.js";
import { resolveAgentRef, type AgentResolverFsOps } from "./agent-resolver.js";
import { resolveNodeConfig, selectedPluginPaths, RESTORE_POLICY_LEVEL, type ResolutionContext } from "./profile-resolver.js";
import { claudeConflictTargetPath, filterProtectedProjections, planProjection, projectionConflictWarnings, type ProjectionPlan } from "./projection-planner.js";
import { ProjectionManifestStore } from "./projection-manifest-store.js";
import { isKeptPluginSkill, reconcileSkillLoadout, resolveSkillLoadout, type SkillLoadout, type SkillRuntime } from "./skill-catalog.js";
import { isCommunityHarnessRuntime } from "./built-in-runtimes.js";
import { withSeatNotesPointer } from "./seat-notes-pointer.js";
import { reanchorBuiltinStartupFile, reanchorShippedProjectionEntry } from "./builtin-startup-files.js";
import { ensureSeatSkillPlugin, seatCatalogKeptNote, seatRouterKeptNote, seatSkillRejectionNotes, seatSkillLocation, seatSkillPaths, writeSeatSkillCatalog, writeSeatSkillRouter, type SeatSkillPaths } from "./seat-skill-storage.js";
import { seatSkillsPointerStartupFile } from "./seat-skills-pointer.js";
import { selectedCorePluginDir, vendoredCorePluginDir } from "./claude-core-plugin-env.js";
import { readSeatEffort } from "./seat-effort.js";
import { reconcileAppOwner } from "./seat-skill-apply.js";
import { AppAgentStore, appOfOwner, appSkillsOf } from "./studio-app-skills.js";
import { getDefaultOpenRigPath, getOpenRigHome } from "../openrig-compat.js";
import type { ClaudeManagedBlockFile } from "./managed-blocks.js";

/** A seat's runtime for a switch: a built-in one, or a community harness's name, which its installed preset defines. */
export type SwitchRuntime = "codex" | "claude-code" | "pi" | "omp" | "omp-tui" | (string & {});

/** Where an effective target setting came from. `kept`: the seat's own value, which an account move within one runtime keeps.
 *  `native_default` means OpenRig passes no flag. */
export type RuntimeSwitchSettingSource = "explicit" | "kept" | "agent_spec" | "native_default";
export interface RuntimeSwitchSetting { value: string | null; source: RuntimeSwitchSettingSource }
export interface RuntimeSwitchSettings {
  model: RuntimeSwitchSetting;
  effort: RuntimeSwitchSetting;
  advisor: RuntimeSwitchSetting;
  codexConfigProfile: RuntimeSwitchSetting;
}

export interface RuntimeSwitchMaterials {
  settings: RuntimeSwitchSettings;
  /** Source-runtime settings the switch clears instead of mapping. */
  dropped: Array<{ setting: string; value: string }>;
  /** The seat's own agent spec, re-resolved for the target; null for a seat launched without one. */
  resolvedSpec: { name: string; version: string; hash: string; restorePolicy: string; agentSummary: string | null } | null;
  plan: ProjectionPlan;
  files: ResolvedStartupFile[];
  actions: StartupAction[];
  seatSkills: SeatSkillPaths;
  /** Plugin paths the target's resolved spec selects (what decides its openrig-core plugin, as at launch). */
  pluginPaths: string[];
  /** #3245: `launch.claude_sideload` as the switch read it (its input). */
  claudeSideload: boolean;
  /** Startup text the successor reads as part of its first turn (its identity first, then send_text files and actions). */
  firstTurn: string;
  /** Startup slash commands a switch does not run, named in the preview. */
  notRun: string[];
  warnings: string[];
  /** Writes the target's seat storage, projects its materials and delivers its pre-launch files. Returns notes. */
  prepare(binding: NodeBinding, adapter: RuntimeAdapter): Promise<string[]>;
  bindingAdditions(): Pick<NodeBinding, "seatSkillsRoot" | "claudeManagedBlockFile" | "claudeActivitySelected" | "roleMcpEntries">;
}

export interface RuntimeSwitchMaterialsInput {
  db: Database.Database;
  node: Node;
  rigName: string;
  canonicalSession: string;
  runtime: SwitchRuntime;
  /** #3245: `launch.claude_sideload` as the switch read it, for its plan and its successor's launch. */
  claudeSideload: boolean;
  explicit: { model?: string; effort?: string; codexConfigProfile?: string };
  saved: ParsedStartupContext | null;
  claudeManagedBlockFile?: ClaudeManagedBlockFile;
  resolution?: Pick<ResolutionContext, "skillsRoot" | "systemSkills" | "systemWorldError" | "homedir">;
  fsOps?: AgentResolverFsOps;
  /** The root this rig was installed from (`rigs.install_root`), which is what its launches resolved `local:` refs against. */
  rigRoot?: string | null;
  openrigHome?: string;
}

const IDENTITY_RUNTIME_LINE = /^- runtime: .*$/m;

/**
 * Plan the target runtime's launch as if the seat had been declared on it: explicit options first, then the seat's own
 * agent spec resolved for the target, otherwise the target's native default. Source-runtime settings are cleared and
 * listed, never mapped. An account move within one runtime instead keeps the seat's own model, effort, advisor and Codex
 * profile where none is given, and clears nothing. Planning reads only; `prepare` writes, and only into the target runtime's own seat storage and
 * projection targets (the predecessor's storage is keyed by its runtime and is not touched). Throws a message that
 * names what is missing when the target can't be planned.
 */
export function planRuntimeSwitchMaterials(input: RuntimeSwitchMaterialsInput): RuntimeSwitchMaterials {
  const fsOps = input.fsOps ?? { exists: existsSync, readFile: (file: string) => readFileSync(file, "utf8") };
  const { node, runtime } = input;
  const cwd = node.cwd!;
  const warnings: string[] = [];
  const seatSkills = seatSkillPaths({ rigId: node.rigId, logicalId: node.logicalId, storageKey: node.seatStorageKey, runtime }, input.openrigHome);
  const emptyPlan: ProjectionPlan = { runtime, cwd, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
  let plan = emptyPlan;
  let resolvedSpec: RuntimeSwitchMaterials["resolvedSpec"] = null;
  let specModel: string | undefined;
  let specEffort: string | undefined;
  let specAdvisor: string | undefined;
  let otherRuntimeSpecSettings: RuntimeSwitchMaterials["dropped"] = [];
  let skillLoadout: SkillLoadout | undefined;
  let pluginPaths: string[] = [];

  if (node.agentRef) {
    if (!input.saved) throw new Error("The seat's saved startup context is missing, so its materials can't be planned for the target runtime.");
    const source = findAgentSource(node, input.saved, fsOps, input.rigRoot);
    const member: RigSpecPodMember = {
      id: node.logicalId.split(".").at(-1)!, agentRef: node.agentRef, profile: node.profile ?? "default", runtime, cwd,
      ...(input.explicit.model ? { model: input.explicit.model } : {}),
      ...(input.explicit.effort ? { effort: input.explicit.effort } : {}),
    };
    const pod: RigSpecPod = { id: node.logicalId.split(".")[0]!, label: node.logicalId.split(".")[0]!, members: [member], edges: [] };
    const rig: RigSpec = { version: "0.2", name: input.rigName, pods: [pod], edges: [] };
    const resolved = resolveNodeConfig({ baseSpec: source.resolved, importedSpecs: source.imports, collisions: source.collisions,
      profileName: member.profile, specRoot: source.resolved.sourcePath, member, pod, rig, ...input.resolution });
    if (!resolved.ok) throw new Error(`The seat's agent spec doesn't resolve for ${runtime}: ${resolved.errors.join("; ")}`);
    const config = resolved.config;
    // The node holds a resolved value, not a member override: keep the narrower policy without rejecting a newly narrowed spec.
    const restorePolicy = node.restorePolicy && (RESTORE_POLICY_LEVEL[node.restorePolicy] ?? -1) > (RESTORE_POLICY_LEVEL[config.restorePolicy] ?? 0)
      ? node.restorePolicy : config.restorePolicy;
    resolvedSpec = { name: config.resolvedSpecName, version: config.resolvedSpecVersion, hash: config.resolvedSpecHash, restorePolicy, agentSummary: config.agentSummary };
    const declared = specSettingsForRuntime(source.resolved.spec, member.profile, runtime);
    specModel = declared.model;
    specEffort = declared.effort;
    otherRuntimeSpecSettings = declared.skipped;
    specAdvisor = config.advisor;
    skillLoadout = config.skillLoadout;
    pluginPaths = selectedPluginPaths(config.selectedResources);
    warnings.push(...(config.skillWarnings ?? []));
    const manifests = new ProjectionManifestStore(input.db);
    const projected = planProjection({ config, collisions: source.collisions, fsOps,
      // The instantiator's targets for the same runtime, with the target's own seat storage for skills.
      resolveTargetPath: (category, effectiveId, root, sourcePath) => category === "skill"
        ? nodePath.join(seatSkills.skillsRoot, effectiveId, "SKILL.md")
        : claudeConflictTargetPath(category, effectiveId, root, sourcePath, runtime === "claude-code" ? input.claudeManagedBlockFile : undefined),
      lastHashLookup: (file) => manifests.lastHash(file) });
    if (!projected.ok) throw new Error(`The seat's materials can't be planned for ${runtime}: ${projected.errors.join("; ")}`);
    plan = projected.plan;
    warnings.push(...projectionConflictWarnings(plan), ...(plan.runtimeWarnings ?? []));
    // As at launch: an operator-edited skill target is protected, not overwritten.
    if (runtime === "codex") plan.entries = plan.entries.filter((entry) => entry.category !== "skill" || entry.classification !== "operator_conflict");
  } else if (input.saved?.plan.entries.length) {
    throw new Error("This seat has saved projections but no agent spec to resolve them from, so its materials can't be planned for the target runtime.");
  }

  const sameRuntime = node.runtime === runtime;
  const settings = resolveSettings(input.explicit, runtime, { model: specModel, effort: specEffort, advisor: specAdvisor },
    sameRuntime ? ownSettings(input.db, node) : {});
  const dropped = sameRuntime ? [] : [...droppedSourceSettings(input.db, node), ...otherRuntimeSpecSettings];

  // Saved startup files are runtime-neutral except the seat-skills pointer and a Codex seat's catalog; those are rebuilt
  // for the target. Managed guidance the target projects isn't also delivered as a file (the launch's own rule).
  const sourceSeat = node.runtime === "codex" || node.runtime === "claude-code" || node.runtime === "pi" || node.runtime === "omp-tui"
    ? seatSkillPaths({ rigId: node.rigId, logicalId: node.logicalId, storageKey: node.seatStorageKey, runtime: node.runtime }, input.openrigHome) : undefined;
  const pointer = seatSkillsPointerStartupFile();
  const projectedGuidance = new Set(plan.entries
    .filter((entry) => entry.category === "guidance" && entry.mergeStrategy === "managed_block").map((entry) => entry.absolutePath));
  // OpenRig's own saved files are read from the running install, as launch and restore read them (#261).
  const neutral = (input.saved?.resolvedStartupFiles ?? []).map((file) => reanchorBuiltinStartupFile(file)).filter((file) => file.absolutePath !== pointer.absolutePath
    && file.absolutePath !== sourceSeat?.catalogPath && !(file.deliveryHint === "guidance_merge" && projectedGuidance.has(file.absolutePath)));
  const delivered = filterProtectedProjections(neutral, plan).delivered;
  // #3245: a Claude target launched with launch.claude_sideload off reads its skills from the same catalog.
  const sendsCatalog = runtime === "codex" || (runtime === "claude-code" && !input.claudeSideload);
  const catalogFile: ResolvedStartupFile = {
    path: "openrig-seat-skills.md", absolutePath: seatSkills.catalogPath, ownerRoot: seatSkills.root,
    deliveryHint: "send_text", required: false, appliesOn: ["fresh_start", "restore"],
  };
  const files: ResolvedStartupFile[] = [...delivered, pointer, ...(runtime === "codex" ? [catalogFile] : [])];

  const actions = (input.saved?.startupActions ?? []).map((action) => action.builtin === "session_identity" && IDENTITY_RUNTIME_LINE.test(action.value)
    ? { ...action, value: withSeatNotesPointer(action.value.replace(IDENTITY_RUNTIME_LINE, `- runtime: ${runtime}`),
      { runtime, rigName: input.rigName, sessionName: input.canonicalSession }) } : action);
  const identity = actions.find((action) => action.builtin === "session_identity");
  const firstTurn: string[] = identity ? [identity.value] : [];
  const notRun: string[] = [];
  const preLaunch: ResolvedStartupFile[] = [];
  // #3245: a Claude target's catalog is sent in this switch only, not saved with the startup context (`files`): each later
  // start follows the setting its own launch reads.
  const postLaunch: ResolvedStartupFile[] = sendsCatalog && runtime === "claude-code" ? [catalogFile] : [];
  // Set by `prepare` when the catalog's path runs through a link: it isn't read through it, so it isn't sent.
  let catalogLinked = false;
  // A community harness places no startup files (its docs say so), so `send_text` material is not queued for delivery to
  // one: the successor would read a contract the harness was never meant to take. The identity line still goes in the
  // handover itself, which is what the seat needs.
  const deliversStartupFiles = !isCommunityHarnessRuntime(runtime);
  for (const file of files) {
    if (!file.appliesOn.includes("fresh_start")) continue;
    // The Codex catalog is written by `prepare`; it is read then, not now.
    if (file.absolutePath === seatSkills.catalogPath) { postLaunch.push(file); continue; }
    if (!fsOps.exists(file.absolutePath)) {
      if (file.required) throw new Error(`A required startup file is missing: ${file.absolutePath}`);
      continue;
    }
    const hint = file.deliveryHint === "auto" ? resolveConcreteHint(file.path, fsOps.readFile(file.absolutePath), file.orientation) : file.deliveryHint;
    if (hint === "send_text" && deliversStartupFiles) postLaunch.push({ ...file, deliveryHint: hint });
    else preLaunch.push({ ...file, deliveryHint: hint });
  }
  for (const action of actions) {
    if (action === identity || !action.appliesOn.includes("fresh_start")) continue;
    // A community harness places no startup material: the identity line above is what travels; a rig's own send_text and
    // slash-command actions belong to a built-in seat.
    if (!deliversStartupFiles) { if (action.type === "slash_command") notRun.push(action.value); continue; }
    if (action.type === "send_text") firstTurn.push(action.value);
    else if (action.type === "slash_command") notRun.push(action.value);
  }

  return {
    settings, dropped, resolvedSpec, plan, files, actions, seatSkills, pluginPaths, claudeSideload: input.claudeSideload, notRun, warnings,
    get firstTurn() {
      const texts = postLaunch.flatMap((file) => {
        if (catalogLinked && file.absolutePath === seatSkills.catalogPath) return [];
        try { return [`--- Seat material: ${file.path} ---\n${fsOps.readFile(file.absolutePath)}`]; }
        catch { return []; }
      });
      return [...firstTurn, ...texts].join("\n\n");
    },
    bindingAdditions: () => ({
      seatSkillsRoot: seatSkills.skillsRoot,
      roleMcpEntries: plan.entries,
      ...(runtime === "claude-code" ? { claudeActivitySelected: plan.entries.some(entry => entry.category === "runtime_resource"
        && entry.resourceType === CLAUDE_ACTIVITY_HOOKS_RESOURCE_TYPE) } : {}),
      ...(runtime === "claude-code" && input.claudeManagedBlockFile ? { claudeManagedBlockFile: input.claudeManagedBlockFile } : {}),
    }),
    async prepare(binding, adapter) {
      const notes: string[] = [];
      if (runtime === "omp-tui") {
        const guidance = await adapter.guidanceFileFor?.(binding);
        if (!guidance?.file) throw new Error(guidance?.note ?? "OMP private guidance destination is unavailable");
        binding.guidanceFile = guidance.file;
        if (guidance.note) notes.push(guidance.note);
      }
      if (runtime === "claude-code") notes.push(...ensureSeatSkillPlugin(seatSkills));
      // First, as at a launch, the apps whose agent this seat is (the app skills contract) give the new runtime their skills, with or without
      // an agent spec, so the seat's own reconcile below (which carries every other owner's copy forward as recorded) meets them as they are now:
      // the record names the seat, not its runtime, and the target runtime's storage holds only what it had when the seat last ran on it.
      // An app it held then that the record, once read, no longer names for this seat loses its copy there; a record that can't be read
      // leaves those copies as they are. An app that fails is tried once more after the seat's own reconcile, which may repair a copy of the
      // seat's that it carried forward; one that still fails is a note, and the switch goes on.
      const appRetries: Array<{ appId: string; again: () => ReturnType<typeof reconcileAppOwner>; first: ReturnType<typeof reconcileAppOwner> }> = [];
      if (!isCommunityHarnessRuntime(runtime) && runtime !== "pi" && runtime !== "omp") {
        const skillRuntime = runtime as SkillRuntime, location = seatSkillLocation(seatSkills, skillRuntime);
        const base = skillLoadout ?? (() => {
          const r = resolveSkillLoadout({ catalogRoot: input.resolution?.skillsRoot ?? (input.resolution?.homedir ? nodePath.join(input.resolution.homedir, ".openrig", "skills") : getDefaultOpenRigPath("skills")),
            ...(input.resolution?.systemSkills !== undefined ? { systemSkills: input.resolution.systemSkills } : {}) });
          return r.ok ? r.loadout : null;
        })();
        const studio = process.env.OPENRIG_STUDIO_DIR || nodePath.join(input.openrigHome ?? getOpenRigHome(), "studio");
        let assigned = new Set<string>(), recordRead = true;
        try { assigned = new Set(new AppAgentStore(input.db).list().filter((a) => a.rigId === input.node.rigId && a.logicalId === input.node.logicalId).map((a) => a.appId)); }
        catch { recordRead = false; }
        let held: string[] = [];
        try { held = Object.keys((JSON.parse(readFileSync(location.manifestPath, "utf8")) as { topologySelections?: Record<string, unknown> }).topologySelections ?? {}).flatMap((o) => appOfOwner(o) ?? []); }
        catch { /* no record in the target runtime's storage yet */ }
        // Known-stale owners first (only once the record was read), so a name one held never blocks an app this seat has now.
        for (const appId of new Set([...held.filter((id) => !assigned.has(id)), ...assigned])) {
          if (!recordRead) { notes.push(`app_skills_not_projected: ${appId}: the apps' agent record couldn't be read, so its skills here are kept as they were`); continue; }
          if (!base) { notes.push(`app_skills_not_projected: ${appId}: the skills catalog couldn't be read`); continue; }
          const entries = assigned.has(appId) ? appSkillsOf(studio, appId)?.entries ?? [] : [];
          const again = () => reconcileAppOwner(base, appId, entries, skillRuntime, cwd, location), app = again();
          if (!app.ok) appRetries.push({ appId, again, first: app });
        }
      }
      // A community harness takes no skills or guidance, so there is nothing to project for it, and the note says so.
      if (skillLoadout && isCommunityHarnessRuntime(runtime)) {
        notes.push(`${runtime} is a community harness: it takes no skills, so the seat's skill loadout isn't projected.`);
      } else if (skillLoadout && runtime !== "pi" && runtime !== "omp") {
        const skillRuntime = runtime as SkillRuntime;
        const reconcile = (selected: SkillLoadout) => reconcileSkillLoadout({ loadout: selected, runtime: skillRuntime, cwd, apply: true,
          topologyOwner: input.canonicalSession, location: seatSkillLocation(seatSkills, skillRuntime) });
        let projection = reconcile(skillLoadout);
        // As at launch: plugin skills that can't be projected don't stop the seat; it starts without them and says why.
        if (!projection.ok && skillLoadout.entries.some((entry) => entry.pluginId)) {
          const withoutPlugins = reconcile({ ...skillLoadout, entries: skillLoadout.entries.filter((entry) => !entry.pluginId) });
          if (withoutPlugins.ok) {
            notes.push(`plugin_skills_not_projected: ${projection.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}`);
            projection = withoutPlugins;
          }
        }
        if (!projection.ok) throw new Error(projection.errors.map((error) => `${error.code}: ${error.message}`).join("; "));
        for (const receipt of projection.receipts.filter(isKeptPluginSkill)) notes.push(`plugin_skill_kept: ${receipt.id} (${receipt.target})`);
      }
      const seatReconciled = !!skillLoadout && !isCommunityHarnessRuntime(runtime) && runtime !== "pi" && runtime !== "omp";
      for (const { appId, again, first } of appRetries) {
        const app = seatReconciled ? again() : first;
        if (!app.ok) notes.push(`app_skills_not_projected: ${appId}: ${app.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}`);
      }
      const projected = await adapter.project(plan, binding);
      if (projected.failed.length) throw new Error(projected.failed.map((failure) => `${failure.effectiveId}: ${failure.error}`).join("; "));
      // #2456: a kept guidance block is named, as at a start, so the switch's result and the successor's first turn say so.
      notes.push(...(projected.warnings ?? []));
      if (sendsCatalog) {
        // #3245: a Claude target that selected openrig-core lists its skills where the vendored plugin keeps them.
        const coreDir = runtime === "claude-code" && vendoredCorePluginDir() ? selectedCorePluginDir(pluginPaths ?? []) : undefined;
        const sideloadOff = runtime === "claude-code"
          ? { claudeWithoutPlugin: true, extraSkillsRoots: coreDir ? [nodePath.join(coreDir, "skills")] : [], coreNotLoaded: !!coreDir } : undefined;
        const catalog = writeSeatSkillCatalog(seatSkills, sideloadOff);
        if (catalog.kept) notes.push(seatCatalogKeptNote(catalog));
        notes.push(...seatSkillRejectionNotes(catalog));
        catalogLinked = catalog.reason === "linked";
        // The router the seat reads as a file lists the same skills, as a start writes it.
        if (sideloadOff) {
          try {
            const router = writeSeatSkillRouter(seatSkills, sideloadOff);
            if (router.kept) notes.push(seatRouterKeptNote(router));
          } catch (error) { notes.push(`seat_router_not_written: ${(error as Error).message}`); }
        }
      }
      const delivered = await adapter.deliverStartup(preLaunch, binding);
      if (delivered.failed.length) throw new Error(delivered.failed.map((failure) => `${failure.path}: ${failure.error}`).join("; "));
      notes.push(...(delivered.warnings ?? []));
      return notes;
    },
  };
}

function findAgentSource(node: Node, saved: ParsedStartupContext, fsOps: AgentResolverFsOps, rigRoot?: string | null) {
  // The saved startup context is what the launch read the spec from, so it is read first. A ref-derived candidate is a
  // fallback for a seat whose saved context names no owner root — never a peer of a known source, because two roots
  // that both pass the name check read as ambiguous and would refuse a switch that used to resolve.
  const savedRoots = new Set<string>();
  if (node.agentRef?.startsWith("path:")) savedRoots.add(node.agentRef.slice("path:".length));
  for (const entry of saved.plan.entries) savedRoots.add(reanchorShippedProjectionEntry(entry).sourcePath);
  for (const file of saved.resolvedStartupFiles) savedRoots.add(reanchorBuiltinStartupFile(file).ownerRoot);
  // #2341: each place looked, and why it didn't give the seat's spec (no such folder, no agent.yaml, a spec that didn't
  // resolve, or a spec with another name), so a refusal says what failed where rather than calling every place empty.
  const looked = new Map<string, string>();
  const sources = (roots: Set<string>) => [...roots].flatMap((root) => {
    if (!nodePath.isAbsolute(root)) { looked.set(root, "not an absolute path"); return []; }
    if (!fsOps.exists(nodePath.join(root, "agent.yaml"))) { looked.set(root, fsOps.exists(root) ? "no agent.yaml" : "no such folder"); return []; }
    const result = resolveAgentRef(`path:${root}`, root, fsOps);
    if (!result.ok) {
      looked.set(root, `its agent.yaml didn't resolve: ${result.code}, ${"errors" in result ? result.errors.join("; ") : result.error}`);
      return [];
    }
    if (result.resolved.spec.name !== node.resolvedSpecName) { looked.set(root, `its agent.yaml is the spec ${result.resolved.spec.name}`); return []; }
    looked.delete(root);
    return [result];
  });
  const fromSaved = sources(savedRoots);
  // A `local:` ref resolves against the rig root, which isn't recorded. Its remainder is taken two ways: as an absolute
  // path, and against a root — first the one the rig recorded (`rigs.install_root`), since that is the root its launch
  // resolved from, and only then each ancestor of the seat's cwd carrying a rig.yaml. The order matters: a project with
  // its own `rig.yaml` (and a same-named `agents/<name>`) must not stand in for the rig's real root.
  const refRoots = new Set<string>();
  if (node.agentRef?.startsWith("local:")) {
    const remainder = node.agentRef.slice("local:".length);
    if (remainder && nodePath.isAbsolute(remainder)) refRoots.add(remainder);
    if (remainder && !nodePath.isAbsolute(remainder)) {
      // The rig's own recorded root decides when it has the spec: it is the root the launch resolved from, and a project's
      // own rig.yaml must not stand in for it (nor be read as a second answer). The cwd walk is only the fallback.
      if (rigRoot && nodePath.isAbsolute(rigRoot)) {
        const recorded = nodePath.resolve(rigRoot, remainder);
        if (sources(new Set([recorded])).length > 0) refRoots.add(recorded);
      }
      if (refRoots.size === 0 && node.cwd && nodePath.isAbsolute(node.cwd)) {
        for (let dir = nodePath.dirname(nodePath.join(node.cwd, "x")); ; dir = nodePath.dirname(dir)) {
          if (fsOps.exists(nodePath.join(dir, "rig.yaml"))) {
            refRoots.add(nodePath.resolve(dir, remainder));
            break;
          }
          if (dir === nodePath.dirname(dir)) break;
        }
      }
    }
  }
  const found = fromSaved.length ? fromSaved : sources(refRoots);
  const unique = new Map(found.map((source) => [source.resolved.sourcePath, source]));
  if (unique.size !== 1) {
    const where = [...looked].map(([root, why]) => `${root} (${why})`);
    throw new Error(unique.size === 0
      ? `The seat's agent spec (${node.resolvedSpecName ?? node.agentRef}) wasn't found where its last launch read it. ${where.length
        ? `Where it looked: ${where.join("; ")}.` : "Its saved startup context names no folder to look in."}`
      : `The seat's agent spec (${node.resolvedSpecName}) was found in more than one place: ${[...unique.keys()].join(", ")}.`);
  }
  return [...unique.values()][0]!;
}

/**
 * The spec's model and effort for the target, where the spec declared them for it. A profile preference belongs to the
 * profile's runtime (or the spec's), a spec default to the spec's runtime; one declared for another runtime doesn't
 * reach the target and is listed as dropped. The rule is #1214's (Aschenbath), applied to this operation only: ordinary
 * resolution is unchanged.
 */
function specSettingsForRuntime(spec: AgentSpec, profileName: string, runtime: SwitchRuntime) {
  const preferences = spec.profiles[profileName]?.preferences;
  const profileRuntime = preferences?.runtime ?? spec.defaults?.runtime;
  const layers = [
    { runtime: profileRuntime, values: preferences, label: `profile ${profileName}` },
    { runtime: spec.defaults?.runtime, values: spec.defaults, label: "spec defaults" },
  ];
  const skipped: RuntimeSwitchMaterials["dropped"] = [];
  const pick = (key: "model" | "effort") => {
    for (const layer of layers) {
      const value = layer.values?.[key]?.trim();
      if (!value) continue;
      if (!layer.runtime || layer.runtime === runtime) return value;
      skipped.push({ setting: `${key} (agent spec, ${layer.label}, declared for ${layer.runtime})`, value });
    }
    return undefined;
  };
  return { model: pick("model"), effort: pick("effort"), skipped };
}

function resolveSettings(
  explicit: RuntimeSwitchMaterialsInput["explicit"],
  runtime: SwitchRuntime,
  spec: { model?: string; effort?: string; advisor?: string },
  own: { model?: string; effort?: string; advisor?: string; codexConfigProfile?: string },
): RuntimeSwitchSettings {
  const pick = (given: string | undefined, kept: string | undefined, fromSpec: string | undefined): RuntimeSwitchSetting => given
    ? { value: given, source: "explicit" } : kept ? { value: kept, source: "kept" }
    : fromSpec ? { value: fromSpec, source: "agent_spec" } : { value: null, source: "native_default" };
  return {
    model: pick(explicit.model, own.model, spec.model),
    effort: pick(explicit.effort, own.effort, spec.effort),
    // Advisor is Claude's; a Codex successor launches without one.
    advisor: runtime === "claude-code" ? pick(undefined, own.advisor, spec.advisor) : { value: null, source: "native_default" },
    codexConfigProfile: runtime === "codex" ? pick(explicit.codexConfigProfile, own.codexConfigProfile, undefined) : { value: null, source: "native_default" },
  };
}

/** The seat's own settings, which an account move within one runtime keeps: its saved model, the effort it launches with
 *  (its `rig seat set-effort` choice, else its authored effort), its advisor and its Codex profile. */
function ownSettings(db: Database.Database, node: Node): { model?: string; effort?: string; advisor?: string; codexConfigProfile?: string } {
  return { model: node.model ?? undefined, effort: readSeatEffort(db, node.id)?.effective ?? node.effort ?? undefined,
    advisor: node.advisor ?? undefined, codexConfigProfile: node.codexConfigProfile ?? undefined };
}

function droppedSourceSettings(db: Database.Database, node: Node): RuntimeSwitchMaterials["dropped"] {
  const dropped: RuntimeSwitchMaterials["dropped"] = [];
  const effort = readSeatEffort(db, node.id);
  if (node.model) dropped.push({ setting: "model", value: node.model });
  if (effort?.choice) dropped.push({ setting: "effort choice (rig seat set-effort)", value: effort.choice });
  if (effort?.authored) dropped.push({ setting: "effort", value: effort.authored });
  if (node.advisor) dropped.push({ setting: "advisor", value: node.advisor });
  if (node.codexConfigProfile) dropped.push({ setting: "codex config profile", value: node.codexConfigProfile });
  return dropped;
}
