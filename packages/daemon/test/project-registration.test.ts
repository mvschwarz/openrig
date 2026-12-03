// A bundle's project is registered in the workspace catalog, with its rig
// associated, without disturbing the user's own projects.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parse as parseYaml } from "yaml";
import { registerBundleProject } from "../src/domain/workspace/project-registration.js";
import { vendorProjectDir } from "../src/domain/bundle-carried-project.js";
import { readProjectCatalog } from "../src/domain/workspace/project-catalog.js";

const USER_CATALOG = `schema: openrig.workspace/v0alpha1
# My own projects. Keep this comment.
projects:
  - id: myapp
    root: ../code/myapp # the app I work on
`;

describe("registerBundleProject", () => {
  let work: string;
  let workspace: string;
  let catalogPath: string;
  let projectsRoot: string;
  let bundleProject: string;

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "project-registration-"));
    workspace = path.join(work, "workspace");
    catalogPath = path.join(workspace, "workspace.yaml");
    projectsRoot = path.join(workspace, "projects");
    bundleProject = path.join(work, "bundle", "project");
    fs.mkdirSync(bundleProject, { recursive: true });
    fs.writeFileSync(path.join(bundleProject, "project.yaml"), "schema: openrig.project/v0alpha1\nid: openrig\n");
    fs.writeFileSync(path.join(bundleProject, "SPEC.md"), "# Contributing to OpenRig\n");
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  function register(rigName = "openrig-dev") {
    return registerBundleProject({ bundleProjectDir: bundleProject, projectId: "openrig", rigName, projectsRoot, catalogPath, workspaceRoot: workspace });
  }

  function entries() {
    return (parseYaml(fs.readFileSync(catalogPath, "utf-8")) as { projects: Array<Record<string, unknown>> }).projects;
  }

  it("previews the same destination and conflicts without placing folders or editing the catalog", () => {
    const input = { bundleProjectDir: bundleProject, projectId: "openrig", rigName: "openrig-dev", projectsRoot, catalogPath, workspaceRoot: workspace };
    const preview = registerBundleProject(input, { plan: true });
    expect(preview).toMatchObject({ status: "registered", planned: true, projectRoot: path.join(projectsRoot, "openrig") });
    expect(fs.existsSync(workspace)).toBe(false);
    const actual = registerBundleProject(input);
    expect(actual.projectRoot).toBe(preview.projectRoot);
    const before = fs.readFileSync(catalogPath, "utf8");
    expect(registerBundleProject(input, { plan: true }).status).toBe("already_registered");
    expect(registerBundleProject({ ...input, projectsRoot: path.join(work, "other") }, { plan: true }).status).toBe("conflict");
    expect(fs.readFileSync(catalogPath, "utf8")).toBe(before);
    expect(fs.existsSync(path.join(work, "other"))).toBe(false);
  });

  it("beside a user's project: adds the bundle's entry and leaves the user's entry and comments as they were", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);

    const result = register();

    expect(result).toMatchObject({ status: "registered", projectId: "openrig", rigName: "openrig-dev" });
    const text = fs.readFileSync(catalogPath, "utf-8");
    expect(text.startsWith(USER_CATALOG.trimEnd())).toBe(true);
    expect(entries()).toEqual([
      { id: "myapp", root: "../code/myapp" },
      { id: "openrig", root: "projects/openrig", rigs: ["openrig-dev"] },
    ]);
    expect(fs.readFileSync(path.join(projectsRoot, "openrig", "SPEC.md"), "utf-8")).toBe("# Contributing to OpenRig\n");
  });

  it("replaces the catalog in one step, leaving no temporary file beside it", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    register();
    register("openrig-dev-pi");
    expect(fs.readdirSync(workspace).filter((name) => name.startsWith("workspace.yaml"))).toEqual(["workspace.yaml"]);
  });
  it.runIf(process.platform === "win32")("associates the same native project root when its path casing differs", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    expect(register().status).toBe("registered");
    const result = registerBundleProject({ bundleProjectDir: bundleProject, projectId: "openrig", rigName: "another-rig",
      projectsRoot: projectsRoot.toUpperCase(), catalogPath, workspaceRoot: workspace });
    expect(result.status, result.detail).toBe("associated");
    expect(entries().filter(entry => entry.id === "openrig")).toHaveLength(1);
    expect(entries().find(entry => entry.id === "openrig")?.rigs).toEqual(["openrig-dev", "another-rig"]);
  });

  it.runIf(process.platform === "win32")("associates the same project through native long-path expansion", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    expect(register().status).toBe("registered");
    const expanded = fs.realpathSync.native(projectsRoot);
    const result = registerBundleProject({ bundleProjectDir: bundleProject, projectId: "openrig", rigName: "expanded-path-rig",
      projectsRoot: expanded, catalogPath, workspaceRoot: workspace });
    expect(result.status, result.detail).toBe("associated");
    expect(entries().filter(entry => entry.id === "openrig")).toHaveLength(1);
    expect(entries().find(entry => entry.id === "openrig")?.rigs).toEqual(["openrig-dev", "expanded-path-rig"]);
    expect(fs.readFileSync(path.join(expanded, "openrig", "SPEC.md"), "utf8")).toBe("# Contributing to OpenRig\n");
  });

  it("with no catalog, the workspace's entry keeps the id its own project.yaml declares", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "project.yaml"), "schema: openrig.project/v0alpha1\nid: myapp\n");

    expect(register().status).toBe("registered");
    expect(entries()[0]).toEqual({ id: "myapp", root: "." });
  });

  it("with no catalog, a workspace project.yaml already using the bundle's id is a conflict and writes nothing", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "project.yaml"), "schema: openrig.project/v0alpha1\nid: openrig\n");

    const result = register();

    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/already uses the id 'openrig'/);
    expect(fs.existsSync(catalogPath)).toBe(false);
  });

  it("a conflict leaves the project folder uncreated", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, `${USER_CATALOG}  - id: openrig\n    root: ../code/openrig-fork\n`);

    expect(register().status).toBe("conflict");
    expect(fs.existsSync(path.join(projectsRoot, "openrig"))).toBe(false);
  });

  it("edits the file a symlinked catalog points at, and keeps the link", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const real = path.join(work, "dotfiles", "workspace.yaml");
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, USER_CATALOG);
    fs.symlinkSync(real, catalogPath);

    expect(register().status).toBe("registered");
    expect(fs.lstatSync(catalogPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf-8")).toContain("rigs: [openrig-dev]");
  });

  it("keeps the existing catalog's permission bits", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    fs.chmodSync(catalogPath, 0o600);
    register();
    expect(fs.statSync(catalogPath).mode & 0o777).toBe(0o600);
  });

  it("quotes values YAML would read as something other than a string", () => {
    const oddWorkspace = path.join(work, "false");
    const outside = path.join(work, "workspace.yaml");
    fs.mkdirSync(oddWorkspace);
    const result = registerBundleProject({ bundleProjectDir: bundleProject, projectId: "null", rigName: "123", projectsRoot: path.join(work, "true"), catalogPath: outside, workspaceRoot: oddWorkspace });
    expect(result.status).toBe("registered");
    expect(readProjectCatalog(outside)).toEqual([
      { id: "default", root: "false" },
      { id: "null", root: "true/null" },
    ]);
    const appendedTo = path.join(work, "second.yaml");
    fs.writeFileSync(appendedTo, USER_CATALOG);
    registerBundleProject({ bundleProjectDir: bundleProject, projectId: "true", rigName: "1e3", projectsRoot: path.join(work, "p"), catalogPath: appendedTo, workspaceRoot: oddWorkspace });
    expect((parseYaml(fs.readFileSync(appendedTo, "utf-8")) as { projects: unknown[] }).projects[1]).toEqual({ id: "true", root: "p/true", rigs: ["1e3"] });
  });

  it("the existing catalog reader still reads the catalog, ignoring the rigs list", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    register();
    expect(readProjectCatalog(catalogPath)).toEqual([
      { id: "myapp", root: "../code/myapp" },
      { id: "openrig", root: "projects/openrig" },
    ]);
  });

  it("reinstalling the same bundle changes nothing", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    register();
    const after = fs.readFileSync(catalogPath, "utf-8");

    expect(register().status).toBe("already_registered");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(after);
  });

  it("a second rig joins the existing entry by a one-line edit", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, USER_CATALOG);
    register();
    const before = fs.readFileSync(catalogPath, "utf-8");

    expect(register("openrig-dev-pi").status).toBe("associated");
    expect(entries()[1]).toEqual({ id: "openrig", root: "projects/openrig", rigs: ["openrig-dev", "openrig-dev-pi"] });
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before.replace("rigs: [openrig-dev]", "rigs: [openrig-dev, openrig-dev-pi]"));
  });

  it("keeps a CRLF catalog's bytes and appends in its line endings", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const crlf = USER_CATALOG.replace(/\n/g, "\r\n");
    fs.writeFileSync(catalogPath, crlf);

    expect(register().status).toBe("registered");
    const text = fs.readFileSync(catalogPath, "utf-8");
    expect(text.startsWith(crlf)).toBe(true);
    expect(text.slice(crlf.length)).toBe("  - id: openrig\r\n    root: projects/openrig\r\n    rigs: [openrig-dev]\r\n");
  });

  it("keeps a 4-space catalog's bytes and appends in its indentation", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const wide = "schema: openrig.workspace/v0alpha1\nprojects:\n    -   id: myapp\n        root: ../code/myapp   # mine\n";
    fs.writeFileSync(catalogPath, wide);

    expect(register().status).toBe("registered");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(`${wide}    -   id: openrig\n        root: projects/openrig\n        rigs: [openrig-dev]\n`);
  });

  it("does not rewrite a flow-style catalog: nothing is written, and the entry to add is given", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const flow = "schema: openrig.workspace/v0alpha1\nprojects: [{id: myapp, root: ../code/myapp}]\n";
    fs.writeFileSync(catalogPath, flow);

    const result = register();

    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/by hand: \{ id: openrig, root: projects\/openrig, rigs: \[openrig-dev\] \}/);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(flow);
  });

  it("the entry it asks you to add by hand reads back as strings", () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(catalogPath, "schema: openrig.workspace/v0alpha1\nprojects: [{id: myapp, root: ../code/myapp}]\n");
    const result = registerBundleProject({ bundleProjectDir: bundleProject, projectId: "true", rigName: "123", projectsRoot, catalogPath, workspaceRoot: workspace });
    const shown = /by hand: (\{.*\})$/.exec(result.detail ?? "")?.[1];
    expect(parseYaml(shown!)).toEqual({ id: "true", root: "projects/true", rigs: ["123"] });
  });

  it("the same folder registered under another id is a conflict, and the catalog is untouched", () => {
    fs.mkdirSync(path.join(projectsRoot, "openrig"), { recursive: true });
    const catalog = `${USER_CATALOG}  - id: oss\n    root: projects/openrig\n`;
    fs.writeFileSync(catalogPath, catalog);

    const result = register();

    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/already registered .* as project 'oss', but its project.yaml says 'openrig'/);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(catalog);
  });

  it("with no catalog outside the workspace root, the default entry still points at the workspace root", () => {
    const outside = path.join(work, "config", "workspace.yaml");
    const result = registerBundleProject({ bundleProjectDir: bundleProject, projectId: "openrig", rigName: "openrig-dev", projectsRoot, catalogPath: outside, workspaceRoot: workspace });

    expect(result.status).toBe("registered");
    const catalog = parseYaml(fs.readFileSync(outside, "utf-8")) as { projects: Array<{ id: string; root: string }> };
    expect(path.resolve(path.dirname(outside), catalog.projects[0]!.root)).toBe(workspace);
    expect(path.resolve(path.dirname(outside), catalog.projects[1]!.root)).toBe(path.join(projectsRoot, "openrig"));
  });

  it("the id taken by a different root is a conflict, and the catalog is untouched", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const catalog = `${USER_CATALOG}  - id: openrig\n    root: ../code/openrig-fork\n`;
    fs.writeFileSync(catalogPath, catalog);

    const result = register();

    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/already registered .* different root/);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(catalog);
  });

  it("a rig already associated with another project is a conflict, and the catalog is untouched", () => {
    fs.mkdirSync(workspace, { recursive: true });
    const catalog = `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: myapp\n    root: ../code/myapp\n    rigs: [openrig-dev]\n`;
    fs.writeFileSync(catalogPath, catalog);

    const result = register();

    expect(result.status).toBe("conflict");
    expect(result.detail).toMatch(/already associated with project 'myapp'/);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(catalog);
  });

  it("with no catalog, writes one that keeps the workspace's own default project beside the bundle's", () => {
    const result = register();

    expect(result.status).toBe("registered");
    expect(entries()).toEqual([
      { id: "default", root: "." },
      { id: "openrig", root: "projects/openrig", rigs: ["openrig-dev"] },
    ]);
  });

  it("keeps an existing, different project folder and says so", () => {
    fs.mkdirSync(path.join(projectsRoot, "openrig"), { recursive: true });
    fs.writeFileSync(path.join(projectsRoot, "openrig", "SPEC.md"), "# My edited intent\n");

    const result = register();

    expect(result).toMatchObject({ status: "registered", projectFolderKept: true });
    expect(fs.readFileSync(path.join(projectsRoot, "openrig", "SPEC.md"), "utf-8")).toBe("# My edited intent\n");
  });
});

describe("vendorProjectDir", () => {
  let work: string;
  let projectDir: string;
  let staging: string;

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "carried-project-"));
    projectDir = path.join(work, "project");
    staging = path.join(work, "staging");
    fs.mkdirSync(projectDir);
    fs.mkdirSync(staging);
    fs.writeFileSync(path.join(projectDir, "project.yaml"), "schema: openrig.project/v0alpha1\nid: openrig\n");
    fs.writeFileSync(path.join(projectDir, "SPEC.md"), "# Contributing\n");
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("carries project.yaml and its files under project/ and returns the id", () => {
    expect(vendorProjectDir(projectDir, staging)).toEqual({ id: "openrig", path: "project" });
    expect(fs.readdirSync(path.join(staging, "project")).sort()).toEqual(["SPEC.md", "project.yaml"]);
  });

  it("needs an id in project.yaml", () => {
    fs.writeFileSync(path.join(projectDir, "project.yaml"), "schema: openrig.project/v0alpha1\n");
    expect(() => vendorProjectDir(projectDir, staging)).toThrow(/declares no id/);
  });

  it("refuses a file that resolves outside the project folder", () => {
    fs.writeFileSync(path.join(work, "secret.md"), "outside\n");
    fs.symlinkSync(path.join(work, "secret.md"), path.join(projectDir, "notes.md"));
    expect(() => vendorProjectDir(projectDir, staging)).toThrow(/resolves outside the project directory/);
  });
});
