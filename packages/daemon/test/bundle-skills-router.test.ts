import { describe, it, expect, beforeEach, afterEach } from "vitest";
import nodePath from "node:path";
import realFs from "node:fs";
import os from "node:os";
import { routeSkills, type SkillsRouterFsOps, type RouteSkillsInput } from "../src/domain/bundle-skills-router.js";

// Item 6 / slice-05 Checkpoint 7.2: bundle-skills-router pure-function tests.

function mockFs(initialFiles: Record<string, string> = {}): SkillsRouterFsOps & { _written: Map<string, string>; _mkdirpCalls: string[] } {
  const written = new Map<string, string>(Object.entries(initialFiles));
  const mkdirpCalls: string[] = [];
  return {
    _written: written,
    _mkdirpCalls: mkdirpCalls,
    exists: (p: string) => written.has(p),
    copyFile: (src: string, dest: string) => {
      const v = written.get(src);
      if (v === undefined) throw new Error(`File not found in mock: ${src}`);
      written.set(dest, v);
    },
    mkdirp: (p: string) => { mkdirpCalls.push(p); },
    readFileBuffer: (p: string) => Buffer.from(written.get(p) ?? "", "utf-8"),
    statMode: () => 0o100644,
  };
}

const BUNDLE_ROOT = "/bundle/root";
const TARGET = "/operator/.openrig/skills";

function makeInput(overrides?: Partial<RouteSkillsInput>): RouteSkillsInput {
  return {
    bundleRoot: BUNDLE_ROOT,
    declaredSkills: [],
    targetSkillsDir: TARGET,
    ...overrides,
  };
}

describe("routeSkills", () => {
  // R1: empty skills list → empty records + target dir mkdirp'd
  it("empty declaredSkills produces empty records but still mkdirp's target", () => {
    const fs = mockFs();
    const result = routeSkills(makeInput(), fs);
    expect(result.records).toEqual([]);
    expect(result.routedCount).toBe(0);
    expect(result.rejectedCount).toBe(0);
    expect(fs._mkdirpCalls).toContain(TARGET);
  });

  // R2: routes one skill end-to-end
  it("routes one skill: source file copied to target with installedAt populated", () => {
    const fs = mockFs({
      [`${BUNDLE_ROOT}/skills/foo/SKILL.md`]: "# foo skill body",
    });
    const result = routeSkills(makeInput({ declaredSkills: ["skills/foo/SKILL.md"] }), fs);
    expect(result.routedCount).toBe(1);
    expect(result.rejectedCount).toBe(0);
    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.installedAt).toBe(`${TARGET}/foo/SKILL.md`);
    expect(fs._written.get(`${TARGET}/foo/SKILL.md`)).toBe("# foo skill body");
  });

  // R3: routes multiple skills; preserves directory layout
  it("routes multiple skills preserving the per-skill directory layout under target", () => {
    const fs = mockFs({
      [`${BUNDLE_ROOT}/skills/foo/SKILL.md`]: "foo",
      [`${BUNDLE_ROOT}/skills/bar/SKILL.md`]: "bar",
      [`${BUNDLE_ROOT}/skills/bar/helper.md`]: "bar-helper",
    });
    const result = routeSkills(
      makeInput({ declaredSkills: ["skills/foo/SKILL.md", "skills/bar/SKILL.md", "skills/bar/helper.md"] }),
      fs,
    );
    expect(result.routedCount).toBe(3);
    expect(fs._written.get(`${TARGET}/foo/SKILL.md`)).toBe("foo");
    expect(fs._written.get(`${TARGET}/bar/SKILL.md`)).toBe("bar");
    expect(fs._written.get(`${TARGET}/bar/helper.md`)).toBe("bar-helper");
  });

  // R4: missing source file produces "missing" record (skipped, not error)
  it("missing source file is skipped with status=missing (honest-scoping)", () => {
    const fs = mockFs(); // empty — no skill files
    const result = routeSkills(
      makeInput({ declaredSkills: ["skills/absent/SKILL.md"] }),
      fs,
    );
    expect(result.routedCount).toBe(0);
    expect(result.rejectedCount).toBe(1);
    expect(result.records[0]!.status).toBe("missing");
    expect(result.records[0]!.detail).toContain("not present");
  });

  // R5: unsafe path escaping bundle workspace is rejected
  it("unsafe declared path (../traversal) escapes bundle workspace and is rejected", () => {
    const fs = mockFs();
    const result = routeSkills(
      makeInput({ declaredSkills: ["../escape/SKILL.md"] }),
      fs,
    );
    expect(result.routedCount).toBe(0);
    expect(result.rejectedCount).toBe(1);
    expect(result.records[0]!.status).toBe("unsafe");
    expect(result.records[0]!.detail).toContain("escapes bundle workspace");
  });

  // R6: mixed list — routed + missing + unsafe in one call
  it("mixed declared list aggregates correctly across routed/missing/unsafe", () => {
    const fs = mockFs({
      [`${BUNDLE_ROOT}/skills/ok/SKILL.md`]: "ok",
    });
    const result = routeSkills(
      makeInput({ declaredSkills: ["skills/ok/SKILL.md", "skills/absent/SKILL.md", "../escape/SKILL.md"] }),
      fs,
    );
    expect(result.records).toHaveLength(3);
    expect(result.routedCount).toBe(1);
    expect(result.rejectedCount).toBe(2);
    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[1]!.status).toBe("missing");
    expect(result.records[2]!.status).toBe("unsafe");
  });

  // R7-B1: target-side path containment (B1 repair on
  // qitem-20260518215234-f84fff45). Declared path "skills/../outside/SKILL.md"
  // passes SOURCE containment (resolves under bundleRoot since the leading
  // "skills/" segment is consumed before ../) but after the leading "skills/"
  // strip becomes "../outside/SKILL.md" which would escape targetSkillsDir.
  // Must be rejected.
  it("declared path that would escape target skills dir after prefix strip is rejected", () => {
    // Source file exists under bundleRoot (passes source containment) but the
    // resolved target after strip escapes target dir.
    const fs = mockFs({
      // Source is reachable from bundleRoot via "skills/../outside/SKILL.md"
      // which resolves to "<bundleRoot>/outside/SKILL.md".
      [`${BUNDLE_ROOT}/outside/SKILL.md`]: "would-escape-target",
    });
    const result = routeSkills(
      makeInput({ declaredSkills: ["skills/../outside/SKILL.md"] }),
      fs,
    );
    expect(result.routedCount).toBe(0);
    expect(result.rejectedCount).toBe(1);
    expect(result.records[0]!.status).toBe("unsafe");
    expect(result.records[0]!.detail).toContain("escapes target skills library");
    // Crucially: no write happened outside target.
    expect(fs._written.has(`${TARGET}/../outside/SKILL.md`)).toBe(false);
    expect(fs._written.has(nodePath.resolve(`${TARGET}/../outside/SKILL.md`))).toBe(false);
  });

  // R8: non-"skills/" prefixed declared path is honored as-is (no leading strip)
  it("declared path without leading skills/ prefix routes verbatim", () => {
    const fs = mockFs({
      [`${BUNDLE_ROOT}/custom/path/X.md`]: "x",
    });
    const result = routeSkills(
      makeInput({ declaredSkills: ["custom/path/X.md"] }),
      fs,
    );
    expect(result.routedCount).toBe(1);
    expect(result.records[0]!.installedAt).toBe(`${TARGET}/custom/path/X.md`);
  });

  it("can keep package-shaped bundle payloads outside the managed catalog without changing source lookup", () => {
    const packageRoot = "/operator/.openrig/packages";
    const source = `${BUNDLE_ROOT}/packages/test-pkg/skills/DUAL.md`;
    const fs = mockFs({ [source]: "dual" });

    const result = routeSkills(makeInput({
      declaredSkills: ["packages/test-pkg/skills/DUAL.md"],
      targetSkillsDir: packageRoot,
      targetPrefixToStrip: "packages/",
    }), fs);

    expect(result).toMatchObject({ routedCount: 1, rejectedCount: 0 });
    expect(result.records[0]!.installedAt).toBe(`${packageRoot}/test-pkg/skills/DUAL.md`);
    expect(fs._written.get(`${packageRoot}/test-pkg/skills/DUAL.md`)).toBe("dual");
  });
});

describe("routeSkills copies bytes through the real filesystem", () => {
  it("a non-UTF-8 file arrives byte-identical", () => {
    const root = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "bundle-skills-router-bytes-"));
    try {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x80, 0x00, 0xc3, 0x28, 0xff, 0xfe]);
      const bundleRoot = nodePath.join(root, "bundle");
      realFs.mkdirSync(nodePath.join(bundleRoot, "skills/blob"), { recursive: true });
      realFs.writeFileSync(nodePath.join(bundleRoot, "skills/blob", "logo.png"), bytes);
      const target = nodePath.join(root, "target");
      const result = routeSkills(
        { ...makeInput(), bundleRoot, declaredSkills: ["skills/blob/logo.png"], targetSkillsDir: target },
        { exists: realFs.existsSync, mkdirp: (p) => realFs.mkdirSync(p, { recursive: true }), copyFile: realFs.copyFileSync, readFileBuffer: (p) => realFs.readFileSync(p), statMode: (p) => realFs.statSync(p).mode },
      );
      expect(result.routedCount).toBe(1);
      const installedAt = result.records[0]!.installedAt!;
      expect(realFs.readFileSync(installedAt).equals(bytes)).toBe(true);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// A bundle's skills[] names a destination file in the operator's library. Today's install copies over
// an installed file of the same name; what it did not say was that it replaced one. Same report as the
// plugins router: the changed file is named, and a byte-identical copy writes nothing.
describe("bundle-skills-router — reports which installed skill files an install changed", () => {
  let root: string;
  let bundleRoot: string;
  let skillsDir: string;

  beforeEach(() => {
    root = realFs.mkdtempSync(nodePath.join(os.tmpdir(), "bundle-skills-changed-"));
    bundleRoot = nodePath.join(root, "bundle");
    skillsDir = nodePath.join(root, "packages");
  });

  afterEach(() => {
    realFs.rmSync(root, { recursive: true, force: true });
  });

  function write(base: string, rel: string, content: string): void {
    const full = nodePath.join(base, rel);
    realFs.mkdirSync(nodePath.dirname(full), { recursive: true });
    realFs.writeFileSync(full, content);
  }

  function realFsOps(record?: { copies: string[] }): SkillsRouterFsOps {
    return {
      exists: (p) => realFs.existsSync(p),
      copyFile: (s, d) => { record?.copies.push(d); realFs.copyFileSync(s, d); },
      mkdirp: (p) => { realFs.mkdirSync(p, { recursive: true }); },
      readFileBuffer: (p) => realFs.readFileSync(p),
      statMode: (p) => realFs.statSync(p).mode,
    };
  }

  function route(record?: { copies: string[] }): ReturnType<typeof routeSkills> {
    return routeSkills(
      { bundleRoot, declaredSkills: ["packages/or1/SKILL.md"], targetSkillsDir: skillsDir, targetPrefixToStrip: "packages/" },
      realFsOps(record),
    );
  }

  it("replaces an installed skill file and names it", () => {
    write(bundleRoot, "packages/or1/SKILL.md", "bundle version");
    write(skillsDir, "or1/SKILL.md", "installed version");

    const result = route();

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles).toEqual(["or1/SKILL.md"]);
    expect(realFs.readFileSync(nodePath.join(skillsDir, "or1/SKILL.md"), "utf-8")).toBe("bundle version");
  });

  it("does not skip the copy when the installed skill file's permission differs", () => {
    write(bundleRoot, "packages/or1/tool.sh", "#!/bin/sh\n");
    write(skillsDir, "or1/tool.sh", "#!/bin/sh\n");
    const modes = new Map<string, number>([
      [nodePath.join(bundleRoot, "packages/or1/tool.sh"), 0o100755],
      [nodePath.join(skillsDir, "or1/tool.sh"), 0o100644],
    ]);

    const result = routeSkills(
      { bundleRoot, declaredSkills: ["packages/or1/tool.sh"], targetSkillsDir: skillsDir, targetPrefixToStrip: "packages/" },
      { ...realFsOps(), statMode: (p) => modes.get(p) ?? 0o100644 },
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(realFs.readFileSync(nodePath.join(skillsDir, "or1/tool.sh"), "utf-8")).toBe("#!/bin/sh\n");
  });

  it("replaces an installed skill file the process cannot read", () => {
    write(bundleRoot, "packages/or1/SKILL.md", "bundle version");
    write(skillsDir, "or1/SKILL.md", "installed version");
    const unreadable = nodePath.join(skillsDir, "or1/SKILL.md");
    const base = realFsOps();
    const readGuard: SkillsRouterFsOps = {
      ...base,
      readFileBuffer: (p) => {
        if (p === unreadable) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return base.readFileBuffer(p);
      },
    };

    const result = routeSkills(
      { bundleRoot, declaredSkills: ["packages/or1/SKILL.md"], targetSkillsDir: skillsDir, targetPrefixToStrip: "packages/" },
      readGuard,
    );

    expect(result.records[0]!.status).toBe("routed");
    expect(realFs.readFileSync(unreadable, "utf-8")).toBe("bundle version");
  });

  it("writes nothing and says already_installed when the file already matches", () => {
    write(bundleRoot, "packages/or1/SKILL.md", "same bytes");
    write(skillsDir, "or1/SKILL.md", "same bytes");
    const copies: string[] = [];

    expect(route({ copies }).records[0]!.status).toBe("already_installed");
    expect(copies).toEqual([]);
  });

  it("copies a skill file the library does not have and names it", () => {
    write(bundleRoot, "packages/or1/SKILL.md", "new");

    const result = route();

    expect(result.records[0]!.status).toBe("routed");
    expect(result.records[0]!.changedFiles).toEqual(["or1/SKILL.md"]);
    expect(realFs.readFileSync(nodePath.join(skillsDir, "or1/SKILL.md"), "utf-8")).toBe("new");
  });
});
