import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildSeatContext, describeStartupSource, importsIn, managedBlocksIn, pointersIn, runtimeGuidanceFiles } from "../src/domain/seat-context.js";
import { isPathInsideRoot } from "../src/domain/cwd-resolution.js";
import { IDENTITY_ONLY_STARTUP_ASK } from "../src/domain/startup-first-input.js";
import type { ResolvedStartupFile } from "../src/domain/runtime-adapter.js";

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "seat-context-")); }
function write(p: string, text: string) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; }
const block = (id: string, body: string) => `<!-- BEGIN OpenRig MANAGED BLOCK: ${id} -->\n${body}\n<!-- END OpenRig MANAGED BLOCK: ${id} -->`;

function fixture() {
  const root = tmp();
  const assets = path.join(root, "assets");
  const home = path.join(root, "home");
  const cwd = path.join(root, "work", "seat");
  const culture = write(path.join(assets, "guidance", "CULTURE-default.md"), "# OpenRig default culture\nBe plain.");
  const role = write(path.join(root, "rig", "roles", "impl.md"), "# Your role\nBuild it. Then run rig context get team/start-here.md");
  const rigCulture = write(path.join(root, "rig", "CULTURE.md"), "# Team culture\nShip it.");
  const files: ResolvedStartupFile[] = [
    { path: "CULTURE-default.md", absolutePath: culture, ownerRoot: assets, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
    { path: "CULTURE.md", absolutePath: rigCulture, ownerRoot: path.join(root, "rig"), deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
    { path: "roles/impl.md", absolutePath: role, ownerRoot: path.join(root, "rig"), deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"], orientation: "role" },
  ];
  const guidanceFile = write(path.join(cwd, "CLAUDE.md"),
    `# dev1-impl\nHand-written by the team. Load the world: rig context work-install --project acme\n\n${block("CULTURE-default.md", "# OpenRig default culture\nBe plain.")}\n\n${block("CULTURE.md", "# Team culture\nShip it.")}\n\nTrailing note.\n`);
  write(path.join(home, ".claude", "CLAUDE.md"), "# My own rules\nNo emoji.");
  return { root, assets, home, cwd, files, guidanceFile };
}

describe("managedBlocksIn", () => {
  it("finds each block with its id and body, in file order, and skips an unpaired BEGIN", () => {
    const text = `a\n${block("x.md", "X")}\nb\n${block("y.md", "Y\nmore")}\n<!-- BEGIN OpenRig MANAGED BLOCK: z.md -->\nnever closed`;
    const blocks = managedBlocksIn(text);
    expect(blocks.map((b) => [b.id, b.body])).toEqual([["x.md", "X"], ["y.md", "Y\nmore"]]);
  });
});

describe("pointersIn", () => {
  it("reads the context commands a text tells the seat to run, with their refs, once each", () => {
    const got = pointersIn("Run `rig context work-install --project acme` then rig context get team/start-here.md and rig context profile team/world --situation fresh; again rig context get team/start-here.md");
    expect(got).toEqual([
      { command: "rig context work-install", ref: null },
      { command: "rig context get team/start-here.md", ref: "team/start-here.md" },
      { command: "rig context profile team/world", ref: "team/world" },
    ]);
  });
  it("treats placeholders as no ref", () => {
    expect(pointersIn("rig context get <pack>/<file>.md and rig context get {ref}")).toEqual([]);
  });
});

describe("runtimeGuidanceFiles", () => {
  it("follows Claude Code's documented order: managed, the user's file and start rules, each folder above (never /), then the seat's folder after its own file", () => {
    const root = tmp();
    const home = path.join(root, "h"), cwd = path.join(root, "w", "seat");
    write(path.join(home, ".claude", "rules", "style.md"), "# Style\nShort lines.");
    write(path.join(home, ".claude", "rules", "py.md"), "---\npaths:\n  - \"**/*.py\"\n---\n# Python only");
    write(path.join(cwd, ".claude", "rules", "testing.md"), "# Tests\nRed, then green.");
    const got = runtimeGuidanceFiles("claude-code", cwd, path.join(cwd, "CLAUDE.md"), home, undefined, "linux");
    expect(got[0]).toMatchObject({ path: "/etc/claude-code/CLAUDE.md" });
    expect(got[1]).toMatchObject({ path: path.join(home, ".claude", "CLAUDE.md"), layer: "user" });
    expect(got[2]).toMatchObject({ path: path.join(home, ".claude", "rules", "style.md"), layer: "user" });
    const above = got.slice(3).map((g) => g.path);
    expect(above).not.toContain("/CLAUDE.md");
    expect(above.slice(-3)).toEqual([path.join(root, "w", "CLAUDE.md"), path.join(root, "w", ".claude", "CLAUDE.md"), path.join(root, "w", "CLAUDE.local.md")]);
    expect(got.some((g) => g.path.endsWith("py.md")), "a paths-scoped rule loads only on demand").toBe(false);
    expect(got.after!.map((g) => g.path)).toEqual([path.join(cwd, ".claude", "CLAUDE.md"), path.join(cwd, ".claude", "rules", "testing.md"), path.join(cwd, "CLAUDE.local.md")]);
    expect([...got, ...got.after!].some((g) => g.path === path.join(cwd, "CLAUDE.md")), "never the seat's own file").toBe(false);
  });

  it("follows a linked rule, says one outside the seat's folder waits for approval, and shows a rule without its frontmatter", () => {
    const root = tmp();
    const home = path.join(root, "h"), cwd = path.join(root, "w", "seat");
    const shared = write(path.join(root, "shared", "review.md"), "---\ndescription: how we review\n---\n# Review\nRead ~/gone/x.md first.");
    write(path.join(cwd, ".claude", "rules", "keep.md"), "# Keep");
    fs.symlinkSync(shared, path.join(cwd, ".claude", "rules", "review.md"));
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: "dev1-impl@acme", runtime: "claude-code", cwd,
      launchedAt: null, guidanceFile: null, startupFiles: [], startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: root, home });
    const rule = ctx.pieces.find((p) => p.file === path.join(cwd, ".claude", "rules", "review.md"))!;
    expect(rule.text).toBe("# Review\nRead ~/gone/x.md first.");
    expect(rule.lines).toEqual({ start: 4, end: 5 });
    expect(rule.notes[0]).toMatch(/outside the seat's folder, so Claude Code loads it only once external imports are approved/);
    expect(ctx.pieces.find((p) => p.title === "keep.md")!.notes).toEqual([]);
  });

  it("finds @imports outside code, resolving ~ and relative paths, and leaves package names and addresses alone", () => {
    const text = "See @README.md and @~/notes/me.md.\nMail dev1-impl@acme, install @openrig/cli.\n`@not/this.md`\n```\n@fenced.md\n```\nAlso @../up/x.md, built on core @0.8.4";
    expect(importsIn(text, "/w/a/CLAUDE.md", "/h")).toEqual([
      { line: 1, written: "README.md", path: "/w/a/README.md" },
      { line: 1, written: "~/notes/me.md", path: "/h/notes/me.md" },
      { line: 7, written: "../up/x.md", path: "/w/up/x.md" },
    ]);
  });
});

describe("isPathInsideRoot", () => {
  it("accepts filenames and folders starting with '..' inside root while rejecting real traversal", () => {
    expect(isPathInsideRoot("/a/b", "/a/b")).toBe(true);
    expect(isPathInsideRoot("/a/b/..notes.md", "/a/b")).toBe(true);
    expect(isPathInsideRoot("/a/b/..dir/guide.md", "/a/b")).toBe(true);
    expect(isPathInsideRoot("/a/b/...", "/a/b")).toBe(true);
    expect(isPathInsideRoot("/a", "/a/b")).toBe(false);
    expect(isPathInsideRoot("/a/outside.md", "/a/b")).toBe(false);
    expect(isPathInsideRoot("/a/b-sibling/file.md", "/a/b")).toBe(false);
  });
});

describe("describeStartupSource", () => {
  it("names a file of a rig OpenRig ships as built into OpenRig", () => {
    const src = describeStartupSource({ path: "CULTURE.md", absolutePath: "/pkg/specs/rigs/launch/starter/CULTURE.md", ownerRoot: "/pkg/specs/rigs/launch/starter" }, "/pkg/assets", "/pkg/specs");
    expect(src).toEqual({ layer: "openrig", path: "/pkg/specs/rigs/launch/starter/CULTURE.md", describe: `Built into OpenRig, one of the rigs it ships (${path.join("rigs", "launch", "starter", "CULTURE.md")})` });
    expect(describeStartupSource({ path: "CULTURE.md", absolutePath: "/me/rigs/acme/CULTURE.md", ownerRoot: "/me/rigs/acme" }, "/pkg/assets", "/pkg/specs").layer).toBe("rig");
    expect(describeStartupSource({ path: "..notes.md", absolutePath: "/pkg/assets/..notes.md", ownerRoot: "/pkg/assets" }, "/pkg/assets", "/pkg/specs").layer).toBe("openrig");
    expect(describeStartupSource({ path: "..dir/CULTURE.md", absolutePath: "/pkg/specs/..dir/CULTURE.md", ownerRoot: "/pkg/specs" }, "/pkg/assets", "/pkg/specs").layer).toBe("openrig");
    expect(describeStartupSource({ path: "file.md", absolutePath: "/pkg/assets-other/file.md", ownerRoot: "/pkg/assets-other" }, "/pkg/assets", "/pkg/specs").layer).toBe("rig");
  });
});

describe("buildSeatContext", () => {
  it("reads what the seat's own text imports right after it, and notes an import that isn't there", () => {
    const f = fixture();
    write(path.join(f.cwd, "docs", "conventions.md"), "# Conventions\nTabs.");
    fs.writeFileSync(f.guidanceFile, fs.readFileSync(f.guidanceFile, "utf8").replace("Hand-written by the team.", "Hand-written by the team. Follow @docs/conventions.md and @docs/gone.md."));
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: "dev1-impl@acme", runtime: "claude-code", cwd: f.cwd,
      launchedAt: null, guidanceFile: f.guidanceFile, startupFiles: f.files, startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home });
    const at = ctx.pieces.findIndex((p) => p.kind === "seat-text" && p.title === "dev1-impl");
    expect(ctx.pieces[at + 1]).toMatchObject({ kind: "guidance-file", file: path.join(f.cwd, "docs", "conventions.md"), source: { describe: "Imported by CLAUDE.md (line 2) with @docs/conventions.md" } });
    expect(ctx.pieces[at]!.imports!.map((i) => [i.written, i.line, i.found])).toEqual([["docs/conventions.md", 2, true], ["docs/gone.md", 2, false]]);
    expect(ctx.pieces[at]!.notes).toContain("It imports docs/gone.md (line 2), which isn't there: Claude Code skips it without saying so.");
  });

  it("says an import outside the seat's folder loads only once external imports are approved, unless the user's own file imports it", () => {
    const f = fixture();
    write(path.join(f.home, "shared", "team.md"), "# Team\nShared.");
    write(path.join(f.cwd, "docs", "inside.md"), "# Inside");
    fs.writeFileSync(f.guidanceFile, fs.readFileSync(f.guidanceFile, "utf8").replace("Hand-written by the team.", "Hand-written by the team. @~/shared/team.md and @docs/inside.md"));
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: null, guidanceFile: f.guidanceFile, startupFiles: f.files, startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home });
    const outside = ctx.pieces.find((p) => p.file === path.join(f.home, "shared", "team.md"))!;
    expect(outside.notes[0]).toMatch(/^It's outside the seat's folder, so Claude Code loads it only once external imports are approved/);
    expect(ctx.pieces.find((p) => p.file === path.join(f.cwd, "docs", "inside.md"))!.notes).toEqual([]);
  });

  it("treats '..'-prefixed imports and rule links inside the seat's folder as local, not external", () => {
    const f = fixture();
    const realRoot = fs.realpathSync(f.root);
    const realCwd = path.join(realRoot, "work", "seat");
    const realGuidance = path.join(realCwd, "CLAUDE.md");
    const dotdotFile = write(path.join(realCwd, "..notes.md"), "# Local notes");
    const dotdotDirFile = write(path.join(realCwd, "..dir", "guide.md"), "# Local guide");
    const outsideFile = write(path.join(realRoot, "work", "outside.md"), "# Outside");
    fs.writeFileSync(realGuidance, fs.readFileSync(realGuidance, "utf8").replace(
      "Hand-written by the team.",
      "Hand-written by the team. @..notes.md @..dir/guide.md @../outside.md",
    ));
    const ctx = buildSeatContext({
      rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: realCwd,
      launchedAt: null, guidanceFile: realGuidance, startupFiles: f.files, startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home,
    });
    expect(ctx.pieces.find((p) => p.file === dotdotFile)!.notes).toEqual([]);
    expect(ctx.pieces.find((p) => p.file === dotdotDirFile)!.notes).toEqual([]);
    expect(ctx.pieces.find((p) => p.file === outsideFile)!.notes[0]).toMatch(/^It's outside the seat's folder/);

    if (process.platform !== "win32") {
      const rulesDir = path.join(realCwd, ".claude", "rules");
      fs.mkdirSync(rulesDir, { recursive: true });
      fs.symlinkSync(dotdotFile, path.join(rulesDir, "local-link.md"));
      fs.symlinkSync(outsideFile, path.join(rulesDir, "outside-link.md"));
      const after = runtimeGuidanceFiles("claude-code", realCwd, realGuidance, f.home).after ?? [];
      expect(after.find((r) => r.path.endsWith("local-link.md"))!.note).toBeUndefined();
      expect(after.find((r) => r.path.endsWith("outside-link.md"))!.note).toMatch(/^It links to a file outside the seat's folder/);
    }
  });

  it("gives the pieces in the order the seat meets them, each with where it came from", () => {
    const f = fixture();
    const ctx = buildSeatContext({
      rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: "dev1-impl@acme", runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupFiles: f.files,
      startupActions: [{ type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" }],
      projectionEntries: [{ category: "plugin", effectiveId: "core", absolutePath: path.join(f.root, "no-such-plugin") }],
      seatSkills: [{ id: "deploy", description: "Use when deploying the app", file: "/s/deploy/SKILL.md" }],
      assetsRoot: f.assets, home: f.home, changedAt: () => new Date("2026-12-24T08:00:00.000Z"),
    });
    const brief = ctx.pieces.map((p) => [p.order, p.channel, p.kind, p.source.layer]);
    expect(brief).toEqual([
      [1, "guidance", "guidance-file", "user"],
      [2, "guidance", "seat-text", "seat"],
      [3, "guidance", "managed-block", "openrig"],
      [4, "guidance", "managed-block", "rig"],
      [5, "guidance", "seat-text", "seat"],
      [6, "skills", "skill", "skill"],
      [7, "resources", "resource", "plugin"],
      [8, "first-input", "identity", "openrig"],
      [9, "first-input", "startup-text", "rig"],
      [10, "pulled", "pointer", "seat"],
      [11, "pulled", "pointer", "seat"],
    ]);
    expect(ctx.pieces[1]!.title).toBe("dev1-impl");
    expect(ctx.pieces[1]!.lines).toEqual({ start: 1, end: 2 });
    expect(ctx.pieces[2]!.source.describe).toBe(`Built into OpenRig (${path.join("guidance", "CULTURE-default.md")})`);
    expect(ctx.pieces[3]!.source.path).toBe(f.files[1]!.absolutePath);
    expect(ctx.pieces[7]!.text).toContain("OpenRig-generated identity context (not a project task):\nOpenRig session identity:");
    expect(ctx.pieces[8]!.title).toBe("Your role");
    expect(ctx.pieces[9]!.pointer).toEqual({ command: "rig context work-install", ref: null, toldBy: [2] });
    expect(ctx.pieces[10]!.pointer).toEqual({ command: "rig context get team/start-here.md", ref: "team/start-here.md", toldBy: [9] });
    expect(ctx.totals.pieces).toBe(11);
    expect(ctx.notes).toEqual([]);
  });

  it("says when a block's source changed since the launch, and when a record file isn't in the guidance file", () => {
    const f = fixture();
    fs.writeFileSync(f.files[1]!.absolutePath, "# Team culture\nShip it, carefully.");
    const extra: ResolvedStartupFile = { path: "openrig-seat-skills.md", absolutePath: path.join(f.assets, "guidance", "openrig-seat-skills.md"), ownerRoot: f.assets, deliveryHint: "guidance_merge", required: false, appliesOn: ["fresh_start"] };
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupFiles: [...f.files, extra], startupActions: [], projectionEntries: [], seatSkills: [],
      assetsRoot: f.assets, home: f.home });
    const rigBlock = ctx.pieces.find((p) => p.kind === "managed-block" && p.source.layer === "rig")!;
    expect(rigBlock.notes[0]).toMatch(/changed since the seat's last start/);
    expect(ctx.notes.some((n) => n.startsWith("openrig-seat-skills.md is in the seat's launch record but not in its guidance file now"))).toBe(true);
  });

  it("with no launch record, says so and shows only what is on disk", () => {
    const f = fixture();
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: null, guidanceFile: f.guidanceFile, startupFiles: [], startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home });
    expect(ctx.notes[0]).toMatch(/no launch record/);
    expect(ctx.pieces.find((p) => p.kind === "managed-block")!.source.describe).toMatch(/doesn't name/);
  });

  it("says when the seat's own file changed after its start, since its written text has no launch copy to compare", () => {
    const f = fixture();
    const base = { rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupFiles: [], startupActions: [], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home };
    const after = buildSeatContext({ ...base, changedAt: () => new Date("2026-12-24T12:06:00.000Z") });
    expect(after.notes).toContain("CLAUDE.md changed after the seat's last start: what is shown is the file now, which may be newer than what the running agent read. Its next start reads it as shown.");
    expect(buildSeatContext({ ...base, changedAt: () => new Date("2026-12-24T08:30:00.000Z") }).notes).toEqual([]);
  });

  it("shows the ask a fresh start adds after the identity block when no startup file is typed", () => {
    const f = fixture();
    const identity = { type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" } as const;
    const base = { rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupActions: [identity], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home, changedAt: () => null };
    const bare = buildSeatContext({ ...base, startupFiles: f.files.filter((x) => x.deliveryHint !== "send_text") });
    const who = bare.pieces.find((p) => p.kind === "identity")!;
    expect(who.text!.endsWith(`End of generated identity context.\n\n${IDENTITY_ONLY_STARTUP_ASK}`)).toBe(true);
    const typed = buildSeatContext({ ...base, startupFiles: f.files });
    expect(typed.pieces.find((p) => p.kind === "identity")!.text!.endsWith("End of generated identity context.")).toBe(true);
  });

  it("folds the first typed file into the first input whatever its size, as a start does, and types a later one that doesn't fit (#5439)", () => {
    const f = fixture();
    const identity = { type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" } as const;
    const big = path.join(f.root, "big.md"), small = path.join(f.root, "small.md");
    fs.writeFileSync(big, `# Big\n${"x".repeat(60 * 1024)}`);
    fs.writeFileSync(small, "# Small\nshort");
    const typed = (p: string) => ({ path: path.basename(p), absolutePath: p, ownerRoot: f.root, deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupActions: [identity], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home, changedAt: () => null,
      startupFiles: [typed(big), typed(small)] });
    const note = (title: string) => ctx.pieces.find((p) => p.title === title)!.notes.some((n) => n.startsWith("Typed after the first input"));
    expect(note("Big")).toBe(false);
    expect(note("Small")).toBe(true);
  });

  it("stops the fold at an empty or unreadable file, as a start does: it and every file after it are typed after the first input (IyK-g)", () => {
    const f = fixture();
    const identity = { type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" } as const;
    const one = path.join(f.root, "one.md"), empty = path.join(f.root, "empty.md"), gone = path.join(f.root, "gone.md"), last = path.join(f.root, "last.md");
    fs.writeFileSync(one, "# One\nfirst"); fs.writeFileSync(empty, ""); fs.writeFileSync(last, "# Last\nshort");
    const typed = (p: string) => ({ path: path.basename(p), absolutePath: p, ownerRoot: f.root, deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    const build = (files: string[]) => buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "claude-code", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupActions: [identity], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home, changedAt: () => null,
      startupFiles: files.map(typed) });
    const after = (ctx: ReturnType<typeof build>, file: string) => ctx.pieces.find((p) => p.file === file)!.notes.some((n) => n.startsWith("Typed after the first input"));
    for (const stop of [empty, gone]) {
      const ctx = build([one, stop, last]);
      expect([after(ctx, one), after(ctx, stop), after(ctx, last)]).toEqual([false, true, true]);
    }
  });

  it("a harness that isn't a typed runtime keeps folding past an empty file, as a community harness's first input does (I1Ln9)", () => {
    const f = fixture();
    const identity = { type: "send_text", value: "OpenRig session identity:\n- rig: acme", phase: "after_files", appliesOn: ["fresh_start", "restore"], idempotent: true, builtin: "session_identity" } as const;
    const one = path.join(f.root, "one.md"), empty = path.join(f.root, "empty.md"), last = path.join(f.root, "last.md");
    fs.writeFileSync(one, "# One\nfirst"); fs.writeFileSync(empty, ""); fs.writeFileSync(last, "# Last\nshort");
    const typed = (p: string) => ({ path: path.basename(p), absolutePath: p, ownerRoot: f.root, deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    const ctx = buildSeatContext({ rigId: "r1", rigName: "acme", logicalId: "dev1.impl", session: null, runtime: "community-harness", cwd: f.cwd,
      launchedAt: "2026-12-24T08:30:57.000Z", guidanceFile: f.guidanceFile, startupActions: [identity], projectionEntries: [], seatSkills: [], assetsRoot: f.assets, home: f.home, changedAt: () => null,
      startupFiles: [one, empty, last].map(typed) });
    const after = (file: string) => ctx.pieces.find((p) => p.file === file)!.notes.some((n) => n.startsWith("Typed after the first input"));
    expect([after(one), after(empty), after(last)]).toEqual([false, false, false]);
  });
});

describe("lastStartedAt", () => {
  it("is the latest of the launch record, a restore's session start, and an in-place restart that went through", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { lastStartedAt } = await import("../src/domain/seat-context.js");
    const db = cloneAllMigrationsTestDb();
    const rigs = new RigRepository(db);
    const node = rigs.addNode(rigs.createRig("acme").id, "dev.build", { runtime: "claude-code", cwd: "/w" });
    expect(lastStartedAt(db, node.id, "2026-12-24 15:27:28")).toBe("2026-12-24T15:27:28.000Z");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, startup_completed_at) VALUES ('s2', ?, 'dev-build@acme', 'running', 'ready', '2026-12-24T15:47:28.385Z')").run(node.id);
    expect(lastStartedAt(db, node.id, "2026-12-24 15:27:28")).toBe("2026-12-24T15:47:28.385Z");
    const ev = (outcome: string, at: string) => db.prepare("INSERT INTO events (type, node_id, payload) VALUES ('seat.restart_in_place_finished', ?, ?)").run(node.id, JSON.stringify({ outcome, finishedAt: at }));
    ev("restarted", "2026-12-24T16:00:00.000Z");
    expect(lastStartedAt(db, node.id, "2026-12-24 15:27:28")).toBe("2026-12-24T16:00:00.000Z");
    ev("nothing_to_change", "2026-12-24T17:00:00.000Z");
    expect(lastStartedAt(db, node.id, "2026-12-24 15:27:28")).toBe("2026-12-24T16:00:00.000Z");
    db.close();
  });
});

describe("skillsFromProjectionRecord", () => {
  it("lists a taken-down seat's skills from the record of its start, each read from its source, and the view says so", async () => {
    const { skillsFromProjectionRecord } = await import("../src/domain/seat-context.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-record-"));
    const skillsRoot = path.join(root, "seat", "plugin", "skills");
    const src = path.join(root, "specs", "skills", "systematic-debugging", "SKILL.md");
    fs.mkdirSync(path.dirname(src), { recursive: true });
    fs.writeFileSync(src, "---\nname: systematic-debugging\ndescription: Find the root cause\n  before fixing.\n---\nbody\n");
    const projectionsPath = path.join(root, "seat", "skill-projections.json");
    fs.mkdirSync(path.dirname(projectionsPath), { recursive: true });
    fs.writeFileSync(projectionsPath, JSON.stringify({ schema: "openrig.seat-skill-projections/v1", files: {
      [path.join(skillsRoot, "systematic-debugging", "SKILL.md")]: { sha256: "x", source: src, mode: 420 },
      [path.join(skillsRoot, "systematic-debugging", "references", "SKILL.md")]: { sha256: "x", source: src, mode: 420 },
      [path.join(skillsRoot, "gone", "SKILL.md")]: { sha256: "x", source: path.join(root, "missing.md"), mode: 420 },
    } }));
    const skills = skillsFromProjectionRecord({ skillsRoot, projectionsPath });
    expect(skills).toEqual([{ id: "systematic-debugging", description: "Find the root cause before fixing.", file: src }]);
    expect(skillsFromProjectionRecord({ skillsRoot, projectionsPath: path.join(root, "none.json") })).toEqual([]);
    const ctx = buildSeatContext({ rigId: "r", rigName: "acme", logicalId: "dev.build", session: "dev-build@acme", runtime: "claude-code", cwd: root,
      launchedAt: "2026-12-24T15:00:00.000Z", guidanceFile: null, startupFiles: [], startupActions: [], projectionEntries: [],
      seatSkills: skills, seatSkillsFromRecord: true, assetsRoot: path.join(root, "assets") });
    expect(ctx.notes.some((n) => /isn't running, so its own skills folder isn't there now/.test(n))).toBe(true);
    expect(ctx.pieces.some((p) => p.channel === "skills" && p.title === "systematic-debugging")).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("readSeatContext for a taken-down seat", () => {
  it("finds the record of its start where its storage was, and lists its skills from it", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { readSeatContext } = await import("../src/domain/seat-context.js");
    const { seatSkillPaths } = await import("../src/domain/seat-skill-storage.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-down-"));
    const saved = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = path.join(root, "openrig");
    try {
      const db = cloneAllMigrationsTestDb();
      const rigs = new RigRepository(db);
      const rigId = rigs.createRig("acme").id;
      const node = rigs.addNode(rigId, "dev.build", { runtime: "claude-code", cwd: path.join(root, "work") });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(node.id);
      const paths = seatSkillPaths({ rigId, logicalId: "dev.build", runtime: "claude-code" });
      const src = path.join(root, "specs", "systematic-debugging", "SKILL.md");
      fs.mkdirSync(path.dirname(src), { recursive: true });
      fs.writeFileSync(src, "---\nname: systematic-debugging\ndescription: Find the root cause.\n---\nbody\n");
      fs.mkdirSync(path.dirname(paths.projectionsPath), { recursive: true });
      fs.writeFileSync(paths.projectionsPath, JSON.stringify({ files: { [path.join(paths.skillsRoot, "systematic-debugging", "SKILL.md")]: { source: src } } }));
      expect(fs.existsSync(paths.pluginManifestPath)).toBe(false);
      const ctx = readSeatContext(db, rigId, "dev.build")!;
      expect(ctx.pieces.filter((p) => p.channel === "skills").map((p) => p.title)).toContain("openrig:systematic-debugging");
      expect(ctx.notes.some((n) => /isn't running/.test(n))).toBe(true);
      // A seat whose skills folder is there but empty (a running seat that lost its last skill) has none: never the record's (#5439).
      fs.mkdirSync(paths.skillsRoot, { recursive: true });
      const empty = readSeatContext(db, rigId, "dev.build")!;
      expect(empty.pieces.filter((p) => p.channel === "skills" && p.title === "openrig:systematic-debugging")).toEqual([]);
      expect(empty.notes.some((n) => /isn't running/.test(n))).toBe(false);
      // A seat that's running with its skills folder gone isn't taken down: no skills from the record, and no "isn't running" (#5439).
      fs.rmSync(paths.skillsRoot, { recursive: true, force: true });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('s1', ?, 'dev-build@acme', 'running', 'ready')").run(node.id);
      const live = readSeatContext(db, rigId, "dev.build")!;
      expect(live.pieces.filter((p) => p.channel === "skills" && p.title === "openrig:systematic-debugging")).toEqual([]);
      expect(live.notes.some((n) => /isn't running/.test(n))).toBe(false);
      expect(live.notes.some((n) => /skills folder isn't there/.test(n))).toBe(true);
      db.close();
    } finally {
      if (saved === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("readSeatContext after an upgrade (#5439)", () => {
  it("re-anchors a built-in startup file recorded under the old install, so it reads as OpenRig's from the running install, never 'the rig's startup file'", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { readSeatContext } = await import("../src/domain/seat-context.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-upgrade-"));
    const saved = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = path.join(root, "openrig");
    try {
      const OLD = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/assets";
      const running = path.join(root, "running", "assets");
      fs.mkdirSync(path.join(running, "guidance"), { recursive: true });
      fs.writeFileSync(path.join(running, "guidance", "openrig-start.md"), "# OpenRig Start\nnew words\n");
      const db = cloneAllMigrationsTestDb();
      const rigs = new RigRepository(db);
      const rigId = rigs.createRig("acme").id;
      const node = rigs.addNode(rigId, "dev.build", { runtime: "claude-code", cwd: path.join(root, "work") });
      const stored = [{ path: "openrig-start.md", absolutePath: `${OLD}/guidance/openrig-start.md`, ownerRoot: OLD, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] }];
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', ?, '[]', 'claude-code')").run(node.id, JSON.stringify(stored));
      const ctx = readSeatContext(db, rigId, "dev.build", { assetsRoot: running })!;
      const piece = ctx.pieces.find((p) => p.title === "OpenRig Start" || p.source.path?.endsWith("openrig-start.md"));
      expect(piece, JSON.stringify(ctx.pieces.map((p) => [p.kind, p.title, p.source]))).toBeTruthy();
      expect(piece!.source.layer).toBe("openrig");
      expect(piece!.source.path).toBe(path.join(running, "guidance", "openrig-start.md"));
      expect(JSON.stringify(ctx.pieces)).not.toContain(OLD);
      db.close();
    } finally {
      if (saved === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("readSeatContext for a seat with its own runtime home (#5439)", () => {
  it("lists the user files from the home its launch names (CLAUDE_CONFIG_DIR), not the daemon user's ~/.claude", async () => {
    const { cloneAllMigrationsTestDb } = await import("./helpers/test-db-template.js");
    const { RigRepository } = await import("../src/domain/rig-repository.js");
    const { readSeatContext } = await import("../src/domain/seat-context.js");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "seat-runtime-home-"));
    const saved = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = path.join(root, "openrig");
    try {
      const home = path.join(root, "home");
      const own = path.join(root, "accounts", "dev");
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.writeFileSync(path.join(home, ".claude", "CLAUDE.md"), "the daemon user's own\n");
      write(path.join(home, ".claude", "skills", "daemon-only", "SKILL.md"), "---\nname: daemon-only\ndescription: From the daemon user's ~/.claude.\n---\nbody\n");
      fs.mkdirSync(path.join(own, "rules"), { recursive: true });
      fs.writeFileSync(path.join(own, "CLAUDE.md"), "the seat's own\n");
      fs.writeFileSync(path.join(own, "rules", "style.md"), "a rule\n");
      write(path.join(own, "skills", "account-skill", "SKILL.md"), "---\nname: account-skill\ndescription: From the seat's CLAUDE_CONFIG_DIR.\n---\nbody\n");
      const db = cloneAllMigrationsTestDb();
      const rigs = new RigRepository(db);
      const rigId = rigs.createRig("acme").id;
      const node = rigs.addNode(rigId, "dev.build", { runtime: "claude-code", cwd: path.join(root, "work") });
      db.prepare("UPDATE nodes SET env_json = ? WHERE id = ?").run(JSON.stringify({ CLAUDE_CONFIG_DIR: own }), node.id);
      const ctx = readSeatContext(db, rigId, "dev.build", { home, assetsRoot: path.join(root, "assets") })!;
      const files = ctx.pieces.map((p) => p.file);
      expect(files).toContain(path.join(own, "CLAUDE.md"));
      expect(files).toContain(path.join(own, "rules", "style.md"));
      expect(files).not.toContain(path.join(home, ".claude", "CLAUDE.md"));
      const skillPieces = ctx.pieces.filter((p) => p.channel === "skills");
      expect(skillPieces).toContainEqual(expect.objectContaining({
        title: "account-skill",
        file: path.join(own, "skills", "account-skill", "SKILL.md"),
        source: expect.objectContaining({ layer: "user" }),
      }));
      expect(skillPieces.map((p) => p.title)).not.toContain("daemon-only");
      db.close();
    } finally {
      if (saved === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = saved;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("tags user skills as layer 'user' even when the runtime home or home shares a path prefix with or lives inside cwd", () => {
    const root = tmp();
    try {
      const cwd = path.join(root, "work");
      const home = path.join(root, "work-home");
      const runtimeHome = path.join(cwd, ".claude-account");
      write(path.join(cwd, ".claude", "skills", "seat-skill", "SKILL.md"), "---\nname: seat-skill\ndescription: Seat-folder skill.\n---\nbody\n");
      write(path.join(runtimeHome, "skills", "personal", "SKILL.md"), "---\nname: personal\ndescription: Personal skill inside cwd.\n---\nbody\n");
      const claudeCtx = buildSeatContext({
        rigId: "r1", rigName: "acme", logicalId: "dev.build", session: null, runtime: "claude-code", cwd,
        launchedAt: null, guidanceFile: null, startupFiles: [], startupActions: [], projectionEntries: [], seatSkills: [],
        assetsRoot: path.join(root, "assets"), home, runtimeHome,
      });
      const claudeSkills = claudeCtx.pieces.filter((p) => p.channel === "skills");
      expect(claudeSkills.find((p) => p.title === "seat-skill")).toMatchObject({
        file: path.join(cwd, ".claude", "skills", "seat-skill", "SKILL.md"),
        source: { layer: "runtime" },
      });
      expect(claudeSkills.find((p) => p.title === "personal")).toMatchObject({
        file: path.join(runtimeHome, "skills", "personal", "SKILL.md"),
        source: { layer: "user" },
      });

      write(path.join(home, ".agents", "skills", "codex-user", "SKILL.md"), "---\nname: codex-user\ndescription: Codex user skill.\n---\nbody\n");
      const codexCtx = buildSeatContext({
        rigId: "r1", rigName: "acme", logicalId: "dev.build", session: null, runtime: "codex", cwd,
        launchedAt: null, guidanceFile: null, startupFiles: [], startupActions: [], projectionEntries: [], seatSkills: [],
        assetsRoot: path.join(root, "assets"), home,
      });
      const codexSkills = codexCtx.pieces.filter((p) => p.channel === "skills");
      expect(codexSkills.find((p) => p.title === "codex-user")).toMatchObject({
        file: path.join(home, ".agents", "skills", "codex-user", "SKILL.md"),
        source: { layer: "user" },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
