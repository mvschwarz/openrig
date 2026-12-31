// `rig context check`: gaps in what a seat was told, in plain words, each with a repair when one is certain.
//
// It reads the pieces seat-context.ts gives (the same pieces the CLI and Studio show), so a check and the view agree.
// Two kinds of finding:
// - a reference that doesn't resolve: a path, a `rig context get|profile <ref>` a seat is told to run, a skill the text
//   names that the seat doesn't have;
// - a routing eval that fails: a sample task a seat should handle (kept in its ROUTING.yaml) that wouldn't reach the
//   skill it should.
// A finding is a `gap` (it is broken here) or a `note` (worth a look, never a failure): a path from another machine's
// layout is a note. Placeholders (`<pod>`, `{name}`, `...`) are never references; paths inside code fences are examples
// and aren't checked, while `rig` commands in fences are real and are.
//
// A repair is a one-line change to one file, made only when there is exactly one right answer (one file by that name
// in the tree the path points into; one library file by that name). It edits where the text comes from: the seat's own
// guidance text, or the source file of an OpenRig block, never the block itself (a start rewrites blocks from their
// source) and never a file built into OpenRig. Its id is derived from what it changes, so a rerun gives the same id.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { parse as parseYaml } from "yaml";
import { pointersIn, type ContextPiece, type SeatContext } from "./seat-context.js";
import { isShippedOpenRigPath } from "./builtin-startup-files.js";

export type FindingKind = "path" | "context-ref" | "skill" | "routing" | "guidance";

export interface ContextRepair {
  /** Stable: the same change gives the same id on every run. */
  id: string;
  /** The file the repair edits: never one built into OpenRig, and inside a managed block only one a start keeps (a person's edit). */
  file: string;
  /** sha256 of the whole file when the check read it; apply refuses if it changed. */
  baseSha256: string;
  line: number;
  before: string;
  after: string;
  /** A unified diff of the one line, for a person to read. */
  diff: string;
  /** Says what changes, in a person's words. */
  summary: string;
  /** When the seat gets the change (set by the service): "next-start" for its own guidance file, "rig-up" for a block's source. */
  effectAt?: "next-start" | "rig-up";
}

export interface ContextFinding {
  /** Stable for the same gap in the same place. */
  id: string;
  severity: "gap" | "note";
  kind: FindingKind;
  /** Plain words: "dev1-impl is told to read /x/CULTURE.md, which isn't on this machine." */
  message: string;
  /** What a person would decide, when there is no single repair. */
  decide?: string;
  piece: { order: number; title: string; source: string } | null;
  /** The reference as written, and where (file and line) when known. */
  ref: string;
  at?: { file: string; line: number };
  repair?: ContextRepair;
  candidates?: string[];
  /** A context reference that doesn't load because more than one pack has its name: it needs qualifying, nothing is missing. */
  ambiguous?: true;
}

export interface RoutingCase { task: string; expect: string }
export interface RoutingResult {
  task: string;
  expect: string;
  /** The skill the seat would most likely pick, by the words of its descriptions (the deterministic tier). */
  picked: string | null;
  pass: boolean;
  why: string;
}

export interface SeatCheck {
  seat: { rigName: string; logicalId: string; session: string | null };
  checkedAt: string;
  findings: ContextFinding[];
  routing: { file: string | null; cases: RoutingResult[] };
  counts: { gaps: number; notes: number; repairs: number };
}

export interface CheckEnv {
  /** Does a library ref resolve the way `rig context get` resolves it? */
  /** `profile`: the command is `rig context profile`, which composes from a pack's atoms, so a pack without them doesn't resolve. */
  resolveLibrary(ref: string, verb?: "get" | "profile"): { ok: true } | { ok: false; message: string; candidates?: string[]; ambiguous?: true };
  /** The seat's ROUTING.yaml, if it has one: path and text. */
  routingFile?: { path: string; text: string } | null;
  exists?: (p: string) => boolean;
  read?: (p: string) => string | null;
  home?: string;
  /** Folders (OpenRig's own assets) whose files are never edited by a repair. */
  protectedRoots: string[];
  /** Bounded search for files by name under a folder (for one-match repairs). */
  findByName?: (root: string, name: string) => string[] & { complete?: boolean };
  now?: () => Date;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const shortId = (...parts: string[]) => sha(parts.join("\u0000")).slice(0, 16);
const PLACEHOLDER = /[<>{}$…]|\.\.\.|\*/;
// Colon lists are a property of these assignments, never a guess from a filename or a PATH suffix.
const SEARCH_PATH_VARIABLES = new Set([
  "PATH", "CDPATH", "MANPATH", "INFOPATH", "PYTHONPATH", "NODE_PATH", "CLASSPATH",
  "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "LIBRARY_PATH",
  "CPATH", "C_INCLUDE_PATH", "CPLUS_INCLUDE_PATH", "OBJC_INCLUDE_PATH",
]);

function defaultExists(p: string): boolean { try { fs.statSync(p); return true; } catch { return false; } }
function defaultRead(p: string): string | null { try { return fs.readFileSync(p, "utf8"); } catch { return null; } }

/** Files named `name` under `root`, at most 12 folders deep, skipping dependency and VCS folders; bounded. When the bound cut the
 *  search short, the list carries `complete: false`: one file found is then not "the one file by that name". */
// maxDepth 12 (#5439): at 4, every project OpenRig sets up was cut by its own plugin folders (.claude/plugins/shared:openrig-core/
// hooks/scripts is 5 deep), so a one-match repair was never offered. maxEntries is what bounds the cost; depth only stops a runaway tree.
export function findByName(root: string, name: string, { maxDepth = 12, maxEntries = 20000 } = {}): string[] & { complete?: boolean } {
  const out: string[] & { complete?: boolean } = [];
  let seen = 0;
  let cut = false;
  const walk = (dir: string, depth: number) => {
    if (seen > maxEntries) { cut = true; return; }
    let ents: fs.Dirent[] = [];
    // A folder that can't be read wasn't searched either: a twin may be in it (#5439).
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { cut = true; return; }
    for (const e of ents) {
      if (++seen > maxEntries) { cut = true; return; }
      if (e.isSymbolicLink()) continue;
      const p = nodePath.join(dir, e.name);
      // A folder past the depth bound isn't read, so the search is incomplete: a twin may sit below it (#5439).
      if (e.isDirectory()) { if (!/^(node_modules|\.git|dist|\.cache|\.npm)$/.test(e.name)) { if (depth + 1 > maxDepth) cut = true; else walk(p, depth + 1); } }
      else if (e.isFile() && e.name === name) out.push(p);
    }
  };
  walk(root, 0);
  out.sort();
  if (cut) out.complete = false;
  return out;
}

/** The text a check reads, with code fences blanked for paths (lines kept, so line numbers hold). */
export function withoutFences(text: string): string {
  let inFence = false;
  return text.split("\n").map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return ""; }
    return inFence ? "" : line;
  }).join("\n");
}

/** A shared boundary view for reading and repair; blank separators without shifting original offsets. */
function referenceLine(line: string) {
  const assignments: Array<{ start: number; end: number }> = [];
  const text = line.replace(/(^|[\s`])([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s`"';&|]*)/g,
    (assignment: string, _prefix: string, name: string, value: string, offset: number) => {
      if (!SEARCH_PATH_VARIABLES.has(name)) return assignment;
      assignments.push({ start: offset + assignment.length - value.length, end: offset + assignment.length });
      return assignment.replace(/:/g, " ");
    });
  return { text, isSearchPathEntry: (start: number, length: number) =>
    assignments.some(range => start >= range.start && start + length <= range.end) };
}

/** Absolute and home-relative paths written in prose (not URLs, not placeholders), with their line within the text. */
export function pathsIn(text: string): Array<{ path: string; line: number }> {
  const out: Array<{ path: string; line: number }> = [];
  const lines = withoutFences(text).split("\n");
  // `)`, `}` and `$` before the slash: the rest of a shell expression ($(rig config get topology.root)/rigs/..., ${HOME}/x), not a path.
  // `@` before it: a Claude Code import, which the check judges as one (piece.imports).
  // Namespaced skill names have a colon before a letter; a colon after an extension or before a slash/number separates references.
  const re = /(?<![\w:/.~$)}@-])(~\/|\/)(?:(?:[\w.@+-]|(?<!\.[\w@+-]*):(?=[A-Za-z]))+\/?)+(?:#[\w-]+(?:\/[\w-]+)*)?/g;
  // A path the text tells the seat to create (or not to create) isn't one to read. Judged within the path's own sentence, which can
  // run onto the next line ("`~/PAUSE` pauses every agent ... don't create it"), never by a neighbouring sentence: "Make worktrees
  // here." on the next line doesn't make "Read ~/x/PLAN.md." a path to create, and "make sure you read" is a read.
  // An install or launch target (`--target ~/rigs/x`, "installs into", "lands in") is a place something will go, not a file to read.
  const CREATES = /\b(creat\w*|mkdir|touch|generat\w*|ssh-keygen|write (?:it )?to|save (?:it )?to|output to|make (?:a|an|the|your|one|it|its)\b)|--target\b|\binstall\w* (?:in|into|to)\b|\bland\w* in\b/i;
  const END = /[.!?](?=\s|$)/g;
  const sentenceAround = (i: number, from: number, to: number): string => {
    const line = lines[i]!;
    let start = 0;
    for (const e of line.slice(0, from).matchAll(END)) start = e.index! + 1;
    END.lastIndex = 0;
    const rest = line.slice(to);
    const end = rest.search(/[.!?](?=\s|$)/);
    if (end !== -1) return line.slice(start, to + end);
    const next = lines[i + 1] ?? "";
    const nextEnd = next.search(/[.!?](?=\s|$)/);
    return `${line.slice(start)} ${nextEnd === -1 ? next : next.slice(0, nextEnd)}`;
  };
  lines.forEach((line, i) => {
    const references = referenceLine(line).text;
    for (const m of references.matchAll(re)) {
      if (CREATES.test(sentenceAround(i, m.index ?? 0, (m.index ?? 0) + m[0].length))) continue;
      let p = m[0].replace(/[.,;:)]+$/, "").replace(/#.*$/, "");
      const after = line.slice((m.index ?? 0) + m[0].length);
      if (PLACEHOLDER.test(after.slice(0, 1)) || /^[<{]/.test(after)) continue; // ~/work/wt/<name>: the path goes on as a placeholder
      if (p === "/" || p === "~/" || p.length < 3 || !/[A-Za-z]/.test(p)) continue;
      if (/^\/(api|v\d)\//.test(p)) continue; // an HTTP route, not a file
      if (p.split("/").filter(Boolean).length < 2 && !p.startsWith("~/")) continue; // "/compact", "/help": a slash command, not a path
      p = p.replace(/\/$/, "");
      out.push({ path: p, line: i + 1 });
    }
  });
  return out;
}

/** Skill names the text tells the seat to use: `name` next to the word skill, or Skill(name). */
export function skillMentionsIn(text: string): Array<{ name: string; line: number }> {
  const out: Array<{ name: string; line: number }> = [];
  text.split("\n").forEach((line, i) => {
    const re = /`([a-z0-9][\w:.-]{1,80})`\s+skill\b|\bskills?\s+`([a-z0-9][\w:.-]{1,80})`|\bSkill\(\s*([a-z0-9][\w:.-]{1,80})\s*\)/gi;
    for (const m of line.matchAll(re)) {
      const name = m[1] ?? m[2] ?? m[3]!;
      if (PLACEHOLDER.test(name)) continue;
      out.push({ name, line: i + 1 });
    }
  });
  return out;
}

/** Is a missing absolute path evidently another machine's? Judged by the deepest part of it that exists here. */
export function foreignPath(p: string, exists: (p: string) => boolean, home: string): boolean {
  let at = p;
  while (at !== nodePath.dirname(at) && !exists(at)) at = nodePath.dirname(at);
  if (at === p) return false;
  const top = at === "/" ? "/" : at;
  if (top === "/") return true;                             // nothing of it is here: /Users/x on Linux, /opt/x absent
  // Another user's home that this machine doesn't have: the deepest part that's here is a folder of homes (this user's own home's, or the
  // usual /Users and /home, whatever folder this daemon's home is in), and the path isn't under this user's own home.
  const homesRoots = new Set([nodePath.dirname(home), "/Users", "/home"]);
  const own = nodePath.relative(home, p);
  if (homesRoots.has(top) && (own.startsWith("..") || nodePath.isAbsolute(own))) return true;
  return false;                                             // it reaches into this machine's own tree: a real gap
}

function pieceRef(p: ContextPiece) { return { order: p.order, title: p.title, source: p.source.describe }; }

/** Where a piece's text can be repaired: its own file and the line offset of the text in it, or why it can't. */
// Also any recognized install's shipped files, not only the running one's (#5439).
function protectedFileOf(env: CheckEnv, f: string): boolean {
  if (isShippedOpenRigPath(f)) return true;
  return env.protectedRoots.some((r) => { const rel = nodePath.relative(r, f); return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel)); });
}

function editableSource(p: ContextPiece, env: CheckEnv, read: (p: string) => string | null): { file: string; offset: number } | { why: string } {
  const protectedFile = (f: string) => protectedFileOf(env, f);
  if (p.kind === "seat-text" && p.file && p.lines) return { file: p.file, offset: p.lines.start - 1 };
  if (p.kind === "managed-block" && p.file && p.file === p.source.path && !protectedFileOf(env, p.file)) return { file: p.file, offset: 0 };
  // A block a start keeps as it stands: its text in the guidance file is what persists, so that's where the line changes.
  if (p.kind === "managed-block" && p.block?.kept && p.file && p.lines) return { file: p.file, offset: p.lines.start - 1 };
  if ((p.kind === "managed-block" || p.kind === "startup-text") && p.source.path) {
    if (protectedFile(p.source.path)) return { why: "It is built into OpenRig, so it isn't changed here; change the rig's own startup files instead." };
    const text = read(p.source.path);
    if (text === null) return { why: `Its source ${p.source.path} can't be read.` };
    // A block's text is its source's text: lines are found in the source by content (lineInSource).
    return { file: p.source.path, offset: 0 };
  }
  // The user's own CLAUDE.md/AGENTS.md and those in folders above the seat's are read by more than this agent (every session of the
  // user, every agent under that folder): a check of one agent doesn't change them.
  if (p.kind === "guidance-file") return { why: `It's ${p.source.describe.replace(/^This user's/, "the user's").replace(/^([A-Z])/, (c) => c.toLowerCase())}, so more than this agent reads it; a check of one agent doesn't change it. Change it yourself if it should.` };
  return { why: "Its text has no file a repair can change." };
}

function oneLineRepair(file: string, fileText: string, line: number, before: string, after: string, summary: string): ContextRepair | null {
  const lines = fileText.split("\n");
  const current = lines[line - 1];
  if (current === undefined) return null;
  // The written token itself, never a longer one that begins or ends with it (`/a/b` in `/a/bc`).
  // Match pathsIn's colon continuation rule too; numeric line/column suffixes remain outside the token.
  const token = new RegExp(`(?<![\\w./~-])${before.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-]|\\.\\w|(?<!\\.[\\w@+-]*):(?=[A-Za-z]))`);
  const view = referenceLine(current);
  const match = token.exec(view.text);
  if (!match) return null;
  if (after.includes(":") && view.isSearchPathEntry(match.index, before.length)) return null;
  // The boundary view has the same offsets; splice the original so quotes and separators survive.
  const next = current.slice(0, match.index) + after + current.slice(match.index + before.length);
  const diff = `--- a/${nodePath.basename(file)}\n+++ b/${nodePath.basename(file)}\n@@ -${line} +${line} @@\n-${current}\n+${next}\n`;
  return { id: shortId(file, String(line), current, next), file, baseSha256: sha(fileText), line, before: current, after: next, diff, summary };
}

/** In a source file, the line holding `needle` that best matches the piece's line (block text is its source's text). */
function lineInSource(sourceText: string, needle: string, hint: number): number | null {
  const lines = sourceText.split("\n");
  if (lines[hint - 1]?.includes(needle)) return hint;
  const hits = lines.map((l, i) => (l.includes(needle) ? i + 1 : 0)).filter(Boolean);
  return hits.length === 1 ? hits[0]! : null;
}

const STOP = new Set("a an and are as at be by for from how i in is it of on or the this to use used uses using when with you your do does what which that".split(" "));
const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map((w) => w.replace(/(ing|ed|es|s)$/, "")));

/** The deterministic routing tier: the skill whose name and description share the most words with the task. */
export function pickByWords(task: string, skills: Array<{ id: string; description: string }>): { id: string; score: number } | null {
  const t = words(task);
  let best: { id: string; score: number } | null = null;
  for (const s of skills) {
    const d = words(`${s.id.replace(/^[^:]+:/, "").replace(/[-_]/g, " ")} ${s.description}`);
    let score = 0;
    for (const w of t) if (d.has(w)) score++;
    if (score > 0 && (!best || score > best.score)) best = { id: s.id, score };
  }
  return best;
}

export function parseRouting(text: string): RoutingCase[] {
  const doc = parseYaml(text) as { tasks?: Array<{ task?: unknown; expect?: unknown }> } | null;
  return (doc?.tasks ?? []).filter((c) => typeof c?.task === "string" && typeof c?.expect === "string").map((c) => ({ task: c.task as string, expect: c.expect as string }));
}

const skillMatches = (id: string, name: string) => id === name || id.endsWith(`:${name}`) || id.replace(/^[^:]+:/, "") === name;

export function checkSeatContext(ctx: SeatContext, env: CheckEnv): SeatCheck {
  const exists = env.exists ?? defaultExists;
  const read = env.read ?? defaultRead;
  const home = env.home ?? os.homedir();
  const find = env.findByName ?? ((root: string, name: string) => findByName(root, name));
  const who = ctx.seat.session ?? ctx.seat.logicalId;
  const findings: ContextFinding[] = [];
  const seenRefs = new Set<string>();
  const skills = ctx.pieces.filter((p) => p.channel === "skills").map((p) => ({ id: p.title, description: p.text ?? "" }));

  const add = (f: Omit<ContextFinding, "id">) => {
    const key = `${f.kind}\u0000${f.ref}\u0000${f.at?.file ?? ""}\u0000${f.at?.line ?? ""}`;
    if (seenRefs.has(key)) return;
    seenRefs.add(key);
    findings.push({ id: shortId(who, key), ...f });
  };

  // The text each piece is checked as, by every pass (paths, imports, skills, the commands it tells the seat to run). A block a start
  // rewrites is checked as its source has it: that is what the seat's next start writes (the running seat keeps the copy it started
  // with, which the view notes), and its lines are the source's. A block a start keeps (a person's edit, or one whose record can't be
  // read: decideManagedBlock) is checked as it stands in the file, where a repair changes it.
  const checked: ContextPiece[] = [];
  for (const piece of ctx.pieces) {
    if (!piece.text || piece.channel === "skills" || piece.channel === "resources") continue;
    const fromSource = piece.kind === "managed-block" && piece.source.path && !piece.block?.kept ? read(piece.source.path) : null;
    // A kept block's lines start at its BEGIN marker; its text starts on the line after.
    checked.push(fromSource !== null ? { ...piece, text: fromSource, file: piece.source.path, lines: { start: 1, end: fromSource.split("\n").length } }
      : piece.kind === "managed-block" && piece.block?.kept && piece.lines ? { ...piece, lines: { start: piece.lines.start + 1, end: piece.lines.end - 1 } } : piece);
  }

  for (const p of checked) {
    const piece = ctx.pieces.find((q) => q.order === p.order) ?? p;   // as the seat's file has it (its imports' lines are the file's)
    const text = p.text ?? "";
    const src = editableSource(p, env, read);
    const at = (line: number) => (p.file ? { file: p.file, line: (p.lines?.start ?? 1) + line - 1 } : undefined);

    // Paths.
    for (const { path: written, line } of pathsIn(text)) {
      const abs = written.startsWith("~/") ? nodePath.join(home, written.slice(2)) : written;
      if (exists(abs)) continue;
      if (foreignPath(abs, exists, home)) {
        add({ severity: "note", kind: "path", ref: written, at: at(line), piece: pieceRef(p),
          message: `${who} is told about ${written}, which is another machine's path; nothing of it is on this machine.`,
          decide: "Fine if the text says it's another machine's; otherwise point it at the file on this machine." });
        continue;
      }
      // One file by that name in the tree the path reaches into: a certain repair.
      let deepest = abs;
      while (deepest !== nodePath.dirname(deepest) && !exists(deepest)) deepest = nodePath.dirname(deepest);
      const candidates = deepest === "/" || deepest === nodePath.dirname(home) ? [] : find(deepest, nodePath.basename(abs));
      let repair: ContextRepair | undefined;
      let decide: string | undefined;
      const searchedAll = (candidates as { complete?: boolean }).complete !== false;
      if (candidates.length === 1 && searchedAll && "file" in src) {
        const fileText = read(src.file);
        const fixed = written.startsWith("~/") && candidates[0]!.startsWith(home + "/") ? `~/${nodePath.relative(home, candidates[0]!)}` : candidates[0]!;
        const sourceLine = fileText === null ? null : p.kind === "startup-text" ? lineInSource(fileText, written, line) : src.offset + line;
        if (fileText !== null && sourceLine) {
          repair = oneLineRepair(src.file, fileText, sourceLine, written, fixed, `Point it at ${fixed}, the one file named ${nodePath.basename(abs)} there.`) ?? undefined;
        }
      } else if (candidates.length > 1) decide = `There are ${candidates.length} files named ${nodePath.basename(abs)} there; which one it should read is yours to say.`;
      else if (candidates.length === 1 && !searchedAll) decide = `${candidates[0]} may be it, but the search there stopped short (too many files, or a folder it couldn't read), so it can't be sure it's the only one; say if it is.`;
      else if (!("file" in src)) decide = src.why;
      else decide = `No file named ${nodePath.basename(abs)} is near it; say where it went, or remove the line.`;
      add({ severity: "gap", kind: "path", ref: written, at: at(line), piece: pieceRef(p),
        message: `${who} is told to read ${written}, which isn't on this machine.`,
        ...(repair ? { repair } : {}), ...(decide ? { decide } : {}), ...(candidates.length ? { candidates: candidates.slice(0, 10) } : {}) });
    }

    // Skills named in the text.
    for (const { name, line } of skillMentionsIn(text)) {
      if (skills.some((s) => skillMatches(s.id, name))) continue;
      add({ severity: "gap", kind: "skill", ref: name, at: at(line), piece: pieceRef(p),
        message: `${who} is told to use the ${name} skill, which it doesn't have.`,
        decide: `Add ${name} to its skills (rig skill loadout), or change the text to a skill it has.` });
    }

    // Claude Code's @imports that aren't there (seat-context.ts reads the ones that are, as pieces of their own).
    for (const imp of piece.imports ?? []) {
      if (imp.found) continue;
      const foreign = foreignPath(imp.path, exists, home);
      add({ severity: foreign ? "note" : "gap", kind: "path", ref: imp.written, piece: pieceRef(piece), ...(piece.file ? { at: { file: piece.file, line: imp.line } } : {}),
        message: foreign ? `${who} imports ${imp.written}, which is another machine's path; nothing of it is on this machine.`
          : `${who} imports ${imp.written} into what it reads at its start, which isn't there: Claude Code skips a missing import without saying so.`,
        decide: foreign ? "Fine if the text says it's another machine's; otherwise point it at the file on this machine." : "Say where it went, or remove the import." });
    }
  }

  // A guidance file that isn't there, though the launch meant instruction files for it: the seat reads none of them. Its next start
  // writes the file; no line repair can.
  if (ctx.missingGuidance) {
    const g = ctx.missingGuidance;
    add({ severity: "gap", kind: "guidance", ref: g.file, piece: null,
      message: `${who} reads none of the ${g.files.length} instruction file${g.files.length === 1 ? "" : "s"} its start meant for it (${g.files.join(", ")}): ${nodePath.basename(g.file)} isn't there.`,
      decide: `Start it again once its runtime is ready${ctx.seat.session ? ` (rig seat launch ${ctx.seat.session} --fresh --reason "<why>")` : ""}; a start that gets through writes ${nodePath.basename(g.file)}. If it was removed on purpose, say so.` });
  }

  // The commands a seat is told to run for more context, read from the same text as the passes above: after a repair to a block's
  // source, the check reads the source's line, not the copy the seat started with (#5439).
  const commands = new Map<string, { command: string; ref: string | null; tellers: ContextPiece[] }>();
  for (const p of checked) {
    for (const ptr of pointersIn(p.text ?? "")) {
      const hit = commands.get(ptr.command);
      if (hit) { if (!hit.tellers.includes(p)) hit.tellers.push(p); } else commands.set(ptr.command, { ...ptr, tellers: [p] });
    }
  }
  for (const { command, ref, tellers } of commands.values()) {
    if (!ref) continue;
    const r = env.resolveLibrary(ref, /^rig context profile\b/.test(command) ? "profile" : "get");
    if (r.ok) continue;
    const teller = tellers[0]!;
    const text = teller.text ?? "";
    // The line that runs the command, within the teller's checked text (IyK-Z: not an earlier line that only mentions the ref); its file
    // line from the text's first line. A command the text spreads over lines falls back to the first line naming the ref.
    const textLines = text.split("\n");
    const lineInPiece = (textLines.findIndex((l) => l.includes(command)) + 1) || (textLines.findIndex((l) => l.includes(ref)) + 1);
    let repair: ContextRepair | undefined;
    let decide: string | undefined;
    const base = ref.split("#")[0]!;
    const sameName = (r.candidates ?? []).filter((c) => nodePath.basename(c) === nodePath.basename(base));
    if (sameName.length === 1 && lineInPiece) {
      const src = editableSource(teller, env, read);
      if ("file" in src) {
        const fileText = read(src.file);
        const fixed = ref.replace(base, sameName[0]!);
        // IyK-c: only a replacement that loads whole, its #heading included, is offered; else the person says which. Checked even with
        // no #heading: a file the pack lists may still not load.
        const loads = env.resolveLibrary(fixed, /^rig context profile\b/.test(command) ? "profile" : "get").ok;
        if (!loads) decide = `${sameName[0]} is the one file by that name in the pack, but ${fixed} doesn't load. Say which part it should load, or remove the line.`;
        const sourceLine = fileText === null ? null : teller.kind === "startup-text" ? lineInSource(fileText, ref, lineInPiece) : src.offset + lineInPiece;
        if (loads && fileText !== null && sourceLine) repair = oneLineRepair(src.file, fileText, sourceLine, ref, fixed, `Use ${fixed}, the one file by that name in the pack.`) ?? undefined;
      } else decide = src.why;
    }
    if (!repair && !decide) decide = (r.candidates?.length ? `The pack has: ${r.candidates.slice(0, 8).join(", ")}. ` : "") + "Say which it should load, or remove the line.";
    const tellerLine = teller.lines ? (lineInPiece ? teller.lines.start + lineInPiece - 1 : teller.lines.start) : 1;
    add({ severity: "gap", kind: "context-ref", ref, piece: pieceRef(teller),
      ...(teller.file ? { at: { file: teller.file, line: tellerLine } } : {}),
      message: `${who} is told to run ${command}, which doesn't load: ${r.message}`,
      ...(repair ? { repair } : {}), ...(decide ? { decide } : {}), ...(r.candidates?.length ? { candidates: r.candidates.slice(0, 10) } : {}),
      ...(r.ambiguous ? { ambiguous: true as const } : {}) });
  }

  // Routing evals.
  const cases: RoutingResult[] = [];
  if (env.routingFile) {
    let parsed: RoutingCase[] = [];
    try { parsed = parseRouting(env.routingFile.text); }
    catch (e) {
      add({ severity: "gap", kind: "routing", ref: env.routingFile.path, piece: null, message: `${who}'s ${nodePath.basename(env.routingFile.path)} can't be read: ${(e as Error).message}` });
    }
    for (const c of parsed) {
      const has = skills.find((s) => skillMatches(s.id, c.expect));
      const pick = pickByWords(c.task, skills);
      let pass = false, why: string;
      if (!has) why = `It doesn't have the ${c.expect} skill.`;
      else if (!has.description.trim()) why = `Its ${c.expect} skill has no description, so nothing leads it there.`;
      else if (!pick) why = `No skill's description shares a word with the task, ${c.expect}'s included.`;
      else if (!skillMatches(pick.id, c.expect)) why = `${pick.id}'s description matches the task's words better than ${c.expect}'s does.`;
      else { pass = true; why = `${c.expect}'s description carries the task's words.`; }
      cases.push({ task: c.task, expect: c.expect, picked: pick?.id ?? null, pass, why });
      // Only a missing skill, or one with no description, is a fact; the word overlap is a guess about the model, so a skill that's there
      // with a description and loses on words is a note (Build's read of #5439, C4).
      const heuristic = !!has && !!has.description.trim();
      if (!pass) add({ severity: heuristic ? "note" : "gap", kind: "routing", ref: `${c.expect} <- ${c.task}`, piece: null, at: { file: env.routingFile.path, line: 1 },
        message: heuristic ? `Given "${c.task}", ${who} might not reach ${c.expect}, by a word count only: ${why}` : `Given "${c.task}", ${who} wouldn't reach ${c.expect}: ${why}`,
        decide: has ? `Say in ${c.expect}'s description when to use it, in the words a task like this uses.` : `Add ${c.expect} to its skills, or change the sample task.` });
    }
  }

  const gaps = findings.filter((f) => f.severity === "gap").length;
  return {
    seat: { rigName: ctx.seat.rigName, logicalId: ctx.seat.logicalId, session: ctx.seat.session },
    checkedAt: (env.now?.() ?? new Date()).toISOString(),
    findings,
    routing: { file: env.routingFile?.path ?? null, cases },
    counts: { gaps, notes: findings.length - gaps, repairs: findings.filter((f) => f.repair).length },
  };
}
