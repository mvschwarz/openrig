// A scoped profile (--mission/--slice without --project) keeps #5775's rule: when the workspace's own missions folder has the mission,
// the request is as on main. Only when it doesn't does the CLI take the project work-install selects (the seat's rig, else the working
// directory), when that project has the mission, and say so. When neither has it, the request goes as before and the warning names
// --project. An explicit --project wins; an uncatalogued, top-level workspace and an unscoped profile send what they did before.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { contextCommand } from "../src/commands/context.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { DaemonClient } from "../src/client.js";

let requests: URL[] = [];
function deps() {
  const client = {
    baseUrl: "http://127.0.0.1:7433",
    get: async (path: string) => {
      const url = new URL(path, "http://daemon");
      requests.push(url);
      if (url.pathname === "/api/context-packs/library/by-ref") return { status: 200, data: { relativePath: url.searchParams.get("ref"), name: "world" } };
      if (url.pathname === "/api/context-packs/library/by-ref/profile") return { status: 200, data: { pieces: [] } };
      return { status: 404, data: { error: "not_found" } };
    },
  } as unknown as DaemonClient;
  return {
    lifecycleDeps: {
      spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify({ pid: 1, port: 7433, db: "t.sqlite", startedAt: "2026-12-31T00:00:00Z" } as DaemonState) : null)),
      writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE), mkdirp: vi.fn(), openForAppend: vi.fn(() => 3),
      isProcessAlive: vi.fn(() => true),
    } as LifecycleDeps,
    clientFactory: () => client,
  };
}
async function profile(args: string[]): Promise<{ project: string | null; errs: string[] }> {
  requests = [];
  const errs: string[] = [];
  const origErr = console.error, origLog = console.log, origWrite = process.stdout.write;
  console.error = (...a: unknown[]) => { errs.push(a.map(String).join(" ")); };
  console.log = () => {};
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const program = new Command(); program.exitOverride(); program.addCommand(contextCommand(deps()));
    await program.parseAsync(["node", "rig", "context", "profile", "projects/world", "--situation", "fresh", ...args]);
  } catch { /* exitOverride */ } finally { console.error = origErr; console.log = origLog; process.stdout.write = origWrite; process.exitCode = undefined; }
  const call = requests.find((u) => u.pathname === "/api/context-packs/library/by-ref/profile");
  expect(call, errs.join("\n")).toBeDefined();
  return { project: call!.searchParams.get("project"), errs };
}

describe("rig context profile with --mission and no --project", () => {
  let root: string, cwd: string;
  const saved = { ws: process.env["OPENRIG_WORKSPACE_ROOT"], cat: process.env["OPENRIG_WORKSPACE_CATALOG_PATH"], session: process.env["OPENRIG_SESSION_NAME"] };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "profile-project-")));
    for (const id of ["openrig-ai", "other"]) mkdirSync(join(root, id, "missions", "studio-apps", "slices", "03-observatory"), { recursive: true });
    process.env["OPENRIG_WORKSPACE_ROOT"] = root;
    delete process.env["OPENRIG_WORKSPACE_CATALOG_PATH"];
    delete process.env["OPENRIG_SESSION_NAME"];
    cwd = process.cwd();
    process.chdir(root);
  });
  afterEach(() => {
    process.chdir(cwd);
    for (const [key, value] of [["OPENRIG_WORKSPACE_ROOT", saved.ws], ["OPENRIG_WORKSPACE_CATALOG_PATH", saved.cat], ["OPENRIG_SESSION_NAME", saved.session]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const catalog = (rigs: string) => writeFileSync(join(root, "workspace.yaml"),
    `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: openrig-ai\n    root: openrig-ai\n    rigs: [${rigs}]\n  - id: other\n    root: other\n`);
  const scoped = ["--mission", "studio-apps", "--slice", "03-observatory"];

  it("names the project the seat's rig selects when the workspace's own missions folder doesn't have the mission, and says so", async () => {
    catalog("rigs-team");
    process.env["OPENRIG_SESSION_NAME"] = "dev@rigs-team";
    const r = await profile(scoped);
    expect(r.project).toBe("openrig-ai");
    expect(r.errs.join("\n")).toMatch(/mission 'studio-apps' isn't under .*missions; composed it from project 'openrig-ai' \(selected by rig/);
  });

  it("keeps the workspace when its own missions folder has the mission, as #5775 does", async () => {
    catalog("rigs-team");
    process.env["OPENRIG_SESSION_NAME"] = "dev@rigs-team";
    mkdirSync(join(root, "missions", "studio-apps", "slices", "03-observatory"), { recursive: true });
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).not.toMatch(/composed it from project|pass --project/);
  });

  it("names the fix when the selected project doesn't have the mission either", async () => {
    catalog("rigs-team");
    process.env["OPENRIG_SESSION_NAME"] = "dev@rigs-team";
    const r = await profile(["--mission", "elsewhere", "--slice", "01-x"]);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).toMatch(/mission 'elsewhere' isn't under .*; this seat's project is 'openrig-ai', which doesn't have it either: pass --project/);
  });

  it("names the project whose root holds the working directory", async () => {
    catalog("");
    process.chdir(join(root, "other", "missions"));
    expect((await profile(scoped)).project).toBe("other");
  });

  it("keeps an explicit --project, and sends no project for an unscoped profile", async () => {
    catalog("rigs-team");
    process.env["OPENRIG_SESSION_NAME"] = "dev@rigs-team";
    expect((await profile([...scoped, "--project", "other"])).project).toBe("other");
    expect((await profile([])).project).toBeNull();
  });

  it("an uncatalogued, top-level workspace sends no project, as before", async () => {
    mkdirSync(join(root, "missions", "studio-apps", "slices", "03-observatory"), { recursive: true });
    expect((await profile(scoped)).project).toBeNull();
  });

  it("when no single project can be chosen, it says so and sends what it did before", async () => {
    writeFileSync(join(root, "workspace.yaml"),
      `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: openrig-ai\n    root: openrig-ai\n    rigs: [shared]\n  - id: other\n    root: other\n    rigs: [shared]\n`);
    process.env["OPENRIG_SESSION_NAME"] = "dev@shared";
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).toMatch(/isn't under .*; pass --project, one of: openrig-ai, other/);
  });
});
