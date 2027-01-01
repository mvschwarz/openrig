import { afterEach, describe, expect, it, vi } from "vitest";
import * as childProcess from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addGitContext, inspectGitContext, updateGitContext } from "../src/lib/context-git.js";

const homes: string[] = [];
const background: childProcess.ChildProcess[] = [];
const hooks: Array<{ started: string; finished: string }> = [];
vi.mock("node:child_process", { spy: true });
const { execFileSync: realExecFileSync, spawn: realSpawn } = await vi.importActual<typeof childProcess>("node:child_process");
const trackSpawn = ((...args) => {
  const child = realSpawn(...args);
  background.push(child);
  return child;
}) as typeof childProcess.spawn;
vi.mocked(childProcess.spawn).mockImplementation(trackSpawn);
afterEach(async () => {
  for (const hook of hooks.splice(0)) {
    if (existsSync(hook.started)) await vi.waitFor(() => expect(existsSync(hook.finished)).toBe(true), { timeout: 5_000 });
  }
  for (const child of background.splice(0)) {
    await vi.waitFor(() => expect(child.exitCode !== null || child.signalCode !== null).toBe(true), { timeout: 5_000 });
  }
  vi.mocked(childProcess.execFileSync).mockImplementation(realExecFileSync);
  vi.mocked(childProcess.spawn).mockImplementation(trackSpawn);
  vi.clearAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function git(path: string, ...args: string[]) {
  return execFileSync("git", ["-C", path, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit(path: string, message: string) { git(path, "add", "."); git(path, "-c", "user.name=Context Test", "-c", "user.email=context@example.invalid", "commit", "-m", message); }
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "openrig-git-context-")); homes.push(home);
  const upstream = join(home, "upstream"); mkdirSync(upstream);
  git(upstream, "init", "-b", "main");
  const pack = ".openrig/context-packs/guide";
  mkdirSync(join(upstream, pack), { recursive: true });
  writeFileSync(join(upstream, pack, "manifest.yaml"), "name: guide\nversion: 1\ntaxonomy: world\nfiles:\n  - path: upstream.md\n    role: reference\n  - path: local.md\n    role: reference\n");
  writeFileSync(join(upstream, pack, "upstream.md"), "Revision A\n");
  writeFileSync(join(upstream, pack, "local.md"), "Local original\n");
  commit(upstream, "A");
  const root = join(home, "context");
  const add = addGitContext(upstream, {}, root);
  git(add.selected.checkout, "config", "user.name", "Context Test");
  git(add.selected.checkout, "config", "user.email", "context@example.invalid");
  return { home, upstream, pack, root, target: add.installedAt, checkout: add.selected.checkout, a: add.selected.revision };
}

describe("Git context update housekeeping", () => {
  it.each(["fetch", "merge", "legacy gc"])("serves the updated pack before slow %s housekeeping completes", async (step) => {
    const f = fixture();
    git(f.checkout, "-c", "maintenance.auto=false", "repack", "-d");
    writeFileSync(join(f.checkout, f.pack, "local.md"), "Local improvement\n"); commit(f.checkout, "local");
    git(f.checkout, "-c", "maintenance.auto=false", "repack", "-d");
    expect(git(f.checkout, "count-objects", "-v")).toMatch(/^packs: 2$/m);
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    // Two real packs make Git's own automatic housekeeping due on either step.
    git(f.checkout, "config", "gc.autoPackLimit", "1");
    git(f.checkout, "config", "gc.auto", "1");
    git(f.checkout, "config", "maintenance.gc.enabled", "true");
    git(f.checkout, "config", "maintenance.auto", "true");
    git(f.checkout, "config", "maintenance.autoDetach", "false");
    const started = join(f.home, "maintenance-started");
    const finished = join(f.home, "maintenance-finished");
    const release = join(f.home, "maintenance-release");
    hooks.push({ started, finished });
    const hookProgram = join(f.home, "slow-maintenance.cjs");
    writeFileSync(hookProgram, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(started)}, fs.readFileSync(${JSON.stringify(join(f.target, "upstream.md"))}));
const until = Date.now() + 30000;
while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < until) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
fs.writeFileSync(${JSON.stringify(finished)}, 'finished');
process.exit(1); // Refuse GC after the delay: even failed housekeeping must not undo selection.
`);
    const hook = join(f.checkout, ".git/hooks/pre-auto-gc");
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    writeFileSync(hook, `#!/bin/sh\nexec ${quote(process.execPath.replace(/\\/g, "/"))} ${quote(hookProgram.replace(/\\/g, "/"))}\n`);
    chmodSync(hook, 0o755);
    const legacySteps: string[] = [];
    vi.mocked(childProcess.execFileSync).mockImplementation(((file, args, options) => {
      if (file === "git" && args?.includes("--list-cmds=main,others") && step === "legacy gc") {
        // Capability list of a pre-maintenance Git; all repository operations stay real.
        return "fetch\ngc\nmerge\n";
      }
      const updating = file === "git" && (args?.includes("fetch") || args?.includes("merge"));
      // Isolate merge's own maintenance from fetch's in the second regression.
      const argv = step === "merge" && args?.includes("fetch") ? ["-c", "maintenance.auto=false", ...args] : args;
      const bounded = { ...options, ...(updating ? { timeout: 1_000, killSignal: "SIGKILL" as const } : {}) };
      const result = realExecFileSync(file, argv, bounded);
      if (step === "legacy gc" && updating) {
        // Git 2.28 invokes gc --auto directly; maintenance.auto does not suppress it.
        const command = args!.findIndex((arg) => arg === "fetch" || arg === "merge");
        legacySteps.push(args![command]);
        realExecFileSync(file, [...args!.slice(0, command), "gc", "--auto"], bounded);
      }
      return result;
    }) as typeof execFileSync);
    try {
      const result = updateGitContext(f.target);
      expect(result.checkout).toMatchObject({ status: "", selectedRevisionMatches: true });
      expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision B\n");
      expect(readFileSync(join(f.target, "local.md"), "utf8")).toBe("Local improvement\n");
      if (step === "legacy gc") {
        expect(legacySteps).toEqual(["fetch", "merge"]);
        expect(git(f.checkout, "config", "gc.auto")).toBe("1");
        expect(git(f.checkout, "config", "maintenance.auto")).toBe("true");
      }
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5_000 });
      expect(existsSync(finished)).toBe(false);
      expect(readFileSync(started, "utf8")).toBe("Revision B\n");
    } finally { writeFileSync(release, "release"); }
    await vi.waitFor(() => expect(existsSync(finished)).toBe(true), { timeout: 5_000 });
    expect(existsSync(`${f.target}.update-lock`)).toBe(false);
    // The refusing hook above must never trigger a second command as a fallback.
    expect(childProcess.spawn).toHaveBeenCalledExactlyOnceWith("git",
      ["-C", f.checkout, ...(step === "legacy gc" ? ["gc", "--auto"] : ["maintenance", "run", "--auto"])],
      expect.objectContaining({ detached: true, stdio: "ignore" }));
  }, 60_000);

  it.each(["gc", "maintenance"])("respects the automatic maintenance opt-out with %s available", (command) => {
    const f = fixture();
    git(f.checkout, "config", "maintenance.auto", "false");
    vi.mocked(childProcess.execFileSync).mockImplementation((file, args, options) => {
      if (file === "git" && Array.isArray(args) && args.includes("--list-cmds=main,others")) return `${command}\n`;
      return realExecFileSync(file, args, options);
    });
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    const spawn = vi.mocked(childProcess.spawn);
    expect(updateGitContext(f.target).served.revision).toBe(git(f.upstream, "rev-parse", "HEAD"));
    expect(spawn).not.toHaveBeenCalled();
    expect(git(f.checkout, "config", "--bool", "--get", "maintenance.auto")).toBe("false");
  });

  it("keeps selection without housekeeping when capability discovery fails", () => {
    const f = fixture();
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    vi.mocked(childProcess.execFileSync).mockImplementation((file, args, options) => {
      if (file === "git" && Array.isArray(args) && args.includes("--list-cmds=main,others")) throw new Error("probe unavailable");
      return realExecFileSync(file, args, options);
    });
    expect(updateGitContext(f.target).served.revision).toBe(git(f.upstream, "rev-parse", "HEAD"));
    expect(childProcess.spawn).not.toHaveBeenCalled();
  });

  it("keeps a successful selection when background maintenance cannot start", () => {
    const f = fixture();
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    vi.mocked(childProcess.spawn).mockReturnValue(child as unknown as childProcess.ChildProcess);
    expect(updateGitContext(f.target).served.revision).toBe(git(f.upstream, "rev-parse", "HEAD"));
    expect(() => child.emit("error", new Error("maintenance unavailable"))).not.toThrow();
    expect(child.unref).toHaveBeenCalled();
  });
});

describe("Git context selections preserve author work", () => {
  it("discovers a repository pack, merges upstream B with a local commit and serves both", () => {
    const f = fixture();
    writeFileSync(join(f.checkout, f.pack, "local.md"), "Preserved authored improvement\n"); commit(f.checkout, "local improvement");
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    const before = inspectGitContext(f.target);
    expect(before.checkout).toMatchObject({ ahead: 1, behind: 0, selectedRevisionMatches: false }); // cached remote, no implicit fetch
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision A\n");
    const result = updateGitContext(f.target);
    expect(result.checkout).toMatchObject({ status: "", ahead: 2, behind: 0, selectedRevisionMatches: true });
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision B\n");
    expect(readFileSync(join(f.target, "local.md"), "utf8")).toBe("Preserved authored improvement\n");
    expect(git(f.checkout, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    expect(readdirSync(f.root)).toEqual(["guide"]); // no staging/history becomes another discoverable authority
    expect(readdirSync(`${f.root}-git-history`).some((name) => name.startsWith("previous-"))).toBe(true);
    expect(result.consumption).toContain("UNVERIFIED");
  });

  it("inspects and updates the tracked branch when a tag has the same name", () => {
    const f = fixture();
    git(f.checkout, "tag", "main");
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Revision B\n"); commit(f.upstream, "B");
    expect(inspectGitContext(f.target).checkout).toMatchObject({ branch: "main", remote: "origin" });
    const result = updateGitContext(f.target);
    expect(result.served.revision).toBe(git(f.upstream, "rev-parse", "HEAD"));
    expect(git(f.checkout, "rev-parse", "refs/tags/main")).toBe(f.a);
  });

  it("stops on a real merge conflict while keeping the old served bytes and both Git parents", () => {
    const f = fixture();
    writeFileSync(join(f.checkout, f.pack, "upstream.md"), "Local choice\n"); commit(f.checkout, "local");
    const local = git(f.checkout, "rev-parse", "HEAD");
    writeFileSync(join(f.upstream, f.pack, "upstream.md"), "Remote choice\n"); commit(f.upstream, "remote");
    const remote = git(f.upstream, "rev-parse", "HEAD");
    expect(() => updateGitContext(f.target)).toThrow(/merge failed/);
    expect(git(f.checkout, "rev-parse", "HEAD")).toBe(local);
    expect(git(f.checkout, "rev-parse", "MERGE_HEAD")).toBe(remote);
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision A\n");
    expect(inspectGitContext(f.target).checkout).toMatchObject({ conflicts: `${f.pack}/upstream.md`, ahead: 1, behind: 1 });
    expect(() => updateGitContext(f.target)).toThrow(/local changes or conflicts/);
  });

  it("refuses dirty checkout and edited served bytes without overwriting either", () => {
    const f = fixture();
    writeFileSync(join(f.checkout, f.pack, "local.md"), "Uncommitted improvement\n");
    expect(() => updateGitContext(f.target)).toThrow(/local changes/);
    expect(git(f.checkout, "rev-parse", "HEAD")).toBe(f.a);
    writeFileSync(join(f.target, "local.md"), "Direct served improvement\n");
    expect(inspectGitContext(f.target).served.edited).toBe(true);
    expect(() => updateGitContext(f.target)).toThrow(/Served context has local edits/);
    expect(readFileSync(join(f.target, "local.md"), "utf8")).toBe("Direct served improvement\n");
  });

  it("retains selected bytes on unavailable remote and exposes an unavailable checkout", () => {
    const f = fixture();
    renameSync(f.upstream, `${f.upstream}-offline`);
    expect(() => updateGitContext(f.target)).toThrow(/fetch failed/);
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision A\n");
    renameSync(f.checkout, `${f.checkout}-offline`);
    expect(inspectGitContext(f.target).checkout).toHaveProperty("unavailable");
  });

  it("reports ambiguous repository discovery and permits an explicit pack without copying unrelated data", () => {
    const f = fixture();
    mkdirSync(join(f.upstream, ".openrig/context-packs/other"));
    writeFileSync(join(f.upstream, ".openrig/context-packs/other/manifest.yaml"), "name: other\nversion: 1\ntaxonomy: world\nfiles: []\n");
    writeFileSync(join(f.upstream, "private-unrelated.txt"), "must stay in checkout"); commit(f.upstream, "other");
    expect(() => addGitContext(f.upstream, {}, join(f.home, "second"))).toThrow(/Discovered 2/);
    const result = addGitContext(f.upstream, { pack: f.pack, name: "namespaced/guide" }, join(f.home, "third"));
    expect(existsSync(join(result.installedAt, "private-unrelated.txt"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("can select and inspect a pack whose name begins with a colon", () => {
    const f = fixture();
    const pack = ":guide";
    renameSync(join(f.checkout, f.pack), join(f.checkout, pack));
    commit(f.checkout, "move pack");
    const selection = addGitContext(f.checkout, { checkout: true, pack }, join(f.home, "second"));
    writeFileSync(join(f.checkout, pack, "local.md"), "changed\n");
    expect(inspectGitContext(selection.installedAt).checkout.selectedPackDiff).toContain("local.md");
  });

  it("rejects escaped pack paths, symlinks and unsafe destination refs", () => {
    const f = fixture();
    expect(() => addGitContext(f.checkout, { checkout: true, pack: "../outside", name: "escape" }, f.root)).toThrow(/relative/);
    expect(() => addGitContext(f.checkout, { checkout: true, name: "../escape" }, f.root)).toThrow(/unsafe/);
    symlinkSync(f.home, join(f.checkout, f.pack, "escape"));
    expect(() => addGitContext(f.checkout, { checkout: true, name: "escape" }, f.root)).toThrow(/symlink/);
    expect(existsSync(join(f.root, "escape"))).toBe(false);
  });

  it("explains how to update a branch without a tracking upstream", () => {
    const f = fixture();
    git(f.checkout, "branch", "--unset-upstream");
    expect(() => updateGitContext(f.target)).toThrow(/Select a branch with an ordinary Git upstream/);
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision A\n");
    git(f.checkout, "branch", "--set-upstream-to=origin/main");
    expect(updateGitContext(f.target).served.revision).toBe(f.a);
  });

  it("refuses a detached checkout for update and preserves an explicit selection", () => {
    const f = fixture(); git(f.checkout, "checkout", "--detach", "HEAD");
    expect(inspectGitContext(f.target).checkout).toMatchObject({ branch: null, upstream: null });
    expect(() => updateGitContext(f.target)).toThrow(/Select a branch/);
    expect(readFileSync(join(f.target, "upstream.md"), "utf8")).toBe("Revision A\n");
  });
});

// A --checkout add names a checkout the person keeps: it's already present only when that same checkout is the one served.
// Another checkout of the same repository is a different source, and is refused as before.
describe("--checkout and an already served pack", () => {
  it("counts only the same checkout as already present; another checkout of the same repository is refused", () => {
    const f = fixture();
    const other = join(f.home, "other-checkout");
    execFileSync("git", ["clone", "-q", "--", f.upstream, other], { stdio: ["ignore", "pipe", "pipe"] });
    expect(() => addGitContext(other, { checkout: true, pack: f.pack }, f.root)).toThrow(/already exists/);
    const same = addGitContext(f.checkout, { checkout: true, pack: f.pack }, f.root) as { alreadyPresent?: boolean };
    expect(same.alreadyPresent).toBe(true);
    expect(existsSync(f.checkout)).toBe(true);
  });
});

// Four simultaneous adds of one pack, each its own process (a real race, not a mock of it). One installs it;
// the others find it already present and succeed, and each loser removes the checkout and staging it made.
describe("concurrent adds of one Git pack", () => {
  it("all succeed, one installs it, the rest find it present, and no loser's checkout or staging is left", async () => {
    const home = mkdtempSync(join(tmpdir(), "openrig-git-context-race-")); homes.push(home);
    const upstream = join(home, "upstream"); mkdirSync(upstream);
    git(upstream, "init", "-b", "main");
    const pack = ".openrig/context-packs/guide";
    mkdirSync(join(upstream, pack), { recursive: true });
    writeFileSync(join(upstream, pack, "manifest.yaml"), "name: guide\nversion: 1\ntaxonomy: world\nfiles:\n  - path: guide.md\n    role: reference\n");
    writeFileSync(join(upstream, pack, "guide.md"), "Guide\n");
    commit(upstream, "A");
    const root = join(home, "context");
    const script = join(home, "add.mts");
    writeFileSync(script, `import { addGitContext } from ${JSON.stringify(join(process.cwd(), "src/lib/context-git.ts"))};
try { const r = addGitContext(process.argv[2]!, {}, process.argv[3]!); console.log(JSON.stringify({ ok: true, alreadyPresent: !!(r as { alreadyPresent?: boolean }).alreadyPresent })); }
catch (e) { console.log(JSON.stringify({ ok: false, error: (e as Error).message })); }
`);
    const tsx = join(process.cwd(), "../../node_modules/.bin/tsx");
    const { spawn } = await import("node:child_process");
    const run = () => new Promise<{ ok: boolean; alreadyPresent?: boolean; error?: string }>((done) => {
      const child = spawn(tsx, [script, upstream, root], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
      child.on("close", () => { try { done(JSON.parse(out.trim().split("\n").at(-1)!)); } catch { done({ ok: false, error: out }); } });
    });
    const results = await Promise.all([run(), run(), run(), run()]);
    expect(results.filter((r) => !r.ok), JSON.stringify(results)).toEqual([]);
    expect(results.filter((r) => !r.alreadyPresent)).toHaveLength(1);
    expect(readdirSync(`${root}-git-checkouts`)).toHaveLength(1);
    const history = `${root}-git-history`;
    expect(existsSync(history) ? readdirSync(history).filter((name) => name.startsWith("staging-")) : []).toEqual([]);
    expect(readFileSync(join(root, "guide", "guide.md"), "utf8")).toBe("Guide\n");
  }, 60_000);
});
