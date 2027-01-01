// The daemon side of `rig context check`: run the check for a seat or a whole rig over the same pieces the view shows,
// keep each repair it finds, and apply one when a person accepts it.
//
// Repairs are kept as small JSON records under $OPENRIG_HOME/state/context-repairs/<id>.json. Applying one is the only
// write: it refuses a file outside what a repair may touch, or one that changed since the check read it, writes the one
// line, and checks the seat again so the answer says whether the gap is gone. The seat's running agent keeps the context it
// started with; the result says so and names the seat to restart.
import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import type { ContextPackLibraryService } from "./context-packs/context-pack-library-service.js";
import { resolveLibraryAddress } from "./context-packs/library-address.js";
import { parseManifest } from "./context-packs/manifest-parser.js";
import { isShippedOpenRigPath } from "./builtin-startup-files.js";
import { checkSeatContext, type CheckEnv, type ContextFinding, type ContextRepair, type SeatCheck } from "./context-check.js";
import { OPENRIG_ASSETS_ROOT, OPENRIG_SPECS_ROOT, readSeatContext, type SeatContext } from "./seat-context.js";
import { traceTopologyChain } from "./topology-trace.js";
import { getOpenRigHome } from "../openrig-compat.js";
import type { EventBus } from "./event-bus.js";
import { SettingsStore, resolveLegacyTopologyRigsRoot } from "./user-settings/settings-store.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";

/** How a repair's `by` came (A1): with the operator's token; named by a client on this machine (a seat's own header, which this daemon
 *  doesn't check against the seat); a person's answer on its Needs you card; or with no operator token configured, unverified. A local
 *  caller may act on another seat's repair (a trusted room): the record says so as attribution, never as that seat's own act. */
export type RepairVia = "operator-token" | "local-client" | "needs-you" | "unverified";

export interface StoredRepair extends ContextRepair {
  /** When the change reaches the seat, in a person's words (takesEffect): the card says what the CLI and Studio say. */
  takesEffect?: string;
  /** The same as a fact, so the card and Studio don't read it from the words: "next-start" (a file the runtime reads at every start)
   *  or "rig-up" (a block's source, which only a launch or restore writes in). */
  effectAt?: "next-start" | "rig-up";
  rigId: string;
  logicalId: string;
  session?: string | null;
  findingId: string;
  message: string;
  createdAt: string;
  /** Set when it was applied: when, by whose accept, and whether the check afterwards still found the gap. `by` is attribution (the name the
   *  caller gave), never an established identity; `via` says how that name came (A1). */
  applied?: { at: string; by: string | null; via?: RepairVia | null; gone: boolean };
  /** Set when a person put the line back (undoRepair); `applied` is then cleared. */
  undone?: { at: string; by: string | null; via?: RepairVia | null };
  /** The finding's kind (a dead path, a context reference that doesn't load), for the card's title. */
  kind?: string;
  /** Set when an Accept didn't apply it: when, and Core's reason, so the card's receipt can say why. Cleared when it's applied. */
  refused?: { at: string; code?: string; message: string };
}

export interface CheckDeps {
  db: Database.Database;
  library?: Pick<ContextPackLibraryService, "list" | "getByRef" | "resolveFileWithinPack"> | null;
  topologyRoot?: string | null;
  legacyRigsRoot?: string | null;
  openrigHome?: string;
  assetsRoot?: string;
  /** The rigs OpenRig ships, whose files a repair never changes either. */
  specsRoot?: string;
  home?: string;
  now?: () => Date;
  /** Tests only: called at the moments another writer could change the file (A2/A3): "staged" (a write's new text is staged, before its
   *  revision check and rename) and "applied" (an apply's change is made, before its record is written). */
  moment?: (at: "staged" | "applied", file: string) => void;
}

const REPAIR_ID = /^[0-9a-f]{16}$/;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function repairsDir(openrigHome: string = getOpenRigHome()): string {
  return nodePath.join(openrigHome, "state", "context-repairs");
}

/** Resolve a ref the way `rig context get` does: an address with '#', an exact pack ref, a file in a pack, or a pack by name. */
export function libraryResolver(lib: CheckDeps["library"]): CheckEnv["resolveLibrary"] {
  return (ref: string, verb: "get" | "profile" = "get") => {
    if (!lib) return { ok: false, message: "this daemon has no context library to check it against." };
    // `rig context profile` composes from a pack's atoms, as its route refuses a pack without them (no_atoms).
    const composable = (entry: { sourcePath: string; relativePath: string }): { ok: true } | { ok: false; message: string } => {
      if (verb !== "profile") return { ok: true };
      try {
        const m = parseManifest(fs.readFileSync(nodePath.join(entry.sourcePath, "manifest.yaml"), "utf8"), entry.sourcePath);
        return m.atoms && m.atoms.length > 0 ? { ok: true } : { ok: false, message: `pack '${entry.relativePath}' declares no atoms, so a profile has nothing to compose.` };
      } catch (e) { return { ok: false, message: `pack '${entry.relativePath}'s manifest can't be read: ${(e as Error).message}` }; }
    };
    if (!ref.includes("#")) {
      try { const e = lib.getByRef(ref); if (e) return composable(e); } catch { /* not a safe pack ref: try it as an address */ }
      if (!ref.includes("/")) {
        const byName = lib.list().filter((e) => e.name === ref || e.relativePath === ref);
        if (byName.length === 1) return composable(byName[0]!);
        if (byName.length > 1) return { ok: false, message: `more than one pack is named '${ref}'.`, candidates: byName.map((e) => e.relativePath), ambiguous: true };
        return { ok: false, message: `no context pack is named '${ref}'.`, candidates: lib.list().map((e) => e.relativePath).filter((r) => r.split("/").pop() === ref) };
      }
    }
    const r = resolveLibraryAddress(lib, ref);
    if (r.ok) return { ok: true };
    const message = r.body.error === "pack_not_found" ? `no context pack holds '${ref.split("#")[0]}'.`
      : r.body.error === "file_not_in_pack" ? `its pack has no file by that name.`
      : r.body.error === "address_unresolved" ? `that heading isn't in the file.`
      : r.body.message;
    return { ok: false, message, ...(r.candidates ? { candidates: r.candidates } : {}) };
  };
}

/** The seat's ROUTING.yaml (sample tasks and the skill each should reach), from its topology folder. */
export function routingFileFor(deps: CheckDeps, rigName: string, logicalId: string): { path: string; text: string } | null {
  const [pod, member] = logicalId.split(".");
  if (!deps.topologyRoot || !pod || !member) return null;
  try {
    const level = traceTopologyChain({ topologyRoot: deps.topologyRoot, legacyRigsRoot: deps.legacyRigsRoot ?? undefined, rig: rigName, seat: `${pod}-${member}`, name: "ROUTING.yaml", altitudes: ["seat"] } as Parameters<typeof traceTopologyChain>[0]).levels[0];
    if (!level || level.source === "absent" || typeof level.content !== "string") return null;
    return { path: level.resolvedPath ?? level.path, text: level.content };
  } catch { return null; }
}

function envFor(deps: CheckDeps, ctx: SeatContext): CheckEnv {
  return {
    resolveLibrary: libraryResolver(deps.library ?? null),
    routingFile: routingFileFor(deps, ctx.seat.rigName, ctx.seat.logicalId),
    protectedRoots: [deps.assetsRoot ?? OPENRIG_ASSETS_ROOT, deps.specsRoot ?? OPENRIG_SPECS_ROOT],
    ...(deps.home ? { home: deps.home } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  };
}

function keep(deps: CheckDeps, ctx: SeatContext, findings: ContextFinding[]): void {
  const dir = repairsDir(deps.openrigHome);
  for (const f of findings) {
    if (!f.repair) continue;
    // The check's answer carries when it takes effect too, so Studio reads the fact (Build's read of #5439, N2).
    f.repair.effectAt = effectAt(ctx, f.repair.file);
    const record: StoredRepair = { ...f.repair, takesEffect: takesEffect(ctx, f.repair.file), effectAt: effectAt(ctx, f.repair.file), rigId: ctx.seat.rigId, logicalId: ctx.seat.logicalId, session: ctx.seat.session, findingId: f.id, kind: f.kind, message: f.message, createdAt: (deps.now?.() ?? new Date()).toISOString() };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = nodePath.join(dir, `${f.repair.id}.json`);
      // Each check writes the record again: the id stays the same for the same change, and the file's hash is current.
      fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    } catch { /* a repair that can't be kept is still shown; applying it says it isn't kept */ }
  }
}

export interface SeatCheckResult extends SeatCheck { context: { pieces: number; launchedAt: string | null } }

/** Check one seat. Null when the seat isn't on this daemon. */
export function checkSeat(deps: CheckDeps, rigId: string, logicalId: string): SeatCheckResult | null {
  const ctx = readSeatContext(deps.db, rigId, logicalId, { ...(deps.home ? { home: deps.home } : {}), ...(deps.assetsRoot ? { assetsRoot: deps.assetsRoot } : {}) });
  if (!ctx) return null;
  const check = checkSeatContext(ctx, envFor(deps, ctx));
  keep(deps, ctx, check.findings);
  return { ...check, context: { pieces: ctx.totals.pieces, launchedAt: ctx.launchedAt } };
}

/** Check every seat of a rig, in roster order. */
export function checkRig(deps: CheckDeps, rigId: string): SeatCheckResult[] {
  const nodes = deps.db.prepare("SELECT logical_id FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(rigId) as Array<{ logical_id: string }>;
  return nodes.map((n) => checkSeat(deps, rigId, n.logical_id)).filter((r): r is SeatCheckResult => r !== null);
}

export function readRepair(deps: Pick<CheckDeps, "openrigHome">, id: string): StoredRepair | null {
  if (!REPAIR_ID.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(nodePath.join(repairsDir(deps.openrigHome), `${id}.json`), "utf8")) as StoredRepair; } catch { return null; }
}

export type ApplyResult =
  | { ok: true; repair: StoredRepair; gone: boolean; recheck: SeatCheckResult | null; takesEffect: string }
  | { ok: false; code: "not_found" | "not_allowed" | "changed" | "line_moved" | "write_failed" | "not_recorded"; message: string; repair?: StoredRepair };

/** Which files a repair may change: the seat's own guidance file outside OpenRig's blocks, and startup or block sources that
 *  aren't built into OpenRig. Never a file in OpenRig's assets, never a link, never a file outside what the seat's context names. */
function allowedTarget(deps: CheckDeps, repair: StoredRepair, ctx: SeatContext): string | null {
  try { if (fs.lstatSync(repair.file).isSymbolicLink()) return "It is a link; a repair doesn't write through links."; } catch { return "The file isn't there now."; }
  // Where the write would land, through any linked folder above the file (a linked folder alone is fine: macOS's /tmp is one):
  // OpenRig's files are refused by where they are, not by the name the seat's context gives them, in any install on this machine.
  let real: string;
  try { real = fs.realpathSync(repair.file); } catch { return "The file isn't there now."; }
  const inside = (root: string, f: string) => { const rel = nodePath.relative(root, f); return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel)); };
  const realOf = (root: string) => { try { return fs.realpathSync(root); } catch { return root; } };
  for (const root of [deps.assetsRoot ?? OPENRIG_ASSETS_ROOT, deps.specsRoot ?? OPENRIG_SPECS_ROOT]) {
    if (inside(root, real) || inside(realOf(root), real)) return "It is built into OpenRig, which a repair never changes.";
  }
  if (isShippedOpenRigPath(real)) return "It is built into OpenRig, which a repair never changes.";
  const named = new Set<string>();
  for (const p of ctx.pieces) {
    if (p.kind === "seat-text" && p.file) named.add(p.file);
    if ((p.kind === "managed-block" || p.kind === "startup-text") && p.source.path) named.add(p.source.path);
    if (p.kind === "managed-block" && p.block?.kept && p.file) named.add(p.file);
  }
  if (!named.has(repair.file)) return "It isn't one of the files this seat's context comes from now.";
  if (insideRewrittenBlock(ctx, repair.file, repair.line)) return INSIDE_BLOCK;
  return null;
}

const INSIDE_BLOCK = "It is inside one of OpenRig's blocks, which a start rewrites from the block's source.";

/** Whether `line` of the seat's guidance file is inside a block a start rewrites: a repair there belongs in the block's source. A
 *  block a start keeps (a person's edit) persists as it stands, so a repair may change it there (decideManagedBlock keeps it edited). */
function insideRewrittenBlock(ctx: SeatContext, file: string, line: number): boolean {
  if (ctx.guidanceFile !== file) return false;
  return ctx.pieces.some((p) => p.kind === "managed-block" && p.file === file && p.lines && !p.block?.kept && line >= p.lines.start && line <= p.lines.end);
}

/** Apply a kept repair: the person's accept is the authority; the file's hash, the allow list and the line guard it. */
export function applyRepair(deps: CheckDeps, id: string, by: string | null = null, via: RepairVia | null = null): ApplyResult {
  const { changed, ...result } = applyRepairOnce(deps, id);
  if (!result.ok) return result;
  if (changed) deps.moment?.("applied", result.repair.file);
  const record = { ...result.repair, refused: undefined, applied: result.repair.applied ?? { at: (deps.now?.() ?? new Date()).toISOString(), by, via, gone: result.gone } };
  try {
    fs.writeFileSync(nodePath.join(repairsDir(deps.openrigHome), `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  } catch (e) {
    // Undo finds a change by its applied record (IyK-P): an apply whose record can't be kept would report a change that undo then calls
    // never applied. So the change this call made is taken back, and the answer says nothing changed.
    const why = (e as Error).message;
    if (!changed) return { ok: false, code: "not_recorded", message: `The change was already in ${result.repair.file}, but its record couldn't be kept (${why}), so undo can't find it.`, repair: result.repair };
    // Taken back only while the file is exactly what this apply wrote (A3): a matching line alone could be someone else's revision.
    let back: string | null = "the file changed after this repair wrote it";
    try {
      const now = fs.readFileSync(result.repair.file, "utf8");
      if (now === changed) {
        const lines = now.split("\n"); lines[result.repair.line - 1] = result.repair.before;
        const w = writeLines(result.repair.file, lines, now, deps.moment);
        back = w === "changed" ? "the file changed after this repair wrote it" : w;
      }
    } catch (r) { back = (r as Error).message; }
    return { ok: false, code: "not_recorded", repair: result.repair, message: back === null
      ? `This repair's record couldn't be kept (${why}), so its change was taken back. Nothing changed.`
      : `This repair's record couldn't be kept (${why}), and its change couldn't be taken back (${back}): line ${result.repair.line} of ${result.repair.file} has the repaired text.` };
  }
  return { ...result, repair: record };
}

/** changed: the text this call wrote (absent when it only found the change already there). */
function applyRepairOnce(deps: CheckDeps, id: string): ApplyResult & { changed?: string } {
  const repair = readRepair(deps, id);
  if (!repair) return { ok: false, code: "not_found", message: "That repair isn't kept on this machine. Run the check again for a current one." };
  const ctx = readSeatContext(deps.db, repair.rigId, repair.logicalId, { ...(deps.home ? { home: deps.home } : {}), ...(deps.assetsRoot ? { assetsRoot: deps.assetsRoot } : {}) });
  if (!ctx) return { ok: false, code: "not_found", message: "That repair's seat isn't on this daemon now.", repair };
  const refusal = allowedTarget(deps, repair, ctx);
  if (refusal) return { ok: false, code: "not_allowed", message: `This repair can't change ${repair.file}. ${refusal}`, repair };
  let text: string;
  try { text = fs.readFileSync(repair.file, "utf8"); } catch (e) { return { ok: false, code: "write_failed", message: `${repair.file} can't be read: ${(e as Error).message}`, repair }; }
  if (sha(text) !== repair.baseSha256) {
    const lines = text.split("\n");
    if (lines[repair.line - 1] === repair.after) {
      const recheck = checkSeat(deps, repair.rigId, repair.logicalId);
      return { ok: true, repair, gone: !stillThere(recheck, repair), recheck, takesEffect: takesEffect(ctx, repair.file) };
    }
    return { ok: false, code: "changed", message: `${repair.file} changed after the check read it, so this repair wasn't applied. Run the check again.`, repair };
  }
  const lines = text.split("\n");
  if (lines[repair.line - 1] !== repair.before) return { ok: false, code: "line_moved", message: `Line ${repair.line} of ${repair.file} isn't the line the check read. Run the check again.`, repair };
  lines[repair.line - 1] = repair.after;
  const failed = writeLines(repair.file, lines, text, deps.moment);
  if (failed === "changed") return { ok: false, code: "changed", message: `${repair.file} changed while this repair was being written, so it wasn't applied. Run the check again.`, repair };
  if (failed) return { ok: false, code: "write_failed", message: `${repair.file} can't be written: ${failed}`, repair };
  const recheck = checkSeat(deps, repair.rigId, repair.logicalId);
  return { ok: true, repair, gone: !stillThere(recheck, repair), recheck, takesEffect: takesEffect(ctx, repair.file), changed: lines.join("\n") };
}

/** Write `lines` to `file` in one step (a temporary file beside it, then a rename), keeping its mode, only while the file is still the text
 *  this write was made from (`read`): checked right before the rename, so a save in between is never overwritten (A2). "changed": the file
 *  changed, nothing was written. (The rename itself can't compare and swap: what's left is the moment between that check and the rename.) */
function writeLines(file: string, lines: string[], read: string, moment?: CheckDeps["moment"]): string | null | "changed" {
  const tmp = `${file}.context-repair-${process.pid}`;
  try {
    fs.writeFileSync(tmp, lines.join("\n"), { mode: fs.statSync(file).mode & 0o777 });
    moment?.("staged", file);
    if (fs.readFileSync(file, "utf8") !== read) { fs.rmSync(tmp, { force: true }); return "changed"; }
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    // A write or rename that failed leaves no temporary file beside the person's file.
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to take away */ }
    return (e as Error).message;
  }
}

export type UndoResult =
  | { ok: true; repair: StoredRepair; back: boolean; recheck: SeatCheckResult | null; takesEffect: string }
  | { ok: false; code: "not_found" | "not_applied" | "not_allowed" | "line_moved" | "write_failed" | "changed"; message: string; repair?: StoredRepair };

/** Put an applied repair's line back as it was, under the same rules as applying it, and check the seat again (`back`: the gap is
 *  found again). The line is found where the repair wrote it, or, if other edits moved it, as the only line with that text; anywhere
 *  else it refuses and says which line to put back by hand. A line already back reads as done. */
export function undoRepair(deps: CheckDeps, id: string, by: string | null = null, via: RepairVia | null = null): UndoResult {
  const repair = readRepair(deps, id);
  if (!repair) return { ok: false, code: "not_found", message: "That repair isn't kept on this machine." };
  if (!repair.applied) return { ok: false, code: "not_applied", message: "That repair hasn't been applied, so there's nothing to undo.", repair };
  // Every refusal from here on leaves an applied line in place, so each says how to put it back by hand.
  const handBack = `Put line ${repair.line} of ${repair.file} back by hand if it should be: ${repair.before}`;
  const ctx = readSeatContext(deps.db, repair.rigId, repair.logicalId, { ...(deps.home ? { home: deps.home } : {}), ...(deps.assetsRoot ? { assetsRoot: deps.assetsRoot } : {}) });
  if (!ctx) return { ok: false, code: "not_found", message: `That repair's seat isn't on this daemon now. ${handBack}`, repair };
  const refusal = allowedTarget(deps, repair, ctx);
  if (refusal) return { ok: false, code: "not_allowed", message: `This repair can't change ${repair.file}. ${refusal} ${handBack}`, repair };
  let text: string;
  try { text = fs.readFileSync(repair.file, "utf8"); } catch (e) { return { ok: false, code: "write_failed", message: `${repair.file} can't be read: ${(e as Error).message}. ${handBack}`, repair }; }
  const lines = text.split("\n");
  let at = lines[repair.line - 1] === repair.after ? repair.line - 1 : -1;
  if (at === -1) {
    const matches = lines.flatMap((l, i) => (l === repair.after ? [i] : []));
    if (matches.length === 1) at = matches[0]!;
    else if (lines[repair.line - 1] !== repair.before || matches.length > 1) {
      return { ok: false, code: "line_moved", message: `The repaired line isn't where it was, or isn't the only one like it, so it wasn't changed. ${handBack}`, repair };
    }
  }
  // Found elsewhere, the line is checked where it is now: never written inside a block a start rewrites.
  if (at !== -1 && at !== repair.line - 1 && insideRewrittenBlock(ctx, repair.file, at + 1)) {
    return { ok: false, code: "not_allowed", message: `This repair can't change ${repair.file}. The repaired line is now inside one of OpenRig's blocks, which a start rewrites from the block's source. ${handBack}`, repair };
  }
  if (at !== -1) {
    lines[at] = repair.before;
    const failed = writeLines(repair.file, lines, text, deps.moment);
    if (failed === "changed") return { ok: false, code: "changed", message: `${repair.file} changed while the line was being put back, so it wasn't changed. Undo again to try once more, or: ${handBack}`, repair };
    if (failed) return { ok: false, code: "write_failed", message: `${repair.file} can't be written: ${failed}. ${handBack}`, repair };
  }
  // The check first (it keeps the repairs it finds, this one again if the gap is back), then this record says it was undone.
  const recheck = checkSeat(deps, repair.rigId, repair.logicalId);
  const record: StoredRepair = { ...(readRepair(deps, id) ?? repair), applied: undefined, undone: { at: (deps.now?.() ?? new Date()).toISOString(), by, via } };
  try { fs.writeFileSync(nodePath.join(repairsDir(deps.openrigHome), `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 }); } catch { /* the line is back; only its record isn't */ }
  // Back: the check offers this same fix again (a finding's id names its line, which other edits may have moved).
  const back = recheck?.findings.some((f) => f.id === repair.findingId || (f.repair?.file === repair.file && f.repair.after === repair.after)) ?? false;
  return { ok: true, repair: record, back, recheck, takesEffect: takesEffect(ctx, repair.file) };
}

/** Whether the check still finds the gap a repair was for: the same finding, or a dead path on the line it changed (a finding's id names
 *  its path, so a repair whose new path is gone too, moved after the check, would otherwise read as fixed). */
function stillThere(recheck: SeatCheckResult | null, repair: StoredRepair): boolean {
  return recheck?.findings.some((f) => f.id === repair.findingId
    || (f.severity === "gap" && f.kind === "path" && f.at?.file === repair.file && f.at?.line === repair.line)) ?? false;
}

/** When a change to `file` reaches the seat: the seat's own guidance file (a kept block in it too) at its next start; a block's
 *  source when a launch or restore writes it in. */
function effectAt(ctx: SeatContext, file?: string): "next-start" | "rig-up" {
  return file && file === ctx.guidanceFile ? "next-start" : "rig-up";
}

function takesEffect(ctx: SeatContext, file?: string): string {
  const who = ctx.seat.session ?? ctx.seat.logicalId;
  // The seat's own guidance file is read by its runtime at every start, an in-place restart's too, and a running session may be
  // shown the change. A block's source reaches the seat only when a launch or a restore rewrites the block: an in-place restart
  // (rig seat restart) starts the same conversation again without reapplying the rig's startup files, so the old block stays.
  if (file && file === ctx.guidanceFile) {
    // A Claude seat's in-place restart does nothing when its plan finds nothing to change (claude-restart-in-place's
    // nothing_to_change), as after a guidance-file edit: --restart-anyway restarts it (a walk on a Linux test machine, 12-24).
    const anyway = ctx.seat.runtime === "claude-code" ? " --restart-anyway" : "";
    const restart = ctx.seat.session ? ` (rig seat restart ${ctx.seat.session} --keep-conversation${anyway} --reason "<why>")` : "";
    return `${who} reads the change for certain at its next start${restart}; its running session may or may not be shown it sooner.`;
  }
  const into = ctx.guidanceFile ? nodePath.basename(ctx.guidanceFile) : "startup";
  return `${who} keeps the context it started with until the rig is brought back up (rig down ${ctx.seat.rigName}, then rig up ${ctx.seat.rigName} --existing), which writes this change into its ${into}; rig seat restart keeps the old text.`;
}

/** The check's inputs on a running daemon: its database and context library, and the topology root from the user's settings. */
export function daemonCheckDeps(db: CheckDeps["db"], library: CheckDeps["library"]): CheckDeps {
  let topologyRoot: string | null = null;
  let legacyRigsRoot: string | null = null;
  try { topologyRoot = String(new SettingsStore().resolveOne("topology.root").value); legacyRigsRoot = resolveLegacyTopologyRigsRoot() ?? null; } catch { /* no topology: no ROUTING.yaml */ }
  return { db, library, topologyRoot, legacyRigsRoot };
}

// -- Needs you: a repair as a decision a person accepts --

export const ACCEPT_OPTION = "accept";
export const REPAIR_TAG = "context-repair";

/** The person's queue address: an entity id as given, or <id>@external. */
export function personDestination(person: string): string {
  return person.includes("@") ? person : `${person}@external`;
}

/** The create body for a Needs you card that asks a person to accept one repair: posted to /api/queue/create by the CLI or
 *  Studio. The diff is in its body; its evidence is the file it changes. */
export function repairAsk(deps: Pick<CheckDeps, "openrigHome">, id: string, person: string): { ok: true; create: Record<string, unknown> } | { ok: false; message: string } {
  const repair = readRepair(deps, id);
  if (!repair) return { ok: false, message: "That repair isn't kept on this machine. Run the check again for a current one." };
  if (repair.applied) return { ok: false, message: `That repair was applied at ${repair.applied.at}.` };
  const who = repair.session ?? repair.logicalId;
  // A card a person reads in seconds: what's wrong and the fix, the two lines before and after, and that it can be undone. The
  // commands and the full timing go below, for a terminal.
  const lines = repair.diff.trimEnd().split("\n").filter((l) => !/^(--- |\+\+\+ |@@ )/.test(l));
  // A record kept before effectAt existed reads from its words, as it was written.
  const ownFile = repair.effectAt ? repair.effectAt === "next-start" : /\b(reads the change for certain at its next start)\b/.test(repair.takesEffect ?? "");
  // Written in Needs you's card parts: the problem reads open (what's wrong, the two lines, that it can be undone); the facts (the
  // commands and the full timing, for a terminal) fold behind one click.
  const body = [
    `**The problem:** ${repair.message} ${repair.summary}`,
    "",
    "```diff",
    ...lines,
    "```",
    "",
    `${ownFile || !repair.takesEffect ? "It reads the change at its next start." : "It reads the change when its rig is next brought up."} You can undo it.`,
    "",
    `**The facts:** From a terminal, \`rig context repair apply ${id}\` applies it and \`rig context repair undo ${id}\` puts the line back. ${repair.takesEffect ?? `${who} reads it for certain at its next start.`}`,
  ].join("\n");
  return { ok: true, create: {
    destinationSession: personDestination(person),
    humanIntent: "decision",
    summary: `${repair.kind === "path" ? "Fix a dead link in" : repair.kind === "context-ref" ? "Fix a reference that doesn't load in" : "Fix"} what ${who.split("@")[0]} is told?`.slice(0, 200),
    body,
    humanQuestions: [{ id: "repair", question: `Apply this one-line change to ${nodePath.basename(repair.file)}?`, options: [
      { id: ACCEPT_OPTION, label: "Accept and apply it", recommended: true },
      { id: "not-now", label: "Not now" },
    ] }],
    // The file it changes, which the person can open (in Studio, in Files) to see the line in place.
    evidenceRef: repair.file,
    tags: [`${REPAIR_TAG}:${id}`],
  } };
}

/** File a repair as a Needs you card for a person, asked by the seat that sent it (its answer then wakes that seat), or by OpenRig
 *  itself when a person asked from Studio or a plain terminal. One card per repair while it is open: asking again returns it. */
export async function proposeRepair(
  deps: Pick<CheckDeps, "openrigHome">,
  queue: { create(input: never): Promise<{ qitemId: string }>; findOpenByTag?(tag: string): { qitemId: string; destinationSession?: string } | null },
  id: string, person: string, asker: string | null,
): Promise<{ ok: true; qitemId: string; existing: boolean; person: string } | { ok: false; message: string }> {
  const ask = repairAsk(deps, id, person);
  if (!ask.ok) return ask;
  const open = queue.findOpenByTag?.(`${REPAIR_TAG}:${id}`);
  // The open card may ask someone else than this request names: say whom it asks, never the person just named.
  if (open) return { ok: true, qitemId: open.qitemId, existing: true, person: (open.destinationSession ?? personDestination(person)).replace(/@external$/, "") };
  const created = await queue.create({ ...ask.create, sourceSession: asker ?? OPENRIG_SENDER, ...(asker ? {} : { wakeTrigger: "openrig" }), nudge: true } as never);
  return { ok: true, qitemId: created.qitemId, existing: false, person };
}

/** The person's latest answer to a repair card's question, wherever it was recorded: a click (humanAnswers), or their words relayed
 *  by an agent or answered directly on the relay path (the relay journal, newest last). `by` is the person the journal names (the
 *  queue admits a relay only when it's attributed to a person the ask went to); a click's person is the event's actor. */
export function repairAnswerOf(card: RepairCard): { optionId: string; by: string | null; relayedBy: string | null } | null {
  const click = card.humanAnswers?.repair;
  if (typeof click === "string") return { optionId: click, by: null, relayedBy: null };
  const j = card.relayedAnswers;
  const said = [...(j?.relays ?? []), ...(j?.directAnswers ?? []), ...(j?.corrections ?? [])]
    .filter((a) => a.questionId === "repair" && typeof a.optionId === "string").sort((a, b) => a.at.localeCompare(b.at));
  const last = said.at(-1);
  if (!last) return null;
  return { optionId: last.optionId!, by: last.by ?? null, relayedBy: last.recordedBy && last.recordedBy !== last.by ? last.recordedBy : null };
}

/** The repair id a queue row asks about, from its context-repair tag. */
export function repairIdOf(tags: readonly string[] | null | undefined): string | null {
  for (const t of tags ?? []) {
    const m = /^context-repair:([0-9a-f]{16})$/.exec(t);
    if (m) return m[1]!;
  }
  return null;
}

type AnswerOnRecord = { at: string; questionId: string | null; optionId?: string; by?: string; recordedBy?: string };
type RepairCard = { tags: string[] | null; humanAnswers?: Record<string, unknown> | null; replyTo?: string | null; destinationSession: string; state: string;
  relayedAnswers?: { relays?: readonly AnswerOnRecord[]; directAnswers?: readonly AnswerOnRecord[]; corrections?: readonly AnswerOnRecord[] } | null };
type RepairQueue = {
  getById(id: string): RepairCard | null;
  appendNotesIfLive(id: string, actor: string, notes: readonly string[]): number;
  update(input: { qitemId: string; actorSession: string; state: "done"; closureReason: string; resolution: string }): unknown;
};

/** When a person accepts a repair's card, from any surface (Studio, a terminal, a phone), the daemon applies it and notes the
 *  outcome on the card while it is live. "Not now" changes nothing. When OpenRig itself asked (a person proposed it from Studio
 *  or a plain terminal), the answer comes back to OpenRig as a row, which it closes with the outcome: nobody else owns it. A
 *  failure is logged and noted, never thrown. */
export function wireContextRepairAnswers(eventBus: Pick<EventBus, "subscribe">, queue: RepairQueue, deps: () => CheckDeps): () => void {
  const accepted = (card: RepairCard | null | undefined) => !!card && repairAnswerOf(card)?.optionId === ACCEPT_OPTION;
  // What an Accept did, by card, for the answer that comes back after it: a card closed by a relayed answer takes no more notes, and a
  // repair no longer kept here leaves no record to read the reason from. Kept only until that answer arrives.
  const outcomes = new Map<string, { note: string; why: string | null }>();
  return eventBus.subscribe((event) => {
    // A person's answer arrives as a click on the card (answer_recorded), or as their words relayed by an agent, which closes the card
    // with closureReason "relayed-answer" and keeps the answer in its relay journal, not in humanAnswers.
    const answered = (event.type === "queue.answer_recorded" && event.complete)
      || (event.type === "queue.updated" && event.toState === "done" && event.closureReason === "relayed-answer");
    if (answered) {
      const row = queue.getById(event.qitemId);
      const id = repairIdOf(row?.tags);
      if (!row || !id || !accepted(row)) return;
      let note: string;
      try {
        const answer = repairAnswerOf(row);
        const result = applyRepair(deps(), id, answer?.by ?? event.actorSession ?? null, "needs-you");
        if (!result.ok) {
          try {
            const file = nodePath.join(repairsDir(deps().openrigHome), `${id}.json`);
            const kept = readRepair(deps(), id);
            if (kept) fs.writeFileSync(file, `${JSON.stringify({ ...kept, refused: { at: new Date().toISOString(), code: result.code, message: result.message } }, null, 2)}\n`, { mode: 0o600 });
          } catch { /* the reason is still on the card */ }
        }
        note = result.ok
          ? `Applied repair ${id}${answer?.relayedBy && answer.by ? ` for ${answer.by} (their answer relayed by ${answer.relayedBy})` : ""}: ${result.repair.summary} ${result.gone ? "Checked again: that gap is gone." : "Checked again: the gap is still there."} ${result.takesEffect} To undo it: rig context repair undo ${id}.`
          : `Repair ${id} wasn't applied: ${result.message}`;
        outcomes.set(event.qitemId, { note, why: result.ok ? null : result.message });
      } catch (e) {
        note = `Repair ${id} wasn't applied: ${(e as Error).message}`;
        outcomes.set(event.qitemId, { note, why: (e as Error).message });
      }
      if (outcomes.size > 200) outcomes.delete(outcomes.keys().next().value!);
      try { queue.appendNotesIfLive(event.qitemId, OPENRIG_SENDER, [note]); } catch { /* the outcome is on the repair's record */ }
      console.info("[context-repair]", JSON.stringify({ qitemId: event.qitemId, repair: id, note: note.slice(0, 200) }));
      return;
    }
    if (event.type === "queue.created") {
      const qitemId = event.qitemId;
      // After the create's own write settles: closing it inside its announcement would nest a write in that one.
      void Promise.resolve().then(() => {
        const answer = queue.getById(qitemId);
        const card = answer?.replyTo ? queue.getById(answer.replyTo) : null;
        const id = repairIdOf(card?.tags);
        if (!answer || !card || !id || answer.state !== "pending") return;
        const outcome = outcomes.get(answer.replyTo!) ?? null;
        outcomes.delete(answer.replyTo!);
        // A seat proposed it: the answer is that seat's to act on, so it stays open and gets the outcome as a note.
        if (answer.destinationSession !== OPENRIG_SENDER) {
          if (accepted(card) && outcome) queue.appendNotesIfLive(qitemId, OPENRIG_SENDER, [outcome.note]);
          return;
        }
        const repair = readRepair(deps(), id);
        const resolution = !accepted(card) ? `Not now: repair ${id} wasn't applied, and nothing changed.`
          : repair?.applied ? `Accepted: repair ${id} was applied${repair.applied.gone ? ", and the gap is gone" : ", though the check still finds the gap"}.`
          // The why: a card a relayed answer closed takes no more notes, so this answer carries it.
          : outcome?.why ? `Accepted, but repair ${id} wasn't applied: ${outcome.why}`
          : repair?.refused?.message ? `Accepted, but repair ${id} wasn't applied: ${repair.refused.message}`
          : `Accepted, but repair ${id} wasn't applied: the card's history says why.`;
        queue.update({ qitemId, actorSession: OPENRIG_SENDER, state: "done", closureReason: "no-follow-on", resolution });
      }).catch((error) => {
        console.warn("[context-repair] answer row not closed", { qitemId, errorClass: error instanceof Error ? error.name : typeof error });
      });
    }
  });
}
