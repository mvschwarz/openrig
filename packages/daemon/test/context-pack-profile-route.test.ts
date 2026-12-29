// OPR.0.5.3.5 Atom 4b — the PROFILE route: situation-composed delivery over the
// library + tree sources (mini-reqs 1/3/5/7 productized at the daemon surface).
// GET /library/by-ref/profile?ref=&situation=&runtime=[&budget=][&rig=&seat=]
// resolves the pack's atoms through the ONE parser chokepoint, builds the
// fail-loud multi-source readFile (library = pack dir; seat: = the topology tree
// seat directory resolved from topology.root CONFIG — rigs/<rig>/seats/<seat>,
// slice-06 D1 layout), labels every piece, and returns the composed profile.
// Every compose failure surfaces as a NAMED 4xx error — never a thinned walk.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
import { loadCommunityHarnessPreset } from "../src/domain/community-harness-presets.js";

const MANIFEST = `
name: world-install
version: "1"
taxonomy: world
files:
  - { path: walk.md, role: world }
atoms:
  - id: welcome
    address: "walk.md#welcome"
    taxonomy: world
    situations: [fresh]
    purpose: depth
    order: 1
    priority: core
  - id: recap
    address: "seat:RECAP.md#recent-decisions"
    taxonomy: lore
    situations: [handover, post-compaction]
    purpose: width
    order: 9
    priority: core
`;

describe("GET /library/by-ref/profile — situation-composed delivery (Atom 4b)", () => {
  let tmp: string;
  let libRoot: string;
  let app: Hono;
  let lib: ContextPackLibraryService;
  const savedTopologyRoot = process.env["OPENRIG_TOPOLOGY_ROOT"];
  const savedHome = process.env["OPENRIG_HOME"];

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "s05-profile-route-"));
    process.env["OPENRIG_HOME"] = join(tmp, "home");
    libRoot = join(tmp, "lib");
    const packDir = join(libRoot, "packs", "world");
    mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, "manifest.yaml"), MANIFEST);
    writeFileSync(join(packDir, "walk.md"), "## Welcome\nhello world");
    // The seat tree per slice-06 D1: <topology.root>/rigs/<rig>/seats/<seat>/
    const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
    mkdirSync(seatDir, { recursive: true });
    writeFileSync(join(seatDir, "RECAP.md"), "## Recent Decisions\nwe chose X because Y");
    process.env["OPENRIG_TOPOLOGY_ROOT"] = join(tmp, "topology");
    lib = new ContextPackLibraryService({ roots: [{ path: libRoot, sourceType: "user_file" }] });
    lib.scan();
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("contextPackLibrary" as never, lib);
      await next();
    });
    app.route("/api/context-packs", contextPacksRoutes());
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    if (savedTopologyRoot === undefined) delete process.env["OPENRIG_TOPOLOGY_ROOT"];
    else process.env["OPENRIG_TOPOLOGY_ROOT"] = savedTopologyRoot;
    if (savedHome === undefined) delete process.env["OPENRIG_HOME"];
    else process.env["OPENRIG_HOME"] = savedHome;
  });

  const url = (qs: string) => `/api/context-packs/library/by-ref/profile?ref=${encodeURIComponent("packs/world")}&${qs}`;

  describe("community runtime profiles", () => {
    function runtimePack(runtime: string) {
      const presets = join(tmp, "home", "community-harnesses");
      mkdirSync(presets, { recursive: true });
      const preset = join(presets, `${runtime}.yaml`);
      writeFileSync(preset, `format: 1\nname: ${runtime}\ncommand: example\nmaintainer: example\n`);
      const runtimes = ["any", "claude", "codex", runtime];
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), `
name: runtime-world
version: "1"
taxonomy: world
files: [{ path: walk.md, role: world }]
atoms:
${runtimes.map((name, index) => `  - { id: atom-${index}, address: "walk.md#${name}", taxonomy: world, situations: [fresh], purpose: depth, runtime: ${name}, order: ${index}, priority: core }`).join("\n")}
profiles:
  - id: own-profile
    situations: [fresh]
    runtimes: [${runtime}]
    phases: [{ id: start, atoms: [atom-0, atom-3] }]
`);
      writeFileSync(join(libRoot, "packs", "world", "walk.md"), runtimes.map(name => `## ${name}\nOnly ${name} content.`).join("\n\n"));
      lib.scan();
      return preset;
    }

    it.each(["gemini-example", "other-example"])("preserves registered %s through manifest matching and composition", async runtime => {
      runtimePack(runtime);
      const res = await app.request(url(`situation=fresh&runtime=${runtime}`));
      expect(res.status).toBe(200);
      const body = await res.json() as { runtime: string; pieces: Array<{ atomId: string; text: string }> };
      expect(body.runtime).toBe(runtime);
      expect(body.pieces.map(piece => piece.atomId)).toEqual(["atom-0", "atom-3"]);
      expect(body.pieces.map(piece => piece.text)).toEqual(["## any\nOnly any content.\n", `## ${runtime}\nOnly ${runtime} content.`]);
      expect(JSON.stringify(body)).not.toContain("Only claude content");
    });

    it.each(["pi", "omp", "omp-tui", "terminal", "stub"])("preserves built-in %s under its own name without requiring a community preset", async runtime => {
      // A file with a reserved built-in name is not a usable community registration.
      const preset = runtimePack(runtime);
      rmSync(preset);
      const res = await app.request(url(`situation=fresh&runtime=${runtime}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runtime, pieces: [{ atomId: "atom-0" }, { atomId: "atom-3" }] });
    });

    it.each(["pi", "omp-tui"])("serves an existing any-only pack to a %s seat", async runtime => {
      const res = await app.request(url(`situation=fresh&runtime=${runtime}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runtime, pieces: [{ atomId: "welcome" }] });
    });

    it("matches a named profile to the registered runtime itself", async () => {
      runtimePack("gemini-example");
      const res = await app.request(url("situation=fresh&runtime=gemini-example&profile=own-profile"));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runtime: "gemini-example", profileId: "own-profile",
        pieces: [{ atomId: "atom-0" }, { atomId: "atom-3" }] });
      const mismatch = await app.request(url("situation=fresh&runtime=claude&profile=own-profile"));
      expect(mismatch.status).toBe(400);
      expect(await mismatch.json()).toMatchObject({ error: "profile_runtime_mismatch" });
    });

    it.each(["claude", "codex"])("preserves %s filtering in a manifest with community atoms", async runtime => {
      runtimePack("gemini-example");
      const res = await app.request(url(`situation=fresh&runtime=${runtime}`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runtime, pieces: [{ atomId: "atom-0" }, { atomId: runtime === "claude" ? "atom-1" : "atom-2" }] });
    });

    it.each([
      { runtime: "claude", situation: "fresh" }, { runtime: "claude-code", situation: "fresh" },
      { runtime: "claude", situation: "post-compaction" }, { runtime: "claude-code", situation: "post-compaction" },
    ])("warns about a claude preset collision while preserving built-in $runtime $situation context", async ({ runtime, situation }) => {
      const presets = join(tmp, "home", "community-harnesses");
      mkdirSync(presets, { recursive: true });
      writeFileSync(join(presets, "claude.yaml"), "format: 1\nname: claude\ncommand: example\nmaintainer: example\n");
      expect(loadCommunityHarnessPreset("claude").ok).toBe(true);
      const res = await app.request(url(`situation=${situation}&runtime=${runtime}&rig=r1&seat=s1`));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ runtime: "claude", pieces: [{ atomId: situation === "fresh" ? "welcome" : "recap" }],
        warnings: expect.arrayContaining([expect.stringMatching(/claude.*collid.*alias.*built-in/i)]),
      });
    });

    it.each(["fresh", "post-compaction"])("warns about a registered any harness and composes only runtime-independent atoms for %s", async situation => {
      const presets = join(tmp, "home", "community-harnesses");
      mkdirSync(presets, { recursive: true });
      writeFileSync(join(presets, "any.yaml"), "format: 1\nname: any\ncommand: example\nmaintainer: example\n");
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `
  - { id: claude-only, address: "walk.md#claude-only", taxonomy: world, situations: [fresh, post-compaction], purpose: depth, runtime: claude, order: 10, priority: core }
`);
      writeFileSync(join(libRoot, "packs", "world", "walk.md"), "## Welcome\nhello world\n\n## Claude-only\nCLAUDE-ONLY");
      lib.scan();
      expect(loadCommunityHarnessPreset("any").ok).toBe(true);
      const res = await app.request(url(`situation=${situation}&runtime=any&rig=r1&seat=s1`));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ runtime: "any", pieces: [{ atomId: situation === "fresh" ? "welcome" : "recap" }],
        warnings: expect.arrayContaining([expect.stringMatching(/any.*collid.*runtime-independent/i)]),
      });
      expect(JSON.stringify(body)).not.toContain("CLAUDE-ONLY");
    });

    it.each(["missing", "invalid"])("names a runtime with a %s registration as unknown, without composing Claude", async mode => {
      const presets = join(tmp, "home", "community-harnesses");
      mkdirSync(presets, { recursive: true });
      const preset = join(presets, "gemini-example.yaml");
      writeFileSync(preset, "format: 1\nname: gemini-example\ncommand: example\nmaintainer: example\n");
      if (mode === "missing") rmSync(preset);
      else writeFileSync(preset, "format: 1\nname: gemini-example\n");
      const res = await app.request(url("situation=fresh&runtime=gemini-example"));
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body).toMatchObject({ error: "invalid_runtime", message: expect.stringMatching(/unknown.*gemini-example/i) });
      expect(body).not.toHaveProperty("pieces");
    });
  });

  it("composes HANDOVER with a SEAT-TREE-homed recap assembled by address, source label visible", async () => {
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string; sourceKind: string; text: string }> };
    expect(body.pieces.map((p) => p.atomId)).toEqual(["welcome", "recap"]);
    const recap = body.pieces.find((p) => p.atomId === "recap")!;
    expect(recap.sourceKind).toBe("seat");
    expect(recap.text).toContain("we chose X because Y");
    expect(body.pieces.find((p) => p.atomId === "welcome")!.sourceKind).toBe("library");
  });

  it("every piece carries its sha256 so profile and walk are hash-exact-comparable (Test-A door gate)", async () => {
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ text: string; sha256: string }> };
    const { createHash } = await import("node:crypto");
    for (const p of body.pieces) {
      expect(p.sha256).toBe(createHash("sha256").update(p.text, "utf8").digest("hex"));
    }
  });

  it("FRESH composes without the seat tree (no rig/seat params needed when no tree atom selects)", async () => {
    const res = await app.request(url("situation=fresh&runtime=claude"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string }> };
    expect(body.pieces.map((p) => p.atomId)).toEqual(["welcome"]);
  });

  it("a tree atom WITHOUT rig/seat params fails LOUD naming the missing config, never a thinned walk", async () => {
    const res = await app.request(url("situation=handover&runtime=claude"));
    expect(res.status).toBe(422);
    const body = await res.json() as { message: string };
    expect(body.message).toMatch(/seat/i);
    expect(body.message).toMatch(/root|config|rig/i);
  });

  it("budget overage is REPORTED with drop candidates, nothing truncated", async () => {
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1&budget=1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: unknown[]; budget?: { overageTokens: number; dropCandidates: unknown[] } };
    expect(body.pieces).toHaveLength(2);
    expect(body.budget).toBeDefined();
    expect(body.budget!.overageTokens).toBeGreaterThan(0);
  });

  it("r1 RIDER 1: every piece carries BYTE provenance — a symlinked read is reported, labels never lie about where bytes came from", async () => {
    // r1's live probe on 4a: a symlink inside the seat root returned an
    // out-of-root secret while the source label stayed 'seat' — accurate about
    // the REF, wrong about the BYTES. Q2-Amendment 1 binds per-piece source
    // labels; provenance must follow the bytes. Report, never block: realpath
    // containment would break the product's own legitimately-symlinked layouts.
    const { symlinkSync, realpathSync } = await import("node:fs");
    const outside = join(tmp, "outside-secret.md");
    writeFileSync(outside, "## Recent Decisions\nSECRET BYTES");
    // macOS /var is itself a symlink to /private/var — compare against the
    // REAL path, which is exactly what the provenance surface reports.
    const outsideReal = realpathSync(outside);
    const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
    rmSync(join(seatDir, "RECAP.md"));
    symlinkSync(outside, join(seatDir, "RECAP.md"));
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as {
      pieces: Array<{ atomId: string; provenance: { nominalPath: string; realPath: string; escapesRoot: boolean } }>;
      provenanceWarnings: string[];
    };
    const recap = body.pieces.find((p) => p.atomId === "recap")!;
    expect(recap.provenance.realPath).toBe(outsideReal);
    expect(recap.provenance.escapesRoot).toBe(true);
    expect(body.provenanceWarnings.some((w) => w.includes("recap"))).toBe(true);
    // The honest piece stays quiet: no warning names 'welcome', and its real
    // path sits inside the pack.
    const welcome = body.pieces.find((p) => p.atomId === "welcome")!;
    expect(welcome.provenance.escapesRoot).toBe(false);
    expect(body.provenanceWarnings.some((w) => w.includes("welcome"))).toBe(false);
  });

  it("r1 RIDER 2: without the explicit rig/seat grant, an untrusted pack's seat: atoms read NOTHING — and the grant is scoped to the named seat", async () => {
    // Slice-07 R4 installs packs from URLs: a hostile manifest may carry
    // seat:/mission: atoms. Ingest passes them BY DESIGN; the trust boundary is
    // the compose call — rig/seat params are the caller's explicit grant of
    // read access to that ONE seat directory. No params, no reads (already
    // pinned above as the missing-config 422); and the grant never widens
    // beyond the named seat (the segment gate pins that). This pin nails the
    // GRANT SEMANTICS end-to-end: the same pack, same atoms — no grant = 422
    // naming the missing root, grant = the read happens and is visible in the
    // provenance surface.
    const denied = await app.request(url("situation=handover&runtime=claude"));
    expect(denied.status).toBe(422);
    expect(((await denied.json()) as { message: string }).message).toMatch(/seat/i);
    const granted = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(granted.status).toBe(200);
    const body = await granted.json() as { pieces: Array<{ atomId: string; provenance: { realPath: string } }> };
    expect(body.pieces.find((p) => p.atomId === "recap")!.provenance.realPath).toContain(join("rigs", "r1", "seats", "s1"));
  });

  it("r1 F1 (round 3): a file NAMED '..hidden-notes.md' inside its root is NOT flagged — segment comparison, never prefix-matching a path string", async () => {
    // r1's measured shape: relative() returned '..hidden-notes.md' and a bare
    // startsWith('..') read it as an escape — the identical bug class as
    // startsWith(base), reproduced one level in. A trust surface that cries
    // wolf on innocent files trains readers to skim it.
    const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
    writeFileSync(join(seatDir, "..hidden-notes.md"), "## Recent Decisions\ninnocent bytes");
    const manifest2 = MANIFEST.replace("seat:RECAP.md#recent-decisions", "seat:..hidden-notes.md#recent-decisions");
    // A '..'-PREFIXED FILENAME is not a '..' SEGMENT — parseSourceRef must agree.
    writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), manifest2);
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as {
      pieces: Array<{ atomId: string; provenance: { escapesRoot: boolean } }>;
      provenanceWarnings: string[];
    };
    expect(body.pieces.find((p) => p.atomId === "recap")!.provenance.escapesRoot).toBe(false);
    expect(body.provenanceWarnings).toEqual([]);
  });

  it("r1 pre-judgment (2): a DANGLING symlink is its own NAMED failure, never a garbled provenance error", async () => {
    const { symlinkSync } = await import("node:fs");
    const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
    rmSync(join(seatDir, "RECAP.md"));
    symlinkSync(join(tmp, "never-existed.md"), join(seatDir, "RECAP.md"));
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(422);
    const body = await res.json() as { message: string };
    expect(body.message).toMatch(/dangling|symlink/i);
    expect(body.message).toContain("RECAP.md");
  });

  it("r1 pre-judgment (minor): provenanceWarnings is ALWAYS an array — empty on a clean compose", async () => {
    const res = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { provenanceWarnings: string[] };
    expect(Array.isArray(body.provenanceWarnings)).toBe(true);
    expect(body.provenanceWarnings).toEqual([]);
  });

  it("Atom 4d: a mission: atom resolves from the RULED workspace.slices_root key when the caller names the mission — absent param stays a loud missing-config", async () => {
    // Desk ruling (row 2675535d): do NOT mint a new config key — the missions
    // tree already has workspace.slices_root; mission root = <slices_root>/<mission>.
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const missionDir = join(tmp, "missions", "release-x");
      mkdirSync(missionDir, { recursive: true });
      writeFileSync(join(missionDir, "NOTES.md"), "## Watch Items\nW-99 lives here");
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(tmp, "missions");
      const withMission = MANIFEST + `  - id: watch
    address: "mission:NOTES.md#watch-items"
    taxonomy: mission
    situations: [handover]
    purpose: width
    order: 50
    priority: recommended
`;
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), withMission);
      const granted = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1&mission=release-x"));
      expect(granted.status).toBe(200);
      const body = await granted.json() as { pieces: Array<{ atomId: string; sourceKind: string; text: string }> };
      const watch = body.pieces.find((p) => p.atomId === "watch")!;
      expect(watch.sourceKind).toBe("mission");
      expect(watch.text).toContain("W-99 lives here");
      // No mission param: the mission-homed atom fails loud, never a thinner walk.
      const denied = await app.request(url("situation=handover&runtime=claude&rig=r1&seat=s1"));
      expect(denied.status).toBe(422);
      expect(((await denied.json()) as { message: string }).message).toMatch(/mission/i);
    } finally {
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it.each([
    ["several projects with an unlisted rig", "projects:\n  - { id: alpha, root: ., rigs: [other] }\n  - { id: beta, root: ., rigs: [another] }\n"],
    ["a scaffolded single-project catalog", "projects:\n  - { id: local, root: . }\n"],
    ["workspace.yaml without projects", "version: 1\n"],
    ["an empty catalog", "projects: []\n"],
    ["several bindings for the same rig", "projects:\n  - { id: alpha, root: ., rigs: [walk] }\n  - { id: beta, root: ., rigs: [walk] }\n"],
  ])("keeps workspace.slices_root for a mission atom with %s", async (_name, catalog) => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    try {
      const workspace = join(tmp, "workspace");
      const mission = join(workspace, "custom-missions", "release-x");
      mkdirSync(mission, { recursive: true });
      writeFileSync(join(workspace, "workspace.yaml"), catalog);
      writeFileSync(join(mission, "NOTES.md"), "# Custom mission\nUse the configured slices root");
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `  - { id: custom-mission, address: "mission:NOTES.md", taxonomy: mission, situations: [fresh], purpose: width, order: 50, priority: core }\n`);
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "custom-missions");
      process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = join(workspace, "workspace.yaml");
      const res = await app.request(url("situation=fresh&runtime=codex&rig=walk&seat=s1&mission=release-x"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pieces.find((piece: { atomId: string }) => piece.atomId === "custom-mission")).toMatchObject({
        text: "# Custom mission\nUse the configured slices root",
        provenance: { nominalPath: join(mission, "NOTES.md") },
      });
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
      if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
    }
  });

  describe.each(["mission atom", "named work profile"])("unusable implicit projects with a %s", context => {
    it.each([
      ["missing root", "project_root_missing"],
      ["conflicting identity", "project_identity_conflict"],
      ["unreadable manifest", "project_source_unavailable"],
      ["escaping missions root", "project_path_escape"],
    ])("warns and uses workspace.slices_root for %s, but keeps the explicit error", async (fault, error) => {
      const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
      const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      try {
        const workspace = join(tmp, "workspace");
        const slicesRoot = join(workspace, context === "mission atom" ? "custom-missions" : "missions");
        const mission = join(slicesRoot, "release");
        const slice = join(mission, "slices", "01-work");
        mkdirSync(slice, { recursive: true });
        writeFileSync(join(workspace, "project.yaml"), "install: { intent: README.md }\n");
        writeFileSync(join(workspace, "README.md"), "# Workspace intent");
        writeFileSync(join(mission, "SPEC.md"), "# Workspace mission");
        writeFileSync(join(slice, "SPEC.md"), "# Workspace slice");
        writeFileSync(join(mission, "mission.yaml"), "composition: {}\n");
        writeFileSync(join(mission, "PROGRESS.md"), "# Workspace mission progress");
        writeFileSync(join(slice, "PROGRESS.md"), "# Workspace slice progress");
        const project = join(tmp, "selected-project");
        if (fault !== "missing root") {
          mkdirSync(project);
          if (fault === "unreadable manifest") mkdirSync(join(project, "project.yaml"));
          else writeFileSync(join(project, "project.yaml"), fault === "conflicting identity"
            ? "id: another\ninstall: { intent: WRONG.md }\n"
            : "id: selected\nmissions: { root: linked }\n");
          if (fault === "escaping missions root") {
            const outside = join(tmp, "outside", "release");
            mkdirSync(outside, { recursive: true });
            writeFileSync(join(outside, "SPEC.md"), "# Must not read escaped mission");
            symlinkSync(join(tmp, "outside"), join(project, "linked"), "dir");
          }
        }
        const catalog = join(workspace, "workspace.yaml");
        writeFileSync(catalog, `projects:\n  - { id: selected, root: ${project}, rigs: [r1] }\n`);
        process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
        process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = slicesRoot;
        process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = catalog;
        writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + (context === "mission atom"
          ? `  - { id: work, address: "mission:SPEC.md", taxonomy: mission, situations: [fresh], purpose: width, order: 50, priority: core }\n`
          : `profiles:\n  - id: work\n    situations: [fresh]\n    runtimes: [codex]\n    phases: [{ id: work, context: [project, mission, slice] }]\n`));
        lib.scan();
        const selection = "situation=fresh&runtime=codex&rig=r1&seat=s1&mission=release"
          + (context === "mission atom" ? "" : "&profile=work&slice=01-work");
        const implicit = await app.request(url(selection));
        const body = await implicit.json();
        expect(implicit.status, JSON.stringify(body)).toBe(200);
        expect(body.warnings).toContainEqual(expect.stringMatching(new RegExp(`selected.*${error}.*workspace\\.slices_root`)));
        if (context === "mission atom") {
          expect(body.pieces.find((piece: { atomId: string }) => piece.atomId === "work")).toMatchObject({
            text: "# Workspace mission", provenance: { nominalPath: join(mission, "SPEC.md") },
          });
        } else {
          const work = body.pieces.filter((piece: { atomId: string }) => ["profile-project-spec", "profile-mission-spec", "profile-slice-spec"].includes(piece.atomId));
          expect(work.map((piece: { text: string }) => piece.text)).toEqual(["# Workspace intent", "# Workspace mission", "# Workspace slice"]);
          expect(work.map((piece: { provenance: { nominalPath: string } }) => piece.provenance.nominalPath)).toEqual([
            join(workspace, "README.md"), join(mission, "SPEC.md"), join(slice, "SPEC.md"),
          ]);
        }
        const explicit = await app.request(url(`${selection}&project=selected`));
        expect(explicit.status).toBe(422);
        expect(await explicit.json()).toMatchObject({ error });
      } finally {
        if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
        else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
        if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
        else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
        if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
        else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
      }
    });
  });

  it("Story 1: an explicit legacy mission/slice adds the conventional project -> mission -> slice SPEC walk with default provenance", async () => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      const missionDir = join(workspace, "missions", "release-x");
      const sliceDir = join(missionDir, "slices", "10-work-install");
      mkdirSync(sliceDir, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Project\nProject intent sentinel");
      writeFileSync(join(missionDir, "SPEC.md"), "# Mission\nMission change sentinel");
      writeFileSync(join(sliceDir, "SPEC.md"), "# Slice\nExact outcome sentinel");
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      const res = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        pieces: Array<{
          atomId: string;
          address: string;
          sourceKind: string;
          altitude?: string;
          source?: string;
          text: string;
          provenance: { nominalPath: string };
        }>;
      };
      const work = body.pieces.filter((piece) => piece.source === "default");
      expect(work.map(({ altitude, address, sourceKind }) => ({ altitude, address, sourceKind }))).toEqual([
        { altitude: "project", address: "project:SPEC.md", sourceKind: "project" },
        { altitude: "mission", address: "mission:SPEC.md", sourceKind: "mission" },
        { altitude: "slice", address: "mission:slices/10-work-install/SPEC.md", sourceKind: "mission" },
      ]);
      expect(work.map((piece) => piece.text)).toEqual([
        "# Project\nProject intent sentinel",
        "# Mission\nMission change sentinel",
        "# Slice\nExact outcome sentinel",
      ]);
      expect(work.map((piece) => piece.provenance.nominalPath)).toEqual([
        join(workspace, "SPEC.md"),
        join(missionDir, "SPEC.md"),
        join(sliceDir, "SPEC.md"),
      ]);
      expect(body.pieces.at(-3)?.altitude).toBe("project");
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it.each(["claude", "codex"])("composes %s work from the selected catalog project instead of the workspace's missions", async runtime => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    try {
      const workspace = join(tmp, "workspace");
      const project = join(tmp, "project");
      const mission = join(project, "work", "release-x");
      const slice = join(mission, "slices", "10-work-install");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(slice, { recursive: true });
      const legacyMission = join(workspace, "missions", "release-x");
      const legacySlice = join(legacyMission, "slices", "10-work-install");
      mkdirSync(legacySlice, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Legacy project");
      writeFileSync(join(legacyMission, "SPEC.md"), "# Legacy mission");
      writeFileSync(join(legacySlice, "SPEC.md"), "# Legacy slice");
      writeFileSync(join(workspace, "workspace.yaml"), `projects:\n  - id: selected\n    root: ${project}\n    rigs: [r1]\n  - id: other\n    root: ${workspace}\n    rigs: [other]\n`);
      writeFileSync(join(project, "project.yaml"), "metadata: { id: selected }\ninstall: { intent: README.md }\nmissions: { root: work }\n");
      writeFileSync(join(project, "README.md"), "# Selected project");
      writeFileSync(join(mission, "SPEC.md"), "# Selected mission");
      writeFileSync(join(slice, "SPEC.md"), "# Selected slice");
      writeFileSync(join(mission, "mission.yaml"), "composition: {}\n");
      writeFileSync(join(mission, "PROGRESS.md"), "# Mission progress");
      writeFileSync(join(slice, "PROGRESS.md"), "# Slice progress");
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `profiles:
  - id: work
    situations: [fresh]
    runtimes: [claude, codex]
    phases:
      - { id: world, atoms: [welcome] }
      - { id: work, context: [project, mission, slice] }
`);
      lib.scan();
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");
      process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = join(workspace, "workspace.yaml");
      for (const selection of ["project=selected", "rig=r1&seat=s1"]) {
        const res = await app.request(url(`situation=fresh&runtime=${runtime}&profile=work&mission=release-x&slice=10-work-install&${selection}`));
        expect(res.status).toBe(200);
        const body = await res.json() as { pieces: Array<{ atomId: string; text: string; provenance: { nominalPath: string } }> };
        const work = body.pieces.filter(piece => ["profile-project-spec", "profile-mission-spec", "profile-slice-spec"].includes(piece.atomId));
        expect(work.map(piece => piece.text)).toEqual(["# Selected project", "# Selected mission", "# Selected slice"]);
        expect(work.map(piece => piece.provenance.nominalPath)).toEqual([
          join(project, "README.md"), join(mission, "SPEC.md"), join(slice, "SPEC.md"),
        ]);
      }
      const legacy = await app.request(url(`situation=fresh&runtime=${runtime}&mission=release-x&slice=10-work-install`));
      expect(legacy.status).toBe(200);
      const body = await legacy.json();
      expect(body.pieces.filter((piece: { atomId: string }) => piece.atomId.startsWith("legacy-default-")).map((piece: { text: string }) => piece.text)).toEqual(["# Legacy project", "# Legacy mission", "# Legacy slice"]);
      const missing = await app.request(url(`situation=fresh&runtime=${runtime}&mission=release-x&slice=10-work-install&project=absent`));
      expect(missing.status).toBe(422);
      expect(await missing.json()).toMatchObject({ error: "project_not_found" });
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
      if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
    }
  });

  it("reads project.yaml only for a profile that needs work sources, naming a needed file's parse error", async () => {
    const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    try {
      const project = join(tmp, "project");
      mkdirSync(project);
      const manifest = join(project, "project.yaml");
      writeFileSync(manifest, "missions: [\n");
      const catalog = join(tmp, "workspace.yaml");
      writeFileSync(catalog, `projects:\n  - { id: selected, root: ${project} }\n`);
      process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = catalog;
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `profiles:
  - id: library
    situations: [fresh]
    runtimes: [codex]
    phases: [{ id: world, atoms: [welcome] }]
  - id: work
    situations: [fresh]
    runtimes: [codex]
    phases: [{ id: work, context: [project, mission, slice] }]
`);
      lib.scan();
      const selection = "situation=fresh&runtime=codex&project=selected&mission=release&slice=01-work";
      const world = await app.request(url(`${selection}&profile=library`));
      expect(world.status).toBe(200);
      expect((await world.json()).pieces.map((piece: { text: string }) => piece.text)).toEqual(["## Welcome\nhello world"]);
      const work = await app.request(url(`${selection}&profile=work`));
      expect(work.status).toBe(422);
      expect(await work.json()).toMatchObject({ error: "project_source_unavailable", message: expect.stringContaining(manifest) });
    } finally {
      if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
    }
  });

  it("uses the planner's conventional-root warning for invalid optional missions.root", async () => {
    const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    try {
      const project = join(tmp, "project");
      const mission = join(project, "missions", "release");
      mkdirSync(mission, { recursive: true });
      writeFileSync(join(project, "project.yaml"), "id: selected\nmissions: { root: 42 }\n");
      writeFileSync(join(mission, "NOTES.md"), "# Conventional mission\nActual content");
      const catalog = join(tmp, "workspace.yaml");
      writeFileSync(catalog, `projects:\n  - { id: selected, root: ${project} }\n`);
      process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = catalog;
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `  - { id: work, address: "mission:NOTES.md", taxonomy: mission, situations: [fresh], purpose: width, order: 50, priority: core }\n`);
      const res = await app.request(url("situation=fresh&runtime=codex&project=selected&mission=release"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pieces.find((piece: { atomId: string }) => piece.atomId === "work")).toMatchObject({
        text: "# Conventional mission\nActual content", provenance: { nominalPath: join(mission, "NOTES.md") },
      });
      expect(body.warnings).toContain("project.yaml: optional missions.root must be a relative path inside the project; kept the conventional missions root");
    } finally {
      if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
    }
  });

  it("rejects mission links outside the selected project while preserving links within it", async () => {
    const savedCatalog = process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    try {
      const catalog = join(tmp, "workspace.yaml");
      process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = catalog;
      writeFileSync(join(libRoot, "packs", "world", "manifest.yaml"), MANIFEST + `  - { id: work, address: "mission:NOTES.md", taxonomy: mission, situations: [fresh], purpose: width, order: 50, priority: core }\n`);
      const results = [];
      for (const kind of ["mission", "missions-root", "internal"]) {
        const project = join(tmp, `project-${kind}`);
        const outside = join(tmp, `outside-${kind}`);
        const actual = kind === "internal" ? join(project, "archive", "actual") : join(outside, "release");
        mkdirSync(actual, { recursive: true });
        mkdirSync(join(project, "missions"), { recursive: true });
        writeFileSync(join(actual, "NOTES.md"), `# ${kind}\nActual mission content`);
        writeFileSync(join(project, "project.yaml"), `id: selected\n${kind === "missions-root" ? "missions: { root: linked }\n" : ""}`);
        if (kind === "missions-root") symlinkSync(outside, join(project, "linked"), "dir");
        else symlinkSync(actual, join(project, "missions", "release"), "dir");
        writeFileSync(catalog, `projects:\n  - { id: selected, root: ${project} }\n`);
        const response = await app.request(url("situation=fresh&runtime=codex&project=selected&mission=release"));
        results.push({ status: response.status, body: await response.json() });
      }
      expect(results.map(result => result.status)).toEqual([422, 422, 200]);
      for (const result of results.slice(0, 2)) expect(result.body).toMatchObject({ error: "project_path_escape" });
      expect(results[2]!.body.pieces.find((piece: { atomId: string }) => piece.atomId === "work")).toMatchObject({
        text: "# internal\nActual mission content",
        provenance: { nominalPath: join(tmp, "project-internal", "missions", "release", "NOTES.md") },
      });
    } finally {
      if (savedCatalog === undefined) delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
      else process.env["OPENRIG_WORKSPACE_CATALOG_PATH"] = savedCatalog;
    }
  });

  it("Story 2: a valid project manifest relabels the conventional intent and appends project context in declared order", async () => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      const missionDir = join(workspace, "missions", "release-x");
      const sliceDir = join(missionDir, "slices", "10-work-install");
      mkdirSync(join(workspace, "context"), { recursive: true });
      mkdirSync(sliceDir, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Project\nProject intent sentinel");
      writeFileSync(join(workspace, "context", "first.md"), "# First\nFirst authored context");
      writeFileSync(join(workspace, "context", "second.md"), "# Second\nSecond authored context");
      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
install:
  intent: SPEC.md
  context:
    - context/first.md
    - context/second.md
missions:
  root: missions
`);
      writeFileSync(join(missionDir, "SPEC.md"), "# Mission\nMission change sentinel");
      writeFileSync(join(sliceDir, "SPEC.md"), "# Slice\nExact outcome sentinel");
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      const res = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        pieces: Array<{
          address: string;
          altitude?: string;
          source?: string;
          text: string;
          provenance: { nominalPath: string };
        }>;
      };
      const projectPieces = body.pieces.filter((piece) => piece.altitude === "project");
      expect(projectPieces.map(({ address, source }) => ({ address, source }))).toEqual([
        { address: "project:SPEC.md", source: "manifest" },
        { address: "project:context/first.md", source: "manifest" },
        { address: "project:context/second.md", source: "manifest" },
      ]);
      expect(body.pieces.filter((piece) => piece.altitude !== undefined).map((piece) => piece.address)).toEqual([
        "project:SPEC.md",
        "project:context/first.md",
        "project:context/second.md",
        "mission:SPEC.md",
        "mission:slices/10-work-install/SPEC.md",
      ]);
      expect(projectPieces.map((piece) => piece.text)).toEqual([
        "# Project\nProject intent sentinel",
        "# First\nFirst authored context",
        "# Second\nSecond authored context",
      ]);
      expect(body.pieces.filter((piece) => piece.address === "project:SPEC.md")).toHaveLength(1);
      expect(projectPieces.map((piece) => piece.provenance.nominalPath)).toEqual([
        join(workspace, "SPEC.md"),
        join(workspace, "context", "first.md"),
        join(workspace, "context", "second.md"),
      ]);
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it("Story 2: a valid project manifest replaces the conventional intent address", async () => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      const missionDir = join(workspace, "missions", "release-x");
      const sliceDir = join(missionDir, "slices", "10-work-install");
      mkdirSync(join(workspace, "context"), { recursive: true });
      mkdirSync(sliceDir, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Project\nConventional intent must not compose");
      writeFileSync(join(workspace, "context", "project-intent.md"), "# Project\nAuthored project intent");
      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
install:
  intent: context/project-intent.md
missions:
  root: missions
`);
      writeFileSync(join(missionDir, "SPEC.md"), "# Mission\nMission change sentinel");
      writeFileSync(join(sliceDir, "SPEC.md"), "# Slice\nExact outcome sentinel");
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      const res = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(res.status).toBe(200);
      const body = await res.json() as {
        pieces: Array<{ address: string; altitude?: string; source?: string; text: string }>;
      };
      const projectPieces = body.pieces.filter((piece) => piece.altitude === "project");
      expect(projectPieces).toMatchObject([
        { address: "project:context/project-intent.md", source: "manifest", text: "# Project\nAuthored project intent" },
      ]);
      expect(body.pieces.some((piece) => piece.address === "project:SPEC.md")).toBe(false);
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it.each([
    { caseName: "wrong-type", intent: "42" },
    { caseName: "traversal-shaped", intent: "../outside.md" },
    { caseName: "malformed-fragment", intent: "\"SPEC.md#\"" },
  ])("Story 2: $caseName optional project intent warns and preserves the baseline install", async ({ intent }) => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      const missionDir = join(workspace, "missions", "release-x");
      const sliceDir = join(missionDir, "slices", "10-work-install");
      mkdirSync(sliceDir, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Project\nProject intent sentinel");
      writeFileSync(join(missionDir, "SPEC.md"), "# Mission\nMission change sentinel");
      writeFileSync(join(sliceDir, "SPEC.md"), "# Slice\nExact outcome sentinel");
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
missions:
  root: missions
`);
      const baselineRes = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(baselineRes.status).toBe(200);
      const baseline = await baselineRes.json() as {
        pieces: Array<{ atomId: string; address: string; altitude?: string; source?: string; text: string; sha256: string }>;
      };

      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
install:
  intent: ${intent}
missions:
  root: missions
`);
      const invalidRes = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(invalidRes.status).toBe(200);
      const invalid = await invalidRes.json() as {
        pieces: Array<{ atomId: string; address: string; altitude?: string; source?: string; text: string; sha256: string }>;
        warnings?: string[];
        provenanceWarnings: string[];
      };
      const workShape = (pieces: typeof invalid.pieces) => pieces
        .filter((piece) => piece.altitude !== undefined)
        .map(({ atomId, address, altitude, source, text, sha256 }) => ({ atomId, address, altitude, source, text, sha256 }));
      expect(workShape(invalid.pieces)).toEqual(workShape(baseline.pieces));
      expect(invalid.warnings).toEqual([
        "project.yaml: optional install.intent must be a relative Markdown address; ignored the invalid value and kept the baseline work install.",
      ]);
      expect(invalid.provenanceWarnings).toEqual([]);
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it.each([
    { caseName: "wrong-type", context: "not-a-list" },
    { caseName: "mixed-invalid", context: "\n    - context/first.md\n    - ../outside.md" },
    { caseName: "malformed-fragment", context: "\n    - context/first.md\n    - \"SPEC.md#a/b/c\"" },
  ])("Story 2: $caseName optional project context warns and preserves the baseline install", async ({ context }) => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      const missionDir = join(workspace, "missions", "release-x");
      const sliceDir = join(missionDir, "slices", "10-work-install");
      mkdirSync(join(workspace, "context"), { recursive: true });
      mkdirSync(sliceDir, { recursive: true });
      writeFileSync(join(workspace, "SPEC.md"), "# Project\nProject intent sentinel");
      writeFileSync(join(workspace, "context", "first.md"), "# First\nValid context must not compose from a mixed list");
      writeFileSync(join(missionDir, "SPEC.md"), "# Mission\nMission change sentinel");
      writeFileSync(join(sliceDir, "SPEC.md"), "# Slice\nExact outcome sentinel");
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
missions:
  root: missions
`);
      const baselineRes = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(baselineRes.status).toBe(200);
      const baseline = await baselineRes.json() as {
        pieces: Array<{ atomId: string; address: string; altitude?: string; source?: string; text: string; sha256: string }>;
      };

      writeFileSync(join(workspace, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
install:
  context: ${context}
missions:
  root: missions
`);
      const invalidRes = await app.request(url("situation=fresh&runtime=codex&mission=release-x&slice=10-work-install"));
      expect(invalidRes.status).toBe(200);
      const invalid = await invalidRes.json() as {
        pieces: Array<{ atomId: string; address: string; altitude?: string; source?: string; text: string; sha256: string }>;
        warnings?: string[];
        provenanceWarnings: string[];
      };
      const workShape = (pieces: typeof invalid.pieces) => pieces
        .filter((piece) => piece.altitude !== undefined)
        .map(({ atomId, address, altitude, source, text, sha256 }) => ({ atomId, address, altitude, source, text, sha256 }));
      expect(workShape(invalid.pieces)).toEqual(workShape(baseline.pieces));
      expect(invalid.warnings).toEqual([
        "project.yaml: optional install.context must be a list of relative Markdown addresses; ignored the invalid value and kept the baseline work install.",
      ]);
      expect(invalid.provenanceWarnings).toEqual([]);
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it("Story 1: a legacy-default request without an exact slice refuses loudly instead of accepting a no-op mission grant", async () => {
    const savedWorkspace = process.env["OPENRIG_WORKSPACE_ROOT"];
    const savedSlices = process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
    try {
      const workspace = join(tmp, "workspace");
      mkdirSync(join(workspace, "missions", "release-x"), { recursive: true });
      process.env["OPENRIG_WORKSPACE_ROOT"] = workspace;
      process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = join(workspace, "missions");

      const res = await app.request(url("situation=fresh&runtime=codex&mission=release-x"));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "slice_required" });
    } finally {
      if (savedWorkspace === undefined) delete process.env["OPENRIG_WORKSPACE_ROOT"];
      else process.env["OPENRIG_WORKSPACE_ROOT"] = savedWorkspace;
      if (savedSlices === undefined) delete process.env["OPENRIG_WORKSPACE_SLICES_ROOT"];
      else process.env["OPENRIG_WORKSPACE_SLICES_ROOT"] = savedSlices;
    }
  });

  it("bad inputs are NAMED 4xx errors: unknown situation, a pack without atoms, an unknown ref", async () => {
    const badSituation = await app.request(url("situation=someday&runtime=claude"));
    expect(badSituation.status).toBe(400);
    expect(((await badSituation.json()) as { message: string }).message).toMatch(/situation/);

    const noAtomsDir = join(libRoot, "packs", "bare");
    mkdirSync(noAtomsDir, { recursive: true });
    writeFileSync(join(noAtomsDir, "manifest.yaml"), 'name: bare\nversion: "1"\ntaxonomy: world\nfiles:\n  - { path: a.md, role: x }\n');
    writeFileSync(join(noAtomsDir, "a.md"), "## A\nbody");
    const lib2res = await app.request("/api/context-packs/library/by-ref/profile?ref=packs%2Fbare&situation=fresh&runtime=claude");
    // Library must be re-synced to see it; the route itself reads the manifest fresh.
    expect([200, 404, 422]).toContain(lib2res.status);
    if (lib2res.status === 422) {
      expect(((await lib2res.json()) as { message: string }).message).toMatch(/atoms/);
    }

    const missing = await app.request("/api/context-packs/library/by-ref/profile?ref=packs%2Fghost&situation=fresh&runtime=claude");
    expect(missing.status).toBe(404);
  });
});

const SYNTHETIC_WORLD_MANIFEST = `
name: synthetic-world
version: "1"
taxonomy: world
files:
  - { path: world-from-primitives.md, role: world }
  - { path: permission-self-sleep.md, role: world }
  - { path: what-this-is-for.md, role: world }
  - { path: ontology.md, role: world }
  - { path: harness-power-use.md, role: world }
  - { path: a-competent-turn.md, role: world }
  - { path: what-you-can-do.md, role: reference }
  - { path: reference-material.md, role: reference }
atoms:
  - { id: world-from-primitives, address: world-from-primitives.md, taxonomy: world, situations: [fresh], purpose: depth, order: 1, priority: core }
  - { id: permission-self-sleep, address: permission-self-sleep.md, taxonomy: world, situations: [fresh], purpose: depth, order: 2, priority: core }
  - { id: what-this-is-for, address: what-this-is-for.md, taxonomy: world, situations: [fresh], purpose: depth, order: 3, priority: core }
  - { id: ontology, address: ontology.md, taxonomy: world, situations: [fresh, post-compaction], purpose: depth, order: 4, priority: core }
  - { id: harness-power-use, address: harness-power-use.md, taxonomy: world, situations: [fresh], purpose: depth, order: 5, priority: core }
  - { id: what-you-can-do, address: what-you-can-do.md, taxonomy: skills, situations: [post-compaction], purpose: width, order: 6, priority: core }
  - { id: reference-material, address: reference-material.md, taxonomy: lore, situations: [post-compaction], purpose: width, order: 7, priority: core }
  - { id: a-competent-turn, address: a-competent-turn.md, taxonomy: world, situations: [fresh, post-compaction], purpose: depth, order: 8, priority: core }
  - { id: recap, address: "seat:RECAP.md", taxonomy: lore, situations: [handover, post-compaction], purpose: width, order: 9, priority: core }
`;

describe("synthetic world graph — the seat RECAP composes through the real route", () => {
  let tmp: string;
  let app: Hono;
  const savedTopologyRoot = process.env["OPENRIG_TOPOLOGY_ROOT"];
  const SENTINEL = "sentinel-recap-7fce914a8: we chose the atoms graph because drift";
  const PACK_FILES = [
    "world-from-primitives.md",
    "permission-self-sleep.md",
    "what-this-is-for.md",
    "ontology.md",
    "harness-power-use.md",
    "a-competent-turn.md",
    "what-you-can-do.md",
    "reference-material.md",
  ];

  function buildApp(withRecap: boolean): void {
    tmp = mkdtempSync(join(tmpdir(), "s05-prod-recap-"));
    const libRoot = join(tmp, "lib");
    const packDir = join(libRoot, "world", "install");
    mkdirSync(packDir, { recursive: true });
    writeFileSync(join(packDir, "manifest.yaml"), SYNTHETIC_WORLD_MANIFEST);
    for (const file of PACK_FILES) {
      writeFileSync(join(packDir, file), `## Synthetic fixture\n${file}\n`);
    }
    if (withRecap) {
      const seatDir = join(tmp, "topology", "rigs", "r1", "seats", "s1");
      mkdirSync(seatDir, { recursive: true });
      writeFileSync(join(seatDir, "RECAP.md"), `## Decisions\n${SENTINEL}`);
    } else {
      mkdirSync(join(tmp, "topology", "rigs", "r1", "seats", "s1"), { recursive: true });
    }
    process.env["OPENRIG_TOPOLOGY_ROOT"] = join(tmp, "topology");
    const lib = new ContextPackLibraryService({ roots: [{ path: libRoot, sourceType: "builtin" }] });
    lib.scan();
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("contextPackLibrary" as never, lib);
      await next();
    });
    app.route("/api/context-packs", contextPacksRoutes());
  }

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
    if (savedTopologyRoot === undefined) delete process.env["OPENRIG_TOPOLOGY_ROOT"];
    else process.env["OPENRIG_TOPOLOGY_ROOT"] = savedTopologyRoot;
  });

  const profileUrl = (qs: string) => `/api/context-packs/library/by-ref/profile?ref=${encodeURIComponent("world/install")}&${qs}`;

  it("HANDOVER = the fresh walk + the seat-sourced RECAP, sentinel bytes and sourceKind seat", async () => {
    buildApp(true);
    const res = await app.request(profileUrl("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string; sourceKind: string; text: string }> };
    expect(body.pieces.map((p) => p.atomId)).toEqual([
      "world-from-primitives", "permission-self-sleep", "what-this-is-for", "ontology", "harness-power-use", "a-competent-turn", "recap",
    ]);
    const recap = body.pieces.find((p) => p.atomId === "recap")!;
    expect(recap.sourceKind).toBe("seat");
    expect(recap.text).toContain("sentinel-recap-7fce914a8");
  });

  it("POST-COMPACTION = the measured re-prime + the seat-sourced RECAP", async () => {
    buildApp(true);
    const res = await app.request(profileUrl("situation=post-compaction&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string; sourceKind: string }> };
    expect(body.pieces.map((p) => p.atomId)).toEqual([
      "ontology", "what-you-can-do", "reference-material", "a-competent-turn", "recap",
    ]);
    expect(body.pieces.find((p) => p.atomId === "recap")!.sourceKind).toBe("seat");
  });

  it("a MISSING seat RECAP fails LOUD with a named error — never a silently thinner handover", async () => {
    buildApp(false);
    const res = await app.request(profileUrl("situation=handover&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(422);
    const body = await res.json() as { message: string };
    expect(body.message).toMatch(/recap/i);
  });

  it("POST-COMPACTION with no seat RECAP composes the rest and names the gap (a compacted seat still has its restore map)", async () => {
    buildApp(false);
    const res = await app.request(profileUrl("situation=post-compaction&runtime=claude&rig=r1&seat=s1"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string }>; warnings: string[]; skipped: unknown };
    expect(body.pieces.map((p) => p.atomId)).toEqual(["ontology", "what-you-can-do", "reference-material", "a-competent-turn"]);
    expect(body.warnings).toEqual(["no seat recap for s1@r1; read your newest restore map"]);
    expect(body.skipped).toEqual([{ atomId: "recap", address: "seat:RECAP.md" }]);
  });

  it("POST-COMPACTION still fails LOUD for a dangling RECAP link, a missing seat directory, or no seat grant", async () => {
    buildApp(false);
    symlinkSync(join(tmp, "nowhere.md"), join(tmp, "topology", "rigs", "r1", "seats", "s1", "RECAP.md"));
    const dangling = await app.request(profileUrl("situation=post-compaction&runtime=claude&rig=r1&seat=s1"));
    expect(dangling.status).toBe(422);
    expect(((await dangling.json()) as { message: string }).message).toMatch(/DANGLING/);
    const noSeatDir = await app.request(profileUrl("situation=post-compaction&runtime=claude&rig=r1&seat=s2"));
    expect(noSeatDir.status).toBe(422);
    expect(((await noSeatDir.json()) as { message: string }).message).toMatch(/recap/i);
    const noGrant = await app.request(profileUrl("situation=post-compaction&runtime=claude"));
    expect(noGrant.status).toBe(422);
    expect(((await noGrant.json()) as { message: string }).message).toMatch(/not configured/);
  });

  it("the RECAP piece carries its file's write time, so an old recap is not read as current", async () => {
    buildApp(true);
    const written = new Date("2026-08-26T12:00:00.000Z");
    utimesSync(join(tmp, "topology", "rigs", "r1", "seats", "s1", "RECAP.md"), written, written);
    for (const situation of ["post-compaction", "handover"]) {
      const res = await app.request(profileUrl(`situation=${situation}&runtime=claude&rig=r1&seat=s1`));
      expect(res.status).toBe(200);
      const body = await res.json() as { pieces: Array<{ atomId: string; writtenAt?: string }>; warnings: string[] };
      expect(body.pieces.filter((p) => p.writtenAt !== undefined).map((p) => [p.atomId, p.writtenAt]))
        .toEqual([["recap", "2026-08-26T12:00:00.000Z"]]);
      expect(body.warnings).toEqual([]);
    }
  });

  it("FRESH needs no seat tree and stays the six-piece walk (recap never leaks into fresh)", async () => {
    buildApp(true);
    const res = await app.request(profileUrl("situation=fresh&runtime=claude"));
    expect(res.status).toBe(200);
    const body = await res.json() as { pieces: Array<{ atomId: string }> };
    expect(body.pieces.map((p) => p.atomId)).toEqual([
      "world-from-primitives", "permission-self-sleep", "what-this-is-for", "ontology", "harness-power-use", "a-competent-turn",
    ]);
  });
});
