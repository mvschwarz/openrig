// What a seat was told: the ordered pieces of context a seat's agent received, each with where it came from.
//
// One read, built from what the daemon already keeps and what is on disk now; nothing here is guessed from a spec:
// - the launch record (node_startup_context: the startup files and actions this seat's launch resolved, in order);
// - the seat's guidance file as it is now (CLAUDE.md or AGENTS.md), split into OpenRig's managed blocks, each named
//   by its source file, and the text around them, which someone wrote into the file outside OpenRig;
// - the other guidance files the seat's runtime loads on its own (the user's own file, the files above the seat's folder);
// - the seat's skills as its runtime lists them (name and description), and its other projected resources by name;
// - the first input typed into the seat (the generated identity block, then each startup file sent as text), in the
//   order the startup orchestrator folds them;
// - what the seat is told to load for itself (`rig context work-install`, `rig context get <ref>`, ...): pointers, which
//   reach the seat only when it runs them.
//
// The order is the order a seat meets them: the guidance files its runtime loads before the first turn, the skills it
// lists, then the first input. Where the live guidance file differs from the launch record, the pieces say so.
import { createHash } from "node:crypto";
import { seatStorageKey } from "./seat-storage-key.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import type { ResolvedStartupFile } from "./runtime-adapter.js";
import { resolveConcreteHint } from "./runtime-adapter.js";
import { reanchorBuiltinStartupFile, runningShippedSpecsRoot } from "./builtin-startup-files.js";
import { IDENTITY_ONLY_STARTUP_ASK, TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES } from "./startup-first-input.js";
import type { StartupAction } from "./types.js";
import { parseSkillFrontmatter } from "./skill-discovery.js";
import type Database from "better-sqlite3";
import { getNodeDetail } from "./node-inventory.js";
import { RigRepository } from "./rig-repository.js";
import { seatGuidanceFile } from "./restore-guidance.js";
import { resolveSeatSkillRouter, scanSeatSkills, seatSkillPaths, seatSkillPathsForNode } from "./seat-skill-storage.js";
import { findManagedBlocks } from "./managed-blocks.js";
import { decideManagedBlock, managedBlockRecords } from "./managed-block-records.js";
import { codexAcceptsDeveloperInstructions, codexGuidanceMayUseDeveloperInstructions } from "../adapters/codex-runtime-adapter.js";
import { seatRuntimeHome } from "./seat-runtime-home.js";
import { isPathInsideRoot } from "./cwd-resolution.js";

export type ContextChannel = "guidance" | "skills" | "resources" | "first-input" | "pulled";
export type ContextLayer = "openrig" | "rig" | "seat" | "user" | "runtime" | "skill" | "plugin";

export interface ContextSource {
  /** Who owns the text: built into OpenRig, the rig's own files, written into this seat, the user's own, ... */
  layer: ContextLayer;
  /** The file the text comes from, when one does. */
  path: string | null;
  /** In plain words, for a person: "Built into OpenRig (guidance/openrig-start.md)". */
  describe: string;
}

export interface ContextPiece {
  /** 1-based, in the order the seat meets it. */
  order: number;
  channel: ContextChannel;
  kind: "guidance-file" | "managed-block" | "seat-text" | "skill" | "resource" | "identity" | "startup-text" | "pointer";
  title: string;
  source: ContextSource;
  /** Where the text lives now, and the lines it spans there (guidance file pieces). */
  file: string | null;
  lines?: { start: number; end: number };
  /** The text the seat gets, bounded; null for a piece read only by name (a resource) or a pointer. */
  text: string | null;
  truncated?: boolean;
  bytes: number;
  sha256: string | null;
  /** Something a person should know about this piece: it changed since the launch, it isn't delivered now, ... */
  notes: string[];
  /** The command a pointer names (channel "pulled"), and the pieces that tell the seat to run it. */
  pointer?: { command: string; ref: string | null; toldBy: number[] };
  /** A managed block's standing by the write records, as a start decides it (decideManagedBlock): "current" or "stale" (a start
   *  writes its source's text), "edited" (a person's edit, which starts keep), "unrecorded" (a start replaces it from its source),
   *  "unknown" (its record can't be read: kept). `kept` is whether a start leaves the block's own text as it is. */
  block?: { standing: "current" | "stale" | "edited" | "unrecorded" | "unknown" | "damaged" | "absent"; kept: boolean };
  /** Claude Code's `@path` imports in this piece's text: each is read into context right after it, when it's there. */
  imports?: Array<{ line: number; written: string; path: string; found: boolean }>;
}

export interface SeatContext {
  seat: { rigId: string; rigName: string; logicalId: string; session: string | null; runtime: string | null; cwd: string | null };
  /** When the launch record was written; null when the seat has never been launched by this daemon. */
  launchedAt: string | null;
  guidanceFile: string | null;
  pieces: ContextPiece[];
  /** Launch-level facts: no launch record yet, a guidance file that can't be read, ... */
  notes: string[];
  /** The seat's guidance file isn't there, though its launch meant these startup files for it: the seat reads none of them. */
  missingGuidance?: { file: string; files: string[] };
  totals: { pieces: number; bytes: number };
}

export interface SeatContextInput {
  rigId: string;
  rigName: string;
  logicalId: string;
  session: string | null;
  runtime: string | null;
  cwd: string | null;
  launchedAt: string | null;
  guidanceFile: string | null;
  startupFiles: ResolvedStartupFile[];
  startupActions: StartupAction[];
  projectionEntries: Array<Record<string, unknown>>;
  /** The seat's own skills (seat storage), as the runtime lists them. */
  seatSkills: Array<{ id: string; description: string; file: string }>;
  /** The seat's skills folder isn't there now while it's running: it has none of its own skills, and none are listed. */
  seatSkillsFolderMissing?: boolean;
  /** The seat's skills folder isn't there now (its seat was taken down), so seatSkills come from the record of its last start. */
  seatSkillsFromRecord?: boolean;
  /** OpenRig's own asset folder: a block whose source lives here is built into OpenRig. */
  assetsRoot: string;
  home?: string;
  /** The folder the seat's runtime reads its user files from when its launch names one (CLAUDE_CONFIG_DIR, CODEX_HOME); without it,
   *  ~/.claude or ~/.codex under `home`. */
  runtimeHome?: string;
  read?: (path: string) => string | null;
  /** When a file last changed (to say the seat's own file was edited after its start); default: the file's mtime. */
  changedAt?: (path: string) => Date | null;
  /** How a start treats one managed block, by OpenRig's write records (decideManagedBlock); without it a block reads as current
   *  when it matches its source and unrecorded otherwise. */
  blockDecision?: (file: string, blockId: string, source: string) => { standing: NonNullable<ContextPiece["block"]>["standing"]; write: boolean };
  /** A Codex seat whose start may have given OpenRig's blocks with the launch's developer instructions rather than in AGENTS.md
   *  (Codex 0.164 and later, #875), which no launch record says: its missing or block-less AGENTS.md is unknown, not a gap. */
  guidanceMayBeLaunchInstructions?: boolean;
}

export const PIECE_TEXT_MAX = 256 * 1024;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

export function defaultRead(path: string): string | null {
  try {
    const st = fs.statSync(path);
    if (!st.isFile()) return null;
    return fs.readFileSync(path, "utf8");
  } catch { return null; }
}

function defaultChangedAt(path: string): Date | null {
  try { return fs.statSync(path).mtime; } catch { return null; }
}

/** Every managed block in a guidance file, in file order: its id (the source path it was written from), body and span. */
// Each id's blocks are found by managed-blocks' own reader (findManagedBlocks), which every start uses; a marker without its pair is
// left as written text.
export function managedBlocksIn(content: string): Array<{ id: string; start: number; end: number; body: string }> {
  const ids = [...new Set([...content.matchAll(/<!--\s*BEGIN\s+(?:OpenRig|RIGGED)\s+MANAGED\s+BLOCK:\s*(.+?)\s*-->/g)].map((m) => m[1]!))];
  return ids.flatMap((id) => findManagedBlocks(content, id).blocks.map((b) => ({ id, start: b.start, end: b.end, body: b.body.replace(/^\n/, "").replace(/\n$/, "") })))
    .sort((a, b) => a.start - b.start);
}

/** Where a startup file's text comes from, in a person's words. */
export function describeStartupSource(file: Pick<ResolvedStartupFile, "path" | "absolutePath" | "ownerRoot">, assetsRoot: string, specsRoot: string = OPENRIG_SPECS_ROOT): ContextSource {
  if (isPathInsideRoot(file.absolutePath, assetsRoot)) {
    return { layer: "openrig", path: file.absolutePath, describe: `Built into OpenRig (${nodePath.relative(assetsRoot, file.absolutePath)})` };
  }
  // A rig OpenRig ships (the kernel, the starter, ...) started from its own copy: its files are OpenRig's, replaced on an upgrade.
  if (isPathInsideRoot(file.absolutePath, specsRoot)) {
    return { layer: "openrig", path: file.absolutePath, describe: `Built into OpenRig, one of the rigs it ships (${nodePath.relative(specsRoot, file.absolutePath)})` };
  }
  return { layer: "rig", path: file.absolutePath, describe: `The rig's startup file ${file.path}` };
}

type GuidanceFile = { path: string; layer: ContextLayer; describe: string; rule?: boolean; note?: string };

/** Rule files in a `.claude/rules` folder (recursively, following links), in name order, that load at a session's start: a rule
 *  with a `paths` field in its frontmatter loads only when the agent touches a matching file, so it isn't one. */
export function startupRules(dir: string, read: (p: string) => string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (d: string) => {
    let real = d;
    try { real = fs.realpathSync(d); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = nodePath.join(d, e.name);
      let isDir = e.isDirectory(), isFile = e.isFile();
      if (e.isSymbolicLink()) { try { const st = fs.statSync(p); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; } }
      if (isDir) walk(p);
      else if (isFile && e.name.endsWith(".md")) {
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read(p) ?? "");
        if (!fm || !/^paths\s*:/m.test(fm[1]!)) out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}

/** A rule's text as Claude Code loads it: without its frontmatter. */
export function ruleBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "");
}

/** The guidance files a runtime loads by itself around the seat's own file, in the order it reads them. Claude Code
 *  (code.claude.com/docs/en/memory): the managed policy file, the user's CLAUDE.md and their rules, then from the highest folder
 *  down to the seat's (never the filesystem root) each folder's CLAUDE.md, .claude/CLAUDE.md and CLAUDE.local.md; at the seat's own
 *  folder, the seat's file is OpenRig's and comes between (`after` holds what follows it there, and the folder's start rules). Codex:
 *  the user's AGENTS.md, then each folder's above the seat's. */
export function runtimeGuidanceFiles(runtime: string | null, cwd: string, seatFile: string | null, home: string,
  read: (p: string) => string | null = defaultRead, platform: NodeJS.Platform = process.platform, runtimeHome?: string): GuidanceFile[] & { after?: GuidanceFile[] } {
  const out: GuidanceFile[] & { after?: GuidanceFile[] } = [];
  out.after = [];
  if (runtime !== "claude-code" && runtime !== "codex") return out;
  const dirsAbove: string[] = [];
  for (let dir = nodePath.dirname(cwd); dir !== nodePath.dirname(dir); dir = nodePath.dirname(dir)) dirsAbove.unshift(dir);
  const add = (list: GuidanceFile[], f: GuidanceFile) => { if (f.path !== seatFile && !list.some((x) => x.path === f.path) && !out.some((x) => x.path === f.path)) list.push(f); };
  if (runtime === "codex") {
    add(out, { path: nodePath.join(runtimeHome ?? nodePath.join(home, ".codex"), "AGENTS.md"), layer: "user", describe: "This user's own AGENTS.md, which Codex loads for every session" });
    for (const dir of dirsAbove) add(out, { path: nodePath.join(dir, "AGENTS.md"), layer: "runtime", describe: "AGENTS.md in a folder above the seat's, which the runtime also loads" });
    return out;
  }
  const managed = platform === "darwin" ? "/Library/Application Support/ClaudeCode/CLAUDE.md" : platform === "win32" ? "C:\\Program Files\\ClaudeCode\\CLAUDE.md" : "/etc/claude-code/CLAUDE.md";
  add(out, { path: managed, layer: "runtime", describe: "This machine's managed CLAUDE.md, which Claude Code loads for every user and session" });
  // A seat whose launch names its own Claude home (CLAUDE_CONFIG_DIR) reads the user files there, not in ~/.claude (#5439).
  const claudeHome = runtimeHome ?? nodePath.join(home, ".claude");
  add(out, { path: nodePath.join(claudeHome, "CLAUDE.md"), layer: "user", describe: "This user's own CLAUDE.md, which Claude Code loads for every session" });
  for (const r of startupRules(nodePath.join(claudeHome, "rules"), read)) {
    add(out, { rule: true, path: r, layer: "user", describe: `A rule of this user's (${runtimeHome ? nodePath.join(claudeHome, "rules") : "~/.claude/rules"}/${nodePath.relative(nodePath.join(claudeHome, "rules"), r)}), which Claude Code loads for every session` });
  }
  const folderFiles = (dir: string, list: GuidanceFile[], where: string) => {
    for (const [rel, what] of [["CLAUDE.md", "CLAUDE.md"], [".claude/CLAUDE.md", ".claude/CLAUDE.md"], ["CLAUDE.local.md", "CLAUDE.local.md"]] as const) {
      add(list, { path: nodePath.join(dir, rel), layer: "runtime", describe: `${what} in ${where}, which Claude Code also loads` });
    }
  };
  for (const dir of dirsAbove) folderFiles(dir, out, "a folder above the seat's");
  // In the seat's folder its own CLAUDE.md is OpenRig's, read just before these. Rules have .claude/CLAUDE.md's priority, and
  // CLAUDE.local.md is read last at its level.
  const seatRules = nodePath.join(cwd, ".claude", "rules");
  add(out.after, { path: nodePath.join(cwd, ".claude", "CLAUDE.md"), layer: "runtime", describe: ".claude/CLAUDE.md in the seat's own folder, which Claude Code also loads" });
  for (const r of startupRules(seatRules, read)) {
    let real = r;
    try { real = fs.realpathSync(r); } catch { /* listed by startupRules, so it resolved */ }
    const outside = !isPathInsideRoot(real, cwd);
    add(out.after, { rule: true, path: r, layer: "runtime", describe: `A rule in the seat's folder (.claude/rules/${nodePath.relative(seatRules, r)}), which Claude Code loads at its start`,
      ...(outside ? { note: "It links to a file outside the seat's folder, so Claude Code loads it only once external imports are approved for that folder (it asks once, at an interactive start); declined, it never loads." } : {}) });
  }
  add(out.after, { path: nodePath.join(cwd, "CLAUDE.local.md"), layer: "runtime", describe: "CLAUDE.local.md in the seat's own folder, which Claude Code also loads" });
  return out;
}

/** Claude Code's `@path` imports in a file's text, outside code fences and code spans: a path that starts ~/, /, ./ or ../, or one
 *  whose last part has a file extension starting with a letter (so `@openrig/cli`, a session name or `@0.8.4` isn't one). Relative
 *  paths resolve from the file. */
export function importsIn(text: string, fromFile: string, home: string): Array<{ line: number; written: string; path: string }> {
  const out: Array<{ line: number; written: string; path: string }> = [];
  let fenced = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; return; }
    if (fenced) return;
    const line = raw.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
    for (const m of line.matchAll(/(?:^|\s)@((?:~\/|\/|\.{1,2}\/)?[^\s`'"<>()]+)/g)) {
      const written = m[1]!.replace(/[.,;:]+$/, "");
      // A bare name counts only with a file extension that starts with a letter: `@README.md` is an import, `@0.8.4` is a version.
      if (!/^(~\/|\/|\.{1,2}\/)/.test(written) && !/\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(written)) continue;
      const path = written.startsWith("~/") ? nodePath.join(home, written.slice(2)) : nodePath.resolve(nodePath.dirname(fromFile), written);
      out.push({ line: i + 1, written, path });
    }
  });
  return out;
}

/** Commands in a piece's text that tell the seat to load more context for itself. */
export function pointersIn(text: string): Array<{ command: string; ref: string | null }> {
  const out: Array<{ command: string; ref: string | null }> = [];
  const seen = new Set<string>();
  const VALUE_FLAGS = /^--(situation|project|mission|slice|runtime|rig|pod|seat|name|budget|profile|cwd|topology)$/;
  for (const m of text.matchAll(/\brig context (work-install|profile|get|trace)\b/g)) {
    const verb = m[1]!;
    // The words after the command, up to the end of its line or a quote, pipe or semicolon.
    const rest = text.slice(m.index! + m[0].length).split(/[\n`'"|;]/, 1)[0]!;
    const tokens = rest.trim().split(/\s+/).filter(Boolean);
    let ref: string | null = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t.startsWith("-")) { if (!t.includes("=") && VALUE_FLAGS.test(t)) i++; continue; }
      ref = t.replace(/[.,:)]+$/, "");
      break;
    }
    if (verb === "work-install" || verb === "trace") ref = null;
    if (ref && (PLACEHOLDER_REF.test(ref) || !/^[\w./#@-]+$/.test(ref))) ref = null;
    if ((verb === "get" || verb === "profile") && !ref) continue;
    const command = `rig context ${verb}${ref ? ` ${ref}` : ""}`;
    if (seen.has(command)) continue;
    seen.add(command);
    out.push({ command, ref });
  }
  return out;
}
const PLACEHOLDER_REF = /[<>{}$…]|\.\.\./;

function bounded(text: string): { text: string; truncated?: true } {
  return text.length > PIECE_TEXT_MAX ? { text: text.slice(0, PIECE_TEXT_MAX), truncated: true } : { text };
}

/** Skills a plugin carries: `<plugin>/skills/<name>/SKILL.md`, name and description from its frontmatter. */
export function pluginSkills(pluginDir: string, read: (p: string) => string | null): Array<{ id: string; description: string; file: string }> {
  return skillsIn(nodePath.join(pluginDir, "skills"), read);
}

/** Skills in a skills folder: `<dir>/<name>/SKILL.md`, name and description from its frontmatter. */
export function skillsIn(skillsDir: string, read: (p: string) => string | null): Array<{ id: string; description: string; file: string }> {
  let dirs: fs.Dirent[] = [];
  try { dirs = fs.readdirSync(skillsDir, { withFileTypes: true }); } catch { return []; }
  const out: Array<{ id: string; description: string; file: string }> = [];
  for (const d of dirs.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!d.isDirectory()) continue;
    const file = nodePath.join(skillsDir, d.name, "SKILL.md");
    const text = read(file);
    if (text === null) continue;
    const parsed = parseSkillFrontmatter(text);
    const fm = parsed.ok ? (parsed as { frontmatter?: Record<string, unknown> }).frontmatter : undefined;
    out.push({ id: typeof fm?.name === "string" ? fm.name : d.name, description: typeof fm?.description === "string" ? fm.description : "", file });
  }
  return out;
}

/** The ordered pieces a seat was told. Pure over its input and the files it reads. */
export function buildSeatContext(input: SeatContextInput): SeatContext {
  const read = input.read ?? defaultRead;
  const home = input.home ?? os.homedir();
  const pieces: Omit<ContextPiece, "order">[] = [];
  const notes: string[] = [];
  const push = (p: Omit<ContextPiece, "order">) => { pieces.push(p); if (input.runtime === "claude-code") pushImports(p, 1, new Set(p.file ? [p.file] : [])); };
  // Claude Code reads each `@path` a guidance file imports right after it, up to four hops (code.claude.com/docs/en/memory).
  const pushImports = (p: Omit<ContextPiece, "order">, hop: number, seen: Set<string>) => {
    // A managed block is text in the same file, so Claude Code reads its imports too (#5439); its text starts the line after its
    // BEGIN marker, where its lines start.
    if ((p.kind !== "guidance-file" && p.kind !== "seat-text" && p.kind !== "managed-block") || !p.file || p.text === null) return;
    const offset = p.lines ? p.lines.start - (p.kind === "managed-block" ? 0 : 1) : 0;
    const found = importsIn(p.text, p.file, home).map((x) => ({ ...x, line: x.line + offset }));
    if (!found.length) return;
    p.imports = [];
    for (const imp of found) {
      const text = seen.has(imp.path) ? null : read(imp.path);
      p.imports.push({ ...imp, found: text !== null || seen.has(imp.path) });
      if (text === null) {
        if (!seen.has(imp.path)) p.notes.push(`It imports ${imp.written} (line ${imp.line}), which isn't there: Claude Code skips it without saying so.`);
        continue;
      }
      // An import in a project file (not the user's own) that reaches outside the seat's folder is "external": an interactive session
      // asks once to approve it, a prompt a seat's agent can't answer itself, and until it's approved the file doesn't load.
      const external = p.source.layer !== "user" && !!input.cwd && !isPathInsideRoot(imp.path, input.cwd);
      const child: Omit<ContextPiece, "order"> = { channel: "guidance", kind: "guidance-file", title: nodePath.basename(imp.path),
        source: { layer: p.source.layer, path: imp.path, describe: `Imported by ${nodePath.basename(p.file)} (line ${imp.line}) with @${imp.written}` },
        file: imp.path, ...bounded(text), bytes: Buffer.byteLength(text), sha256: sha(text),
        notes: external ? ["It's outside the seat's folder, so Claude Code loads it only once external imports are approved for that folder (it asks once, at an interactive start); declined, it never loads."] : [] };
      pieces.push(child);
      if (hop < 4) pushImports(child, hop + 1, new Set([...seen, imp.path]));
    }
  };
  const files = input.startupFiles ?? [];
  const runtimeName = input.runtime === "claude-code" ? "Claude Code" : input.runtime === "codex" ? "Codex" : input.runtime ?? "its runtime";

  if (!input.launchedAt) notes.push("This seat has no launch record on this daemon yet, so only the files on disk are shown. Its next start records what it is told.");
  if (input.seatSkillsFolderMissing) notes.push("This seat is running, but its skills folder isn't there now, so it has none of its own skills to load. Its next start writes them again.");
  if (input.seatSkillsFromRecord) notes.push("This seat isn't running, so its own skills folder isn't there now: its skills are listed from the record of its last start, each from its source. Its next start writes them again.");

  // 1. Guidance files the runtime loads on its own, before the seat's own file.
  const runtimeFiles = input.cwd ? runtimeGuidanceFiles(input.runtime, input.cwd, input.guidanceFile, home, read, process.platform, input.runtimeHome) : null;
  const pushGuidance = (g: GuidanceFile) => {
    const raw = read(g.path);
    const text = raw !== null && g.rule ? ruleBody(raw) : raw;
    if (text === null || text.trim() === "") return;
    const skipped = raw !== null && text !== raw ? raw.split("\n").length - text.split("\n").length : 0;
    push({ channel: "guidance", kind: "guidance-file", title: nodePath.basename(g.path), source: { layer: g.layer, path: g.path, describe: g.describe },
      file: g.path, ...(skipped ? { lines: { start: skipped + 1, end: raw!.split("\n").length } } : {}), ...bounded(text), bytes: Buffer.byteLength(text), sha256: sha(text),
      notes: g.note ? [g.note] : [] });
  };
  for (const g of runtimeFiles ?? []) pushGuidance(g);

  // 2. The seat's own guidance file: OpenRig's blocks, each named by its source, and the text written around them.
  const byBlockId = new Map(files.map((f) => [f.path, f]));
  const guidance = input.guidanceFile ? read(input.guidanceFile) : null;
  const blocks = guidance === null ? [] : managedBlocksIn(guidance);
  const blocksInFile = new Set(blocks.map((block) => block.id));
  const delivered = new Set<string>();
  let missingGuidance: SeatContext["missingGuidance"];
  const meantForGuidance = () => files.filter((f) => (f.deliveryHint === "auto" ? resolveConcreteHint(f.path, read(f.absolutePath) ?? "", f.orientation) : f.deliveryHint) === "guidance_merge");
  // A Codex 0.164+ start may give OpenRig's blocks with its launch (developer instructions), writing no AGENTS.md (#875), and no
  // record says which this start did. Missing launch-capable blocks are unknown, even when other blocks are in AGENTS.md.
  const launchFiles = input.guidanceMayBeLaunchInstructions
    ? meantForGuidance().filter((file) => !blocksInFile.has(file.path) && codexGuidanceMayUseDeveloperInstructions(file.path, file.absolutePath))
    : [];
  const launchCarried = launchFiles.length > 0;
  if (launchCarried) {
    const meant = launchFiles.filter((f, i, a) => a.findIndex((g) => g.path === f.path) === i);
    notes.push(`Codex 0.164 and later get OpenRig's blocks with the launch (its developer instructions) rather than in ${input.guidanceFile ? nodePath.basename(input.guidanceFile) : "AGENTS.md"}, and OpenRig doesn't record which way this seat's start went, so ${meant.map((f) => f.path).join(", ")} ${meant.length === 1 ? "is" : "are"} shown from ${meant.length === 1 ? "its source" : "their sources"} as they are now.`);
    for (const f of meant) {
      const text = read(f.absolutePath);
      delivered.add(f.path);
      push({ channel: "guidance", kind: "managed-block", title: (text ? firstHeading(text) : null) ?? f.path, source: describeStartupSource(f, input.assetsRoot),
        file: null, ...bounded(text ?? ""), bytes: text ? Buffer.byteLength(text) : 0, sha256: text ? sha(text) : null,
        notes: [text === null ? `Its source ${f.absolutePath} isn't there now.` : "Given with the launch's developer instructions or in AGENTS.md: OpenRig didn't record which."] });
    }
  }
  const missingFromFile = meantForGuidance().filter((file) => !delivered.has(file.path));
  if (input.guidanceFile && guidance === null && (!launchCarried || missingFromFile.length > 0)) {
    // File-only blocks remain a gap even when other blocks may have arrived with the launch.
    const meant = missingFromFile.map((f) => f.path).filter((x, i, a) => a.indexOf(x) === i);
    notes.push(`The seat's guidance file ${input.guidanceFile} isn't there now, so ${runtimeName} loads none of its blocks${meant.length ? `: ${meant.join(", ")}` : ""}.`);
    if (meant.length) missingGuidance = { file: input.guidanceFile, files: meant };
  }
  if (input.guidanceFile && guidance !== null && input.launchedAt && !Number.isNaN(Date.parse(input.launchedAt))) {
    // The text written outside OpenRig's blocks has no launch copy to compare with: say when the file changed after the start.
    const changed = (input.changedAt ?? defaultChangedAt)(input.guidanceFile);
    if (changed && changed.getTime() > Date.parse(input.launchedAt) + 1000) {
      notes.push(`${nodePath.basename(input.guidanceFile)} changed after the seat's last start: what is shown is the file now, which may be newer than what the running agent read. Its next start reads it as shown.`);
    }
  }
  if (input.guidanceFile && guidance !== null) {
    let at = 0;
    const seatText = (from: number, to: number) => {
      // Text written around the blocks, one piece per top-level heading, so a person sees its sections.
      const region = guidance.slice(from, to);
      const cuts = [0, ...[...region.matchAll(/^# .+$/gm)].map((m) => m.index!).filter((i) => i > 0), region.length];
      for (let i = 0; i < cuts.length - 1; i++) seatSection(from + cuts[i]!, from + cuts[i + 1]!);
    };
    const seatSection = (from: number, to: number) => {
      const raw = guidance.slice(from, to);
      if (raw.trim() === "") return;
      const lead = raw.length - raw.trimStart().length;
      const text = raw.trim();
      const start = lineOf(guidance, from + lead);
      push({ channel: "guidance", kind: "seat-text", title: firstHeading(text) ?? `Written into ${nodePath.basename(input.guidanceFile!)}`,
        source: { layer: "seat", path: input.guidanceFile!, describe: `Written into this seat's ${nodePath.basename(input.guidanceFile!)} outside OpenRig's blocks` },
        file: input.guidanceFile!, lines: { start, end: start + text.split("\n").length - 1 }, ...bounded(text), bytes: Buffer.byteLength(text), sha256: sha(text), notes: [] });
    };
    for (const b of blocks) {
      seatText(at, b.start);
      at = b.end;
      const src = byBlockId.get(b.id);
      const projected = !src ? input.projectionEntries.find((e) => e.category === "guidance" && (e.effectiveId === b.id || e.id === b.id)) : undefined;
      const source: ContextSource = src ? describeStartupSource(src, input.assetsRoot)
        : projected && typeof projected.absolutePath === "string" ? { layer: "rig", path: projected.absolutePath, describe: `The rig's guidance resource ${b.id}` }
        : { layer: "openrig", path: null, describe: `An OpenRig block (${b.id}) this launch record doesn't name` };
      const blockNotes: string[] = [];
      let block: ContextPiece["block"];
      if (src) {
        delivered.add(src.path);
        const now = read(src.absolutePath);
        if (now === null) {
          // No source: a start has nothing to write, so the block stays as it is.
          blockNotes.push(`Its source ${src.absolutePath} isn't there now; the block is what the seat read at its last start, and a start leaves it.`);
          block = { standing: "unknown", kept: true };
        } else {
          // As a start decides it (decideManagedBlock with OpenRig's write records): a person's edit is kept, OpenRig's own text is
          // refreshed from the source.
          const d = input.blockDecision ? input.blockDecision(input.guidanceFile, b.id, now)
            : { standing: now.trim() === b.body.trim() ? "current" as const : "unrecorded" as const, write: true };
          block = { standing: d.standing, kept: !d.write };
          if (d.standing === "edited") blockNotes.push("Someone edited this block by hand since OpenRig wrote it, so starts keep it as it is: the seat reads this text, not its source's.");
          else if (d.standing === "unknown") blockNotes.push("OpenRig's record of writing this block can't be read, so a start leaves it as it is.");
          else if (d.standing === "damaged") blockNotes.push("A marker of this block has lost its pair, so a start can't rewrite it and leaves it as it is.");
          else if (d.standing === "stale" || d.standing === "unrecorded") blockNotes.push(`Its source has changed since the seat's last start${d.standing === "unrecorded" ? " (OpenRig has no record of writing this block, so a start replaces it from its source)" : ""}; the seat has the block's text until its rig is brought back up (rig up --existing); an in-place restart keeps it.`);
        }
      }
      const start = lineOf(guidance, b.start);
      push({ channel: "guidance", kind: "managed-block", title: firstHeading(b.body) ?? b.id, source, file: input.guidanceFile,
        lines: { start, end: lineOf(guidance, b.end) }, ...bounded(b.body), bytes: Buffer.byteLength(b.body), sha256: sha(b.body), notes: blockNotes, ...(block ? { block } : {}) });
    }
    seatText(at, guidance.length);
  }
  // What the runtime reads after the seat's own file in its folder: that folder's other instruction files and its start rules.
  for (const g of runtimeFiles?.after ?? []) pushGuidance(g);
  // Startup files the launch merged into guidance that aren't in the guidance file now.
  for (const f of files) {
    const hint = f.deliveryHint === "auto" ? resolveConcreteHint(f.path, read(f.absolutePath) ?? "", f.orientation) : f.deliveryHint;
    if (hint !== "guidance_merge" || delivered.has(f.path) || guidance === null) continue;
    notes.push(`${f.path} is in the seat's launch record but not in its guidance file now, so the seat doesn't read it${f.path === "openrig-seat-skills.md" ? " (the one-line skills pointer, written only when this machine says yes to it)" : ""}.`);
  }

  // 3. Skills, as the runtime lists them: the seat's own, then each plugin's.
  const skills: Array<{ id: string; description: string; file: string; source: ContextSource }> = [];
  for (const s of input.seatSkills ?? []) skills.push({ ...s, source: { layer: "skill", path: s.file,
    describe: /(^|:)openrig-seat-router$/.test(s.id) ? "OpenRig's router for this seat's own skills, written at its start" : "A skill selected for this seat" } });
  for (const e of input.projectionEntries ?? []) {
    if (e.category !== "plugin" || typeof e.absolutePath !== "string") continue;
    for (const s of pluginSkills(e.absolutePath, read)) skills.push({ ...s, id: `${String(e.effectiveId)}:${s.id}`, source: { layer: "plugin", path: s.file, describe: `A skill in the ${String(e.effectiveId)} plugin` } });
  }
  // Skills the runtime finds by itself: the seat folder's own and this user's.
  if (input.cwd && (input.runtime === "claude-code" || input.runtime === "codex")) {
    const dir = input.runtime === "claude-code" ? ".claude" : ".agents";
    // A Claude seat with its own CLAUDE_CONFIG_DIR reads user skills there, not in ~/.claude (#5439).
    const userSkillsRoot = input.runtime === "claude-code"
      ? nodePath.join(input.runtimeHome ?? nodePath.join(home, ".claude"), "skills")
      : nodePath.join(home, ".agents", "skills");
    for (const [root, layer, describe] of [
      [nodePath.join(input.cwd, dir, "skills"), "runtime", "A skill in the seat folder's own skills, which the runtime loads by itself"],
      [userSkillsRoot, "user", "A skill in this user's own skills, which the runtime loads for every session"],
    ] as const) {
      for (const sk of skillsIn(root, read)) {
        if (skills.some((k) => k.id === sk.id)) continue; // the more specific one is listed already
        skills.push({ ...sk, source: { layer, path: sk.file, describe } });
      }
    }
  }
  for (const s of skills) {
    const text = s.description;
    push({ channel: "skills", kind: "skill", title: s.id, source: s.source, file: s.file, text, bytes: Buffer.byteLength(text), sha256: sha(text),
      notes: text.trim() ? [] : ["It has no description, so the seat has nothing to pick it by."] });
  }
  // Other resources, by name.
  for (const e of input.projectionEntries ?? []) {
    if (e.category === "guidance") continue;
    const id = String(e.effectiveId ?? e.id ?? "");
    push({ channel: "resources", kind: "resource", title: `${String(e.category)}: ${id}`, file: typeof e.absolutePath === "string" ? e.absolutePath : null,
      source: { layer: e.category === "plugin" ? "plugin" : "rig", path: typeof e.absolutePath === "string" ? e.absolutePath : null, describe: `A ${String(e.category)} installed for this seat` },
      text: null, bytes: 0, sha256: null, notes: [] });
  }

  // 4. The first input: the identity block, then each startup file sent as text, folded in order up to the budget.
  const identity = (input.startupActions ?? []).find((a) => a.builtin === "session_identity" && a.type === "send_text");
  const identityBlock = identity ? `OpenRig-generated identity context (not a project task):\n${identity.value}\nEnd of generated identity context.` : "";
  if (identity) {
    // A fresh start with no startup file to type adds one ask after the block (startup-orchestrator.ts composeInitialSessionPrompt).
    const typesAFile = files.some((f) => f.appliesOn.includes("fresh_start")
      && (f.deliveryHint === "auto" ? resolveConcreteHint(f.path, read(f.absolutePath) ?? "", f.orientation) : f.deliveryHint) === "send_text");
    const text = typesAFile ? identityBlock : `${identityBlock}\n\n${IDENTITY_ONLY_STARTUP_ASK}`;
    push({ channel: "first-input", kind: "identity", title: "Who it is", source: { layer: "openrig", path: null, describe: "Generated by OpenRig at each start from the seat's place in its rig" },
      file: null, text, bytes: Buffer.byteLength(text), sha256: sha(text),
      notes: typesAFile ? [] : ["On a fresh start with no startup file to type, OpenRig adds the last paragraph, asking the seat to say who it is and wait for work."] });
  }
  // The fold budget counts the whole identity block as the orchestrator writes it.
  let used = identity ? Buffer.byteLength(identityBlock) : 0;
  let typedAfter = false;
  let laterFile = false;
  const typedRuntime = input.runtime === "claude-code" || input.runtime === "codex";
  for (const f of files) {
    const content = read(f.absolutePath);
    const hint = f.deliveryHint === "auto" ? resolveConcreteHint(f.path, content ?? "", f.orientation) : f.deliveryHint;
    if (hint !== "send_text") continue;
    const pNotes: string[] = [];
    if (!f.appliesOn.includes("fresh_start")) pNotes.push("Sent only when the seat is restored, not on a fresh start.");
    if (content === null) { pNotes.push(`${f.absolutePath} isn't there now; the seat got it at its last start.`); }
    const bytes = content === null ? 0 : Buffer.byteLength(content);
    // The first file goes into the first input whatever its size, as the orchestrator takes it (#5439); a later one that doesn't fit
    // is typed after it, with every file after that.
    if (!typedAfter && content !== null && laterFile && used + bytes + 2 > TYPED_FIRST_INPUT_FOLD_BUDGET_BYTES) typedAfter = true;
    // An empty or unreadable file stops a typed start's fold too, as the orchestrator's does (IyK-g): it and every file after it are typed
    // after. A community harness that takes its first input at launch skips such a file and folds on (I1Ln9); this read can't tell its
    // launch mode, so only the typed runtimes stop here.
    if (!typedAfter && typedRuntime && (content === null || content.length === 0)) typedAfter = true;
    if (typedAfter) pNotes.push("Typed after the first input, as its own message (the first input was full).");
    used += bytes + 2;
    laterFile = true;
    push({ channel: "first-input", kind: "startup-text", title: content ? firstHeading(content) ?? f.path : f.path, source: describeStartupSource(f, input.assetsRoot),
      file: f.absolutePath, ...(content === null ? { text: null } : bounded(content)), bytes, sha256: content === null ? null : sha(content), notes: pNotes });
  }
  for (const a of input.startupActions ?? []) {
    if (a.builtin === "session_identity" || a.type !== "send_text") continue;
    push({ channel: "first-input", kind: "startup-text", title: firstHeading(a.value) ?? "Startup text", source: { layer: "rig", path: null, describe: `The rig's startup text, sent ${a.phase === "after_ready" ? "once the seat is ready" : "after its files"}` },
      file: null, text: a.value, bytes: Buffer.byteLength(a.value), sha256: sha(a.value), notes: a.appliesOn.includes("fresh_start") ? [] : ["Sent only when the seat is restored."] });
  }

  // 5. What the seat is told to load for itself.
  const ordered = pieces.map((p, i) => ({ ...p, order: i + 1 }));
  const pointers = new Map<string, { command: string; ref: string | null; toldBy: number[] }>();
  for (const p of ordered) {
    if (!p.text || p.channel === "skills") continue;
    for (const ptr of pointersIn(p.text)) {
      const hit = pointers.get(ptr.command);
      if (hit) { if (!hit.toldBy.includes(p.order)) hit.toldBy.push(p.order); }
      else pointers.set(ptr.command, { ...ptr, toldBy: [p.order] });
    }
  }
  for (const ptr of pointers.values()) {
    ordered.push({ order: ordered.length + 1, channel: "pulled", kind: "pointer", title: ptr.command,
      source: { layer: "seat", path: null, describe: "Reaches the seat only when it runs this command, as its startup tells it to" },
      file: null, text: null, bytes: 0, sha256: null, notes: [], pointer: ptr });
  }

  return {
    seat: { rigId: input.rigId, rigName: input.rigName, logicalId: input.logicalId, session: input.session, runtime: input.runtime, cwd: input.cwd },
    launchedAt: input.launchedAt, guidanceFile: input.guidanceFile, pieces: ordered, notes, ...(missingGuidance ? { missingGuidance } : {}),
    totals: { pieces: ordered.length, bytes: ordered.reduce((n, p) => n + p.bytes, 0) },
  };
}

function firstHeading(text: string): string | null {
  const m = /^#{1,3}[ \t]+(.+?)[ \t]*#*$/m.exec(text);
  return m ? m[1]!.trim().slice(0, 120) : null;
}

// -- The daemon's read: one seat, from its node, its launch record and its files --


/** OpenRig's own asset folder, where built-in startup files live (the instantiator resolves it the same way). */
export const OPENRIG_ASSETS_ROOT = nodePath.resolve(import.meta.dirname, "../../assets");
/** The rigs OpenRig ships (the kernel, the starter, ...): a rig started from them reads OpenRig's own files. */
export const OPENRIG_SPECS_ROOT = runningShippedSpecsRoot();

const parseJson = <T>(text: string | null | undefined, fallback: T): T => { try { return text ? JSON.parse(text) as T : fallback; } catch { return fallback; } };

/** A seat's skills from the record its start wrote (skill-projections.json): each projected SKILL.md, read from its source. */
export function skillsFromProjectionRecord(paths: { skillsRoot: string; projectionsPath: string }): Array<{ id: string; description: string; file: string }> {
  let files: Record<string, { source?: unknown }> = {};
  try { files = (JSON.parse(fs.readFileSync(paths.projectionsPath, "utf8")) as { files?: Record<string, { source?: unknown }> }).files ?? {}; } catch { return []; }
  const out: Array<{ id: string; description: string; file: string }> = [];
  const root = nodePath.resolve(paths.skillsRoot) + nodePath.sep;
  for (const [written, rec] of Object.entries(files)) {
    const at = nodePath.resolve(written);
    if (!at.startsWith(root) || nodePath.relative(root, at).split(nodePath.sep).length !== 2 || nodePath.basename(at) !== "SKILL.md") continue;
    if (typeof rec?.source !== "string") continue;
    const text = defaultRead(rec.source);
    const parsed = text ? parseSkillFrontmatter(text) : null;
    if (!parsed?.ok) continue;
    out.push({ id: String(parsed.frontmatter.name), description: String(parsed.frontmatter.description).replace(/\s+/g, " ").trim(), file: rec.source });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** When the seat last started: its launch record, a later session's start (a restore, which also rewrites the managed blocks), or a
 *  later in-place restart that went through (which reads the guidance file again). "unknown" when none carries a time. */
export function lastStartedAt(db: Database.Database, nodeId: string, launchRecordAt: string | undefined): string {
  const times: number[] = [];
  const sqlTime = (t: string | null | undefined) => (t ? Date.parse(t.includes("T") ? t : `${t.replace(" ", "T")}Z`) : NaN);
  times.push(sqlTime(launchRecordAt));
  try {
    const ready = db.prepare("SELECT MAX(startup_completed_at) AS at FROM sessions WHERE node_id = ? AND startup_status = 'ready'").get(nodeId) as { at: string | null } | undefined;
    times.push(sqlTime(ready?.at));
  } catch { /* no sessions table: the launch record */ }
  try {
    const rows = db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'seat.restart_in_place_finished' ORDER BY seq DESC LIMIT 20").all(nodeId) as Array<{ payload: string }>;
    for (const r of rows) {
      const p = JSON.parse(r.payload) as { outcome?: string; finishedAt?: string };
      if (p.outcome === "restarted" || p.outcome === "restarted_account_unverified") { times.push(sqlTime(p.finishedAt)); break; }
    }
  } catch { /* no events: the others */ }
  const latest = Math.max(...times.filter((t) => !Number.isNaN(t)));
  return Number.isFinite(latest) ? new Date(latest).toISOString() : "unknown";
}

/** Whether a Codex seat's last launch may have given its blocks as developer instructions: its recorded Codex version is 0.164 or
 *  later, or no version is recorded (unknown, never read as "no"). A version before 0.164 always wrote AGENTS.md. */
function codexMayTakeLaunchInstructions(db: Database.Database, nodeId: string): boolean {
  try {
    const row = db.prepare(`SELECT a.codex_version AS v FROM applied_launch_observations a JOIN occupant_tenures t ON t.generation_uuid = a.generation_uuid
      WHERE t.node_id = ? AND a.runtime = 'codex' ORDER BY a.observed_at DESC LIMIT 1`).get(nodeId) as { v: string | null } | undefined;
    return !row?.v || codexAcceptsDeveloperInstructions(row.v);
  } catch { return true; }
}

/** What a seat was told, or null when the rig or seat isn't on this daemon. */
export function readSeatContext(db: Database.Database, rigId: string, logicalId: string, opts: { home?: string; read?: (p: string) => string | null; assetsRoot?: string } = {}): SeatContext | null {
  const detail = getNodeDetail(db, rigId, logicalId);
  if (!detail) return null;
  const row = db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(detail.nodeId) as
    { resolved_files_json: string; startup_actions_json: string; projection_entries_json: string; runtime: string | null; guidance_file: string | null; created_at?: string } | undefined;
  const runtime = row?.runtime ?? detail.runtime ?? null;
  const cwd = detail.cwd ?? null;
  // Where the seat's runtime reads its user files: the home its launch names, else the default under `home`.
  let runtimeHome: string | undefined;
  try { runtimeHome = runtime === "claude-code" || runtime === "codex" ? seatRuntimeHome(db, detail.nodeId, runtime).home : undefined; } catch { runtimeHome = undefined; }
  const guidanceFile = cwd ? seatGuidanceFile(runtime, cwd, new RigRepository(db).getRigClaudeManagedBlockFile(rigId), row?.guidance_file ?? null) : null;
  let seatSkills: Array<{ id: string; description: string; file: string }> = [];
  let seatSkillsFromRecord = false;
  let seatSkillsFolderMissing = false;
  try {
    let paths = seatSkillPathsForNode(db, detail.nodeId);
    // Taken down, a seat's plugin (or catalog) is gone, so its storage isn't found the ordinary way; the record of what its start
    // wrote stays where the storage was.
    if (!paths && (runtime === "claude-code" || runtime === "codex")) {
      const kept = seatSkillPaths({ rigId, logicalId, storageKey: seatStorageKey(db, detail.nodeId), runtime });
      if (fs.existsSync(kept.projectionsPath)) paths = kept;
    }
    if (paths) {
      const scan = scanSeatSkills(paths);
      seatSkills = scan.skills;
      // Taken down, a seat keeps only the record of the skills its start wrote: list those from their sources, so a stopped
      // seat isn't said to lack skills it gets at every start. Only when its skills folder is gone: a folder that's there with no
      // skill in it (or only refused ones) is what the seat has, and stays empty (#5439).
      // Only a seat that isn't running: a running one whose folder is gone lost its skills, and the record would hide that.
      if (seatSkills.length === 0 && scan.rejected.length === 0 && !fs.existsSync(paths.skillsRoot)) {
        if (detail.sessionStatus === "running" || detail.sessionStatus === "attached") seatSkillsFolderMissing = true;
        else { seatSkills = skillsFromProjectionRecord(paths); seatSkillsFromRecord = seatSkills.length > 0; }
      }
      if (runtime === "claude-code") {
        // A Claude seat reads its own skills through its seat plugin, listed as <plugin>:<skill>, its router among them.
        const router = resolveSeatSkillRouter(paths);
        const routerText = router.written ? defaultRead(router.path) : null;
        const parsed = routerText ? parseSkillFrontmatter(routerText) : null;
        if (parsed?.ok) seatSkills.unshift({ id: router.id, description: String(parsed.frontmatter.description), file: router.path });
        let plugin = "openrig";
        try { const m = JSON.parse(fs.readFileSync(paths.pluginManifestPath, "utf8")) as { name?: unknown }; if (typeof m.name === "string" && m.name) plugin = m.name; } catch { /* the default name */ }
        seatSkills = seatSkills.map((sk) => ({ ...sk, id: `${plugin}:${sk.id}` }));
      }
    }
  } catch { /* no seat storage: none listed */ }
  const records = managedBlockRecords(db);
  return buildSeatContext({
    rigId, rigName: detail.rigName, logicalId, session: detail.canonicalSessionName ?? null, runtime, cwd,
    blockDecision: (file, blockId, source) => {
      const d = decideManagedBlock((opts.read ?? defaultRead)(file) ?? "", blockId, source, records, file, { unrecorded: "refresh" });
      return { standing: d.standing, write: d.write };
    },
    ...(runtime === "codex" && !row?.guidance_file && codexMayTakeLaunchInstructions(db, detail.nodeId) ? { guidanceMayBeLaunchInstructions: true } : {}),
    launchedAt: row ? lastStartedAt(db, detail.nodeId, row.created_at) : null,
    guidanceFile,
    // A seat started before an upgrade recorded the OLD install's paths: re-anchored as every delivery consumer reads them (#5439),
    // so "What it was told" names, and a repair writes, the running install's file, never a removed install's.
    startupFiles: parseJson<ResolvedStartupFile[]>(row?.resolved_files_json, []).map((f) => reanchorBuiltinStartupFile(f, opts.assetsRoot ?? OPENRIG_ASSETS_ROOT)),
    startupActions: parseJson(row?.startup_actions_json, []),
    projectionEntries: parseJson(row?.projection_entries_json, []),
    seatSkills,
    ...(seatSkillsFromRecord ? { seatSkillsFromRecord } : {}),
    ...(seatSkillsFolderMissing ? { seatSkillsFolderMissing } : {}),
    assetsRoot: opts.assetsRoot ?? OPENRIG_ASSETS_ROOT,
    ...(opts.home ? { home: opts.home } : {}),
    ...(runtimeHome ? { runtimeHome } : {}),
    ...(opts.read ? { read: opts.read } : {}),
  });
}
