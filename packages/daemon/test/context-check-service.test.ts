// The daemon side of `rig context check`: a check over a real node and its launch record keeps each repair, and applying
// one changes only the line it names, refuses a stale or out-of-bounds change, and checks the seat again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { applyRepair, checkRig, checkSeat, libraryResolver, readRepair, repairAsk, repairsDir, undoRepair } from "../src/domain/context-check-service.js";
import { decideManagedBlock, managedBlockRecords } from "../src/domain/managed-block-records.js";
import { readSeatContext } from "../src/domain/seat-context.js";

const block = (id: string, body: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->\n${body}\n<!-- END OpenRig MANAGED BLOCK: ${id} -->`;
function write(p: string, text: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }

let root: string, home: string, assets: string, cwd: string, rigDir: string, db: Database.Database, rigId: string, guidance: string, culture: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "context-check-service-"));
  home = path.join(root, "home", "me");
  assets = path.join(root, "assets");
  cwd = path.join(home, "work", "seat");
  rigDir = path.join(home, "rigs", "acme");
  db = createFullTestDb();
  const repo = new RigRepository(db);
  const rig = repo.createRig("acme");
  rigId = rig.id;
  const node = repo.addNode(rig.id, "dev1.impl", { runtime: "claude-code", cwd });
  const builtin = write(path.join(assets, "guidance", "CULTURE-default.md"), "# OpenRig culture\nBe plain.");
  culture = write(path.join(rigDir, "CULTURE.md"), `# Team culture\nRead ${home}/docs/playbook.md first.`);
  write(path.join(home, "docs", "team", "playbook.md"), "the playbook");
  guidance = write(path.join(cwd, "CLAUDE.md"),
    `# dev1-impl\nYour notes: ${home}/notes/today.md\n\n${block("CULTURE-default.md", "# OpenRig culture\nBe plain.")}\n\n${block("CULTURE.md", fs.readFileSync(culture, "utf8"))}\n`);
  write(path.join(home, "notes", "archive", "today.md"), "notes");
  const files = [
    { path: "CULTURE-default.md", absolutePath: builtin, ownerRoot: assets, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
    { path: "CULTURE.md", absolutePath: culture, ownerRoot: rigDir, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
  ];
  db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
    .run(node.id, "[]", JSON.stringify(files), "[]", "claude-code");
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

/** The applied repair whose line now reads `after` (from the kept records). */
function readRepairIdFor(after: string): string {
  const dir = path.join(root, "openrig", "state", "context-repairs");
  for (const f of fs.readdirSync(dir)) { const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); if (r.after === after && r.applied) return r.id; }
  return "";
}
const deps = () => ({ db, library: null, topologyRoot: null, openrigHome: path.join(root, "openrig"), assetsRoot: assets, home });

describe("checkSeat and applyRepair", () => {
  it("never repairs a file of a rig OpenRig ships, and refuses to apply a kept repair to one", () => {
    const before = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!;
    expect(before).toBeTruthy();
    const shipped = { ...deps(), specsRoot: rigDir };   // as if the rig were started from OpenRig's own specs
    const check = checkSeat(shipped, rigId, "dev1.impl")!;
    expect(check.findings.some((f) => f.repair?.file === culture)).toBe(false);
    const refused = applyRepair(shipped, before.repair!.id);
    expect(refused).toMatchObject({ ok: false, code: "not_allowed", message: expect.stringContaining("built into OpenRig") });
    expect(fs.readFileSync(culture, "utf8")).toContain(`Read ${home}/docs/playbook.md first.`);
  });

  it("handles '..'-prefixed startup files consistently inside vs outside specsRoot", () => {
    const dotdotCulture = write(path.join(rigDir, "..CULTURE.md"), `# Team culture\nRead ${home}/docs/playbook.md first.`);
    fs.writeFileSync(guidance, `# dev1-impl\n\n${block("..CULTURE.md", fs.readFileSync(dotdotCulture, "utf8"))}\n`);
    const node = db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get("dev1.impl") as { id: string };
    const files = [
      { path: "..CULTURE.md", absolutePath: dotdotCulture, ownerRoot: rigDir, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
    ];
    db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify(files), node.id);

    const before = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === dotdotCulture)!;
    expect(before).toBeTruthy();

    // When specsRoot is rigDir, ..CULTURE.md is inside specsRoot (built into OpenRig) and refused.
    const shipped = { ...deps(), specsRoot: rigDir };
    expect(checkSeat(shipped, rigId, "dev1.impl")!.findings.some((f) => f.repair?.file === dotdotCulture)).toBe(false);
    expect(applyRepair(shipped, before.repair!.id)).toMatchObject({
      ok: false, code: "not_allowed", message: expect.stringContaining("built into OpenRig"),
    });

    // Outside specsRoot, applying the repair to ..CULTURE.md succeeds normally.
    expect(applyRepair(deps(), before.repair!.id)).toMatchObject({ ok: true, gone: true });
    expect(fs.readFileSync(dotdotCulture, "utf8")).toContain(`Read ${home}/docs/team/playbook.md first.`);
  });

  it("refuses a source whose folder is a link into OpenRig's files: where the write lands decides, not the name (#5439)", () => {
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!.repair!.id;
    const inside = path.join(assets, "rigs", "shared");
    fs.mkdirSync(path.dirname(inside), { recursive: true });
    fs.renameSync(rigDir, inside);
    fs.symlinkSync(inside, rigDir);
    expect(applyRepair(deps(), id)).toMatchObject({ ok: false, code: "not_allowed", message: expect.stringContaining("built into OpenRig") });
    expect(fs.readFileSync(path.join(inside, path.basename(culture)), "utf8")).toContain(`Read ${home}/docs/playbook.md first.`);
  });

  it("keeps each repair, and applying one fixes that gap at its source and says the seat keeps its old context until its next start", () => {
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const inRig = check.findings.find((f) => f.repair?.file === culture)!;
    const inSeat = check.findings.find((f) => f.repair?.file === guidance)!;
    expect(inRig && inSeat).toBeTruthy();
    expect(readRepair(deps(), inRig.repair!.id)).toMatchObject({ rigId, logicalId: "dev1.impl", file: culture });

    const applied = applyRepair(deps(), inRig.repair!.id);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(fs.readFileSync(culture, "utf8")).toBe(`# Team culture\nRead ${home}/docs/team/playbook.md first.`);
    expect(applied.gone).toBe(true);
    expect(applied.takesEffect).toBe("dev1.impl keeps the context it started with until the rig is brought back up (rig down acme, then rig up acme --existing), which writes this change into its CLAUDE.md; rig seat restart keeps the old text.");
    // The projected block still has the old line until the next start rewrites it: the view says so.
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Read ${home}/docs/playbook.md first.`);
  });

  // The record can't be written however privileged the run (I1LoF): at the moment the change is made, a folder takes the record's place.
  const recordBlocked = (record: string, then?: () => void) => ({
    moment: (at: string) => { if (at !== "applied") return; fs.renameSync(record, `${record}.kept`); fs.mkdirSync(record); then?.(); } });
  const unblock = (record: string) => { if (fs.existsSync(`${record}.kept`)) { fs.rmSync(record, { recursive: true, force: true }); fs.renameSync(`${record}.kept`, record); } };

  it("an apply whose record can't be kept takes its change back and says so, so a later undo isn't told it was never applied (IyK-P)", () => {
    const inRig = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!;
    const before = fs.readFileSync(culture, "utf8");
    const record = path.join(repairsDir(deps().openrigHome), `${inRig.repair!.id}.json`);
    try {
      const applied = applyRepair({ ...deps(), ...recordBlocked(record) }, inRig.repair!.id);
      expect(applied).toMatchObject({ ok: false, code: "not_recorded", message: expect.stringContaining("taken back") });
      expect(fs.readFileSync(culture, "utf8")).toBe(before);
    } finally { unblock(record); }
    // With its record writable again, the same repair applies, and its undo finds it.
    expect(applyRepair(deps(), inRig.repair!.id).ok).toBe(true);
    expect(undoRepair(deps(), inRig.repair!.id).ok).toBe(true);
  });

  it("a save in between is never overwritten: apply and undo stop and say the file changed (A2)", () => {
    const inRig = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!;
    const saved = `${fs.readFileSync(culture, "utf8")}\nA line the person just saved.`;
    const saving = { moment: (at: string, file: string) => { if (at === "staged") fs.writeFileSync(file, saved); } };
    expect(applyRepair({ ...deps(), ...saving }, inRig.repair!.id)).toMatchObject({ ok: false, code: "changed", message: expect.stringContaining("changed while this repair was being written") });
    expect(fs.readFileSync(culture, "utf8")).toBe(saved);
    // Undo too: apply on the saved file's fresh check, then a save while the line goes back.
    const again = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!;
    expect(applyRepair(deps(), again.repair!.id).ok).toBe(true);
    const later = `${fs.readFileSync(culture, "utf8")}\nAnother saved line.`;
    expect(undoRepair({ ...deps(), moment: (at: string, file: string) => { if (at === "staged") fs.writeFileSync(file, later); } }, again.repair!.id))
      .toMatchObject({ ok: false, code: "changed" });
    expect(fs.readFileSync(culture, "utf8")).toBe(later);
  });

  it("a take-back never reverses someone else's revision: it says the change couldn't be taken back, never 'Nothing changed' (A3)", () => {
    const inRig = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === culture)!;
    const record = path.join(repairsDir(deps().openrigHome), `${inRig.repair!.id}.json`);
    let theirs = "";
    try {
      // Another writer's revision after the apply keeps the repaired line where it was, and adds its own.
      const applied = applyRepair({ ...deps(), ...recordBlocked(record, () => { theirs = `${fs.readFileSync(culture, "utf8")}\nTheir own line.`; fs.writeFileSync(culture, theirs); }) }, inRig.repair!.id);
      expect(applied).toMatchObject({ ok: false, code: "not_recorded" });
      if (applied.ok) return;
      expect(applied.message).toContain("couldn't be taken back (the file changed after this repair wrote it)");
      expect(applied.message).not.toContain("Nothing changed");
      expect(fs.readFileSync(culture, "utf8")).toBe(theirs);
    } finally { unblock(record); }
  });

  it("says the gap is still there when the file it points to went away after the check", () => {
    const inSeat = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!;
    fs.renameSync(path.join(home, "notes", "archive", "today.md"), path.join(home, "notes", "archive", "today.old"));
    const applied = applyRepair(deps(), inSeat.repair!.id);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(fs.readFileSync(guidance, "utf8")).toContain(`${home}/notes/archive/today.md`);
    expect(applied.gone).toBe(false);
  });

  it("undo puts the line back byte for byte and the gap is found again; nothing to undo before it's applied", () => {
    const before = fs.readFileSync(guidance, "utf8");
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    expect(undoRepair(deps(), id)).toMatchObject({ ok: false, code: "not_applied" });
    expect(applyRepair(deps(), id).ok).toBe(true);
    const undone = undoRepair(deps(), id, "pat@external");
    expect(undone).toMatchObject({ ok: true, back: true });
    expect(fs.readFileSync(guidance, "utf8")).toBe(before);
    expect(readRepair(deps(), id)).toMatchObject({ undone: { by: "pat@external" } });
    expect(readRepair(deps(), id)!.applied).toBeUndefined();
  });

  it("undo never writes a moved line inside a block a start rewrites, even when the line's old place is outside (#5439)", () => {
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    expect(applyRepair(deps(), id).ok).toBe(true);
    const repaired = `Your notes: ${home}/notes/archive/today.md`;
    // The repaired line now sits only inside OpenRig's block (its source says the same, so a start rewrites it as is).
    const builtin = path.join(assets, "guidance", "CULTURE-default.md");
    fs.writeFileSync(builtin, `# OpenRig culture\n${repaired}`);
    const text = fs.readFileSync(guidance, "utf8").replace(`${repaired}\n`, "Another line.\n").replace("# OpenRig culture\nBe plain.", `# OpenRig culture\n${repaired}`);
    fs.writeFileSync(guidance, text);
    expect(undoRepair(deps(), id)).toMatchObject({ ok: false, code: "not_allowed", message: expect.stringContaining("inside one of OpenRig's blocks") });
    expect(fs.readFileSync(guidance, "utf8")).toBe(text);
  });

  it("an applied repair that can't be undone always says which line to put back by hand, and what it was (#5439)", () => {
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    expect(applyRepair(deps(), id).ok).toBe(true);
    const repair = readRepair(deps(), id)!;
    // The file is now a link: refused before the line is looked at, and the way back is still said.
    const real = `${guidance}.real`;
    fs.renameSync(guidance, real); fs.symlinkSync(real, guidance);
    const refused = undoRepair(deps(), id);
    expect(refused).toMatchObject({ ok: false, code: "not_allowed", message: expect.stringContaining("It is a link") });
    expect(!refused.ok && refused.message).toContain(`Put line ${repair.line} of ${guidance} back by hand if it should be: ${repair.before}`);
  });

  it("undo finds the repaired line after other edits moved it, and refuses when it can't tell which line", () => {
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    expect(applyRepair(deps(), id).ok).toBe(true);
    const repaired = `Your notes: ${home}/notes/archive/today.md`;
    fs.writeFileSync(guidance, `A line someone added.\n${fs.readFileSync(guidance, "utf8")}`);
    expect(undoRepair(deps(), id)).toMatchObject({ ok: true, back: true });
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Your notes: ${home}/notes/today.md`);

    // Applied again from a fresh check (the added line moved it, so it's a new repair), then a second copy of the line appears.
    expect(applyRepair(deps(), checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id).ok).toBe(true);
    const id2 = readRepairIdFor(repaired);
    expect(id2).toMatch(/^[0-9a-f]{16}$/);
    fs.writeFileSync(guidance, `${repaired}\n${fs.readFileSync(guidance, "utf8")}`);   // now two lines read the same
    expect(undoRepair(deps(), id2)).toMatchObject({ ok: false, code: "line_moved", message: expect.stringContaining("back by hand") });
  });

  it("applies a repair to the seat's own text outside the blocks, and the rerun passes for it", () => {
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const inSeat = check.findings.find((f) => f.repair?.file === guidance)!;
    const applied = applyRepair(deps(), inSeat.repair!.id);
    expect(applied.ok && applied.gone).toBe(true);
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Your notes: ${home}/notes/archive/today.md`);
    // The runtime reads the seat's own file directly: no claim that the running session can't see it.
    expect(applied.ok && applied.takesEffect).toBe("dev1.impl reads the change for certain at its next start; its running session may or may not be shown it sooner.");
  });

  // a walk on a Linux test machine, 12-24: after a guidance-file edit, `rig seat restart <seat> --keep-conversation` on a Claude seat said
  // "Nothing to change; the seat was not restarted", so the command named for "for certain at its next start" started nothing.
  it("names the restart that really restarts a Claude seat (--restart-anyway)", () => {
    const sessions = new SessionRegistry(db);
    const node = db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get("dev1.impl") as { id: string };
    sessions.updateStatus(sessions.registerSession(node.id, "dev1-impl@acme").id, "running");
    const id = checkSeat(deps(), rigId, "dev1.impl")!.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    const applied = applyRepair(deps(), id);
    expect(applied.ok && applied.takesEffect).toBe("dev1-impl@acme reads the change for certain at its next start (rig seat restart dev1-impl@acme --keep-conversation --restart-anyway --reason \"<why>\"); its running session may or may not be shown it sooner.");
  });

  it("refuses a file that changed after the check, and a second accept of an applied repair is a no-op that still says it's gone", () => {
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const id = check.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    fs.appendFileSync(guidance, "\nsomeone edited this\n");
    const stale = applyRepair(deps(), id);
    expect(stale).toMatchObject({ ok: false, code: "changed" });

    const fresh = checkSeat(deps(), rigId, "dev1.impl")!;
    const id2 = fresh.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    expect(id2).toBe(id); // the same change keeps its id; the rerun refreshed what it was checked against
    expect(applyRepair(deps(), id2)).toMatchObject({ ok: true, gone: true });
    expect(applyRepair(deps(), id2)).toMatchObject({ ok: true, gone: true });
  });

  it("refuses an id that isn't a repair id, and a kept repair that points outside the seat's context", () => {
    expect(applyRepair(deps(), "../../etc/passwd")).toMatchObject({ ok: false, code: "not_found" });
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const id = check.findings.find((f) => f.repair)!.repair!.id;
    const file = path.join(root, "openrig", "state", "context-repairs", `${id}.json`);
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const elsewhere = write(path.join(root, "elsewhere.md"), record.before);
    fs.writeFileSync(file, JSON.stringify({ ...record, file: elsewhere, line: 1, baseSha256: "x" }));
    expect(applyRepair(deps(), id)).toMatchObject({ ok: false, code: "not_allowed" });
    fs.writeFileSync(file, JSON.stringify({ ...record, file: path.join(assets, "guidance", "CULTURE-default.md") }));
    expect(applyRepair(deps(), id)).toMatchObject({ ok: false, code: "not_allowed" });
  });

  it("refuses a repair inside one of OpenRig's blocks in the guidance file", () => {
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const id = check.findings.find((f) => f.repair?.file === guidance)!.repair!.id;
    const file = path.join(root, "openrig", "state", "context-repairs", `${id}.json`);
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const lines = fs.readFileSync(guidance, "utf8").split("\n");
    const inBlock = lines.findIndex((l) => l.startsWith("Read ")) + 1;
    fs.writeFileSync(file, JSON.stringify({ ...record, line: inBlock, before: lines[inBlock - 1] }));
    expect(applyRepair(deps(), id)).toMatchObject({ ok: false, code: "not_allowed", message: expect.stringMatching(/inside one of OpenRig's blocks/) });
  });

  it("C2: a block a person edited since OpenRig wrote it is read as kept, repaired where it stands, and stays the person's", () => {
    // OpenRig wrote the rig's block from its source; then a person edited it in CLAUDE.md (a line of their own with a moved path).
    const source = fs.readFileSync(culture, "utf8");
    managedBlockRecords(db).set(guidance, "CULTURE.md", source);
    const edited = `${source}\nAlso: ${home}/notes/today.md`;
    fs.writeFileSync(guidance, fs.readFileSync(guidance, "utf8").replace(block("CULTURE.md", source), block("CULTURE.md", edited)));
    const piece = readSeatContext(db, rigId, "dev1.impl")!.pieces.find((p) => p.kind === "managed-block" && p.source.path === culture)!;
    expect(piece.block).toEqual({ standing: "edited", kept: true });
    expect(piece.notes.join(" ")).not.toMatch(/source has changed/);

    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const inBlock = check.findings.find((f) => f.repair?.file === guidance && f.repair.before.startsWith("Also: "))!;
    expect(inBlock.repair).toMatchObject({ effectAt: "next-start" });
    const applied = applyRepair(deps(), inBlock.repair!.id);
    expect(applied).toMatchObject({ ok: true, gone: true });
    if (!applied.ok) return;
    expect(applied.takesEffect).toMatch(/reads the change for certain at its next start/);
    expect(fs.readFileSync(guidance, "utf8")).toContain(`Also: ${home}/notes/archive/today.md`);
    // A start still keeps it: the block is the person's edit, not OpenRig's text.
    const body = readSeatContext(db, rigId, "dev1.impl")!.pieces.find((p) => p.kind === "managed-block" && p.source.path === culture)!;
    expect(decideManagedBlock(fs.readFileSync(guidance, "utf8"), "CULTURE.md", source, managedBlockRecords(db), guidance, { unrecorded: "refresh" })).toMatchObject({ standing: "edited", write: false });
    expect(body.block?.kept).toBe(true);
    // The source's own dead path is still repaired in the source (the source isn't what this seat reads now, but it's what OpenRig writes next).
  });

  it("C1: a Codex seat with no recorded Codex version and no AGENTS.md is unknown, not a gap", () => {
    const repo = new RigRepository(db);
    const codexCwd = path.join(home, "work", "codex-seat");
    fs.mkdirSync(codexCwd, { recursive: true });
    const node = repo.addNode(rigId, "dev1.qa", { runtime: "codex", cwd: codexCwd });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", JSON.stringify([{ path: "CULTURE.md", absolutePath: culture, ownerRoot: rigDir, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }]), "[]", "codex");
    const ctx = readSeatContext(db, rigId, "dev1.qa")!;
    expect(ctx.missingGuidance).toBeUndefined();
    expect(ctx.pieces.find((p) => p.kind === "managed-block")?.source.path).toBe(culture);
    expect(checkSeat(deps(), rigId, "dev1.qa")!.findings.filter((f) => f.kind === "guidance")).toEqual([]);
  });

  it("N3: a rename that fails leaves no temporary file beside the person's file", () => {
    const check = checkSeat(deps(), rigId, "dev1.impl")!;
    const id = check.findings.find((f) => f.repair?.file === culture)!.repair!.id;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("EXDEV: cross-device link not permitted"); });
    try {
      expect(applyRepair(deps(), id)).toMatchObject({ ok: false, code: "write_failed" });
    } finally { spy.mockRestore(); }
    expect(fs.readdirSync(rigDir).filter((f) => f.includes(".context-repair-"))).toEqual([]);
  });

  it("N4: a `rig context profile` pointer needs a pack with atoms; `get` doesn't", () => {
    const pack = path.join(root, "packs", "team");
    write(path.join(pack, "manifest.yaml"), "name: team\nversion: 1.0.0\ntaxonomy: world\npurpose: x\nfiles:\n  - path: start.md\n    role: guide\n");
    write(path.join(pack, "start.md"), "# start");
    const entry = { sourcePath: pack, relativePath: "team", name: "team" };
    const lib = { getByRef: (r: string) => (r === "team" ? entry : null), list: () => [entry], resolveFileWithinPack: () => null } as never;
    const resolve = libraryResolver(lib);
    expect(resolve("team", "get")).toEqual({ ok: true });
    expect(resolve("team", "profile")).toMatchObject({ ok: false, message: expect.stringMatching(/declares no atoms/) });
  });

  // Two packs with one name: the reference needs qualifying, nothing is missing. A name no pack has is missing, as before.
  it("a name more than one pack has is ambiguous, not missing; a name no pack has is missing", () => {
    const a = { sourcePath: "/l/a/team", relativePath: "a/team", name: "team" }, b = { sourcePath: "/l/b/team", relativePath: "b/team", name: "team" };
    const resolve = libraryResolver({ getByRef: () => null, list: () => [a, b], resolveFileWithinPack: () => null } as never);
    expect(resolve("team", "get")).toEqual({ ok: false, message: "more than one pack is named 'team'.", candidates: ["a/team", "b/team"], ambiguous: true });
    expect(resolve("crew", "get")).not.toHaveProperty("ambiguous");
  });

  it("checks every seat of a rig", () => {
    expect(checkRig(deps(), rigId).map((r) => r.seat.logicalId)).toEqual(["dev1.impl"]);
  });
});

describe("a repair card's title", () => {
  it("names what kind of fix it is: a dead link, a reference that doesn't load, or plainly a fix", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "repair-title-"));
    const dir = repairsDir(home);
    fs.mkdirSync(dir, { recursive: true });
    const titleOf = (kind: string | undefined) => {
      const id = "00000000000000" + String(["path", "context-ref", undefined].indexOf(kind)).padStart(2, "0");
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, kind, session: "dev-build@starter", logicalId: "dev.build", rigId: "r", file: "/w/CLAUDE.md", line: 1,
        before: "a", after: "b", diff: "--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n", summary: "Point it at b.", message: "dev-build@starter is told to read a.", baseSha256: "x", findingId: "f", createdAt: "t" }));
      const r = repairAsk({ openrigHome: home }, id, "pat@external");
      return r.ok ? (r.create.summary as string) : r.message;
    };
    expect(titleOf("path")).toBe("Fix a dead link in what dev-build is told?");
    expect(titleOf("context-ref")).toBe("Fix a reference that doesn't load in what dev-build is told?");
    expect(titleOf(undefined)).toBe("Fix what dev-build is told?");
  });
});
