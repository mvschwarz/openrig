import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSeatContext, type SeatContextInput } from "../src/domain/seat-context.js";
import { checkSeatContext, findByName, foreignPath, pathsIn, pickByWords, skillMentionsIn, type CheckEnv } from "../src/domain/context-check.js";
import type { ResolvedStartupFile } from "../src/domain/runtime-adapter.js";

function write(p: string, text: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }
const block = (id: string, body: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->\n${body}\n<!-- END OpenRig MANAGED BLOCK: ${id} -->`;

/** A seat on disk: a home, a rig folder with a culture file, an OpenRig asset, and its CLAUDE.md. */
function seat(guidanceText: (paths: { home: string; rig: string }) => string, rigCulture = "# Team culture\nShip it.") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "context-check-"));
  const home = path.join(root, "home", "me");
  const rig = path.join(home, "rigs", "acme");
  const assets = path.join(root, "assets");
  const cwd = path.join(home, "work", "seat");
  fs.mkdirSync(cwd, { recursive: true });
  const culture = write(path.join(assets, "guidance", "CULTURE-default.md"), "# OpenRig culture\nRead /nowhere/at/all.md");
  const rigCultureFile = write(path.join(rig, "CULTURE.md"), rigCulture);
  const files: ResolvedStartupFile[] = [
    { path: "CULTURE-default.md", absolutePath: culture, ownerRoot: assets, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
    { path: "CULTURE.md", absolutePath: rigCultureFile, ownerRoot: rig, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] },
  ];
  const guidanceFile = write(path.join(cwd, "CLAUDE.md"),
    `${guidanceText({ home, rig })}\n\n${block("CULTURE-default.md", "# OpenRig culture\nRead /nowhere/at/all.md")}\n\n${block("CULTURE.md", rigCulture)}\n`);
  const input: SeatContextInput = {
    rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: "dev1-impl@acme", runtime: "claude-code", cwd, launchedAt: "2026-12-24T08:00:00.000Z",
    guidanceFile, startupFiles: files, startupActions: [], projectionEntries: [],
    seatSkills: [
      { id: "deploy", description: "Use when deploying the app to production", file: path.join(root, "s", "deploy", "SKILL.md") },
      { id: "review", description: "", file: path.join(root, "s", "review", "SKILL.md") },
      { id: "triage", description: "Use when sorting incoming bug reports by severity", file: path.join(root, "s", "triage", "SKILL.md") },
    ],
    assetsRoot: assets, home,
  };
  const env = (extra: Partial<CheckEnv> = {}): CheckEnv => ({
    resolveLibrary: (ref) => ref === "team/start-here.md" ? { ok: true }
      : ref === "team/start.md" ? { ok: false, message: "its pack has no file by that name.", candidates: ["team/start-here.md", "team/map.md"] }
      : { ok: false, message: "no context pack holds it." },
    protectedRoots: [assets], home, now: () => new Date("2026-12-24T12:00:00Z"), ...extra,
  });
  return { root, home, rig, assets, cwd, guidanceFile, rigCultureFile, input, env };
}

describe("reading references in text", () => {
  it("finds absolute and home paths in prose, never in fences, placeholders, routes or slash commands", () => {
    const text = "Read /etc/team/a.md and ~/notes/b.md.\nRun /compact.\n```\ncat /etc/in/fence.md\n```\nWorktrees go in ~/work/wt/<name>.\nGET /api/rigs/x\n";
    expect(pathsIn(text).map((p) => [p.path, p.line])).toEqual([["/etc/team/a.md", 1], ["~/notes/b.md", 1]]);
  });
  it("preserves colons in filenames while removing trailing line and column references", () => {
    const text = [
      "Read /home/me/skills/shared:orchestration-team/SKILL.md.",
      "Read ~/skills/shared:orchestration-team/SKILL.md:48.",
      "Read /home/me/notes:review.md.",
      "Read /home/me/file.md:48 and /home/me/file.md:48:7.",
      "Read /home/me/skills/shared:orchestration-team/SKILL.md:48#details.",
    ].join("\n");
    expect(pathsIn(text)).toEqual([
      { path: "/home/me/skills/shared:orchestration-team/SKILL.md", line: 1 },
      { path: "~/skills/shared:orchestration-team/SKILL.md", line: 2 },
      { path: "/home/me/notes:review.md", line: 3 },
      { path: "/home/me/file.md", line: 4 },
      { path: "/home/me/file.md", line: 4 },
      { path: "/home/me/skills/shared:orchestration-team/SKILL.md", line: 5 },
    ]);
  });
  it("checks the full namespaced skill path on disk and reports only a genuinely missing file", () => {
    const s = seat(({ home }) => `Read ${home}/skills/shared:orchestration-team/SKILL.md:48.\nRead ${home}/skills/shared:missing/SKILL.md.`);
    write(path.join(s.home, "skills", "shared:orchestration-team", "SKILL.md"), "# Orchestration");
    const findings = checkSeatContext(buildSeatContext(s.input), s.env()).findings
      .filter((f) => f.kind === "path" && f.ref.startsWith(`${s.home}/skills/`));
    expect(findings.map((f) => [f.severity, f.ref])).toEqual([
      ["gap", `${s.home}/skills/shared:missing/SKILL.md`],
    ]);
  });
  it.each([
    ["Read /home/me/a.md:/home/me/b.md before you start.", "/home/me/a.md"],
    ["export PATH=/usr/bin:/bin", "/usr/bin"],
    ["export PATH=/usr/bin:node_modules/.bin", "/usr/bin"],
    ['export PATH="/usr/bin:node_modules/.bin"', "/usr/bin"],
    ["Read /home/me/a.md:12-20", "/home/me/a.md"],
    ["Mount /srv/data:/data:ro", "/srv/data"],
    ["Run /home/me/test_x.py::test_one", "/home/me/test_x.py"],
    ["See /home/me/check.ts:pathsIn", "/home/me/check.ts"],
  ])("keeps colon-separated expressions from becoming a filename: %s", (text, expected) => {
    expect(pathsIn(text)).toEqual([{ path: expected, line: 1 }]);
  });
  it.each([
    "PYTHONPATH=/home/me/lib:vendor", "export PYTHONPATH=/home/me/lib:vendor",
    'PYTHONPATH="/home/me/lib:vendor"', "export PYTHONPATH='/home/me/lib:vendor'",
    "LD_LIBRARY_PATH=/home/me/lib:vendor", "export LD_LIBRARY_PATH=/home/me/lib:vendor",
    "LD_LIBRARY_PATH='/home/me/lib:vendor'", 'export LD_LIBRARY_PATH="/home/me/lib:vendor"',
    "NODE_PATH=/home/me/lib:vendor", "CPATH=/home/me/lib:vendor",
  ])("reads a search-path assignment as entries: %s", (text) => {
    expect(pathsIn(text)).toEqual([{ path: "/home/me/lib", line: 1 }]);
  });
  it("finds every absolute and home-relative entry in quoted and unquoted search-path lists", () => {
    expect(pathsIn('export LD_LIBRARY_PATH="/home/me/one:vendor:/home/me/two:~/lib/three"\nPYTHONPATH=vendor:/home/me/four::/home/me/five')).toEqual([
      { path: "/home/me/one", line: 1 }, { path: "/home/me/two", line: 1 }, { path: "~/lib/three", line: 1 },
      { path: "/home/me/four", line: 2 }, { path: "/home/me/five", line: 2 },
    ]);
  });
  it("reports a missing absolute search-path entry while retaining existing entries", () => {
    const s = seat(({ home }) => `export PYTHONPATH="${home}/lib:vendor:${home}/missing:${home}/other"`);
    fs.mkdirSync(path.join(s.home, "lib")); fs.mkdirSync(path.join(s.home, "other"));
    expect(checkSeatContext(buildSeatContext(s.input), s.env()).findings
      .filter((f) => f.kind === "path" && f.ref.startsWith(`${s.home}/`)).map((f) => [f.severity, f.ref]))
      .toEqual([["gap", `${s.home}/missing`]]);
  });
  it.each(["", '"', "'"])("repairs a search-path entry with quote %j, retaining the relative entry", (quote) => {
    const s = seat(({ home }) => `export PYTHONPATH=${quote}${home}/lib:vendor${quote}`);
    const replacement = write(path.join(s.home, "moved/lib"), "Moved reference");
    const original = fs.readFileSync(s.guidanceFile, "utf8");
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings
      .find((f) => f.ref === `${s.home}/lib`);
    expect(finding?.severity).toBe("gap");
    expect(finding?.repair?.after).toBe(`export PYTHONPATH=${quote}${replacement}:vendor${quote}`);
    expect(fs.readFileSync(s.guidanceFile, "utf8")).toBe(original);
  });
  it("keeps a search-path gap without inserting the only colon-containing candidate", () => {
    const s = seat(({ home }) => `export PYTHONPATH="${home}/missing/lib:vendor"`);
    write(path.join(s.home, "shared:tools/lib"), "Only same-named candidate");
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find(f => f.ref === `${s.home}/missing/lib`);
    expect(finding?.severity).toBe("gap");
    expect(finding?.repair).toBeUndefined();
  });
  it("still repairs an ordinary colon filename beside a search-path assignment", () => {
    const s = seat(({ home }) => `PYTHONPATH=${home}/existing:vendor Read ${home}/missing/shared:tool.`);
    write(path.join(s.home, "existing"), "Existing search-path entry");
    const candidate = write(path.join(s.home, "shared:tools/shared:tool"), "Only ordinary file candidate");
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find(f => f.ref === `${s.home}/missing/shared:tool`);
    expect(finding?.severity).toBe("gap");
    expect(finding?.repair?.after).toBe(`PYTHONPATH=${s.home}/existing:vendor Read ${candidate}.`);
  });
  it("preserves namespaced filenames outside known search-path assignments on the same line", () => {
    expect(pathsIn('PYTHONPATH=/home/me/lib:vendor; FILE=/skills/provider:skill Read /skills/provider:skill')).toEqual([
      { path: "/home/me/lib", line: 1 }, { path: "/skills/provider:skill", line: 1 }, { path: "/skills/provider:skill", line: 1 },
    ]);
    expect(pathsIn('OUTPUT_PATH="/skills/provider:skill"')).toEqual([{ path: "/skills/provider:skill", line: 1 }]);
  });
  it("repairs only the missing namespaced reference, preserving a longer filename and numeric suffix", () => {
    const s = seat(({ home }) => `Read ${home}/skills/shared:review:extra then ${home}/skills/shared:review:48:7.`);
    const extra = path.join(s.home, "skills/shared:review:extra");
    const replacement = path.join(s.home, "skills/new/shared:review");
    write(extra, "Existing longer filename");
    write(replacement, "Moved reference");
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings
      .find((f) => f.ref === `${s.home}/skills/shared:review`);
    expect(finding?.repair?.after).toBe(`Read ${extra} then ${replacement}:48:7.`);
    expect(fs.readFileSync(extra, "utf8")).toBe("Existing longer filename");
  });
  it("offers no destructive path repair for existing colon-separated files or a line range", () => {
    const s = seat(({ home }) => `Read ${home}/a.md:${home}/b.md before you start.\nRead ${home}/a.md:12-20.`);
    write(path.join(s.home, "a.md"), "a");
    write(path.join(s.home, "b.md"), "b");
    expect(checkSeatContext(buildSeatContext(s.input), s.env()).findings
      .filter((f) => f.kind === "path" && f.ref.startsWith(`${s.home}/`))).toEqual([]);
  });
  it("skips paths the text tells the seat to create, across a sentence that runs onto the next line", () => {
    expect(pathsIn("Make a key: ssh-keygen -f ~/keys/deploy\n`~/PAUSE` pauses every agent (all of\nthem): don't create it")).toEqual([]);
  });
  it("judges a create by the path's own sentence: a neighbouring sentence, or 'make sure', doesn't hide a path to read", () => {
    const text = "Read ~/work/PLAN.md before you start.\nMake worktrees on this box.\nMake sure you read ~/work/GONE.md first.\nRun ssh-keygen -f ~/keys/deploy here.";
    expect(pathsIn(text).map((p) => [p.path, p.line])).toEqual([["~/work/PLAN.md", 1], ["~/work/GONE.md", 3]]);
  });
  it("doesn't read an install target as a file to read", () => {
    const text = "Run it with `--target ~/rigs/workshop`, not the bare link.\nThe kit installs into ~/kits/new.\nWithout it, it lands in ~/rigs/other.\nRead ~/rigs/notes.md first.";
    expect(pathsIn(text).map((p) => p.path)).toEqual(["~/rigs/notes.md"]);
  });
  it("doesn't read the end of a shell expression as a path", () => {
    expect(pathsIn("See $(rig config get topology.root)/rigs/acme/LEARNED.md and ${HOME}/notes/today.md.")).toEqual([]);
  });
  it("finds skills the text names next to the word skill", () => {
    expect(skillMentionsIn("Use the `deploy` skill. Load skill `audit-log`. Skill(review). The `<name>` skill.").map((s) => s.name)).toEqual(["deploy", "audit-log", "review"]);
  });
});

describe("findByName", () => {
  it("says when its bound cut the search short, so one file found isn't called the only one", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "find-by-name-"));
    for (let i = 0; i < 30; i++) write(path.join(root, `d${String(i).padStart(2, "0")}`, "PLAN.md"), "x");
    const all = findByName(root, "PLAN.md");
    expect(all).toHaveLength(30);
    expect(all.complete).toBeUndefined();
    const cut = findByName(root, "PLAN.md", { maxEntries: 3 });
    expect(cut.length).toBeLessThan(30);
    expect(cut.complete).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("says a search with a folder it couldn't read is incomplete: a twin may be in it (#5439)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "find-unreadable-"));
    write(path.join(root, "a", "STYLE.md"), "x");
    write(path.join(root, "locked", "STYLE.md"), "x");
    fs.chmodSync(path.join(root, "locked"), 0o000);
    try {
      const found = findByName(root, "STYLE.md");
      expect([...found]).toEqual([path.join(root, "a", "STYLE.md")]);
      expect(found.complete).toBe(false);
    } finally { fs.chmodSync(path.join(root, "locked"), 0o755); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("searches a real OpenRig project to the end: its own plugin folders (.claude/plugins/shared:openrig-core/hooks/scripts) sit 5 deep, so one match is still the one (#5439)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "find-in-project-"));
    fs.mkdirSync(path.join(root, "guides"), { recursive: true });
    fs.writeFileSync(path.join(root, "guides", "STYLE.md"), "x");
    for (const h of [".claude", ".codex"]) {
      const d = path.join(root, h, "plugins", "shared:openrig-core", "hooks", "scripts");
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "activity.sh"), "x");
    }
    const found = findByName(root, "STYLE.md");
    expect([...found]).toEqual([path.join(root, "guides", "STYLE.md")]);
    expect(found.complete).toBeUndefined();
  });

  it("says a search the depth bound cut is incomplete: a twin deeper down may exist (#5439)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "find-by-depth-"));
    write(path.join(root, "a", "STYLE.md"), "x");
    write(path.join(root, "b", "c", "d", "STYLE.md"), "x");
    const shallow = findByName(root, "STYLE.md", { maxDepth: 2 });
    expect([...shallow]).toEqual([path.join(root, "a", "STYLE.md")]);
    expect(shallow.complete).toBe(false);
    const deep = findByName(root, "STYLE.md", { maxDepth: 4 });
    expect(deep).toHaveLength(2);
    expect(deep.complete).toBeUndefined();
    // Within the bound with nothing deeper, it's complete.
    const flat = fs.mkdtempSync(path.join(os.tmpdir(), "find-by-flat-"));
    write(path.join(flat, "a", "STYLE.md"), "x");
    expect(findByName(flat, "STYLE.md", { maxDepth: 1 }).complete).toBeUndefined();
  });
});

describe("foreignPath", () => {
  const here = new Set(["/", "/home", "/home/me", "/home/me/work"]);
  const exists = (p: string) => here.has(p);
  it("is another machine's when nothing of it is here, or it names a home this machine doesn't have", () => {
    expect(foreignPath("/Users/x/code/a.md", exists, "/home/me")).toBe(true);
    expect(foreignPath("/home/someone/a.md", exists, "/home/me")).toBe(true);
  });
  it("is this machine's when it reaches into this machine's own tree, a typo included", () => {
    expect(foreignPath("/home/me/wrok/a.md", exists, "/home/me")).toBe(false);
    expect(foreignPath("/home/me/work/missing.md", exists, "/home/me")).toBe(false);
  });
  it("does not treat a '..'-prefixed file or folder under home as another user's home", () => {
    const onlyHomeParent = new Set(["/", "/home"]);
    const existsParent = (p: string) => onlyHomeParent.has(p);
    expect(foreignPath("/home/me/..notes.md", existsParent, "/home/me")).toBe(false);
    expect(foreignPath("/home/me/..dir/plan.md", existsParent, "/home/me")).toBe(false);
    expect(foreignPath("/home/someone/a.md", existsParent, "/home/me")).toBe(true);
    expect(foreignPath("/home/me-other/a.md", existsParent, "/home/me")).toBe(true);
  });
  it("on a Mac, another person's /Users folder is another machine's, wherever this daemon's own home is; a typo in your own is a gap", () => {
    const mac = new Set(["/", "/Users", "/Users/maya", "/Users/maya/code", "/private/var/run/openrig-home"]);
    const onMac = (p: string) => mac.has(p);
    expect(foreignPath("/Users/rosa/code/x.md", onMac, "/Users/maya")).toBe(true);
    expect(foreignPath("/Users/rosa/code/x.md", onMac, "/private/var/run/openrig-home")).toBe(true);   // a home outside /Users
    expect(foreignPath("/Users/maya/cdoe/x.md", onMac, "/Users/maya")).toBe(false);
    expect(foreignPath("/Users/maya/code/missing.md", onMac, "/private/var/run/openrig-home")).toBe(false);
  });
});

describe("pickByWords", () => {
  it("picks the skill whose name and description share the most words with the task", () => {
    const skills = [{ id: "deploy", description: "Use when deploying the app to production" }, { id: "triage", description: "Use when sorting bug reports" }];
    expect(pickByWords("Deploy the new build to production", skills)?.id).toBe("deploy");
    expect(pickByWords("Sort this morning's bug reports", skills)?.id).toBe("triage");
    expect(pickByWords("Write a poem", skills)).toBeNull();
  });
});

describe("checkSeatContext", () => {
  it("finds a moved file with one match and repairs the seat's own text, line for line", () => {
    const s = seat(({ home }) => `# dev1-impl\nRead ${home}/docs/playbook.md before you start.`);
    write(path.join(s.home, "docs", "team", "playbook.md"), "the playbook");
    const check = checkSeatContext(buildSeatContext(s.input), s.env());
    const gap = check.findings.find((f) => f.kind === "path" && f.severity === "gap")!;
    expect(gap.message).toBe(`dev1-impl@acme is told to read ${s.home}/docs/playbook.md, which isn't on this machine.`);
    expect(gap.repair).toMatchObject({ file: s.guidanceFile, line: 2, before: `Read ${s.home}/docs/playbook.md before you start.`, after: `Read ${s.home}/docs/team/playbook.md before you start.` });
    expect(gap.repair!.diff).toContain(`-Read ${s.home}/docs/playbook.md`);
    expect(gap.at).toEqual({ file: s.guidanceFile, line: 2 });
  });

  it("offers no repair when two files could be meant, and says what a person decides", () => {
    const s = seat(({ home }) => `# dev1-impl\nRead ${home}/docs/playbook.md.`);
    write(path.join(s.home, "docs", "a", "playbook.md"), "a");
    write(path.join(s.home, "docs", "b", "playbook.md"), "b");
    const gap = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find((f) => f.kind === "path")!;
    expect(gap.repair).toBeUndefined();
    expect(gap.decide).toMatch(/There are 2 files named playbook.md there/);
    expect(gap.candidates).toHaveLength(2);
  });

  it("repairs a gap inside a rig's block at the block's source, never in the projected block", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nRead ~/rigs/acme/HANDBOOK.md first.");
    write(path.join(s.rig, "docs", "HANDBOOK.md"), "handbook");
    const gap = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find((f) => f.kind === "path" && f.severity === "gap")!;
    expect(gap.repair).toMatchObject({ file: s.rigCultureFile, line: 2, after: "Read ~/rigs/acme/docs/HANDBOOK.md first." });
  });

  it("never repairs a CLAUDE.md more than this agent reads (the user's own, or a folder's above it), and says why", () => {
    const s = seat(() => "# dev1-impl");
    write(path.join(s.home, "docs", "team", "playbook.md"), "the playbook");
    write(path.join(s.home, ".claude", "CLAUDE.md"), `# Mine\nRead ~/docs/playbook.md first.\n`);
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find((f) => f.ref === "~/docs/playbook.md")!;
    expect(finding.severity).toBe("gap");
    expect(finding.repair).toBeUndefined();
    expect(finding.decide).toMatch(/^It's the user's own CLAUDE\.md, which Claude Code loads for every session, so more than this agent reads it; a check of one agent doesn't change it\./);
  });

  it("an import that isn't there is a gap at its line, another machine's is a note, and neither is read as a plain path too", () => {
    const s = seat(() => "# dev1-impl\nFollow @docs/gone.md.\nOn the Mac: @/Users/someone/x.md");
    const found = checkSeatContext(buildSeatContext(s.input), s.env()).findings.filter((f) => /gone\.md|someone/.test(f.ref));
    expect(found.map((f) => [f.severity, f.ref, f.at?.line])).toEqual([["gap", "docs/gone.md", 2], ["note", "/Users/someone/x.md", 3]]);
    expect(found[0]!.message).toBe("dev1-impl@acme imports docs/gone.md into what it reads at its start, which isn't there: Claude Code skips a missing import without saying so.");
  });

  it("reads the imports inside a managed block, at their line in the file, and reads the ones that are there (#5439)", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nFollow @docs/gone.md.\nAnd @docs/here.md.");
    write(path.join(s.cwd, "docs", "here.md"), "# Here\nthe imported text");
    const ctx = buildSeatContext(s.input);
    const lines = fs.readFileSync(s.guidanceFile, "utf8").split("\n");
    const gone = checkSeatContext(ctx, s.env()).findings.find((f) => f.ref === "docs/gone.md")!;
    expect(gone).toMatchObject({ severity: "gap", kind: "path", at: { file: s.guidanceFile } });
    expect(lines[gone.at!.line - 1]).toBe("Follow @docs/gone.md.");
    expect(ctx.pieces.some((p) => p.file === path.join(s.cwd, "docs", "here.md"))).toBe(true);
  });

  it("never repairs text built into OpenRig", () => {
    const s = seat(() => "# dev1-impl");
    const finding = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find((f) => f.ref === "/nowhere/at/all.md")!;
    expect(finding.severity).toBe("note");
    expect(finding.repair).toBeUndefined();
  });

  it("never repairs another install's shipped file either, even outside the running install's folders (#5439)", () => {
    // The probe's path: a managed block whose source is a built-in from an install that isn't the running one (a seat from before an upgrade).
    const s = seat(() => "# dev1-impl");
    const text = `# OpenRig culture\nRead ${s.home}/docs/playbook.md before you start.`;
    write(path.join(s.home, "docs", "team", "playbook.md"), "the playbook");
    const run = (owner: string) => {
      const src = write(path.join(owner, "guidance", "CULTURE-default.md"), text);
      fs.writeFileSync(s.guidanceFile, `# dev1-impl\n\n${block("CULTURE-default.md", text)}\n`);
      const files = [{ path: "CULTURE-default.md", absolutePath: src, ownerRoot: owner, deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const] }];
      return checkSeatContext(buildSeatContext({ ...s.input, startupFiles: files }), s.env({ protectedRoots: [] }))
        .findings.find((x) => x.kind === "path" && x.severity === "gap")!;
    };
    const rigOwn = run(path.join(s.root, "rig-assets"));
    expect(rigOwn.repair?.file, "a source that isn't OpenRig's is repairable").toBe(path.join(s.root, "rig-assets", "guidance", "CULTURE-default.md"));
    expect(run(path.join(s.root, "old", "node_modules", "@openrig", "cli", "daemon", "assets")).repair, "another install's shipped file never is").toBeUndefined();
  });

  it("treats '..'-prefixed files directly inside protectedRoots as built-in while keeping outside '..'-prefixed rig files repairable", () => {
    const s = seat(() => "# dev1-impl");
    const text = `# Notes\nRead ${s.home}/docs/playbook.md before you start.`;
    write(path.join(s.home, "docs", "team", "playbook.md"), "the playbook");
    const run = (src: string, owner: string) => {
      write(src, text);
      fs.writeFileSync(s.guidanceFile, `# dev1-impl\n\n${block("..notes.md", text)}\n`);
      const files = [{ path: "..notes.md", absolutePath: src, ownerRoot: owner, deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const] }];
      return checkSeatContext(buildSeatContext({ ...s.input, startupFiles: files }), s.env())
        .findings.find((x) => x.kind === "path" && x.severity === "gap")!;
    };
    const inProtected = run(path.join(s.assets, "..notes.md"), s.assets);
    expect(inProtected.repair).toBeUndefined();
    const outsideProtected = run(path.join(s.root, "..rig-notes", "..notes.md"), path.join(s.root, "..rig-notes"));
    expect(outsideProtected.repair?.file).toBe(path.join(s.root, "..rig-notes", "..notes.md"));
  });

  it("reads a block's commands from its source as the next start writes it, not the copy the seat started with (#5439)", () => {
    // The seat started with a broken ref in the rig's culture block; the source has since been fixed, and has a new broken one.
    const s = seat(() => "# dev1-impl", "# Team culture\nFirst run rig context get team/start.md");
    fs.writeFileSync(s.rigCultureFile, "# Team culture\nFirst run rig context get team/start-here.md\nThen rig context get team/gone.md");
    const refs = checkSeatContext(buildSeatContext(s.input), s.env()).findings.filter((f) => f.kind === "context-ref").map((f) => [f.ref, f.at]);
    expect(refs).toEqual([["team/gone.md", { file: s.rigCultureFile, line: 3 }]]);
  });

  it("repairs a command in a block a start keeps on the line that names it, below the block's BEGIN marker (#5439)", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nFirst run rig context get team/old/guide.md");
    const kept = { ...s.input, blockDecision: () => ({ standing: "edited" as const, write: false }) };
    const env = s.env({ resolveLibrary: (ref) => ref === "team/old/guide.md" ? { ok: false, message: "no file by that name.", candidates: ["team/new/guide.md"] } : { ok: true } });
    const f = checkSeatContext(buildSeatContext(kept), env).findings.find((x) => x.kind === "context-ref")!;
    const lines = fs.readFileSync(s.guidanceFile, "utf8").split("\n");
    expect(f.repair?.file).toBe(s.guidanceFile);
    expect(lines[f.repair!.line - 1]).toBe("First run rig context get team/old/guide.md");
    expect(f.repair!.after).toBe("First run rig context get team/new/guide.md");
    expect(f.at).toEqual({ file: s.guidanceFile, line: f.repair!.line });
  });

  it("offers a replacement only when the whole replacement loads, its #heading included (IyK-c)", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nFirst run rig context get team/old/guide.md#setup");
    const kept = { ...s.input, blockDecision: () => ({ standing: "edited" as const, write: false }) };
    const env = (headingThere: boolean) => s.env({ resolveLibrary: (ref) => ref === "team/new/guide.md#setup" ? (headingThere ? { ok: true } : { ok: false, message: "no heading 'setup' in it." })
      : ref.startsWith("team/old/") ? { ok: false, message: "no file by that name.", candidates: ["team/new/guide.md"] } : { ok: true } });
    expect(checkSeatContext(buildSeatContext(kept), env(true)).findings.find((x) => x.kind === "context-ref")!.repair?.after).toBe("First run rig context get team/new/guide.md#setup");
    const f = checkSeatContext(buildSeatContext(kept), env(false)).findings.find((x) => x.kind === "context-ref")!;
    expect(f.repair).toBeUndefined();
    expect(f.decide).toContain("team/new/guide.md");
  });

  it("never offers a replacement with no #heading that doesn't load either: the pack lists it, but it can't be read (#5439)", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nFirst run rig context get team/old/guide.md");
    const kept = { ...s.input, blockDecision: () => ({ standing: "edited" as const, write: false }) };
    const env = s.env({ resolveLibrary: (ref) => ref === "team/new/guide.md" ? { ok: false, message: "it can't be read." }
      : ref.startsWith("team/old/") ? { ok: false, message: "no file by that name.", candidates: ["team/new/guide.md"] } : { ok: true } });
    const f = checkSeatContext(buildSeatContext(kept), env).findings.find((x) => x.kind === "context-ref")!;
    expect(f.repair).toBeUndefined();
    expect(f.decide).toContain("team/new/guide.md doesn't load");
  });

  it("repairs the line that runs the command, not an earlier line that only mentions the ref (IyK-Z)", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nThe guide (team/old/guide.md) moved.\nFirst run rig context get team/old/guide.md");
    const kept = { ...s.input, blockDecision: () => ({ standing: "edited" as const, write: false }) };
    const env = s.env({ resolveLibrary: (ref) => ref === "team/old/guide.md" ? { ok: false, message: "no file by that name.", candidates: ["team/new/guide.md"] } : { ok: true } });
    const f = checkSeatContext(buildSeatContext(kept), env).findings.find((x) => x.kind === "context-ref")!;
    const lines = fs.readFileSync(s.guidanceFile, "utf8").split("\n");
    expect(lines[f.repair!.line - 1]).toBe("First run rig context get team/old/guide.md");
    expect(f.at).toEqual({ file: s.guidanceFile, line: f.repair!.line });
  });

  it("says a path from another machine is a note, and a typo in this machine's tree is a gap", () => {
    const s = seat(({ home }) => `# dev1-impl\nOn the Mac: /Users/someone/code/x.md\nHere: ${home}/wrok/notes.md`);
    const f = checkSeatContext(buildSeatContext(s.input), s.env()).findings;
    expect(f.find((x) => x.ref.startsWith("/Users"))!.severity).toBe("note");
    expect(f.find((x) => x.ref.endsWith("wrok/notes.md"))!.severity).toBe("gap");
  });

  it("finds a context ref that doesn't load and repairs it to the one file by that name", () => {
    const s = seat(() => "# dev1-impl\nFirst run rig context get team/start.md then rig context get team/start-here.md");
    const check = checkSeatContext(buildSeatContext(s.input), s.env());
    const refs = check.findings.filter((f) => f.kind === "context-ref");
    expect(refs).toHaveLength(1);
    expect(refs[0]!.message).toBe("dev1-impl@acme is told to run rig context get team/start.md, which doesn't load: its pack has no file by that name.");
    expect(refs[0]!.repair).toBeUndefined(); // start.md vs start-here.md: no file of the same name, so a person decides
    expect(refs[0]!.decide).toMatch(/team\/start-here.md, team\/map.md/);
    expect(refs[0]!.at).toEqual({ file: s.guidanceFile, line: 2 }); // the line that names it, not the top of its piece
  });

  it("says a seat whose guidance file is missing reads none of the instruction files its start meant for it", () => {
    const s = seat(() => "# dev1-impl");
    fs.rmSync(s.guidanceFile);
    const ctx = buildSeatContext({ ...s.input, changedAt: () => null });
    expect(ctx.missingGuidance).toEqual({ file: s.guidanceFile, files: ["CULTURE-default.md", "CULTURE.md"] });
    const gap = checkSeatContext(ctx, s.env()).findings.find((f) => f.kind === "guidance")!;
    expect(gap).toMatchObject({ severity: "gap", ref: s.guidanceFile });
    expect(gap.message).toBe("dev1-impl@acme reads none of the 2 instruction files its start meant for it (CULTURE-default.md, CULTURE.md): CLAUDE.md isn't there.");
    expect(gap.decide).toMatch(/rig seat launch dev1-impl@acme --fresh/);
  });

  it("finds a skill the text names that the seat doesn't have", () => {
    const s = seat(() => "# dev1-impl\nUse the `deploy` skill, then the `audit-log` skill.");
    const skills = checkSeatContext(buildSeatContext(s.input), s.env()).findings.filter((f) => f.kind === "skill");
    expect(skills.map((f) => f.message)).toEqual(["dev1-impl@acme is told to use the audit-log skill, which it doesn't have."]);
  });

  it("runs routing evals from the seat's ROUTING.yaml and says why each fails", () => {
    const s = seat(() => "# dev1-impl");
    const routing = { path: path.join(s.root, "ROUTING.yaml"), text: [
      "tasks:",
      "  - task: Deploy the build to production",
      "    expect: deploy",
      "  - task: Review this pull request",
      "    expect: review",
      "  - task: Sort the new bug reports",
      "    expect: deploy",
      "  - task: Rotate the keys",
      "    expect: secrets",
    ].join("\n") };
    const check = checkSeatContext(buildSeatContext(s.input), s.env({ routingFile: routing }));
    expect(check.routing.cases.map((c) => [c.expect, c.pass, c.why])).toEqual([
      ["deploy", true, "deploy's description carries the task's words."],
      ["review", false, "Its review skill has no description, so nothing leads it there."],
      ["deploy", false, "triage's description matches the task's words better than deploy's does."],
      ["secrets", false, "It doesn't have the secrets skill."],
    ]);
    expect(check.findings.filter((f) => f.kind === "routing")).toHaveLength(3);
    // Only a missing skill or an empty description is a fact; losing on the word count is a guess, so it's a note (C4).
    expect(check.findings.filter((f) => f.kind === "routing").map((f) => [f.ref, f.severity])).toEqual([
      ["review <- Review this pull request", "gap"], ["deploy <- Sort the new bug reports", "note"], ["secrets <- Rotate the keys", "gap"]]);
    expect(check.counts.gaps).toBe(2);
  });

  it("C1: a Codex seat whose start may have given its blocks with the launch: no AGENTS.md is unknown, not a gap, and its blocks show", () => {
    const s = seat(() => "# dev1-impl");
    fs.rmSync(s.guidanceFile);
    const input: SeatContextInput = { ...s.input, runtime: "codex", guidanceFile: path.join(s.cwd, "AGENTS.md"), guidanceMayBeLaunchInstructions: true };
    const ctx = buildSeatContext(input);
    expect(ctx.missingGuidance).toBeUndefined();
    expect(ctx.notes.join("\n")).toMatch(/Codex 0\.164 and later get OpenRig's blocks with the launch .* doesn't record which way this seat's start went/);
    const blocks = ctx.pieces.filter((p) => p.kind === "managed-block");
    expect(blocks.map((p) => [p.source.path, p.file])).toEqual([[s.input.startupFiles[0]!.absolutePath, null], [s.rigCultureFile, null]]);
    const check = checkSeatContext(ctx, s.env());
    expect(check.findings.filter((f) => f.kind === "guidance")).toEqual([]);
    expect(check.findings.some((f) => /relaunch|--fresh/.test(`${f.message} ${f.decide ?? ""}`))).toBe(false);
    // An older Codex (no launch instructions) still has the real gap.
    const old = buildSeatContext({ ...input, guidanceMayBeLaunchInstructions: false });
    expect(old.missingGuidance?.files).toEqual(["CULTURE-default.md", "CULTURE.md"]);
  });

  it.each([true, false])("C1: a skills pointer does not hide mixed launch delivery (launch=%s)", (launch) => {
    const s = seat(() => "# dev1-impl");
    const guidanceFile = path.join(s.cwd, "AGENTS.md");
    const pointer = write(path.join(s.assets, "openrig-seat-skills.md"), "# Skills pointer");
    write(guidanceFile, block("openrig-seat-skills.md", "# Skills pointer"));
    const input: SeatContextInput = { ...s.input, runtime: "codex", guidanceFile, guidanceMayBeLaunchInstructions: launch,
      startupFiles: [...s.input.startupFiles, { path: "openrig-seat-skills.md", absolutePath: pointer,
        deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }] };
    const ctx = buildSeatContext(input);
    const pointerPiece = ctx.pieces.find((p) => p.source.path === pointer)!;
    expect(pointerPiece.file).toBe(guidanceFile);
    for (const file of s.input.startupFiles) {
      const piece = ctx.pieces.find((p) => p.kind === "managed-block" && p.source.path === file.absolutePath);
      if (launch) {
        expect(piece?.file).toBeNull();
        expect(piece?.notes.join(" ")).toContain("OpenRig didn't record which");
      } else {
        expect(piece).toBeUndefined();
      }
    }
    expect(ctx.notes.some((note) => note.includes("doesn't read it"))).toBe(!launch);
  });

  it("C1: keeps on-disk blocks while showing only missing launch-capable blocks as unknown", () => {
    const s = seat(() => "# dev1-impl");
    const guidanceFile = write(path.join(s.cwd, "AGENTS.md"), block("CULTURE.md", "# Team culture\nShip it."));
    const ctx = buildSeatContext({ ...s.input, runtime: "codex", guidanceFile, guidanceMayBeLaunchInstructions: true });
    const blocks = ctx.pieces.filter((p) => p.kind === "managed-block");
    expect(blocks.filter((p) => p.source.path === s.rigCultureFile)).toHaveLength(1);
    expect(blocks.find((p) => p.source.path === s.rigCultureFile)?.file).toBe(guidanceFile);
    expect(blocks.find((p) => p.source.path === s.input.startupFiles[0]!.absolutePath)?.file).toBeNull();
    expect(ctx.notes.join(" ")).not.toContain("doesn't read it");
  });

  it.each([true, false])("C1: a missing skills pointer is still missing (guidance file=%s)", (present) => {
    const s = seat(() => "# dev1-impl");
    const guidanceFile = path.join(s.cwd, "AGENTS.md");
    if (present) write(guidanceFile, "# Seat text");
    const pointer = write(path.join(s.assets, "openrig-seat-skills.md"), "# Skills pointer");
    const ctx = buildSeatContext({ ...s.input, runtime: "codex", guidanceFile, guidanceMayBeLaunchInstructions: true,
      startupFiles: [...s.input.startupFiles, { path: "openrig-seat-skills.md", absolutePath: pointer,
        deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start"] }] });
    if (present) {
      expect(ctx.notes.filter((note) => note.includes("doesn't read it"))).toEqual([
        expect.stringContaining("openrig-seat-skills.md"),
      ]);
    } else {
      expect(ctx.missingGuidance?.files).toEqual(["openrig-seat-skills.md"]);
    }
    expect(ctx.pieces.some((p) => p.source.path === pointer)).toBe(false);
  });

  it("C2: a block a person edited is kept by starts: no 'source changed' note, checked and repaired where it stands", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nShip it.");
    // The person edited the rig's block in CLAUDE.md to point at a playbook that isn't there; the source says something else.
    const edited = "# Team culture\nShip it. Read ~/docs/playbook.md first.";
    fs.writeFileSync(s.guidanceFile, fs.readFileSync(s.guidanceFile, "utf8").replace(block("CULTURE.md", "# Team culture\nShip it."), block("CULTURE.md", edited)));
    write(path.join(s.home, "docs", "team", "playbook.md"), "x");
    const ctx = buildSeatContext({ ...s.input, blockDecision: (_f, id) => id === "CULTURE.md" ? { standing: "edited", write: false } : { standing: "current", write: true } });
    const piece = ctx.pieces.find((p) => p.kind === "managed-block" && p.source.path === s.rigCultureFile)!;
    expect(piece.block).toEqual({ standing: "edited", kept: true });
    expect(piece.notes.join(" ")).toMatch(/edited this block by hand .* starts keep it/);
    expect(piece.notes.join(" ")).not.toMatch(/source has changed|rig up --existing/);
    const finding = checkSeatContext(ctx, s.env()).findings.find((f) => f.kind === "path" && f.ref.endsWith("docs/playbook.md"))!;
    expect(finding.at?.file).toBe(s.guidanceFile);
    expect(finding.repair?.file).toBe(s.guidanceFile);
    expect(finding.at?.line).toBe(finding.repair!.line);
    expect(fs.readFileSync(s.guidanceFile, "utf8").split("\n")[finding.repair!.line - 1]).toContain("~/docs/playbook.md");
  });

  it("C2: a block a start rewrites is still checked and repaired in its source", () => {
    const s = seat(() => "# dev1-impl", "# Team culture\nRead ~/docs/playbook.md first.");
    write(path.join(s.home, "docs", "team", "playbook.md"), "x");
    const ctx = buildSeatContext({ ...s.input, blockDecision: () => ({ standing: "current", write: true }) });
    const finding = checkSeatContext(ctx, s.env()).findings.find((f) => f.kind === "path" && f.ref.endsWith("docs/playbook.md"))!;
    expect(finding.repair?.file).toBe(s.rigCultureFile);
  });

  it("N1: a repair changes the written token, never a longer one that starts with it", () => {
    const s = seat(({ home }) => `# dev1-impl\nSee ${home}/docs/play.mdx and ${home}/docs/play.md.`);
    write(path.join(s.home, "docs", "team", "play.md"), "x");
    write(path.join(s.home, "docs", "play.mdx"), "x");
    const f = checkSeatContext(buildSeatContext(s.input), s.env()).findings.find((x) => x.kind === "path" && x.ref.endsWith("/docs/play.md"))!;
    expect(f.repair?.after).toBe(`See ${s.home}/docs/play.mdx and ${s.home}/docs/team/play.md.`);
  });

  it("gives the same ids on a second run", () => {
    const s = seat(({ home }) => `# dev1-impl\nRead ${home}/docs/playbook.md.`);
    write(path.join(s.home, "docs", "team", "playbook.md"), "x");
    const a = checkSeatContext(buildSeatContext(s.input), s.env());
    const b = checkSeatContext(buildSeatContext(s.input), s.env());
    expect(b.findings.map((f) => [f.id, f.repair?.id])).toEqual(a.findings.map((f) => [f.id, f.repair?.id]));
  });
});
