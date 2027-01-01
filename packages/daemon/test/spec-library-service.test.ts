import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";

const VALID_RIG_YAML = `
version: "0.2"
name: test-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        runtime: claude-code
        profile: default
        cwd: /tmp
    edges: []
edges: []
`;

const VALID_AGENT_YAML = `
name: test-agent
version: "1.0"
defaults:
  runtime: claude-code
profiles:
  default:
    uses: []
resources:
  skills: []
startup:
  files: []
  actions: []
`;

const INVALID_YAML = `
this is not: a valid spec
at all:
  - just random keys
`;

describe("SpecLibraryService", () => {
  let tmpDir: string;
  let specReviewService: SpecReviewService;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "spec-lib-"));
    specReviewService = new SpecReviewService();
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function createLibrary(roots?: Array<{ path: string; sourceType: "builtin" | "user_file" }>) {
    return new SpecLibraryService({
      roots: roots ?? [{ path: tmpDir, sourceType: "user_file" }],
      specReviewService,
    });
  }

  it("scan discovers rig specs validated by SpecReviewService", () => {
    writeFileSync(join(tmpDir, "my-rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe("rig");
    expect(entries[0]!.name).toBe("test-rig");
    expect(entries[0]!.sourceType).toBe("user_file");
    expect(entries[0]!.sourcePath).toContain("my-rig.yaml");
  });

  it("scan discovers agent specs validated by SpecReviewService", () => {
    writeFileSync(join(tmpDir, "my-agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe("agent");
    expect(entries[0]!.name).toBe("test-agent");
  });

  it("scan skips files that fail both rig and agent validation", () => {
    writeFileSync(join(tmpDir, "valid.yaml"), VALID_RIG_YAML);
    writeFileSync(join(tmpDir, "invalid.yaml"), INVALID_YAML);
    writeFileSync(join(tmpDir, "not-yaml.txt"), "just text");

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe("test-rig");
  });

  it("list with kind filter returns only matching entries", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);
    writeFileSync(join(tmpDir, "agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary();
    lib.scan();

    expect(lib.list({ kind: "rig" })).toHaveLength(1);
    expect(lib.list({ kind: "agent" })).toHaveLength(1);
    expect(lib.list()).toHaveLength(2);
  });

  it("get returns entry with YAML content from disk", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    const result = lib.get(entries[0]!.id);
    expect(result).not.toBeNull();
    expect(result!.entry.name).toBe("test-rig");
    expect(result!.yaml).toContain("test-rig");
  });

  it("IDs are deterministic across rescans", () => {
    writeFileSync(join(tmpDir, "rig.yaml"), VALID_RIG_YAML);

    const lib = createLibrary();
    lib.scan();
    const id1 = lib.list()[0]!.id;
    lib.scan();
    const id2 = lib.list()[0]!.id;
    expect(id1).toBe(id2);
  });

  it.each([
    ["agent.yaml", VALID_AGENT_YAML],
    ["rig.yml", VALID_RIG_YAML],
  ])("rename keeps the directory entrypoint %s and its comments", (file, yaml) => {
    const folder = join(tmpDir, "team");
    mkdirSync(folder);
    writeFileSync(join(folder, file), "# local guidance\n" + yaml);
    const lib = createLibrary();
    lib.scan();
    const entry = lib.list()[0]!;

    expect(lib.rename(entry.id, "builder")).toMatchObject({
      ok: true, entry: { id: entry.id, sourcePath: entry.sourcePath, name: "builder" },
    });
    expect(lib.get(entry.id)?.yaml).toContain("# local guidance");
  });

  it("rename replaces a folder's spec in one step instead of writing over its only copy", () => {
    const folder = join(tmpDir, "impl");
    mkdirSync(folder);
    writeFileSync(join(folder, "agent.yaml"), VALID_AGENT_YAML);
    chmodSync(join(folder, "agent.yaml"), 0o666); // more than the usual umask gives a new file
    const before = join(tmpDir, "before.txt");
    linkSync(join(folder, "agent.yaml"), before);
    const lib = createLibrary();
    lib.scan();

    expect(lib.rename(lib.list()[0]!.id, "builder")).toMatchObject({ ok: true });
    // Writing into the old file would show through its second name.
    expect(readFileSync(before, "utf-8")).toBe(VALID_AGENT_YAML);
    expect(readdirSync(folder)).toEqual(["agent.yaml"]);
    expect(statSync(join(folder, "agent.yaml")).mode).toBe(statSync(before).mode);
  });

  it("rename moves a nested file with a name of its own, unless the new name is taken", () => {
    const folder = join(tmpDir, "agents", "impl");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "custom.yaml"), VALID_AGENT_YAML);
    const lib = createLibrary();
    lib.scan();
    const entry = lib.list()[0]!;

    writeFileSync(join(folder, "builder.yaml"), "taken");
    expect(lib.rename(entry.id, "builder")).toMatchObject({ ok: false, code: "conflict" });
    expect(existsSync(join(folder, "custom.yaml"))).toBe(true);

    rmSync(join(folder, "builder.yaml"));
    expect(lib.rename(entry.id, "builder")).toMatchObject({
      ok: true, entry: { name: "builder", sourcePath: join(folder, "builder.yaml") },
    });
    expect(readFileSync(join(folder, "builder.yaml"), "utf-8")).toMatch(/^name: builder$/m);
    expect(existsSync(join(folder, "custom.yaml"))).toBe(false);
  });

  it("rename leaves other fields that reuse the name through a YAML alias", () => {
    const folder = join(tmpDir, "impl");
    mkdirSync(folder);
    writeFileSync(join(folder, "agent.yaml"), VALID_AGENT_YAML.replace("name: test-agent", "name: &label impl\ndescription: *label # same as the name"));
    const lib = createLibrary();
    lib.scan();
    const entry = lib.list()[0]!;

    expect(lib.rename(entry.id, "builder")).toMatchObject({ ok: true });
    const renamed = lib.get(entry.id)!.yaml;
    expect(renamed).toMatch(/^name: builder$/m);
    expect(renamed).toMatch(/^description: impl # same as the name$/m);
  });

  it("scan discovers nested specs and preserves relative paths in IDs", () => {
    mkdirSync(join(tmpDir, "agents", "development", "implementer"), { recursive: true });
    writeFileSync(join(tmpDir, "agents", "development", "implementer", "agent.yaml"), VALID_AGENT_YAML);

    const lib = createLibrary([{ path: tmpDir, sourceType: "builtin" }]);
    lib.scan();

    const entries = lib.list({ kind: "agent" });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe("test-agent");
    expect(entries[0]!.relativePath).toBe("agents/development/implementer/agent.yaml");

    lib.scan();
    expect(lib.list({ kind: "agent" })[0]!.id).toBe(entries[0]!.id);
  });

  it("builtin scan ignores nested template yaml that is not a rig or agent entrypoint", () => {
    mkdirSync(join(tmpDir, "rigs", "launch", "demo"), { recursive: true });
    mkdirSync(join(tmpDir, "agents", "shared", "skills", "process", "containerized-e2e", "templates"), { recursive: true });
    writeFileSync(join(tmpDir, "rigs", "launch", "demo", "rig.yaml"), VALID_RIG_YAML);
    writeFileSync(
      join(tmpDir, "agents", "shared", "skills", "process", "containerized-e2e", "templates", "control-plane-test.yaml"),
      VALID_RIG_YAML,
    );

    const lib = createLibrary([{ path: tmpDir, sourceType: "builtin" }]);
    lib.scan();

    const rigs = lib.list({ kind: "rig" });
    expect(rigs).toHaveLength(1);
    expect(rigs[0]!.relativePath).toBe("rigs/launch/demo/rig.yaml");
  });

  // OPR.0.3.2.22 Bug 4 — walkYamlFiles now skips noise directories
  // (.worktrees, node_modules, .git, dist, build, .turbo, .next). The
  // conveyor.yaml under .worktrees/release-0.3.0-... is the load-bearing
  // case from the openrig-comms paper-cut report; this pins the
  // SKIP_DIRS guard at the SpecLibraryService.scan() seam.
  it("scan skips yaml files inside noise directories (SKIP_DIRS)", () => {
    writeFileSync(join(tmpDir, "canonical.yaml"), VALID_RIG_YAML);

    const NOISE_DIRS = [".worktrees", "node_modules", ".git", "dist", "build", ".turbo", ".next"];
    for (const dir of NOISE_DIRS) {
      mkdirSync(join(tmpDir, dir, "deeper"), { recursive: true });
      writeFileSync(join(tmpDir, dir, "deeper", "noise.yaml"), VALID_RIG_YAML.replace("test-rig", `noise-${dir}`));
    }

    const lib = createLibrary();
    lib.scan();

    const entries = lib.list();
    expect(entries, `expected only canonical rig (got ${JSON.stringify(entries.map((e) => e.relativePath))})`).toHaveLength(1);
    expect(entries[0]!.sourcePath).toContain("canonical.yaml");
    for (const dir of NOISE_DIRS) {
      expect(entries.every((e) => !e.sourcePath.includes(`/${dir}/`)), `entry from ${dir} leaked through SKIP_DIRS`).toBe(true);
    }
  });
});
