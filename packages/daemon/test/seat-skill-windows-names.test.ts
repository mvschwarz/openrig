// A seat's skills under Windows path and folder-name rules, on any machine. process.platform reads win32 only around the
// calls under test, node:path stays this machine's own, and the two native Windows file helpers a replacement write uses
// are stood in for by plain file moves. None of this runs on Windows: only the rules OpenRig applies are exercised.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath, { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/domain/private-text-file.js", async (importOriginal) => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  return { ...(await importOriginal<object>()), createWindowsPrivateDirectory: (parent: string) => fs.mkdtempSync(path.join(parent, ".openrig-private-")) };
});
vi.mock("../src/domain/windows-owned-text.js", async (importOriginal) => {
  const fs = await import("node:fs");
  return { ...(await importOriginal<object>()), replaceWindowsFilePreservingMetadata: (target: string, staging: string) => fs.renameSync(staging, target) };
});
const storage = await import("../src/domain/seat-skill-storage.js");
const { applySeatSkills } = await import("../src/domain/seat-skill-apply.js");
const { createAllMigrationsTestDb } = await import("./helpers/test-db-template.js");

const roots: string[] = [];
const dbs: Array<{ close(): void }> = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const db of dbs.splice(0)) db.close();
});
const onWindows = async <T>(run: () => T | Promise<T>): Promise<T> => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try { return await run(); } finally { Object.defineProperty(process, "platform", platform); }
};
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const skill = (id: string) => `---\nname: ${id}\ndescription: Use when ${id}.\n---\n\n# ${id}\n`;

describe("a nested skill file's name inside its folder, under Windows path rules", () => {
  it("is `/`-separated, as a source folder's files are read, so an unchanged nested file isn't taken for one the source gained", () => {
    const root = "C:\\Users\\me\\.openrig\\state\\seats\\rig\\dev.impl\\codex\\skills";
    expect(storage.seatSkillFileParts?.(root, `${root}\\kit\\scripts\\check.sh`, nodePath.win32)).toEqual({ folder: "kit", rel: "scripts/check.sh" });
    expect(storage.seatSkillFileParts?.(root, `${root}\\kit\\SKILL.md`, nodePath.win32)).toEqual({ folder: "kit", rel: "SKILL.md" });
    expect(storage.seatSkillFileParts?.(root, `${root}\\loose.md`, nodePath.win32)).toBeNull();
    expect(storage.seatSkillFileParts?.(root, "C:\\elsewhere\\kit\\SKILL.md", nodePath.win32)).toBeNull();
    // This machine's own rules give the same name.
    expect(storage.seatSkillFileParts?.("/s/skills", "/s/skills/kit/scripts/check.sh", nodePath.posix)).toEqual({ folder: "kit", rel: "scripts/check.sh" });
  });
});

describe("a declared skill whose folder name has two spellings in the seat's storage (Windows)", () => {
  /** A Codex seat whose spec declares foo, with OpenRig's unchanged copy of it under both `foo` and `%66oo`. */
  function seat() {
    const home = mkdtempSync(join(tmpdir(), "seat-win-names-"));
    roots.push(home);
    const ref = { nodeId: "node-1", rigId: `rig-${Math.random().toString(36).slice(2)}`, logicalId: "dev.impl", runtime: "codex" as const,
      sessionName: "dev-impl@team", cwd: join(home, "project") };
    mkdirSync(ref.cwd, { recursive: true });
    const paths = storage.seatSkillPaths({ rigId: ref.rigId, logicalId: ref.logicalId, runtime: "codex" });
    roots.push(paths.root);
    const source = join(home, "agent", "foo");
    put(join(source, "SKILL.md"), skill("foo"));
    const copies = ["foo", "%66oo"].map((name) => join(paths.skillsRoot, name, "SKILL.md"));
    for (const copy of copies) {
      put(copy, skill("foo"));
      storage.recordSeatSkillWrite(paths.skillsRoot, copy, join(source, "SKILL.md"), skill("foo"));
    }
    const today = { selected: new Set(["foo"]), following: [], declared: [{ id: "foo", source }] };
    const db = createAllMigrationsTestDb();
    dbs.push(db);
    return { ref, paths, copies, today, db, catalog: join(home, "catalog") };
  }

  it("is still declared: neither spelling is no longer declared, and each names why", async () => {
    const s = seat();
    const states = await onWindows(() => storage.seatSkillStates(s.paths, s.today));
    expect(states.noLongerDeclared).toEqual({ openrigs: [], kept: [] });
    for (const name of ["foo", "%66oo"]) {
      const row = states.skills.find((candidate) => candidate.folder === nodePath.resolve(s.paths.skillsRoot, name));
      expect(row).toMatchObject({ declared: "unknown", resolved: "unknown", projected: "current" });
      expect(row?.notes.join(" ")).toContain("its name is a spelling of foo, which today's spec declares but whose folder can't be resolved (Ambiguous resource directories for foo");
    }
    const declared = states.skills.find((row) => row.folder === null);
    expect(declared).toMatchObject({ id: "foo", declared: "declared", declaredBy: "agent_spec" });
    expect(declared?.notes.join(" ")).toContain("Ambiguous resource directories for foo");
  });

  it("an apply keeps both copies and their records and names the ambiguity; once one spelling is left it applies as usual, and a true deselection still removes the copy", async () => {
    const s = seat();
    const applied = await onWindows(() => applySeatSkills({ db: s.db, seat: s.ref, occupant: null, catalogRoot: s.catalog, today: s.today }));
    expect(applied.disk.ok).toBe(true);
    expect(applied.disk.removed).toEqual([]);
    expect(applied.disk.declared?.noLongerDeclared).toEqual({ removed: [], kept: [] });
    expect(applied.disk.declared?.kept.join("\n")).toContain(`Apply: kept foo: its skill folder can't be resolved in ${s.paths.skillsRoot}`);
    for (const copy of s.copies) {
      expect(readFileSync(copy, "utf8")).toBe(skill("foo"));
      expect(readFileSync(s.paths.projectionsPath, "utf8")).toContain(JSON.stringify(copy));
    }
    expect(applied.inspection.comparison?.skills.map((row) => row.notes.join(" ")).join("\n")).toContain("Ambiguous resource directories for foo");

    // The stray spelling goes: foo resolves again, and the apply takes it as declared.
    rmSync(dirname(s.copies[1]!), { recursive: true, force: true });
    const resolved = await onWindows(() => applySeatSkills({ db: s.db, seat: s.ref, occupant: null, catalogRoot: s.catalog, today: s.today }));
    expect(resolved.disk.removed).toEqual([]);
    expect(readFileSync(s.copies[0]!, "utf8")).toBe(skill("foo"));
    expect(resolved.inspection.comparison?.skills.find((row) => row.id === "foo")).toMatchObject({ declared: "declared", folder: nodePath.resolve(s.paths.skillsRoot, "foo") });

    // The spec stops declaring foo: OpenRig's unchanged copy goes, as for any skill no longer declared.
    const deselected = await onWindows(() => applySeatSkills({ db: s.db, seat: s.ref, occupant: null, catalogRoot: s.catalog,
      today: { selected: new Set<string>(), following: [], declared: [] } }));
    expect(deselected.disk.declared?.noLongerDeclared.removed).toEqual(["foo"]);
    expect(existsSync(s.copies[0]!)).toBe(false);
  });
});
