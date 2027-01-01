import { parse as parseYaml } from "yaml";
import { isClaudeJsonFragmentType } from "./types.js";
import type {
  AgentSpec, ImportSpec, StartupBlock, StartupFile, StartupAction,
  LifecycleDefaults, AgentResources, ProfileSpec,
  SkillResource, GuidanceResource, SubagentResource, RuntimeResource,
  PluginResource, PluginSource,
  ValidationResult,
} from "./types.js";
import {
  validateStartupBlock as sharedValidateStartupBlock,
  normalizeStartupBlock as sharedNormalizeStartupBlock,
} from "./startup-validation.js";
import { parseSessionName, validateSessionName } from "./session-name.js";

// -- Constants --
const VALID_EXECUTION_MODES = new Set(["interactive_resident"]);
const VALID_COMPACTION_STRATEGIES = new Set(["default-compaction", "managed-compaction", "handover", "apprentice-handover"]);
/** OPR.0.5.6.20 A1 — the reserved-era spellings stay accepted through the deprecation
 *  window and normalize with an advisory, never silently. pod_continuity's disposition
 *  derives from the 0.5.2 source map: "the handover practice is pod_continuity's
 *  implementation, not a new concept". */
const DEPRECATED_COMPACTION_ALIASES: Record<string, string> = {
  harness_native: "default-compaction",
  pod_continuity: "handover",
};
/** Canonical form of a compaction strategy: new values pass through, deprecated aliases
 *  map, anything else is null. The ONE vocabulary site — resolvers import this rather
 *  than re-encoding the set (one-shared-resolution-path). */
export function canonicalCompactionStrategy(value: string): string | null {
  if (VALID_COMPACTION_STRATEGIES.has(value)) return value;
  return DEPRECATED_COMPACTION_ALIASES[value] ?? null;
}

/** One ingestion authority for the continuity mechanic address. */
export function canonicalContinuityMechanic(value: unknown): string | null {
  if (typeof value !== "string" || !validateSessionName(value)) return null;
  return parseSessionName(value).kind === "canonical" ? value : null;
}
const VALID_RESTORE_POLICIES = new Set(["resume_if_possible", "relaunch_fresh", "checkpoint_only"]);
const VALID_IMPORT_PREFIXES = ["local:", "path:"];

import { validateSafePath } from "./path-safety.js";

// -- Import validation --

function validateImportRef(ref: string, index: number): string | null {
  if (!ref || typeof ref !== "string") return `imports[${index}].ref: must be a non-empty string`;
  const hasValidPrefix = VALID_IMPORT_PREFIXES.some((p) => ref.startsWith(p));
  if (!hasValidPrefix) return `imports[${index}].ref: must start with "local:" or "path:" (got "${ref}")`;
  if (ref.startsWith("local:")) {
    const path = ref.slice("local:".length);
    if (!path) return `imports[${index}].ref: local: ref must have a path`;
    if (path.startsWith("/")) return `imports[${index}].ref: local: ref must be a relative path (got "${ref}")`;
  }
  if (ref.startsWith("path:")) {
    const path = ref.slice("path:".length);
    if (!path) return `imports[${index}].ref: path: ref must have a path`;
    // Absolute POSIX and Windows drive forms are operator-managed paths. Reject drive-relative
    // spellings (C:rel) and any traversal segment so the resolver never receives a ..-carrying ref.
    const normalized = path.replace(/\\/g, "/");
    // Judge POSIX absoluteness on the original spelling: a leading backslash must not
    // become a leading slash through normalization and pass as an absolute path.
    const isPosixAbsolute = path.startsWith("/");
    const isWindowsAbsolute = /^[A-Za-z]:\//.test(normalized);
    if (!isPosixAbsolute && !isWindowsAbsolute) {
      return `imports[${index}].ref: path: ref must be an absolute path (got "${ref}")`;
    }
    if (normalized.split("/").some((segment) => segment === "..")) {
      return `imports[${index}].ref: path: ref must not contain traversal (..) segments (got "${ref}")`;
    }
  }
  return null;
}

function validateImportVersion(version: unknown, index: number): string | null {
  if (version === undefined || version === null) return null;
  if (typeof version !== "string") return `imports[${index}].version: must be a string`;
  if (/[~^>=<|]/.test(version)) return `imports[${index}].version: version ranges are not supported; use exact version (got "${version}")`;
  return null;
}

// Startup validation delegated to shared module
const validateStartupBlock = sharedValidateStartupBlock;

// -- Lifecycle validation --

function validateLifecycle(raw: unknown, prefix: string): { errors: string[]; advisories: string[] } {
  if (raw === undefined || raw === null) return { errors: [], advisories: [] };
  if (typeof raw !== "object") return { errors: [`${prefix}: must be an object`], advisories: [] };
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const advisories: string[] = [];
  if (obj["execution_mode"] !== undefined) {
    if (obj["execution_mode"] === "wake_on_demand") {
      errors.push(`${prefix}.execution_mode: "wake_on_demand" is not supported in v1; use "interactive_resident"`);
    } else if (!VALID_EXECUTION_MODES.has(obj["execution_mode"] as string)) {
      errors.push(`${prefix}.execution_mode: must be "interactive_resident" (got "${obj["execution_mode"]}")`);
    }
  }
  if (obj["compaction_strategy"] !== undefined) {
    const strategyValue = obj["compaction_strategy"] as string;
    if (strategyValue === "custom_prompt") {
      // OPR.0.5.6.20 A1: this rejection is byte-preserved from the reserved era.
      errors.push(`${prefix}.compaction_strategy: "custom_prompt" is not supported in v1; use "harness_native" or "pod_continuity"`);
    } else if (DEPRECATED_COMPACTION_ALIASES[strategyValue] !== undefined) {
      advisories.push(`${prefix}.compaction_strategy: "${strategyValue}" is deprecated and now normalizes to "${DEPRECATED_COMPACTION_ALIASES[strategyValue]}" — update to the current vocabulary (${[...VALID_COMPACTION_STRATEGIES].join(", ")})`);
    } else if (!VALID_COMPACTION_STRATEGIES.has(strategyValue)) {
      errors.push(`${prefix}.compaction_strategy: must be one of ${[...VALID_COMPACTION_STRATEGIES].join(", ")} (got "${strategyValue}")`);
    }
  }
  if (
    obj["mechanic"] !== undefined &&
    canonicalContinuityMechanic(obj["mechanic"]) === null
  ) {
    errors.push(`${prefix}.mechanic: must be a canonical seat@rig session address`);
  }
  if (obj["restore_policy"] !== undefined && !VALID_RESTORE_POLICIES.has(obj["restore_policy"] as string)) {
    errors.push(`${prefix}.restore_policy: must be one of ${[...VALID_RESTORE_POLICIES].join(", ")} (got "${obj["restore_policy"]}")`);
  }
  if (obj["keep_alive"] !== undefined && typeof obj["keep_alive"] !== "boolean") {
    errors.push(`${prefix}.keep_alive: must be true or false (got ${JSON.stringify(obj["keep_alive"])})`);
  }
  return { errors, advisories };
}

// -- Resource validation --

function validateResourcePaths(resources: Array<{ id: string; path: string }>, category: string): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < resources.length; i++) {
    const r = resources[i]!;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      errors.push(`resources.${category}[${i}]: must be an object`);
      continue;
    }
    if (!r.id || typeof r.id !== "string") {
      errors.push(`resources.${category}[${i}].id: must be a non-empty string`);
    } else if (ids.has(r.id)) {
      errors.push(`resources.${category}: duplicate id "${r.id}"`);
    } else {
      ids.add(r.id);
    }
    const pathErr = validateSafePath(r.path, `resources.${category}[${i}].path`);
    if (pathErr) errors.push(pathErr);
  }
  return errors;
}

// -- Public API --

/**
 * Parse raw YAML text into an untyped object.
 * @param yamlText - raw YAML content of agent.yaml
 * @returns parsed object
 */
export function parseAgentSpec(yamlText: string): Record<string, unknown> {
  return parseYaml(yamlText) as Record<string, unknown>;
}

/**
 * Validate a parsed AgentSpec object. Collects all errors.
 * @param raw - parsed YAML object
 * @returns validation result with all errors
 */
export function validateAgentSpec(raw: unknown): ValidationResult {
  const errors: string[] = [];
  // OPR.0.5.6.20 — non-blocking deprecation advisories ride the shipped fail-open channel.
  const advisories: string[] = [];

  if (!raw || typeof raw !== "object") {
    return { valid: false, errors: ["agent spec must be an object"] };
  }

  const obj = raw as Record<string, unknown>;
  const hasImports = Array.isArray(obj["imports"]) && obj["imports"].length > 0;

  // Required fields
  if (!obj["name"] || typeof obj["name"] !== "string") errors.push("name: required non-empty string");
  if (!obj["version"] || typeof obj["version"] !== "string") errors.push("version: required non-empty string");

  // Imports
  if (obj["imports"] !== undefined) {
    if (!Array.isArray(obj["imports"])) {
      errors.push("imports: must be an array");
    } else {
      for (let i = 0; i < (obj["imports"] as unknown[]).length; i++) {
        const imp = (obj["imports"] as Record<string, unknown>[])[i]!;
        if (!imp || typeof imp !== "object" || Array.isArray(imp)) {
          errors.push(`imports[${i}]: must be an object`);
          continue;
        }
        const refErr = validateImportRef(imp["ref"] as string, i);
        if (refErr) errors.push(refErr);
        const verErr = validateImportVersion(imp["version"], i);
        if (verErr) errors.push(verErr);
      }
    }
  }

  // #4314: a wrapper spec extends one stock spec: it adds resources and selections, and replaces nothing.
  const wraps = obj["wraps"];
  const isWrapper = wraps !== undefined;
  if (isWrapper) errors.push(...validateWrapper(obj, advisories));

  // Defaults lifecycle + launch preference advisories
  if (obj["defaults"] && typeof obj["defaults"] === "object") {
    const defaults = obj["defaults"] as Record<string, unknown>;
    if (defaults["lifecycle"]) {
      {
        const lifecycleResult = validateLifecycle(defaults["lifecycle"], "defaults.lifecycle");
        errors.push(...lifecycleResult.errors);
        advisories.push(...lifecycleResult.advisories);
      }
    }
    if (defaults["effort"] !== undefined && (typeof defaults["effort"] !== "string" || !(defaults["effort"] as string).trim())) {
      advisories.push(`defaults.effort: non-string value "${defaults["effort"]}" ignored; effort must be a text value`);
    }
    if (defaults["advisor"] !== undefined && (typeof defaults["advisor"] !== "string" || !(defaults["advisor"] as string).trim())) {
      advisories.push("defaults.advisor: ignored; advisor must be a non-blank text value");
    }
  }

  // Startup
  errors.push(...validateStartupBlock(obj["startup"], "startup"));

  // Profiles shape validation
  if (obj["profiles"] !== undefined && (typeof obj["profiles"] !== "object" || Array.isArray(obj["profiles"]) || obj["profiles"] === null)) {
    errors.push("profiles: must be a map (object), not an array or scalar");
  }

  // Profile startup + lifecycle + launch preference advisories
  if (!isWrapper && obj["profiles"] && typeof obj["profiles"] === "object" && !Array.isArray(obj["profiles"])) {
    for (const [profileName, profileRaw] of Object.entries(obj["profiles"] as Record<string, unknown>)) {
      if (profileRaw && typeof profileRaw === "object") {
        const p = profileRaw as Record<string, unknown>;
        errors.push(...validateStartupBlock(p["startup"], `profiles.${profileName}.startup`));
        if (p["lifecycle"]) {
          {
            const lifecycleResult = validateLifecycle(p["lifecycle"], `profiles.${profileName}.lifecycle`);
            errors.push(...lifecycleResult.errors);
            advisories.push(...lifecycleResult.advisories);
          }
        }
        const prefs = p["preferences"];
        if (prefs && typeof prefs === "object") {
          const prefsObj = prefs as Record<string, unknown>;
          if (prefsObj["effort"] !== undefined && (typeof prefsObj["effort"] !== "string" || !(prefsObj["effort"] as string).trim())) {
            advisories.push(`profiles.${profileName}.preferences.effort: non-string value "${prefsObj["effort"]}" ignored; effort must be a text value`);
          }
          if (prefsObj["advisor"] !== undefined && (typeof prefsObj["advisor"] !== "string" || !(prefsObj["advisor"] as string).trim())) {
            advisories.push(`profiles.${profileName}.preferences.advisor: ignored; advisor must be a non-blank text value`);
          }
        }
      }
    }
  }

  // Resources
  // allLocalIds is also used for profile.uses validation below; build it
  // unconditionally (empty maps when resources block absent) so profiles can
  // be validated even on specs with no resources block.
  const allLocalIds: Record<string, Set<string>> = {
    skills: new Set(),
    guidance: new Set(),
    subagents: new Set(),
    plugins: new Set(),
    runtime_resources: new Set(),
  };

  if (obj["resources"] && typeof obj["resources"] === "object") {
    const res = obj["resources"] as Record<string, unknown>;

    // Reject legacy resources.hooks field with explicit migration error.
    // Per redo-guard-2 BLOCKING-CONCERN 2026-05-10: silent-drop in normalize
    // is not adequate backward-compat — operator must get clear error
    // pointing at the migration target so they update their spec.
    if (res["hooks"] !== undefined) {
      errors.push(`resources.hooks: removed in plugin-primitive (Phase 3a). Hooks now ship inside plugins; declare a plugin under resources.plugins[] instead. See plugin-primitive DESIGN.md §3.`);
    }

    for (const category of ["skills", "guidance", "subagents", "plugins", "runtime_resources"]) {
      const items = res[category];
      if (items !== undefined) {
        if (!Array.isArray(items)) {
          errors.push(`resources.${category}: must be an array`);
        } else {
          const entries = items as Array<Record<string, unknown>>;
          // A blank list item (`- `) parses to null; the per-category validators below
          // report it, so the id bookkeeping and runtime checks just skip it.
          const mappingEntries = entries.filter((e) => e && typeof e === "object" && !Array.isArray(e));

          if (category === "plugins") {
            // Plugin entries have a different shape (id + source object) — validate inline
            errors.push(...validatePluginResources(entries));
            allLocalIds[category] = new Set(mappingEntries.map((e) => e["id"] as string).filter(Boolean));
          } else {
            errors.push(...validateResourcePaths(entries as Array<{ id: string; path: string }>, category));
            allLocalIds[category] = new Set(mappingEntries.map((e) => e["id"] as string).filter(Boolean));
          }

          if (category === "skills") {
            entries.forEach((entry, i) => {
              const onRestore = entry && typeof entry === "object" ? entry["on_restore"] : undefined;
              if (onRestore !== undefined && onRestore !== "keep_saved" && onRestore !== "follow_source") {
                advisories.push(`resources.skills[${i}].on_restore: unknown value "${String(onRestore)}"; expected "keep_saved" | "follow_source"; using "keep_saved"`);
              }
            });
          }

          // runtime_resources must have runtime field
          if (category === "runtime_resources") {
            for (let i = 0; i < entries.length; i++) {
              if (!entries[i] || typeof entries[i] !== "object" || Array.isArray(entries[i])) continue;
              if (!entries[i]!["runtime"] || typeof entries[i]!["runtime"] !== "string") {
                errors.push(`resources.runtime_resources[${i}].runtime: required non-empty string`);
              }
              if (!entries[i]!["type"] || typeof entries[i]!["type"] !== "string") {
                errors.push(`resources.runtime_resources[${i}].type: required non-empty string`);
              }
              const onRestore = entries[i]!["on_restore"];
              if (onRestore !== undefined && onRestore !== "keep_saved"
                  && (onRestore !== "follow_source" || entries[i]!["runtime"] !== "claude-code" || !isClaudeJsonFragmentType(entries[i]!["type"]))) {
                advisories.push(`resources.runtime_resources[${i}].on_restore: follow_source is supported for Claude MCP and settings fragments; using "keep_saved"`);
              }
            }
          }
        }
      }
    }
  }

  // Profile uses validation — runs even when no resources block declared so
  // legacy profile.uses.hooks rejection + missing-ref detection cover all
  // spec shapes.
  if (obj["profiles"] && typeof obj["profiles"] === "object" && !Array.isArray(obj["profiles"])) {
    for (const [profileName, profileRaw] of Object.entries(obj["profiles"] as Record<string, unknown>)) {
      if (profileRaw && typeof profileRaw === "object") {
        const p = profileRaw as Record<string, unknown>;
        if (p["uses"] != null && (typeof p["uses"] !== "object" || (Array.isArray(p["uses"]) && p["uses"].length > 0))) {
          advisories.push(`profiles.${profileName}.uses: expected an object; ignored`);
        } else if (p["uses"] && typeof p["uses"] === "object") {
          validateUsesBlock(p["uses"] as Record<string, unknown>, `profiles.${profileName}.uses`, { errors, advisories, hasImports, allLocalIds, requireLocal: true });
        }
      }
    }
  }

  return { valid: errors.length === 0, errors, ...(advisories.length > 0 ? { advisories } : {}) };
}

interface UsesCheck {
  errors: string[];
  advisories: string[];
  hasImports: boolean;
  allLocalIds: Record<string, Set<string>>;
  /** An ordinary spec must find non-skill refs in its own resources or imports; a wrapper's additions resolve at resolve time. */
  requireLocal: boolean;
}

/** One `uses` (or a wrapper's `adds.uses`) block: shape advisories and qualified-ref errors. `label` names it in messages. */
function validateUsesBlock(uses: Record<string, unknown>, label: string, check: UsesCheck): void {
  const { errors, advisories, hasImports, allLocalIds, requireLocal } = check;

  // Reject legacy profile.uses.hooks field with explicit migration error.
  // Per redo-guard-2 BLOCKING-CONCERN 2026-05-10.
  if (uses["hooks"] !== undefined) {
    errors.push(`${label}.hooks: removed in plugin-primitive (Phase 3a). Reference plugins via ${label}.plugins[] instead.`);
  }

  // Any other key selects nothing; say so rather than ignore it silently (a typo such as "skils").
  for (const key of Object.keys(uses)) {
    if (key !== "hooks" && !USES_CATEGORIES.includes(key)) {
      advisories.push(`${label}.${key}: unknown key ignored; known keys are ${USES_CATEGORIES.join(", ")}`);
    }
  }

  for (const category of USES_CATEGORIES) {
    const refs = uses[category];
    if (typeof refs === "string" && refs.trim()) {
      advisories.push(`${label}.${category}: scalar ID accepted; use a list instead`);
      continue;
    }
    if (refs != null && !Array.isArray(refs)) {
      advisories.push(`${label}.${category}: expected an array of resource IDs; ignored`);
      continue;
    }
    if (Array.isArray(refs)) {
      for (const [index, ref] of refs.entries()) {
        if (typeof ref !== "string" || !ref.trim()) {
          advisories.push(`${label}.${category}[${index}]: expected a non-empty resource ID; a member using this profile fails to launch`);
          continue;
        }
        // Qualified refs (namespace:id) are accepted for later resolution
        if (ref.includes(":")) {
          const parts = ref.split(":");
          if (parts.length < 2 || !parts[0] || !parts[1]) {
            errors.push(`${label}.${category}: invalid qualified ref "${ref}" (must be namespace:id)`);
          }
          // Otherwise accepted — import resolution in AS-T03
        } else if (category !== "skills" && requireLocal && !allLocalIds[category]?.has(ref) && !hasImports) {
          // Skills can come from runtime/spec-directory discovery or the managed catalog. Resolve them with that context
          // before launch; the syntax validator cannot decide their absence here.
          errors.push(`${label}.${category}: resource "${ref}" not found in declared resources`);
        }
      }
    }
  }
}

const WRAPPER_PROFILE_KEYS = new Set(["adds"]);

/** #4314: what a wrapper spec may and may not say. Returns the errors; a wrapper's `adds.uses` shape advisories go to `advisories`,
 *  as for an ordinary profile's `uses`. The base's profiles are checked at resolve time. */
function validateWrapper(obj: Record<string, unknown>, advisories: string[]): string[] {
  const errors: string[] = [];
  const wraps = obj["wraps"];
  if (!wraps || typeof wraps !== "object" || Array.isArray(wraps)) return ["wraps: must be an object with a ref"];
  const w = wraps as Record<string, unknown>;
  for (const key of Object.keys(w)) {
    if (key !== "ref" && key !== "version") errors.push(`wraps.${key}: unknown key; a wrapper has one base: ref, and optionally an exact version`);
  }
  const refErr = validateImportRef(w["ref"] as string, 0);
  if (refErr) errors.push(refErr.replace("imports[0].ref", "wraps.ref"));
  const verErr = validateImportVersion(w["version"], 0);
  if (verErr) errors.push(verErr.replace("imports[0].version", "wraps.version"));
  if (obj["defaults"] !== undefined) errors.push("defaults: a wrapper keeps its base's defaults; it does not set its own");
  if (obj["startup"] !== undefined && obj["startup"] !== null) errors.push("startup: a wrapper has no startup layer of its own; the base's startup is kept as it is");
  const profiles = obj["profiles"];
  if (profiles !== undefined && profiles !== null && (typeof profiles !== "object" || Array.isArray(profiles))) {
    errors.push("profiles: must be a map (object), not an array or scalar");
    return errors;
  }
  for (const [name, profileRaw] of Object.entries((profiles ?? {}) as Record<string, unknown>)) {
    if (profileRaw === null) continue;
    if (typeof profileRaw !== "object" || Array.isArray(profileRaw)) { errors.push(`profiles.${name}: must be an object with adds`); continue; }
    const p = profileRaw as Record<string, unknown>;
    for (const key of Object.keys(p)) {
      if (!WRAPPER_PROFILE_KEYS.has(key)) errors.push(`profiles.${name}.${key}: a wrapper only adds to its base's profile (adds.uses); it does not set or replace ${key}`);
    }
    const adds = p["adds"];
    if (adds === undefined || adds === null) continue;
    if (typeof adds !== "object" || Array.isArray(adds)) { errors.push(`profiles.${name}.adds: must be an object with uses`); continue; }
    for (const key of Object.keys(adds as Record<string, unknown>)) {
      if (key !== "uses") errors.push(`profiles.${name}.adds.${key}: only adds.uses is supported`);
    }
    const uses = (adds as Record<string, unknown>)["uses"];
    if (uses === undefined || uses === null) continue;
    if (typeof uses !== "object" || Array.isArray(uses)) { errors.push(`profiles.${name}.adds.uses: must be an object`); continue; }
    validateUsesBlock(uses as Record<string, unknown>, `profiles.${name}.adds.uses`, { errors, advisories, hasImports: true, allLocalIds: {}, requireLocal: false });
  }
  return errors;
}


/**
 * Normalize a validated AgentSpec into the canonical typed shape.
 * Applies defaults for optional fields.
 * @param raw - parsed YAML object (must pass validation first)
 * @returns normalized AgentSpec
 */
export function normalizeAgentSpec(raw: Record<string, unknown>): AgentSpec {
  const imports: ImportSpec[] = Array.isArray(raw["imports"])
    ? (raw["imports"] as Record<string, unknown>[]).map((imp) => ({
        ref: imp["ref"] as string,
        version: imp["version"] as string | undefined,
      }))
    : [];

  const startup = normalizeStartupBlock(raw["startup"]);

  const resources = normalizeResources(raw["resources"]);

  const profiles: Record<string, ProfileSpec> = {};
  if (raw["profiles"] && typeof raw["profiles"] === "object" && !Array.isArray(raw["profiles"])) {
    for (const [name, profileRaw] of Object.entries(raw["profiles"] as Record<string, unknown>)) {
      // A bare `default:` parses to null; treat it as an empty profile, same as `default: {}`.
      profiles[name] = normalizeProfile((profileRaw ?? {}) as Record<string, unknown>);
    }
  }

  const defaults = raw["defaults"] as Record<string, unknown> | undefined;

  const result: AgentSpec = {
    version: raw["version"] as string,
    name: raw["name"] as string,
    summary: raw["summary"] as string | undefined,
    imports,
    startup,
    resources,
    profiles,
  };
  const wraps = raw["wraps"] as Record<string, unknown> | undefined;
  if (wraps && typeof wraps === "object") {
    result.wraps = { ref: wraps["ref"] as string, ...(typeof wraps["version"] === "string" ? { version: wraps["version"] } : {}) };
  }

  if (defaults) {
    // OPR.0.5.6.20: lifecycle always materializes at the DEFAULTS level so the
    // defaults (default-compaction per F-6; resume_if_possible for restore) are
    // visible, not implied by absence. B-3/B-4: ONLY this level materializes —
    // profile blocks preserve absence so a non-specifying level never
    // participates in precedence.
    const lifecycle = normalizeLifecycle((defaults["lifecycle"] as Record<string, unknown>) ?? {});
    result.defaults = {
      runtime: defaults["runtime"] as string | undefined,
      model: defaults["model"] as string | undefined,
      effort: typeof defaults["effort"] === "string" && defaults["effort"].trim()
        ? defaults["effort"].trim()
        : undefined,
      advisor: typeof defaults["advisor"] === "string" && defaults["advisor"].trim()
        ? defaults["advisor"].trim()
        : undefined,
      lifecycle: {
        ...lifecycle,
        compactionStrategy: lifecycle.compactionStrategy ?? "default-compaction",
        restorePolicy: lifecycle.restorePolicy ?? "resume_if_possible",
      },
    };
  }

  return result;
}

// -- Normalization helpers --

const normalizeStartupBlock = sharedNormalizeStartupBlock;

function normalizeLifecycle(raw: Record<string, unknown>): LifecycleDefaults {
  // OPR.0.5.6.20 B-3/B-4: absence is preserved, never materialized — a lifecycle
  // block that omits a field must not acquire a value that later participates in
  // precedence. The defaults-level call site owns materializing the defaults.
  const rawStrategy = raw["compaction_strategy"] as string | undefined;
  return {
    executionMode: (raw["execution_mode"] as LifecycleDefaults["executionMode"]) ?? "interactive_resident",
    compactionStrategy: rawStrategy !== undefined
      ? ((canonicalCompactionStrategy(rawStrategy) ?? "default-compaction") as LifecycleDefaults["compactionStrategy"])
      : undefined,
    mechanic: raw["mechanic"] !== undefined
      ? (canonicalContinuityMechanic(raw["mechanic"]) ?? undefined)
      : undefined,
    restorePolicy: raw["restore_policy"] !== undefined
      ? (raw["restore_policy"] as LifecycleDefaults["restorePolicy"])
      : undefined,
    // #2940: absent stays absent at every level, the defaults one included (off is the resolver's default), so a spec
    // without keep_alive normalizes exactly as before.
    ...(typeof raw["keep_alive"] === "boolean" ? { keepAlive: raw["keep_alive"] } : {}),
  };
}

/** Normalize validated resource declarations, retaining each skill's optional restore policy. */
function normalizeResources(raw: unknown): AgentResources {
  if (!raw || typeof raw !== "object") {
    return { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] };
  }
  const obj = raw as Record<string, unknown>;

  return {
    skills: Array.isArray(obj["skills"])
      ? (obj["skills"] as Record<string, unknown>[]).map((s) => ({ id: s["id"] as string, path: s["path"] as string,
          onRestore: s["on_restore"] === "follow_source" ? "follow_source" : "keep_saved" }))
      : [],
    guidance: Array.isArray(obj["guidance"])
      ? (obj["guidance"] as Record<string, unknown>[]).map((g) => ({
          id: g["id"] as string, path: g["path"] as string,
          target: g["target"] as string, merge: (g["merge"] as GuidanceResource["merge"]) ?? "managed_block",
        }))
      : [],
    subagents: Array.isArray(obj["subagents"])
      ? (obj["subagents"] as Record<string, unknown>[]).map((s) => ({ id: s["id"] as string, path: s["path"] as string }))
      : [],
    plugins: Array.isArray(obj["plugins"])
      ? (obj["plugins"] as Record<string, unknown>[]).map(normalizePluginResource)
      : [],
    runtimeResources: Array.isArray(obj["runtime_resources"])
      ? (obj["runtime_resources"] as Record<string, unknown>[]).map((r) => ({
          id: r["id"] as string, path: r["path"] as string,
          runtime: r["runtime"] as string, type: r["type"] as string,
          ...(r["on_restore"] === "follow_source" && r["runtime"] === "claude-code" && isClaudeJsonFragmentType(r["type"])
            ? { onRestore: "follow_source" as const } : {}),
        }))
      : [],
  };
}

function normalizePluginResource(raw: Record<string, unknown>): PluginResource {
  const sourceRaw = (raw["source"] ?? {}) as Record<string, unknown>;
  const source: PluginSource = {
    kind: "local",
    path: sourceRaw["path"] as string,
  };
  const result: PluginResource = {
    id: raw["id"] as string,
    source,
  };
  const pluginType = raw["plugin_type"] ?? raw["pluginType"];
  if (pluginType === "claude" || pluginType === "codex" || pluginType === "auto") {
    result.pluginType = pluginType;
  }
  return result;
}

function validatePluginResources(entries: Array<Record<string, unknown>>): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`resources.plugins[${i}]: must be an object`);
      continue;
    }
    if (!entry["id"] || typeof entry["id"] !== "string") {
      errors.push(`resources.plugins[${i}].id: must be a non-empty string`);
    } else if (ids.has(entry["id"] as string)) {
      errors.push(`resources.plugins: duplicate id "${entry["id"]}"`);
    } else {
      ids.add(entry["id"] as string);
    }

    const source = entry["source"];
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      errors.push(`resources.plugins[${i}].source: must be an object with kind + source-specific fields`);
      continue;
    }
    const sourceObj = source as Record<string, unknown>;
    const kind = sourceObj["kind"];
    if (kind !== "local") {
      errors.push(`resources.plugins[${i}].source.kind: only "local" is supported in v0 (got "${String(kind)}")`);
      continue;
    }
    // Plugin paths may be absolute (e.g. ~/.openrig/plugins/<id> for vendored
     // plugins, or absolute project paths). Skip the safe-path check used for
     // in-spec resources; plugin sources are explicit operator-managed paths.
    const pluginPath = sourceObj["path"];
    if (!pluginPath || typeof pluginPath !== "string") {
      errors.push(`resources.plugins[${i}].source.path: must be a non-empty string`);
    }

    const pluginType = entry["plugin_type"] ?? entry["pluginType"];
    if (pluginType !== undefined && pluginType !== "claude" && pluginType !== "codex" && pluginType !== "auto") {
      errors.push(`resources.plugins[${i}].plugin_type: must be "claude" | "codex" | "auto" (got "${String(pluginType)}")`);
    }
  }
  return errors;
}

/** The resource categories a profile's `uses` selects from. */
const USES_CATEGORIES = ["skills", "guidance", "subagents", "plugins", "runtime_resources"];

function normalizeUses(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[];
  return typeof value === "string" && value.trim() ? [value] : [];
}

function normalizeProfile(raw: Record<string, unknown>): ProfileSpec {
  const uses = raw["uses"] as Record<string, unknown> | undefined;
  return {
    summary: raw["summary"] as string | undefined,
    preferences: raw["preferences"]
      ? {
          runtime: (raw["preferences"] as Record<string, unknown>)["runtime"] as string | undefined,
          model: (raw["preferences"] as Record<string, unknown>)["model"] as string | undefined,
          effort: typeof (raw["preferences"] as Record<string, unknown>)["effort"] === "string" && ((raw["preferences"] as Record<string, unknown>)["effort"] as string).trim()
            ? ((raw["preferences"] as Record<string, unknown>)["effort"] as string).trim()
            : undefined,
          advisor: typeof (raw["preferences"] as Record<string, unknown>)["advisor"] === "string" && ((raw["preferences"] as Record<string, unknown>)["advisor"] as string).trim()
            ? ((raw["preferences"] as Record<string, unknown>)["advisor"] as string).trim()
            : undefined,
        }
      : undefined,
    startup: raw["startup"] ? normalizeStartupBlock(raw["startup"]) : undefined,
    lifecycle: raw["lifecycle"] ? normalizeLifecycle(raw["lifecycle"] as Record<string, unknown>) : undefined,
    uses: {
      skills: normalizeUses(uses?.["skills"]),
      guidance: normalizeUses(uses?.["guidance"]),
      subagents: normalizeUses(uses?.["subagents"]),
      plugins: normalizeUses(uses?.["plugins"]),
      runtimeResources: normalizeUses(uses?.["runtime_resources"]),
    },
    activity: normalizeActivityBlock(raw["activity"]),
    ...normalizeAdds(raw["adds"]),
  };
}

/** #4314: a wrapper profile's `adds.uses`, in the same shape as `uses`; absent when the profile adds nothing. */
function normalizeAdds(raw: unknown): { adds?: ProfileSpec["uses"] } {
  const uses = raw && typeof raw === "object" ? (raw as Record<string, unknown>)["uses"] as Record<string, unknown> | undefined : undefined;
  if (!uses || typeof uses !== "object") return {};
  return {
    adds: {
      skills: normalizeUses(uses["skills"]),
      guidance: normalizeUses(uses["guidance"]),
      subagents: normalizeUses(uses["subagents"]),
      plugins: normalizeUses(uses["plugins"]),
      runtimeResources: normalizeUses(uses["runtime_resources"]),
    },
  };
}

/**
 * Slice 15 — parse the `profile.activity` block. Returns undefined when
 * the block is absent or the inner `silence_window_seconds` is invalid
 * (non-integer / out of [1, 3600]); the daemon then uses its default
 * (3 seconds). Invalid values are dropped silently here; an explicit
 * validateAgentSpec error path can be added if operators report it as
 * confusing — for v0 dropping is the safer/simpler choice.
 *
 * Accepts both YAML snake_case (`silence_window_seconds`) and the
 * camelCase form the typed surface uses (`silenceWindowSeconds`).
 */
function normalizeActivityBlock(raw: unknown): { silenceWindowSeconds?: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const candidate = obj["silence_window_seconds"] ?? obj["silenceWindowSeconds"];
  if (typeof candidate !== "number") return undefined;
  if (!Number.isFinite(candidate)) return undefined;
  if (!Number.isInteger(candidate)) return undefined;
  if (candidate < 1 || candidate > 3600) return undefined;
  return { silenceWindowSeconds: candidate };
}
