// `rig workspace register` registers an existing project folder in the
// workspace catalog — never copying, moving or installing, and never
// touching the project folder itself. See openrig issue #5910.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { registerExistingProject } from "../src/domain/workspace/project-registration.js";

const USER_CATALOG = `schema: openrig.workspace/v0alpha1
# My own projects. Keep this comment.
projects:
  - id: myapp
    root: ../code/myapp # the app I work on
`;

describe("registerExistingProject", () => {
  let work: string;
  let workspace: string;
  let catalogPath: string;
  let projectDir: string;

  beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "register-existing-"));
    workspace = path.join(work, "workspace");
    catalogPath = path.join(workspace, "workspace.yaml");
    fs.mkdirSync(workspace, { recursive: true });
    projectDir = path.join(work, "my-existing-project");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "project.yaml"), "schema: openrig.project/v0alpha1\nid: standalone-app\n");
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Standalone app\n");
  });

  afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
  });

  function listProjectFiles(): Array<{ rel: string; content: Buffer }> {
    const out: Array<{ rel: string; content: Buffer }> = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else out.push({ rel, content: fs.readFileSync(path.join(dir, entry.name)) });
      }
    };
    walk(projectDir, "");
    return out.sort((a, b) => a.rel.localeCompare(b.rel));
  }

  it("appends a new entry byte-for-byte after the existing text", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("registered");
    const after = fs.readFileSync(catalogPath, "utf-8");
    expect(after.startsWith(before)).toBe(true);
    expect(after.slice(before.length)).toContain("id: standalone-app");
  });

  it("writes no rigs: line without --rig", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    const after = fs.readFileSync(catalogPath, "utf-8");
    const entryBlock = after.split("id: standalone-app")[1]!;
    expect(entryBlock).not.toMatch(/rigs:/);
  });

  it("adds a rig when --rig is given", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    const res = registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("registered");
    const after = fs.readFileSync(catalogPath, "utf-8");
    expect(after).toMatch(/rigs:\s*\[\s*my-rig\s*\]/);
  });

  it("reports already_registered on a second run, file byte-identical", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    const afterFirst = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("already_registered");
    const afterSecond = fs.readFileSync(catalogPath, "utf-8");
    expect(afterSecond).toBe(afterFirst);
  });

  it("is a conflict when the same root is already registered under another id, file unchanged", () => {
    const catalog = `${USER_CATALOG}  - id: other-id\n    root: ../my-existing-project\n`;
    fs.writeFileSync(catalogPath, catalog);
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("is a conflict when the same id is already registered under another root, file unchanged", () => {
    const catalog = `${USER_CATALOG}  - id: standalone-app\n    root: ../somewhere-else\n`;
    fs.writeFileSync(catalogPath, catalog);
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("is a conflict when the rig is already claimed by another entry, file unchanged", () => {
    const catalog = `${USER_CATALOG}  - id: other-id\n    root: ../somewhere-else\n    rigs: [my-rig]\n`;
    fs.writeFileSync(catalogPath, catalog);
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("is a conflict with a hand-fix line when the projects list is flow-style", () => {
    fs.writeFileSync(catalogPath, "schema: openrig.workspace/v0alpha1\nprojects: [{id: myapp, root: ../code/myapp}]\n");
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(res.detail).toMatch(/by hand/);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("refuses an unparseable catalog, unchanged", () => {
    fs.writeFileSync(catalogPath, "schema: openrig.workspace/v0alpha1\nprojects: [unterminated\n");
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("refuses a missing project.yaml, writes nothing", () => {
    fs.rmSync(path.join(projectDir, "project.yaml"));
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.existsSync(catalogPath)).toBe(false);
  });

  it("refuses an idless project.yaml, writes nothing", () => {
    fs.writeFileSync(path.join(projectDir, "project.yaml"), "schema: openrig.project/v0alpha1\n");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("conflict");
    expect(fs.existsSync(catalogPath)).toBe(false);
  });

  it("--plan writes nothing", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    const before = fs.readFileSync(catalogPath, "utf-8");
    const res = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace }, { plan: true });
    expect(res.status).toBe("registered");
    expect(res.planned).toBe(true);
    expect(fs.readFileSync(catalogPath, "utf-8")).toBe(before);
  });

  it("keeps a symlinked catalog's link", () => {
    const realCatalog = path.join(workspace, "real-workspace.yaml");
    fs.writeFileSync(realCatalog, USER_CATALOG);
    fs.symlinkSync(realCatalog, catalogPath);
    registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(fs.lstatSync(catalogPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realCatalog, "utf-8")).toContain("standalone-app");
  });

  it("never touches the project folder itself", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    const before = listProjectFiles();
    registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    const after = listProjectFiles();
    expect(after).toEqual(before);
  });

  it("registering the workspace root itself, with no catalog yet, writes one entry (not a default plus a false conflict)", () => {
    fs.writeFileSync(path.join(workspace, "project.yaml"), "schema: openrig.project/v0alpha1\nid: workspace-own-id\n");
    const res = registerExistingProject({ dir: workspace, catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("registered");
    expect(res.projectId).toBe("workspace-own-id");
    const after = fs.readFileSync(catalogPath, "utf-8");
    const matches = after.match(/id: workspace-own-id/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(after).not.toContain("id: default");
  });

  it("adding a rig to an entry with no rigs key (the documented no-flag-first path) still works", () => {
    fs.writeFileSync(catalogPath, USER_CATALOG);
    const first = registerExistingProject({ dir: projectDir, catalogPath, workspaceRoot: workspace });
    expect(first.status).toBe("registered");
    const beforeRig = fs.readFileSync(catalogPath, "utf-8");
    expect(beforeRig).not.toMatch(/standalone-app[\s\S]*rigs:/);
    const second = registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    expect(second.status).toBe("associated");
    const after = fs.readFileSync(catalogPath, "utf-8");
    expect(after).toMatch(/rigs:\s*\[\s*my-rig\s*\]/);
    // The edit must be a pure addition: everything that was there stays, byte-for-byte,
    // with only the new rigs: line inserted.
    expect(after.replace(/\n {4}rigs: \[my-rig\]/, "")).toBe(beforeRig);
  });

  it("adding a rig to an entry with no rigs key keeps a CRLF catalog's line endings consistent", () => {
    const crlfCatalog = USER_CATALOG.replace(/\n/g, "\r\n")
      + `  - id: standalone-app\r\n    root: ../my-existing-project\r\n`;
    fs.writeFileSync(catalogPath, crlfCatalog);
    const res = registerExistingProject({ dir: projectDir, rigName: "my-rig", catalogPath, workspaceRoot: workspace });
    expect(res.status).toBe("associated");
    const after = fs.readFileSync(catalogPath, "utf-8");
    // Every line, including the newly-inserted one, ends \r\n - no bare \n anywhere.
    expect(after).not.toMatch(/[^\r]\n/);
    expect(after).toMatch(/rigs: \[my-rig\]\r\n/);
  });
});
