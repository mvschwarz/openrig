// What OpenRig tells a seat kept running across an upgrade, at its next managed restore.
//
// A kept seat runs the daemon's rig command from the daemon's start (seat-rig-links). OpenRig's own instruction blocks in
// its guidance file are refreshed at a managed restore, never under a running agent at a daemon upgrade: an exact resume
// puts back and refreshes OpenRig's unedited blocks before the harness starts (restore-guidance), and a Claude managed
// compaction does the same just before /compact, so the compacted conversation reloads them. An edited block is kept and
// named, by OpenRig's record of writing it. A saved skill copy stays saved (on_restore keep_saved); one whose source has
// moved on is named with the command that takes today's.
//
// What changed is told to the seat once: in the post-compaction restore prompt for a compaction, else as a queue row from
// OpenRig (`noticeSeatFreshness`), recorded only after the row exists and keyed to what it says, so a daemon restart or a
// later restore with nothing new sends nothing. A resumed Codex conversation keeps the instructions it started with,
// whatever a resume passes it, so a Codex seat's notice points to a file in its own storage holding OpenRig's current
// blocks for it (`writeCodexSeatBlocks`). Nothing here refuses, delays or fails a restore: a failure is a note.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { lstatLinkInfo, putBackSeatGuidance, readNodeStartupSnapshot, seatGuidance } from "./restore-guidance.js";
import type { NodeStartupSnapshot } from "./types.js";
import { daemonRigCli, seatRigCliState } from "./seat-rig-cli.js";
import { managedBlockRecords } from "./managed-block-records.js";
import { managedBlockText } from "./managed-blocks.js";
import { seatSkillPaths, seatSkillsBehindSource, type SeatSkillPaths } from "./seat-skill-storage.js";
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
    lines.push(`- OpenRig updated its blocks ${g.updated.join(", ")} in ${g.file} to the OpenRig installed now; read them there.`);
  }
  // Only the notes that say a block was left as it is (keptGuidanceSeatLine's kinds), not the repair's own bookkeeping.
  const kept = (g?.kept ?? []).filter((note) => /^guidance_block_(edited|may_be_stale|record_unreadable|markers_damaged): /.test(note));
  if (g && kept.length > 0) lines.push(`- Left as they are (OpenRig never overwrites an edit): ${kept.join("; ")}.`);
  if (change.codexBlocksFile) {
    lines.push(`- OpenRig's current blocks for this seat are in ${change.codexBlocksFile}. A resumed Codex conversation keeps the instructions it started with, so read that file now; where it differs from your start instructions, follow the file.`);
  }
  if (change.rig) {
    lines.push(`- Your rig command is now ${change.rig.version ? `rig ${change.rig.version}` : "the daemon's"} at ${change.rig.to} (it was ${change.rig.from}): the daemon pointed this home's seat rig links at its own CLI when it started.`);
  }
  if (change.skillsBehind && change.skillsBehind.length > 0) {
    lines.push(`- Skills whose source changed since OpenRig copied them for this seat: ${change.skillsBehind.join(", ")}. Your saved copies stay as they are; \`rig skill loadout --seat ${session} --apply\` takes today's (an edited copy is kept).`);
  }
  if (lines.length === 0) return [];
  return [SEAT_FRESHNESS_LINE, ...lines, "- What changed in this release: `rig context get reference/whats-new.md`."];
}

/** Where a seat's notice record lives: beside its skills, in the storage OpenRig keeps for the seat. */
export function seatFreshnessRecordPath(paths: Pick<SeatSkillPaths, "root">): string {
  return path.join(paths.root, "freshness-notice.json");
}

export type SeatFreshnessNotice = "sent" | "unchanged" | "nothing" | "failed";

/** The key a notice is recorded under: its lines, and `key` (what they point to, such as the Codex file's content). */
const noticeKey = (lines: readonly string[], key = ""): string => createHash("sha256").update(`${lines.join("\n")}\n\0${key}`).digest("hex");

/** Whether the seat was already told exactly this (its record holds this notice's key). */
export function seatFreshnessAlreadyTold(paths: Pick<SeatSkillPaths, "root">, lines: readonly string[], key?: string): boolean {
  try { return (JSON.parse(fs.readFileSync(seatFreshnessRecordPath(paths), "utf8")) as { sha256?: string }).sha256 === noticeKey(lines, key); }
  catch { return false; }
}

/** Record that the seat was told this notice, or (for a conversation that started with it) already has what it says.
 *  Best effort: without the record a later restore may tell it once more. */
export function markSeatFreshnessTold(paths: Pick<SeatSkillPaths, "root">, lines: readonly string[], key?: string): void {
  try {
    const recordPath = seatFreshnessRecordPath(paths);
    fs.mkdirSync(paths.root, { recursive: true });
    const scratch = `${recordPath}.${process.pid}.tmp`;
    fs.writeFileSync(scratch, `${JSON.stringify({ sha256: noticeKey(lines, key), at: new Date().toISOString() })}\n`);
    fs.renameSync(scratch, recordPath);
  } catch { /* best effort */ }
}

/**
 * Tell a seat what changed, once, as a queue row from OpenRig with the queue's own durable wake. Keyed to the notice's lines
 * and `key`: a notice the seat was already sent isn't sent again. The record is written only after the row exists, so a
 * failed one is tried again at the next restore. Never throws.
 */
export async function noticeSeatFreshness(deps: {
  lines: string[];
  /** What the lines point to, when it can change while they don't (the Codex file's content). */
  key?: string;
  destinationSession: string;
  /** The seat's storage, where the record lives. */
  paths: Pick<SeatSkillPaths, "root">;
  create: (row: { sourceSession: string; destinationSession: string; summary: string; body: string; tags: string[]; wakeTrigger: "openrig" }) => Promise<{ qitemId: string }>;
}): Promise<SeatFreshnessNotice> {
  if (deps.lines.length === 0) return "nothing";
  if (seatFreshnessAlreadyTold(deps.paths, deps.lines, deps.key)) return "unchanged";
  const body = [...deps.lines, "", "Read what changed, adjust your work if it affects it, then mark this row done."].join("\n");
  try {
    await deps.create({ sourceSession: OPENRIG_SENDER, destinationSession: deps.destinationSession, summary: SEAT_FRESHNESS_LINE,
      body, tags: [SEAT_FRESHNESS_TAG], wakeTrigger: "openrig" });
  } catch { return "failed"; }
  markSeatFreshnessTold(deps.paths, deps.lines, deps.key);
  return "sent";
}

/** The file in a Codex seat's own storage that holds OpenRig's current blocks for it. */
export function codexSeatBlocksPath(paths: Pick<SeatSkillPaths, "root">): string {
  return path.join(paths.root, "openrig-guidance.md");
}

/**
 * Write OpenRig's current blocks for a Codex seat to its own storage: each managed block its saved startup selection names,
 * from the source as it reads now (re-anchored to the running install), in OpenRig's markers. Returns the file and a digest
 * of what it holds, or null when there's no saved selection or no block reads. Never throws.
 */
export function writeCodexSeatBlocks(input: { startupCtx: NodeStartupSnapshot | null; cwd: string | null | undefined;
  paths: Pick<SeatSkillPaths, "root"> }): { file: string; sha256: string } | null {
  try {
    const guidance = seatGuidance(input.startupCtx, input.cwd, null, fs.existsSync, (file) => fs.readFileSync(file, "utf8"));
    if (!guidance) return null;
    const blocks = guidance.items.flatMap((item) => {
      if (item.unresolved) return [];
      try { return [managedBlockText(item.blockId, fs.readFileSync(item.sourcePath, "utf8"))]; } catch { return []; }
    });
    if (blocks.length === 0) return null;
    const file = codexSeatBlocksPath(input.paths);
    const text = `${["# OpenRig's current blocks for this seat", "",
      "OpenRig writes this file at a managed restore. It supersedes the OpenRig blocks in the instructions this conversation started with.",
      "", ...blocks].join("\n")}\n`;
    fs.mkdirSync(input.paths.root, { recursive: true });
    const scratch = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(scratch, text);
    fs.renameSync(scratch, file);
    return { file, sha256: createHash("sha256").update(text).digest("hex") };
  } catch { return null; }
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
export function seatRigMove(launch: { rigCli?: string | null; rigVia?: string | null } | null | undefined): SeatFreshnessChange["rig"] {
  try {
    if (!launch?.rigCli || (launch.rigVia && launch.rigVia !== "seat-link")) return undefined;
    const daemon = daemonRigCli();
    if (!daemon.cli || launch.rigCli === daemon.cli) return undefined;
    const state = seatRigCliState({ seat: { logicalId: "", rigName: "", runtime: "claude-code" }, launchRig: { rigCli: launch.rigCli, rigVia: "seat-link" },
      daemonCli: daemon.cli, openrigHome: daemon.openrigHome });
    return state.state === "current" ? { from: launch.rigCli, to: daemon.cli, version: state.version } : undefined;
  } catch { return undefined; }
}

/**
 * After an exact resume of a Claude or Codex seat: tell it once what OpenRig changed for it since its conversation began (the
 * blocks the repair before its launch refreshed or kept, its rig command, skills behind their source), and for a Codex seat
 * write OpenRig's current blocks to its own storage and point to them. Never throws.
 */
export async function tellRestoredSeat(deps: {
  create: Parameters<typeof noticeSeatFreshness>[0]["create"];
  /** The seat's last Claude launch record (its rig command), for a Claude seat. */
  claudeLaunch?: (nodeId: string) => { rigCli?: string | null; rigVia?: string | null } | null | undefined;
}, input: { rigId: string; nodeId: string; logicalId: string; runtime: string | null; sessionName: string; startupCtx: NodeStartupSnapshot | null;
  cwd: string | null | undefined; guidance?: SeatFreshnessChange["guidance"] }): Promise<SeatFreshnessNotice | "skipped"> {
  try {
    if (input.runtime !== "claude-code" && input.runtime !== "codex") return "skipped";
    const paths = seatSkillPaths({ rigId: input.rigId, logicalId: input.logicalId, runtime: input.runtime });
    const codex = input.runtime === "codex" ? writeCodexSeatBlocks({ startupCtx: input.startupCtx, cwd: input.cwd, paths }) : null;
    const lines = seatFreshnessLines({
      ...(input.guidance ? { guidance: input.guidance } : {}),
      ...(codex ? { codexBlocksFile: codex.file } : {}),
      skillsBehind: seatSkillsBehindSource(paths),
      ...(input.runtime === "claude-code" ? { rig: seatRigMove(deps.claudeLaunch?.(input.nodeId)) } : {}),
    }, input.sessionName);
    return await noticeSeatFreshness({ lines, ...(codex ? { key: codex.sha256 } : {}), destinationSession: input.sessionName, paths, create: deps.create });
  } catch { return "failed"; }
}

/**
 * A Claude seat's managed compaction, just before /compact: refresh OpenRig's unedited blocks in its guidance file and return
 * what to tell it in its restore request, once (null: nothing new to tell, or not a Claude seat). The record is written here,
 * since the restore request carries the text through a daemon restart. Never throws.
 */
export function seatFreshnessBeforeCompaction(deps: {
  db: Database.Database;
  claudeManagedBlockFile: (rigId: string) => string | null | undefined;
  seatSkillsLineYes: () => boolean;
  claudeLaunch: (nodeId: string) => { rigCli?: string | null; rigVia?: string | null } | null | undefined;
}, seat: { sessionName: string; nodeId?: string; cwd?: string | null }): string | null {
  try {
    if (!seat.nodeId) return null;
    const node = deps.db.prepare("SELECT rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?").get(seat.nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null; cwd: string | null } | undefined;
    if (!node || node.runtime !== "claude-code") return null;
    const guidance = refreshSeatGuidanceBeforeCompaction({ db: deps.db, nodeId: seat.nodeId, cwd: seat.cwd ?? node.cwd,
      claudeManagedBlockFile: deps.claudeManagedBlockFile(node.rig_id), seatSkillsLineYes: deps.seatSkillsLineYes() });
    const paths = seatSkillPaths({ rigId: node.rig_id, logicalId: node.logical_id, runtime: node.runtime });
    const lines = seatFreshnessLines({ ...(guidance ? { guidance } : {}), skillsBehind: seatSkillsBehindSource(paths),
      rig: seatRigMove(deps.claudeLaunch(seat.nodeId)) }, seat.sessionName);
    if (lines.length === 0 || seatFreshnessAlreadyTold(paths, lines)) return null;
    markSeatFreshnessTold(paths, lines);
    return lines.join("\n");
  } catch { return null; }
}

/** The seat's skill folders behind their source, for the notice; empty when its storage can't be read. */
export function seatSkillsBehind(key: { rigId: string; logicalId: string; runtime: string }): string[] {
  try { return seatSkillsBehindSource(seatSkillPaths(key)); } catch { return []; }
}
