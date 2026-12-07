// A skill file in a seat's storage that OpenRig can't index is named, with the parser's own reason, wherever a person
// looks: the catalog's result (and so its launch, restore and switch warnings), the seat's inspection and the skills
// audit. It is never left out without a word, and the file itself is never changed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSeatSkillRoots, seatSkillPaths, seatSkillRejectionNotes, writeSeatSkillCatalog, type SeatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { inspectSeatSkills, type SeatRef } from "../src/domain/seat-skill-apply.js";
import { discoverSkillsWithProvenance } from "../src/domain/skill-discovery.js";

const good = (name: string) => `---\nname: ${name}\ndescription: Use when handing work on.\n---\n\nbody\n`;
// A plain YAML description holding ": ". Claude Code itself loads such a file; OpenRig's parser can't.
const colon = (name: string) => `---\nname: ${name}\ndescription: folders with tour: true\n---\n\nbody\n`;
const noDescription = (name: string) => `---\nname: ${name}\n---\n\nbody\n`;

describe("a seat's skill files OpenRig can't index are named, never silently left out", () => {
  let home: string;
  let savedHome: string | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "seat-skill-rejected-"));
    savedHome = process.env["OPENRIG_HOME"];
    process.env["OPENRIG_HOME"] = home;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  const seat: SeatRef = { nodeId: "node-1", rigId: "rig-1", logicalId: "dev.impl", runtime: "codex", sessionName: "dev-impl@rig", cwd: "/project" };
  const codexSeat = () => seatSkillPaths({ rigId: "rig-1", logicalId: "dev.impl", runtime: "codex" }, home);
  const put = (paths: SeatSkillPaths, id: string, text: string) => {
    mkdirSync(join(paths.skillsRoot, id), { recursive: true });
    writeFileSync(join(paths.skillsRoot, id, "SKILL.md"), text);
    return join(paths.skillsRoot, id, "SKILL.md");
  };

  it("lists the skills it read and names the one it couldn't, with the parser's reason, in the catalog's result and the seat's view", () => {
    const paths = codexSeat();
    put(paths, "queue-handoff", good("queue-handoff"));
    const bad = put(paths, "tour-guide", colon("tour-guide"));
    const catalog = writeSeatSkillCatalog(paths);
    expect(catalog.count).toBe(1);
    expect(readFileSync(catalog.path, "utf8")).toContain("- **queue-handoff**:");
    expect(readFileSync(catalog.path, "utf8")).not.toContain("tour-guide");
    expect(catalog.rejected).toEqual([{ path: bad, reason: expect.stringContaining("frontmatter YAML parse error: ") }]);
    // One line, keeping the parser's location.
    expect(catalog.rejected[0]!.reason).toContain("at line 2, column 14");
    expect(catalog.rejected[0]!.reason).not.toContain("\n");
    const [note] = seatSkillRejectionNotes(catalog);
    expect(note).toContain(`seat_skill_not_indexed: ${bad}: frontmatter YAML parse error: `);
    expect(note).toContain("OpenRig's catalog for this seat leaves it out; the file is unchanged.");
    expect(readFileSync(bad, "utf8")).toBe(colon("tour-guide"));
    const view = inspectSeatSkills(seat, null);
    expect(view.skills.map((s) => s.id)).toEqual(["queue-handoff"]);
    expect(view.rejected).toEqual(catalog.rejected);
  });

  it("when every file is rejected, gives each one's reason rather than an unexplained empty list", () => {
    const paths = codexSeat();
    const yaml = put(paths, "a-tour", colon("a-tour"));
    const missing = put(paths, "b-bare", noDescription("b-bare"));
    const catalog = writeSeatSkillCatalog(paths);
    expect(catalog.count).toBe(0);
    expect(readFileSync(catalog.path, "utf8")).toContain("No OpenRig skills are kept for this seat.");
    expect(catalog.rejected).toEqual([
      { path: yaml, reason: expect.stringContaining("frontmatter YAML parse error: ") },
      { path: missing, reason: "frontmatter missing required `description` field" },
    ]);
    expect(seatSkillRejectionNotes(catalog)).toHaveLength(2);
    expect(inspectSeatSkills(seat, null)).toMatchObject({ skills: [], rejected: catalog.rejected });
  });

  it("an empty storage and a folder without a SKILL.md name nothing", () => {
    const paths = codexSeat();
    mkdirSync(join(paths.skillsRoot, "notes-only"), { recursive: true });
    const catalog = writeSeatSkillCatalog(paths);
    expect(catalog.rejected).toEqual([]);
    expect(readFileSync(catalog.path, "utf8")).toContain("No OpenRig skills are kept for this seat.");
    expect(seatSkillRejectionNotes(catalog)).toEqual([]);
    expect(inspectSeatSkills(seat, null)).toMatchObject({ skills: [], rejected: [] });
  });

  it.skipIf(process.getuid?.() === 0)("names a skill file it can't read, apart from one it can't parse", () => {
    const paths = codexSeat();
    const locked = put(paths, "locked", good("locked"));
    chmodSync(locked, 0o000);
    try {
      const catalog = writeSeatSkillCatalog(paths);
      expect(catalog.rejected).toEqual([{ path: locked, reason: expect.stringMatching(/^SKILL\.md read error: EACCES/) }]);
    } finally { chmodSync(locked, 0o644); }
  });

  it.skipIf(process.getuid?.() === 0)("tells the seat it couldn't read the skills folder, with the reason, instead of saying none are kept", () => {
    const paths = codexSeat();
    put(paths, "queue-handoff", good("queue-handoff"));
    chmodSync(paths.skillsRoot, 0o000);
    try {
      const catalog = writeSeatSkillCatalog(paths);
      const text = readFileSync(catalog.path, "utf8");
      expect(text).toContain("OpenRig couldn't read this seat's skills folder (EACCES: ");
      expect(text).toContain("), so this list can't say which skills the seat has.");
      expect(text).not.toContain("No OpenRig skills are kept");
      expect(catalog).toMatchObject({ count: 0, rejected: [{ path: paths.skillsRoot, reason: expect.stringMatching(/^skills folder read error: EACCES/) }] });
    } finally { chmodSync(paths.skillsRoot, 0o755); }
  });

  it("a kept catalog says the current scan couldn't index the file and the catalog wasn't rewritten", () => {
    const paths = codexSeat();
    put(paths, "queue-handoff", good("queue-handoff"));
    writeSeatSkillCatalog(paths);
    const edited = `${readFileSync(paths.catalogPath, "utf8")}\nA person's own line.\n`;
    writeFileSync(paths.catalogPath, edited);
    const bad = put(paths, "tour-guide", colon("tour-guide"));
    const catalog = writeSeatSkillCatalog(paths);
    expect(catalog).toMatchObject({ kept: true, reason: "edited", rejected: [{ path: bad }] });
    const [note] = seatSkillRejectionNotes(catalog);
    expect(note).toContain(`seat_skill_not_indexed: ${bad}: `);
    expect(note).toContain("The current scan couldn't index it; the catalog was kept as it is, not rewritten; the file is unchanged.");
    expect(note).not.toContain("leaves it out");
    expect(readFileSync(paths.catalogPath, "utf8")).toBe(edited);
  });

  it("a corrected file clears on the next scan, while notes already given stay as they were", () => {
    const paths = codexSeat();
    put(paths, "tour-guide", colon("tour-guide"));
    const earlier = seatSkillRejectionNotes(writeSeatSkillCatalog(paths));
    put(paths, "tour-guide", `---\nname: tour-guide\ndescription: "folders with tour: true"\n---\n\nbody\n`);
    const catalog = writeSeatSkillCatalog(paths);
    expect(catalog).toMatchObject({ count: 1, rejected: [] });
    expect(inspectSeatSkills(seat, null).rejected).toEqual([]);
    expect(earlier).toHaveLength(1);
  });

  it("the skills audit covers Codex seats' own skills too, and names their rejected files", async () => {
    const paths = codexSeat();
    put(paths, "queue-handoff", good("queue-handoff"));
    put(paths, "tour-guide", colon("tour-guide"));
    const claude = seatSkillPaths({ rigId: "rig-1", logicalId: "dev.qa", runtime: "claude-code" }, home);
    put(claude, "review-pr", good("review-pr"));
    expect(listSeatSkillRoots(home, "codex")).toEqual([paths.skillsRoot]);
    expect(listSeatSkillRoots(home)).toEqual([claude.skillsRoot]);
    const audited = await discoverSkillsWithProvenance({ runtime: "codex", homedir: home, cwd: join(home, "project"), skillsRoot: join(home, "library"),
      seatSkillRoots: listSeatSkillRoots(home, "codex") });
    expect(audited.skills).toEqual([expect.objectContaining({ id: "queue-handoff", sourceKind: "seat_material", shadowed: false })]);
    expect(audited.rejected).toEqual([{ path: join(paths.skillsRoot, "tour-guide"), reason: expect.stringContaining("frontmatter YAML parse error: ") }]);
  });
});
