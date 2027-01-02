// What OpenRig tells a seat kept running across an upgrade, at its next managed restore.
//
// A kept seat runs the daemon's rig command from the daemon's start (seat-rig-links). OpenRig's own instruction blocks in
// its guidance file are refreshed at a managed restore, never under a running agent at a daemon upgrade: an exact resume
// puts back and refreshes OpenRig's unedited blocks before the harness starts (restore-guidance), and a Claude managed
// compaction does the same just before /compact, so the compacted conversation reloads them. An edited block is kept and
// named, by OpenRig's record of writing it. A saved skill copy stays saved (on_restore keep_saved); one whose source has
// moved on is named with the command that takes today's.
//
// What changed is told to the seat once, line by line: in the post-compaction restore prompt for a compaction, else as a
// queue row from OpenRig (`noticeSeatFreshness`). Each line is recorded as told only once it reached the seat (the row
// exists, or the restore request carrying it was delivered), so a daemon restart or a later restore with nothing new sends
// nothing, and a line that stays true (a block kept because it was edited) isn't told again, while each rewrite of
// OpenRig's blocks is. A resumed Codex conversation
// keeps the instructions it started with, whatever a resume passes it, so a Codex seat's notice points to a file in its own
// storage holding OpenRig's current blocks for it, a block someone edited as they left it (`writeCodexSeatBlocks`). A new
// Codex conversation's launch writes that file too, as the blocks the conversation starts with, and records it as told
// (`codexSeatConversationStarted`): an exact restore points to the file only once it differs from what the seat has, and
// names the blocks that changed. An exact
// resume also tells a compaction's updated blocks whose restore request never reached the seat. Nothing here refuses, delays or fails a
// restore: a failure is a note.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { applySeatSkillsLineRule, lstatLinkInfo, putBackSeatGuidance, readNodeStartupSnapshot, seatGuidance } from "./restore-guidance.js";
import type { NodeStartupSnapshot } from "./types.js";
import { daemonRigCli, seatRigCliState } from "./seat-rig-cli.js";
import { managedBlockBodyHash, managedBlockRecords, type ManagedBlockRecords } from "./managed-block-records.js";
import { findManagedBlocks, managedBlockStanding, managedBlockText } from "./managed-blocks.js";
import { insideSeatStorage, seatSkillPaths, seatSkillsBehindSource, seatSkillsHeldDigest, type SeatSkillPaths } from "./seat-skill-storage.js";
import { seatStorageKey } from "./seat-storage-key.js";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";

/** The first words of a seat freshness notice. */
export const SEAT_FRESHNESS_LINE = "OpenRig: what OpenRig keeps for this seat changed since this conversation began.";
/** A stable marker on the notice row, as OpenRig's other notices carry one. */
export const SEAT_FRESHNESS_TAG = "openrig-notice:seat-freshness";

/** What changed for one seat, as far as OpenRig did it. Every part is optional; with none there is nothing to tell. */
export interface SeatFreshnessChange {
  /** The seat's guidance file, the OpenRig blocks in it that now hold other text than OpenRig last wrote there, and the
   *  notes for blocks kept as they are. A block merely put back as it was isn't news. */
  guidance?: { file: string; updated: string[]; kept: string[] };
  /** A Codex seat: the file in its own storage holding OpenRig's current blocks for it. */
  codexBlocksFile?: string;
  /** The blocks in that file that read otherwise than in what the seat has (what its conversation began with, or the file a
   *  notice last pointed it to). Empty when that's unknown. */
  codexBlocksChanged?: string[];
  /** Skill folders holding OpenRig's saved copy of a source that has changed since (`seatSkillsBehindSource`). */
  skillsBehind?: string[];
  /** The seat's rig command moved to the daemon's when the daemon started (its launch recorded another one). */
  rig?: { from: string; to: string; version: string | null };
}

/** The notice's lines for a seat, or empty when there's nothing to tell. `session` is the seat's own session name. */
export function seatFreshnessLines(change: SeatFreshnessChange, session: string): string[] {
  const lines: string[] = [];
  const g = change.guidance;
  if (g && g.updated.length > 0) {
    lines.push(`${UPDATED_LINE}${g.updated.join(", ")} in ${g.file} to the OpenRig installed now; read them there.`);
  }
  // Only the notes that say a block was left as it is (keptGuidanceSeatLine's kinds), not the repair's own bookkeeping.
  const kept = (g?.kept ?? []).filter((note) => /^guidance_block_(edited|may_be_stale|record_unreadable|markers_damaged): /.test(note));
  if (g && kept.length > 0) lines.push(`- Left as they are (OpenRig never overwrites an edit): ${kept.join("; ")}.`);
  if (change.codexBlocksFile) lines.push(codexFileLine(change.codexBlocksFile, change.codexBlocksChanged));
  if (change.rig) {
    lines.push(`- Your rig command is now ${change.rig.version ? `rig ${change.rig.version}` : "the daemon's"} at ${change.rig.to} (it was ${change.rig.from}): the daemon pointed this home's seat rig links at its own CLI when it started.`);
  }
  if (change.skillsBehind && change.skillsBehind.length > 0) {
    lines.push(`${SKILLS_LINE}${change.skillsBehind.join(", ")}. Your saved copies stay as they are; \`rig skill loadout --seat ${session} --apply\` takes today's copy of each skill folder (an edited copy is kept). A skill installed as a single file isn't brought up that way: the command names it and keeps its copy.`);
  }
  return noticeOf(lines);
}

/** The notice's last line. */
const WHATS_NEW_LINE = "- What changed in this release: `rig context get reference/whats-new.md`.";
/** How the Codex file's line begins: its key also covers what the file holds. */
const CODEX_FILE_LINE = "- OpenRig's current blocks for this seat are in ";
/** What the Codex file's line says after the file. Its key ends here: the blocks it names after this say what changed, and
 *  what the file holds is in the key already. */
const CODEX_FILE_READ = ". A resumed Codex conversation keeps the instructions it started with, so read that file now; where it differs from your start instructions, follow the file.";
/** The Codex file's line, naming the blocks that changed when OpenRig knows what the seat had. */
function codexFileLine(file: string, changed: readonly string[] = []): string {
  return `${CODEX_FILE_LINE}${file}${CODEX_FILE_READ}${changed.length > 0 ? ` Blocks that changed: ${changed.join(", ")}.` : ""}`;
}
/** How the updated-blocks line begins: the one line a later evaluation can't compute again, since the blocks are current. */
const UPDATED_LINE = "- OpenRig updated its blocks ";
/** How the skills line begins: its key also covers the copies the seat holds. */
const SKILLS_LINE = "- Skills whose source changed since OpenRig copied them for this seat: ";
/** A notice around its body lines, or nothing without any. */
const noticeOf = (body: readonly string[]): string[] => (body.length > 0 ? [SEAT_FRESHNESS_LINE, ...body, WHATS_NEW_LINE] : []);
/** A notice's body lines: what it tells, without its first line and What's new. */
const bodyOf = (lines: readonly string[]): string[] => lines.filter((line) => line.trim() !== "" && line !== SEAT_FRESHNESS_LINE && line !== WHATS_NEW_LINE);

/** Where a seat's notice record lives: beside its skills, in the storage OpenRig keeps for the seat. */
export function seatFreshnessRecordPath(paths: Pick<SeatSkillPaths, "root">): string {
  return path.join(paths.root, "freshness-notice.json");
}

export type SeatFreshnessNotice = "sent" | "unchanged" | "nothing" | "failed";

/** What a line's key covers besides its text: for the Codex file's line what the file holds (and not the blocks it names
 *  as changed), and for the skills line the copies the seat holds (`seatSkillsHeldDigest`), so a changed file, or a skill
 *  behind again after the seat took today's copy, is told again while the line reads the same. */
interface LineKeys { codexFile?: string; skills?: string }
const lineKey = (line: string, keys: LineKeys = {}): string => {
  const codexFile = line.startsWith(CODEX_FILE_LINE);
  const keyed = codexFile && line.includes(CODEX_FILE_READ) ? line.slice(0, line.indexOf(CODEX_FILE_READ) + CODEX_FILE_READ.length) : line;
  return createHash("sha256").update(`${keyed}\n\0${codexFile ? keys.codexFile ?? "" : line.startsWith(SKILLS_LINE) ? keys.skills ?? "" : ""}`).digest("hex");
};

/** The seat's record: the keys of the lines it was told, and the lines a compaction carries that haven't reached it yet. */
/** `pendingSkills`: the skills key (seatSkillsHeldDigest) the pending lines' skills line was built with, so delivering it
 *  marks the copies it named as told, not copies an apply put in place after it was built. */
interface FreshnessRecord { told: string[]; pending: string[]; pendingSkills?: string }

function readFreshnessRecord(paths: Pick<SeatSkillPaths, "root">): FreshnessRecord {
  try {
    const record = JSON.parse(fs.readFileSync(seatFreshnessRecordPath(paths), "utf8")) as Partial<FreshnessRecord>;
    const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
    return { told: strings(record.told), pending: strings(record.pending),
      ...(typeof record.pendingSkills === "string" ? { pendingSkills: record.pendingSkills } : {}) };
  } catch { return { told: [], pending: [] }; }
}

/** Best effort: without the record a later restore may tell a line once more. */
function writeFreshnessRecord(paths: Pick<SeatSkillPaths, "root">, record: FreshnessRecord): void {
  try {
    const recordPath = seatFreshnessRecordPath(paths);
    fs.mkdirSync(paths.root, { recursive: true });
    const scratch = `${recordPath}.${process.pid}.tmp`;
    // Told keys are kept to lines still true (untoldOf); the cap only bounds a record that grows anyway.
    fs.writeFileSync(scratch, `${JSON.stringify({ told: [...new Set(record.told)].slice(-500), pending: record.pending,
      ...(record.pendingSkills && record.pending.length > 0 ? { pendingSkills: record.pendingSkills } : {}), at: new Date().toISOString() })}\n`);
    fs.renameSync(scratch, recordPath);
  } catch { /* best effort */ }
}

/** What the seat wasn't told of `body` (the lines true now), and its told keys kept to those lines: a line that stopped
 *  being true is forgotten, so when it comes back true it's news again. A line that stays true stays told. An
 *  updated-blocks line is never a repeat: it's computed only when OpenRig has just rewritten those blocks (an undelivered
 *  attempt's comes back through pending, not as fresh), so a second upgrade's rewrite is told even with no restore or
 *  compaction between the two. */
function untoldOf(record: FreshnessRecord, body: readonly string[], keys?: LineKeys): { untold: string[]; stillTold: string[] } {
  const current = new Set(body.map((line) => lineKey(line, keys)));
  const stillTold = record.told.filter((told) => current.has(told));
  const told = new Set(stillTold);
  return { untold: body.filter((line) => line.startsWith(UPDATED_LINE) || !told.has(lineKey(line, keys))), stillTold };
}

/** Record that each body line of `lines` reached the seat (a row it holds, or a restore request delivered to it). */
export function markSeatFreshnessTold(paths: Pick<SeatSkillPaths, "root">, lines: readonly string[], keys?: LineKeys): void {
  const record = readFreshnessRecord(paths);
  const body = bodyOf(lines);
  writeFreshnessRecord(paths, { told: [...record.told, ...body.map((line) => lineKey(line, keys))], pending: record.pending.filter((line) => !body.includes(line)),
    ...(record.pendingSkills ? { pendingSkills: record.pendingSkills } : {}) });
}

/**
 * Tell a seat what changed as a queue row from OpenRig with the queue's own durable wake: only the lines it wasn't told
 * already, and nothing when there are none. The lines are recorded only after the row exists, so when it can't be created
 * the lines still true are tried again at the next restore; an updated-blocks line isn't, since the blocks are current by
 * then. A told line that stopped being true is forgotten either way, so it's news when it comes back. Never throws.
 */
export async function noticeSeatFreshness(deps: {
  lines: string[];
  /** What the lines point to, when it can change while they don't (the Codex file's content). */
  key?: string;
  /** The skill copies the seat holds (`seatSkillsHeldDigest`), so a skill behind again after it took today's copy is news. */
  skillsKey?: string;
  destinationSession: string;
  /** The seat's storage, where the record lives. */
  paths: Pick<SeatSkillPaths, "root">;
  /** Pending lines among `lines` (a compaction's updated blocks whose restore request never reached the seat): they leave
   *  pending only once the row exists. */
  delivers?: readonly string[];
  create: (row: { sourceSession: string; destinationSession: string; summary: string; body: string; tags: string[]; wakeTrigger: "openrig" }) => Promise<{ qitemId: string }>;
}): Promise<SeatFreshnessNotice> {
  const keys: LineKeys = { codexFile: deps.key, skills: deps.skillsKey };
  const record = readFreshnessRecord(deps.paths);
  const lines = bodyOf(deps.lines);
  const { untold, stillTold } = untoldOf(record, lines, keys);
  if (untold.length === 0) {
    // A compaction's pending lines and the skills key they were built with stay as they are.
    if (stillTold.length !== record.told.length) writeFreshnessRecord(deps.paths, { ...record, told: stillTold });
    return lines.length === 0 ? "nothing" : "unchanged";
  }
  const body = [...noticeOf(untold), "", "Read what changed, adjust your work if it affects it, then mark this row done."].join("\n");
  try {
    await deps.create({ sourceSession: OPENRIG_SENDER, destinationSession: deps.destinationSession, summary: SEAT_FRESHNESS_LINE,
      body, tags: [SEAT_FRESHNESS_TAG], wakeTrigger: "openrig" });
  } catch {
    // Nothing new is told, but the told lines that stopped being true are forgotten as on success, read again as below; a
    // compaction's pending lines and their skills key stay as they are.
    const now = readFreshnessRecord(deps.paths);
    const { stillTold: kept } = untoldOf(now, lines, keys);
    if (kept.length !== now.told.length) writeFreshnessRecord(deps.paths, { ...now, told: kept });
    return "failed";
  }
  // Read again: a compaction or a delivery for this seat may have written the record while the row was created. The pending
  // lines this row carried are told now; any other pending line, and the skills key it was built with, stay.
  const now = readFreshnessRecord(deps.paths);
  const delivered = new Set(deps.delivers ?? []);
  writeFreshnessRecord(deps.paths, { ...now, told: [...untoldOf(now, lines, keys).stillTold, ...untold.map((line) => lineKey(line, keys))],
    pending: now.pending.filter((line) => !delivered.has(line)) });
  return "sent";
}

/** The file in a Codex seat's own storage that holds OpenRig's current blocks for it. */
export function codexSeatBlocksPath(paths: Pick<SeatSkillPaths, "root">): string {
  return path.join(paths.root, "openrig-guidance.md");
}

/**
 * Write OpenRig's current blocks for a Codex seat to its own storage: each managed block its saved startup selection names,
 * in OpenRig's markers, as the seat should run it now. That's the source as it reads now (re-anchored to the running
 * install), except where the repair before the resume left the seat's block as it is: one someone edited, or one OpenRig
 * has no record of writing (`records`; without them every block that differs from its source counts so) goes in as the
 * guidance file holds it, and one whose markers lost their pair is left out. So the file never tells the seat to follow
 * text the repair declined to put in place. The seat-skills line's block only with the person's yes (`seatSkillsLineYes`),
 * as a restore puts it back. Returns the file and a digest of what it holds, and, when the file was there before, a digest
 * of what it held and the blocks that read otherwise now; null when there's no saved selection or no block reads. Never
 * throws.
 */
export function writeCodexSeatBlocks(input: { startupCtx: NodeStartupSnapshot | null; cwd: string | null | undefined;
  paths: Pick<SeatSkillPaths, "root">; seatSkillsLineYes?: boolean; records?: ManagedBlockRecords }):
  { file: string; sha256: string; previous?: { sha256: string; changed: string[] } } | null {
  try {
    const selected = seatGuidance(input.startupCtx, input.cwd, null, fs.existsSync, (file) => fs.readFileSync(file, "utf8"));
    if (!selected) return null;
    const guidance = applySeatSkillsLineRule(selected, input.seatSkillsLineYes === true).guidance;
    // The seat's guidance file as the repair left it.
    const held = ((): string | null => {
      try { return fs.existsSync(guidance.targetPath) ? fs.readFileSync(guidance.targetPath, "utf8") : null; } catch { return null; }
    })();
    const blocks = guidance.items.flatMap((item): Array<{ id: string; text: string }> => {
      if (item.unresolved) return [];
      let source: string;
      try { source = fs.readFileSync(item.sourcePath, "utf8"); } catch { return []; }
      if (held !== null) {
        let recorded: string | undefined;
        try { recorded = input.records?.get(guidance.targetPath, item.blockId); } catch { recorded = undefined; }
        // The same standing the repair decides by (managedBlockStanding): an edited or unrecorded block stays the seat's own.
        const standing = managedBlockStanding(held, item.blockId, source, recorded, managedBlockBodyHash);
        if (standing === "edited" || standing === "unrecorded") {
          return findManagedBlocks(held, item.blockId).blocks.map((block) => ({ id: item.blockId, text: held.slice(block.start, block.end) }));
        }
        if (standing === "damaged") return [];
      }
      return [{ id: item.blockId, text: managedBlockText(item.blockId, source) }];
    });
    if (blocks.length === 0) return null;
    const file = codexSeatBlocksPath(input.paths);
    const text = `${["# OpenRig's current blocks for this seat", "",
      "OpenRig writes this file when this seat's conversation starts and at each managed restore. It holds OpenRig's blocks for this seat as they stand now (a block someone edited stays as they left it), and supersedes the OpenRig blocks in the instructions this conversation started with.",
      "", ...blocks.map((block) => block.text)].join("\n")}\n`;
    // What the file held before this write: the blocks the conversation started with, or those a restore wrote since.
    const before = ((): string | null => {
      try { return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null; } catch { return null; }
    })();
    fs.mkdirSync(input.paths.root, { recursive: true });
    const scratch = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(scratch, text);
    fs.renameSync(scratch, file);
    const digest = (content: string) => createHash("sha256").update(content).digest("hex");
    // A block reads otherwise when its text in the file (every copy, in order) isn't what it was, or it wasn't there.
    const blockText = (content: string, id: string) => findManagedBlocks(content, id).blocks.map((block) => content.slice(block.start, block.end)).join("\n");
    return { file, sha256: digest(text), ...(before !== null ? { previous: { sha256: digest(before),
      changed: [...new Set(blocks.map((block) => block.id))].filter((id) => blockText(before, id) !== blockText(text, id)) } } : {}) };
  } catch { return null; }
}

/**
 * A Codex seat's new conversation (a fresh launch, never a resume or a fork): write OpenRig's blocks for the seat to its
 * own storage (`writeCodexSeatBlocks`), which are the blocks that conversation starts with, and start the seat's record
 * over with the file's line as told: the new conversation was told nothing else. An exact restore then tells the seat only
 * what changed since its conversation began, naming the blocks, and one with nothing changed sends nothing. A conversation
 * with no such record (started before OpenRig recorded this, or forked from another, or one whose storage a link leads
 * to, where nothing is written) is told the file once, at its first exact restore, since what it started with is unknown.
 * Never throws.
 */
export function codexSeatConversationStarted(deps: { db: Pick<Database.Database, "prepare"> },
  seat: { nodeId: string; cwd: string | null | undefined; seatSkillsLineYes: boolean }): void {
  try {
    const node = seatPathsOf(deps.db, seat.nodeId, "codex");
    if (!node) return;
    // A launch writes nothing through a link on the way to the seat's storage, as for its skills and catalog.
    if (!insideSeatStorage(node.paths.root, codexSeatBlocksPath(node.paths)) || !insideSeatStorage(node.paths.root, seatFreshnessRecordPath(node.paths))) return;
    const written = writeCodexSeatBlocks({ startupCtx: readNodeStartupSnapshot(deps.db, seat.nodeId), cwd: seat.cwd ?? node.cwd, paths: node.paths,
      seatSkillsLineYes: seat.seatSkillsLineYes, records: managedBlockRecords(deps.db) });
    // Without blocks there's no file to record; an earlier conversation's record still goes, since this one wasn't told it.
    if (!written && !fs.existsSync(seatFreshnessRecordPath(node.paths))) return;
    writeFreshnessRecord(node.paths, { told: written ? [lineKey(codexFileLine(written.file), { codexFile: written.sha256 })] : [], pending: [] });
  } catch { /* best effort: without the record, the first exact restore tells the file once */ }
}

/**
 * A Claude seat's managed compaction, just before /compact: put back and refresh OpenRig's unedited blocks in its guidance
 * file from its saved startup selection (re-anchored to the running install), as an exact resume and a handover do, so the
 * compacted conversation reloads the current text. An edited block is kept and named. Never throws.
 */
export function refreshSeatGuidanceBeforeCompaction(input: {
  db: Database.Database;
  nodeId: string;
  cwd: string | null | undefined;
  claudeManagedBlockFile: string | null | undefined;
  seatSkillsLineYes: boolean;
}): SeatFreshnessChange["guidance"] | undefined {
  try {
    const result = putBackSeatGuidance({
      startupCtx: readNodeStartupSnapshot(input.db, input.nodeId), cwd: input.cwd, claudeManagedBlockFile: input.claudeManagedBlockFile,
      seatSkillsLineYes: input.seatSkillsLineYes, linkInfo: lstatLinkInfo, records: managedBlockRecords(input.db),
      fs: { exists: fs.existsSync, readFile: (file) => fs.readFileSync(file, "utf8"), writeFile: (file, content) => fs.writeFileSync(file, content, "utf8"),
        mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }) },
    });
    return result.repair ? { file: result.repair.targetPath, updated: result.repair.updated, kept: result.repair.kept } : undefined;
  } catch { return undefined; }
}

/** A Claude seat's rig command, moved by the daemon's start: its launch recorded a seat link to another CLI, and that link
 *  now leads to the daemon's (seat-rig-cli reads the link as it is). Undefined otherwise, including when it can't tell. */
export function seatRigMove(launch: { rigCli?: string | null; rigVia?: string | null; rigPath?: string | null } | null | undefined): SeatFreshnessChange["rig"] {
  try {
    if (!launch?.rigCli || (launch.rigVia && launch.rigVia !== "seat-link")) return undefined;
    const daemon = daemonRigCli();
    if (!daemon.cli || launch.rigCli === daemon.cli) return undefined;
    const state = seatRigCliState({ seat: { logicalId: "", rigName: "", runtime: "claude-code" },
      launchRig: { rigCli: launch.rigCli, rigVia: "seat-link", ...(launch.rigPath ? { rigPath: launch.rigPath } : {}) },
      daemonCli: daemon.cli, openrigHome: daemon.openrigHome });
    return state.state === "current" ? { from: launch.rigCli, to: daemon.cli, version: state.version } : undefined;
  } catch { return undefined; }
}

/**
 * After an exact resume of a Claude or Codex seat: tell it once what OpenRig changed for it since its conversation began (the
 * blocks the repair before its launch refreshed or kept, its rig command, skills behind their source), and for a Codex seat
 * write OpenRig's current blocks to its own storage and point to them. A managed compaction's updated-blocks line whose
 * restore request never reached the seat is told here too: the repair finds those blocks current, so only the seat's record
 * still has it, and it leaves the record only once the row exists. Never throws.
 */
export async function tellRestoredSeat(deps: {
  create: Parameters<typeof noticeSeatFreshness>[0]["create"];
  /** The seat's last Claude launch record (its rig command), for a Claude seat: the last one before `launchedSessionId`'s, the
   *  resumed process's own, which already names the daemon's CLI. */
  claudeLaunch?: (nodeId: string, launchedSessionId?: string) => { rigCli?: string | null; rigVia?: string | null; rigPath?: string | null } | null | undefined;
  /** OpenRig's record of the guidance blocks it wrote, so a Codex seat's blocks file keeps a block someone edited. */
  records?: ManagedBlockRecords;
}, input: { rigId: string; nodeId: string; logicalId: string; runtime: string | null; sessionName: string; startupCtx: NodeStartupSnapshot | null;
  /** The seat's storage key when it isn't its logical id (a renamed seat keeps its storage there). */
  storageKey?: string;
  cwd: string | null | undefined; guidance?: SeatFreshnessChange["guidance"]; launchedSessionId?: string;
  /** Whether the person answered yes to the seat-skills line (the Codex blocks file holds its block only then). */
  seatSkillsLineYes?: boolean }): Promise<SeatFreshnessNotice | "skipped"> {
  try {
    if (input.runtime !== "claude-code" && input.runtime !== "codex") return "skipped";
    const paths = seatSkillPaths({ rigId: input.rigId, logicalId: input.logicalId, storageKey: input.storageKey, runtime: input.runtime });
    const codex = input.runtime === "codex"
      ? writeCodexSeatBlocks({ startupCtx: input.startupCtx, cwd: input.cwd, paths, seatSkillsLineYes: input.seatSkillsLineYes,
        ...(deps.records ? { records: deps.records } : {}) }) : null;
    const record = readFreshnessRecord(paths);
    // The file's line names the blocks that changed only when the seat has what the file held before: its conversation began
    // with it (codexSeatConversationStarted), or a notice pointed it there. Otherwise what the seat has is unknown.
    const changed = codex?.previous && record.told.includes(lineKey(codexFileLine(codex.file), { codexFile: codex.previous.sha256 }))
      ? codex.previous.changed : [];
    const skillsBehind = seatSkillsBehindSource(paths);
    const fresh = bodyOf(seatFreshnessLines({
      ...(input.guidance ? { guidance: input.guidance } : {}),
      ...(codex ? { codexBlocksFile: codex.file, codexBlocksChanged: changed } : {}),
      skillsBehind,
      ...(input.runtime === "claude-code" ? { rig: seatRigMove(deps.claudeLaunch?.(input.nodeId, input.launchedSessionId)) } : {}),
    }, input.sessionName));
    // Only the updated-blocks lines, as the next compaction would carry them; the others are computed afresh above.
    const carried = record.pending.filter((line) => line.startsWith(UPDATED_LINE));
    return await noticeSeatFreshness({ lines: noticeOf([...new Set([...carried, ...fresh])]), ...(codex ? { key: codex.sha256 } : {}),
      skillsKey: seatSkillsHeldDigest(paths, skillsBehind), destinationSession: input.sessionName, paths, delivers: carried, create: deps.create });
  } catch { return "failed"; }
}

/** The storage of a seat of `runtime`, from its node; undefined for another runtime or an unknown node. */
function seatPathsOf(db: Pick<Database.Database, "prepare">, nodeId: string, runtime: "claude-code" | "codex"):
  { paths: SeatSkillPaths; rigId: string; cwd: string | null } | undefined {
  const node = db.prepare("SELECT rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as
    { rig_id: string; logical_id: string; runtime: string | null; cwd: string | null } | undefined;
  if (!node || node.runtime !== runtime) return undefined;
  return { paths: seatSkillPaths({ rigId: node.rig_id, logicalId: node.logical_id, storageKey: seatStorageKey(db, nodeId), runtime }), rigId: node.rig_id, cwd: node.cwd };
}

/**
 * A Claude seat's managed compaction, just before /compact: refresh OpenRig's unedited blocks in its guidance file and return
 * what to tell it in its restore request (null: nothing new to tell, or not a Claude seat). The lines wait in the seat's
 * record as pending until `seatFreshnessDelivered` says the restore request carrying them reached the seat: an attempt
 * that never sends /compact leaves them pending, and the next attempt carries them again with anything new, although its
 * own refresh finds the blocks already current. Never throws.
 */
export function seatFreshnessBeforeCompaction(deps: {
  db: Database.Database;
  claudeManagedBlockFile: (rigId: string) => string | null | undefined;
  seatSkillsLineYes: () => boolean;
  claudeLaunch: (nodeId: string) => { rigCli?: string | null; rigVia?: string | null } | null | undefined;
}, seat: { sessionName: string; nodeId?: string; cwd?: string | null }): string | null {
  try {
    if (!seat.nodeId) return null;
    const node = seatPathsOf(deps.db, seat.nodeId, "claude-code");
    if (!node) return null;
    const guidance = refreshSeatGuidanceBeforeCompaction({ db: deps.db, nodeId: seat.nodeId, cwd: seat.cwd ?? node.cwd,
      claudeManagedBlockFile: deps.claudeManagedBlockFile(node.rigId), seatSkillsLineYes: deps.seatSkillsLineYes() });
    const skillsBehind = seatSkillsBehindSource(node.paths);
    const fresh = bodyOf(seatFreshnessLines({ ...(guidance ? { guidance } : {}), skillsBehind,
      rig: seatRigMove(deps.claudeLaunch(seat.nodeId)) }, seat.sessionName));
    const record = readFreshnessRecord(node.paths);
    // From an attempt whose request wasn't delivered, only what can't be computed again: the blocks it updated, which are
    // current now. Its other lines are computed afresh, so one that stopped being true isn't carried.
    const carried = record.pending.filter((line) => line.startsWith(UPDATED_LINE));
    const skills = seatSkillsHeldDigest(node.paths, skillsBehind);
    const { untold, stillTold } = untoldOf(record, [...new Set([...carried, ...fresh])], { skills });
    writeFreshnessRecord(node.paths, { told: stillTold, pending: untold, pendingSkills: skills });
    return untold.length > 0 ? noticeOf(untold).join("\n") : null;
  } catch { return null; }
}

/** The restore request carrying a compaction's notice (`text`) reached the seat: its lines are told. Never throws. */
export function seatFreshnessDelivered(deps: { db: Database.Database }, seat: { nodeId?: string }, text: string): void {
  try {
    if (!seat.nodeId) return;
    const node = seatPathsOf(deps.db, seat.nodeId, "claude-code");
    // The skills line is keyed by the copies it was built from (kept with the pending lines); a record from before that
    // was kept reads the copies now.
    if (node) markSeatFreshnessTold(node.paths, text.split("\n"), { skills: readFreshnessRecord(node.paths).pendingSkills
      ?? seatSkillsHeldDigest(node.paths, seatSkillsBehindSource(node.paths)) });
  } catch { /* best effort */ }
}

/** The seat's skill folders behind their source, for the notice; empty when its storage can't be read. */
export function seatSkillsBehind(key: { rigId: string; logicalId: string; runtime: string }): string[] {
  try { return seatSkillsBehindSource(seatSkillPaths(key)); } catch { return []; }
}
