import nodePath from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { canonicalCompactionStrategy, canonicalContinuityMechanic } from "./agent-manifest.js";
import { homedir as osHomedir } from "node:os";
import type {
  AgentSpec, AgentResources, ProfileSpec, LifecycleDefaults,
  RigSpec, RigSpecPod, RigSpecPodMember, StartupBlock,
  SkillResource, GuidanceResource, SubagentResource, RuntimeResource, PluginResource,
} from "./types.js";
import type { ResolvedAgentSpec, ResourceCollision } from "./agent-resolver.js";
import { resolveAuthoredCwd, resolveProjectCwd, type PlannedProjectRoots } from "./cwd-resolution.js";
import { resolveStartup } from "./startup-resolver.js";
import { discoverSkillsForRuntime, findNamedSkillsForRuntime, parseSkillFrontmatter, scanCacheFor, type SkillRuntime } from "./skill-discovery.js";
import { inspectSkillDirectory, resolvePluginSkills, resolveSkillLoadout, type SkillLoadout } from "./skill-catalog.js";
import { resolvePluginPath } from "./projection-planner.js";
import { selectedCorePluginDir, vendoredCorePluginDir } from "./claude-core-plugin-env.js";

// -- Types --

export interface QualifiedResource {
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resource: SkillResource | GuidanceResource | SubagentResource | RuntimeResource | PluginResource;
  /** A selected subagent that shares its source file's name with another selected subagent (a wrapper's and its stock spec's, #4352):
   *  the file it is written to, named after its effective id, so the two stay two files. Absent: the source file's own name. */
  projectedFile?: string;
  /** A wrapper's inherited selection was resolved in this stock spec's own pool, not the wrapper's imports. */
  inheritedFrom?: string;
}

export interface ResolvedResources {
  skills: QualifiedResource[];
  guidance: QualifiedResource[];
  subagents: QualifiedResource[];
  plugins: QualifiedResource[];
  runtimeResources: QualifiedResource[];
}

/** Where each selected plugin resolved to, as the projection and the plugin-skill loadout see it. */
export function selectedPluginPaths(resources: ResolvedResources): string[] {
  return resources.plugins.map((plugin) =>
    resolvePluginPath((plugin.resource as PluginResource).source.path, plugin.sourcePath));
}

export interface ResolvedNodeConfig {
  runtime: string;
  model: string | undefined;
  effort: string | undefined;
  advisor?: string;
  cwd: string;
  restorePolicy: string;
  /** OPR.0.5.6.20 — resolved continuity mode (canonical vocabulary; most-specific-wins). */
  compactionStrategy: string;
  /** Resolved continuity mechanic; absent unless explicitly declared. */
  mechanic: string | undefined;
  /** #2940: the seat is relaunched when it falls (most-specific-wins; absent everywhere = false). */
  keepAlive: boolean;
  lifecycle: LifecycleDefaults | undefined;
  selectedResources: ResolvedResources;
  startup: StartupBlock;
  resolvedSpecName: string;
  resolvedSpecVersion: string;
  resolvedSpecHash: string;
  /** What the agent is for, in one person-facing line: the spec's `summary`, else the profile's, else null. Never the
   *  spec's `description`, which is longer and written for agents. */
  agentSummary: string | null;
  /**
   * Per-seat activity-detection tuning. Forwarded verbatim from
   * `profile.activity` after agent-manifest normalization. Currently
   * inert: the live poller uses the global 3s default and does not
   * read per-seat windows. Retained for a future per-seat decision.
   */
  activity?: { silenceWindowSeconds?: number };
  /** Effective managed sources, including explicitly selected bundle overrides.
   *  Runtime projection uses these for exact-byte ownership reconciliation. */
  skillLoadout?: SkillLoadout;
  skillWarnings?: string[];
}

export interface ResolutionContext {
  baseSpec: ResolvedAgentSpec;
  importedSpecs: ResolvedAgentSpec[];
  collisions: ResourceCollision[];
  profileName: string;
  specRoot?: string;
  cwdOverride?: string;
  plannedProjectRoots?: PlannedProjectRoots;
  member: RigSpecPodMember;
  pod: RigSpecPod;
  rig: RigSpec;
  operatorStartup?: StartupBlock;
  /** V0.3.0 daemon-skill-discovery (SC-29 #7): operator home directory
   *  used to scan filesystem-discovered skills (~/.openrig/skills/,
   *  ~/.claude/skills/, ~/.agents/skills/). Defaults to os.homedir()
   *  in production; tests inject a fixture root. */
  homedir?: string;
  /** Config-resolved managed skill catalog root. */
  skillsRoot?: string;
  /** System World-owned managed skill identities. When absent, the legacy
   *  catalog.yaml selector remains the compatibility fallback. */
  systemSkills?: string[];
  /** A selected System World that could not be resolved. This is a launch
   *  refusal, never a silent fallback to the legacy catalog selector. */
  systemWorldError?: string;
  /** One preflight's identity (#1653): its members share raw skill-library and catalog scans of identical inputs.
   *  Absent, every resolution reads the filesystem fresh. */
  scanScope?: string;
}

export type ResolutionResult =
  | { ok: true; config: ResolvedNodeConfig }
  | { ok: false; errors: string[] };

/** Inspect only the authored runtime-resource selection: no skill discovery, projection or startup resolution. */
export function resolveProfileRuntimeResources(
  base: ResolvedAgentSpec, imports: ResolvedAgentSpec[], profileName: string,
): { ok: true; resources: QualifiedResource[] } | { ok: false; errors: string[] } {
  const profile = base.spec.profiles[profileName];
  if (!profile) return { ok: false, errors: [`Profile "${profileName}" not found in spec "${base.spec.name}"`] };
  const errors: string[] = [];
  const only = (uses: ProfileSpec["uses"]): ProfileSpec["uses"] => ({
    skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: uses.runtimeResources,
  });
  const selected = resolveSelections({ ...profile, uses: only(profile.uses), ...(profile.adds ? { adds: only(profile.adds) } : {}) },
    buildPools(base, imports), base.spec.name, errors);
  return selected ? { ok: true, resources: selected.runtimeResources } : { ok: false, errors };
}

// -- Constants --

const RESOURCE_CATEGORIES = ["skills", "guidance", "subagents", "plugins", "runtimeResources"] as const;
type ResourceCategory = typeof RESOURCE_CATEGORIES[number];

const YAML_CATEGORY_MAP: Record<string, ResourceCategory> = {
  skills: "skills",
  guidance: "guidance",
  subagents: "subagents",
  plugins: "plugins",
  runtime_resources: "runtimeResources",
  runtimeResources: "runtimeResources",
};

export const RESTORE_POLICY_LEVEL: Record<string, number> = {
  resume_if_possible: 0,
  relaunch_fresh: 1,
  checkpoint_only: 2,
};

// -- Public API --

/** Resolve member > profile > agent Advisor preferences, skipping blank or non-string candidates. */
export function resolveAdvisorModel(member: unknown, profile?: unknown, defaults?: unknown): string | undefined {
  for (const candidate of [member, profile, defaults]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

/**
 * Resolve effective node configuration from agent spec, profile, and rig context.
 * @param ctx - resolution context with all inputs
 * @returns resolved config or errors
 */
export function resolveNodeConfig(ctx: ResolutionContext): ResolutionResult {
  const errors: string[] = [];
  if (ctx.systemWorldError) return { ok: false, errors: [`system_world_invalid: ${ctx.systemWorldError}`] };
  const { baseSpec, importedSpecs, profileName, member, pod, rig } = ctx;
  const spec = baseSpec.spec;

  // 1. Validate profile exists
  const profile = spec.profiles[profileName];
  if (!profile) {
    return { ok: false, errors: [`Profile "${profileName}" not found in spec "${spec.name}". Available: ${Object.keys(spec.profiles).join(", ") || "(none)"}` ] };
  }

  if ([...profile.uses.skills, ...(profile.adds?.skills ?? [])].some((ref) => typeof ref !== "string")) {
    return { ok: false, errors: [`Profile "${profileName}" has a non-string skill ID`] };
  }

  // 2. Build combined resource pool
  const pools = buildPools(baseSpec, importedSpecs);
  const { pool } = pools;
  // #4314: a wrapper's profile also selects what it adds; the catalog and skill discovery see both lists.
  const topologySkills = [...new Set([...profile.uses.skills, ...(profile.adds?.skills ?? [])])];

  // V0.3.0 daemon-skill-discovery (SC-29 #7): runtime + cwd must be
  // resolved BEFORE the pool is queried, so the filesystem skill scan
  // targets the right runtime's path layout (claude-code → .claude/;
  // codex → .agents/) at the right cwd. Order swapped from prior
  // versions where runtime/cwd were computed AFTER the pool.
  const runtime = member.runtime
    ?? profile.preferences?.runtime
    ?? spec.defaults?.runtime
    ?? "claude-code";

  const model = member.model
    ?? profile.preferences?.model
    ?? spec.defaults?.model;

  const rawEffort = member.effort
    ?? profile.preferences?.effort
    ?? spec.defaults?.effort;
  const effort = typeof rawEffort === "string" && rawEffort.trim()
    ? rawEffort.trim()
    : undefined;

  const advisor = resolveAdvisorModel(member.advisor, profile.preferences?.advisor, spec.defaults?.advisor);

  let cwd: string;
  try {
    cwd = ctx.cwdOverride?.trim()
      ? nodePath.resolve(ctx.cwdOverride)
      : resolveProjectCwd(member.cwd, ctx.plannedProjectRoots) ?? resolveAuthoredCwd(member.cwd, ctx.specRoot || null);
  } catch (err) { return { ok: false, errors: [(err as Error).message] }; }

  // 2b. Augment the pool with filesystem-discovered skills. Rig-local
  // resources.skills (already in the pool from buildResourcePool) win
  // over discovered same-id entries. Most-specific-wins precedence:
  // rig-local agent.yaml > rig-bundled cwd > spec-install-dir >
  // runtime-specific user library > shared ~/.openrig/skills/. The
  // internal ordering among discovery roots lives in
  // skill-discovery.listScanRoots; here we only enforce that
  // rig-local declarations are not overwritten by discovery.
  let rejectedSkillsByBasename: Map<string, { path: string; reason: string }> = new Map();
  const scanCache = scanCacheFor(ctx.scanScope);
  if (runtime === "claude-code" || runtime === "codex" || runtime === "pi" || runtime === "omp-tui") {
    const discoveryPaths = {
      runtime: runtime as SkillRuntime,
      homedir: ctx.homedir ?? osHomedir(),
      cwd,
      specInstallDir: ctx.specRoot,
      ...(ctx.skillsRoot ? { skillsRoot: ctx.skillsRoot } : {}),
    };
    // #1653: only skills the profile names can be selected, so look those up by folder. Scanning every skill on the
    // machine, once per member, froze the daemon on a large user folder; it now runs only for a name not found that way.
    // #4314: each selection is looked up where it will resolve: a stock selection in the stock spec's own pool, an addition in the
    // wrapper's. A same-named resource the wrapper declares but does not select must not hide a discoverable stock skill.
    const missing = (refs: readonly string[], target: ResourcePool) => refs.filter((ref) => !target.skills.has(ref));
    const wanted = new Set([...missing(profile.uses.skills, pools.inherited), ...missing(profile.adds?.skills ?? [], pool)]);
    const named = findNamedSkillsForRuntime(discoveryPaths, wanted);
    const discovery = named.length === wanted.size ? { skills: named, rejected: [] } : discoverSkillsForRuntime(discoveryPaths, scanCache);
    for (const discovered of discovery.skills) {
      for (const target of new Set([pool, pools.inherited])) {
        if (target.skills.has(discovered.id)) continue; // rig-local-wins
        target.skills.set(discovered.id, [{
          effectiveId: discovered.id,
          sourceSpec: "discovered",
          sourcePath: discovered.path,
          resource: discovered,
        }]);
      }
    }
    // Index rejected skills by directory basename so a profile that
    // references the same name as a structurally-broken SKILL.md gets
    // the precise rejection reason instead of a bare "not found in
    // resource pool" error.
    for (const r of discovery.rejected) {
      const base = nodePath.basename(r.path);
      if (!rejectedSkillsByBasename.has(base)) rejectedSkillsByBasename.set(base, r);
    }
  }

  // S04 — compose independently-selected managed skills around the existing
  // topology selector (profile.uses.skills). System comes from catalog.yaml;
  // project comes from project.yaml install.skills. Topology resources that
  // are not catalog-managed retain the established AgentSpec/local behavior.
  const catalogRoot = ctx.skillsRoot ?? nodePath.join(ctx.homedir ?? osHomedir(), ".openrig", "skills");
  const catalogResult = resolveSkillLoadout({
    catalogRoot,
    ...(ctx.systemSkills !== undefined ? { systemSkills: ctx.systemSkills } : {}),
    topologySkills,
    projectRoot: cwd,
    allowMissingTopology: true,
    scanCache,
  });
  // Discovery reads only the working tree, so it can't find a catalog skill whose folder or SKILL.md was deleted or
  // whose name was edited. A profile skill the catalog skipped for uncommitted content is named below, not missing.
  const skippedTopology = new Set(catalogResult.ok
    ? (catalogResult.loadout.skipped ?? []).filter((skip) => skip.selectedBy.includes("topology")).map((skip) => skip.id)
    : []);

  // 3. Resolve profile uses against the augmented pool
  const selectedResult = resolveSelections(profile, pools, spec.name, errors, skippedTopology);
  if (errors.length > 0) {
    // Augment "skills: \"<id>\" not found in resource pool" errors
    // with the structural-rejection reason when the basename matches
    // a discovered-but-rejected SKILL.md directory. Operators see
    // exactly what to fix instead of a vague pool miss.
    const enhanced = errors.map((err) => {
      const m = err.match(/^Profile (?:uses|adds) skills: "([^"]+)" not found in resource pool$/);
      if (!m) return err;
      const ref = m[1]!;
      const rejection = rejectedSkillsByBasename.get(ref);
      if (!rejection) return err;
      return `Profile uses skills: "${ref}" rejected — ${rejection.reason} (at ${rejection.path})`;
    });
    return { ok: false, errors: enhanced };
  }

  if (!catalogResult.ok) {
    return { ok: false, errors: catalogResult.errors.map((error) => `${error.code}: ${error.message}`) };
  }
  const skips = catalogResult.loadout.skipped ?? [];
  const skillWarnings: string[] = skips.map((skip) => skip.message);
  // Filesystem discovery scans the catalog's working tree too, and a profile may declare a source inside a catalog
  // folder, so a skipped folder's bytes could still reach the adapter through the profile's selection. Drop a
  // selection whose source is a skipped folder or inside one; a source elsewhere, such as a rig bundle, keeps it.
  const skippedDirs = skips.map((skip) => ({ real: realDir(skip.sourceDir), dir: skip.sourceDir }));
  for (let i = selectedResult!.skills.length - 1; i >= 0 && skippedDirs.length > 0; i--) {
    const entry = selectedResult!.skills[i]!;
    const resource = entry.resource as SkillResource;
    const source = realDir(nodePath.isAbsolute(resource.path) ? resource.path : nodePath.resolve(entry.sourcePath, resource.path));
    const skipped = skippedDirs.find(({ real }) => source === real || isWithin(real, source));
    if (!skipped) continue;
    selectedResult!.skills.splice(i, 1);
    if (!skips.some((skip) => skip.id === entry.effectiveId && skip.selectedBy.length > 0)) {
      skillWarnings.push(`selected_skill_skipped: '${entry.effectiveId}' (selected by topology) is inside ${skipped.dir}, which has uncommitted content; a copy already projected is kept as it was, and the new content is not projected until it is committed or restored`);
    }
  }
  for (const managed of catalogResult.loadout.entries) {
    const qualified: QualifiedResource = {
      effectiveId: managed.id,
      sourceSpec: `skill-catalog@${managed.revision}`,
      sourcePath: managed.sourceRoot,
      resource: { id: managed.id, path: nodePath.relative(managed.sourceRoot, managed.sourceDir) },
    };
    const index = selectedResult!.skills.findIndex((entry) => entry.effectiveId === managed.id);
    if (index >= 0) {
      const existing = selectedResult!.skills[index]!;
      const resource = existing.resource as SkillResource;
      const existingPath = nodePath.isAbsolute(resource.path)
        ? resource.path
        : nodePath.resolve(existing.sourcePath, resource.path);
      try {
        const tree = inspectSkillDirectory(existingPath);
        const bundleRoot = selectedBundleRoot(ctx, existing, existingPath);
        if (bundleRoot) {
          const parsed = parseSkillFrontmatter(readFileSync(nodePath.join(existingPath, "SKILL.md"), "utf8"));
          if (!parsed.ok) throw new Error(parsed.reason);
          if (parsed.frontmatter.name !== resource.id) {
            throw new Error(`skill frontmatter name '${parsed.frontmatter.name}' does not match selected identity '${resource.id}'`);
          }
          if (tree.digest !== managed.digest) {
            skillWarnings.push(`skill_bundle_precedence: selected '${existing.effectiveId}' from ${existingPath} instead of differing managed catalog ${managed.sourceDir}; the managed catalog was not changed`);
          }
          // Keep the adapter source and the pre-launch reconciler on the same bytes.
          // The existing ownership rules still protect edits in the target workspace.
          const sourceSpec = [baseSpec, ...importedSpecs].find((item) => item.sourcePath === existing.sourcePath) ?? baseSpec;
          Object.assign(managed, {
            sourceDir: existingPath, sourceRoot: bundleRoot,
            revision: `agent-spec:${sourceSpec.hash}`, digest: tree.digest, files: tree.files,
            selectedBy: [...new Set([...managed.selectedBy, "topology" as const])],
          });
          continue;
        }
        if (tree.digest !== managed.digest) {
          return {
            ok: false,
            errors: [
              `skill_identity_conflict: topology selection '${managed.id}' resolves to different content at ${existingPath} than managed catalog ${managed.sourceDir}; remove the duplicate source or make the bytes identical`,
            ],
          };
        }
      } catch (err) {
        return {
          ok: false,
          errors: [`skill_identity_conflict: cannot compare topology selection '${managed.id}' at ${existingPath}: ${(err as Error).message}`],
        };
      }
      selectedResult!.skills[index] = qualified;
    }
    else selectedResult!.skills.push(qualified);
  }
  selectedResult!.skills.sort((a, b) => a.effectiveId < b.effectiveId ? -1 : a.effectiveId > b.effectiveId ? 1 : 0);

  // A selected plugin's skills reach Claude Code and Codex seats through the managed
  // loadout, because neither runtime reads skills from the plugin folder projected into
  // the working directory. A skill the profile already selects keeps that source.
  if (runtime === "claude-code" || runtime === "codex") {
    const selectedIds = new Set(selectedResult!.skills.map((skill) => skill.effectiveId));
    for (const plugin of selectedResult!.plugins) {
      const resource = plugin.resource as PluginResource;
      const pluginRoot = resolvePluginPath(resource.source.path, plugin.sourcePath);
      // Except the vendored openrig-core on a Claude seat: the seat loads that plugin itself, skills included
      // (CLAUDE_CODE_PLUGIN_DIRS, by seatCorePluginDir's rule), so a loadout copy would load each skill twice.
      if (runtime === "claude-code" && vendoredCorePluginDir() && selectedCorePluginDir([pluginRoot])) continue;
      const pluginSkills = resolvePluginSkills({
        pluginId: resource.id,
        pluginRoot,
        runtime,
        pluginType: resource.pluginType,
      });
      skillWarnings.push(...pluginSkills.warnings);
      for (const skill of pluginSkills.entries) {
        if (selectedIds.has(skill.id)) continue;
        selectedIds.add(skill.id);
        catalogResult.loadout.entries.push(skill);
      }
    }
    catalogResult.loadout.entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  // 7. Resolve restorePolicy with narrowing
  const restorePolicyResult = resolveRestorePolicy(spec, profile, member);
  if (!restorePolicyResult.ok) {
    return { ok: false, errors: [restorePolicyResult.error] };
  }

  // 7b. Resolve compactionStrategy (OPR.0.5.6.20 — override-wins, aliases normalized)
  const compactionResult = resolveCompactionStrategy(spec, profile, member);
  if (!compactionResult.ok) {
    return { ok: false, errors: [compactionResult.error] };
  }
  const mechanicResult = resolveContinuityMechanic(spec, profile, member);
  if (!mechanicResult.ok) {
    return { ok: false, errors: [mechanicResult.error] };
  }

  // 8. Resolve lifecycle
  const lifecycle = profile.lifecycle ?? spec.defaults?.lifecycle;

  // 9. Resolve startup layering
  const startup = resolveStartup({
    specStartup: spec.startup,
    profileStartup: profile.startup,
    rigCultureFile: rig.cultureFile,
    rigStartup: rig.startup,
    podStartup: pod.startup,
    memberStartup: member.startup,
    operatorStartup: ctx.operatorStartup,
  });

  return {
    ok: true,
    config: {
      runtime,
      model,
      effort,
      advisor,
      cwd,
      restorePolicy: restorePolicyResult.policy,
      compactionStrategy: compactionResult.strategy,
      mechanic: mechanicResult.mechanic,
      keepAlive: resolveKeepAlive(spec, profile, member),
      lifecycle,
      selectedResources: selectedResult!,
      startup,
      resolvedSpecName: spec.name,
      resolvedSpecVersion: spec.version,
      resolvedSpecHash: baseSpec.hash,
      agentSummary: summaryText(spec.summary) ?? summaryText(profile.summary) ?? null,
      // Slice 15 — pass through the parsed activity block (or undefined
      // when the profile didn't declare one). NodeLauncher applies the
      // default 3s when this is missing.
      activity: profile.activity,
      skillLoadout: catalogResult.loadout,
      ...(skillWarnings.length ? { skillWarnings } : {}),
    },
  };
}

/** A declared summary as shown: trimmed text, or undefined for one that is absent, blank or not text. */
function summaryText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function realDir(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return nodePath.resolve(path);
  }
}

/** True when `child` is strictly inside `root`; `root-other` beside `root` is not. */
function isWithin(root: string, child: string): boolean {
  const rel = nodePath.relative(root, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
}

/** Only profile-selected resources reach this check. Ambient cwd/home discovery
 * does not gain precedence merely because a profile mentions its identity. */
function selectedBundleRoot(ctx: ResolutionContext, entry: QualifiedResource, source: string): string | null {
  const within = (root: string, child: string): boolean => {
    const rel = nodePath.relative(root, child);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel);
  };
  const roots = entry.sourceSpec === "discovered"
    ? (ctx.specRoot && within(nodePath.join(ctx.specRoot, "skills"), source) ? [ctx.specRoot] : [])
    : [ctx.specRoot, entry.sourcePath].filter((root): root is string => !!root && within(root, source));
  for (const root of roots) {
    const canonicalRoot = realpathSync(root);
    if (within(canonicalRoot, realpathSync(source))) return nodePath.resolve(root);
  }
  return null;
}

// -- Resource pool --

interface PoolEntry {
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resource: SkillResource | GuidanceResource | SubagentResource | RuntimeResource | PluginResource;
}

type ResourcePool = Record<ResourceCategory, Map<string, PoolEntry[]>>;

/** `pool` is where a profile's own selections resolve. For a wrapper (#4314) the stock spec's selections resolve in `inherited`,
 *  the stock spec's own pool, exactly as for the stock spec alone, so nothing the wrapper declares can change what they mean. */
interface ResourcePools { pool: ResourcePool; inherited: ResourcePool; inheritedFrom?: string }

function buildPools(base: ResolvedAgentSpec, imports: ResolvedAgentSpec[]): ResourcePools {
  const pool = buildResourcePool(base, imports);
  const wrapped = base.wrapped;
  return { pool, inherited: wrapped ? buildResourcePool(wrapped.base, wrapped.baseImports) : pool,
    ...(wrapped ? { inheritedFrom: wrapped.base.spec.name } : {}) };
}

/** The same resource reached by two names: one origin, one copy. */
function sameResource(a: QualifiedResource, b: QualifiedResource): boolean {
  return a.sourcePath === b.sourcePath && (a.resource as { id: string }).id === (b.resource as { id: string }).id;
}

/** A subagent is projected as one file named after its source file, whatever its id, so two selected subagents whose files share a
 *  name would overwrite one another (#4352: the one the wrapper adds is then written under its effective id, `projectedFile`).
 *  Skills, plugins and extensions are projected under their effective id, and guidance is merged by it, so distinct ids keep those apart. */
function subagentFile(entry: QualifiedResource): string {
  return entry.projectedFile ?? nodePath.basename((entry.resource as { path: string }).path);
}

/** The file a subagent is written to when its source file's name is taken by another selected subagent: its effective id, with any
 *  character a file name should not carry (the qualifier's colon among them) turned into a dash, and the source file's extension.
 *  The package preview names the destination with the same function. */
export function projectedSubagentFile(effectiveId: string, sourceFile: string): string {
  return `${effectiveId.replace(/[^A-Za-z0-9._-]/g, "-")}${nodePath.extname(sourceFile)}`;
}

/** Keep the preferred name when free, otherwise choose its first unused numeric suffix, in selection order. */
export function unusedResourceName(preferred: string, taken: (name: string) => boolean): string {
  let name = preferred;
  for (let suffix = 2; taken(name); suffix++) name = `${preferred}-${suffix}`;
  return name;
}

/** One selected subagent as the allocation sees it. `candidates` is present for a subagent the wrapper adds: the names it may be
 *  written under (its effective id first, then the wrapper's own name) when its source file's name is already held. */
export interface SubagentFileClaim {
  key: string;
  file: string;
  candidates?: string[];
}

/** The one rule for which file each subagent is written to (#4352), shared by the resolver and the package preview. The claims come
 *  in selection order, the stock ones first, then each addition in turn: an addition keeps its source file's name unless an earlier
 *  claim holds it, then takes its first free candidate or a numeric suffix of the last candidate. Only changed additions appear
 *  in the result; earlier destinations stay as they are. */
export function allocateSubagentFiles(claims: SubagentFileClaim[]): Map<string, { file: string }> {
  const placed: Array<{ key: string; file: string }> = [];
  const result = new Map<string, { file: string }>();
  for (const claim of claims) {
    const holder = (name: string) => placed.find((other) => other.key !== claim.key && other.file === name);
    let file = claim.file;
    if (claim.candidates && holder(file)) {
      const taken = (name: string) => holder(projectedSubagentFile(name, claim.file)) !== undefined;
      const name = claim.candidates.find(candidate => !taken(candidate))
        ?? unusedResourceName(claim.candidates[claim.candidates.length - 1] ?? claim.key, taken);
      file = projectedSubagentFile(name, claim.file);
      result.set(claim.key, { file });
    }
    placed.push({ key: claim.key, file });
  }
  return result;
}

function resolveSelections(
  profile: ProfileSpec,
  pools: ResourcePools,
  baseSpecName: string,
  errors: string[],
  skippedSkills: ReadonlySet<string> = new Set(),
): ResolvedResources | null {
  const inherited = resolveProfileUses(profile, pools.inherited, baseSpecName, errors, skippedSkills);
  if (inherited && pools.inheritedFrom) for (const cat of RESOURCE_CATEGORIES) {
    inherited[cat] = inherited[cat].map(entry => ({ ...entry, inheritedFrom: pools.inheritedFrom }));
  }
  if (!profile.adds) return inherited;
  const added = resolveProfileUses({ ...profile, uses: profile.adds }, pools.pool, baseSpecName, errors, skippedSkills, "Profile adds");
  if (!inherited || !added) return null;
  for (const cat of RESOURCE_CATEGORIES) {
    // One resource is one copy, whatever it was called or however often the stock profile selects it: the same-id check below
    // then sees each stock resource once.
    inherited[cat] = inherited[cat].filter((entry, at, all) => all.findIndex((first) => sameResource(first, entry)) === at);
    const addedHere: QualifiedResource[] = [];
    for (const entry of added[cat]) {
      if (inherited[cat].some((existing) => sameResource(existing, entry))) continue;
      const clashAt = inherited[cat].findIndex((existing) => existing.effectiveId === entry.effectiveId);
      if (clashAt >= 0) {
        // Two different resources under one id, both selected: the stock one is shown under the stock spec's qualifier,
        // exactly the name the wrapper's pool already gives it, and the added one keeps the id the wrapper's author wrote.
        const clash = inherited[cat][clashAt]!;
        const resourceId = (clash.resource as { id: string }).id;
        const qualified = `${clash.sourceSpec}:${resourceId}`;
        const taken = (name: string) => inherited[cat].some((existing) => existing.effectiveId === name) || addedHere.some((existing) => existing.effectiveId === name);
        if (clash.sourceSpec !== "discovered" && qualified !== clash.effectiveId && !taken(qualified)) {
          inherited[cat][clashAt] = { ...clash, effectiveId: qualified };
        } else {
          // #4352: a stock resource found on disk has no spec name to qualify it by, and a stock qualifier can already be taken. Either way
          // the added resource takes the wrapper's own name instead: `<wrapper>:<id>`. The stock resource keeps what it has.
          const own = unusedResourceName(`${baseSpecName}:${entry.resource.id}`, taken);
          inherited[cat].push({ ...entry, effectiveId: own });
          addedHere.push({ ...entry, effectiveId: own });
          continue;
        }
      }
      inherited[cat].push(entry);
      addedHere.push(entry);
    }
    // #4352: a subagent is written as one file named after its source file. An added subagent whose file name another selected subagent
    // already holds is written under its effective id instead, so both land in their own files with their own content.
    if (cat === "subagents") {
      // Its effective id first; when that is the very name already held (an id that equals the other file's stem), the wrapper's own name.
      const keyOf = (entry: QualifiedResource) => `${entry.sourcePath}#${(entry.resource as { id: string }).id}`;
      const addedKeys = new Set(addedHere.map(keyOf));
      const all = inherited[cat];
      const allocation = allocateSubagentFiles(all.map((entry) => ({
        key: keyOf(entry), file: subagentFile(entry),
        ...(addedKeys.has(keyOf(entry)) ? { candidates: [entry.effectiveId, `${baseSpecName}:${(entry.resource as { id: string }).id}`] } : {}),
      })));
      inherited[cat] = all.map((entry) => {
        const got = allocation.get(keyOf(entry));
        if (!got) return entry;
        return { ...entry, projectedFile: got.file };
      });
    }
  }
  return errors.length > 0 ? null : inherited;
}

function buildResourcePool(base: ResolvedAgentSpec, imports: ResolvedAgentSpec[]): ResourcePool {
  const pool: ResourcePool = {
    skills: new Map(),
    guidance: new Map(),
    subagents: new Map(),
    plugins: new Map(),
    runtimeResources: new Map(),
  };

  // Base spec resources (unqualified id)
  for (const cat of RESOURCE_CATEGORIES) {
    const resources = (base.spec.resources[cat] as Array<{ id: string }> | undefined) ?? [];
    for (const r of resources) {
      const entries = pool[cat].get(r.id) ?? [];
      entries.push({ effectiveId: r.id, sourceSpec: base.spec.name, sourcePath: base.sourcePath, resource: r as PoolEntry["resource"] });
      pool[cat].set(r.id, entries);
    }
  }

  // Imported spec resources (qualified id only)
  // Per proposal: "base resources keep the unqualified local id" and
  // "colliding imported resources remain addressable only by qualified id"
  for (const imp of imports) {
    for (const cat of RESOURCE_CATEGORIES) {
      const resources = (imp.spec.resources[cat] as Array<{ id: string }> | undefined) ?? [];
      for (const r of resources) {
        const qualifiedId = `${imp.spec.name}:${r.id}`;
        // Index under qualified id only
        const qualEntries = pool[cat].get(qualifiedId) ?? [];
        qualEntries.push({ effectiveId: qualifiedId, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] });
        pool[cat].set(qualifiedId, qualEntries);

        // If no base resource with this id exists, also index under unqualified id
        // so a single import's resource can be referenced without qualification.
        // If a base resource exists, the base owns the unqualified id (no collision).
        // If multiple imports share the same unqualified id (no base), it's ambiguous.
        if (!pool[cat].has(r.id)) {
          pool[cat].set(r.id, [{ effectiveId: r.id, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] }]);
        } else {
          const existing = pool[cat].get(r.id)!;
          // Only add for ambiguity if the existing entry is NOT from the base spec
          const hasBase = existing.some((e) => e.sourceSpec === base.spec.name);
          if (!hasBase) {
            existing.push({ effectiveId: qualifiedId, sourceSpec: imp.spec.name, sourcePath: imp.sourcePath, resource: r as PoolEntry["resource"] });
          }
          // If base owns it, imported version is only reachable via qualified id — no unqualified indexing
        }
      }
    }
  }

  return pool;
}

function resolveProfileUses(
  profile: ProfileSpec,
  pool: ResourcePool,
  baseSpecName: string,
  errors: string[],
  /** Skill references the managed catalog skipped for uncommitted content: reported there, never missing here. */
  skippedSkills: ReadonlySet<string> = new Set(),
  label = "Profile uses",
): ResolvedResources | null {
  const result: ResolvedResources = {
    skills: [],
    guidance: [],
    subagents: [],
    plugins: [],
    runtimeResources: [],
  };

  const usesMap: Record<string, string[]> = {
    skills: profile.uses.skills,
    guidance: profile.uses.guidance,
    subagents: profile.uses.subagents,
    plugins: profile.uses.plugins,
    runtimeResources: profile.uses.runtimeResources,
  };

  for (const cat of RESOURCE_CATEGORIES) {
    const refs = usesMap[cat] ?? [];
    for (const ref of refs) {
      const entries = pool[cat].get(ref);
      if (!entries || entries.length === 0) {
        if (cat === "skills" && skippedSkills.has(ref)) continue;
        errors.push(`${label} ${cat}: "${ref}" not found in resource pool`);
        continue;
      }
      if (entries.length > 1) {
        // Ambiguous unqualified reference
        const sources = entries.map((e) => e.sourceSpec).join(", ");
        errors.push(`${label} ${cat}: "${ref}" is ambiguous (declared in: ${sources}). Use a qualified id like "specname:${ref}"`);
        continue;
      }
      result[cat].push({
        effectiveId: entries[0]!.effectiveId,
        sourceSpec: entries[0]!.sourceSpec,
        sourcePath: entries[0]!.sourcePath,
        resource: entries[0]!.resource,
      });
    }
  }

  return errors.length > 0 ? null : result;
}

// -- Restore policy narrowing --

/** OPR.0.5.6.20 — most-specific-WINS (spec default < profile < member), the
 * restore-policy PATTERN without its narrowing lattice: the four continuity modes are
 * unordered, so each more-specific level simply overrides. Aliases normalize through
 * the manifest's one vocabulary site; an invalid value at any level errors naming it. */
function resolveCompactionStrategy(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; strategy: string } | { ok: false; error: string } {
  let current = "default-compaction";
  const specValue = spec.defaults?.lifecycle?.compactionStrategy;
  if (specValue) {
    const canonical = canonicalCompactionStrategy(specValue);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in spec defaults: "${specValue}"` };
    current = canonical;
  }
  const profileValue = (profile.lifecycle as { compactionStrategy?: string } | undefined)?.compactionStrategy;
  if (profileValue) {
    const canonical = canonicalCompactionStrategy(profileValue);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in profile: "${profileValue}"` };
    current = canonical;
  }
  if (member.compactionStrategy) {
    const canonical = canonicalCompactionStrategy(member.compactionStrategy);
    if (canonical === null) return { ok: false, error: `Invalid compactionStrategy in member: "${member.compactionStrategy}"` };
    current = canonical;
  }
  return { ok: true, strategy: current };
}

/** #2940: keep_alive is most-specific-wins like the continuity mode (spec default < profile < member), and either
 *  direction: a member can turn off what its agent spec turns on. A level that doesn't declare it doesn't participate;
 *  absent everywhere is off. The schemas have already refused a value that isn't a boolean. */
export function resolveKeepAlive(
  spec: Pick<AgentSpec, "defaults">,
  profile: Pick<ProfileSpec, "lifecycle"> | undefined,
  member: Pick<RigSpecPodMember, "keepAlive">,
): boolean {
  return member.keepAlive ?? profile?.lifecycle?.keepAlive ?? spec.defaults?.lifecycle?.keepAlive ?? false;
}

/** S20 A8: mechanic follows the exact shipped strategy path: spec default < profile < member. */
function resolveContinuityMechanic(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; mechanic: string | undefined } | { ok: false; error: string } {
  let current: string | undefined;
  for (const [level, value] of [
    ["spec defaults", spec.defaults?.lifecycle?.mechanic],
    ["profile", profile.lifecycle?.mechanic],
    ["member", member.mechanic],
  ] as const) {
    if (value === undefined) continue;
    const canonical = canonicalContinuityMechanic(value);
    if (canonical === null) {
      return { ok: false, error: `Invalid mechanic in ${level}: "${String(value)}"` };
    }
    current = canonical;
  }
  return { ok: true, mechanic: current };
}

function resolveRestorePolicy(
  spec: AgentSpec,
  profile: ProfileSpec,
  member: RigSpecPodMember,
): { ok: true; policy: string } | { ok: false; error: string } {
  let current: string = spec.defaults?.lifecycle?.restorePolicy ?? "resume_if_possible";
  let currentLevel = RESTORE_POLICY_LEVEL[current] ?? 0;

  // Profile narrows
  if (profile.lifecycle?.restorePolicy) {
    const profileLevel = RESTORE_POLICY_LEVEL[profile.lifecycle.restorePolicy];
    if (profileLevel === undefined) {
      return { ok: false, error: `Invalid restorePolicy in profile: "${profile.lifecycle.restorePolicy}"` };
    }
    if (profileLevel < currentLevel) {
      return { ok: false, error: `Profile restorePolicy "${profile.lifecycle.restorePolicy}" broadens "${current}" — only narrowing is allowed` };
    }
    current = profile.lifecycle.restorePolicy;
    currentLevel = profileLevel;
  }

  // Member narrows
  if (member.restorePolicy) {
    const memberLevel = RESTORE_POLICY_LEVEL[member.restorePolicy];
    if (memberLevel === undefined) {
      return { ok: false, error: `Invalid restorePolicy on member: "${member.restorePolicy}"` };
    }
    if (memberLevel < currentLevel) {
      return { ok: false, error: `Member restorePolicy "${member.restorePolicy}" broadens "${current}" — only narrowing is allowed` };
    }
    current = member.restorePolicy;
  }

  return { ok: true, policy: current };
}
