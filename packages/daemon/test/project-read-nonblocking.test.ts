import { afterEach, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A queue write that names only its mission lists the catalog's projects to infer its project (#5532). Each project read
// takes the project's project.yaml, its former ids from that file, and the SPEC.md or README.md at its root; the catalog
// itself is read first. A FIFO at any of those would hold a blocking read, and the write with it. A separate process bounds
// each case: a read that blocks fails here on the timeout instead of hanging Vitest.
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function workspace(setup: (ws: string) => void): string {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-read-nonblocking-"))); roots.push(ws);
  fs.writeFileSync(path.join(ws, "workspace.yaml"), "projects:\n  - id: alpha\n    root: alpha\n  - id: beta\n    root: beta\n");
  for (const id of ["alpha", "beta"]) {
    fs.mkdirSync(path.join(ws, id, "missions", `${id}-work`), { recursive: true });
    fs.writeFileSync(path.join(ws, id, "project.yaml"), `id: ${id}\naliases: [${id}-old]\n`);
    fs.writeFileSync(path.join(ws, id, "SPEC.md"), `---\nid: ${id}\n---\n# ${id}\n`);
    fs.writeFileSync(path.join(ws, id, "missions", `${id}-work`, "SPEC.md"), `---\nid: ${id}-work\n---\n`);
  }
  setup(ws);
  return ws;
}
const fifo = (file: string) => { fs.rmSync(file, { force: true }); execFileSync("mkfifo", [file]); };

type Listed = { projects?: Array<{ id: string; error?: string; missionsRootUnknown?: true; sourcePath: string | null; aliases?: string[] }>; code?: string };
function listInChild(ws: string): Listed {
  const runner = path.join(ws, "list.mjs");
  fs.writeFileSync(runner, `import { listProjects } from ${JSON.stringify(new URL("../src/domain/workspace/project-read.ts", import.meta.url).href)};
const ws = process.argv[2];
const store = { resolveOne: (key) => ({ value: key === "workspace.root" ? ws : key === "workspace.catalog_path" ? ws + "/workspace.yaml" : null }) };
try { process.stdout.write(JSON.stringify({ projects: listProjects({ get: (key) => key === "settingsStore" ? store : undefined }).projects })); }
catch (err) { process.stdout.write(JSON.stringify({ code: err.code ?? String(err) })); }`);
  const result = spawnSync(process.execPath, ["--import", "tsx", runner, ws], { encoding: "utf8", timeout: 10_000 });
  expect(result.error, "the project read blocked").toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as Listed;
}
const project = (listed: Listed, id: string) => listed.projects!.find(p => p.id === id)!;

it.skipIf(process.platform === "win32")("a FIFO SPEC.md at a project's root doesn't hold the read: that project has no work source, and its missions root stays known", () => {
  const listed = listInChild(workspace(ws => fifo(path.join(ws, "alpha", "SPEC.md"))));
  expect(project(listed, "alpha")).toMatchObject({ sourcePath: null, error: expect.stringContaining("isn't a regular file") });
  expect(project(listed, "alpha").missionsRootUnknown).toBeUndefined();
  expect(project(listed, "beta")).toMatchObject({ sourcePath: expect.stringMatching(/beta\/SPEC\.md$/) });
  expect(project(listed, "beta").error).toBeUndefined();
});

it.skipIf(process.platform === "win32")("a FIFO README.md, the root source when there's no SPEC.md, doesn't hold the read either", () => {
  const listed = listInChild(workspace(ws => { fs.rmSync(path.join(ws, "alpha", "SPEC.md")); fifo(path.join(ws, "alpha", "README.md")); }));
  expect(project(listed, "alpha")).toMatchObject({ sourcePath: null, error: expect.stringContaining("isn't a regular file") });
});

it.skipIf(process.platform === "win32")("a FIFO project.yaml, read for former ids before the project itself, leaves that project's missions root unknown", () => {
  const listed = listInChild(workspace(ws => fifo(path.join(ws, "alpha", "project.yaml"))));
  expect(project(listed, "alpha")).toMatchObject({ missionsRootUnknown: true, aliases: [], error: expect.stringContaining("isn't a regular file") });
  expect(project(listed, "beta")).toMatchObject({ aliases: ["beta-old"] });
  expect(project(listed, "beta").missionsRootUnknown).toBeUndefined();
});

it.skipIf(process.platform === "win32")("a FIFO catalog is an invalid catalog, not a wait", () => {
  expect(listInChild(workspace(ws => fifo(path.join(ws, "workspace.yaml"))))).toEqual({ code: "workspace_catalog_invalid" });
});

it("regular files and links to regular files read as before", () => {
  const listed = listInChild(workspace(ws => {
    fs.renameSync(path.join(ws, "alpha", "SPEC.md"), path.join(ws, "alpha", "SPEC.real.md"));
    fs.symlinkSync("SPEC.real.md", path.join(ws, "alpha", "SPEC.md"));
    fs.renameSync(path.join(ws, "alpha", "project.yaml"), path.join(ws, "alpha", "project.real.yaml"));
    fs.symlinkSync("project.real.yaml", path.join(ws, "alpha", "project.yaml"));
  }));
  for (const id of ["alpha", "beta"]) {
    expect(project(listed, id).error).toBeUndefined();
    expect(project(listed, id)).toMatchObject({ aliases: [`${id}-old`], sourcePath: expect.stringContaining(id) });
  }
});

// the mission scanner checked a mission's SPEC.md by its path, then opened the path again,
// so a file swapped for a FIFO between the two held the read. The child's statSync says "a regular file" for that SPEC.md (the check
// before the swap); the read must still not wait on what it opens: that mission is unread, and the scan says it's incomplete.
it.skipIf(process.platform === "win32")("a mission SPEC.md swapped for a FIFO after its check doesn't hold the scan: it's incomplete, not a wait", () => {
  const ws = workspace(ws => {
    fs.mkdirSync(path.join(ws, "alpha", "missions", "other"), { recursive: true });
    fifo(path.join(ws, "alpha", "missions", "other", "SPEC.md"));
  });
  const runner = path.join(ws, "scan.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
const [root, real] = process.argv.slice(2);
const swapped = root + "/other/SPEC.md", stat = fs.statSync;
fs.statSync = (file, opts) => stat(String(file) === swapped ? real : file, opts);
const { inspectWorkNodeDirs } = await import(${JSON.stringify(new URL("../src/domain/current-work.ts", import.meta.url).href)});
process.stdout.write(JSON.stringify(inspectWorkNodeDirs(root, "wanted")));`);
  const result = spawnSync(process.execPath, ["--import", "tsx", runner, path.join(ws, "alpha", "missions"), path.join(ws, "alpha", "SPEC.md")],
    { encoding: "utf8", timeout: 10_000 });
  expect(result.error, "the mission scan blocked").toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ ok: true, matches: [], incomplete: true });
});
