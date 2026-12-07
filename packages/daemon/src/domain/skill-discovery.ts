// V0.3.0 daemon-skill-discovery — filesystem skill scan + structural
// validation. Closes the gap where profile-resolver only saw skills
// declared in `agent.yaml`'s `resources.skills` + imports, not skills
// dropped at user-library or rig-bundled paths.
//
// The validator's question is now "would Claude Code or Codex actually
// load this when it sees the directory?" — i.e., is there a SKILL.md
// with a name + description + body. The daemon's hardcoded shared
// bundle is no longer the gate.
//
// SC-29 EXCEPTION #7 declared in slice ACK §5.

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { access, readFile, readdir, stat as statAsync } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { SkillResource } from "./types.js";

export type SkillRuntime = "claude-code" | "codex" | "pi" | "omp-tui";

export interface SkillDiscoveryPaths {
  runtime: SkillRuntime;
  /** Operator home dir (resolved by the daemon at startup, NOT read
   *  here via os.homedir() so tests can inject a fixture root). */
  homedir: string;
  /** The agent's resolved working directory — rig-bundled skills live
   *  under <cwd>/.claude/skills/ or <cwd>/.agents/skills/. */
  cwd: string;
  /** The rig-spec install dir — bundled domain skills live under
   *  <specInstallDir>/skills/<name>/. Optional: undefined means the
   *  rig was installed in-place and no separate install-dir applies. */
  specInstallDir?: string;
  /** Config-resolved managed catalog root. Defaults to the legacy
   *  <homedir>/.openrig/skills path when omitted for compatibility. */
  skillsRoot?: string;
  /** #875 — each team seat's own skill folder under the OpenRig home (`listSeatSkillRoots`, Claude or Codex). Audited
   *  only (discoverSkillsWithProvenance); they are projection output, never a source. */
  seatSkillRoots?: string[];
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  /** Any other fields the runtime may consume (allowed-tools, model,
   *  etc.) pass through unchecked — they are not load-bearing for
   *  daemon resource validation. */
  [key: string]: unknown;
}

export type ParseResult =
  | { ok: true; frontmatter: SkillFrontmatter; body: string }
  | { ok: false; reason: string };

export interface SkillRejection {
  path: string;
  reason: string;
}

export interface SkillDiscoveryResult {
  skills: SkillResource[];
  rejected: SkillRejection[];
}

export type SourceKind = "rig_bundled" | "spec_install" | "runtime_user" | "shared_user" | "seat_material";

export interface SkillProvenanceEntry {
  id: string;
  path: string;
  sourceRoot: string;
  sourceKind: SourceKind;
  frontmatter: SkillFrontmatter;
  body: string;
  shadowed: boolean;
}

export interface SkillProvenanceResult {
  skills: SkillProvenanceEntry[];
  rejected: SkillRejection[];
}

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/;

/** Parse a SKILL.md document into frontmatter + body, validating the
 *  shape Claude Code and Codex both require: a YAML frontmatter block
 *  delimited by `---` lines, with at minimum `name` + `description`
 *  fields, plus a non-empty body. */
export function parseSkillFrontmatter(content: string): ParseResult {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return { ok: false, reason: "no YAML frontmatter delimited by --- lines" };
  }
  const [, fmText, body] = match;

  let parsed: unknown;
  try {
    // The delimiter's preceding LF is outside the capture; on CRLF files its CR is not.
    parsed = parseYaml(fmText!.replace(/\r$/, ""));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `frontmatter YAML parse error: ${msg}` };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "frontmatter is not a YAML mapping" };
  }
  const fm = parsed as Record<string, unknown>;

  if (typeof fm.name !== "string" || fm.name.trim().length === 0) {
    return { ok: false, reason: "frontmatter missing required `name` field" };
  }
  if (typeof fm.description !== "string" || fm.description.trim().length === 0) {
    return { ok: false, reason: "frontmatter missing required `description` field" };
  }

  if (!body || body.trim().length === 0) {
    return { ok: false, reason: "SKILL.md body is empty (the runtime would have nothing to load)" };
  }

  return {
    ok: true,
    frontmatter: { ...fm, name: fm.name as string, description: fm.description as string } as SkillFrontmatter,
    body,
  };
}

/** Raw scan outcomes shared by the members of one preflight (#1653), keyed by everything a scan reads. Only a caller
 *  that names a scope gets one; every other call scans fresh. Results that depend on a member's selection are never
 *  stored here. */
export type ScanCache = Map<string, { value: unknown } | { error: unknown }>;

// One scope at a time: the preflight's worker serves one preflight, and a new scope replaces the old one.
let scoped: { scope: string; cache: ScanCache } | undefined;

export function scanCacheFor(scope: string | undefined): ScanCache | undefined {
  if (scope === undefined) return undefined;
  if (scoped?.scope !== scope) scoped = { scope, cache: new Map() };
  return scoped.cache;
}

export function releaseScanCache(scope: string): void {
  if (scoped?.scope === scope) scoped = undefined;
}

/** Run `scan` once per key in `cache`, failures included; each caller gets its own copy of the result. */
export function memoizeScan<T>(cache: ScanCache | undefined, key: string, scan: () => T): T {
  if (!cache) return scan();
  let entry = cache.get(key);
  if (!entry) {
    try { entry = { value: scan() }; } catch (error) { entry = { error }; }
    cache.set(key, entry);
  }
  if ("error" in entry) throw entry.error;
  return structuredClone(entry.value) as T;
}

/** Discover skills for a runtime by scanning the canonical filesystem
 *  paths and structurally validating each candidate. Returns the
 *  accepted skills as SkillResource records (id from frontmatter; path
 *  pointing at the skill directory) plus a list of rejections so the
 *  caller can surface clear errors when validation fails. */
export function discoverSkillsForRuntime(paths: SkillDiscoveryPaths, cache?: ScanCache): SkillDiscoveryResult {
  const scanRoots = listScanRoots(paths);
  return memoizeScan(cache, JSON.stringify(["discovery", paths.runtime, scanRoots]), () => scanSkillRoots(scanRoots));
}

function scanSkillRoots(scanRoots: string[]): SkillDiscoveryResult {
  const skills: SkillResource[] = [];
  const rejected: SkillRejection[] = [];
  const seenIds = new Set<string>();

  for (const root of scanRoots) {
    if (!existsSync(root)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      // Permission / IO error — silent skip; this is best-effort.
      continue;
    }

    for (const entry of entries) {
      const skillDir = join(root, entry);
      let stat;
      try { stat = statSync(skillDir); } catch { continue; }
      if (!stat.isDirectory()) continue;

      const skillFile = join(skillDir, "SKILL.md");
      if (!existsSync(skillFile)) {
        // Not a skill — silently skip (a directory without SKILL.md is
        // either unrelated content or a partially-set-up skill the
        // operator hasn't finished).
        continue;
      }

      let content: string;
      try {
        content = readFileSync(skillFile, "utf-8");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        rejected.push({ path: skillDir, reason: `SKILL.md read error: ${msg}` });
        continue;
      }

      const parsed = parseSkillFrontmatter(content);
      if (!parsed.ok) {
        rejected.push({ path: skillDir, reason: parsed.reason });
        continue;
      }

      const id = parsed.frontmatter.name;
      if (seenIds.has(id)) {
        // Earlier root in the precedence list already provided this
        // id; later occurrences are shadowed by the most-specific-wins
        // rule encoded in listScanRoots ordering.
        continue;
      }
      seenIds.add(id);
      skills.push({ id, path: skillDir });
    }
  }

  return { skills, rejected };
}

/** Find only the named skills (#1653). A conforming skill's folder is named after it (Agent Skills: `name` must match
 *  the parent directory), so each id costs one SKILL.md read per scan root, in the full scan's precedence order. Ids
 *  not found this way are left out; the caller runs the full scan for those, which also reports rejections. */
export function findNamedSkillsForRuntime(paths: SkillDiscoveryPaths, ids: Iterable<string>): SkillResource[] {
  const scanRoots = listScanRoots(paths);
  const found: SkillResource[] = [];
  for (const id of new Set(ids)) {
    if (!id || id === "." || id === ".." || id.includes("/") || id.includes("\\")) continue;
    for (const root of scanRoots) {
      const skillDir = join(root, id);
      let content: string;
      try {
        if (!statSync(skillDir).isDirectory()) continue;
        content = readFileSync(join(skillDir, "SKILL.md"), "utf-8");
      } catch { continue; }
      const parsed = parseSkillFrontmatter(content);
      if (!parsed.ok || parsed.frontmatter.name !== id) continue;
      found.push({ id, path: skillDir });
      break;
    }
  }
  return found;
}

/** Build the precedence-ordered list of scan roots for a runtime.
 *  Earlier entries win on collision (most-specific-wins): rig-bundled
 *  at cwd > spec-install-dir > user libraries. Within user libraries,
 *  the runtime-specific dir is preferred over the shared
 *  ~/.openrig/skills/ pool so an operator who explicitly installed a
 *  Claude-only or Codex-only version takes precedence over the
 *  cross-runtime one. */
function listScanRoots(paths: SkillDiscoveryPaths): string[] {
  const { runtime, homedir, cwd, specInstallDir } = paths;
  // Managed Pi and OMP use seat-specific agent dirs. Only discover the portable
  // bundle pool here; never borrow a sibling runtime's project/user skills.
  if (runtime === "pi" || runtime === "omp-tui") return specInstallDir ? [join(specInstallDir, "skills")] : [];
  const runtimeDir = runtime === "claude-code" ? ".claude" : ".agents";
  const roots: string[] = [];

  // 1. Rig-bundled at cwd (most-specific; ships with the rig source).
  roots.push(join(cwd, runtimeDir, "skills"));

  // 2. Spec-install-dir bundled (bundled-with-rig but installed at a
  // separate path; e.g., from `rig up <bundle>` extraction).
  if (specInstallDir) roots.push(join(specInstallDir, "skills"));

  // 3. Runtime-specific user library (Claude-only or Codex-only
  // operator install).
  roots.push(join(homedir, runtimeDir, "skills"));

  // 4. Shared user-spec library (cross-runtime operator install via
  // `rig specs add`).
  roots.push(paths.skillsRoot ?? join(homedir, ".openrig", "skills"));

  return roots;
}

function rootToSourceKind(root: string, paths: SkillDiscoveryPaths): SourceKind {
  if (paths.runtime === "pi" || paths.runtime === "omp-tui") return "spec_install";
  const runtimeDir = paths.runtime === "claude-code" ? ".claude" : ".agents";
  const rigBundled = join(paths.cwd, runtimeDir, "skills");
  if (root === rigBundled) return "rig_bundled";
  if (paths.specInstallDir && root === join(paths.specInstallDir, "skills")) return "spec_install";
  const runtimeUser = join(paths.homedir, runtimeDir, "skills");
  if (root === runtimeUser) return "runtime_user";
  return "shared_user";
}

/** Every skill in every scan root, with where it came from and whether a more specific root shadows it: the skill
 *  audit's input. It reads every SKILL.md, so it reads asynchronously and the daemon keeps answering meanwhile. */
export async function discoverSkillsWithProvenance(paths: SkillDiscoveryPaths): Promise<SkillProvenanceResult> {
  const scanRoots = [
    ...listScanRoots(paths).map((root) => ({ root, sourceKind: rootToSourceKind(root, paths), seat: false })),
    ...(paths.seatSkillRoots ?? []).map((root) => ({ root, sourceKind: "seat_material" as const, seat: true })),
  ];
  const skills: SkillProvenanceEntry[] = [];
  const rejected: SkillRejection[] = [];
  const sharedSeenIds = new Set<string>();

  for (const { root, sourceKind, seat } of scanRoots) {
    // Each seat directory is a separate Claude session's loadout: its skills shadow nothing
    // and are shadowed by nothing, so a stale copy in one seat is still audited.
    const seenIds = seat ? new Set<string>() : sharedSeenIds;
    let entries: string[];
    try { entries = await readdir(root); } catch { continue; }

    for (const entry of entries) {
      const skillDir = join(root, entry);
      let stat;
      try { stat = await statAsync(skillDir); } catch { continue; }
      if (!stat.isDirectory()) continue;

      const skillFile = join(skillDir, "SKILL.md");
      try { await access(skillFile); } catch { continue; }

      let content: string;
      try { content = await readFile(skillFile, "utf-8"); } catch (err) {
        rejected.push({ path: skillDir, reason: `SKILL.md read error: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }

      const parsed = parseSkillFrontmatter(content);
      if (!parsed.ok) {
        rejected.push({ path: skillDir, reason: parsed.reason });
        continue;
      }

      const id = parsed.frontmatter.name;
      skills.push({
        id,
        path: skillDir,
        sourceRoot: root,
        sourceKind,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        shadowed: seenIds.has(id),
      });
      seenIds.add(id);
    }
  }

  return { skills, rejected };
}
