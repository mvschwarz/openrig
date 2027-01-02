// Seat freshness: what OpenRig tells a seat kept across an upgrade at its next managed restore, once, and the Codex file of
// OpenRig's current blocks. Temp folders and a test database only.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { mergeManagedBlock, MANAGED_BLOCK_START, stripManagedBlocks, type ManagedBlockMergeFsOps } from "../src/domain/managed-blocks.js";
import { managedBlockBodyHash, managedBlockRecords, type ManagedBlockRecords } from "../src/domain/managed-block-records.js";
import { putBackSeatGuidance } from "../src/domain/restore-guidance.js";
import { ensureSeatSkillPlugin, followSeatSkills, recordSeatSkillWrite, seatSkillPaths, seatSkillsBehindSource, seatSkillsHeldDigest } from "../src/domain/seat-skill-storage.js";
import { setDaemonRigCliForTest } from "../src/domain/seat-rig-cli.js";
import { seatRigLinkPath } from "../src/domain/seat-launch-environment.js";
import {
  SEAT_FRESHNESS_LINE, SEAT_FRESHNESS_TAG, codexSeatBlocksPath, codexSeatConversationStarted, markSeatFreshnessTold, noticeSeatFreshness, seatFreshnessBeforeCompaction,
  seatFreshnessDelivered, seatFreshnessLines, seatFreshnessRecordPath, tellRestoredSeat, writeCodexSeatBlocks,
} from "../src/domain/seat-freshness.js";
import type { NodeStartupSnapshot } from "../src/domain/types.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const tmp = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-freshness-")); roots.push(root); return root; };

const realFs: ManagedBlockMergeFsOps = {
  exists: fs.existsSync, readFile: (file) => fs.readFileSync(file, "utf8"), writeFile: (file, content) => fs.writeFileSync(file, content, "utf8"),
  mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
};

function recordsOf(entries: Record<string, string> = {}): ManagedBlockRecords {
  return { get: (file, id) => entries[`${file}#${id}`], set: (file, id, body) => { entries[`${file}#${id}`] = managedBlockBodyHash(body); } };
}

/** A seat's saved startup selection naming guidance startup files (SOP.md by default) in `spec`. */
function startupWithSop(spec: string, runtime = "claude-code", files = ["SOP.md"]): NodeStartupSnapshot {
  return { projectionEntries: [], startupActions: [], runtime, resolvedStartupFiles: files.map((name) => ({ path: name, absolutePath: path.join(spec, name),
    ownerRoot: spec, deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start", "restore"] })) } as unknown as NodeStartupSnapshot;
}

describe("seatFreshnessLines", () => {
  it("says nothing when nothing changed", () => {
    expect(seatFreshnessLines({}, "dev-impl@team")).toEqual([]);
    expect(seatFreshnessLines({ guidance: { file: "/w/CLAUDE.md", updated: [], kept: ["guidance_block_copies_removed: tidied"] }, skillsBehind: [] }, "dev-impl@team")).toEqual([]);
  });

  it("names each change, the command for skills behind their source, and What's new", () => {
    const lines = seatFreshnessLines({
      guidance: { file: "/w/CLAUDE.md", updated: ["SOP.md"], kept: ["guidance_block_edited: CULTURE.md was edited; kept", "guidance_block_copies_removed: tidied"] },
      skillsBehind: ["review-pr"],
      rig: { from: "/old/cli/dist/index.js", to: "/new/cli/dist/index.js", version: "0.8.6" },
    }, "dev-impl@team");
    expect(lines[0]).toBe(SEAT_FRESHNESS_LINE);
    expect(lines).toContain("- OpenRig updated its blocks SOP.md in /w/CLAUDE.md to the OpenRig installed now; read them there.");
    expect(lines).toContain("- Left as they are (OpenRig never overwrites an edit): guidance_block_edited: CULTURE.md was edited; kept.");
    expect(lines.join("\n")).not.toContain("guidance_block_copies_removed");
    expect(lines.join("\n")).toContain("`rig skill loadout --seat dev-impl@team --apply` takes today's");
    // The apply brings up skill folders only: a skill installed as a single file is named by it and keeps its copy.
    expect(lines.join("\n")).toContain("A skill installed as a single file isn't brought up that way: the command names it and keeps its copy.");
    expect(lines.join("\n")).toContain("Your rig command is now rig 0.8.6 at /new/cli/dist/index.js (it was /old/cli/dist/index.js)");
    expect(lines.at(-1)).toBe("- What changed in this release: `rig context get reference/whats-new.md`.");
  });

  it("points a Codex seat to the file of OpenRig's current blocks, which wins over its start instructions", () => {
    expect(seatFreshnessLines({ codexBlocksFile: "/h/state/seats/r/dev.impl/codex/openrig-guidance.md" }, "dev-impl@team").join("\n"))
      .toContain("OpenRig's current blocks for this seat are in /h/state/seats/r/dev.impl/codex/openrig-guidance.md. A resumed Codex conversation keeps the instructions it started with");
  });
});

describe("noticeSeatFreshness: a row from OpenRig, once per change", () => {
  it("sends once, records after the row exists, and sends again only when the notice or its key changes", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async () => ({ qitemId: "q1" }));
    const lines = seatFreshnessLines({ codexBlocksFile: "/f.md" }, "dev-impl@team");
    expect(await noticeSeatFreshness({ lines, key: "a", destinationSession: "dev-impl@team", paths, create })).toBe("sent");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ destinationSession: "dev-impl@team", summary: SEAT_FRESHNESS_LINE,
      tags: [SEAT_FRESHNESS_TAG], wakeTrigger: "openrig", body: expect.stringContaining("mark this row done") }));
    expect(await noticeSeatFreshness({ lines, key: "a", destinationSession: "dev-impl@team", paths, create })).toBe("unchanged");
    expect(await noticeSeatFreshness({ lines, key: "b", destinationSession: "dev-impl@team", paths, create })).toBe("sent");
    expect(create).toHaveBeenCalledTimes(2);
    expect(await noticeSeatFreshness({ lines: [], destinationSession: "dev-impl@team", paths, create })).toBe("nothing");
  });

  it("records nothing when the row can't be created, so the next restore tries again", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const lines = seatFreshnessLines({ codexBlocksFile: "/f.md" }, "s@r");
    const failing = vi.fn(async () => { throw new Error("queue unavailable"); });
    expect(await noticeSeatFreshness({ lines, destinationSession: "s@r", paths, create: failing })).toBe("failed");
    const create = vi.fn(async () => ({ qitemId: "q2" }));
    expect(await noticeSeatFreshness({ lines, destinationSession: "s@r", paths, create })).toBe("sent");
  });

  it("forgets a line that stopped being true even when another line's row can't be created, so it's news when it comes back", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const failing = vi.fn(async () => { throw new Error("queue unavailable"); });
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ skillsBehind: ["tdd"] }, "s@r"), destinationSession: "s@r", paths, create })).toBe("sent");
    // A compaction's lines wait in the record meanwhile.
    const waiting = "- OpenRig updated its blocks RULES.md in /w/CLAUDE.md to the OpenRig installed now; read them there.";
    const record = JSON.parse(fs.readFileSync(seatFreshnessRecordPath(paths), "utf8"));
    fs.writeFileSync(seatFreshnessRecordPath(paths), JSON.stringify({ ...record, pending: [waiting], pendingSkills: "held v1" }));
    // The seat took today's copy (the skill line is gone), and a new line's row can't be created.
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ codexBlocksFile: "/f.md" }, "s@r"), destinationSession: "s@r", paths, create: failing })).toBe("failed");
    const after = JSON.parse(fs.readFileSync(seatFreshnessRecordPath(paths), "utf8"));
    expect(after.told).toEqual([]);
    expect(after).toMatchObject({ pending: [waiting], pendingSkills: "held v1" });
    // The skill is behind again and the file's line was never delivered: both are told.
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ codexBlocksFile: "/f.md", skillsBehind: ["tdd"] }, "s@r"), destinationSession: "s@r", paths, create })).toBe("sent");
    const body = create.mock.calls[1]![0].body;
    expect(body).toContain("Skills whose source changed since OpenRig copied them for this seat: tdd");
    expect(body).toContain("OpenRig's current blocks for this seat are in /f.md");
  });

  it("tells each line once: a line that stays true isn't sent again, and something new is sent alone", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const kept = ["guidance_block_edited: /w/CLAUDE.md: CULTURE.md was edited by hand since OpenRig wrote it"];
    const at = (updated: string[]) => seatFreshnessLines({ guidance: { file: "/w/CLAUDE.md", updated, kept }, skillsBehind: ["tdd"] }, "s@r");
    expect(await noticeSeatFreshness({ lines: at(["SOP.md"]), destinationSession: "s@r", paths, create })).toBe("sent");
    // The next restore: SOP.md is current, the edited block is still kept and the skill still behind. Nothing is new.
    expect(await noticeSeatFreshness({ lines: at([]), destinationSession: "s@r", paths, create })).toBe("unchanged");
    // A newly updated block is told by itself.
    expect(await noticeSeatFreshness({ lines: at(["RULES.md"]), destinationSession: "s@r", paths, create })).toBe("sent");
    expect(create).toHaveBeenCalledTimes(2);
    const body = create.mock.calls[1]![0].body;
    expect(body).toContain("OpenRig updated its blocks RULES.md");
    expect(body).not.toContain("CULTURE.md");
    expect(body).not.toContain("tdd");
    expect(body.startsWith(SEAT_FRESHNESS_LINE)).toBe(true);
    expect(body).toContain("reference/whats-new.md");
  });

  it("tells a line again when it went away and came back: the same block updated by a later upgrade, a skill behind again", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const at = (updated: string[], skillsBehind: string[]) =>
      seatFreshnessLines({ guidance: { file: "/w/CLAUDE.md", updated, kept: [] }, skillsBehind }, "s@r");
    expect(await noticeSeatFreshness({ lines: at(["SOP.md"], ["tdd"]), destinationSession: "s@r", paths, create })).toBe("sent");
    // The next restore: SOP.md is current and the seat applied its skills. Nothing to tell.
    expect(await noticeSeatFreshness({ lines: at([], []), destinationSession: "s@r", paths, create })).toBe("nothing");
    // A later upgrade updates SOP.md again and puts the skill behind its source again: both are news.
    expect(await noticeSeatFreshness({ lines: at(["SOP.md"], ["tdd"]), destinationSession: "s@r", paths, create })).toBe("sent");
    const body = create.mock.calls[1]![0].body;
    expect(body).toContain("OpenRig updated its blocks SOP.md");
    expect(body).toContain("Skills whose source changed since OpenRig copied them for this seat: tdd");
  });

  it("tells the same blocks updated by two upgrades with no restore between, once per upgrade", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const at = (updated: string[]) => seatFreshnessLines({ guidance: { file: "/w/CLAUDE.md", updated, kept: [] } }, "s@r");
    expect(await noticeSeatFreshness({ lines: at(["SOP.md"]), destinationSession: "s@r", paths, create })).toBe("sent");
    // A second upgrade rewrote SOP.md before any restore found it current: the line reads the same, and it's news.
    expect(await noticeSeatFreshness({ lines: at(["SOP.md"]), destinationSession: "s@r", paths, create })).toBe("sent");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("tells a skill behind again once the seat took today's copy and the source moved again, not while it holds the same copy", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const lines = seatFreshnessLines({ skillsBehind: ["tdd"] }, "s@r");
    expect(await noticeSeatFreshness({ lines, skillsKey: "held v1", destinationSession: "s@r", paths, create })).toBe("sent");
    // The source moved again while the seat holds the same copy: it was told, and the command is the same.
    expect(await noticeSeatFreshness({ lines, skillsKey: "held v1", destinationSession: "s@r", paths, create })).toBe("unchanged");
    // It took today's copy, then the source moved again before any restore looked: news.
    expect(await noticeSeatFreshness({ lines, skillsKey: "held v2", destinationSession: "s@r", paths, create })).toBe("sent");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("keeps what a delivery wrote to the record while the notice's row was being created", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const waiting = "- OpenRig updated its blocks RULES.md in /w/CLAUDE.md to the OpenRig installed now; read them there.";
    fs.mkdirSync(paths.root, { recursive: true });
    fs.writeFileSync(seatFreshnessRecordPath(paths), JSON.stringify({ told: [], pending: [waiting] }));
    // The restore request carrying a compaction's line is delivered while the row is created.
    const create = vi.fn(async () => { markSeatFreshnessTold(paths, [waiting]); return { qitemId: "q" }; });
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ skillsBehind: ["tdd"] }, "s@r"), destinationSession: "s@r", paths, create })).toBe("sent");
    expect(JSON.parse(fs.readFileSync(seatFreshnessRecordPath(paths), "utf8")).pending).toEqual([]);
  });
});

describe("writeCodexSeatBlocks", () => {
  it("writes OpenRig's current blocks for the seat, in its markers, from the sources as they read now", () => {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "How work flows here, today.");
    const paths = { root: path.join(root, "seat") };
    const written = writeCodexSeatBlocks({ startupCtx: startupWithSop(spec, "codex"), cwd, paths });
    expect(written?.file).toBe(codexSeatBlocksPath(paths));
    const text = fs.readFileSync(written!.file, "utf8");
    expect(text).toContain(MANAGED_BLOCK_START("SOP.md"));
    expect(text).toContain("How work flows here, today.");
    expect(written!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(writeCodexSeatBlocks({ startupCtx: null, cwd, paths })).toBeNull();
  });

  it("leaves out the seat-skills block unless the person answered yes to it, as a restore does", () => {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "How work flows here, today.");
    fs.writeFileSync(path.join(spec, "openrig-seat-skills.md"), "Read your seat's skills first.");
    const paths = { root: path.join(root, "seat") };
    const startupCtx = startupWithSop(spec, "codex", ["SOP.md", "openrig-seat-skills.md"]);
    const without = fs.readFileSync(writeCodexSeatBlocks({ startupCtx, cwd, paths })!.file, "utf8");
    expect(without).toContain(MANAGED_BLOCK_START("SOP.md"));
    expect(without).not.toContain(MANAGED_BLOCK_START("openrig-seat-skills.md"));
    expect(without).not.toContain("Read your seat's skills first.");
    const withYes = fs.readFileSync(writeCodexSeatBlocks({ startupCtx, cwd, paths, seatSkillsLineYes: true })!.file, "utf8");
    expect(withYes).toContain(MANAGED_BLOCK_START("openrig-seat-skills.md"));
  });

  it("holds a block the repair kept because someone edited it as they left it, and OpenRig's refreshed text for its own", async () => {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    const agents = path.join(cwd, "AGENTS.md");
    const records = recordsOf();
    for (const [id, body] of [["SOP.md", "sop v1"], ["RULES.md", "rules v1"]] as const) {
      fs.writeFileSync(path.join(spec, id), body);
      mergeManagedBlock(realFs, agents, id, body);
      records.set(agents, id, body);
    }
    // The person edits RULES.md's block; an upgrade moves both sources on.
    fs.writeFileSync(agents, fs.readFileSync(agents, "utf8").replace("rules v1", "my own rules"));
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
    fs.writeFileSync(path.join(spec, "RULES.md"), "rules v2");
    const startupCtx = startupWithSop(spec, "codex", ["SOP.md", "RULES.md"]);
    // The exact resume's repair before the launch refreshes SOP.md and keeps the edited RULES.md.
    const putBack = putBackSeatGuidance({ startupCtx, cwd, claudeManagedBlockFile: null, seatSkillsLineYes: false, fs: realFs, linkInfo: () => null, records });
    expect(putBack.repair).toMatchObject({ targetPath: agents, updated: ["SOP.md"] });
    expect(fs.readFileSync(agents, "utf8")).toContain("my own rules");
    const paths = { root: path.join(root, "seat") };
    for (const text of [
      fs.readFileSync(writeCodexSeatBlocks({ startupCtx, cwd, paths, records })!.file, "utf8"),
      // Without OpenRig's record, a block that differs from its source is the seat's own too.
      fs.readFileSync(writeCodexSeatBlocks({ startupCtx, cwd, paths })!.file, "utf8"),
    ]) {
      expect(text).toContain("sop v2");
      expect(text).toContain(MANAGED_BLOCK_START("RULES.md"));
      expect(text).toContain("my own rules");
      expect(text).not.toContain("rules v2");
    }
    // The same through an exact resume's notice, with the record it's given.
    const seat = { rigId: `rig-${path.basename(root)}`, nodeId: "n1", logicalId: "dev.impl", runtime: "codex", sessionName: "dev-impl@team",
      startupCtx, cwd, guidance: putBack.repair };
    expect(await tellRestoredSeat({ create: vi.fn(async () => ({ qitemId: "q" })), records }, seat)).toBe("sent");
    const file = fs.readFileSync(codexSeatBlocksPath(seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime: "codex" })), "utf8");
    expect(file).toContain("my own rules");
    expect(file).not.toContain("rules v2");
  });
});

describe("putBackSeatGuidance names the blocks that hold other text than OpenRig last wrote", () => {
  it("a block put back from a changed source is updated; one put back as it was isn't", () => {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "v1");
    const file = path.join(cwd, "CLAUDE.md");
    const records = recordsOf();
    mergeManagedBlock(realFs, file, "SOP.md", "v1");
    records.set(file, "SOP.md", "v1");
    const putBack = () => putBackSeatGuidance({ startupCtx: startupWithSop(spec), cwd, claudeManagedBlockFile: null, seatSkillsLineYes: false,
      fs: realFs, linkInfo: () => null, records });
    // rig down strips OpenRig's blocks; the source is unchanged: put back as it was, not news.
    fs.writeFileSync(file, stripManagedBlocks(fs.readFileSync(file, "utf8")));
    expect(putBack().repair).toMatchObject({ targetPath: file, updated: [] });
    // Stripped again, and the source moved on: put back with other text, which is news.
    fs.writeFileSync(file, stripManagedBlocks(fs.readFileSync(file, "utf8")));
    fs.writeFileSync(path.join(spec, "SOP.md"), "v2");
    expect(putBack().repair).toMatchObject({ updated: ["SOP.md"] });
    // Present and still as OpenRig wrote it, with a newer source: refreshed, which is news too.
    fs.writeFileSync(path.join(spec, "SOP.md"), "v3");
    expect(putBack().repair).toMatchObject({ updated: ["SOP.md"] });
    expect(fs.readFileSync(file, "utf8")).toContain("v3");
  });

  it("names a block someone edited only once OpenRig's own text for it moved: before, it isn't news", () => {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "v1");
    const file = path.join(cwd, "CLAUDE.md");
    const records = recordsOf();
    mergeManagedBlock(realFs, file, "SOP.md", "v1");
    records.set(file, "SOP.md", "v1");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("v1", "my own wording"));
    const putBack = () => putBackSeatGuidance({ startupCtx: startupWithSop(spec), cwd, claudeManagedBlockFile: null, seatSkillsLineYes: false,
      fs: realFs, linkInfo: () => null, records });
    // The source is as OpenRig last wrote it: the edit is the person's own, and the restore's notes still name it.
    const same = putBack();
    expect(same.repair).toMatchObject({ updated: [], kept: [] });
    expect(same.notes.join("\n")).toContain("guidance_block_edited");
    // The source moved: the seat lacks today's text, which is news.
    fs.writeFileSync(path.join(spec, "SOP.md"), "v2");
    expect(putBack().repair?.kept).toEqual([expect.stringMatching(/^guidance_block_edited: .*SOP\.md was edited by hand/)]);
    expect(fs.readFileSync(file, "utf8")).toContain("my own wording");
  });
});

describe("seatSkillsBehindSource", () => {
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

  it("names a skill copied whole whose source gained a file, though every file OpenRig copied still matches its source", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const source = path.join(home, "skills", "tdd");
    write(path.join(source, "SKILL.md"), "tdd v1");
    // An apply copies the skill's whole folder, as a launch's folder copy does.
    followSeatSkills(paths, { selected: new Set(["tdd"]), following: [{ id: "tdd", source }] }, { declaredOnly: true });
    expect(seatSkillsBehindSource(paths)).toEqual([]);
    write(path.join(source, "reference.md"), "a new reference");
    expect(seatSkillsBehindSource(paths)).toEqual(["tdd"]);
  });

  it.skipIf(process.platform === "win32")("names a skill whose script's source became executable since OpenRig copied it, and keys the held copies by mode", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const source = path.join(home, "skills", "tdd"), script = path.join(source, "check.sh");
    write(path.join(source, "SKILL.md"), "tdd v1");
    write(script, "#!/bin/sh\necho check\n");
    fs.chmodSync(script, 0o644);
    followSeatSkills(paths, { selected: new Set(["tdd"]), following: [{ id: "tdd", source }] }, { declaredOnly: true });
    expect(seatSkillsBehindSource(paths)).toEqual([]);
    // Only the source's permissions change: the saved script can't run while the source's can.
    fs.chmodSync(script, 0o755);
    expect(seatSkillsBehindSource(paths)).toEqual(["tdd"]);
    const heldBefore = seatSkillsHeldDigest(paths, ["tdd"]);
    // The seat takes today's copy: the same bytes at the new mode, a copy it holds now.
    followSeatSkills(paths, { selected: new Set(["tdd"]), following: [{ id: "tdd", source }] }, { declaredOnly: true });
    expect(fs.statSync(path.join(paths.skillsRoot, "tdd", "check.sh")).mode & 0o777).toBe(0o755);
    expect(seatSkillsBehindSource(paths)).toEqual([]);
    expect(seatSkillsHeldDigest(paths, ["tdd"])).not.toBe(heldBefore);
  });

  it.skipIf(process.platform === "win32")("doesn't name an executable single SKILL.md installed without its mode while its source is unchanged", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    const source = path.join(home, "skills", "tdd", "SKILL.md"), copied = path.join(paths.skillsRoot, "tdd", "SKILL.md");
    write(source, "tdd v1");
    fs.chmodSync(source, 0o755);
    // A startup file's SKILL.md is installed on its own, its text written without its source's permissions, and recorded so.
    write(copied, "tdd v1");
    fs.chmodSync(copied, 0o644);
    recordSeatSkillWrite(paths.skillsRoot, copied, source, "tdd v1");
    expect(seatSkillsBehindSource(paths)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("doesn't name a copy for its source's permissions when its record has no mode (an older record)", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const source = path.join(home, "skills", "tdd"), script = path.join(source, "check.sh");
    write(path.join(source, "SKILL.md"), "tdd v1");
    write(script, "#!/bin/sh\necho check\n");
    fs.chmodSync(script, 0o644);
    followSeatSkills(paths, { selected: new Set(["tdd"]), following: [{ id: "tdd", source }] }, { declaredOnly: true });
    const record = JSON.parse(fs.readFileSync(paths.projectionsPath, "utf8"));
    for (const entry of Object.values(record.files) as Array<{ mode?: number }>) delete entry.mode;
    fs.writeFileSync(paths.projectionsPath, JSON.stringify(record));
    fs.chmodSync(script, 0o755);
    expect(seatSkillsBehindSource(paths)).toEqual([]);
  });

  it("drops the whole-copy mark when the same folder is later installed as a single SKILL.md", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const source = path.join(home, "skills", "tdd"), copied = path.join(paths.skillsRoot, "tdd", "SKILL.md");
    write(path.join(source, "SKILL.md"), "tdd v1");
    followSeatSkills(paths, { selected: new Set(["tdd"]), following: [{ id: "tdd", source }] }, { declaredOnly: true });
    // The spec now installs the skill as one SKILL.md (a startup file), from a folder that holds other files too.
    write(path.join(source, "references", "notes.md"), "not part of the install");
    recordSeatSkillWrite(paths.skillsRoot, copied, path.join(source, "SKILL.md"), "tdd v1");
    expect(seatSkillsBehindSource(paths)).toEqual([]);
  });

  it("doesn't name a folder its launch manifest lists once a single SKILL.md is recorded there, whatever its source gains", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    ensureSeatSkillPlugin(paths);
    const source = path.join(home, "skills", "tdd"), folder = path.join(paths.skillsRoot, "tdd"), copied = path.join(folder, "SKILL.md");
    write(path.join(source, "SKILL.md"), "tdd v1");
    // The launch manifest lists the folder as copied whole from its source.
    write(paths.manifestPath, JSON.stringify({ skills: [{ target: folder, sourceDir: source }] }));
    // A startup file then installs the skill there as one SKILL.md, recorded as that one file.
    write(copied, "tdd v1");
    recordSeatSkillWrite(paths.skillsRoot, copied, path.join(source, "SKILL.md"), "tdd v1");
    write(path.join(source, "reference.md"), "added later");
    expect(seatSkillsBehindSource(paths)).toEqual([]);
  });

  it("doesn't name a single SKILL.md OpenRig installed as a skill, whatever else its source folder holds", () => {
    const home = tmp();
    const paths = seatSkillPaths({ rigId: "rig-1", logicalId: "impl", runtime: "claude-code" }, home);
    const source = path.join(home, "skills", "tdd"), copied = path.join(paths.skillsRoot, "tdd", "SKILL.md");
    write(path.join(source, "SKILL.md"), "tdd v1");
    write(path.join(source, "references", "notes.md"), "not part of the install");
    // A startup file's SKILL.md (delivery hint auto) is installed and recorded as that one file.
    write(copied, "tdd v1");
    recordSeatSkillWrite(paths.skillsRoot, copied, path.join(source, "SKILL.md"), "tdd v1");
    expect(seatSkillsBehindSource(paths)).toEqual([]);
    write(path.join(source, "references", "more.md"), "added later");
    expect(seatSkillsBehindSource(paths)).toEqual([]);
  });
});

describe("tellRestoredSeat: two exact resumes after one upgrade tell what changed once", () => {
  it("Claude: tells the rig command it ran before the resume, read from the launch before the resumed process's own", async () => {
    const root = fs.realpathSync(tmp()), home = path.join(root, "home");
    const install = (folder: string, version: string) => {
      const pkg = path.join(root, folder, "cli");
      fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@openrig/cli", version, bin: { rig: "dist/index.js" } }));
      const entry = path.join(pkg, "dist", "index.js");
      fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
      return entry;
    };
    const OLD = install("old", "0.8.4"), NEW = install("new", "0.8.6");
    // The seat's earlier launch made its link for the old CLI; the daemon's start pointed it at the new one.
    const link = seatRigLinkPath(home, OLD);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(NEW, link);
    setDaemonRigCliForTest({ cli: NEW, openrigHome: home });
    try {
      const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
      // The resumed process has recorded its own launch, on the daemon's CLI, by the time the notice reads one.
      const claudeLaunch = (_nodeId: string, launchedSessionId?: string) =>
        launchedSessionId === "s-resumed" ? { rigCli: OLD, rigVia: "seat-link" } : { rigCli: NEW, rigVia: "seat-link" };
      const seat = { rigId: `rig-${path.basename(root)}`, nodeId: "n1", logicalId: "dev.impl", runtime: "claude-code", sessionName: "dev-impl@team",
        startupCtx: null, cwd: "/w" };
      expect(await tellRestoredSeat({ create, claudeLaunch }, { ...seat, launchedSessionId: "s-resumed" })).toBe("sent");
      expect(create.mock.calls[0]![0].body).toContain(`Your rig command is now rig 0.8.6 at ${NEW} (it was ${OLD})`);
    } finally { setDaemonRigCliForTest(); }
  });

  it("Claude: a renamed seat's notice is recorded in its own storage (its storage key), never a folder for its new name", async () => {
    const root = fs.realpathSync(tmp()), rigId = `rig-${path.basename(root)}`;
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const seat = { rigId, nodeId: "n1", logicalId: "dev.impl", storageKey: "dev.maker", runtime: "claude-code", sessionName: "dev-impl@team",
      startupCtx: null, cwd: "/w", guidance: { file: "/w/CLAUDE.md", updated: ["SOP.md"], kept: [] } };
    expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
    expect(fs.existsSync(seatFreshnessRecordPath(seatSkillPaths({ rigId, logicalId: "dev.impl", storageKey: "dev.maker", runtime: "claude-code" })))).toBe(true);
    expect(fs.existsSync(seatSkillPaths({ rigId, logicalId: "dev.impl", runtime: "claude-code" }).root)).toBe(false);
  });

  const kept = (file: string) => [`guidance_block_edited: ${file}: RULES.md was edited by hand since OpenRig wrote it, so it wasn't refreshed from /spec/RULES.md`];

  it("Claude: the first resume tells the updated block and the edited one behind it; the second sends nothing", async () => {
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const seat = { rigId: `rig-${path.basename(tmp())}`, nodeId: "n1", logicalId: "dev.impl", runtime: "claude-code", sessionName: "dev-impl@team",
      startupCtx: null, cwd: "/w" };
    const deps = { create, claudeLaunch: () => null };
    expect(await tellRestoredSeat(deps, { ...seat, guidance: { file: "/w/CLAUDE.md", updated: ["SOP.md"], kept: kept("/w/CLAUDE.md") } })).toBe("sent");
    expect(create.mock.calls[0]![0].body).toContain("OpenRig updated its blocks SOP.md");
    expect(create.mock.calls[0]![0].body).toContain("RULES.md was edited by hand");
    // The next resume: SOP.md is current; RULES.md is still kept, which the seat was told.
    expect(await tellRestoredSeat(deps, { ...seat, guidance: { file: "/w/CLAUDE.md", updated: [], kept: kept("/w/CLAUDE.md") } })).toBe("unchanged");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("Codex: the first resume tells the updated block and the file; the second sends nothing; a changed file is told again", async () => {
    const root = tmp(), spec = path.join(root, "spec");
    fs.mkdirSync(spec); fs.mkdirSync(path.join(root, "work"));
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
    const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
    const seat = { rigId: `rig-${path.basename(root)}`, nodeId: "n1", logicalId: "dev.impl", runtime: "codex", sessionName: "dev-impl@team",
      startupCtx: startupWithSop(spec, "codex"), cwd: path.join(root, "work") };
    const deps = { create };
    const agents = path.join(seat.cwd, "AGENTS.md");
    expect(await tellRestoredSeat(deps, { ...seat, guidance: { file: agents, updated: ["SOP.md"], kept: [] } })).toBe("sent");
    expect(create.mock.calls[0]![0].body).toContain("OpenRig updated its blocks SOP.md");
    expect(create.mock.calls[0]![0].body).toContain("OpenRig's current blocks for this seat are in");
    expect(await tellRestoredSeat(deps, { ...seat, guidance: { file: agents, updated: [], kept: [] } })).toBe("unchanged");
    // An upgrade later changes the source: the file's line is told again, by itself.
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v3");
    expect(await tellRestoredSeat(deps, { ...seat, guidance: { file: agents, updated: [], kept: [] } })).toBe("sent");
    const third = create.mock.calls[1]![0].body;
    expect(third).toContain("OpenRig's current blocks for this seat are in");
    expect(third).not.toContain("OpenRig updated its blocks");
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("Codex: the blocks file holds the seat-skills block only with the person's yes", async () => {
    const root = tmp(), spec = path.join(root, "spec");
    fs.mkdirSync(spec); fs.mkdirSync(path.join(root, "work"));
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop");
    fs.writeFileSync(path.join(spec, "openrig-seat-skills.md"), "Read your seat's skills first.");
    const seat = { rigId: `rig-${path.basename(root)}`, nodeId: "n1", logicalId: "dev.impl", runtime: "codex", sessionName: "dev-impl@team",
      startupCtx: startupWithSop(spec, "codex", ["SOP.md", "openrig-seat-skills.md"]), cwd: path.join(root, "work") };
    const file = codexSeatBlocksPath(seatSkillPaths({ rigId: seat.rigId, logicalId: seat.logicalId, runtime: "codex" }));
    const create = vi.fn(async () => ({ qitemId: "q" }));
    await tellRestoredSeat({ create }, { ...seat, seatSkillsLineYes: false });
    expect(fs.readFileSync(file, "utf8")).not.toContain(MANAGED_BLOCK_START("openrig-seat-skills.md"));
    await tellRestoredSeat({ create }, { ...seat, seatSkillsLineYes: true });
    expect(fs.readFileSync(file, "utf8")).toContain(MANAGED_BLOCK_START("openrig-seat-skills.md"));
  });
});

describe("codexSeatConversationStarted: a Codex seat is told only what changed since its conversation began", () => {
  /** A Codex seat whose saved startup merges SOP.md and RULES.md, as a launch records it. */
  function codexSeat() {
    const db = createFullTestDb();
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v1");
    fs.writeFileSync(path.join(spec, "RULES.md"), "rules v1");
    const rigRepo = new RigRepository(db);
    const rig = rigRepo.createRig("team");
    const node = rigRepo.addNode(rig.id, "impl", { role: "impl", runtime: "codex", cwd });
    const startupCtx = startupWithSop(spec, "codex", ["SOP.md", "RULES.md"]);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'codex')")
      .run(node.id, JSON.stringify(startupCtx.resolvedStartupFiles));
    const seat = { rigId: rig.id, nodeId: node.id, logicalId: "impl", runtime: "codex", sessionName: "impl@team", startupCtx, cwd };
    const started = () => codexSeatConversationStarted({ db }, { nodeId: node.id, cwd, seatSkillsLineYes: false });
    return { db, spec, seat, started };
  }
  const creating = () => vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));

  it("the first restore with nothing changed sends nothing; a block changed later is told once, by name", async () => {
    const { db, spec, seat, started } = codexSeat();
    try {
      started();
      const create = creating();
      expect(await tellRestoredSeat({ create }, seat)).toBe("unchanged");
      expect(create).not.toHaveBeenCalled();
      fs.writeFileSync(path.join(spec, "RULES.md"), "rules v2");
      expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
      const body = create.mock.calls[0]![0].body;
      expect(body.startsWith(SEAT_FRESHNESS_LINE)).toBe(true);
      expect(body).toContain("where it differs from your start instructions, follow the file. Blocks that changed: RULES.md.");
      expect(await tellRestoredSeat({ create }, seat)).toBe("unchanged");
      expect(create).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("a fresh relaunch records what its new conversation starts with, so blocks it began with aren't news", async () => {
    const { db, spec, seat, started } = codexSeat();
    try {
      started();
      fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
      started();
      const create = creating();
      expect(await tellRestoredSeat({ create }, seat)).toBe("unchanged");
      expect(create).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("a new conversation isn't held to what an earlier one was told: blocks back at that text are news to it", async () => {
    const { db, spec, seat, started } = codexSeat();
    try {
      started();
      fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
      const create = creating();
      expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
      // A later release moves SOP.md on and the seat is relaunched fresh; then the release is rolled back.
      fs.writeFileSync(path.join(spec, "SOP.md"), "sop v3");
      started();
      fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
      expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
      expect(create.mock.calls[1]![0].body).toContain("Blocks that changed: SOP.md.");
    } finally { db.close(); }
  });

  it("a notice whose row couldn't be created is told at the next restore, naming no block, since what the seat has is unknown", async () => {
    const { db, spec, seat, started } = codexSeat();
    try {
      started();
      fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
      expect(await tellRestoredSeat({ create: vi.fn(async () => { throw new Error("queue unavailable"); }) }, seat)).toBe("failed");
      const create = creating();
      expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
      const body = create.mock.calls[0]![0].body;
      expect(body).toContain("OpenRig's current blocks for this seat are in");
      expect(body).not.toContain("Blocks that changed");
    } finally { db.close(); }
  });

  it("without a record of what its conversation started with (a seat launched before this), the first restore tells the file once", async () => {
    const { db, seat } = codexSeat();
    try {
      const create = creating();
      expect(await tellRestoredSeat({ create }, seat)).toBe("sent");
      const body = create.mock.calls[0]![0].body;
      expect(body).toContain("OpenRig's current blocks for this seat are in");
      expect(body).not.toContain("Blocks that changed");
      expect(await tellRestoredSeat({ create }, seat)).toBe("unchanged");
    } finally { db.close(); }
  });

  it("the file's line is keyed by the file and what it holds, not by the blocks it names", async () => {
    const paths = { root: path.join(tmp(), "seat") };
    const create = creating();
    const named = seatFreshnessLines({ codexBlocksFile: "/f.md", codexBlocksChanged: ["SOP.md", "RULES.md"] }, "s@r");
    expect(named.join("\n")).toContain("follow the file. Blocks that changed: SOP.md, RULES.md.");
    expect(await noticeSeatFreshness({ lines: named, key: "a", destinationSession: "s@r", paths, create })).toBe("sent");
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ codexBlocksFile: "/f.md" }, "s@r"), key: "a", destinationSession: "s@r", paths, create })).toBe("unchanged");
    expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ codexBlocksFile: "/f.md" }, "s@r"), key: "b", destinationSession: "s@r", paths, create })).toBe("sent");
  });
});

describe("seatFreshnessBeforeCompaction (a Claude seat's managed compaction)", () => {
  it("refreshes OpenRig's unedited block just before /compact and says so once", () => {
    const db = createFullTestDb();
    try {
      const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
      fs.mkdirSync(spec); fs.mkdirSync(cwd);
      fs.writeFileSync(path.join(spec, "SOP.md"), "v1");
      const rigRepo = new RigRepository(db);
      const rig = rigRepo.createRig("team");
      const node = rigRepo.addNode(rig.id, "impl", { role: "impl", runtime: "claude-code", cwd });
      const ctx = startupWithSop(spec);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'claude-code')")
        .run(node.id, JSON.stringify(ctx.resolvedStartupFiles));
      const file = path.join(cwd, "CLAUDE.md");
      mergeManagedBlock(realFs, file, "SOP.md", "v1");
      managedBlockRecords(db).set(file, "SOP.md", "v1");
      fs.writeFileSync(path.join(spec, "SOP.md"), "v2: the upgrade's text");
      const deps = { db, claudeManagedBlockFile: () => null, seatSkillsLineYes: () => false, claudeLaunch: () => null };
      const text = seatFreshnessBeforeCompaction(deps, { sessionName: "impl@team", nodeId: node.id });
      expect(text).toContain(SEAT_FRESHNESS_LINE);
      expect(text).toContain(`OpenRig updated its blocks SOP.md in ${file}`);
      expect(fs.readFileSync(file, "utf8")).toContain("v2: the upgrade's text");
      // Told once its restore request is delivered: the next compaction with nothing new says nothing.
      seatFreshnessDelivered({ db }, { nodeId: node.id }, text!);
      expect(seatFreshnessBeforeCompaction(deps, { sessionName: "impl@team", nodeId: node.id })).toBeNull();
      expect(fs.existsSync(path.join(seatSkillPaths({ rigId: rig.id, logicalId: "impl", runtime: "claude-code" }).root, "freshness-notice.json"))).toBe(true);
      // A person's edit is kept and named, never overwritten.
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("v2: the upgrade's text", "my own wording"));
      fs.writeFileSync(path.join(spec, "SOP.md"), "v3");
      const edited = seatFreshnessBeforeCompaction(deps, { sessionName: "impl@team", nodeId: node.id });
      expect(edited).toContain("guidance_block_edited");
      expect(fs.readFileSync(file, "utf8")).toContain("my own wording");
      // No node id, or a seat that isn't Claude: nothing.
      expect(seatFreshnessBeforeCompaction(deps, { sessionName: "impl@team" })).toBeNull();
    } finally { db.close(); }
  });

  it("a renamed seat keeps its storage: the notice is recorded under its storage key, never in a folder for its new name", () => {
    const db = createFullTestDb();
    try {
      const { node, deps } = upgradedSeatWithAnEdit(db);
      // A rename changes the seat's logical id and keeps its storage where it was (nodes.seat_storage_key).
      db.prepare("UPDATE nodes SET seat_storage_key = ? WHERE id = ?").run("maker", node.id);
      const { rig_id: rigId, logical_id: logicalId } = db.prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?").get(node.id) as { rig_id: string; logical_id: string };
      const text = seatFreshnessBeforeCompaction(deps, { sessionName: "impl@team", nodeId: node.id });
      expect(text).toContain("OpenRig updated its blocks SOP.md");
      expect(fs.existsSync(seatFreshnessRecordPath(seatSkillPaths({ rigId, logicalId, storageKey: "maker", runtime: "claude-code" })))).toBe(true);
      expect(fs.existsSync(seatSkillPaths({ rigId, logicalId, runtime: "claude-code" }).root)).toBe(false);
    } finally { db.close(); }
  });

  /** A Claude seat whose CLAUDE.md holds SOP.md and RULES.md as OpenRig wrote them; then a person edits RULES.md's block and
   *  an upgrade changes both sources. */
  function upgradedSeatWithAnEdit(db: ReturnType<typeof createFullTestDb>) {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v1");
    fs.writeFileSync(path.join(spec, "RULES.md"), "rules v1");
    const rig = new RigRepository(db).createRig("team");
    const node = new RigRepository(db).addNode(rig.id, "impl", { role: "impl", runtime: "claude-code", cwd });
    const ctx = startupWithSop(spec, "claude-code", ["SOP.md", "RULES.md"]);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'claude-code')")
      .run(node.id, JSON.stringify(ctx.resolvedStartupFiles));
    const file = path.join(cwd, "CLAUDE.md");
    for (const [id, body] of [["SOP.md", "sop v1"], ["RULES.md", "rules v1"]] as const) {
      mergeManagedBlock(realFs, file, id, body);
      managedBlockRecords(db).set(file, id, body);
    }
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("rules v1", "my own rules"));
    fs.writeFileSync(path.join(spec, "SOP.md"), "sop v2");
    fs.writeFileSync(path.join(spec, "RULES.md"), "rules v2");
    return { node, file, deps: { db, claudeManagedBlockFile: () => null, seatSkillsLineYes: () => false, claudeLaunch: () => null } };
  }

  it("a line that stays true (an edited block kept) is told once, not at every later compaction", () => {
    const db = createFullTestDb();
    try {
      const { node, deps } = upgradedSeatWithAnEdit(db);
      const seat = { sessionName: "impl@team", nodeId: node.id };
      const first = seatFreshnessBeforeCompaction(deps, seat);
      expect(first).toContain("OpenRig updated its blocks SOP.md");
      expect(first).toContain("guidance_block_edited");
      seatFreshnessDelivered({ db }, { nodeId: node.id }, first!);
      // The next compaction: SOP.md is current and RULES.md is still kept, which the seat was told.
      expect(seatFreshnessBeforeCompaction(deps, seat)).toBeNull();
    } finally { db.close(); }
  });

  /** A Claude seat whose CLAUDE.md holds SOP.md as OpenRig wrote it ("v1"). */
  function claudeSeat(db: ReturnType<typeof createFullTestDb>) {
    const root = tmp(), spec = path.join(root, "spec"), cwd = path.join(root, "work");
    fs.mkdirSync(spec); fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(spec, "SOP.md"), "v1");
    const repo = new RigRepository(db);
    const rig = repo.createRig("team");
    const node = repo.addNode(rig.id, "impl", { role: "impl", runtime: "claude-code", cwd });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'claude-code')")
      .run(node.id, JSON.stringify(startupWithSop(spec).resolvedStartupFiles));
    const file = path.join(cwd, "CLAUDE.md");
    mergeManagedBlock(realFs, file, "SOP.md", "v1");
    managedBlockRecords(db).set(file, "SOP.md", "v1");
    return { root, spec, file, node, rigId: rig.id, seat: { sessionName: "impl@team", nodeId: node.id },
      deps: { db, claudeManagedBlockFile: () => null, seatSkillsLineYes: () => false, claudeLaunch: () => null } };
  }

  it("tells the same block updated again by a later upgrade, after a compaction with nothing new", () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v2");
      const first = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(first).toContain("OpenRig updated its blocks SOP.md");
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, first!);
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toBeNull();
      // A later upgrade changes SOP.md again: the line reads the same, and it's news again.
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v3");
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toContain("OpenRig updated its blocks SOP.md");
    } finally { db.close(); }
  });

  it("tells the same block updated by two upgrades with no compaction between, once per upgrade", () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v2");
      const first = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(first).toContain("OpenRig updated its blocks SOP.md");
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, first!);
      // A second upgrade changes SOP.md again before the seat compacts again.
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v3");
      const second = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(second).toContain("OpenRig updated its blocks SOP.md");
      expect(fs.readFileSync(s.file, "utf8")).toContain("v3");
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, second!);
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toBeNull();
    } finally { db.close(); }
  });

  it("tells a skill behind again once the seat took today's copy and its source moved again before the next compaction", () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      const paths = seatSkillPaths({ rigId: s.rigId, logicalId: "impl", runtime: "claude-code" });
      const source = path.join(s.root, "skills", "tdd", "SKILL.md");
      const copy = path.join(paths.skillsRoot, "tdd", "SKILL.md");
      const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
      write(source, "tdd v1"); write(copy, "tdd v1");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v1");
      write(source, "tdd v2");
      const behind = "Skills whose source changed since OpenRig copied them for this seat: tdd";
      const first = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(first).toContain(behind);
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, first!);
      // The source moves again while the seat holds the same copy: told already.
      write(source, "tdd v3");
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toBeNull();
      // The seat takes today's copy (as `rig skill loadout --seat --apply` does), and a later upgrade moves the source again.
      write(copy, "tdd v3");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v3");
      write(source, "tdd v4");
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toContain(behind);
    } finally { db.close(); }
  });

  it("keys a delivered skills line by the copies its notice was built from: an apply before delivery doesn't hide the next change", () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      const paths = seatSkillPaths({ rigId: s.rigId, logicalId: "impl", runtime: "claude-code" });
      const source = path.join(s.root, "skills", "tdd", "SKILL.md");
      const copy = path.join(paths.skillsRoot, "tdd", "SKILL.md");
      const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
      write(source, "tdd v1"); write(copy, "tdd v1");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v1");
      write(source, "tdd v2");
      const behind = "Skills whose source changed since OpenRig copied them for this seat: tdd";
      const first = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(first).toContain(behind);
      // An apply takes today's copy after the notice was built, and the source moves on, before the restore request carrying
      // the notice is sent. The copy the seat holds then was never named behind.
      write(copy, "tdd v2");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v2");
      write(source, "tdd v3");
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, first!);
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toContain(behind);
    } finally { db.close(); }
  });

  it("keeps a compaction's skills key when a restore's notice is written for the seat before that compaction's delivery", async () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      const paths = seatSkillPaths({ rigId: s.rigId, logicalId: "impl", runtime: "claude-code" });
      const source = path.join(s.root, "skills", "tdd", "SKILL.md");
      const copy = path.join(paths.skillsRoot, "tdd", "SKILL.md");
      const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
      write(source, "tdd v1"); write(copy, "tdd v1");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v1");
      write(source, "tdd v2");
      const behind = "Skills whose source changed since OpenRig copied them for this seat: tdd";
      const first = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(first).toContain(behind);
      // An exact resume's notice row for the same seat is written while the compaction's lines are still pending.
      const create = vi.fn(async () => ({ qitemId: "q" }));
      expect(await noticeSeatFreshness({ lines: seatFreshnessLines({ codexBlocksFile: "/f.md" }, "impl@team"), destinationSession: "impl@team",
        paths, create })).toBe("sent");
      // Then an apply takes today's copy and the source moves on, before the compaction's request is delivered.
      write(copy, "tdd v2");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v2");
      write(source, "tdd v3");
      seatFreshnessDelivered({ db }, { nodeId: s.node.id }, first!);
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toContain(behind);
    } finally { db.close(); }
  });

  it("carries an undelivered attempt's updated blocks, but not a line that stopped being true", () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      const paths = seatSkillPaths({ rigId: s.rigId, logicalId: "impl", runtime: "claude-code" });
      const source = path.join(s.root, "skills", "tdd", "SKILL.md");
      const copy = path.join(paths.skillsRoot, "tdd", "SKILL.md");
      const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
      write(source, "tdd v1"); write(copy, "tdd v1");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v1");
      write(source, "tdd v2");
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v2");
      const unsent = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(unsent).toContain("OpenRig updated its blocks SOP.md");
      expect(unsent).toContain("Skills whose source changed since OpenRig copied them for this seat: tdd");
      // Before the next attempt the seat takes today's skill (as `rig skill loadout --seat --apply` does).
      write(copy, "tdd v2");
      recordSeatSkillWrite(paths.skillsRoot, copy, source, "tdd v2");
      const next = seatFreshnessBeforeCompaction(s.deps, s.seat);
      expect(next).toContain("OpenRig updated its blocks SOP.md");
      expect(next).not.toContain("Skills whose source changed");
    } finally { db.close(); }
  });

  it("an exact resume after a compaction whose request was never sent tells its updated blocks, and only once the row exists", async () => {
    const db = createFullTestDb();
    try {
      const s = claudeSeat(db);
      fs.writeFileSync(path.join(s.spec, "SOP.md"), "v2");
      // The compaction's refresh updates the block, then its /compact is never sent: the line stays pending.
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toContain("OpenRig updated its blocks SOP.md");
      // The exact resume's repair finds the block current, so it updated nothing itself.
      const resume = { rigId: s.rigId, nodeId: s.node.id, logicalId: "impl", runtime: "claude-code", sessionName: "impl@team",
        startupCtx: null, cwd: path.dirname(s.file), guidance: { file: s.file, updated: [], kept: [] } };
      const refused = vi.fn(async (_row: { body: string }): Promise<{ qitemId: string }> => { throw new Error("queue unavailable"); });
      expect(await tellRestoredSeat({ create: refused, claudeLaunch: () => null }, resume)).toBe("failed");
      expect(refused.mock.calls[0]![0].body).toContain(`OpenRig updated its blocks SOP.md in ${s.file}`);
      // Still pending after the failure: the next resume tells it.
      const create = vi.fn(async (_row: { body: string }) => ({ qitemId: "q" }));
      expect(await tellRestoredSeat({ create, claudeLaunch: () => null }, resume)).toBe("sent");
      expect(create.mock.calls[0]![0].body).toContain(`OpenRig updated its blocks SOP.md in ${s.file}`);
      // Told once: neither the next resume nor the next compaction tells it again.
      expect(await tellRestoredSeat({ create, claudeLaunch: () => null }, resume)).toBe("nothing");
      expect(create).toHaveBeenCalledTimes(1);
      expect(seatFreshnessBeforeCompaction(s.deps, s.seat)).toBeNull();
    } finally { db.close(); }
  });

  it("an attempt whose /compact is never sent leaves its lines for the next attempt, which finds the blocks already current", () => {
    const db = createFullTestDb();
    try {
      const { node, file, deps } = upgradedSeatWithAnEdit(db);
      const seat = { sessionName: "impl@team", nodeId: node.id };
      const unsent = seatFreshnessBeforeCompaction(deps, seat);
      expect(unsent).toContain("OpenRig updated its blocks SOP.md");
      expect(fs.readFileSync(file, "utf8")).toContain("sop v2");
      // No delivery: a fresh attempt carries the same lines, the refresh's included.
      expect(seatFreshnessBeforeCompaction(deps, seat)).toBe(unsent);
      seatFreshnessDelivered({ db }, { nodeId: node.id }, unsent!);
      expect(seatFreshnessBeforeCompaction(deps, seat)).toBeNull();
    } finally { db.close(); }
  });
});
