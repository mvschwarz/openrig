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
let baseUrl = "http://127.0.0.1:7433";
// What the client's identity read answers: this home's id when the daemon it reaches is this home's own, else undefined.
let instanceId: string | undefined = "this-home";
function deps() {
  const client = {
    baseUrl,
    localInstanceId: async () => instanceId,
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
    baseUrl = "http://127.0.0.1:7433";
    instanceId = "this-home";
    root = realpathSync(mkdtempSync(join(tmpdir(), "profile-project-")));
    for (const id of ["acme", "other"]) mkdirSync(join(root, id, "missions", "reports", "slices", "01-weekly"), { recursive: true });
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
    `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: acme\n    root: acme\n    rigs: [${rigs}]\n  - id: other\n    root: other\n`);
  const scoped = ["--mission", "reports", "--slice", "01-weekly"];

  it("names the project the seat's rig selects when the workspace's own missions folder doesn't have the mission, and says so", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    const r = await profile(scoped);
    expect(r.project).toBe("acme");
    expect(r.errs.join("\n")).toMatch(/mission 'reports' isn't under .*missions; using project 'acme' \(selected by rig/);
  });

  it("keeps the workspace when its own missions folder has the mission, as #5775 does", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    mkdirSync(join(root, "missions", "reports", "slices", "01-weekly"), { recursive: true });
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).not.toMatch(/using project|pass --project/);
  });

  it("names the fix when the selected project doesn't have the mission either", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    const r = await profile(["--mission", "elsewhere", "--slice", "01-x"]);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).toMatch(/mission 'elsewhere' isn't under .*; the selected project is 'acme', which doesn't have it either: pass --project/);
  });

  it("names the project whose root holds the working directory", async () => {
    catalog("");
    process.chdir(join(root, "other", "missions"));
    expect((await profile(scoped)).project).toBe("other");
  });

  it("keeps an explicit --project, and sends no project for an unscoped profile", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    expect((await profile([...scoped, "--project", "other"])).project).toBe("other");
    expect((await profile([])).project).toBeNull();
  });

  it("an uncatalogued, top-level workspace sends no project, as before", async () => {
    mkdirSync(join(root, "missions", "reports", "slices", "01-weekly"), { recursive: true });
    expect((await profile(scoped)).project).toBeNull();
  });

  it("when no single project can be chosen, it says so and sends what it did before", async () => {
    writeFileSync(join(root, "workspace.yaml"),
      `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: acme\n    root: acme\n    rigs: [shared]\n  - id: other\n    root: other\n    rigs: [shared]\n`);
    process.env["OPENRIG_SESSION_NAME"] = "dev@shared";
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).toMatch(/isn't under .*; pass --project, one of: acme, other/);
    // The selection's own reason is in the warning: its code and its words.
    expect(r.errs.join("\n")).toMatch(/project_required: rig 'shared' is listed under several projects/);
  });

  // A daemon on another host has no use for this machine's paths: a remote profile is sent as it is, project-less.
  it("a daemon on another host: no local inference, the request as before", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    baseUrl = "http://10.9.8.7:7433";
    instanceId = undefined;
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).not.toMatch(/using project|pass --project/);
  });

  // Another home's daemon on this machine's loopback: the address is local, but the daemon isn't this home's, so this home's
  // paths say nothing about its workspace. The profile goes as it is, project-less; an explicit --project still goes.
  it("another home's daemon on this machine's loopback: no inference from this home, the request as before", async () => {
    catalog("team-a");
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    instanceId = undefined;
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).not.toMatch(/using project|pass --project/);
    expect((await profile([...scoped, "--project", "acme"])).project).toBe("acme");
  });

  // An inferred id a request can't carry (the catalog allows ids the profile route's bounded segment doesn't): said, and the
  // request goes as before. The catalog is neither refused nor rewritten.
  it("an inferred project whose id a request can't carry: said, and the request as before", async () => {
    writeFileSync(join(root, "workspace.yaml"), `schema: openrig.workspace/v0alpha1\nprojects:\n  - id: "acme team"\n    root: acme\n    rigs: [team-a]\n  - id: other\n    root: other\n`);
    mkdirSync(join(root, "acme", "missions", "reports"), { recursive: true });
    process.env["OPENRIG_SESSION_NAME"] = "dev@team-a";
    const r = await profile(scoped);
    expect(r.project).toBeNull();
    expect(r.errs.join("\n")).toMatch(/the selected project's id 'acme team' isn't one a request can carry/);
  });
});
