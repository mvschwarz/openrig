#!/usr/bin/env node
// Generate this script with npm run build:script-entrypoints -w packages/daemon.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type EdgeConfig = { path: string; layout: string };
type SkillOverride = { edges: string[]; category?: string | null };
type SkillEntry = { edges: string[]; category: string | null };

interface LayoutConfig {
  version?: unknown;
  owner?: unknown;
  edges: Record<string, EdgeConfig>;
  forward_overrides: Record<string, SkillOverride>;
}

interface GenerateOptions {
  repoRoot: string;
  membershipPath?: string;
  denylistPath?: string;
  layoutPath?: string;
  outputDir: string;
}

const EDGE_NAMES = ["canonical", "plugin", "spec"];
const CATEGORIES = new Set<unknown>(["core", "pm", "pods", "process", null]);
const REQUIRED_MEMBERSHIP_CATEGORIES = [
  "clean",
  "ship_after_fix",
  "ship_misses_add",
  "sanitize_borderlines_ship",
];

export async function generateControlPlaneJson({
  repoRoot,
  membershipPath,
  denylistPath,
  layoutPath,
  outputDir,
}: GenerateOptions) {
  const policyFile = (name: string, override: string | undefined) => {
    const source = resolve(repoRoot, "scripts", name);
    if (override !== undefined && resolve(override) !== source) {
      throw new Error(`Policy inputs now live in ${source}. Edit that product JSON; external YAML overrides are no longer supported.`);
    }
    return { name, source };
  };
  const membershipFile = policyFile("product-public-skills.generated.json", membershipPath);
  const layoutFile = policyFile("skill-edge-layout.generated.json", layoutPath);
  if (denylistPath !== undefined) {
    throw new Error("The leak guard's term lists come from the local file OPENRIG_LEAK_GUARD_RULES names; --denylist is no longer supported.");
  }
  const membership = readJson(membershipFile.source);
  const layout = readJson(layoutFile.source) as { edges: Record<string, { path: string }> };
  validateMembership(membership, membershipFile.source);
  const digests = buildEdgeDigests({ repoRoot, layout });

  mkdirSync(outputDir, { recursive: true });
  // These two files are authority, despite their historical .generated names.
  // Export exact bytes if requested; an in-place refresh never rewrites them.
  for (const { name, source } of [membershipFile, layoutFile]) {
    const destination = resolve(outputDir, name);
    if (destination !== source) copyFileSync(source, destination);
  }
  writeJson(join(outputDir, "skill-edge-digests.generated.json"), digests);
}

// Historical projection helper. Regeneration preserves the product JSON bytes.
export function publicProjection<T extends { owner?: unknown }>({ owner, ...value }: T) {
  return value;
}

export async function extractSkillEdgeLayout({
  repoRoot,
  config,
  sourcePath = "skill-edge-layout.yaml",
}: { repoRoot: string; config: unknown; sourcePath?: string }) {
  validateLayout(config, sourcePath);
  const skills = new Map<string, SkillEntry>();

  for (const [edge, edgeConfig] of Object.entries(config.edges).sort()) {
    const edgeRoot = join(repoRoot, edgeConfig.path);
    for (const skillFile of walkFiles(edgeRoot).filter((path) =>
      path.endsWith("SKILL.md"),
    )) {
      const rel = relative(edgeRoot, skillFile).replaceAll("\\", "/");
      const parts = rel.split("/");
      const skill =
        edgeConfig.layout === "flat" ? parts[0]! : parts.at(-2)!;
      const category =
        edgeConfig.layout === "flat" ? null : parts.length >= 3 ? parts[0]! : null;
      const current = skills.get(skill) ?? { edges: [], category };
      if (
        category !== null &&
        current.category !== null &&
        current.category !== category
      ) {
        throw new Error(
          `${sourcePath}: ${skill} has conflicting categories ${current.category} and ${category}`,
        );
      }
      current.category ??= category;
      current.edges.push(edge);
      skills.set(skill, current);
    }
  }

  for (const [skill, override] of Object.entries(
    config.forward_overrides ?? {},
  ).sort()) {
    validateOverride(skill, override, config.edges, sourcePath);
    if (override.edges.length === 0) {
      skills.delete(skill);
      continue;
    }
    const edges = new Set(override.edges);
    if (edges.has("spec")) {
      for (const [edge, edgeConfig] of Object.entries(config.edges)) {
        if (edgeConfig.layout === "mirror-of-spec") edges.add(edge);
      }
    }
    skills.set(skill, {
      edges: [...edges].sort(),
      category: override.category ?? null,
    });
  }

  return {
    version: config.version,
    owner: config.owner,
    edges: sortObject(config.edges),
    skills: Object.fromEntries(
      [...skills.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([skill, entry]) => [
          skill,
          {
            edges: [...new Set(entry.edges)].sort(),
            category: entry.category ?? null,
          },
        ]),
    ),
  };
}

// Exported for the disk-truth digest regen (scripts/regen-edge-digests.mjs): digests derive purely
// from the on-disk edge files + the (already-correct) in-repo layout — no external-canon YAMLs. This
// refreshes file-integrity hashes to match folded reality WITHOUT re-deriving membership/denylist/layout.
// Those product JSON files are authoritative. It hashes PRESENT files only; a layout-demanded file missing from disk is
// never given a digest here, so the staleness check stays loud about it (layout=authority, disk=reality).
export function buildEdgeDigests({ repoRoot, layout }: { repoRoot: string; layout: { edges: Record<string, { path: string }> } }) {
  return {
    version: 1,
    edges: Object.fromEntries(
      Object.entries(layout.edges)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([edge, config]) => {
          const root = join(repoRoot, config.path);
          return [
            edge,
            Object.fromEntries(
              walkFiles(root).map((path) => [
                relative(root, path).replaceAll("\\", "/"),
                sha256(readFileSync(path)),
              ]),
            ),
          ];
        }),
    ),
  };
}

function validateMembership(value: unknown, sourcePath: string) {
  if (!isObject(value) || !isObject(value.product_public)) {
    invalid(sourcePath, "product_public must be an object");
  }
  for (const category of REQUIRED_MEMBERSHIP_CATEGORIES) {
    if (!isStringArray(value.product_public[category])) {
      invalid(sourcePath, `product_public.${category} must be an array`);
    }
  }
  if (!isStringArray(value.vendored_ship_with_provenance)) {
    invalid(sourcePath, "vendored_ship_with_provenance must be an array");
  }
  if (!isObject(value.not_public)) {
    invalid(sourcePath, "not_public must be an object");
  }
  for (const [category, skills] of Object.entries(value.not_public)) {
    if (!isStringArray(skills)) {
      invalid(sourcePath, `not_public.${category} must be an array`);
    }
  }
  if (!isStringArray(value.pending_author_public)) {
    invalid(sourcePath, "pending_author_public must be an array");
  }
}

function validateLayout(value: unknown, sourcePath: string): asserts value is LayoutConfig {
  if (!isObject(value) || !isObject(value.edges)) invalid(sourcePath, "edges must be an object");
  const edgeNames = Object.keys(value.edges).sort();
  if (
    edgeNames.length !== EDGE_NAMES.length ||
    edgeNames.some((edge, index) => edge !== EDGE_NAMES[index])
  ) {
    invalid(sourcePath, "edges must contain exactly canonical, plugin, and spec");
  }
  for (const edge of EDGE_NAMES) {
    const config = value.edges[edge];
    if (
      !isObject(config) ||
      typeof config.path !== "string" ||
      typeof config.layout !== "string" ||
      !["categorized", "mirror-of-spec", "flat"].includes(config.layout)
    ) {
      invalid(sourcePath, `${edge} edge path/layout is invalid`);
    }
  }
  if (value.extract_from_committed_trees !== true) {
    invalid(sourcePath, "extract_from_committed_trees must be true");
  }
  if (!isObject(value.forward_overrides)) {
    invalid(sourcePath, "forward_overrides must be an object");
  }
  for (const [skill, override] of Object.entries(value.forward_overrides)) {
    validateOverride(skill, override, value.edges, sourcePath);
  }
}

function validateOverride(skill: string, override: unknown, edges: Record<string, unknown>, sourcePath: string) {
  if (
    !isObject(override) ||
    !isStringArray(override.edges) ||
    override.edges.some(
      (edge) =>
        !Object.hasOwn(edges, edge) || !["plugin", "spec"].includes(edge),
    )
  ) {
    invalid(sourcePath, `${skill} edges are invalid`);
  }
  if (!CATEGORIES.has(override.category ?? null)) {
    invalid(sourcePath, `${skill} category is invalid`);
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : error}`);
  }
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function walkFiles(root: string): string[] {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return [];
  if (stat.isSymbolicLink()) {
    throw new Error(`${root}: symlink entries are not allowed`);
  }
  if (stat.isFile()) return [root];
  if (!stat.isDirectory()) {
    throw new Error(`${root}: unsupported filesystem entry`);
  }
  return readdirSync(root)
    .sort()
    .flatMap((entry) => walkFiles(join(root, entry)));
}

function sha256(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sortObject<T>(value: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function invalid(path: string, reason: string): never {
  throw new Error(`${path}: ${reason}`);
}

function cliOptions(argv: string[]): GenerateOptions {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`Invalid argument near ${key ?? "<end>"}`);
    }
    values[key.slice(2)] = resolve(value);
  }
  const repoRoot = values["repo-root"];
  const outputDir = values.output;
  if (!repoRoot) throw new Error("--repo-root is required");
  if (!outputDir) throw new Error("--output is required");
  return {
    repoRoot,
    membershipPath: values.membership,
    denylistPath: values.denylist,
    layoutPath: values.layout,
    outputDir,
  };
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  try {
    await generateControlPlaneJson(cliOptions(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
