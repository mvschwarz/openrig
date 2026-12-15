import nodePath from "node:path";
import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { parseAgentSpec, validateAgentSpec, normalizeAgentSpec } from "./agent-manifest.js";
import type { AgentSpec, AgentResources } from "./types.js";

// -- Types --

export interface AgentResolverFsOps {
  readFile(path: string): string;
  exists(path: string): boolean;
}

export interface ResolvedAgentSpec {
  spec: AgentSpec;
  sourcePath: string;
  hash: string;
  /** The spec's non-blocking validation advisories, when it has any; a launch shows them as warnings. */
  advisories?: string[];
  /** #4314: present on a wrapper spec (`wraps:`). `spec` is then the stock spec's declaration whole (defaults, startup, profiles) under
   *  the wrapper's name, with the wrapper's own resources and each profile's `adds`; the stock spec and the imports it brings stay
   *  apart here so an inherited selection resolves exactly as it does for the stock spec alone. */
  wrapped?: {
    base: ResolvedAgentSpec;
    baseImports: ResolvedAgentSpec[];
    /** Every ref the wrapper's and the stock spec's own files carry, with the spec it resolved to, so packaging can rewrite them. */
    refs: Array<{ file: "wrapper" | "base"; ref: string; spec: ResolvedAgentSpec }>;
  };
}

/** One warning per advisory of a member's agent spec and of each spec it imports, naming the member and the spec.
 *  Paths that run rig preflight get these from it; a launch that re-resolves the spec without one reports them itself. */
export function agentSpecAdvisoryWarnings(member: string, result: { resolved: ResolvedAgentSpec; imports: ResolvedAgentSpec[] }): string[] {
  return [result.resolved, ...result.imports].flatMap((agentSpec) =>
    (agentSpec.advisories ?? []).map((advisory) => `${member}: agent spec advisory (${agentSpec.spec.name}, ${agentSpec.sourcePath}): ${advisory}`));
}

/** The folder a spec's own relative paths, its startup files, are read from: the stock spec's for a wrapper (#4314),
 *  whose startup the wrapper keeps whole. */
export function specStartupRoot(resolved: ResolvedAgentSpec): string {
  return resolved.wrapped?.base.sourcePath ?? resolved.sourcePath;
}

export interface ResourceCollision {
  category: string;
  resourceId: string;
  sources: Array<{ specName: string; qualifiedId: string }>;
}

export interface ShippableSubstanceSource {
  path: string;
  bytes: string | Uint8Array;
}

export type ResolveResult =
  | { ok: true; resolved: ResolvedAgentSpec; imports: ResolvedAgentSpec[]; collisions: ResourceCollision[] }
  | { ok: false; code: "not_found"; error: string }
  | { ok: false; code: "parse_error"; error: string }
  | { ok: false; code: "validation_failed"; errors: string[] }
  | { ok: false; code: "version_mismatch"; error: string }
  | { ok: false; code: "import_error"; error: string; importRef: string }
  | { ok: false; code: "cycle_detected"; error: string };

// -- Resource category keys --

const RESOURCE_CATEGORIES: (keyof AgentResources)[] = [
  "skills", "guidance", "subagents", "plugins", "runtimeResources",
];

// -- Public API --

/**
 * Resolve an agent_ref to a concrete AgentSpec, including flat imports.
 * @param ref - agent_ref string (e.g. "local:agents/impl" or "path:/abs/agents/impl")
 * @param rigRoot - absolute path to rig root directory
 * @param fsOps - injectable filesystem operations
 * @returns structured resolve result
 */
export function resolveAgentRef(
  ref: string,
  rigRoot: string,
  fsOps: AgentResolverFsOps,
): ResolveResult {
  const dirPath = resolveRefToAbsPath(ref, rigRoot);
  if (!dirPath) {
    return { ok: false, code: "not_found", error: `Cannot resolve agent_ref "${ref}"` };
  }

  const baseResult = loadSpec(dirPath, fsOps);
  if (!baseResult.ok) return baseResult;
  if (baseResult.resolved.spec.wraps) return resolveWrapper(baseResult.resolved, fsOps);

  // Resolve flat imports — import local: refs resolve relative to the base spec's directory
  return resolveWithImports(baseResult.resolved, baseResult.resolved.sourcePath, fsOps, new Set([baseResult.resolved.sourcePath]));
}

/**
 * Resolve imports for an already-loaded AgentSpec.
 * Import local: refs resolve relative to the spec's own directory.
 * @param resolved - already-resolved base spec
 * @param fsOps - injectable filesystem operations
 * @returns structured resolve result with imports and collisions
 */
export function resolveImports(
  resolved: ResolvedAgentSpec,
  fsOps: AgentResolverFsOps,
): ResolveResult {
  if (resolved.spec.wraps && !resolved.wrapped) return resolveWrapper(resolved, fsOps);
  return resolveWithImports(resolved, resolved.sourcePath, fsOps, new Set([resolved.sourcePath]));
}

/**
 * Deterministic refusal floor for content crossing a public artifact boundary.
 * The broader generic-vs-instance call remains a human judgment recorded by
 * the substance-gate receipt; this helper only enforces the two classes whose
 * answer is structural: private shared-docs paths and taxonomy: lore.
 */
export function assertShippableSubstance(sources: readonly ShippableSubstanceSource[]): void {
  const findings: Array<{ path: string; kind: "internal-path" | "lore-class"; detail: string }> = [];
  for (const source of sources) {
    const normalizedPath = source.path.replaceAll("\\", "/");
    const text = Buffer.from(source.bytes).toString("utf8");
    if (text.toLowerCase().includes("substrate/shared-docs/")) {
      findings.push({
        path: normalizedPath,
        kind: "internal-path",
        detail: "contains a private shared-docs path",
      });
    }
    if (declaresLoreTaxonomy(normalizedPath, text)) {
      findings.push({
        path: normalizedPath,
        kind: "lore-class",
        detail: "declares taxonomy: lore",
      });
    }
  }
  if (findings.length === 0) return;

  throw new Error([
    "Public artifact substance refusal:",
    ...findings.map(({ path, kind, detail }) => `  ${kind}: ${path} ${detail}`),
    "Fix: genericize the content, cite its public home, or re-home it to the internal pack root.",
  ].join("\n"));
}

function declaresLoreTaxonomy(path: string, text: string): boolean {
  let yamlText: string | undefined;
  if (/\.ya?ml$/i.test(path)) {
    yamlText = text;
  } else if (/\.(?:md|markdown)$/i.test(path)) {
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    yamlText = frontmatter?.[1];
  }
  if (yamlText === undefined) return false;
  try {
    const parsed = parseYaml(yamlText);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      && (parsed as Record<string, unknown>)["taxonomy"] === "lore";
  } catch {
    return false;
  }
}

/**
 * Resolve a single agent_ref without following imports. Used for import targets.
 * @param ref - import ref string
 * @param basePath - directory to resolve local: refs relative to
 * @param fsOps - filesystem ops
 * @returns resolved spec or error
 */
function loadSpec(
  dirPath: string,
  fsOps: AgentResolverFsOps,
): { ok: true; resolved: ResolvedAgentSpec } | { ok: false; code: "not_found"; error: string } | { ok: false; code: "parse_error"; error: string } | { ok: false; code: "validation_failed"; errors: string[] } {
  const manifestPath = nodePath.join(dirPath, "agent.yaml");

  if (!fsOps.exists(manifestPath)) {
    return { ok: false, code: "not_found", error: `No agent.yaml found at ${manifestPath}` };
  }

  let rawYaml: string;
  try {
    rawYaml = fsOps.readFile(manifestPath);
  } catch (err) {
    return { ok: false, code: "parse_error", error: `Cannot read ${manifestPath}: ${(err as Error).message}` };
  }

  let raw: Record<string, unknown>;
  try {
    raw = parseAgentSpec(rawYaml);
  } catch (err) {
    return { ok: false, code: "parse_error", error: `Cannot parse ${manifestPath}: ${(err as Error).message}` };
  }

  const validation = validateAgentSpec(raw);
  if (!validation.valid) {
    return { ok: false, code: "validation_failed", errors: validation.errors };
  }

  const spec = normalizeAgentSpec(raw);
  const hash = createHash("sha256").update(rawYaml).digest("hex");

  return {
    ok: true,
    resolved: { spec, sourcePath: dirPath, hash, ...(validation.advisories?.length ? { advisories: validation.advisories } : {}) },
  };
}

/**
 * Resolve base spec + flat imports, detect collisions, enforce v1 constraints.
 */
/**
 * Resolve base spec + flat imports. Import local: refs resolve relative to specDir
 * (the importing spec's own directory), not the rig root.
 */
function resolveWithImports(
  base: ResolvedAgentSpec,
  specDir: string,
  fsOps: AgentResolverFsOps,
  visitedPaths: Set<string>,
): ResolveResult {
  const resolvedImports: ResolvedAgentSpec[] = [];
  const importNames = new Set<string>();

  for (const imp of base.spec.imports) {
    // Remote sources already rejected by AS-T01 validation, but double-check at resolve time
    if (!imp.ref.startsWith("local:") && !imp.ref.startsWith("path:")) {
      return { ok: false, code: "import_error", error: `Remote import source not supported in v1: "${imp.ref}"`, importRef: imp.ref };
    }

    const importDir = resolveRefToAbsPath(imp.ref, specDir);
    if (!importDir) {
      return { ok: false, code: "import_error", error: `Cannot resolve import ref "${imp.ref}"`, importRef: imp.ref };
    }

    // Cycle detection
    if (visitedPaths.has(importDir)) {
      return { ok: false, code: "cycle_detected", error: `Import cycle detected: "${imp.ref}" resolves to already-visited path ${importDir}` };
    }

    const importResult = loadSpec(importDir, fsOps);
    if (!importResult.ok) {
      if (importResult.code === "not_found") {
        return { ok: false, code: "import_error", error: importResult.error, importRef: imp.ref };
      }
      if (importResult.code === "validation_failed") {
        return { ok: false, code: "import_error", error: `Imported spec at "${imp.ref}" has validation errors: ${importResult.errors.join("; ")}`, importRef: imp.ref };
      }
      return { ok: false, code: "import_error", error: importResult.error, importRef: imp.ref };
    }

    const importedSpec = importResult.resolved;

    // #4314: a wrapper extends a stock spec and is used as a member's spec; it is not something another spec imports.
    if (importedSpec.spec.wraps) {
      return {
        ok: false, code: "import_error",
        error: `Imported spec "${importedSpec.spec.name}" declares wraps; a wrapper spec cannot be imported`,
        importRef: imp.ref,
      };
    }

    // Version check
    if (imp.version && importedSpec.spec.version !== imp.version) {
      return {
        ok: false, code: "version_mismatch",
        error: `Import "${imp.ref}" requires version "${imp.version}" but spec declares "${importedSpec.spec.version}"`,
      };
    }

    // v1: imported specs must not declare their own imports (no transitive)
    if (importedSpec.spec.imports.length > 0) {
      return {
        ok: false, code: "import_error",
        error: `Imported spec "${importedSpec.spec.name}" declares nested imports, which are not supported in v1`,
        importRef: imp.ref,
      };
    }

    // Imported spec name must not contain colon (conflicts with qualified ref syntax)
    if (importedSpec.spec.name.includes(":")) {
      return {
        ok: false, code: "import_error",
        error: `Imported spec name "${importedSpec.spec.name}" contains colon, which conflicts with qualified ref syntax (namespace:id)`,
        importRef: imp.ref,
      };
    }

    // Duplicate import names
    if (importNames.has(importedSpec.spec.name)) {
      return {
        ok: false, code: "import_error",
        error: `Duplicate import name: two imports resolve to specs both named "${importedSpec.spec.name}"`,
        importRef: imp.ref,
      };
    }
    importNames.add(importedSpec.spec.name);

    resolvedImports.push(importedSpec);
  }

  // Detect resource collisions
  const collisions = detectCollisions(base, resolvedImports);

  return { ok: true, resolved: base, imports: resolvedImports, collisions };
}

// -- Wrapper specs (#4314) --

/**
 * Resolve a wrapper spec: the stock spec it wraps, that spec's own flat imports, and the wrapper's imports.
 * The wrapper adds resources and profile selections; it takes nothing else from the stock declaration away.
 */
function resolveWrapper(wrapper: ResolvedAgentSpec, fsOps: AgentResolverFsOps): ResolveResult {
  const wraps = wrapper.spec.wraps!;
  const baseDir = resolveRefToAbsPath(wraps.ref, wrapper.sourcePath);
  if (!baseDir) return { ok: false, code: "import_error", error: `Cannot resolve wraps ref "${wraps.ref}"`, importRef: wraps.ref };
  if (baseDir === wrapper.sourcePath) {
    return { ok: false, code: "cycle_detected", error: `Wrapper "${wrapper.spec.name}" wraps its own folder ${baseDir}` };
  }

  const baseLoad = loadSpec(baseDir, fsOps);
  if (!baseLoad.ok) {
    if (baseLoad.code === "validation_failed") {
      return { ok: false, code: "import_error", error: `Wrapped spec at "${wraps.ref}" has validation errors: ${baseLoad.errors.join("; ")}`, importRef: wraps.ref };
    }
    return { ok: false, code: "import_error", error: baseLoad.error, importRef: wraps.ref };
  }
  const base = baseLoad.resolved;
  if (wraps.version && base.spec.version !== wraps.version) {
    return {
      ok: false, code: "version_mismatch",
      error: `Wrapper "${wrapper.spec.name}" requires version "${wraps.version}" of "${wraps.ref}" but the spec declares "${base.spec.version}"`,
    };
  }
  if (base.spec.wraps) {
    return { ok: false, code: "import_error", error: `Wrapped spec "${base.spec.name}" is itself a wrapper; a wrapper wraps a stock spec, not another wrapper`, importRef: wraps.ref };
  }
  if (base.spec.name === wrapper.spec.name) {
    return { ok: false, code: "import_error", error: `Wrapper spec is named "${wrapper.spec.name}", like the spec it wraps; give it its own name`, importRef: wraps.ref };
  }
  if (base.spec.name.includes(":")) {
    return { ok: false, code: "import_error", error: `Wrapped spec name "${base.spec.name}" contains colon, which conflicts with qualified ref syntax (namespace:id)`, importRef: wraps.ref };
  }

  const missing = Object.keys(wrapper.spec.profiles).filter((name) => !base.spec.profiles[name]);
  if (missing.length > 0) {
    return {
      ok: false, code: "validation_failed",
      errors: missing.map((name) => `Profile "${name}" not found in wrapped spec "${base.spec.name}". Available: ${Object.keys(base.spec.profiles).join(", ") || "(none)"}`),
    };
  }

  // The stock spec brings its own imports as it always has: its local: refs resolve from its own folder.
  const baseResult = resolveWithImports(base, base.sourcePath, fsOps, new Set([base.sourcePath, wrapper.sourcePath]));
  if (!baseResult.ok) return baseResult;
  const ownResult = resolveWithImports(wrapper, wrapper.sourcePath, fsOps, new Set([wrapper.sourcePath, base.sourcePath]));
  if (!ownResult.ok) return ownResult;

  const imports: ResolvedAgentSpec[] = [];
  const seenPaths = new Set<string>();
  const nameOwner = new Map<string, string>();
  for (const spec of [base, ...baseResult.imports, ...ownResult.imports]) {
    if (seenPaths.has(spec.sourcePath)) continue;
    seenPaths.add(spec.sourcePath);
    const owner = nameOwner.get(spec.spec.name);
    if (owner !== undefined || spec.spec.name === wrapper.spec.name) {
      return {
        ok: false, code: "import_error",
        error: `Duplicate import name: "${spec.spec.name}" is declared by ${owner ?? wrapper.sourcePath} and by ${spec.sourcePath}`,
        importRef: spec.sourcePath,
      };
    }
    nameOwner.set(spec.spec.name, spec.sourcePath);
    imports.push(spec);
  }

  const profiles: AgentSpec["profiles"] = {};
  for (const [name, profile] of Object.entries(base.spec.profiles)) {
    const adds = wrapper.spec.profiles[name]?.adds;
    profiles[name] = adds ? { ...profile, adds } : profile;
  }
  const spec: AgentSpec = {
    ...base.spec,
    name: wrapper.spec.name,
    version: wrapper.spec.version,
    ...(wrapper.spec.summary !== undefined ? { summary: wrapper.spec.summary } : {}),
    imports: wrapper.spec.imports,
    wraps,
    resources: wrapper.spec.resources,
    profiles,
  };
  const resolved: ResolvedAgentSpec = {
    spec,
    sourcePath: wrapper.sourcePath,
    // Wrapper and stock spec together: either one changing is a different identity. An ordinary spec's hash is untouched.
    hash: createHash("sha256").update(`wraps\n${wrapper.hash}\n${base.hash}`).digest("hex"),
    ...(wrapper.advisories ? { advisories: wrapper.advisories } : {}),
    wrapped: {
      base,
      baseImports: baseResult.imports,
      refs: [
        { file: "wrapper", ref: wraps.ref, spec: base },
        ...wrapper.spec.imports.map((imp, i) => ({ file: "wrapper" as const, ref: imp.ref, spec: ownResult.imports[i]! })),
        ...base.spec.imports.map((imp, i) => ({ file: "base" as const, ref: imp.ref, spec: baseResult.imports[i]! })),
      ],
    },
  };
  return { ok: true, resolved, imports, collisions: detectCollisions(resolved, imports) };
}

// -- Collision detection --

function detectCollisions(base: ResolvedAgentSpec, imports: ResolvedAgentSpec[]): ResourceCollision[] {
  const collisions: ResourceCollision[] = [];

  for (const category of RESOURCE_CATEGORIES) {
    // Build a map of resourceId -> sources
    const idSources = new Map<string, Array<{ specName: string; qualifiedId: string }>>();

    // Base spec resources (unqualified id)
    const baseResources = base.spec.resources[category] as Array<{ id: string }>;
    for (const r of baseResources) {
      const sources = idSources.get(r.id) ?? [];
      sources.push({ specName: base.spec.name, qualifiedId: r.id });
      idSources.set(r.id, sources);
    }

    // Imported spec resources (qualified id)
    for (const imp of imports) {
      const importResources = imp.spec.resources[category] as Array<{ id: string }>;
      for (const r of importResources) {
        const sources = idSources.get(r.id) ?? [];
        sources.push({ specName: imp.spec.name, qualifiedId: `${imp.spec.name}:${r.id}` });
        idSources.set(r.id, sources);
      }
    }

    // Record collisions (any id with 2+ sources)
    for (const [resourceId, sources] of idSources) {
      if (sources.length >= 2) {
        collisions.push({ category, resourceId, sources });
      }
    }
  }

  return collisions;
}

// -- Path resolution --

function resolveRefToAbsPath(ref: string, baseDir: string): string | null {
  if (ref.startsWith("local:")) {
    const relPath = ref.slice("local:".length);
    if (!relPath) return null;
    return nodePath.resolve(baseDir, relPath);
  }
  if (ref.startsWith("path:")) {
    const absPath = ref.slice("path:".length);
    if (!absPath) return null;
    return absPath;
  }
  return null;
}
