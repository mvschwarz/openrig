// SCOPES VIEW (sealed plan d64d2f5c) — the STORE-DIRECT projection behind the scopes TUI.
//
// THE DATA-PATH RULE (binding): slice cards / proof counts / progress bars derive from
// the SCOPE STORE — README frontmatter LOCKS + the C1 proof drops in proof/ — NEVER from
// PROGRESS.md (the drift machine). PROGRESS.md is a narrative artifact displayed under
// `n`; it is not read here at all. The render never asserts a proven-green the store
// does not enforce: `paired` means exactly "≥1 C1 drop cites this contract item".
import * as path from "node:path";
import YAML from "yaml";
import { findFrontmatterBlock } from "../frontmatter.js";
import { readSliceReadiness, readProofContract, type ScopeReadiness, type ProofPolicyRead } from "../proof/judgments.js";
import { refMatches } from "../proof/evidence-ref.js";
import { createHash } from "node:crypto";
import { NODE_FILE_PRECEDENCE } from "./node-file.js";
import { parseMarkdownSections } from "../markdown-address.js";

export interface ScopeFsDeps {
  /** Optional bounded-memory whole-file SHA-256. Text-only fixture providers may omit it. */
  hashFile?: (path: string) => string | null;
  readBytes?: (path: string) => Uint8Array | null;
  exists: (p: string) => boolean;
  readFile: (p: string) => string | null;
  listDir: (p: string) => string[];
  isDirectory: (p: string) => boolean;
}

export interface C1Drop {
  file: string;
  artifactType: string | null;
  verdict: string | null;
  candidateSha: string | null;
  /** Contract-item refs the drop covers: 1-based indices (as strings) or item text. */
  evidences: string[];
  media: string[];
}

export interface ProofContractItem {
  id: string;
  source: { file: string; line: number };
  index: number; // 1-based
  text: string;
  /** True iff ≥1 C1 drop cites this item — the ONLY meaning of a ✓ (honest render). */
  paired: boolean;
  drops: Array<{ file: string; artifactType: string | null; verdict: string | null; media: string[] }>;
}

export interface ScopeLocks {
  spec: { by: string; at: string } | null;
  delivery: { by: string; at: string } | null;
}

export interface SliceScopeSummary {
  readiness?: ScopeReadiness;
  dirName: string;
  id: string | null;
  displayName: string;
  status: string | null;
  stage: string | null;
  locks: ScopeLocks;
  proof: { paired: number; total: number };
}

export interface SliceScopeDetail extends SliceScopeSummary {
  intent: string;
  miniRequirements: string[];
  proofContract: ProofContractItem[];
  /** Path to PROGRESS.md for the `n` narrative DISPLAY (never a data source). */
  progressPath: string | null;
  specShaShort: string | null;
  prdExists: boolean;
}

export interface MissionScopes {
  mission: string;
  slices: SliceScopeSummary[];
}

function extractFrontmatterRaw(content: string): string | null {
  return findFrontmatterBlock(content, { openingWhitespace: true })?.yaml ?? null;
}

function fmValue(fm: string, key: string): string | null {
  const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m").exec(fm);
  return m ? m[1]!.trim().replace(/^["']|["']$/g, "") : null;
}

/** Parse a YAML block list under `key:` — the C1 `evidences:` / `media:` shape. Read it
 * as YAML first, as the Review composer does: `rig proof add` writes the header with
 * YAML.stringify, which folds a long text ref onto continuation lines. */
function fmList(fm: string, key: string): string[] {
  let doc: unknown;
  try { doc = YAML.parse(fm); } catch { doc = undefined; }
  if (doc && typeof doc === "object" && !Array.isArray(doc)) {
    const value = (doc as Record<string, unknown>)[key];
    return Array.isArray(value) ? value.map((e) => String(e)).filter((e) => e.trim().length > 0) : [];
  }
  const lines = fm.split(/\r?\n/);
  const out: string[] = [];
  let inKey = false;
  for (const line of lines) {
    if (new RegExp(`^${key}\\s*:\\s*$`).test(line)) { inKey = true; continue; }
    if (inKey) {
      const m = /^\s+-\s+(.+)$/.exec(line);
      if (m) { out.push(m[1]!.trim().replace(/^["']|["']$/g, "")); continue; }
      if (/^\S/.test(line)) inKey = false;
    }
  }
  return out;
}

/** Extract a `## <Heading>` section's body (up to the next `## ` or EOF). */
function sectionBody(content: string, heading: string): string {
  const section = parseMarkdownSections(content).find((candidate) => candidate.level === 2 && candidate.title === heading);
  if (!section) return "";
  // The shared parser preserves fenced examples within the section span.
  return section.text.split("\n").slice(1).join("\n").trim();
}

/** Numbered mini-requirement lines (top-level `N.` or `N)` items, as hasAuthoredNumberedItem
 * reads them; continuation lines folded in). */
function miniRequirements(content: string): string[] {
  const body = sectionBody(content, "Mini-requirements");
  const items: string[] = [];
  let current: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const m = /^(\d+)[.)]\s+(.*)$/.exec(line);
    if (m) {
      if (current !== null) items.push(current.trim());
      current = m[2]!;
    } else if (current !== null && /^\s+\S/.test(line)) {
      current += " " + line.trim();
    }
  }
  if (current !== null) items.push(current.trim());
  return items;
}

function parseC1Drop(fileName: string, raw: string): C1Drop | null {
  const fm = extractFrontmatterRaw(raw);
  if (!fm) return null;
  return {
    file: fileName,
    artifactType: fmValue(fm, "artifact_type"),
    verdict: fmValue(fm, "verdict"),
    candidateSha: fmValue(fm, "candidate_sha"),
    evidences: fmList(fm, "evidences"),
    media: fmList(fm, "media"),
  };
}

function readLocks(fm: string): ScopeLocks {
  const specBy = fmValue(fm, "approved-spec-by");
  const specAt = fmValue(fm, "approved-spec-at");
  const delBy = fmValue(fm, "approved-by");
  const delAt = fmValue(fm, "approved-at");
  return {
    spec: specBy && specAt ? { by: specBy, at: specAt } : null,
    delivery: delBy && delAt ? { by: delBy, at: delAt } : null,
  };
}

/** Join drops → contract items by the one evidence-ref rule (evidence-ref.ts): a checkbox item by its 1-based index (the shipped
 *  `--evidences "4,5"` convention) or its exact text; an R by its number, position or text, as `rig proof add` writes it. */
function pairContract(items: ReturnType<typeof readProofContract>, drops: C1Drop[]): ProofContractItem[] {
  // An R item (Studio's R list) carries its Observable, as the judge reads it; a checkbox item doesn't.
  const targets = items.map((item) => {
    const r = item as typeof item & { observable?: string | null; rawText?: string };
    return { text: item.text, ...(r.observable !== undefined ? { rId: item.id, rawText: r.rawText } : {}) };
  });
  return items.map((item, i) => {
    const matching = drops.filter((d) => d.evidences.some((ref) => refMatches(ref, targets, i)));
    const { rawText: _rawText, ...shown } = item as typeof item & { rawText?: string };
    return {
      ...shown,
      paired: matching.length > 0,
      drops: matching.map((d) => ({ file: d.file, artifactType: d.artifactType, verdict: d.verdict, media: d.media })),
    };
  });
}

function specShaFromLockedArtifacts(fs: ScopeFsDeps, sliceDir: string, fm: string): string | null {
  // locked-artifacts is a nested YAML block list; take the `path:` of the first
  // `kind: spec` entry (the plan-lock convention), falling back to the first path of
  // any kind, else the PRD. Entries are delimited by their `- ` item starts so a
  // non-spec kind listed first cannot steal the hash (39a1c477 review nit).
  let candidate: string | null = null;
  let firstPath: string | null = null;
  let entryPath: string | null = null;
  let entryIsSpec = false;
  const closeEntry = () => {
    if (entryPath && !firstPath) firstPath = entryPath;
    if (entryPath && entryIsSpec && !candidate) candidate = entryPath;
    entryPath = null;
    entryIsSpec = false;
  };
  for (const line of fm.split(/\r?\n/)) {
    if (/^\s+-\s/.test(line)) closeEntry();
    const p = /^\s+(?:-\s+)?path:\s*(.+)$/.exec(line);
    if (p) entryPath = p[1]!.trim();
    if (/^\s+(?:-\s+)?kind:\s*spec\s*$/.test(line)) entryIsSpec = true;
  }
  closeEntry();
  if (!candidate) candidate = firstPath;
  if (!candidate) candidate = "SPEC.md";
  const p = path.join(sliceDir, candidate);
  const bytes = fs.exists(p) ? fs.readFile(p) : null;
  if (bytes === null) return null;
  return createHash("sha256").update(bytes).digest("hex").slice(0, 8);
}

export type SliceScopeHeader = Pick<SliceScopeSummary, "dirName" | "id" | "displayName" | "status" | "stage" | "locks">;

/** A slice's own node file, read once: the counts view's row, and where every projection starts. */
export function projectSliceHeader(fs: ScopeFsDeps, sliceDir: string): (SliceScopeHeader & { content: string; fm: string }) | null {
  const readmePath = NODE_FILE_PRECEDENCE
    .map((n) => path.join(sliceDir, n))
    .find((p) => fs.exists(p));
  if (!readmePath) return null;
  const content = fs.readFile(readmePath);
  if (!content) return null;
  const fm = extractFrontmatterRaw(content) ?? "";
  const heading = /^# (.+)$/m.exec(content);
  return {
    content, fm,
    dirName: path.basename(sliceDir),
    id: fmValue(fm, "id"),
    displayName: heading ? heading[1]!.trim() : path.basename(sliceDir),
    status: fmValue(fm, "status"),
    stage: fmValue(fm, "stage"),
    locks: readLocks(fm),
  };
}

/** `root`: a selected catalog project's root. It bounds the readiness (policy search and scope identity) exactly as
 *  `rig proof` does for that project, so the scopes view and proof agree; without it the nearest project.yaml is used. */
export function projectSliceScope(fs: ScopeFsDeps, sliceDir: string, readPolicy?: ProofPolicyRead, root?: string): SliceScopeDetail | null {
  const header = projectSliceHeader(fs, sliceDir);
  if (!header) return null;
  const { content, fm } = header;

  const items = readProofContract(sliceDir, fs);
  const proofDir = path.join(sliceDir, "proof");
  const drops: C1Drop[] = [];
  if (fs.exists(proofDir) && fs.isDirectory(proofDir)) {
    for (const f of fs.listDir(proofDir)) {
      if (!f.toLowerCase().endsWith(".md")) continue;
      const raw = fs.readFile(path.join(proofDir, f));
      if (!raw) continue;
      const drop = parseC1Drop(f, raw);
      if (drop) drops.push(drop);
    }
  }
  const contract = pairContract(items, drops);
  const paired = contract.filter((c) => c.paired).length;

  const progressPath = path.join(sliceDir, "PROGRESS.md");
  return {
    readiness: readSliceReadiness(sliceDir, fs, readPolicy, root),
    dirName: header.dirName,
    id: header.id,
    displayName: header.displayName,
    status: header.status,
    stage: header.stage,
    locks: header.locks,
    proof: { paired, total: items.length },
    intent: sectionBody(content, "Intent"),
    miniRequirements: miniRequirements(content),
    proofContract: contract,
    progressPath: fs.exists(progressPath) ? progressPath : null,
    // LOOK delta D1 (answered at source): the store carries no sha, but it carries the
    // locked artifact PATH — the hash is computed from the CURRENT bytes at projection
    // time (store-DERIVED, live; never a transcribed value). First spec-kind artifact.
    specShaShort: specShaFromLockedArtifacts(fs, sliceDir, fm),
    // Compatibility field name retained for the TUI payload. Current SPEC
    // and readable legacy PRD locks both satisfy the old availability bit.
    prdExists:
      fs.exists(path.join(sliceDir, "SPEC.md")) ||
      fs.exists(path.join(sliceDir, "IMPLEMENTATION-PRD.md")) ||
      fm.includes("SPEC.md") ||
      fm.includes("IMPLEMENTATION-PRD"),
  };
}

export function projectMissionScopes(fs: ScopeFsDeps, missionsRoot: string, mission: string, root?: string): MissionScopes | null {
  const missionDir = path.join(missionsRoot, mission);
  const slicesDir = path.join(missionDir, "slices");
  if (!fs.exists(missionDir)) return null;
  const slices: SliceScopeSummary[] = [];
  if (fs.exists(slicesDir) && fs.isDirectory(slicesDir)) {
    for (const entry of fs.listDir(slicesDir)) {
      const sliceDir = path.join(slicesDir, entry);
      if (!fs.isDirectory(sliceDir)) continue;
      const detail = projectSliceScope(fs, sliceDir, undefined, root);
      if (!detail) continue;
      const { intent: _i, miniRequirements: _m, proofContract: _p, progressPath: _pp, specShaShort: _s, prdExists: _pe, ...summary } = detail;
      slices.push(summary);
    }
  }
  return { mission, slices };
}
