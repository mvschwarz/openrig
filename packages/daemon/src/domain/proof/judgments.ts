import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import YAML from "yaml";
import { parseAddress, resolveAddress } from "../markdown-address.js";
import { extractProofContractSelected, parseLogicalCheckboxes, proofItemIdentity } from "../review/compose.js";
import { requirementsSection } from "../scope/requirement-items.js";
import { validateMissionComposition } from "../lifecycle-manifest.js";
import type { ScopeFsDeps } from "../scope/scope-view-projection.js";
import { resolveNodeFileVia } from "../scope/node-file.js";
import { parseFrontmatter } from "../slices/slice-indexer.js";

/** Addressed Markdown owns judgments. These views are rebuilt, never written upstream. */
export type JudgmentVerdict = "accept" | "reject" | "withdraw";
export interface Evidence { ref: string; sha256: string }
export type SubjectCoverage =
  | { state: "not-recorded"; reason: string }
  | { state: "covered" | "changed"; ref: string; recordedSha256: string; currentSha256: string }
  | { state: "missing"; ref: string; recordedSha256: string; reason: string }
  | { state: "unknown"; ref?: string; recordedSha256?: string; reason: string };
export type ProofSubjectRead = { ref: string; scope: string | null; reason: string } & (
  | { state: "unknown" | "not-recorded"; judgment: null }
  | { state: SubjectCoverage["state"]; judgment: Judgment; readiness: ItemReadiness["state"]; coverage: SubjectCoverage }
);
export interface Judgment {
  version: 1; sequence: number; scope: string; id: string; operationId: string;
  itemId: string; itemRevision: string; policyRevision: string; policySource: string;
  /** The policy's everyJudge when recorded (#3621). Receipts without it stay bound to the whole policy revision. */
  policyEveryJudge?: boolean;
  /** "requirements" when the item is an R of SPEC.md's R list. A checkbox item's receipts carry none, so a checkbox and an R that
   *  share an id ("R1") keep their own histories, and switching between the two shapes never masks the other's judgments. */
  catalog?: "requirements";
  previous: string | null; actor: string; provenance: string; at: string;
  verdict: JudgmentVerdict; reason: string; evidence: Evidence[];
  subject: { kind: "artifact" | "commit" | "patch-equivalent"; ref: string; comparison?: string };
  /** Project-relative file identity captured by the writer, not supplied by the caller.
   * Absent on older receipts, non-file subjects, and files that could not be hashed at recording. */
  subjectHash?: Evidence;
  intent: string;
}
export interface ItemReadiness {
  id: string; text: string; revision: string; index: number; source: { file: string; line: number };
  state: "accepted" | "pending" | "rejected" | "withdrawn" | "unknown";
  reason: string; judgment: Judgment | null;
  /** Advisory file coverage; the judgment's verdict and readiness rules remain as recorded. */
  subjectCoverage: SubjectCoverage;
  /** Each judge the policy names: its own latest receipt on this item, evaluated now. `decides` says whether that receipt
   *  counts toward the item's state: every judge's under `everyJudge`, otherwise only the item's latest receipt. */
  judges: JudgeReadiness[];
}
export interface JudgeReadiness {
  actor: string; state: ItemReadiness["state"]; reason: string; sequence: number | null; decides: boolean;
  subjectCoverage: SubjectCoverage;
}
export interface ScopeReadiness {
  configured: boolean; revision: string; state: "ready" | "not-ready" | "unknown" | "legacy";
  history: Array<{ ref: string; id: string; itemId: string; verdict: JudgmentVerdict; previous: string | null }>;
  items: ItemReadiness[]; issues: string[]; policy: { judges: string[]; everyJudge: boolean; source: string; revision: string } | null;
  /** Input for S04 attention consumers; no timer or delivery is implied. */
  attention: { scope: string; revision: string };
}
export type DependsOnBasis = "slice.yaml" | "frontmatter-advisory" | "frontmatter-unparsed" | "not-recorded";
export interface MissionReadiness {
  revision: string; state: ScopeReadiness["state"]; issues: string[];
  /** `dependsOnBasis` says where `dependsOn` came from (EC-1): `slice.yaml` is its recorded list, `[]` included;
   *  `frontmatter-advisory` means only the SPEC frontmatter lists edges, which readiness treats as advisory build order;
   *  `frontmatter-unparsed` means only the SPEC frontmatter lists them, in a form EC-1 doesn't define (not an inline JSON
   *  array); `not-recorded` means no order is recorded (INDETERMINATE). In the last three, eligibility assumes no recorded
   *  edges. */
  slices: Array<{ scope: string; id: string; readiness: ScopeReadiness; dependsOn: string[]; dependsOnBasis: DependsOnBasis; eligible: boolean | null }>;
  historicalStatus: string | null;
  /** How many composition members are active. `not-ready` with 0 means the mission has no active work (#3614), not work
   *  that isn't ready; `unknown` and `legacy` keep their own readings. */
  activeSlices: number;
}
export class JudgmentError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Whole-file binary hashes never allocate the file's size (video evidence can exceed Buffer's limit). */
function hashFile(file: string): string | null {
  let fd: number;
  try {
    if (!fs.statSync(file).isFile()) throw new Error("Proof subject/evidence is not a regular file");
    fd = fs.openSync(file, "r");
  }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error("Proof subject/evidence is not a regular file");
    const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      digest.update(buffer.subarray(0, bytes));
    }
    const after = fs.fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error("File changed while hashing; inspect it again");
    return digest.digest("hex");
  } finally { fs.closeSync(fd); }
}
export const proofFs: ScopeFsDeps = {
  exists: fs.existsSync,
  readFile: p => { try { return fs.readFileSync(p, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } },
  readBytes: p => { try { return fs.readFileSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } },
  hashFile,
  listDir: p => fs.readdirSync(p),
  isDirectory: p => fs.statSync(p).isDirectory(),
};
type Mapping = Record<string, unknown>;
function mapping(value: unknown, source: string): Mapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new JudgmentError("invalid_record", `${source}: expected a mapping`);
  return value as Mapping;
}
function manifest(io: ScopeFsDeps, file: string): Mapping | null {
  const text = io.readFile(file);
  return text === null ? null : mapping(YAML.parse(text), file);
}
function workspaceOf(dir: string, io: ScopeFsDeps, required = true): string {
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    if (io.exists(path.join(p, "project.yaml"))) return p;
    if (path.dirname(p) === p) {
      if (!required) return path.resolve(dir);
      throw new JudgmentError("project_missing", "Locate project.yaml before recording a judgment");
    }
  }
}
/** The owning authored project, shared by readiness and lifecycle compilation.
 * Mission storage need not be the default one-level `missions` directory. */
export function resolveProjectRoot(dir: string): string {
  return workspaceOf(dir, proofFs);
}
function policyOf(dir: string, io: ScopeFsDeps, readManifest = manifest, rootOverride?: string): ScopeReadiness["policy"] {
  // A selected catalog project bounds the search at its own root: an ancestor's project.yaml is another project.
  const root = rootOverride ?? workspaceOf(dir, io, false);
  for (let p = path.resolve(dir); ; p = path.dirname(p)) {
    for (const name of ["slice.yaml", "mission.yaml", "project.yaml"]) {
      const file = path.join(p, name), doc = readManifest(io, file);
      if (doc && Object.hasOwn(doc, "proofPolicy")) {
        const policy = mapping(doc.proofPolicy, `${file}: proofPolicy`);
        if (Object.keys(policy).some(k => k !== "judges" && k !== "everyJudge")) throw new JudgmentError("policy_invalid", `${file}: proofPolicy supports judges and everyJudge only`);
        if (!Array.isArray(policy.judges) || !policy.judges.length || policy.judges.some(x => typeof x !== "string" || !x.trim())) throw new JudgmentError("policy_invalid", `${file}: proofPolicy.judges must name authorized actors`);
        if (policy.everyJudge !== undefined && typeof policy.everyJudge !== "boolean") throw new JudgmentError("policy_invalid", `${file}: proofPolicy.everyJudge must be true or false`);
        const judges = [...new Set(policy.judges as string[])].sort(), everyJudge = policy.everyJudge === true;
        // The default keeps the revision it always had, so judgments recorded before everyJudge existed stay current.
        // Requiring every judge is a different policy: its revision differs, so earlier receipts can't certify it.
        return { judges, everyJudge, source: file, revision: everyJudge ? hash({ judges, everyJudge }) : hash(judges) };
      }
    }
    if (p === root) return null;
  }
}
export type ProofPolicyRead = (dir: string, io: ScopeFsDeps, root?: string) => ScopeReadiness["policy"];
/** The uncached policy reader, with the optional project-root boundary. */
const defaultPolicyRead: ProofPolicyRead = (dir, io, root) => policyOf(dir, io, manifest, root);

/** One synchronous read composition owns this reader, then discards it. Only
 * policy manifest inputs (including absence) are reused, by absolute path and
 * exact I/O provider. Never retain across requests or pass through a mutation.
 * Parsed objects stay private; policyOf returns fresh policy/judges each time.
 * Errors still throw with their original source. This is not an atomic snapshot. */
export function createProofPolicyRead(): ProofPolicyRead {
  const inputs = new WeakMap<ScopeFsDeps, Map<string, Mapping | null>>();
  return (dir, io, root) => policyOf(dir, io, (provider, file) => {
    let files = inputs.get(provider);
    if (!files) { files = new Map(); inputs.set(provider, files); }
    if (!files.has(file)) files.set(file, manifest(provider, file));
    return files.get(file)!;
  }, root);
}
export function readProofContract(dir: string, io: ScopeFsDeps) {
  const files = { prd: "IMPLEMENTATION-PRD.md", readme: "README.md", spec: "SPEC.md" };
  const contents = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, io.readFile(path.join(dir, file))]));
  const selected = extractProofContractSelected(contents.prd ?? null, contents.readme ?? null, contents.spec ?? null);
  if (!selected.source || !selected.items.length) {
    // A slice in Studio's plan shape has no checkbox contract: its promises are SPEC.md's R items, judged as <slice>#R1. The same
    // reader as `rig proof add` and the review composer (requirement-items), so all three name the same promises Work shows.
    const spec = contents.spec ?? null;
    if (selected.source || spec === null) return [];
    return (requirementsSection(spec)?.items ?? []).map((r, index) => ({ id: r.id, text: r.promise, rawText: r.text, observable: r.observable, index: index + 1,
      source: { file: files.spec, line: r.line } }));
  }
  const file = files[selected.source], section = resolveAddress(contents[selected.source]!, ["proof-contract"]);
  const logical = parseLogicalCheckboxes(section.text);
  return selected.items.map((item, index) => {
    const line = section.headerLine + (logical.find(row => row.rawText === item.rawText)?.sourceLine ?? 1);
    return { ...proofItemIdentity(item.rawText), index: index + 1, source: { file, line } };
  });
}

function ledger(dir: string, io: ScopeFsDeps): Judgment[] {
  const home = path.join(dir, "proof", "judgments");
  if (!io.exists(home)) return [];
  const names = io.listDir(home).filter(f => !f.startsWith(".")).sort();
  const receipts: Judgment[] = [];
  for (const name of names) {
    const expected = `${String(receipts.length + 1).padStart(8, "0")}.md`;
    if (name !== expected) throw new JudgmentError("journal_conflict", `${home}: expected ${expected}, found ${name}; inspect retained receipts`);
    const raw = io.readFile(path.join(home, name));
    const fm = raw && /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
    if (!fm) throw new JudgmentError("journal_invalid", `${home}/${name}: incomplete judgment`);
    const obj = mapping(YAML.parse(fm[1]!), name), { id, ...payload } = obj;
    if (id !== hash(payload) || obj.version !== 1 || obj.sequence !== receipts.length + 1 || typeof obj.itemId !== "string" || typeof obj.itemRevision !== "string" || typeof obj.policyRevision !== "string" || typeof obj.actor !== "string" || typeof obj.operationId !== "string" || typeof obj.intent !== "string" || !["accept", "reject", "withdraw"].includes(String(obj.verdict)) || !Array.isArray(obj.evidence)) throw new JudgmentError("journal_invalid", `${home}/${name}: malformed or changed judgment; inspect history`);
    const subject = mapping(obj.subject, name);
    if ([obj.scope, obj.itemId, obj.itemRevision, obj.policyRevision, obj.policySource, obj.actor, obj.operationId, obj.intent, obj.reason, obj.provenance, obj.at].some(v => typeof v !== "string" || !v.trim()) || !Number.isFinite(Date.parse(String(obj.at))) || !["artifact", "commit", "patch-equivalent"].includes(String(subject.kind)) || typeof subject.ref !== "string" || !subject.ref.trim() || (subject.comparison !== undefined && typeof subject.comparison !== "string") || obj.evidence.some(e => !e || typeof e !== "object" || typeof e.ref !== "string" || !e.ref || typeof e.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(e.sha256))) throw new JudgmentError("journal_invalid", `${home}/${name}: malformed judgment fields`);
    if (obj.policyEveryJudge !== undefined && typeof obj.policyEveryJudge !== "boolean") throw new JudgmentError("journal_invalid", `${home}/${name}: malformed judgment fields`);
    if (obj.catalog !== undefined && obj.catalog !== "requirements") throw new JudgmentError("journal_invalid", `${home}/${name}: malformed judgment fields`);
    if (obj.subjectHash !== undefined) {
      const digest = mapping(obj.subjectHash, name);
      if (subject.kind !== "artifact" || typeof digest.ref !== "string" || !digest.ref || typeof digest.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(digest.sha256))
        throw new JudgmentError("journal_invalid", `${home}/${name}: malformed subject hash`);
    }
    if (receipts.some(r => r.operationId === obj.operationId)) throw new JudgmentError("journal_conflict", `${home}/${name}: repeated operation identity`);
    const prior = receipts.filter(r => r.itemId === obj.itemId && r.catalog === obj.catalog).at(-1);
    if (obj.previous !== (prior?.id ?? null)) throw new JudgmentError("journal_conflict", `${home}/${name}: conflicting correction lineage`);
    receipts.push(obj as unknown as Judgment);
  }
  return receipts;
}
/** The nearest existing ancestor of an absolute path (the path itself when it exists), or null when none does. The walk
 *  stops at the root, whose dirname is itself, so a missing drive or share root ends it instead of looping. */
export function nearestExistingAncestor(p: string, exists: (p: string) => boolean = fs.existsSync): string | null {
  for (let at = p; ; at = path.dirname(at)) {
    if (exists(at)) return at;
    if (path.dirname(at) === at) return null;
  }
}
function contained(root: string, target: string): string {
  const base = fs.realpathSync(root), requested = path.resolve(root, target);
  // Resolve the nearest existing ancestor so platform aliases and symlink parents
  // are judged at the real boundary, including a not-yet-created receipt leaf.
  const existing = nearestExistingAncestor(requested);
  if (existing === null) throw new JudgmentError("path_escape", `Path escapes ${base}; paths must stay within the selected workspace`);
  const full = path.resolve(fs.realpathSync(existing), path.relative(existing, requested));
  if (full !== base && !full.startsWith(base + path.sep)) throw new JudgmentError("path_escape", `Path escapes ${base}; paths must stay within the selected workspace`);
  return full;
}
function namedEvidenceFile(root: string, dir: string, file: string): string {
  return path.isAbsolute(file) || file.startsWith("missions/") ? path.resolve(root, file) : path.resolve(dir, file);
}
export function evidenceAt(root: string, dir: string, ref: string): Evidence {
  if (!ref || typeof ref !== "string") throw new JudgmentError("evidence_required", "Reference readable evidence under the project workspace");
  const { ref: file, headerPath } = parseAddress(ref);
  const fragment = headerPath.join("/");
  const target = contained(root, namedEvidenceFile(root, dir, file!));
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new JudgmentError("evidence_missing", `Evidence is unavailable: ${ref}`);
  let sha256: string;
  if (headerPath.length) {
    try { sha256 = createHash("sha256").update(resolveAddress(fs.readFileSync(target, "utf8"), headerPath).text).digest("hex"); }
    catch (e) { throw new JudgmentError("evidence_address", (e as Error).message); }
  } else {
    const digest = hashFile(target);
    if (digest === null) throw new JudgmentError("evidence_missing", `Evidence is unavailable: ${ref}`);
    sha256 = digest;
  }
  return { ref: path.relative(fs.realpathSync(root), target).split(path.sep).join("/") + (fragment ? `#${fragment}` : ""), sha256 };
}

function digestAt(io: ScopeFsDeps, file: string, headers: string[] = []): string | null {
  if (!headers.length && io.hashFile) return io.hashFile(file);
  const bytes = io.readBytes ? io.readBytes(file) : io.readFile(file);
  if (bytes === null) return null;
  const addressed = headers.length ? resolveAddress(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"), headers).text : bytes;
  return createHash("sha256").update(addressed).digest("hex");
}

/** Subject paths supplied by a judge are project-relative; capture the whole file even for an addressed subject.
 * Outside-project paths, missing files and I/O failures never prevent recording the verdict. */
function captureSubject(root: string, subject: Judgment["subject"]): Evidence | undefined {
  if (subject.kind !== "artifact") return undefined;
  try {
    const { ref, target } = subjectFile(root, subject.ref), sha256 = proofFs.hashFile!(target);
    return sha256 === null ? undefined : { ref, sha256 };
  } catch { return undefined; }
}

function subjectFile(root: string, ref: string): { ref: string; target: string } {
  const resolvedRoot = path.resolve(root), realRoot = fs.realpathSync(root), file = path.resolve(root, parseAddress(ref).ref);
  // Resolve only the project-root alias; keep internal directory/leaf names for later retargeting checks.
  let prefix = [resolvedRoot, realRoot].find(base => file === base || file.startsWith(base + path.sep));
  if (!prefix) {
    const ancestors: string[] = [];
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      ancestors.push(dir);
      if (dir === path.dirname(dir)) break;
    }
    // The outermost match is the root alias even if an internal link also points back to the root.
    prefix = ancestors.reverse().find(base => fs.realpathSync(base) === realRoot);
  }
  if (!prefix) throw new JudgmentError("path_escape", "Subject is outside the project");
  const named = path.join(realRoot, path.relative(prefix, file));
  if (named !== realRoot && !named.startsWith(realRoot + path.sep)) throw new JudgmentError("path_escape", "Subject is outside the project");
  return { ref: path.relative(realRoot, named).split(path.sep).join("/"), target: contained(realRoot, named) };
}

export function readSubjectCoverage(root: string, judgment: Judgment | null, io: ScopeFsDeps = proofFs,
  observe?: (file: string) => void): SubjectCoverage {
  const recorded = judgment?.subjectHash;
  if (!recorded) return { state: "not-recorded", reason: "No subject file hash was recorded" };
  try {
    const file = path.resolve(root, recorded.ref);
    observe?.(file);
    if (io.readBytes || io.hashFile) contained(root, file);
    const currentSha256 = digestAt(io, file);
    return currentSha256 === null
      ? { state: "missing", ref: recorded.ref, recordedSha256: recorded.sha256, reason: "Subject file is missing" }
      : { state: currentSha256 === recorded.sha256 ? "covered" : "changed", ref: recorded.ref, recordedSha256: recorded.sha256, currentSha256 };
  } catch {
    return { state: "unknown", ref: recorded.ref, recordedSha256: recorded.sha256, reason: "Subject file cannot be read within the project" };
  }
}

/** An R of SPEC.md's R list carries its Observable check (null when it has none); a checkbox item has no such field. */
const catalogOf = (item: object): "requirements" | undefined => "observable" in item ? "requirements" : undefined;

/** The one item a judge's selector names, as `rig proof judge` selects it (packages/cli/src/commands/proof.ts keeps the same rule).
 *  An R is named by its number (r2 is R2, as an evidence ref reads it), else by a position in range, else by the first R with that promise: each form alone, in that order,
 *  as an evidence ref names it. A checkbox item is named by its id, its position or its text, and a selector that names two
 *  different items those ways (a second row whose declared id is "1", say) is "ambiguous": the judge picks the form. */
export function selectProofItem<T extends { id: string; text: string; index: number }>(items: readonly T[], selector: string): T | "ambiguous" | null {
  if (items.length && items.every(i => catalogOf(i))) {
    const position = /^\d+$/.test(selector) ? Number.parseInt(selector, 10) : 0;
    return items.find(i => i.id === selector.toUpperCase()) ?? items.find(i => position > 0 && i.index === position) ?? items.find(i => i.text === selector) ?? null;
  }
  const named = new Set([items.find(i => i.id === selector), items.find(i => String(i.index) === selector), items.find(i => i.text === selector)].filter((i): i is T => !!i));
  return named.size > 1 ? "ambiguous" : [...named][0] ?? null;
}

/** `root` (a selected catalog project's root) bounds the policy search and the scope identity; without it they derive
 *  from the nearest project.yaml, as for the selected workspace. `observe`, when given, is told each evidence path
 *  before its containment check (a watcher's dependency metadata); it changes nothing about the evaluation. */
export function readSliceReadiness(dir: string, io: ScopeFsDeps = proofFs, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string, observe?: (file: string) => void): ScopeReadiness {
  let policy: ScopeReadiness["policy"] = null, receipts: Judgment[] = [], items: ItemReadiness[] = [];
  const issues: string[] = [];
  let policyRead = false;
  try {
    policy = readPolicy(dir, io, root); policyRead = true;
    receipts = ledger(dir, io);
    const scopeRoot = root ?? workspaceOf(dir, io, false), promises = readProofContract(dir, io);
    const scope = path.relative(scopeRoot, dir).split(path.sep).join("/");
    const coverage = new Map<string, SubjectCoverage>();
    const subjectCoverage = (j: Judgment | null): SubjectCoverage => {
      if (!j) return readSubjectCoverage(scopeRoot, null, io, observe);
      if (j.scope !== scope) return { state: "unknown", reason: "Judgment was recorded for a different slice scope",
        ...(j.subjectHash ? { ref: j.subjectHash.ref, recordedSha256: j.subjectHash.sha256 } : {}) };
      if (!coverage.has(j.id)) coverage.set(j.id, readSubjectCoverage(scopeRoot, j, io, observe));
      return coverage.get(j.id)!;
    };
    if (new Set(promises.map(p => p.id)).size !== promises.length) throw new JudgmentError("item_ambiguous", "Repeated item identity; give distinct promises explicit <!-- proof-item: id --> markers");
    items = promises.map(p => {
      // An R binds to its Observable check too, so changing what counts as proof asks for a new judgment. A checkbox item has none, and
      // keeps the revision it always had.
      const observable = (p as { observable?: string | null }).observable;
      const revisionAt = (policyRevision: string | null) => hash(observable === undefined ? [scope, p.id, p.text, policyRevision] : [scope, p.id, p.text, policyRevision, observable]);
      const revision = revisionAt(policy?.revision ?? null);
      // `judgment` stays the item's latest receipt from any judge: corrections chain on it.
      const own = receipts.filter(r => r.itemId === p.id && r.catalog === catalogOf(p));
      const judgment = own.at(-1) ?? null;
      const evaluate = (j: Judgment): [ItemReadiness["state"], string] => {
        // #3621: the item binds to the policy revision it was judged under, so a policy edit that keeps the actor listed and
        // everyJudge as it was (adding a judge, say) leaves it current. Receipts that don't record everyJudge need the
        // whole revision unchanged, as before.
        const policyBound = !!policy && (j.policyRevision === policy.revision || j.policyEveryJudge === policy.everyJudge);
        if (!policy || !policyBound || j.scope !== scope || j.itemRevision !== revisionAt(j.policyRevision)) return ["unknown", "Scope, item or policy changed; record a judgment on the current revision"];
        if (!policy.judges.includes(j.actor)) return ["unknown", "Judgment actor is outside the selected policy"];
        if (j.verdict !== "accept") return [j.verdict === "reject" ? "rejected" : "withdrawn", j.reason];
        const valid = j.evidence.length > 0 && j.evidence.every(e => {
          if (!e || typeof e.ref !== "string" || typeof e.sha256 !== "string") return false;
          try {
            const address = parseAddress(e.ref), file = path.resolve(scopeRoot, address.ref);
            observe?.(file);
            if (io.readBytes || io.hashFile) contained(scopeRoot, file);
            return digestAt(io, file, address.headerPath) === e.sha256;
          } catch { return false; }
        });
        return valid ? ["accepted", j.reason] : ["unknown", "Evidence missing or changed; inspect the retained judgment"];
      };
      const judges: JudgeReadiness[] = (policy?.judges ?? []).map(actor => {
        const latest = own.filter(r => r.actor === actor).at(-1);
        const [state, reason] = latest ? evaluate(latest) : ["pending" as const, "No judgment from this judge"];
        return { actor, state, reason, sequence: latest?.sequence ?? null, decides: !!latest && (policy!.everyJudge || latest.id === judgment?.id), subjectCoverage: subjectCoverage(latest ?? null) };
      });
      let state: ItemReadiness["state"] = "pending", reason = "No current attributed judgment";
      if (policy?.everyJudge) {
        // #2765: each judge the policy names needs its own current acceptance. One judge's accept can't hide another's
        // reject, withdraw, missing judgment or stale evidence: the worst disposition among them is the item's.
        const worst = (["rejected", "unknown", "withdrawn", "pending"] as const).find(s => judges.some(j => j.state === s));
        if (!worst) { state = "accepted"; reason = `Accepted by every judge: ${judges.map(j => j.actor).join(", ")}`; }
        else if (worst === "pending") { state = "pending"; reason = `Waiting on ${judges.filter(j => j.state === "pending").map(j => j.actor).join(", ")}`; }
        else { const by = judges.find(j => j.state === worst)!; state = worst; reason = `${by.actor}: ${by.reason}`; }
      } else if (judgment) [state, reason] = evaluate(judgment);
      // The authored line is for matching evidence refs (the scope view), not part of an item's readiness.
      const { rawText: _rawText, ...shown } = p as typeof p & { rawText?: string };
      return { ...shown, revision, state, reason, judgment, judges, subjectCoverage: subjectCoverage(judgment) };
    });
    if (policy && !items.length) issues.push("No authored proof contract");
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)); }
  const configured = policy !== null || io.exists(path.join(dir, "proof", "judgments")) || (!policyRead && issues.length > 0);
  const state = issues.length ? "unknown" : !configured ? "legacy" : items.some(i => i.state === "unknown") ? "unknown" : items.length && items.every(i => i.state === "accepted") ? "ready" : "not-ready";
  // Keep the exact pre-coverage basis when no subject hash was recorded. Only recorded file coverage adds revision
  // inputs: a non-latest judge's subject can change independently of the item's state and its latest judgment.
  const revision = hash([policy?.revision, items.map(({ judges, subjectCoverage, ...item }) => {
    const recorded = judges.filter(j => j.subjectCoverage.state !== "not-recorded").map(j => [j.actor, j.subjectCoverage]);
    return { ...item, ...(subjectCoverage.state !== "not-recorded" ? { subjectCoverage } : {}),
      ...(recorded.length ? { judgeSubjectCoverage: recorded } : {}) };
  }), issues]);
  const history = receipts.map(r => ({ ref: `${r.scope}/proof/judgments/${String(r.sequence).padStart(8, "0")}.md`, id: r.id, itemId: r.itemId, verdict: r.verdict, previous: r.previous }));
  return { configured, revision, state, history, items, issues, policy, attention: { scope: dir, revision } };
}

export function resolveProofScope(root: string, scope: string): string {
  const dir = contained(root, scope);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new JudgmentError("scope_missing", "Select an existing mission or slice directory", 404);
  return dir;
}

/** One selected slice only. Use its current item judgments, never an older superseded receipt or another ledger.
 * Coverage describes bytes; the retained verdict and item's readiness remain separate facts. */
export function readProofSubject(scopeDir: string, ref: string): ProofSubjectRead {
  let dir = scopeDir;
  const unknown = (reason: string): ProofSubjectRead => ({ ref, scope: dir, state: "unknown", reason, judgment: null });
  try {
    // Keep the written scope's project boundary before resolving a link to its actual owning project.
    const selectedRoot = resolveProjectRoot(dir);
    dir = resolveProofScope(selectedRoot, dir);
    const root = resolveProjectRoot(dir);
    if (path.basename(path.dirname(dir)) !== "slices" && manifest(proofFs, path.join(dir, "slice.yaml"))?.kind !== "slice")
      return unknown("Proof subject scope must be a slice directory");
    // existsSync alone hides EACCES as absence. Prove the selected directory/ledger can be enumerated first.
    fs.readdirSync(dir);
    try { fs.readdirSync(contained(root, path.join(dir, "proof", "judgments"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const subject = subjectFile(root, ref), readiness = readSliceReadiness(dir, proofFs, defaultPolicyRead, root);
    if (readiness.issues.length || readiness.state === "legacy" || readiness.items.length === 0)
      return unknown(readiness.issues.join("; ") || "No readable slice proof contract");
    const matched = readiness.items.filter(item => {
      const j = item.judgment;
      if (!j || j.subject.kind !== "artifact") return false;
      try { return (j.subjectHash?.ref ?? subjectFile(root, j.subject.ref).ref) === subject.ref; }
      catch { return false; }
    }).sort((a, b) => b.judgment!.sequence - a.judgment!.sequence)[0];
    if (!matched?.judgment || matched.subjectCoverage.state === "not-recorded") {
      if (!fs.statSync(subject.target).isFile()) return unknown("Subject ref is not a file");
      const fd = fs.openSync(subject.target, "r");
      fs.closeSync(fd);
    }
    if (matched?.judgment) {
      return { ref, scope: dir, state: matched.subjectCoverage.state, judgment: matched.judgment,
        readiness: matched.state, coverage: matched.subjectCoverage, reason: matched.reason };
    }
    return { ref, scope: dir, state: "not-recorded", reason: "No current item judgment names this subject file", judgment: null };
  } catch { return unknown("Subject ref or selected slice judgments cannot be read"); }
}

export interface JudgeInput {
  scope: string; item: string; verdict: JudgmentVerdict; evidence?: string[];
  subject?: Judgment["subject"]; expectedEvidence?: Evidence[]; reason: string; expectedRevision: string;
  expectedPrevious: string | null; operationId?: string; replace?: boolean;
}
/**
 * Records a verifiable proof judgment for a slice item into the judgments ledger.
 *
 * @param missionsRoot - Workspace root path for resolving scopes.
 * @param input - Judgment details including scope, item, verdict, and evidence.
 * @param actor - Identifier of the judging actor authorized under the proof policy.
 * @param provenance - Attestation provenance string recorded in the ledger.
 * @returns Recorded judgment receipt, current slice readiness, and replay status.
 */
/** `projectRoot` (the selected catalog project's root) is the boundary for evidence containment, the policy search and
 *  the recorded scope identity. Without it the nearest project.yaml is used, which for a catalog project without its own
 *  manifest would be an ANCESTOR, i.e. another project (CWE-22). */
export function recordJudgment(missionsRoot: string, input: JudgeInput, actor: string, provenance: string, projectRoot?: string): { judgment: Judgment; readiness: ScopeReadiness; replayed: boolean } {
  const dir = resolveProofScope(missionsRoot, input.scope), root = projectRoot ? contained(projectRoot, dir) && path.resolve(projectRoot) : workspaceOf(dir, proofFs);
  if (path.basename(path.dirname(dir)) !== "slices") throw new JudgmentError("slice_required", "Item judgments belong to a slice; higher outcome judgments remain workflow decisions");
  if (!fs.statSync(dir).isDirectory()) throw new JudgmentError("scope_missing", "Select a slice directory");
  const current = readSliceReadiness(dir, proofFs, defaultPolicyRead, projectRoot);
  if (!current.policy) throw new JudgmentError("policy_required", "Author proofPolicy.judges at the slice, mission or project before judging");
  if (!current.policy.judges.includes(actor)) throw new JudgmentError("actor_not_authorized", `${actor} is not a judge under ${current.policy.source}`, 403);
  if (current.issues.length) throw new JudgmentError("readiness_unavailable", current.issues.join("; "), 409);
  const item = selectProofItem(current.items, input.item);
  if (item === "ambiguous") throw new JudgmentError("item_ambiguous", `'${input.item}' names more than one item (one's id, another's position or text); select it another way from rig proof show`, 409);
  if (!item) throw new JudgmentError("item_missing", "Select one current item from rig proof show");
  if (!["accept", "reject", "withdraw"].includes(input.verdict) || !input.reason?.trim()) throw new JudgmentError("judgment_invalid", "Provide accept, reject or withdraw and the reason for that judgment");
  const evidence = input.evidence?.map(ref => evidenceAt(root, dir, ref)) ?? (input.verdict !== "accept" ? item.judgment?.evidence ?? [] : []);
  if (input.verdict === "accept" && !evidence.length) throw new JudgmentError("evidence_required", "Acceptance requires readable evidence; capture alone and queue done are not acceptance");
  let subject = input.subject ?? item.judgment?.subject ?? { kind: "artifact", ref: evidence[0]?.ref ?? item.id };
  if (!["artifact", "commit", "patch-equivalent"].includes(subject.kind) || !subject.ref?.trim()) throw new JudgmentError("subject_invalid", "Name an artifact, commit or patch-equivalent subject");
  if (subject.kind === "patch-equivalent" && input.verdict === "accept") {
    if (!subject.comparison) throw new JudgmentError("comparison_required", "Patch equivalence requires --comparison pointing to the actual comparison/adoption receipt, in addition to outcome evidence");
    const comparison = evidenceAt(root, dir, subject.comparison);
    if (!evidence.some(e => e.ref !== comparison.ref)) throw new JudgmentError("comparison_required", "Reference distinct outcome evidence and a comparison/adoption receipt");
    if (!evidence.some(e => e.ref === comparison.ref)) evidence.push(comparison);
    subject = { ...subject, comparison: comparison.ref };
  }
  if (input.expectedEvidence && hash(input.expectedEvidence) !== hash(evidence)) throw new JudgmentError("evidence_conflict", "Evidence changed since preparation; inspect current bytes before judging", 409);
  const receipts = ledger(dir, proofFs);
  const intent = hash([item.id, input.expectedRevision, actor, input.verdict, input.reason, evidence, subject]);
  const operationId = input.operationId ?? hash([intent, input.replace ? input.expectedPrevious : null]);
  const priorOperation = receipts.find(r => r.operationId === operationId);
  if (priorOperation) {
    if (priorOperation.intent !== intent) throw new JudgmentError("operation_conflict", "Operation identity already records different contents", 409);
    return { judgment: priorOperation, readiness: readSliceReadiness(dir, proofFs, defaultPolicyRead, projectRoot), replayed: true };
  }
  const catalog = catalogOf(item), latest = receipts.filter(r => r.itemId === item.id && r.catalog === catalog).at(-1);
  if (input.expectedRevision !== item.revision || input.expectedPrevious !== (latest?.id ?? null)) throw new JudgmentError("revision_conflict", "Item or correction changed; inspect rig proof show and judge the current evidence", 409);
  // Keep the inferred/inherited hash's named path; receipt refs and retry intent stay canonical.
  const skipSubjectHash = subject.ref.split("#", 1)[0]!.split(/[\\/]/).includes("..")
    || (!input.subject && item.judgment !== null && !item.judgment.subjectHash);
  const subjectHash = skipSubjectHash ? undefined : captureSubject(root, !input.subject && item.judgment?.subjectHash
    ? { ...subject, ref: item.judgment.subjectHash.ref }
    : !input.subject && !item.judgment && input.evidence?.length
      ? { kind: "artifact", ref: namedEvidenceFile(root, dir, parseAddress(input.evidence[0]!).ref) } : subject);
  const payload = { version: 1 as const, scope: path.relative(root, dir).split(path.sep).join("/"), sequence: receipts.length + 1, operationId, itemId: item.id, itemRevision: item.revision, policyRevision: current.policy.revision, policySource: path.relative(root, current.policy.source), policyEveryJudge: current.policy.everyJudge, ...(catalog ? { catalog } : {}), previous: latest?.id ?? null, actor, provenance, at: new Date().toISOString(), verdict: input.verdict, reason: input.reason, evidence, subject, ...(subjectHash ? { subjectHash } : {}), intent };
  const judgment: Judgment = { ...payload, id: hash(payload) };
  const home = contained(root, path.join(dir, "proof", "judgments"));
  fs.mkdirSync(home, { recursive: true });
  const temporary = path.join(home, `.write-${randomUUID()}`), target = path.join(home, `${String(payload.sequence).padStart(8, "0")}.md`);
  // Same-directory temp+fsync follows FileWriteService; link publishes without replacing a receipt.
  // Synchronous in the supported daemon writer. A competing process loses the exclusive publication.
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, `---\n${YAML.stringify(judgment)}---\n\n${input.reason}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.linkSync(temporary, target);
    // Node cannot fsync an opened directory on Windows (EPERM). The receipt's
    // contents are already synced before exclusive publication; Windows does
    // not provide the directory durability guarantee used on POSIX here.
    if (process.platform !== "win32") {
      const directory = fs.openSync(home, "r");
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new JudgmentError("revision_conflict", "Another writer committed first; inspect current readiness", 409);
    throw e;
  } finally { fs.unlinkSync(temporary); }
  return { judgment, readiness: readSliceReadiness(dir, proofFs, defaultPolicyRead, projectRoot), replayed: false };
}

/**
 * Evaluates readiness for a mission by reading its composition and resolving member slices.
 *
 * @param missionDir - Path to the mission directory containing mission.yaml.
 * @param readPolicy - Reader function for determining applicable proof policy.
 * @returns Evaluated mission readiness, including revision, state, slices, and any issues.
 */
export function readMissionReadiness(missionDir: string, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string, io: ScopeFsDeps = proofFs, observe?: (file: string) => void): MissionReadiness {
  const issues: string[] = [], slices: MissionReadiness["slices"] = [];
  // #1280: each member's directory, for reading its declared node identity only when a dependency needs it.
  const dirs = new Map<MissionReadiness["slices"][number], string>();
  let historicalStatus: string | null = null, activeSlices = 0;
  try {
    const doc = manifest(io, path.join(missionDir, "mission.yaml"));
    if (!doc) return { revision: hash("legacy"), state: "legacy", slices, issues, historicalStatus, activeSlices };
    const metadata = doc.metadata != null ? mapping(doc.metadata, "mission metadata") : {};
    historicalStatus = typeof metadata.status === "string" ? metadata.status : null;
    const members = validateMissionComposition(doc, path.join(missionDir, "mission.yaml")).filter(m => m.active);
    activeSlices = members.length;
    for (const member of members) {
      const dir = path.dirname(member.path), data = manifest(io, member.path);
      const execution = data?.execution as { depends_on?: unknown } | undefined;
      const depends = execution?.depends_on ?? [];
      if (!Array.isArray(depends) || depends.some(x => typeof x !== "string")) throw new JudgmentError("dependencies_invalid", `${member.path}: execution.depends_on must be a list`);
      const id = (data?.metadata as { id?: unknown } | undefined)?.id ?? path.basename(dir);
      if (typeof id !== "string" || !id || slices.some(s => s.id === id)) throw new JudgmentError("dependency_identity", `${member.path}: missing or repeated slice identity`);
      const listed = execution?.depends_on != null ? null : frontmatterDependsOn(dir, io);
      const dependsOnBasis: DependsOnBasis = execution?.depends_on != null ? "slice.yaml"
        : listed === "json" ? "frontmatter-advisory" : listed === "other" ? "frontmatter-unparsed" : "not-recorded";
      const slice = { scope: path.basename(dir), id, readiness: readSliceReadiness(dir, io, readPolicy, root, observe), dependsOn: depends as string[], dependsOnBasis, eligible: null };
      slices.push(slice);
      dirs.set(slice, dir);
    }
    // A dependency name resolves as it always has. Only a name that matches no member's identity may resolve by the SPEC id a
    // member declares (read the way the execution view reads it), and only when exactly one active member declares it;
    // anything else stays an unknown dependency.
    const declared = new Map<MissionReadiness["slices"][number], string | null>();
    const resolve = (name: string) => resolveSliceDependency(name, slices, x => x.id, x => {
      if (!declared.has(x)) declared.set(x, declaredNodeId(dirs.get(x)!));
      return declared.get(x)!;
    });
    const memo = new Map<string, boolean | null>();
    const visit = (s: MissionReadiness["slices"][number], visiting = new Set<string>()): boolean | null => {
      if (visiting.has(s.id)) throw new JudgmentError("dependency_cycle", `Cycle involving ${s.scope}`);
      if (memo.has(s.id)) return memo.get(s.id)!;
      const next = new Set(visiting).add(s.id);
      const dependencies = s.dependsOn.map(name => {
        const dep = resolve(name);
        if (!dep) throw new JudgmentError("dependency_missing", `${s.scope}: unknown dependency ${name}`);
        const upstream = visit(dep, next);
        return upstream === null || ["unknown", "legacy"].includes(dep.readiness.state) ? null : upstream && dep.readiness.state === "ready";
      });
      const eligible = ["unknown", "legacy"].includes(s.readiness.state) || dependencies.includes(null) ? null : dependencies.every(Boolean);
      memo.set(s.id, eligible);
      return eligible;
    };
    for (const s of slices) s.eligible = visit(s);
  } catch (e) { issues.push(e instanceof Error ? e.message : String(e)); for (const s of slices) s.eligible = null; }
  const state = issues.length || slices.some(s => ["unknown", "legacy"].includes(s.readiness.state)) ? "unknown" : slices.length && slices.every(s => s.readiness.state === "ready") ? "ready" : "not-ready";
  return { revision: hash([slices, issues, historicalStatus]), state, slices, issues, historicalStatus, activeSlices };
}

/** How a work node's authored file lists `depends_on:`: as EC-1's inline JSON array (`[]` included), in another form (a
 *  non-empty value that isn't a JSON array, or `- item` lines under an empty value), or not at all. Only reports the
 *  form; nothing here reads it as edges. */
function frontmatterDependsOn(dir: string, io: ScopeFsDeps): "json" | "other" | null {
  try {
    const node = resolveNodeFileVia(dir, p => io.readFile(p));
    const raw = node ? parseFrontmatter(node.content)["depends_on"] : undefined;
    if (typeof raw !== "string") return null;
    try { if (Array.isArray(JSON.parse(raw))) return "json"; } catch { /* not JSON */ }
    if (raw.trim() !== "") return "other";
    const frontmatter = node!.content.split(/\n---/)[0] ?? "";
    return /^[ \t]*depends_on:[ \t]*\r?\n[ \t]*-[ \t]*\S/m.test(frontmatter) ? "other" : null;
  } catch {
    return null;
  }
}

/** The `id:` a work node's authored file declares, or null when it declares none or can't be read. */
/** How a dependency name finds a sibling slice, for proof readiness and the lifecycle compiler alike: the member whose
 *  own identity it is, else the one member whose node file declares it as its SPEC id (`declared`, read only when no
 *  identity matches). A name no member has, or two members declare, resolves to nothing. */
export function resolveSliceDependency<T>(name: string, members: readonly T[], identity: (member: T) => string,
  declared: (member: T) => string | null): T | undefined {
  const exact = members.find(member => identity(member) === name);
  if (exact) return exact;
  const declaring = members.filter(member => declared(member) === name);
  return declaring.length === 1 ? declaring[0] : undefined;
}

/** The SPEC id a work node declares in its node file's frontmatter, read the way the execution view reads it. */
export function declaredNodeId(dir: string): string | null {
  try {
    const node = resolveNodeFileVia(dir, p => proofFs.readFile(p));
    const id = node ? parseFrontmatter(node.content)["id"] : undefined;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/** `io` lets a caller observe which files the evaluation reads (the proof source watcher derives its subscriptions
 *  from them); it defaults to the ordinary filesystem reader and changes nothing about the evaluation. */
export function readProjectReadiness(missionsRoot: string, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string, io: ScopeFsDeps = proofFs, observe?: (file: string) => void) {
  const missions = fs.readdirSync(missionsRoot).filter(n => fs.statSync(path.join(missionsRoot, n)).isDirectory()).map(name => ({ name, ...readMissionReadiness(contained(missionsRoot, path.join(missionsRoot, name)), readPolicy, root, io, observe) }));
  return projectReadiness(missions);
}

/** The same semantic read, yielding between missions for daemon requests and source-watch refreshes.
 * A single mission (including its evidence) is still synchronous; this is not a hard time bound or atomic snapshot. */
export async function readProjectReadinessAsync(missionsRoot: string, readPolicy: ProofPolicyRead = defaultPolicyRead, root?: string, io: ScopeFsDeps = proofFs, observe?: (file: string) => void) {
  const names = fs.readdirSync(missionsRoot).filter(n => fs.statSync(path.join(missionsRoot, n)).isDirectory());
  const missions: Array<MissionReadiness & { name: string }> = [];
  for (const name of names) {
    await new Promise<void>(resolve => setImmediate(resolve));
    missions.push({ name, ...readMissionReadiness(contained(missionsRoot, path.join(missionsRoot, name)), readPolicy, root, io, observe) });
  }
  return projectReadiness(missions);
}

function projectReadiness(missions: Array<MissionReadiness & { name: string }>) {
  const active = missions.filter(m => ["active", "release-candidate"].includes(m.historicalStatus ?? ""));
  // `activeSlices` derives from `slices`, so the revision hashes each mission without it, as before (#3614).
  const revision = hash(active.map(({ activeSlices, ...mission }) => mission));
  // `not-ready` with `activeMissions: 0` means no mission is active or a release candidate, not work that isn't ready.
  return { revision, state: active.length && active.every(m => m.state === "ready") ? "ready" : active.some(m => m.state === "unknown") ? "unknown" : "not-ready", missions, activeMissions: active.length, basis: "Active mission readiness; distinct outcome judgment and publication remain separate" };
}
